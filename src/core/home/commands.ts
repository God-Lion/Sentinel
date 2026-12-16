/**
 * The owner speaks to the house: "turn off the living room lights", "lock the front door", "set the thermostat to 21".
 *
 * Understood by rules, before any model sees the message (so it answers in the time Home Assistant takes, not the time a model does),
 * and only for the owner (`trust/owner.ts`). The words must name a device Home Assistant has: "open the pull request" or "close the
 * issue" name nothing in the house and go on as any other message. What happens then is the actuator's: lights go ahead, a thermostat or
 * a plug waits for the owner unless a permission covers it, a lock always waits.
 */
import { isOwner, type Sender } from '../trust/owner.js';
import type { ActionOutcome } from './actuator.js';
import { humidities, isThermostatWord, named, temperatures, temperatureUnit, thermostatLine, withUnit, type HouseEntity } from './readings.js';
import type { Home } from './runtime.js';

const MAX_CHARS = 80;
const MAX_DEVICES = 5;

const POLITE = /^(?:(?:hey|ok|okay|please|seraph)[\s,]+)+/i;
const TURN = /^(?:turn|switch)\s+(on|off)\s+(?:the\s+)?(.+?)[\s.!]*$/i;
const TURN_AFTER = /^(?:turn|switch)\s+(?:the\s+)?(.+?)\s+(on|off)[\s.!]*$/i;
const LOCK = /^(lock|unlock)\s+(?:the\s+)?(.+?)[\s.!]*$/i;
const COVER = /^(open|close)\s+(?:the\s+)?(.+?)[\s.!]*$/i;
const SET = /^(?:set|dim|brighten)\s+(?:the\s+)?(.+?)\s+to\s+(\d{1,3}(?:\.\d)?)\s*(%|percent|degrees?|°c?)?[\s.!]*$/i;

/** "Is the front door locked?": answered from the state Home Assistant reports, which needs no one's permission. */
const STATE_QUESTION = /^(?:is|are)\s+(?:the\s+)?(.+?)\s+(locked|unlocked|open|opened|closed|on|off)\s*\??$/i;
const STATE_DOMAINS = ['lock', 'cover', 'binary_sensor', 'light', 'switch', 'fan', 'media_player'];

/** Questions about how warm it is, answered from what the sensors and thermostats report. */
const TEMPERATURE_QUESTION =
  /^(?:what(?:'s|s| is| are)|how(?:'s| is| are)|tell me|give me|show me)\s+(?:the\s+)?((?:(?:current|room|indoor|outdoor|outside|inside|house|home)\s+)*)(temperatures?|temp|humidity)\b(?:\s+(?:in|of|at|on|for)\s+(?:the\s+)?(.+?)|\s+(outside|outdoors?|inside|indoors?|here))?\s*\??[.!]*$/i;
const HOW_WARM = /^how\s+(warm|hot|cold|cool|chilly|humid)\s+is\s+it(?:\s+(?:in|at|on)\s+(?:the\s+)?(.+?)|\s+(outside|outdoors|inside|indoors|in here|here))?\s*\??[.!]*$/i;
const THERMOSTAT_SET = /^(?:what(?:'s|s| is)|how(?:'s| is))\s+(?:the\s+)?(.+?)\s+(?:set\s+(?:to|at)|doing|at)\s*\??[.!]*$/i;
const THERMOSTAT_ON = /^is\s+(?:the\s+)?(heating|heater|thermostat|ac|air\s*conditioning|aircon)\s+(?:on|off|running|working)\s*\??[.!]*$/i;
const MAX_READINGS = 5;

const ON_OFF_DOMAINS = ['light', 'switch', 'fan', 'media_player', 'input_boolean', 'climate', 'humidifier', 'water_heater', 'scene'];

interface Intent {
  /** The words that name the device. */
  words: string;
  domains: string[];
  /** `domain` -> the call for it, from the domain of each device found. */
  call: (domain: string) => { service: string; data?: Record<string, unknown> } | undefined;
}

function intentOf(text: string): Intent | undefined {
  const turn = TURN.exec(text);
  const after = TURN_AFTER.exec(text);
  if (turn || after) {
    const on = (turn ? turn[1] : after![2]).toLowerCase() === 'on';
    return { words: turn ? turn[2] : after![1], domains: ON_OFF_DOMAINS, call: (d) => (d === 'scene' ? (on ? { service: 'scene.turn_on' } : undefined) : { service: `${d}.turn_${on ? 'on' : 'off'}` }) };
  }
  const lock = LOCK.exec(text);
  if (lock) return { words: lock[2], domains: ['lock'], call: () => ({ service: `lock.${lock[1].toLowerCase()}` }) };
  const cover = COVER.exec(text);
  if (cover) return { words: cover[2], domains: ['cover'], call: () => ({ service: `cover.${cover[1].toLowerCase()}_cover` }) };
  const set = SET.exec(text);
  if (set) {
    const value = Number(set[2]);
    return {
      words: set[1],
      domains: ['light', 'climate', 'cover', 'fan', 'media_player'],
      call: (d) => {
        if (d === 'light') return value <= 100 ? { service: 'light.turn_on', data: { brightness_pct: value } } : undefined;
        if (d === 'climate') return { service: 'climate.set_temperature', data: { temperature: value } };
        if (d === 'cover') return value <= 100 ? { service: 'cover.set_cover_position', data: { position: value } } : undefined;
        if (d === 'fan') return value <= 100 ? { service: 'fan.set_percentage', data: { percentage: value } } : undefined;
        return value <= 100 ? { service: 'media_player.volume_set', data: { volume_level: value / 100 } } : undefined;
      },
    };
  }
  return undefined;
}

