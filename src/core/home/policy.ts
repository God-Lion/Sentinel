/**
 * What Seraph may do to the physical world, and how much a person has to say first.
 *
 * Every Home Assistant entity belongs to one of four classes:
 *
 *   read        looking: sensors, weather, who is home. No service may be called on them.
 *   reversible  lights, media, scenes: undone with one more command. Allowed, unless the run read outside content (see actuator.ts).
 *   guarded     the thermostat, smart plugs, blinds: costs money or comfort if wrong. Asks, unless a device permission covers it.
 *   critical    locks, garage doors, alarms, cameras, anything that opens the house or switches off its protection. Always asks.
 *
 * The policy is a file the operator owns (`actuation.yaml`, `PIPELINE_ACTUATION_FILE`). Like the rest of this system its rules can only
 * raise a class: `domains` sets the starting class of a Home Assistant domain, and `rules` and the built-in escalations below can make an
 * entity stricter than that, never milder. To relax a whole domain you change it in `domains`, in plain sight. A name that sounds like a
 * door, a lock or a camera is escalated whatever domain Home Assistant files it under, because a smart plug that opens the garage is
 * still the garage. An unlisted domain is `unknown` (default `critical`), and a service not listed for its domain is refused outright.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import type { DeviceClass } from '../trust/risk.js';

export type { DeviceClass };

const ORDER: Record<DeviceClass, number> = { read: 0, reversible: 1, guarded: 2, critical: 3 };

/** The stricter of two classes. */
export const stricter = (a: DeviceClass, b: DeviceClass): DeviceClass => (ORDER[b] > ORDER[a] ? b : a);

export const isDeviceClass = (value: unknown): value is DeviceClass => typeof value === 'string' && value in ORDER;

/** The risk level a class stands for in the trust rules: a light is low, a thermostat medium, a lock high. */
export const riskOfClass = (cls: DeviceClass): 'low' | 'medium' | 'high' => (cls === 'critical' ? 'high' : cls === 'guarded' ? 'medium' : 'low');

export interface EntityInfo {
  entityId: string;
  domain: string;
  /** The friendly name Home Assistant shows. */
  name: string;
  deviceClass?: string;
  area?: string;
}

export interface Classified {
  cls: DeviceClass;
  /** Why it is not simply what its domain says, in a few words (empty when it is). */
  because: string[];
}

const DeviceClassSchema = z.enum(['read', 'reversible', 'guarded', 'critical']);

const MatchSchema = z
  .object({
    entity: z.string().optional(),
    domain: z.union([z.string(), z.array(z.string())]).optional(),
    device_class: z.union([z.string(), z.array(z.string())]).optional(),
    area: z.union([z.string(), z.array(z.string())]).optional(),
  })
  .refine((m) => Object.values(m).some((v) => v !== undefined), { message: 'a match needs at least one of entity, domain, device_class, area' });

const PolicyFileSchema = z.object({
  version: z.literal(1),
  unknown: DeviceClassSchema.default('critical'),
  domains: z.record(z.string(), DeviceClassSchema).default({}),
  services: z.record(z.string(), z.array(z.string().min(1))).default({}),
  rules: z.array(z.object({ match: MatchSchema, class: DeviceClassSchema })).default([]),
  watch: z.array(z.object({ match: MatchSchema, notify: z.boolean().default(false) })).default([]),
});

type Match = z.infer<typeof MatchSchema>;

export interface ActuationPolicy {
  /** The class of an entity: its domain's, raised by the rules and by what its name says it is. */
  classify(entity: EntityInfo): Classified;
  /** Whether a service may be called on a domain at all. */
  serviceAllowed(domain: string, service: string): boolean;
  /** Whether Seraph hears of this entity changing, and whether it is worth telling the owner unprompted. */
  watched(entity: EntityInfo): { notify: boolean } | undefined;
  /** The services allowed for a domain, for the tool description. */
  servicesOf(domain: string): string[];
}

const DEFAULT_DOMAINS: Record<string, DeviceClass> = {
  sensor: 'read',
  binary_sensor: 'read',
  weather: 'read',
  sun: 'read',
  person: 'read',
  device_tracker: 'read',
  zone: 'read',
  calendar: 'read',
  light: 'reversible',
  media_player: 'reversible',
  scene: 'reversible',
  fan: 'reversible',
  input_boolean: 'reversible',
  switch: 'guarded',
  climate: 'guarded',
  cover: 'guarded',
  vacuum: 'guarded',
  water_heater: 'guarded',
  humidifier: 'guarded',
  valve: 'guarded',
  script: 'guarded',
  automation: 'guarded',
  lock: 'critical',
  alarm_control_panel: 'critical',
  camera: 'critical',
  siren: 'critical',
};

const DEFAULT_SERVICES: Record<string, string[]> = {
  light: ['turn_on', 'turn_off', 'toggle'],
  media_player: ['turn_on', 'turn_off', 'media_play', 'media_pause', 'media_stop', 'media_next_track', 'media_previous_track', 'volume_set', 'volume_up', 'volume_down', 'volume_mute'],
  scene: ['turn_on'],
  fan: ['turn_on', 'turn_off', 'toggle', 'set_percentage'],
  input_boolean: ['turn_on', 'turn_off', 'toggle'],
  switch: ['turn_on', 'turn_off', 'toggle'],
  climate: ['set_temperature', 'set_hvac_mode', 'turn_on', 'turn_off'],
  cover: ['open_cover', 'close_cover', 'stop_cover', 'set_cover_position'],
  vacuum: ['start', 'pause', 'stop', 'return_to_base'],
  water_heater: ['set_temperature', 'turn_on', 'turn_off'],
  humidifier: ['turn_on', 'turn_off', 'set_humidity'],
  script: ['turn_on'],
  lock: ['lock', 'unlock'],
  alarm_control_panel: ['alarm_arm_home', 'alarm_arm_away', 'alarm_disarm'],
};

