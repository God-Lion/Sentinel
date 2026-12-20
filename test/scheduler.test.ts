import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import type { LlmAgent } from '@google/adk';
import { setWorkspaceRoot, setRepoPath } from '../src/core/index.js';
import { ServiceError } from '../src/core/server/initiative_service.js';
import { createServer } from '../src/core/server/index.js';
import {
  CronError,
  ScheduleStore,
  Scheduler,
  nextCronTime,
  nextRun,
  parseCron,
  scheduleStoreFromEnv,
  validateSpec,
  MAX_HISTORY_PER_SCHEDULE,
  describeSpec,
  localTimeZone,
  type ScheduleLauncher,
} from '../src/core/scheduler/index.js';
import { createInitiativeService, serafort } from './support/apps.js';
import { replyFor } from './support/replies.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(iso);
const nextUtc = (expr: string, after: string) => {
  const t = nextCronTime(parseCron(expr), at(after), true);
  return t === null ? null : new Date(t).toISOString();
};

describe('cron expressions', () => {
  it('finds the next matching minute', () => {
    expect(nextUtc('*/15 * * * *', '2026-10-05T08:07:00Z')).toBe('2026-10-05T08:15:00.000Z');
    expect(nextUtc('0 9 * * *', '2026-10-05T09:00:00Z')).toBe('2026-10-06T09:00:00.000Z');
    expect(nextUtc('5/20 * * * *', '2026-10-05T08:06:00Z')).toBe('2026-10-05T08:25:00.000Z');
    expect(nextUtc('0 0 1 1 *', '2026-10-05T00:00:00Z')).toBe('2027-01-01T00:00:00.000Z');
  });

  it('knows weekdays, names and Sunday as 0 or 7', () => {
    // 2026-10-05 is a Monday
    expect(nextUtc('0 9 * * mon-fri', '2026-10-09T10:00:00Z')).toBe('2026-10-12T09:00:00.000Z');
    expect(nextUtc('0 9 * * sun', '2026-10-05T00:00:00Z')).toBe('2026-10-11T09:00:00.000Z');
    expect(nextUtc('0 9 * * 7', '2026-10-05T00:00:00Z')).toBe('2026-10-11T09:00:00.000Z');
    expect(nextUtc('0 12 15 jan,jul *', '2026-10-05T00:00:00Z')).toBe('2027-01-15T12:00:00.000Z');
  });

  it('matches either day field when both are restricted, as cron does', () => {
    // the 13th, or any Friday: Friday 2026-10-09 comes before the 13th
    expect(nextUtc('0 0 13 * fri', '2026-10-05T00:00:00Z')).toBe('2026-10-09T00:00:00.000Z');
    expect(nextUtc('0 0 13 * fri', '2026-10-09T00:00:00Z')).toBe('2026-10-13T00:00:00.000Z');
  });

  it('handles leap days and expressions that can never fire', () => {
    expect(nextUtc('0 0 29 2 *', '2026-10-05T00:00:00Z')).toBe('2028-02-29T00:00:00.000Z');
    expect(nextUtc('0 0 31 2 *', '2026-10-05T00:00:00Z')).toBeNull();
  });

  it('accepts the shortcuts', () => {
    expect(nextUtc('@hourly', '2026-10-05T08:30:00Z')).toBe('2026-10-05T09:00:00.000Z');
    expect(nextUtc('@daily', '2026-10-05T08:30:00Z')).toBe('2026-10-06T00:00:00.000Z');
    expect(nextUtc('@weekly', '2026-10-05T08:30:00Z')).toBe('2026-10-11T00:00:00.000Z');
  });

  describe('in a named time zone', () => {
    const inZone = (expr: string, zone: string, after: string) => {
      const t = nextCronTime(parseCron(expr), at(after), zone);
      return t === null ? null : new Date(t).toISOString();
    };

    it('follows the zone, including its offset from UTC', () => {
      expect(inZone('0 9 * * *', 'Asia/Kolkata', '2026-10-05T00:00:00Z')).toBe('2026-10-05T03:30:00.000Z');
      expect(inZone('0 9 * * *', 'Asia/Tokyo', '2026-10-05T00:00:00Z')).toBe('2026-10-06T00:00:00.000Z');
      expect(inZone('0 9 * * *', 'UTC', '2026-10-05T10:00:00Z')).toBe('2026-10-06T09:00:00.000Z');
    });

    it('keeps the wall-clock time across a daylight-saving change', () => {
      // New York moved to summer time at 02:00 on 2026-03-08: 9 o'clock is 14:00Z before it and 13:00Z after
      expect(inZone('0 9 * * *', 'America/New_York', '2026-03-07T00:00:00Z')).toBe('2026-03-07T14:00:00.000Z');
      expect(inZone('0 9 * * *', 'America/New_York', '2026-03-07T15:00:00Z')).toBe('2026-03-08T13:00:00.000Z');
      // and back to winter time on 2026-11-01
      expect(inZone('0 9 * * *', 'America/New_York', '2026-10-31T14:30:00Z')).toBe('2026-11-01T14:00:00.000Z');
    });

    it('reads weekdays and dates in the zone, not in UTC', () => {
      // Sydney is on summer time (UTC+11) from 2026-10-04, so Monday 2026-10-05 09:00 there is still Sunday in UTC
      expect(inZone('0 9 * * mon', 'Australia/Sydney', '2026-10-04T21:00:00Z')).toBe('2026-10-04T22:00:00.000Z');
    });

    it('still fires on the night a wall-clock time does not exist', () => {
      // Paris skips 02:00-03:00 on 2026-03-29; a 02:30 job must not be lost or loop
      const fired = inZone('30 2 * * *', 'Europe/Paris', '2026-03-28T12:00:00Z');
      expect(fired).not.toBeNull();
      expect(at(fired!)).toBeGreaterThan(at('2026-03-28T12:00:00Z'));
      expect(at(fired!)).toBeLessThan(at('2026-03-30T12:00:00Z'));
    });
  });

  it.each([
    ['* * * *', /5 fields/],
    ['61 * * * *', /out of range/],
    ['* 24 * * *', /out of range/],
    ['*/0 * * * *', /step/],
    ['5-2 * * * *', /backwards/],
    ['a * * * *', /Invalid minute/],
    ['1,,2 * * * *', /Empty/],
    ['* * * foo *', /Invalid month/],
  ])('rejects %s', (expr, message) => {
    expect(() => parseCron(expr)).toThrow(CronError);
    expect(() => parseCron(expr)).toThrow(message);
  });
});