const say = (outcome: ActionOutcome): string => {
  switch (outcome.status) {
    case 'DONE':
      return `Done: ${outcome.summary}.`;
    case 'NEEDS_APPROVAL':
      return `${outcome.summary} needs your OK (${outcome.why}). Say "approve" to go ahead, or "reject" to drop it.`;
    default:
      return outcome.error;
  }
};

/** What state the named devices are in, in a sentence; undefined when the words name nothing in the house. */
async function answerState(home: Home, words: string): Promise<string | undefined> {
  let found;
  try {
    found = await home.actuator.find(words, STATE_DOMAINS);
  } catch {
    return undefined;
  }
  if (found.length === 0) return undefined;
  const shown = found.slice(0, MAX_DEVICES).map((e) => `${e.name} is ${e.state}`);
  return `${shown.join('; ')}${found.length > MAX_DEVICES ? `; and ${found.length - MAX_DEVICES} more` : ''}.`;
}

const listed = (items: string[], total: number): string => `${items.join('; ')}${total > items.length ? `; and ${total - items.length} more` : ''}.`;

/** "What's the temperature in the bedroom?": from the house as last heard, so it needs no new request. */
function answerTemperature(entities: readonly HouseEntity[], kind: string, words: string): string | undefined {
  const where = words.replace(/\b(the|my)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  if (/^humid/i.test(kind)) {
    const found = humidities(entities, where);
    return found.length ? listed(found.slice(0, MAX_READINGS).map((h) => `${h.name} is ${Math.round(h.value * 10) / 10}%`), found.length) : undefined;
  }
  const found = temperatures(entities, where);
  if (found.length === 0) return undefined;
  return listed(found.slice(0, MAX_READINGS).map((t) => `${t.name} is ${withUnit(t.value, t.unit)}`), found.length);
}

/** "What is the thermostat set to?" / "Is the heating on?": the climate devices, or those named. Undefined when the house has none. */
function answerThermostat(entities: readonly HouseEntity[], words: string): string | undefined {
  const unit = temperatureUnit(entities);
  const climates = entities.filter((e) => e.domain === 'climate');
  // "the thermostat", "the heating": whatever heats the house. With a place in the words ("living room thermostat"): the one there.
  const generic = words.toLowerCase().split(/\s+/).filter(Boolean).every((w) => w === 'the' || w === 'my' || isThermostatWord(w));
  const asked = generic ? climates : climates.filter((c) => named(c, words));
  if (asked.length === 0) return undefined;
  return listed(asked.slice(0, MAX_READINGS).map((c) => thermostatLine(c, unit)), asked.length);
}

/** Questions about the climate, which need only the owner's word and what Home Assistant last said. */
async function answerClimate(home: Home, text: string): Promise<string | undefined> {
  const ask = TEMPERATURE_QUESTION.exec(text);
  const warm = HOW_WARM.exec(text);
  const on = THERMOSTAT_ON.exec(text);
  const set = THERMOSTAT_SET.exec(text);
  if (!ask && !warm && !on && !(set && isThermostatWord(set[1]))) return undefined;
  let entities: HouseEntity[];
  try {
    entities = await home.actuator.snapshot();
  } catch {
    // Home Assistant is not answering: the message goes on to the chat, whose snapshot says how old its picture of the house is
    return undefined;
  }
  if (ask) return answerTemperature(entities, ask[2], [ask[1].trim(), ask[3] ?? ask[4] ?? ''].filter(Boolean).join(' '));
  if (warm) return answerTemperature(entities, warm[1].toLowerCase() === 'humid' ? 'humidity' : 'temperature', warm[2] ?? warm[3] ?? '');
  if (on) return answerThermostat(entities, on[1]);
  return answerThermostat(entities, set![1]);
}

export interface HomeMessage extends Sender {
  text: string;
}

/** What to say back when the words are the owner's order to the house, or undefined when they are for something else. */
export async function handleHomeMessage(home: Home | undefined, message: HomeMessage, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  if (!home || !isOwner(message, env)) return undefined;
  const text = message.text.trim().replace(POLITE, '');
  if (!text || text.length > MAX_CHARS || text.startsWith('/')) return undefined;
  const climate = await answerClimate(home, text);
  if (climate) return climate;
  const question = STATE_QUESTION.exec(text);
  if (question) return answerState(home, question[1]);
  const intent = intentOf(text);
  if (!intent) return undefined;

  let found;
  try {
    found = await home.actuator.find(intent.words, intent.domains);
  } catch {
    // Home Assistant is not answering: the message may still be about something else
    return undefined;
  }
  if (found.length === 0) return undefined;
  if (found.length > MAX_DEVICES) return `"${intent.words}" matches ${found.length} devices (${found.slice(0, 4).map((e) => e.name).join(', ')}, ...). Say which.`;

  // One request per kind of device: a call names one domain
  const byDomain = new Map<string, typeof found>();
  for (const e of found) byDomain.set(e.domain, [...(byDomain.get(e.domain) ?? []), e]);
  const replies: string[] = [];
  for (const [domain, devices] of byDomain) {
    const call = intent.call(domain);
    if (!call) {
      replies.push(`I cannot do that to ${devices.map((d) => d.name).join(', ')}.`);
      continue;
    }
    const outcome = await home.actuator.request({ ...call, entityIds: devices.map((d) => d.entityId) }, { source: 'owner', tainted: false });
    replies.push(say(outcome));
  }
  return replies.join(' ');
}
