import { describe, it, expect } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { buildPolicy, DEFAULT_POLICY_FILE, entityGlob, loadPolicy, riskOfClass, stricter, type EntityInfo } from '../src/core/home/policy.js';
import { evaluatePath } from '../src/core/runtime/change_policy.js';

const entity = (entityId: string, name: string, extra: Partial<EntityInfo> = {}): EntityInfo => ({ entityId, domain: entityId.split('.')[0], name, ...extra });
const builtIn = buildPolicy(DEFAULT_POLICY_FILE);
const cls = (e: EntityInfo, policy = builtIn) => policy.classify(e).cls;

describe('what class a device is', () => {
  it.each([
    ['sensor.hall_temperature', 'Hall Temperature', 'read'],
    ['binary_sensor.motion', 'Hall Motion', 'read'],
    ['light.kitchen', 'Kitchen Light', 'reversible'],
    ['media_player.tv', 'TV', 'reversible'],
    ['scene.movie', 'Movie', 'reversible'],
    ['switch.desk_lamp_plug', 'Desk Lamp Plug', 'guarded'],
    ['climate.living_room', 'Living Room Thermostat', 'guarded'],
    ['cover.bedroom_blinds', 'Bedroom Blinds', 'guarded'],
    ['lock.front_door', 'Front Door', 'critical'],
    ['alarm_control_panel.home', 'Home Alarm', 'critical'],
    ['camera.porch', 'Porch', 'critical'],
    ['siren.hall', 'Siren', 'critical'],
  ])('%s is %s', (id, name, expected) => {
    expect(cls(entity(id, name))).toBe(expected);
  });

  it('rates a domain it does not know as critical, or as the file says', () => {
    expect(cls(entity('teleporter.main', 'Main'))).toBe('critical');
    expect(cls(entity('teleporter.main', 'Main'), buildPolicy({ ...DEFAULT_POLICY_FILE, unknown: 'guarded' }))).toBe('guarded');
  });

  it('raises a cover that is a door, a gate or a garage to critical', () => {
    for (const deviceClass of ['garage', 'gate', 'door', 'shutter', 'Garage']) {
      expect(cls(entity('cover.side', 'Side', { deviceClass }))).toBe('critical');
    }
    expect(cls(entity('cover.side', 'Side', { deviceClass: 'blind' }))).toBe('guarded');
  });

  it('raises a device by what it is called, whatever domain it is filed under', () => {
    const plug = builtIn.classify(entity('switch.garage_opener', 'Garage Opener'));
    expect(plug.cls).toBe('critical');
    expect(plug.because[0]).toMatch(/door, lock, alarm or camera/);
    expect(cls(entity('light.front_door_light', 'Front Door Light'))).toBe('critical');
    expect(cls(entity('switch.oven_plug', 'Oven'))).toBe('critical');
    expect(cls(entity('light.garden', 'Garden Cam Spotlight'))).toBe('critical');
    expect(cls(entity('switch.office_heater', 'Office Heater'))).toBe('guarded');
    expect(cls(entity('light.pump_room', 'Pump Room Light'))).toBe('guarded');
    // ...but only what can be done to a device is raised: a sensor called a door is only read
    expect(cls(entity('binary_sensor.front_door_contact', 'Front Door Contact'))).toBe('read');
    // A word inside another word is not the word
    expect(cls(entity('light.doorstep_decor', 'Doorstep'))).toBe('reversible');
  });

  it('lets the file\'s rules raise a class and never lower it', () => {
    const policy = buildPolicy({
      ...DEFAULT_POLICY_FILE,
      rules: [
        { match: { entity: 'light.nursery_*' }, class: 'guarded' },
        { match: { area: 'Nursery' }, class: 'critical' },
        { match: { domain: 'lock' }, class: 'reversible' },
        { match: { device_class: ['smoke', 'gas'] }, class: 'critical' },
      ],
    });
    expect(cls(entity('light.nursery_lamp', 'Lamp'), policy)).toBe('guarded');
    expect(cls(entity('light.lamp', 'Lamp', { area: 'nursery' }), policy)).toBe('critical');
    // A rule that tries to make a lock milder does nothing
    expect(cls(entity('lock.front_door', 'Front Door'), policy)).toBe('critical');
    expect(cls(entity('switch.x', 'X', { deviceClass: 'SMOKE' }), policy)).toBe('critical');
    expect(cls(entity('light.kitchen', 'Kitchen'), policy)).toBe('reversible');
  });

  it('changes a whole domain only where the file says so in `domains`', () => {
    const policy = buildPolicy({ ...DEFAULT_POLICY_FILE, domains: { switch: 'reversible' } });
    expect(cls(entity('switch.desk', 'Desk'), policy)).toBe('reversible');
    // ...and still raises what the name says
    expect(cls(entity('switch.garage_opener', 'Garage Opener'), policy)).toBe('critical');
  });

  it('puts the stricter of two classes first, and a class on the trust scale', () => {
    expect(stricter('read', 'critical')).toBe('critical');
    expect(stricter('guarded', 'reversible')).toBe('guarded');
    expect(riskOfClass('reversible')).toBe('low');
    expect(riskOfClass('read')).toBe('low');
    expect(riskOfClass('guarded')).toBe('medium');
    expect(riskOfClass('critical')).toBe('high');
  });
});

