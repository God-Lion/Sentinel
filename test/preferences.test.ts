import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import { createServer } from '../src/core/server/index.js';
import { PreferenceStore, preferenceStoreFromEnv } from '../src/core/preferences/store.js';
import { useProfileStore } from '../src/ui/hooks/useProfileStore.js';
import { useSavedFoldersStore } from '../src/ui/hooks/useSavedFoldersStore.js';
import { usePreferenceStore } from '../src/ui/hooks/usePreferenceStore.js';
import { PreferencesBridge } from '../src/ui/services/preferencesApi.js';
import { setApiBase } from '../src/ui/services/apiClient.js';
import { serafort } from './support/apps.js';

describe('PreferenceStore', () => {
  it('keeps what is set, and only for keys the UI knows', () => {
    const store = new PreferenceStore(':memory:');
    expect(store.all()).toEqual({});
    store.set('activeProfile', 'serafort');
    store.set('savedCodebases', { folders: ['C:\\Work\\App'], last: 'C:\\Work\\App' });
    store.set('autopilotConfirmed', true);
    store.set('offline_local_only', true);
    expect(store.all()).toEqual({ activeProfile: 'serafort', savedCodebases: { folders: ['C:\\Work\\App'], last: 'C:\\Work\\App' }, autopilotConfirmed: true, offline_local_only: true });
    store.set('activeProfile', null);
    expect(store.all().activeProfile).toBeNull();
    store.delete('activeProfile');
    expect('activeProfile' in store.all()).toBe(false);
    store.close();
  });

  it('refuses an unknown key (404) and a value of the wrong shape (400)', () => {
    const store = new PreferenceStore(':memory:');
    expect(() => store.set('theme', 'dark')).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => store.set('autopilotConfirmed', 'yes')).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => store.set('activeProfile', '')).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => store.set('savedCodebases', { folders: 'C:\\x', last: null })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => store.set('savedCodebases', { folders: [42], last: null })).toThrow(expect.objectContaining({ status: 400 }));
    expect(store.all()).toEqual({});
    store.close();
  });

  it('does not let an inherited name through as a key', () => {
    const store = new PreferenceStore(':memory:');
    expect(() => store.set('toString', 'x')).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => store.set('__proto__', 'x')).toThrow(expect.objectContaining({ status: 404 }));
    store.close();
  });

  it('setIfAbsent never overwrites', () => {
    const store = new PreferenceStore(':memory:');
    expect(store.setIfAbsent('activeProfile', 'godlion')).toBe(true);
    expect(store.setIfAbsent('activeProfile', 'serafort')).toBe(false);
    expect(store.all().activeProfile).toBe('godlion');
    store.close();
  });

  it('survives the process: the same file is read back', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prefs-'));
    try {
      const file = path.join(dir, 'nested', 'preferences.db');
      const first = new PreferenceStore(file);
      first.set('activeProfile', 'serafort');
      first.close();
      const second = new PreferenceStore(file);
      expect(second.all()).toEqual({ activeProfile: 'serafort' });
      second.close();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('is turned off by PIPELINE_PREFS_DB=off', () => {
    expect(preferenceStoreFromEnv({ PIPELINE_PREFS_DB: 'off' })).toBeUndefined();
    expect(preferenceStoreFromEnv({ PIPELINE_PREFS_DB: ':memory:' })).toBeInstanceOf(PreferenceStore);
  });
});

