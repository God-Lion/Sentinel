/**
 * Reading the house: temperatures, what a thermostat is set to, which doors are open. Pure functions over the entities Home Assistant
 * reported, used both for the chat snapshot (`view.ts`) and for the owner's questions (`commands.ts`).
 *
 * Nothing here calls Home Assistant or changes anything. Names and states are data Home Assistant reported; they are cleaned of line
 * breaks and cut short before they reach a prompt.
 */
import type { EntityInfo } from './policy.js';

export interface HouseEntity extends EntityInfo {
  state: string;
  attributes: Record<string, unknown>;
}

const NO_VALUE = new Set(['unknown', 'unavailable', '']);
/** A sensor that measures a machine, not a room. Rooms have an area; these usually do not, and say so in the name. */
const MACHINE = /\b(cpu|gpu|processor|core|disk|ssd|nas|server|router|chip|soc|battery|inverter|boiler\s+flow|hot\s*water|pool)\b/i;
const OUTSIDE = /\b(outside|outdoors?|garden|patio|balcony|terrace|yard|porch)\b/i;

export const flat = (text: string): string => text.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const oneLine = (text: unknown, max = 60): string => {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export const numberOf = (value: unknown): number | undefined => {
  if (typeof value === 'string' && NO_VALUE.has(value.trim().toLowerCase())) return undefined;
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

const shown = (n: number): string => String(Math.round(n * 10) / 10);

/** "21.5°C": the unit Home Assistant gave the reading, or a bare degree sign when it gave none (thermostats do not say). */
export const withUnit = (n: number, unit: string | undefined): string => `${shown(n)}${unit ? (unit.startsWith('°') || unit.startsWith('%') ? unit : ` ${unit}`) : '°'}`;

const unitOf = (e: HouseEntity): string | undefined => (typeof e.attributes.unit_of_measurement === 'string' ? (e.attributes.unit_of_measurement as string) : undefined);

/** The temperature unit of the house, taken from its sensors (a thermostat's own numbers carry none). */
export function temperatureUnit(entities: readonly HouseEntity[]): string | undefined {
  return entities.map((e) => (e.domain === 'sensor' && e.deviceClass === 'temperature' ? unitOf(e) : undefined)).find(Boolean);
}

export const isTemperatureSensor = (e: HouseEntity): boolean => e.domain === 'sensor' && e.deviceClass === 'temperature' && numberOf(e.state) !== undefined;
export const isHumiditySensor = (e: HouseEntity): boolean => e.domain === 'sensor' && e.deviceClass === 'humidity' && numberOf(e.state) !== undefined;

/** Whether the words name this entity: every word is in its name or area. */
export function named(e: EntityInfo, words: string): boolean {
  const wanted = flat(words).replace(/\b(the|my|in|of|at|on|for|room temperature)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (!wanted) return true;
  const have = new Set(flat(`${e.name} ${e.area ?? ''}`).split(' '));
  return wanted.split(' ').every((w) => have.has(w) || have.has(`${w}s`) || have.has(w.replace(/s$/, '')));
}

export const isOutside = (e: EntityInfo): boolean => e.domain === 'weather' || OUTSIDE.test(`${e.name} ${e.area ?? ''}`);

export interface Reading {
  name: string;
  area?: string;
  value: number;
  unit?: string;
  /** `room` is a sensor, `weather` the forecast service's own, `thermostat` what a heating device measures. */
  source: 'room' | 'weather' | 'thermostat';
}

/**
 * Temperatures the house reports. With words, the ones they name ("bedroom"; "outside" means the garden and the weather service);
 * without, the rooms: sensors that have an area, then thermostats, and never the temperature of a processor.
 */
export function temperatures(entities: readonly HouseEntity[], words = ''): Reading[] {
  const unit = temperatureUnit(entities);
  const wantsOutside = /\b(outside|outdoors?)\b/i.test(words);
  const specific = words.replace(/\b(outside|outdoors?|inside|indoors?|here|current|room)\b/gi, ' ').trim();
  const out: Reading[] = [];
  for (const e of entities) {
    let value: number | undefined;
    let source: Reading['source'] = 'room';
    if (isTemperatureSensor(e)) value = numberOf(e.state);
    else if (e.domain === 'climate') {
      value = numberOf(e.attributes.current_temperature);
      source = 'thermostat';
    } else if (e.domain === 'weather') {
      value = numberOf(e.attributes.temperature);
      source = 'weather';
    }
    if (value === undefined || isOutside(e) !== wantsOutside) continue;
    if (specific && !named(e, specific)) continue;
    const own = e.domain === 'weather' && typeof e.attributes.temperature_unit === 'string' ? (e.attributes.temperature_unit as string) : e.domain === 'sensor' ? unitOf(e) : undefined;
    out.push({ name: oneLine(e.name), ...(e.area && { area: e.area }), value, unit: own ?? unit, source });
  }
  if (specific || wantsOutside) return out;
  // Nothing asked for by name: the rooms. A sensor called after a machine, or with no area when others have one, is not a room.
  const mapped = out.filter((r) => r.source === 'room');
  const areas = mapped.some((r) => r.area);
  return out.filter((r) => r.source !== 'room' || (!MACHINE.test(r.name) && (!areas || r.area !== undefined)));
}

export interface Humidity {
  name: string;
  value: number;
}

export function humidities(entities: readonly HouseEntity[], words = ''): Humidity[] {
  const specific = words.replace(/\b(outside|outdoors?|inside|indoors?|here|current|room)\b/gi, ' ').trim();
  const wantsOutside = /\b(outside|outdoors?)\b/i.test(words);
  return entities
    .filter((e) => isHumiditySensor(e) && isOutside(e) === wantsOutside && (!specific || named(e, specific)))
    .map((e) => ({ name: oneLine(e.name), value: numberOf(e.state)! }));
}

export const isThermostatWord = (words: string): boolean => /\b(thermostat|heating|heater|climate|ac|air\s*conditioning|aircon|radiators?)\b/i.test(words);

/** What a thermostat is doing: "heating, set to 21°, now 19.5°". */
export function thermostatLine(e: HouseEntity, unit: string | undefined): string {
  const action = typeof e.attributes.hvac_action === 'string' && e.attributes.hvac_action !== 'idle' ? (e.attributes.hvac_action as string) : e.state === 'off' ? 'off' : e.state === 'unavailable' || e.state === 'unknown' ? e.state : e.attributes.hvac_action === 'idle' ? `idle (${e.state})` : e.state;
  const target = numberOf(e.attributes.temperature);
  const now = numberOf(e.attributes.current_temperature);
  const parts = [action, target !== undefined && e.state !== 'off' ? `set to ${withUnit(target, unit)}` : '', now !== undefined ? `now ${withUnit(now, unit)}` : ''].filter(Boolean);
  return `${oneLine(e.name)}: ${parts.join(', ')}`;
}

// ---- what the house looks like, as lines ----

const OPENING_CLASSES = new Set(['door', 'window', 'garage_door', 'opening', 'garage', 'gate', 'lock']);
const DANGER_CLASSES = new Set(['smoke', 'gas', 'carbon_monoxide', 'moisture', 'safety', 'tamper']);

export interface HouseFacts {
  locks: Array<{ name: string; state: string }>;
  alarms: Array<{ name: string; state: string }>;
  /** Doors, windows and garage doors, and whether each is open. */
  openings: Array<{ name: string; open: boolean }>;
  /** A smoke, gas or water sensor that is on. */
  dangers: string[];
  lights: { on: string[]; total: number };
  people: { home: string[]; away: string[] };
}

export function factsOf(entities: readonly HouseEntity[]): HouseFacts {
  const facts: HouseFacts = { locks: [], alarms: [], openings: [], dangers: [], lights: { on: [], total: 0 }, people: { home: [], away: [] } };
  for (const e of entities) {
    const name = oneLine(e.name);
    if (e.domain === 'lock') facts.locks.push({ name, state: e.state });
    else if (e.domain === 'alarm_control_panel') facts.alarms.push({ name, state: e.state });
    else if (e.domain === 'light') {
      facts.lights.total++;
      if (e.state === 'on') facts.lights.on.push(name);
    } else if (e.domain === 'person') (e.state === 'home' ? facts.people.home : facts.people.away).push(name);
    else if (e.domain === 'cover' && e.deviceClass && ['garage', 'gate', 'door'].includes(e.deviceClass)) facts.openings.push({ name, open: e.state !== 'closed' });
    else if (e.domain === 'binary_sensor' && e.deviceClass && OPENING_CLASSES.has(e.deviceClass)) facts.openings.push({ name, open: e.state === 'on' });
    else if (e.domain === 'binary_sensor' && e.deviceClass && DANGER_CLASSES.has(e.deviceClass) && e.state === 'on') facts.dangers.push(name);
  }
  return facts;
}

const list = (names: string[], max: number): string => (names.length > max ? `${names.slice(0, max).join(', ')} and ${names.length - max} more` : names.join(', '));

const lockLine = (locks: HouseFacts['locks'], full: boolean): string => {
  const unlocked = locks.filter((l) => l.state !== 'locked');
  if (unlocked.length === 0) return `Locks: ${full ? locks.map((l) => `${l.name} locked`).join(', ') : `all ${locks.length} locked`}.`;
  const rest = locks.length > unlocked.length ? `; the other ${locks.length - unlocked.length} locked` : '';
  return `Locks: ${unlocked.map((l) => `${l.name} ${l.state.toUpperCase()}`).join(', ')}${rest}.`;
};

const openingLine = (openings: HouseFacts['openings']): string => {
  const open = openings.filter((o) => o.open);
  return open.length === 0 ? `Doors and windows: all ${openings.length} closed.` : `Open: ${list(open.map((o) => o.name), 8)}; ${openings.length - open.length} other(s) closed.`;
};

/** What is safe and what is not: smoke first, then locks, doors and windows, the alarm. */
function securityLines(facts: HouseFacts, full: boolean): string[] {
  return [
    facts.dangers.length ? `ALERT: ${list(facts.dangers, 6)} reports a problem (smoke, gas or water).` : '',
    facts.locks.length ? lockLine(facts.locks, full) : '',
    facts.openings.length ? openingLine(facts.openings) : '',
    facts.alarms.length ? `Alarm: ${facts.alarms.map((a) => `${a.name} ${a.state.replace(/_/g, ' ')}`).join(', ')}.` : '',
  ].filter(Boolean);
}

/** Who is home and what is on. */
function lifeLines(facts: HouseFacts, full: boolean): string[] {
  const { people, lights } = facts;
  const lines: string[] = [];
  if (people.home.length || people.away.length) {
    lines.push(`People: ${people.home.length ? `at home ${list(people.home, 6)}` : 'nobody at home'}${people.away.length ? `; away ${list(people.away, 6)}` : ''}.`);
  }
  if (lights.total) lines.push(lights.on.length === 0 ? `Lights: all ${lights.total} off.` : `Lights: ${lights.on.length} of ${lights.total} on${full ? ` (${list(lights.on, 12)})` : ''}.`);
  return lines;
}

/** Heating, temperatures inside and out, humidity, and (in full) what is playing. */
function climateLines(entities: readonly HouseEntity[], full: boolean): string[] {
  const unit = temperatureUnit(entities);
  const lines = entities.filter((e) => e.domain === 'climate').slice(0, full ? 6 : 2).map((c) => `Heating: ${thermostatLine(c, unit)}.`);
  const rooms = temperatures(entities).filter((t) => t.source !== 'thermostat');
  const shownRooms = full ? 10 : 3;
  if (rooms.length) lines.push(`Temperatures: ${rooms.slice(0, shownRooms).map((t) => `${t.name} ${withUnit(t.value, t.unit)}`).join(', ')}${rooms.length > shownRooms ? ` and ${rooms.length - shownRooms} more` : ''}.`);
  const outside = temperatures(entities, 'outside');
  if (outside.length) lines.push(`Outside: ${outside.slice(0, 2).map((t) => `${t.name} ${withUnit(t.value, t.unit)}`).join(', ')}.`);
  const damp = full ? humidities(entities).slice(0, 4) : [];
  if (damp.length) lines.push(`Humidity: ${damp.map((h) => `${h.name} ${shown(h.value)}%`).join(', ')}.`);
  const playing = full ? entities.filter((e) => e.domain === 'media_player' && ['playing', 'paused'].includes(e.state)).map((e) => `${oneLine(e.name)} ${e.state}`) : [];
  if (playing.length) lines.push(`Media: ${list(playing, 6)}.`);
  return lines;
}

/** The house in a few lines. `brief` is what fits beside everything else; `full` is what a question about the house gets. */
export function houseLines(entities: readonly HouseEntity[], detail: 'brief' | 'full'): string[] {
  const facts = factsOf(entities);
  const full = detail === 'full';
  return [...securityLines(facts, full), ...lifeLines(facts, full), ...climateLines(entities, full)];
}