describe('what may be called', () => {
  it('lists services per domain and refuses the rest', () => {
    expect(builtIn.serviceAllowed('light', 'turn_off')).toBe(true);
    expect(builtIn.serviceAllowed('lock', 'unlock')).toBe(true);
    expect(builtIn.serviceAllowed('light', 'reload')).toBe(false);
    expect(builtIn.serviceAllowed('sensor', 'turn_on')).toBe(false);
    expect(builtIn.serviceAllowed('homeassistant', 'restart')).toBe(false);
    expect(builtIn.serviceAllowed('shell_command', 'anything')).toBe(false);
    expect(builtIn.servicesOf('scene')).toEqual(['turn_on']);
    const custom = buildPolicy({ ...DEFAULT_POLICY_FILE, services: { light: ['turn_on'] } });
    expect(custom.serviceAllowed('light', 'turn_off')).toBe(false);
  });
});

describe('what is watched', () => {
  it('always watches what opens the house or sounds its alarms, and tells the owner', () => {
    expect(builtIn.watched(entity('lock.front_door', 'Front Door'))).toEqual({ notify: true });
    expect(builtIn.watched(entity('alarm_control_panel.home', 'Home'))).toEqual({ notify: true });
    expect(builtIn.watched(entity('binary_sensor.window', 'Window', { deviceClass: 'window' }))).toEqual({ notify: true });
    expect(builtIn.watched(entity('binary_sensor.smoke', 'Smoke', { deviceClass: 'smoke' }))).toEqual({ notify: true });
    expect(builtIn.watched(entity('cover.garage_door', 'Garage Door', { deviceClass: 'garage' }))).toEqual({ notify: true });
  });

  it('does not watch the rest unless the file says', () => {
    expect(builtIn.watched(entity('light.kitchen', 'Kitchen'))).toBeUndefined();
    expect(builtIn.watched(entity('binary_sensor.motion', 'Motion', { deviceClass: 'motion' }))).toBeUndefined();
    const policy = buildPolicy({ ...DEFAULT_POLICY_FILE, watch: [{ match: { entity: 'sensor.washer*' }, notify: false }, { match: { domain: 'light' }, notify: true }] });
    expect(policy.watched(entity('sensor.washer_done', 'Washer'))).toEqual({ notify: false });
    expect(policy.watched(entity('light.kitchen', 'Kitchen'))).toEqual({ notify: true });
  });
});

describe('the policy file', () => {
  it('is the built-in policy when there is none, and says nothing is wrong', () => {
    const loaded = loadPolicy(path.join(os.tmpdir(), 'no-such-actuation.yaml'));
    expect(loaded.problem).toBeUndefined();
    expect(loaded.policy.classify(entity('lock.front_door', 'Front Door')).cls).toBe('critical');
  });

  it('is read from disk, and a broken one leaves the built-in policy with the reason', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'actuation-'));
    try {
      const good = path.join(dir, 'good.yaml');
      await fs.writeFile(good, 'version: 1\nunknown: guarded\nrules:\n  - match: { entity: "light.kitchen" }\n    class: critical\n');
      const loaded = loadPolicy(good);
      expect(loaded.problem).toBeUndefined();
      expect(loaded.policy.classify(entity('light.kitchen', 'Kitchen')).cls).toBe('critical');
      expect(loaded.policy.classify(entity('teleporter.main', 'Main')).cls).toBe('guarded');

      const bad = path.join(dir, 'bad.yaml');
      await fs.writeFile(bad, 'version: 1\nrules:\n  - match: {}\n    class: nonsense\n');
      const broken = loadPolicy(bad);
      expect(broken.problem).toMatch(/class|match/);
      expect(broken.policy.classify(entity('lock.front_door', 'Front Door')).cls).toBe('critical');
      expect(broken.policy.classify(entity('light.kitchen', 'Kitchen')).cls).toBe('reversible');

      await fs.writeFile(bad, 'version: 1\n  : : not yaml [');
      expect(loadPolicy(bad).problem).toBeTruthy();
      await fs.writeFile(bad, 'version: 2\n');
      expect(loadPolicy(bad).problem).toMatch(/version/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('is shipped, valid, and says what the built-in policy says', () => {
    const shipped = loadPolicy(path.resolve('actuation.yaml'));
    expect(shipped.problem).toBeUndefined();
    for (const [id, name, expected] of [
      ['light.kitchen', 'Kitchen', 'reversible'],
      ['switch.plug', 'Plug', 'guarded'],
      ['lock.front_door', 'Front Door', 'critical'],
      ['teleporter.main', 'Main', 'critical'],
    ] as const) {
      expect(shipped.policy.classify(entity(id, name)).cls).toBe(expected);
    }
  });

  it('is kept for a person: an agent cannot rewrite it', () => {
    expect(evaluatePath('actuation.yaml').decision).toBe('REQUIRE_ELEVATION');
    expect(evaluatePath('config/Actuation.yml').decision).toBe('REQUIRE_ELEVATION');
    expect(evaluatePath('src/actuation_notes.md').decision).toBe('ALLOW');
  });
});

describe('device patterns', () => {
  it('match whole entity ids, with * for any run of characters', () => {
    expect(entityGlob('switch.office_*').test('switch.office_heater')).toBe(true);
    expect(entityGlob('switch.office_*').test('switch.office')).toBe(false);
    expect(entityGlob('switch.office_*').test('light.office_lamp')).toBe(false);
    expect(entityGlob('climate.living_room').test('climate.living_room')).toBe(true);
    expect(entityGlob('climate.living_room').test('climate.living_room2')).toBe(false);
    // The dot is a dot
    expect(entityGlob('switch.a').test('switchXa')).toBe(false);
  });
});
