import type { HaChange, HaClient, HaState } from '../../src/core/home/ha_client.js';

/** A house in memory: a few devices, the areas they are in, and a log of what was called on them. */
export class FakeHa implements HaClient {
  states_: HaState[] = [];
  areas_: Record<string, string> = {};
  calls: Array<{ domain: string; service: string; data: Record<string, unknown> }> = [];
  failNextCall: string | undefined;
  private listeners = new Set<(change: HaChange) => void>();
  closed = false;
  up = true;
  private linkListeners = new Set<(up: boolean) => void>();

  constructor() {
    this.add('light.kitchen', 'on', { friendly_name: 'Kitchen Light' }, 'Kitchen');
    this.add('light.living_room_lamp', 'off', { friendly_name: 'Living Room Lamp' }, 'Living Room');
    this.add('light.living_room_ceiling', 'on', { friendly_name: 'Living Room Ceiling' }, 'Living Room');
    this.add('switch.office_heater', 'off', { friendly_name: 'Office Heater' }, 'Office');
    this.add('switch.office_fan_plug', 'off', { friendly_name: 'Office Fan Plug' }, 'Office');
    this.add('switch.garage_opener', 'off', { friendly_name: 'Garage Opener' }, 'Garage');
    this.add('climate.living_room', 'heat', { friendly_name: 'Living Room Thermostat', temperature: 20 }, 'Living Room');
    this.add('lock.front_door', 'locked', { friendly_name: 'Front Door' }, 'Hall');
    this.add('cover.garage_door', 'closed', { friendly_name: 'Garage Door', device_class: 'garage' }, 'Garage');
    this.add('cover.bedroom_blinds', 'open', { friendly_name: 'Bedroom Blinds', device_class: 'blind' }, 'Bedroom');
    this.add('alarm_control_panel.home', 'armed_home', { friendly_name: 'Home Alarm' });
    this.add('camera.porch', 'idle', { friendly_name: 'Porch Camera' }, 'Porch');
    this.add('binary_sensor.front_door_contact', 'off', { friendly_name: 'Front Door Contact', device_class: 'door' }, 'Hall');
    this.add('sensor.living_room_temperature', '21.5', { friendly_name: 'Living Room Temperature', device_class: 'temperature' }, 'Living Room');
    this.add('media_player.tv', 'off', { friendly_name: 'TV' }, 'Living Room');
  }

  add(entityId: string, state: string, attributes: Record<string, unknown>, area?: string): void {
    this.states_ = this.states_.filter((s) => s.entity_id !== entityId);
    this.states_.push({ entity_id: entityId, state, attributes });
    if (area) this.areas_[entityId] = area;
  }

  async states(): Promise<HaState[]> {
    if (this.unreachable) throw new Error(this.unreachable);
    return this.states_.map((s) => ({ ...s }));
  }

  async areas(): Promise<Record<string, string>> {
    return { ...this.areas_ };
  }

  async callService(domain: string, service: string, data: Record<string, unknown>): Promise<void> {
    if (this.failNextCall) {
      const message = this.failNextCall;
      this.failNextCall = undefined;
      throw new Error(message);
    }
    this.calls.push({ domain, service, data });
  }

  watch(listener: (change: HaChange) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  linked(): boolean {
    return this.up;
  }

  onLink(listener: (up: boolean) => void): () => void {
    this.linkListeners.add(listener);
    return () => void this.linkListeners.delete(listener);
  }

  /** The live stream went down or came back, as the client would tell. */
  setLink(up: boolean): void {
    this.up = up;
    for (const listener of [...this.linkListeners]) listener(up);
  }

  /** Home Assistant stops answering requests (the next read or call fails) until it is told otherwise. */
  unreachable: string | undefined;

  close(): void {
    this.closed = true;
    this.listeners.clear();
  }

  /** The device changed state, as Home Assistant would tell. */
  emit(entityId: string, to: string, from?: string): void {
    const state = this.states_.find((s) => s.entity_id === entityId) ?? { entity_id: entityId, state: to, attributes: {} };
    const now: HaState = { ...state, state: to };
    for (const listener of [...this.listeners]) {
      listener({ entityId, from: from ?? state.state, to, name: typeof now.attributes.friendly_name === 'string' ? (now.attributes.friendly_name as string) : entityId, state: now });
    }
  }

  get watching(): number {
    return this.listeners.size;
  }
}
