import { describe, it, expect, beforeEach } from 'vitest';
import { HomeActuator, type ActionContext } from '../src/core/home/actuator.js';
import { buildPolicy, DEFAULT_POLICY_FILE } from '../src/core/home/policy.js';
import { PresenceBus, type Happening } from '../src/core/presence/bus.js';
import type { AuditEvent } from '../src/core/a2a/audit.js';
import { FakeHa } from './support/fake_ha.js';

const owner: ActionContext = { source: 'owner', tainted: false };
const agent: ActionContext = { source: 'agent', tainted: false };
const tainted: ActionContext = { source: 'agent', tainted: true };

describe('Seraph acting on the house', () => {
  let ha: FakeHa;
  let actuator: HomeActuator;
  let clock: number;
  let audit: AuditEvent[];
  let events: Happening[];
  let covered: string[] = [];
  let spent: Array<{ id: string; entities: readonly string[]; service: string }>;

  beforeEach(() => {
    ha = new FakeHa();
    clock = 1_000_000;
    audit = [];
    events = [];
    spent = [];
    covered = [];
    const bus = new PresenceBus({ now: () => clock, log: () => undefined });
    bus.subscribe((e) => events.push(e));
    actuator = new HomeActuator({
      client: ha,
      policy: () => buildPolicy(DEFAULT_POLICY_FILE),
      permissions: {
        covering: (ids) => (ids.every((id) => covered.includes(id)) ? { id: 'd-1' } : undefined),
        spend: (id, entities, service) => void spent.push({ id, entities, service }),
      },
      audit: () => ({ record: (e) => void audit.push(e) }),
      bus,
      now: () => clock,
      log: () => undefined,
    });
  });

  const act = (service: string, entityIds: string[], data?: Record<string, unknown>, context: ActionContext = owner) => actuator.request({ service, entityIds, data }, context);

  describe('what goes ahead', () => {
    it('a light, at once, with the entity and the data in the call', async () => {
      const result = await act('light.turn_on', ['light.kitchen'], { brightness_pct: 40 });
      expect(result).toMatchObject({ status: 'DONE', class: 'reversible' });
      expect(ha.calls).toEqual([{ domain: 'light', service: 'turn_on', data: { brightness_pct: 40, entity_id: 'light.kitchen' } }]);
      expect((result as { summary: string }).summary).toBe('turn on (brightness pct 40): Kitchen Light');
    });

    it('several lights as one call, named one by one', async () => {
      await act('light.turn_off', ['light.living_room_lamp', 'light.living_room_ceiling']);
      expect(ha.calls[0].data).toEqual({ entity_id: ['light.living_room_lamp', 'light.living_room_ceiling'] });
    });

    it('a thermostat when a device permission covers it, and counts it against the permission', async () => {
      covered = ['climate.living_room'];
      const result = await act('climate.set_temperature', ['climate.living_room'], { temperature: 21 }, agent);
      expect(result).toMatchObject({ status: 'DONE', class: 'guarded' });
      expect(spent).toEqual([{ id: 'd-1', entities: ['climate.living_room'], service: 'climate.set_temperature' }]);
      expect(audit[0].reason).toMatch(/done \(under device permission d-1\)/);
    });

    it('does not count a light against a permission', async () => {
      await act('light.turn_off', ['light.kitchen']);
      expect(spent).toEqual([]);
    });
  });

  describe('what waits for the owner', () => {
    it('a thermostat nobody gave permission for', async () => {
      const result = await act('climate.set_temperature', ['climate.living_room'], { temperature: 24 });
      expect(result).toMatchObject({ status: 'NEEDS_APPROVAL', class: 'guarded' });
      expect(ha.calls).toEqual([]);
      expect(actuator.pending()).toEqual([expect.objectContaining({ class: 'guarded', service: 'climate.set_temperature', entities: [{ id: 'climate.living_room', name: 'Living Room Thermostat' }] })]);
    });

    it('a lock, a garage door, an alarm and a camera, whoever asks and however it is worded', async () => {
      for (const [service, entity] of [
        ['lock.unlock', 'lock.front_door'],
        ['lock.lock', 'lock.front_door'],
        ['cover.open_cover', 'cover.garage_door'],
        ['alarm_control_panel.alarm_disarm', 'alarm_control_panel.home'],
      ] as const) {
        const result = await act(service, [entity], undefined, owner);
        expect(result.status, service).toBe('NEEDS_APPROVAL');
      }
      expect(ha.calls).toEqual([]);
      expect(actuator.pending().map((p) => p.class)).toEqual(['critical', 'critical', 'critical', 'critical']);
    });

    it('a plug that is named for the garage door, because it is the garage door', async () => {
      covered = ['switch.garage_opener'];
      const result = await act('switch.turn_on', ['switch.garage_opener']);
      expect(result).toMatchObject({ status: 'NEEDS_APPROVAL', class: 'critical' });
      expect(ha.calls).toEqual([]);
    });

    it('is never covered by a device permission when it is critical', async () => {
      covered = ['lock.front_door'];
      expect((await act('lock.unlock', ['lock.front_door'])).status).toBe('NEEDS_APPROVAL');
    });

    it('the strictest of several: one lock among lights holds them all', async () => {
      // A call names one domain, so the mix is of devices of the same domain: a light and a light named for a camera
      ha.add('light.porch_cam_spot', 'off', { friendly_name: 'Porch Cam Spotlight' });
      const result = await act('light.turn_on', ['light.kitchen', 'light.porch_cam_spot']);
      expect(result).toMatchObject({ status: 'NEEDS_APPROVAL', class: 'critical' });
      expect(ha.calls).toEqual([]);
    });

    it('anything at all, a light included, after the run read outside content', async () => {
      const result = await act('light.turn_off', ['light.kitchen'], undefined, tainted);
      expect(result).toMatchObject({ status: 'NEEDS_APPROVAL', class: 'reversible' });
      expect(result).toMatchObject({ why: expect.stringMatching(/outside content.*did not write/) });
      expect(ha.calls).toEqual([]);
    });

    it('even a guarded device the owner gave a permission for, after outside content', async () => {
      covered = ['climate.living_room'];
      expect((await act('climate.set_temperature', ['climate.living_room'], { temperature: 22 }, tainted)).status).toBe('NEEDS_APPROVAL');
      expect(spent).toEqual([]);
    });

    it('with a summary built from the device\'s name and class, never from words a model wrote', async () => {
      const result = (await act('lock.unlock', ['lock.front_door'], undefined, agent)) as { summary: string };
      expect(result.summary).toBe('unlock: Front Door (critical)');
    });

    it('is announced once on the presence bus and written to the audit log', async () => {
      const result = (await act('lock.unlock', ['lock.front_door'], undefined, agent)) as { requestId: string };
      const asks = events.filter((e) => e.kind === 'trust.ask');
      expect(asks).toEqual([expect.objectContaining({ ask: 'action', askId: result.requestId, title: expect.stringContaining('unlock: Front Door (critical)') })]);
      expect(audit[0]).toMatchObject({ kind: 'device_action', actor: 'agent', target: 'lock.front_door', detail: expect.objectContaining({ class: 'critical', tainted: false }) });
      expect(audit[0].reason).toMatch(/asked the owner/);
    });

    it('is one request however many times it is asked', async () => {
      const a = (await act('lock.unlock', ['lock.front_door'])) as { requestId: string };
      const b = (await act('lock.unlock', ['lock.front_door'])) as { requestId: string };
      expect(b.requestId).toBe(a.requestId);
      expect(actuator.pending()).toHaveLength(1);
      expect(events.filter((e) => e.kind === 'trust.ask')).toHaveLength(1);
      expect((await act('lock.lock', ['lock.front_door'])) as { requestId: string }).not.toMatchObject({ requestId: a.requestId });
    });

    it('is forgotten after ten minutes', async () => {
      const { requestId } = (await act('lock.unlock', ['lock.front_door'])) as { requestId: string };
      clock += 9 * 60_000;
      expect(actuator.pending()).toHaveLength(1);
      clock += 2 * 60_000;
      expect(actuator.pending()).toEqual([]);
      expect(await actuator.approve(requestId, 'ui')).toMatchObject({ ok: false, message: expect.stringMatching(/no longer waiting/) });
      expect(ha.calls).toEqual([]);
    });
  });

  describe('what is refused', () => {
    const refused = async (service: string, entities: string[], data?: Record<string, unknown>, match?: RegExp) => {
      const result = await act(service, entities, data);
      expect(result.status, `${service} ${entities}`).toBe('REFUSED');
      if (match) expect((result as { error: string }).error).toMatch(match);
      expect(ha.calls).toEqual([]);
    };

    it('a service the policy does not list', async () => {
      await refused('homeassistant.restart', ['light.kitchen'], undefined, /not a service Seraph may call/);
      await refused('light.reload', ['light.kitchen']);
      await refused('shell_command.run', ['light.kitchen']);
      await refused('light.turn_on.extra', ['light.kitchen'], undefined, /must look like/);
      await refused('turn_on', ['light.kitchen'], undefined, /must look like/);
    });

    it('a service on something that can only be read', async () => {
      await refused('sensor.turn_on', ['sensor.living_room_temperature']);
    });

    it('targets that are not explicit entities of the one domain', async () => {
      await refused('light.turn_off', [], undefined, /1 to 5 entities/);
      await refused('light.turn_off', ['all'], undefined, /1 to 5 entities/);
      await refused('light.turn_off', ['light.*'], undefined, /1 to 5 entities/);
      await refused('light.turn_off', ['switch.office_heater'], undefined, /of the light domain/);
      await refused('light.turn_off', Array.from({ length: 6 }, (_, i) => `light.l${i}`), undefined, /1 to 5 entities/);
      await refused('light.turn_off', ['LIGHT.Kitchen'], undefined, /1 to 5 entities/);
    });

    it('an entity Home Assistant does not have', async () => {
      await refused('light.turn_off', ['light.moon'], undefined, /no entity "light.moon"/);
    });

    it('data that smuggles in another target or is not plain', async () => {
      await refused('light.turn_off', ['light.kitchen'], { area_id: 'house' }, /cannot be set in data/);
      await refused('light.turn_off', ['light.kitchen'], { entity_id: 'all' }, /cannot be set in data/);
      await refused('light.turn_off', ['light.kitchen'], { device_id: 'x' }, /cannot be set in data/);
      await refused('light.turn_on', ['light.kitchen'], { brightness: { nested: 1 } }, /short string, a number or true\/false/);
      await refused('light.turn_on', ['light.kitchen'], { 'Bad Key': 1 }, /not a field name/);
      await refused('light.turn_on', ['light.kitchen'], { note: 'x'.repeat(201) }, /short string/);
      await refused('light.turn_on', ['light.kitchen'], Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, i])), /at most 10 fields/);
      await refused('light.turn_on', ['light.kitchen'], [1] as unknown as Record<string, unknown>, /must be an object/);
    });

    it('is written to the audit log with the reason', async () => {
      await act('homeassistant.restart', ['light.kitchen']);
      expect(audit[0]).toMatchObject({ kind: 'device_action', reason: expect.stringContaining('refused') });
    });
  });

  describe('when it fails', () => {
    it('says what Home Assistant said, and records it', async () => {
      ha.failNextCall = 'Home Assistant answered 500 to POST /api/services/light/turn_off';
      const result = await act('light.turn_off', ['light.kitchen']);
      expect(result).toEqual({ status: 'ERROR', error: 'Home Assistant answered 500 to POST /api/services/light/turn_off' });
      expect(audit[0].reason).toMatch(/error/);
    });

    it('says Home Assistant cannot be reached when it cannot tell what is there', async () => {
      ha.states = async () => {
        throw new Error('fetch failed');
      };
      expect(await act('light.turn_off', ['light.kitchen'])).toMatchObject({ status: 'ERROR', error: expect.stringMatching(/Could not reach Home Assistant: fetch failed/) });
    });
  });

  describe('the owner\'s word', () => {
    const wait = async (service = 'lock.unlock', entity = 'lock.front_door') => ((await act(service, [entity], undefined, agent)) as { requestId: string }).requestId;

    it('lets a waiting request through, exactly as it was asked', async () => {
      const id = await wait();
      expect(await actuator.approve(id, 'ui')).toEqual({ ok: true, message: 'Done: unlock: Front Door.' });
      expect(ha.calls).toEqual([{ domain: 'lock', service: 'unlock', data: { entity_id: 'lock.front_door' } }]);
      expect(audit.map((a) => a.reason).join('\n')).toMatch(/done \(approved by the owner by ui\)/);
      expect(actuator.pending()).toEqual([]);
      // ...and once only
      expect((await actuator.approve(id, 'ui')).ok).toBe(false);
      expect(ha.calls).toHaveLength(1);
    });

    it('lets a typed command or a tap settle a lock, but not a voice', async () => {
      const id = await wait();
      const spoken = await actuator.approve(id, 'voice');
      expect(spoken).toMatchObject({ ok: false, message: expect.stringMatching(/high risk.*in the app/) });
      expect(ha.calls).toEqual([]);
      expect(actuator.pending()).toHaveLength(1);
      expect((await actuator.approve(id, 'chat')).ok).toBe(true);
    });

    it('lets a voice settle a thermostat, which is only medium', async () => {
      const id = await wait('climate.set_temperature', 'climate.living_room');
      expect((await actuator.approve(id, 'voice')).ok).toBe(true);
    });

    it('lets a request that waited on outside content through, once the owner has said so', async () => {
      const { requestId } = (await act('light.turn_off', ['light.kitchen'], undefined, tainted)) as { requestId: string };
      expect((await actuator.approve(requestId, 'chat')).ok).toBe(true);
      expect(ha.calls).toHaveLength(1);
    });

    it('rates it again when approved, and a request never becomes milder by waiting', async () => {
      const id = await wait('switch.turn_on', 'switch.office_fan_plug');
      // While it waited, the plug was renamed in Home Assistant to something that opens the house
      ha.add('switch.office_fan_plug', 'off', { friendly_name: 'Office Door Opener' });
      actuator.refresh();
      const refused = await actuator.approve(id, 'voice');
      expect(refused.ok).toBe(false);
      expect(refused.message).toMatch(/now high risk.*in the app/);
      expect(ha.calls).toEqual([]);
      // It stays, and a typed command settles it
      expect(actuator.pending()).toHaveLength(1);
      expect((await actuator.approve(id, 'chat')).ok).toBe(true);
      expect(ha.calls).toHaveLength(1);
    });

    it('drops a request on a no, and says it is gone', async () => {
      const id = await wait();
      expect(actuator.reject(id)).toEqual({ ok: true, message: 'Dropped: unlock: Front Door (critical).' });
      expect(actuator.pending()).toEqual([]);
      expect(actuator.reject(id).ok).toBe(false);
      expect(ha.calls).toEqual([]);
      expect(audit.map((a) => a.reason).join('\n')).toMatch(/rejected by the owner/);
    });

    it('tells the owner when Home Assistant would not do it', async () => {
      const id = await wait();
      ha.failNextCall = 'Home Assistant answered 503 to POST /api/services/lock/unlock';
      expect(await actuator.approve(id, 'ui')).toEqual({ ok: false, message: 'Home Assistant answered 503 to POST /api/services/lock/unlock' });
    });

    it('does not keep more than twenty waiting', async () => {
      for (let i = 0; i < 20; i++) {
        ha.add(`lock.door_${i}`, 'locked', { friendly_name: `Lock ${i}` });
        actuator.refresh();
        await act('lock.unlock', [`lock.door_${i}`]);
      }
      ha.add('lock.one_more', 'locked', { friendly_name: 'One More' });
      actuator.refresh();
      expect(await act('lock.unlock', ['lock.one_more'])).toMatchObject({ status: 'REFUSED', error: expect.stringMatching(/Too many/) });
    });
  });

  describe('finding what a person means', () => {
    const names = async (words: string, domains: string[]) => (await actuator.find(words, domains)).map((e) => e.name).sort();

    it('by the exact name first', async () => {
      expect(await names('kitchen light', ['light'])).toEqual(['Kitchen Light']);
      expect(await names('the Kitchen Light', ['light'])).toEqual(['Kitchen Light']);
      expect(await names('light.kitchen', ['light'])).toEqual(['Kitchen Light']);
    });

    it('by an area, for all its devices of the kind asked', async () => {
      expect(await names('living room lights', ['light'])).toEqual(['Living Room Ceiling', 'Living Room Lamp']);
      expect(await names('the living room', ['light', 'switch'])).toEqual(['Living Room Ceiling', 'Living Room Lamp']);
    });

    it('by the words of a name, all of them', async () => {
      expect(await names('ceiling', ['light'])).toEqual(['Living Room Ceiling']);
      expect(await names('office heater', ['switch'])).toEqual(['Office Heater']);
    });

    it('as nothing when nothing fits, or the kind is wrong', async () => {
      expect(await names('moon base', ['light'])).toEqual([]);
      expect(await names('kitchen', ['lock'])).toEqual([]);
      expect(await names('', ['light'])).toEqual([]);
      expect(await names('the', ['light'])).toEqual([]);
    });
  });

  it('forgets what it knew of the house when something was done, so the next look is fresh', async () => {
    expect((await actuator.entities()).find((e) => e.entityId === 'light.kitchen')?.state).toBe('on');
    ha.add('light.kitchen', 'off', { friendly_name: 'Kitchen Light' }, 'Kitchen');
    await act('light.turn_off', ['light.kitchen']);
    expect((await actuator.entities()).find((e) => e.entityId === 'light.kitchen')?.state).toBe('off');
  });
});
