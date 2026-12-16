/**
 * Acting on the house: the one place a Home Assistant service gets called on Seraph's account.
 *
 * Whatever asks (the owner's typed or spoken command, an agent's tool call), the request goes through the same steps:
 *
 *   1. the service must be on the policy's list for its domain, and every target an explicit entity id that Home Assistant knows
 *      (no "all lights", no area, no device: each entity is looked at and classified on its own, and the strictest class wins);
 *   2. the class decides what happens (see `policy.ts`):
 *        reversible   goes ahead;
 *        guarded      goes ahead only under a device permission the owner made, within its daily count; otherwise it waits for the owner;
 *        critical     always waits for the owner;
 *   3. a run that read outside content (an email, a web page, a search result) is `tainted`, and nothing it asks goes ahead by itself,
 *      not even a light: it waits for the owner like a critical one. Text the owner never wrote must not be able to move anything.
 *
 * "Waits for the owner" is a request kept here for ten minutes, announced on the presence bus, and settled by the owner's word or tap.
 * Its summary is built from entity names Home Assistant gave and the policy's class, never from words a model wrote, so an injected
 * instruction cannot dress an action up in the request the owner is shown. A decision by voice settles what a voice may settle (a
 * thermostat, not a lock; see `trust/owner.ts`). Every action, done or refused or asked, is written to the audit log.
 */
import { randomBytes } from 'node:crypto';
import type { AuditSink } from '../a2a/audit.js';
import type { PresenceBus } from '../presence/bus.js';
import { ceilingFor } from '../trust/owner.js';
import { within } from '../trust/risk.js';
import type { DecisionRoute } from '../trust/store.js';
import type { HaClient, HaState } from './ha_client.js';
import { riskOfClass, stricter, type ActuationPolicy, type DeviceClass, type EntityInfo } from './policy.js';

const STATES_TTL_MS = 10_000;
const AREAS_TTL_MS = 5 * 60_000;
const MAX_ENTITIES = 5;
const MAX_DATA_KEYS = 10;
const MAX_DATA_STRING = 200;
const MAX_PENDING = 20;
const DEFAULT_APPROVAL_TTL_MS = 10 * 60_000;
/** Words that name a kind of device, and the domains they mean. */
const KIND_WORDS: Record<string, string[] | undefined> = {
  light: ['light'], lights: ['light'], lamp: ['light'], lamps: ['light'],
  switch: ['switch'], switches: ['switch'], plug: ['switch'], plugs: ['switch'],
  fan: ['fan'], fans: ['fan'],
  speaker: ['media_player'], speakers: ['media_player'], tv: ['media_player'],
  blind: ['cover'], blinds: ['cover'], shutters: ['cover'],
  thermostat: ['climate'], heating: ['climate'],
};
const FORBIDDEN_DATA_KEYS = new Set(['entity_id', 'area_id', 'device_id', 'floor_id', 'label_id']);

export interface ActionRequest {
  /** `domain.service`, for example `light.turn_off`. */
  service: string;
  entityIds: string[];
  data?: Record<string, unknown>;
}

export interface ActionContext {
  /** The owner said it (typed, spoken) or an agent chose it. */
  source: 'owner' | 'agent';
  /** The run read outside content before this: nothing it asks goes ahead by itself. */
  tainted: boolean;
  traceId?: string;
}

export type ActionOutcome =
  | { status: 'DONE'; summary: string; class: DeviceClass }
  | { status: 'NEEDS_APPROVAL'; requestId: string; summary: string; class: DeviceClass; why: string }
  | { status: 'REFUSED' | 'ERROR'; error: string };

export interface PendingAction {
  id: string;
  summary: string;
  class: DeviceClass;
  why: string;
  entities: Array<{ id: string; name: string }>;
  service: string;
  requestedAt: number;
  expiresAt: number;
}