/** Words that make a device critical wherever Home Assistant files it: they open the house or switch off its protection. */
const CRITICAL_WORDS = /\b(garage|gate|door|lock|deadbolt|alarm|siren|camera|cam|security|safe|oven|stove|cooker)\b/i;
/** Words that make it at least guarded: costs money or comfort, or can do harm if left on. */
const GUARDED_WORDS = /\b(heater|heating|boiler|furnace|thermostat|pump|valve|charger|freezer|fridge|dryer|iron|kettle)\b/i;
/** Cover device classes that are doors. */
const CRITICAL_COVERS = new Set(['garage', 'gate', 'door', 'shutter']);

/** Watched whatever the file says: the things that open the house or sound its alarms. */
const DEFAULT_WATCH_SENSORS = new Set(['door', 'window', 'garage_door', 'opening', 'smoke', 'gas', 'carbon_monoxide', 'moisture', 'safety', 'tamper', 'lock']);

const asList = (value: string | string[] | undefined): string[] | undefined => (value === undefined ? undefined : Array.isArray(value) ? value : [value]);

/** `*` stands for any run of characters; everything else is literal. Entity ids are lower-case words, dots and underscores. */
const globToRegExp = (glob: string): RegExp => new RegExp(`^${glob.toLowerCase().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);

function matches(match: Match, entity: EntityInfo): boolean {
  if (match.entity !== undefined && !globToRegExp(match.entity).test(entity.entityId.toLowerCase())) return false;
  const domains = asList(match.domain);
  if (domains && !domains.some((d) => d.toLowerCase() === entity.domain)) return false;
  const classes = asList(match.device_class);
  if (classes && !(entity.deviceClass && classes.some((c) => c.toLowerCase() === entity.deviceClass!.toLowerCase()))) return false;
  const areas = asList(match.area);
  if (areas && !(entity.area && areas.some((a) => a.toLowerCase() === entity.area!.toLowerCase()))) return false;
  return true;
}

export function buildPolicy(file: z.infer<typeof PolicyFileSchema>): ActuationPolicy {
  const domains = { ...DEFAULT_DOMAINS, ...file.domains };
  const services = { ...DEFAULT_SERVICES, ...file.services };
  return {
    classify(entity) {
      const base = domains[entity.domain] ?? file.unknown;
      let cls = base;
      const because: string[] = [];
      const lift = (to: DeviceClass, why: string) => {
        if (ORDER[to] > ORDER[cls]) {
          cls = to;
          because.push(why);
        }
      };
      if (entity.domain === 'cover' && entity.deviceClass && CRITICAL_COVERS.has(entity.deviceClass.toLowerCase())) lift('critical', `it is a ${entity.deviceClass} cover`);
      const words = `${entity.entityId.replace(/[._]/g, ' ')} ${entity.name}`;
      // A sensor that is called a door is still only a sensor: names raise what can be done to a device, not what can be read
      if (base !== 'read') {
        if (CRITICAL_WORDS.test(words)) lift('critical', 'its name says it is a door, lock, alarm or camera');
        else if (GUARDED_WORDS.test(words)) lift('guarded', 'its name says it heats, pumps or charges');
      }
      for (const rule of file.rules) if (matches(rule.match, entity)) lift(rule.class, 'the policy file rates it so');
      return { cls, because };
    },
    serviceAllowed: (domain, service) => (services[domain] ?? []).includes(service),
    servicesOf: (domain) => services[domain] ?? [],
    watched(entity) {
      for (const rule of file.watch) if (matches(rule.match, entity)) return { notify: rule.notify };
      if (['lock', 'alarm_control_panel', 'siren'].includes(entity.domain)) return { notify: true };
      if (entity.domain === 'binary_sensor' && entity.deviceClass && DEFAULT_WATCH_SENSORS.has(entity.deviceClass.toLowerCase())) return { notify: true };
      if (entity.domain === 'cover' && entity.deviceClass && CRITICAL_COVERS.has(entity.deviceClass.toLowerCase())) return { notify: true };
      return undefined;
    },
  };
}

export const DEFAULT_POLICY_FILE = PolicyFileSchema.parse({ version: 1 });

export interface LoadedPolicy {
  policy: ActuationPolicy;
  file: string;
  /** What is wrong with the file, when something is. The built-in policy is used then. */
  problem?: string;
}

export const actuationFile = (env: NodeJS.ProcessEnv = process.env): string => resolve(env.PIPELINE_ACTUATION_FILE?.trim() || 'actuation.yaml');

/** Reads the policy file. Never throws: a missing file is the built-in policy, a broken one is the built-in policy and a reason. */
export function loadPolicy(file: string = actuationFile()): LoadedPolicy {
  if (!existsSync(file)) return { policy: buildPolicy(DEFAULT_POLICY_FILE), file };
  try {
    const parsed = PolicyFileSchema.safeParse(parse(readFileSync(file, 'utf8')));
    if (!parsed.success) return { policy: buildPolicy(DEFAULT_POLICY_FILE), file, problem: parsed.error.issues.map((i) => `${i.path.join('.') || '(file)'}: ${i.message}`).join('; ') };
    return { policy: buildPolicy(parsed.data), file };
  } catch (err) {
    return { policy: buildPolicy(DEFAULT_POLICY_FILE), file, problem: (err as Error).message };
  }
}

/** The glob a device permission's patterns are written in, for the trust code to match entity ids with. */
export const entityGlob = (glob: string): RegExp => globToRegExp(glob);