describe('schedule specs', () => {
  const now = at('2026-10-05T08:00:00Z');

  it('canonicalises a good spec', () => {
    expect(validateSpec({ kind: 'interval', every: ' 15M ' }, now)).toEqual({ kind: 'interval', every: '15m' });
    expect(validateSpec({ kind: 'once', at: '2026-10-06T09:00:00+02:00' }, now)).toEqual({ kind: 'once', at: '2026-10-06T07:00:00.000Z' });
    expect(validateSpec({ kind: 'cron', expr: '0 9 * * 1-5', utc: true }, now)).toEqual({ kind: 'cron', expr: '0 9 * * 1-5', utc: true });
    expect(validateSpec({ kind: 'cron', expr: '0 9 * * *', timezone: ' Europe/Paris ' }, now)).toEqual({ kind: 'cron', expr: '0 9 * * *', timezone: 'Europe/Paris' });
  });

  it('says in which zone a cron schedule runs', () => {
    expect(describeSpec({ kind: 'cron', expr: '0 9 * * *', timezone: 'Europe/Paris' })).toBe("cron '0 9 * * *' (Europe/Paris)");
    expect(describeSpec({ kind: 'cron', expr: '0 9 * * *', utc: true })).toBe("cron '0 9 * * *' (UTC)");
    expect(describeSpec({ kind: 'cron', expr: '0 9 * * *' })).toBe(`cron '0 9 * * *' (server time, ${localTimeZone()})`);
  });

  it.each([
    [{ kind: 'interval', every: '30s' }, /at least 60 seconds/],
    [{ kind: 'interval', every: 'soon' }, /Invalid interval/],
    [{ kind: 'interval' }, /needs 'every'/],
    [{ kind: 'once', at: '2026-10-05T07:00:00Z' }, /in the past/],
    [{ kind: 'once', at: 'tomorrow' }, /ISO date-time/],
    [{ kind: 'cron', expr: '0 0 31 2 *' }, /never fires/],
    [{ kind: 'cron', expr: 'nope' }, /5 fields/],
    [{ kind: 'cron', expr: '0 9 * * *', timezone: 'Mars/Base' }, /Unknown time zone/],
    [{ kind: 'cron', expr: '0 9 * * *', timezone: '' }, /IANA/],
    [{ kind: 'cron', expr: '0 9 * * *', timezone: 'UTC', utc: true }, /either/],
    [{ kind: 'weekly' }, /kind must be/],
    [null, /kind must be/],
  ])('rejects %j', (spec, message) => {
    expect(() => validateSpec(spec, now)).toThrow(ServiceError);
    expect(() => validateSpec(spec, now)).toThrow(message);
  });

  it('does not replay firings an interval fell behind on', () => {
    const spec = { kind: 'interval', every: '1h' } as const;
    // due at 08:00, but it is 11:30: the next firing is 12:00, not 09:00
    expect(nextRun(spec, at('2026-10-05T08:00:00Z'), at('2026-10-05T11:30:00Z'))).toBe(at('2026-10-05T12:00:00Z'));
    // on time: one interval later, no drift
    expect(nextRun(spec, at('2026-10-05T08:00:00Z'), at('2026-10-05T08:00:05Z'))).toBe(at('2026-10-05T09:00:00Z'));
    expect(nextRun({ kind: 'once', at: '2026-10-05T08:00:00.000Z' }, now, now)).toBeNull();
  });
});

/** Stands in for the server: records launches, lets a test decide how each ends and which runs are still alive. */
function fakeLauncher() {
  const launched: Array<{ app: string; initiative: Record<string, unknown> }> = [];
  const active = new Set<string>();
  let outcome: (initiative: Record<string, unknown>) => Promise<{ status: string; summary?: string }> = async () => ({ status: 'EXECUTED_SUCCESSFULLY' });
  const launcher: ScheduleLauncher = {
    defaultApp: () => 'godlion',
    validate: (_app, initiative) => {
      if (!initiative.title) throw new ServiceError(400, 'Invalid initiative: title: Required');
    },
    launch: (app, initiative) => {
      launched.push({ app, initiative });
      return outcome(initiative);
    },
    isActive: (id) => active.has(id),
  };
  return {
    launcher,
    launched,
    active,
    ends: (fn: typeof outcome) => (outcome = fn),
  };
}