/** What the trust code gives the actuator: the owner's device permissions. */
export interface DevicePermissions {
  /** The permission that covers every one of these entities right now and still has an action left today, if there is one. */
  covering(entityIds: readonly string[], now: number): { id: string } | undefined;
  /** Counts one action against it. */
  spend(grantId: string, entityIds: readonly string[], service: string, now: number): void;
}

export interface HomeActuatorOptions {
  client: HaClient;
  policy: () => ActuationPolicy;
  permissions?: DevicePermissions;
  audit?: () => AuditSink | undefined;
  bus?: Pick<PresenceBus, 'publish'>;
  now?: () => number;
  approvalTtlMs?: number;
  log?: (level: 'info' | 'warn', message: string) => void;
}

const phrase = (service: string, data?: Record<string, unknown>): string => {
  const verb = service.split('.')[1]?.replace(/_/g, ' ') ?? service;
  const detail = data && Object.keys(data).length ? ` (${Object.entries(data).map(([k, v]) => `${k.replace(/_/g, ' ')} ${String(v)}`).join(', ')})` : '';
  return `${verb}${detail}`;
};

function cleanData(data: unknown): { data: Record<string, string | number | boolean> } | { error: string } {
  if (data === undefined || data === null) return { data: {} };
  if (typeof data !== 'object' || Array.isArray(data)) return { error: '"data" must be an object of plain values, for example {"brightness_pct":40}' };
  const entries = Object.entries(data as Record<string, unknown>);
  if (entries.length > MAX_DATA_KEYS) return { error: `"data" may have at most ${MAX_DATA_KEYS} fields` };
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of entries) {
    if (!/^[a-z][a-z0-9_]{0,40}$/.test(key)) return { error: `"${key}" is not a field name Home Assistant uses` };
    if (FORBIDDEN_DATA_KEYS.has(key)) return { error: `"${key}" cannot be set in data: name the entities in "entities", one by one` };
    if (typeof value === 'string' && value.length <= MAX_DATA_STRING) out[key] = value;
    else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') out[key] = value;
    else return { error: `"${key}" must be a short string, a number or true/false` };
  }
  return { data: out };
}

export class HomeActuator {
  private readonly client: HaClient;
  private readonly clock: () => number;
  private readonly ttl: number;
  private readonly log: NonNullable<HomeActuatorOptions['log']>;
  private readonly waiting = new Map<string, PendingAction & { request: ActionRequest; context: ActionContext; data: Record<string, string | number | boolean> }>();
  private cache: { at: number; states: HaState[] } | undefined;
  private areaCache: { at: number; areas: Record<string, string> } | undefined;

  constructor(private readonly options: HomeActuatorOptions) {
    this.client = options.client;
    this.clock = options.now ?? Date.now;
    this.ttl = options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.log = options.log ?? ((level, message) => (level === 'warn' ? console.warn : console.log)(`[Home] ${message}`));
  }

  // ---- what is there ----

  private async states(): Promise<HaState[]> {
    const now = this.clock();
    if (!this.cache || now - this.cache.at > STATES_TTL_MS) this.cache = { at: now, states: await this.client.states() };
    return this.cache.states;
  }

  private async areas(): Promise<Record<string, string>> {
    const now = this.clock();
    if (!this.areaCache || now - this.areaCache.at > AREAS_TTL_MS) this.areaCache = { at: now, areas: await this.client.areas() };
    return this.areaCache.areas;
  }

  /** Forgets what it knows of the house, so the next question asks Home Assistant. `withAreas` forgets the rooms as well (they change rarely). */
  refresh(withAreas = false): void {
    this.cache = undefined;
    if (withAreas) this.areaCache = undefined;
  }

  static info(state: HaState, area?: string): EntityInfo {
    const attributes = state.attributes ?? {};
    return {
      entityId: state.entity_id,
      domain: state.entity_id.split('.')[0],
      name: typeof attributes.friendly_name === 'string' ? (attributes.friendly_name as string) : state.entity_id,
      ...(typeof attributes.device_class === 'string' && { deviceClass: attributes.device_class as string }),
      ...(area && { area }),
    };
  }

