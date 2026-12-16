/**
 * Standing permissions for the house. The owner may let Seraph work some guarded devices (the thermostat, a smart plug, the blinds)
 * without asking each time: "these devices, up to this many actions a day, until this date".
 *
 * Like a permission for work, it is made only in the app, by the owner, and it ends. Unlike one, it names devices, not a profile. Three
 * limits are fixed in the code and not in the owner's hands: a permission can never name a lock, an alarm panel, a camera or a siren,
 * and the policy still rates by what a device is called, so a plug that is named for the garage door is critical whatever a pattern
 * says; and it never covers work that came after reading outside content (see `home/actuator.ts`).
 */
import { entityGlob } from '../home/policy.js';
import type { DevicePermissions } from '../home/actuator.js';
import type { DeviceGrant, DecisionRoute, TrustStore } from './store.js';

const DAY_MS = 86_400_000;
const MAX_PATTERNS = 10;
/** Domains whose devices open the house or switch off its protection: no pattern may name them. */
const NEVER_COVERED = new Set(['lock', 'alarm_control_panel', 'camera', 'siren']);
const PATTERN = /^[a-z_]+\.[a-z0-9_*]+$/;

export class DeviceError extends Error {
  constructor(message: string, readonly status: number = 400) {
    super(message);
    this.name = 'DeviceError';
  }
}

export interface DeviceGrantView extends DeviceGrant {
  active: boolean;
  actionsToday: number;
  actionsLeft: number;
}

export class DeviceTrust implements DevicePermissions {
  constructor(
    private readonly store: TrustStore,
    private readonly limits: { maxDays: number },
    private readonly clock: () => number,
    private readonly record: (kind: string, via: string, subject: string, detail: string) => void
  ) {}

  create(raw: unknown, via: DecisionRoute): DeviceGrant {
    if (via !== 'ui' && via !== 'api') throw new DeviceError('A permission for the house is made in the app, not by voice or in a chat.', 403);
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const words = Array.isArray(body.patterns) ? body.patterns : typeof body.patterns === 'string' ? body.patterns.split(',') : [];
    const patterns = [...new Set(words.map((w) => String(w).trim().toLowerCase()).filter(Boolean))];
    if (patterns.length === 0 || patterns.length > MAX_PATTERNS) throw new DeviceError(`patterns: name 1 to ${MAX_PATTERNS} devices, for example climate.living_room or switch.office_*`);
    for (const pattern of patterns) {
      if (!PATTERN.test(pattern)) throw new DeviceError(`"${pattern}" is not a device pattern: write an entity id, with * for any run of letters`);
      const domain = pattern.split('.')[0];
      if (NEVER_COVERED.has(domain)) throw new DeviceError(`A permission never covers ${domain} devices: locks, alarms, cameras and sirens always ask.`);
    }
    const maxActionsPerDay = body.maxActionsPerDay === undefined ? 20 : Number(body.maxActionsPerDay);
    if (!Number.isInteger(maxActionsPerDay) || maxActionsPerDay < 1 || maxActionsPerDay > 200) throw new DeviceError('maxActionsPerDay must be a whole number from 1 to 200');
    const days = body.days === undefined ? 7 : Number(body.days);
    if (!Number.isFinite(days) || days <= 0 || days > this.limits.maxDays) throw new DeviceError(`days must be above 0 and at most ${this.limits.maxDays}: a permission always ends`);
    const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, 200) : undefined;

    const now = this.clock();
    const grant = this.store.addDeviceGrant({ patterns, maxActionsPerDay, createdAt: now, expiresAt: now + Math.round(days * DAY_MS), createdVia: via, ...(note && { note }) });
    this.record('device.granted', via, grant.id, `${patterns.join(', ')}; ${maxActionsPerDay} a day; until ${new Date(grant.expiresAt).toISOString()}`);
    return grant;
  }

  revoke(id: string, via: DecisionRoute): DeviceGrant {
    const grant = this.store.deviceGrant(id);
    if (!grant) throw new DeviceError(`There is no device permission '${id}'`, 404);
    if (this.store.revokeDeviceGrant(id, this.clock())) this.record('device.revoked', via, id, grant.patterns.join(', '));
    return this.store.deviceGrant(id)!;
  }

  list(): DeviceGrantView[] {
    const now = this.clock();
    const since = startOfDay(now);
    return this.store.deviceGrants().map((grant) => {
      const actionsToday = this.store.deviceUsesSince(grant.id, since);
      return { ...grant, active: grant.revokedAt === undefined && grant.expiresAt > now, actionsToday, actionsLeft: Math.max(0, grant.maxActionsPerDay - actionsToday) };
    });
  }

  covering(entityIds: readonly string[], now: number): { id: string } | undefined {
    const since = startOfDay(now);
    return this.store
      .activeDeviceGrants(now)
      .find((grant) => {
        const globs = grant.patterns.map(entityGlob);
        return entityIds.every((id) => globs.some((g) => g.test(id))) && this.store.deviceUsesSince(grant.id, since) < grant.maxActionsPerDay;
      });
  }

  spend(grantId: string, entityIds: readonly string[], service: string, now: number): void {
    this.store.addDeviceUse(grantId, now, service, entityIds);
    this.record('device.auto', 'grant', grantId, `${service} ${entityIds.join(', ')}`);
  }
}

function startOfDay(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