describe('the scheduler', () => {
  let clock: number;
  let store: ScheduleStore;
  let fake: ReturnType<typeof fakeLauncher>;
  let scheduler: Scheduler;
  const logged: string[] = [];

  const build = (options: Partial<ConstructorParameters<typeof Scheduler>[0]> = {}) =>
    new Scheduler({ store, launcher: fake.launcher, now: () => clock, log: (_l, m) => void logged.push(m), ...options });
  const template = { title: 'Nightly report', description: 'Summarise the day' };
  const make = (extra: Record<string, unknown> = {}) =>
    scheduler.create({ name: 'Nightly', schedule: { kind: 'interval', every: '1h' }, initiative: template, ...extra });
  const run = async () => {
    await scheduler.tick();
    await scheduler.settled();
  };

  beforeEach(() => {
    clock = at('2026-10-05T08:00:00Z');
    store = new ScheduleStore(':memory:');
    fake = fakeLauncher();
    scheduler = build();
    logged.length = 0;
  });
  afterEach(() => store.close());

  it('stores a schedule as a template and says when it fires next', () => {
    const view = make({ schedule: { kind: 'cron', expr: '0 9 * * *', utc: true }, initiative: { ...template, initiativeId: 'ignored' } });
    expect(view.app).toBe('godlion');
    expect(view.nextRunAt).toBe('2026-10-05T09:00:00.000Z');
    expect(view.upcoming).toEqual(['2026-10-06T09:00:00.000Z', '2026-10-07T09:00:00.000Z', '2026-10-08T09:00:00.000Z']);
    // The id belongs to each firing, not to the template; the requester says it came from the schedule
    expect(view.initiative).toEqual({ ...template, requestedBy: 'schedule: Nightly' });
    expect(view.overlap).toBe('skip');
    expect(view.catchUp).toBe('skip');
    expect(scheduler.list().map((s) => s.id)).toEqual([view.id]);
  });

  it('refuses what is malformed before keeping it', () => {
    expect(() => scheduler.create({ schedule: { kind: 'interval', every: '1h' }, initiative: template })).toThrow(/name is required/);
    expect(() => make({ initiative: { description: 'no title' } })).toThrow(/title/);
    expect(() => make({ initiative: 'text' })).toThrow(/must be an object/);
    expect(() => make({ overlap: 'sometimes' })).toThrow(/overlap/);
    expect(() => make({ maxRuns: 0 })).toThrow(/maxRuns/);
    expect(() => make({ schedule: { kind: 'interval', every: '10s' } })).toThrow(/at least/);
    expect(scheduler.list()).toEqual([]);
  });

  it('does nothing before the time, fires once at it, and not again for the same time', async () => {
    const { id } = make();
    clock += 59 * MIN;
    await run();
    expect(fake.launched).toHaveLength(0);

    clock += MIN;
    await run();
    await run();
    expect(fake.launched).toHaveLength(1);
    const [{ app, initiative }] = fake.launched;
    expect(app).toBe('godlion');
    expect(initiative).toMatchObject({ ...template, requestedBy: 'schedule: Nightly' });
    expect(String(initiative.initiativeId)).toMatch(new RegExp(`^${id}-`));

    const view = scheduler.get(id);
    expect(view.runCount).toBe(1);
    expect(view.lastStatus).toBe('completed');
    expect(view.lastInitiativeId).toBe(initiative.initiativeId);
    expect(view.nextRunAt).toBe('2026-10-05T10:00:00.000Z');
    expect(view.history?.map((h) => h.status)).toEqual(['completed']);
  });

  it('gives every firing its own initiative id', async () => {
    make();
    for (let i = 0; i < 3; i++) {
      clock += HOUR;
      await run();
    }
    const ids = fake.launched.map((l) => l.initiative.initiativeId);
    expect(new Set(ids).size).toBe(3);
  });

  it('records a run parked at the Co-CEO gate as suspended, not as a failure', async () => {
    const { id } = make();
    fake.ends(async () => ({ status: 'SUSPENDED_AWAITING_APPROVAL' }));
    clock += HOUR;
    await run();
    const view = scheduler.get(id);
    expect(view.lastStatus).toBe('suspended');
    expect(view.failures).toBe(0);
    expect(view.enabled).toBe(true);
  });

  describe('overlap', () => {
    it('skips a firing while the previous run is still alive, and fires again once it is not', async () => {
      const { id } = make();
      clock += HOUR;
      await run();
      const first = String(fake.launched[0].initiative.initiativeId);
      fake.active.add(first);

      clock += HOUR;
      await run();
      expect(fake.launched).toHaveLength(1);
      expect(scheduler.get(id).history?.[0]).toMatchObject({ status: 'skipped' });
      expect(scheduler.get(id).history?.[0].detail).toMatch(/still running or waiting/);

      fake.active.delete(first);
      clock += HOUR;
      await run();
      expect(fake.launched).toHaveLength(2);
    });

    it('fires regardless when the schedule allows overlap', async () => {
      make({ overlap: 'allow' });
      clock += HOUR;
      await run();
      fake.active.add(String(fake.launched[0].initiative.initiativeId));
      clock += HOUR;
      await run();
      expect(fake.launched).toHaveLength(2);
    });
  });

  describe('downtime', () => {
    it('does not replay a firing missed by more than the grace period, and says so', async () => {
      const { id } = make();
      clock += 5 * HOUR + 30 * MIN; // the server was off since 08:00
      await run();
      expect(fake.launched).toHaveLength(0);
      const view = scheduler.get(id);
      expect(view.history?.[0]).toMatchObject({ status: 'missed' });
      expect(view.lastStatus).toBe('missed');
      // Next is the first in the future, not a backlog of five
      expect(view.nextRunAt).toBe('2026-10-05T14:00:00.000Z');
    });

    it('runs a late firing once when the schedule asks for catch-up', async () => {
      make({ catchUp: 'run-once' });
      clock += 5 * HOUR + 30 * MIN;
      await run();
      await run();
      expect(fake.launched).toHaveLength(1);
    });

    it('still runs a firing that is only a little late', async () => {
      make();
      clock += HOUR + 2 * MIN;
      await run();
      expect(fake.launched).toHaveLength(1);
    });

    it('closes firings a dead process left running', () => {
      const { id } = make();
      store.addRun({ scheduleId: id, initiativeId: 'x', scheduledFor: clock, startedAt: clock, finishedAt: null, status: 'running' });
      scheduler.start();
      scheduler.stop();
      expect(scheduler.get(id).history?.[0]).toMatchObject({ status: 'failed', detail: 'interrupted by a server restart' });
    });
  });

  describe('one-off and bounded schedules', () => {
    it('fires a once-schedule a single time and then switches it off', async () => {
      const { id } = make({ schedule: { kind: 'once', at: '2026-10-05T09:00:00Z' } });
      clock = at('2026-10-05T09:00:10Z');
      await run();
      clock += DAY;
      await run();
      expect(fake.launched).toHaveLength(1);
      const view = scheduler.get(id);
      expect(view.enabled).toBe(false);
      expect(view.nextRunAt).toBeNull();
    });

    it('runs a once-schedule late after downtime, since there is no next time to wait for', async () => {
      make({ schedule: { kind: 'once', at: '2026-10-05T09:00:00Z' } });
      clock = at('2026-10-05T20:00:00Z');
      await run();
      expect(fake.launched).toHaveLength(1);
    });

    it('stops after maxRuns', async () => {
      const { id } = make({ maxRuns: 2 });
      for (let i = 0; i < 4; i++) {
        clock += HOUR;
        await run();
      }
      expect(fake.launched).toHaveLength(2);
      expect(scheduler.get(id)).toMatchObject({ enabled: false, runCount: 2 });
    });

    it('does not fire a disabled schedule', async () => {
      make({ enabled: false });
      clock += DAY;
      await run();
      expect(fake.launched).toHaveLength(0);
    });
  });

  describe('failures', () => {
    it('switches a schedule off after repeated failures, so it stops spending', async () => {
      const { id } = make();
      fake.ends(async () => {
        throw new Error('model is down');
      });
      for (let i = 0; i < 5; i++) {
        clock += HOUR;
        await run();
      }
      expect(fake.launched).toHaveLength(3);
      const view = scheduler.get(id);
      expect(view.enabled).toBe(false);
      expect(view.failures).toBe(3);
      expect(view.lastError).toMatch(/model is down.*switched off after 3 failures/);
    });

    it('counts failures in a row, not in total', async () => {
      const { id } = make();
      let fail = true;
      fake.ends(async () => (fail ? { status: 'FAILED_EXECUTION', summary: 'quality gate failed' } : { status: 'EXECUTED_SUCCESSFULLY' }));
      for (let i = 0; i < 2; i++) {
        clock += HOUR;
        await run();
      }
      expect(scheduler.get(id).failures).toBe(2);
      fail = false;
      clock += HOUR;
      await run();
      expect(scheduler.get(id)).toMatchObject({ failures: 0, enabled: true, lastStatus: 'completed', lastError: null });
    });

    it('survives a launcher that throws synchronously', async () => {
      const { id } = make();
      fake.launcher.launch = () => {
        throw new Error('no such application');
      };
      clock += HOUR;
      await run();
      expect(scheduler.get(id)).toMatchObject({ lastStatus: 'failed', lastError: 'no such application' });
    });

    it('keeps firing the other schedules when one cannot be fired', async () => {
      const a = make({ name: 'A' });
      make({ name: 'B' });
      fake.ends(async (initiative) => {
        if (String(initiative.initiativeId).startsWith(a.id)) throw new Error('A broke');
        return { status: 'EXECUTED_SUCCESSFULLY' };
      });
      clock += HOUR;
      await run();
      expect(fake.launched).toHaveLength(2);
    });
  });

  describe('running by hand and editing', () => {
    it('runs now without moving the timetable or using up maxRuns', async () => {
      const { id, nextRunAt } = make({ maxRuns: 1 });
      const { initiativeId } = scheduler.runNow(id);
      await scheduler.settled();
      expect(fake.launched).toHaveLength(1);
      expect(fake.launched[0].initiative.initiativeId).toBe(initiativeId);
      expect(scheduler.get(id)).toMatchObject({ nextRunAt, runCount: 0, enabled: true, lastStatus: 'completed' });
    });

    it('refuses to run now over a run that is still alive', async () => {
      const { id } = make();
      scheduler.runNow(id);
      await scheduler.settled();
      fake.active.add(String(fake.launched[0].initiative.initiativeId));
      expect(() => scheduler.runNow(id)).toThrow(/still running/);
    });

    it('starts from now when the timetable changes or the schedule is switched back on', () => {
      const { id } = make({ schedule: { kind: 'cron', expr: '0 9 * * *', utc: true } });
      expect(scheduler.update(id, { schedule: { kind: 'cron', expr: '30 18 * * *', utc: true } }).nextRunAt).toBe('2026-10-05T18:30:00.000Z');

      scheduler.update(id, { enabled: false });
      expect(scheduler.get(id)).toMatchObject({ enabled: false, nextRunAt: null, upcoming: [] });

      clock += 3 * DAY;
      expect(scheduler.update(id, { enabled: true }).nextRunAt).toBe('2026-10-08T18:30:00.000Z');
    });

    it('clears the failure count when a switched-off schedule is switched on', async () => {
      const { id } = make();
      fake.ends(async () => {
        throw new Error('down');
      });
      for (let i = 0; i < 3; i++) {
        clock += HOUR;
        await run();
      }
      expect(scheduler.get(id).enabled).toBe(false);
      expect(scheduler.update(id, { enabled: true })).toMatchObject({ enabled: true, failures: 0, lastError: null });
    });

    it('will not switch on a once-schedule whose time has passed', async () => {
      const { id } = make({ schedule: { kind: 'once', at: '2026-10-05T09:00:00Z' } });
      clock = at('2026-10-05T09:00:10Z');
      await run();
      expect(() => scheduler.update(id, { enabled: true })).toThrow(/no future time/);
    });

    it('revalidates a changed initiative', () => {
      const { id } = make();
      expect(() => scheduler.update(id, { initiative: { description: 'x' } })).toThrow(/title/);
      expect(scheduler.update(id, { initiative: { title: 'New', description: 'x' } }).initiative.title).toBe('New');
    });

    it('deletes a schedule and its history, and answers 404 for strangers', async () => {
      const { id } = make();
      clock += HOUR;
      await run();
      scheduler.remove(id);
      expect(scheduler.list()).toEqual([]);
      expect(store.history(id)).toEqual([]);
      expect(() => scheduler.get(id)).toThrow(/Unknown schedule/);
      expect(() => scheduler.remove(id)).toThrow(ServiceError);
    });

    it('limits how many schedules may exist', () => {
      scheduler = build({ maxSchedules: 2 });
      make({ name: 'A' });
      make({ name: 'B' });
      expect(() => make({ name: 'C' })).toThrow(/At most 2/);
    });
  });

  describe('the end of a firing that waited for the Co-CEO', () => {
    /** A schedule whose latest firing is parked at the gate. */
    const suspend = async (extra: Record<string, unknown> = {}) => {
      const { id } = make(extra);
      fake.ends(async () => ({ status: 'SUSPENDED_AWAITING_APPROVAL' }));
      clock += HOUR;
      await run();
      const initiativeId = String(fake.launched.at(-1)!.initiative.initiativeId);
      fake.active.add(initiativeId);
      return { id, initiativeId };
    };

    it('is written back when the Co-CEO approves and the run completes', async () => {
      const { id, initiativeId } = await suspend();
      expect(scheduler.get(id).history?.[0].status).toBe('suspended');
      scheduler.recordOutcome(initiativeId, { status: 'EXECUTED_SUCCESSFULLY', summary: 'run finished: EXECUTED_SUCCESSFULLY' });
      const view = scheduler.get(id);
      expect(view.history?.[0]).toMatchObject({ status: 'completed', detail: 'run finished: EXECUTED_SUCCESSFULLY' });
      expect(view.history?.[0].finishedAt).not.toBeNull();
      expect(view).toMatchObject({ lastStatus: 'completed', failures: 0 });
    });

    it('records a rejection as rejected, which is neither a failure nor a success', async () => {
      const { id, initiativeId } = await suspend();
      scheduler.recordOutcome(initiativeId, { status: 'REJECTED' });
      expect(scheduler.get(id)).toMatchObject({ lastStatus: 'rejected', failures: 0, enabled: true });
    });

    it('counts a run that broke after approval as a failure', async () => {
      const { id, initiativeId } = await suspend();
      scheduler.recordOutcome(initiativeId, { status: 'FAILED_EXECUTION', summary: 'quality gate failed' });
      expect(scheduler.get(id)).toMatchObject({ lastStatus: 'failed', failures: 1, lastError: 'quality gate failed' });

      const second = await suspend();
      scheduler.recordOutcome(second.initiativeId, { error: new Error('model is down') });
      expect(scheduler.get(second.id).history?.[0]).toMatchObject({ status: 'failed', detail: 'model is down' });
    });

    it('records a stop by the operator as cancelled, not as a failure', async () => {
      const { id, initiativeId } = await suspend();
      const stopped = Object.assign(new Error('The run was stopped by the operator.'), { name: 'RunCancelledError' });
      scheduler.recordOutcome(initiativeId, { error: stopped });
      expect(scheduler.get(id)).toMatchObject({ lastStatus: 'cancelled', failures: 0 });
    });

    it('does not let an older firing overwrite the status of a newer one', async () => {
      const { id, initiativeId } = await suspend({ overlap: 'allow' });
      fake.ends(async () => ({ status: 'EXECUTED_SUCCESSFULLY' }));
      clock += HOUR;
      await run();
      expect(scheduler.get(id).lastStatus).toBe('completed');

      scheduler.recordOutcome(initiativeId, { status: 'FAILED_EXECUTION' });
      const view = scheduler.get(id);
      expect(view.history?.find((h) => h.initiativeId === initiativeId)?.status).toBe('failed');
      expect(view).toMatchObject({ lastStatus: 'completed', failures: 0 });
    });

    it('ignores initiatives no schedule made and firings that are not waiting', async () => {
      const { id, initiativeId } = await suspend();
      scheduler.recordOutcome('typed-by-hand', { status: 'EXECUTED_SUCCESSFULLY' });
      scheduler.recordOutcome(initiativeId, { status: 'EXECUTED_SUCCESSFULLY' });
      scheduler.recordOutcome(initiativeId, { status: 'FAILED_EXECUTION' });
      expect(scheduler.get(id).history?.[0].status).toBe('completed');
    });

    it('stays suspended when the decision parks the run again', async () => {
      const { id, initiativeId } = await suspend();
      scheduler.recordOutcome(initiativeId, { status: 'SUSPENDED_AWAITING_APPROVAL' });
      expect(scheduler.get(id).history?.[0].status).toBe('suspended');
    });

    it('expires a firing whose run is gone, so it is not shown as waiting forever', async () => {
      const { id, initiativeId } = await suspend();
      await run();
      expect(scheduler.get(id).history?.[0].status).toBe('suspended');

      fake.active.delete(initiativeId); // it waited too long, or the server lost it
      await run();
      expect(scheduler.get(id).history?.[0]).toMatchObject({ status: 'expired' });
      expect(scheduler.get(id)).toMatchObject({ lastStatus: 'expired', failures: 0 });
    });
  });

  it('records a run the operator stopped as cancelled, and does not count it against the schedule', async () => {
    const { id } = make();
    fake.ends(async () => {
      throw Object.assign(new Error('The run was stopped by the operator.'), { name: 'RunCancelledError' });
    });
    for (let i = 0; i < 4; i++) {
      clock += HOUR;
      await run();
    }
    expect(scheduler.get(id)).toMatchObject({ lastStatus: 'cancelled', failures: 0, enabled: true });
    expect(fake.launched).toHaveLength(4);
  });

  describe('two servers sharing one schedule file', () => {
    it('fire a due schedule once between them', async () => {
      const other = build();
      make();
      clock += HOUR;
      await scheduler.tick();
      await other.tick();
      await Promise.all([scheduler.settled(), other.settled()]);
      expect(fake.launched).toHaveLength(1);
      expect([scheduler.active, other.active]).toEqual([true, false]);
    });

    it('lets the standby take over when the holder stops renewing', async () => {
      const other = build();
      make();
      clock += HOUR;
      await scheduler.tick();
      await scheduler.settled();
      await other.tick();
      expect(other.active).toBe(false);

      // The holder dies: no more ticks. Its lease runs out after a minute.
      clock += 30_000;
      await other.tick();
      expect(other.active).toBe(false);
      expect(fake.launched).toHaveLength(1);

      clock += MIN;
      await other.tick();
      await other.settled();
      expect(other.active).toBe(true);
      // nothing is due yet; the next firing, an hour after the first, is the standby's to fire
      expect(fake.launched).toHaveLength(1);
      clock += HOUR;
      await other.tick();
      await other.settled();
      expect(fake.launched).toHaveLength(2);
      // The old holder, back from the dead, finds it has lost the lease and does not fire
      await scheduler.tick();
      expect(scheduler.active).toBe(false);
    });

    it('hands over at once on a clean shutdown', async () => {
      const other = build();
      make();
      await scheduler.tick();
      await other.tick();
      expect(other.active).toBe(false);

      scheduler.stop();
      expect(scheduler.active).toBe(false);
      await other.tick();
      expect(other.active).toBe(true);
    });

    it('leaves a firing that is still running on the standby alone when it takes over', async () => {
      const other = build();
      const { id } = make();
      other.runNow(id); // a run the standby started by hand and is still waiting on
      const [row] = store.history(id);
      expect(row.status).toBe('running');
      store.addRun({ scheduleId: id, initiativeId: 'dead', scheduledFor: clock, startedAt: clock, finishedAt: null, status: 'running' });

      await other.tick(); // the standby becomes the holder and clears the dead server's firing
      const statuses = Object.fromEntries(store.history(id).map((h) => [h.initiativeId, h.status]));
      expect(statuses.dead).toBe('failed');
      await other.settled();
      expect(store.history(id).find((h) => h.id === row.id)?.status).toBe('completed');
    });
  });

  it('remembers only the latest firings of a schedule', () => {
    const { id } = make();
    for (let i = 0; i < MAX_HISTORY_PER_SCHEDULE + 10; i++) {
      store.addRun({ scheduleId: id, initiativeId: `i-${i}`, scheduledFor: i, startedAt: i, finishedAt: i, status: 'completed' });
    }
    const history = store.history(id, 1000);
    expect(history).toHaveLength(MAX_HISTORY_PER_SCHEDULE);
    expect(history[0].initiativeId).toBe(`i-${MAX_HISTORY_PER_SCHEDULE + 9}`);
  });

  it('keeps schedules across a restart', async () => {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'sched-db-')), 'schedules.db');
    try {
      const first = new ScheduleStore(file);
      const { id } = new Scheduler({ store: first, launcher: fake.launcher, now: () => clock, log: () => {} }).create({
        name: 'Durable',
        schedule: { kind: 'interval', every: '1h' },
        initiative: template,
      });
      first.close();

      const second = new ScheduleStore(file);
      const again = new Scheduler({ store: second, launcher: fake.launcher, now: () => clock + HOUR, log: () => {} });
      await again.tick();
      await again.settled();
      expect(fake.launched).toHaveLength(1);
      expect(again.get(id).name).toBe('Durable');
      second.close();
    } finally {
      await fs.rm(path.dirname(file), { recursive: true, force: true });
    }
  });
});