describe('/api/preferences and the UI that uses it', () => {
  let server: ReturnType<typeof createServer>;
  let origin: string;
  let store: PreferenceStore | undefined;

  const listen = async (withStore = true) => {
    store = withStore ? new PreferenceStore(':memory:') : undefined;
    server = createServer(serafort.createInitiativeService({ runAgent: async () => '' }), store ? { preferences: store } : {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    setApiBase(`${origin}/api`);
  };
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`${origin}${url}`, {
      method,
      headers: { 'x-pipeline-client': 'ui', ...(body !== undefined && { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  /** Writes from the UI are not awaited by anything, so look until the server has them. */
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(check()).toBe(true);
  };

  const local = new Map<string, string>();
  beforeEach(() => {
    local.clear();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => local.get(key) ?? null,
      setItem: (key: string, value: string) => void local.set(key, value),
      removeItem: (key: string) => void local.delete(key),
    });
    PreferencesBridge.reset();
    useProfileStore.setState({ active: null });
    useSavedFoldersStore.setState({ folders: [], last: null });
    usePreferenceStore.setState({ autopilotConfirmed: false });
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await new Promise((resolve) => server.close(resolve));
    store?.close();
  });

  it('answers 404 when the server keeps none', async () => {
    await listen(false);
    expect((await call('GET', '/api/preferences')).status).toBe(404);
  });

  it('sets, reads and forgets a preference, and refuses what it does not know', async () => {
    await listen();
    expect((await call('PUT', '/api/preferences/activeProfile', { value: 'serafort' })).status).toBe(200);
    expect((await call('GET', '/api/preferences')).body).toEqual({ preferences: { activeProfile: 'serafort' } });
    expect((await call('PUT', '/api/preferences/autopilotConfirmed', { value: 'yes' })).status).toBe(400);
    expect((await call('PUT', '/api/preferences/theme', { value: 'dark' })).status).toBe(404);
    expect((await call('DELETE', '/api/preferences/activeProfile')).status).toBe(200);
    expect((await call('GET', '/api/preferences')).body).toEqual({ preferences: {} });
  });

  it('imports what a browser kept without overwriting a choice already on the server', async () => {
    await listen();
    store!.set('activeProfile', 'godlion');
    const { status, body } = await call('POST', '/api/preferences/import', { values: { activeProfile: 'serafort', autopilotConfirmed: true } });
    expect(status).toBe(200);
    expect(body.preferences).toEqual({ activeProfile: 'godlion', autopilotConfirmed: true });
    expect((await call('POST', '/api/preferences/import', { values: { nope: 1 } })).status).toBe(404);
    expect((await call('POST', '/api/preferences/import', { values: 'x' })).status).toBe(400);
  });

  it('reads the saved choices into the UI stores, and writes a change back', async () => {
    await listen();
    store!.set('activeProfile', 'serafort');
    store!.set('savedCodebases', { folders: ['C:\\Work\\App'], last: 'C:\\Work\\App' });
    store!.set('autopilotConfirmed', true);

    await PreferencesBridge.load();
    expect(useProfileStore.getState().active).toBe('serafort');
    expect(useSavedFoldersStore.getState()).toMatchObject({ folders: ['C:\\Work\\App'], last: 'C:\\Work\\App' });
    expect(usePreferenceStore.getState().autopilotConfirmed).toBe(true);

    useProfileStore.getState().setActive('godlion');
    await until(() => store!.all().activeProfile === 'godlion');
    useSavedFoldersStore.getState().save('C:\\Work\\Other');
    await until(() => store!.all().savedCodebases?.last === 'C:\\Work\\Other');
    expect(store!.all().savedCodebases?.folders).toEqual(['C:\\Work\\App', 'C:\\Work\\Other']);
  });

  it('does not write the empty defaults over what the server holds', async () => {
    await listen();
    store!.set('activeProfile', 'serafort');
    // A change before the read has happened is not sent (the stores still hold their defaults)
    useProfileStore.getState().setActive(null);
    await new Promise((r) => setTimeout(r, 50));
    expect(store!.all().activeProfile).toBe('serafort');
    useProfileStore.setState({ active: null });
    await PreferencesBridge.load();
    expect(useProfileStore.getState().active).toBe('serafort');
  });

  it('keeps a choice made on the page before the read finished', async () => {
    await listen();
    store!.set('activeProfile', 'serafort');
    useProfileStore.setState({ active: 'godlion' });
    await PreferencesBridge.load();
    expect(useProfileStore.getState().active).toBe('godlion');
  });

  it('moves what an older version kept in localStorage over, once, and removes it', async () => {
    await listen();
    local.set('studio-active-profile', JSON.stringify({ state: { active: 'serafort' }, version: 0 }));
    local.set('studio-saved-codebases', JSON.stringify({ state: { folders: ['C:\\Old'], last: 'C:\\Old' }, version: 0 }));
    local.set('studio-autopilot-confirmed', '1');

    await PreferencesBridge.load();
    expect(store!.all()).toEqual({ activeProfile: 'serafort', savedCodebases: { folders: ['C:\\Old'], last: 'C:\\Old' }, autopilotConfirmed: true });
    expect(useProfileStore.getState().active).toBe('serafort');
    expect(useSavedFoldersStore.getState().folders).toEqual(['C:\\Old']);
    expect([...local.keys()].filter((k) => k.startsWith('studio-active') || k.startsWith('studio-saved') || k.startsWith('studio-autopilot'))).toEqual([]);
  });

  it('keeps the old copies when the move failed, and tries again', async () => {
    await listen();
    local.set('studio-autopilot-confirmed', '1');
    const real = server.listeners('request').slice();
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      if (req.url?.endsWith('/preferences/import')) {
        res.statusCode = 500;
        return void res.end('{"error":"boom"}');
      }
      for (const fn of real) (fn as (...a: unknown[]) => void)(req, res);
    });
    await PreferencesBridge.load();
    expect(local.get('studio-autopilot-confirmed')).toBe('1');
    expect(usePreferenceStore.getState().autopilotConfirmed).toBe(false);

    server.removeAllListeners('request');
    for (const fn of real) server.on('request', fn as (...a: unknown[]) => void);
    await PreferencesBridge.load();
    expect(usePreferenceStore.getState().autopilotConfirmed).toBe(true);
    expect(local.has('studio-autopilot-confirmed')).toBe(false);
  });

  it('keeps choices for the page only, and writes nothing, when the server keeps none', async () => {
    await listen(false);
    await PreferencesBridge.load();
    useProfileStore.getState().setActive('serafort');
    usePreferenceStore.getState().confirmAutopilot();
    expect(useProfileStore.getState().active).toBe('serafort');
    expect(usePreferenceStore.getState().autopilotConfirmed).toBe(true);
    expect(local.size).toBe(0);
  });
});
