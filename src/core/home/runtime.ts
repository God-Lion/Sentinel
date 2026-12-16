/**
 * Starts Seraph's hands in the house on a server: the Home Assistant connection, the policy, the actuator, and the stream of what
 * changes in the house. `createServer` calls `startServerHome` once, after trust exists; the chat commands and the agent tools reach it
 * through `getHome()`. Without `PIPELINE_HA_URL` and `PIPELINE_HA_TOKEN` there is no house and none of this starts.
 *
 * Settings (all optional):
 *   PIPELINE_HA_URL / PIPELINE_HA_TOKEN   Home Assistant and a long-lived access token (see ha_client.ts)
 *   PIPELINE_ACTUATION_FILE=actuation.yaml  the policy: which devices are which class, what may be called, what is watched
 *   PIPELINE_HOME=0                        keeps Seraph out of the house even when the above are set
 *   PIPELINE_HOME_APPROVAL_TTL_MS=600000   how long a request that waits for the owner is kept
 *   PIPELINE_HOME_ALERT_AFTER_MS=120000    how long Home Assistant must stay out before the owner is told, once (0 or off: never)
 *   PIPELINE_HOUSE_REFRESH_MS=60000        how often the chat's picture of the house is read afresh (the stream tells changes in between)
 */
import { statSync } from 'node:fs';
import { getA2ARuntime } from '../a2a/state.js';
import { useSnapshotSources } from '../channels/system_snapshot.js';
import { getPresenceBus, type PresenceBus } from '../presence/bus.js';
import type { TrustService } from '../trust/service.js';
import { HomeActuator } from './actuator.js';
import { haSettings, HomeAssistant, type HaClient } from './ha_client.js';
import { actuationFile, loadPolicy, type ActuationPolicy, type LoadedPolicy } from './policy.js';
import { HouseView, outageGrace, refreshInterval } from './view.js';

export interface Home {
  client: HaClient;
  actuator: HomeActuator;
  /** The house as last heard, for the chat snapshot and the owner's questions. */
  view: HouseView;
  policy(): ActuationPolicy;
  /** What is wrong with the policy file, if anything (the built-in policy is in force then). */
  policyProblem(): string | undefined;
  stop(): void;
}

let current: Home | undefined;

export const getHome = (): Home | undefined => current;

/** Forgets the shared house (tests). */
export function resetHome(home?: Home): void {
  current = home;
}

export interface StartHomeOptions {
  trust?: TrustService;
  bus?: PresenceBus;
  /** A client to use instead of connecting (tests). */
  client?: HaClient;
  file?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  log?: (level: 'info' | 'warn', message: string) => void;
}

const stampOf = (file: string): string => {
  try {
    const s = statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return 'missing';
  }
};

export function startServerHome(options: StartHomeOptions = {}): Home | undefined {
  const env = options.env ?? process.env;
  if (/^(0|off|false|no|disabled?)$/i.test(env.PIPELINE_HOME?.trim() ?? '')) return undefined;
  const log = options.log ?? ((level, message) => (level === 'warn' ? console.warn : console.log)(`[Home] ${message}`));
  let client = options.client;
  if (!client) {
    const settings = haSettings(env);
    if (!settings) return undefined;
    client = new HomeAssistant({ ...settings, log: (level, message) => log(level, message) });
  }
  const bus = options.bus ?? getPresenceBus();
  const file = options.file ?? actuationFile(env);

  // The policy file is the operator's, edited while the server runs: re-read when it changes, and a broken edit leaves the built-in policy
  let loaded: LoadedPolicy = loadPolicy(file);
  let stamp = stampOf(file);
  if (loaded.problem) log('warn', `${file}: ${loaded.problem}; the built-in policy is in force`);
  const policy = (): ActuationPolicy => {
    const now = stampOf(file);
    if (now !== stamp) {
      stamp = now;
      loaded = loadPolicy(file);
      if (loaded.problem) log('warn', `${file}: ${loaded.problem}; the built-in policy is in force`);
    }
    return loaded.policy;
  };

  const actuator = new HomeActuator({
    client,
    policy,
    permissions: options.trust?.devices,
    audit: () => getA2ARuntime()?.audit,
    bus,
    now: options.now,
    approvalTtlMs: Number(env.PIPELINE_HOME_APPROVAL_TTL_MS) > 0 ? Number(env.PIPELINE_HOME_APPROVAL_TTL_MS) : undefined,
    log,
  });
  options.trust?.attachHome({
    pending: () => actuator.pending(),
    approve: (id, route) => actuator.approve(id, route),
    reject: (id) => actuator.reject(id),
  });

  // What changes in the house is heard of only for what the policy watches, and told unprompted only for what it says matters
  const stopWatching = client.watch((change) => {
    const info = HomeActuator.info(change.state);
    const watched = policy().watched(info);
    if (!watched) return;
    actuator.refresh();
    bus.publish({ kind: 'home.state', entityId: change.entityId, name: change.name, ...(change.from !== undefined && { from: change.from }), to: change.to ?? '' });
    const cls = policy().classify(info).cls;
    if (watched.notify || cls === 'critical') {
      bus.publish({ kind: 'home.alert', entityId: change.entityId, name: change.name, ...(change.from !== undefined && { from: change.from }), to: change.to ?? '', class: cls });
    }
  });

  const view = new HouseView({
    client,
    actuator,
    refreshMs: refreshInterval(env),
    now: options.now,
    log,
    alertAfterMs: outageGrace(env),
    onOutage: (outage) => bus.publish({ kind: 'home.link', ...outage }),
  });
  view.start();
  useSnapshotSources({ house: view });

  const home: Home = {
    client,
    actuator,
    view,
    policy,
    policyProblem: () => loaded.problem,
    stop() {
      stopWatching();
      view.stop();
      useSnapshotSources({ house: undefined });
      client!.close();
      options.trust?.attachHome(undefined);
      if (current === home) current = undefined;
    },
  };
  current = home;
  log('info', 'connected to Home Assistant');
  return home;
}