describe('the schedule database setting', () => {
  it('is off when PIPELINE_SCHEDULE_DB says so, and opened lazily otherwise', async () => {
    expect(scheduleStoreFromEnv({ PIPELINE_SCHEDULE_DB: 'off' } as NodeJS.ProcessEnv)).toBeUndefined();
    expect(scheduleStoreFromEnv({ PIPELINE_SCHEDULE_DB: 'No' } as NodeJS.ProcessEnv)).toBeUndefined();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sched-env-'));
    try {
      const store = scheduleStoreFromEnv({ PIPELINE_SCHEDULE_DB: path.join(dir, 'never-opened.db') } as NodeJS.ProcessEnv);
      expect(store).toBeInstanceOf(ScheduleStore);
      await expect(fs.access(path.join(dir, 'never-opened.db'))).rejects.toThrow();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('/api/schedules', () => {
  let workspace: string;
  let server: ReturnType<typeof createServer>;
  let base: string;
  let store: ScheduleStore;
  const asked: string[] = [];

  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'x-pipeline-client': 'ui', ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const waitFor = async (id: string, done: (view: any) => boolean) => {
    for (let i = 0; i < 200; i++) {
      const { body } = await call('GET', `/api/schedules/${id}`);
      if (done(body)) return body;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`schedule ${id} never reached the expected state`);
  };
  /** `gated`: a profile with a Human Approval gate (serafort), for the tests about runs that wait for a decision. */
  const listen = async (schedules = true, gated = false) => {
    const runAgent = async (agent: LlmAgent) => (asked.push(agent.name), replyFor(agent.name, `[${agent.name}] ok`));
    const service = (gated ? serafort : { createInitiativeService }).createInitiativeService({ runAgent });
    store = new ScheduleStore(':memory:');
    server = createServer(service, schedules ? { schedules: { store, autoStart: false } } : {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const initiative = (extra: Record<string, unknown> = {}) => ({
    title: 'Scheduled change',
    description: 'Runs through the real pipeline with a stubbed model',
    targetDirectory: 'src',
    workspaceRoot: workspace,
    fileMutations: [{ filePath: 'src/hello.ts', content: 'export const hello = 1;' }],
    ...extra,
  });

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'sched-ws-'));
    setWorkspaceRoot(workspace);
    setRepoPath(workspace);
    asked.length = 0;
  });
  afterEach(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    setWorkspaceRoot(process.cwd());
    setRepoPath(process.cwd());
    await fs.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('creates, lists, runs, edits and deletes a schedule, and a firing runs the real pipeline', async () => {
    await listen();
    const created = await call('POST', '/api/schedules', {
      name: 'Hello writer',
      schedule: { kind: 'cron', expr: '0 3 * * *' },
      initiative: initiative(),
    });
    expect(created.status).toBe(201);
    const id: string = created.body.id;
    expect(created.body.app).toBe('default');
    expect(created.body.upcoming).toHaveLength(3);

    expect((await call('GET', '/api/schedules')).body.schedules.map((s: any) => s.id)).toEqual([id]);
    expect((await call('GET', '/api/schedules?app=other')).body.schedules).toEqual([]);

    const started = await call('POST', `/api/schedules/${id}/run`);
    expect(started.status).toBe(202);
    const done = await waitFor(id, (v) => v.lastStatus !== 'running');
    expect(done.lastStatus).toBe('completed');
    expect(done.history[0]).toMatchObject({ status: 'completed', initiativeId: started.body.initiativeId });
    expect(await fs.readFile(path.join(workspace, 'src/hello.ts'), 'utf-8')).toBe('export const hello = 1;');
    expect(asked).toContain('ProductManagerAgent');

    // The firing is an ordinary run: its events can be re-attached through the journal
    const events = await fetch(`${base}/api/initiatives/${started.body.initiativeId}/events`, { headers: { 'x-pipeline-client': 'ui' } });
    expect(await events.text()).toContain('event: result');

    expect((await call('PATCH', `/api/schedules/${id}`, { enabled: false })).body).toMatchObject({ enabled: false, nextRunAt: null });
    expect((await call('DELETE', `/api/schedules/${id}`)).body).toEqual({ deleted: id });
    expect((await call('GET', `/api/schedules/${id}`)).status).toBe(404);
  });

  it('still stops a high-impact scheduled run at the Co-CEO gate, before any change is made', async () => {
    await listen(true, true);
    const { body } = await call('POST', '/api/schedules', {
      name: 'Risky',
      schedule: { kind: 'interval', every: '1h' },
      initiative: initiative({ isHighImpact: true }),
    });
    const started = await call('POST', `/api/schedules/${body.id}/run`);
    const done = await waitFor(body.id, (v) => v.lastStatus !== 'running');
    expect(done.lastStatus).toBe('suspended');
    expect(await fs.access(path.join(workspace, 'src/hello.ts')).then(() => true, () => false)).toBe(false);

    // The next hand-started run is refused while this one waits for a decision
    const again = await call('POST', `/api/schedules/${body.id}/run`);
    expect(again.status).toBe(409);

    // The Co-CEO decides it like any other initiative
    const decision = await fetch(`${base}/api/initiatives/${started.body.initiativeId}/decision`, {
      method: 'POST',
      headers: { 'x-pipeline-client': 'ui', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'REJECTED', justification: 'not now' }),
    });
    expect(await decision.text()).toContain('REJECTED');

    // The schedule learns how the firing ended
    const ended = await waitFor(body.id, (v) => v.lastStatus !== 'suspended');
    expect(ended.lastStatus).toBe('rejected');
    expect(ended.history[0]).toMatchObject({ status: 'rejected', initiativeId: started.body.initiativeId });
    expect(ended.failures).toBe(0);
  });

  it('writes an approved, finished run back to its schedule', async () => {
    await listen(true, true);
    const { body } = await call('POST', '/api/schedules', { name: 'Approved', schedule: { kind: 'interval', every: '1h' }, initiative: initiative({ isHighImpact: true }) });
    const started = await call('POST', `/api/schedules/${body.id}/run`);
    await waitFor(body.id, (v) => v.lastStatus === 'suspended');

    const decision = await fetch(`${base}/api/initiatives/${started.body.initiativeId}/decision`, {
      method: 'POST',
      headers: { 'x-pipeline-client': 'ui', 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'APPROVED', decidedBy: 'Co-CEO' }),
    });
    expect(await decision.text()).toContain('EXECUTED_SUCCESSFULLY');
    const ended = await waitFor(body.id, (v) => v.lastStatus !== 'suspended');
    expect(ended.lastStatus).toBe('completed');
    expect(ended.history[0].detail).toMatch(/EXECUTED_SUCCESSFULLY/);
    expect(await fs.readFile(path.join(workspace, 'src/hello.ts'), 'utf-8')).toBe('export const hello = 1;');
  });

  it('writes a stop of a run waiting for the Co-CEO back to its schedule', async () => {
    await listen(true, true);
    const { body } = await call('POST', '/api/schedules', { name: 'Stopped', schedule: { kind: 'interval', every: '1h' }, initiative: initiative({ isHighImpact: true }) });
    const started = await call('POST', `/api/schedules/${body.id}/run`);
    await waitFor(body.id, (v) => v.lastStatus === 'suspended');

    const stop = await call('POST', `/api/initiatives/${started.body.initiativeId}/cancel`);
    expect(stop.body.status).toBe('CANCELLED');
    const ended = await waitFor(body.id, (v) => v.lastStatus !== 'suspended');
    expect(ended).toMatchObject({ lastStatus: 'cancelled', failures: 0 });
  });

  it('says which time zone the server uses and whether it is the one firing schedules', async () => {
    await listen();
    const { body } = await call('GET', '/api/schedules');
    expect(body.zone).toBe(localTimeZone());
    expect(body.active).toBe(false); // the clock is not running in this test
  });

  it('takes a cron schedule in a named time zone', async () => {
    await listen();
    const ok = await call('POST', '/api/schedules', {
      name: 'Paris morning',
      schedule: { kind: 'cron', expr: '0 9 * * *', timezone: 'Europe/Paris' },
      initiative: initiative(),
    });
    expect(ok.status).toBe(201);
    expect(ok.body.when).toBe("cron '0 9 * * *' (Europe/Paris)");
    const parisHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hour: 'numeric', hour12: false }).format(new Date(ok.body.nextRunAt)));
    expect(parisHour).toBe(9);

    const bad = await call('POST', '/api/schedules', { name: 'x', schedule: { kind: 'cron', expr: '0 9 * * *', timezone: 'Nowhere/Land' }, initiative: initiative() });
    expect(bad.status).toBe(400);
  });

  it('rejects what the pipeline would reject', async () => {
    await listen();
    const bad = await call('POST', '/api/schedules', { name: 'Bad', schedule: { kind: 'interval', every: '1h' }, initiative: { description: 'no title' } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/Invalid initiative/);
    const unknownApp = await call('POST', '/api/schedules', { name: 'X', app: 'ghost', schedule: { kind: 'interval', every: '1h' }, initiative: initiative() });
    expect(unknownApp.status).toBe(404);
    expect((await call('POST', '/api/schedules', { name: 'X', schedule: { kind: 'cron', expr: 'x' }, initiative: initiative() })).status).toBe(400);
  });

  it('answers 404 when scheduling is off', async () => {
    await listen(false);
    const res = await call('GET', '/api/schedules');
    expect(res.status).toBe(404);
    expect(res.body.error).toMatch(/turned off/);
  });
});