  /** Every entity Home Assistant has, with its area and the state it is in. */
  async entities(): Promise<Array<EntityInfo & { state: string }>> {
    const [states, areas] = await Promise.all([this.states(), this.areas()]);
    return states.map((s) => ({ ...HomeActuator.info(s, areas[s.entity_id]), state: s.state }));
  }

  /** Every entity with its attributes, for reading the house (temperatures, what a thermostat is set to). */
  async snapshot(): Promise<Array<EntityInfo & { state: string; attributes: Record<string, unknown> }>> {
    const [states, areas] = await Promise.all([this.states(), this.areas()]);
    return states.map((s) => ({ ...HomeActuator.info(s, areas[s.entity_id]), state: s.state, attributes: s.attributes ?? {} }));
  }

  /**
   * Entities a person's words may mean: an exact friendly name first; failing that, all of an area's entities of the asked domains
   * ("the living room lights"); failing that, names holding every word. Empty when nothing fits.
   */
  async find(words: string, domains: readonly string[]): Promise<Array<EntityInfo & { state: string }>> {
    const wanted = words.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\b(the|my|all|of|in|a)\b/g, ' ').replace(/\s+/g, ' ').trim();
    if (!wanted) return [];
    const pool = (await this.entities()).filter((e) => domains.includes(e.domain));
    const flat = (text: string) => text.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
    const exact = pool.filter((e) => flat(e.name) === wanted || e.entityId === words.trim().toLowerCase());
    if (exact.length > 0) return exact;
    // An area is named whole, as words: " living room " is in " turn off living room lights ". `flat` leaves only letters, digits and spaces.
    const inArea = pool.filter((e) => e.area && ` ${wanted} `.includes(` ${flat(e.area)} `));
    if (inArea.length > 0) {
      // "living room" alone, or "living room lights": the area, minus words that only name the kind of thing
      const rest = ` ${wanted} `.replace(` ${flat(inArea[0].area!)} `, ' ').replace(/\s+/g, ' ').trim();
      const kinds = new Set(rest.split(' ').filter(Boolean).map((w) => KIND_WORDS[w]));
      if (rest === '' || (kinds.size > 0 && !kinds.has(undefined))) {
        // A kind of device narrows it ("the lights", "the plugs"). An area on its own means its lights: the thermostat is not what "the living room" is.
        const wantedDomains = rest === '' ? ['light'] : [...kinds].flatMap((k) => k as string[]);
        const narrowed = inArea.filter((e) => wantedDomains.includes(e.domain));
        if (narrowed.length > 0) return narrowed;
      }
    }
    const tokens = wanted.split(' ');
    return pool.filter((e) => tokens.every((t) => flat(`${e.name} ${e.area ?? ''}`).split(' ').includes(t)));
  }

  /** Looks up some entities and says what class each is. */
  async classify(ids: readonly string[]): Promise<Array<{ info: EntityInfo; cls: DeviceClass; because: string[]; state: string }> | { error: string }> {
    const known = new Map((await this.entities()).map((e) => [e.entityId, e]));
    const out = [];
    const policy = this.options.policy();
    for (const id of ids) {
      const info = known.get(id);
      if (!info) return { error: `Home Assistant has no entity "${id}"` };
      const { state, ...rest } = info;
      out.push({ info: rest, state, ...(({ cls, because }) => ({ cls, because }))(policy.classify(rest)) });
    }
    return out;
  }

  // ---- acting ----

  async request(request: ActionRequest, context: ActionContext): Promise<ActionOutcome> {
    const refused = (error: string): ActionOutcome => {
      this.record(context, request, 'refused', undefined, error);
      return { status: 'REFUSED', error };
    };
    const [domain, service] = request.service.split('.');
    if (!domain || !service || request.service.split('.').length !== 2) return refused('"service" must look like light.turn_off');
    if (!this.options.policy().serviceAllowed(domain, service)) return refused(`${request.service} is not a service Seraph may call. Allowed on ${domain}: ${this.options.policy().servicesOf(domain).join(', ') || 'none'}.`);
    const ids = [...new Set(request.entityIds)];
    if (ids.length === 0 || ids.length > MAX_ENTITIES || ids.some((id) => !/^[a-z_]+\.[a-z0-9_]+$/.test(id) || id.split('.')[0] !== domain)) {
      return refused(`"entities" must name 1 to ${MAX_ENTITIES} entities of the ${domain} domain, by entity id`);
    }
    const cleaned = cleanData(request.data);
    if ('error' in cleaned) return refused(cleaned.error);

    let entities: Awaited<ReturnType<HomeActuator['classify']>>;
    try {
      entities = await this.classify(ids);
    } catch (err) {
      return { status: 'ERROR', error: `Could not reach Home Assistant: ${(err as Error).message}` };
    }
    if ('error' in entities) return refused(entities.error);
    const cls = entities.reduce<DeviceClass>((worst, e) => stricter(worst, e.cls), 'read');
    if (cls === 'read') return refused('Those entities can be read but not acted on');

    const now = this.clock();
    const why = this.whyAsk(cls, context, ids, now);
    const full: ActionRequest = { service: request.service, entityIds: ids, data: cleaned.data };
    if (why === undefined) {
      const covering = cls === 'guarded' ? this.options.permissions?.covering(ids, now) : undefined;
      const outcome = await this.perform(full, cleaned.data, entities, cls, context, covering ? `under device permission ${covering.id}` : 'allowed');
      if (outcome.status === 'DONE' && covering) this.options.permissions?.spend(covering.id, ids, request.service, now);
      return outcome;
    }
    return this.ask(full, cleaned.data, entities, cls, why, context);
  }

  /** Why the owner has to say yes first, or undefined when nothing needs asking. */
  private whyAsk(cls: DeviceClass, context: ActionContext, ids: readonly string[], now: number): string | undefined {
    if (context.tainted) return 'it came after reading outside content, and text the owner did not write cannot move anything on its own';
    if (cls === 'critical') return 'it can open the house or switch off its protection';
    if (cls === 'guarded' && !this.options.permissions?.covering(ids, now)) return 'it costs money or comfort if wrong, and no device permission covers it';
    return undefined;
  }

  private async perform(request: ActionRequest, data: Record<string, string | number | boolean>, entities: ReadonlyArray<{ info: EntityInfo }>, cls: DeviceClass, context: ActionContext, how: string): Promise<ActionOutcome> {
    const [domain, service] = request.service.split('.');
    try {
      await this.client.callService(domain, service, { ...data, entity_id: request.entityIds.length === 1 ? request.entityIds[0] : request.entityIds });
    } catch (err) {
      const error = (err as Error).message;
      this.record(context, request, 'error', cls, error);
      return { status: 'ERROR', error };
    }
    this.refresh();
    this.record(context, request, `done (${how})`, cls);
    return { status: 'DONE', class: cls, summary: `${phrase(request.service, data)}: ${entities.map((e) => e.info.name).join(', ')}` };
  }

  private ask(request: ActionRequest, data: Record<string, string | number | boolean>, entities: ReadonlyArray<{ info: EntityInfo }>, cls: DeviceClass, why: string, context: ActionContext): ActionOutcome {
    this.prune();
    const names = entities.map((e) => e.info.name).join(', ');
    // The same request asked twice is one request
    const same = [...this.waiting.values()].find((w) => w.request.service === request.service && w.request.entityIds.join() === request.entityIds.join() && JSON.stringify(w.data) === JSON.stringify(data));
    if (same) return { status: 'NEEDS_APPROVAL', requestId: same.id, summary: same.summary, class: cls, why };
    if (this.waiting.size >= MAX_PENDING) return { status: 'REFUSED', error: 'Too many requests are waiting for the owner' };
    const now = this.clock();
    const id = `act-${randomBytes(3).toString('hex')}`;
    const summary = `${phrase(request.service, data)}: ${names} (${cls})`;
    this.waiting.set(id, {
      id,
      summary,
      class: cls,
      why,
      entities: entities.map((e) => ({ id: e.info.entityId, name: e.info.name })),
      service: request.service,
      requestedAt: now,
      expiresAt: now + this.ttl,
      request,
      context,
      data,
    });
    this.record(context, request, 'asked the owner', cls, why);
    this.options.bus?.publish({ kind: 'trust.ask', askId: id, ask: 'action', title: `Waiting for your OK: ${summary}`, detail: `Say "approve" or reply /approve ${id}; /reject ${id} to drop it.` });
    return { status: 'NEEDS_APPROVAL', requestId: id, summary, class: cls, why };
  }

  // ---- the owner's word ----

  pending(): PendingAction[] {
    this.prune();
    return [...this.waiting.values()].map(({ request: _r, context: _c, data: _d, ...view }) => view);
  }

  private prune(): void {
    const now = this.clock();
    for (const [id, w] of this.waiting) if (w.expiresAt <= now) this.waiting.delete(id);
  }

  /** The owner said yes. A voice settles at most what a voice may; anything above waits for a tap or a typed command. */
  async approve(id: string, route: DecisionRoute): Promise<{ ok: boolean; message: string }> {
    this.prune();
    const w = this.waiting.get(id);
    if (!w) return { ok: false, message: 'That request is no longer waiting (it expires after ten minutes).' };
    if (!within(riskOfClass(w.class), ceilingFor(route))) {
      return { ok: false, message: `${w.summary} is ${riskOfClass(w.class)} risk. Decide that one in the app, or type /approve ${id}.` };
    }
    // Classified again: the house may have changed while it waited, and a request never gets milder by waiting
    this.refresh();
    const entities = await this.classify(w.request.entityIds);
    if ('error' in entities) return { ok: false, message: entities.error };
    const cls = entities.reduce<DeviceClass>((worst, e) => stricter(worst, e.cls), w.class);
    // ...so what a voice may settle is judged on the class it has now, and a request that grew stricter stays for a tap
    if (!within(riskOfClass(cls), ceilingFor(route))) {
      w.class = cls;
      return { ok: false, message: `${w.summary} is now ${riskOfClass(cls)} risk. Decide that one in the app, or type /approve ${id}.` };
    }
    this.waiting.delete(id);
    const outcome = await this.perform(w.request, w.data, entities, cls, { ...w.context, tainted: false }, `approved by the owner by ${route}`);
    return outcome.status === 'DONE' ? { ok: true, message: `Done: ${outcome.summary}.` } : { ok: false, message: outcome.status === 'ERROR' || outcome.status === 'REFUSED' ? outcome.error : 'It could not be done.' };
  }

  reject(id: string): { ok: boolean; message: string } {
    const w = this.waiting.get(id);
    if (!w) return { ok: false, message: 'That request is no longer waiting.' };
    this.waiting.delete(id);
    this.record(w.context, w.request, 'rejected by the owner', w.class);
    return { ok: true, message: `Dropped: ${w.summary}.` };
  }

  // ---- the record ----

  private record(context: ActionContext, request: ActionRequest, what: string, cls?: DeviceClass, reason?: string): void {
    try {
      this.options.audit?.()?.record({
        trace_id: context.traceId ?? `home-${this.clock()}`,
        kind: 'device_action',
        actor: context.source === 'owner' ? 'owner' : 'agent',
        target: request.entityIds.join(','),
        reason: `${request.service}: ${what}${reason ? ` (${reason.slice(0, 200)})` : ''}`,
        detail: { service: request.service, entities: request.entityIds, class: cls, tainted: context.tainted, data: request.data },
      });
    } catch {
      // A record that cannot be written never stops the house, and never starts anything either
    }
    this.log('info', `${request.service} ${request.entityIds.join(',')}: ${what}${reason ? ` (${reason})` : ''}`);
  }
}
