/**
 * Starts earned trust on a server: the store in `db/trust.db`, the service listening to the board, and the pieces the gateway and the
 * routes reach it through (`getTrust()`). `createServer` calls `startServerTrust` once, after the board and Autopilot exist.
 *
 * Settings (all optional, all read when the service starts):
 *   PIPELINE_TRUST=0                      the gate lifts nothing (permissions stay on record)
 *   PIPELINE_TRUST_DB=db/trust.db         where grants, uses and the audit trail are kept (`off` keeps them in the process)
 *   PIPELINE_TRUST_MAX_DAILY_USD=25       the most a permission may allow in a day
 *   PIPELINE_TRUST_MAX_DAYS=30            the longest a permission may last
 *   PIPELINE_TRUST_MAX_EXTENSION_USD=25   the most a word or a tap may add to a day's budget, in all
 *   PIPELINE_TRUST_PROPOSE_MIN_RUNS=5     gated runs that went well before a permission is suggested
 *   PIPELINE_TRUST_MEDIUM_USD=1           expected cost from which work is at least medium risk
 *   PIPELINE_TRUST_HIGH_USD=10            expected cost from which work is high risk
 *   PIPELINE_OWNER_IDS=telegram:123       sender ids on messaging channels that count as the owner (see owner.ts)
 */
import type { BoardService } from '../board/service.js';
import type { BoardStore } from '../board/store.js';
import { getA2ARuntime } from '../a2a/state.js';
import { getPresenceBus, type PresenceBus } from '../presence/bus.js';
import { ledgerDelegations, type DecidingDirectory } from './delegations.js';
import { TrustService, trustSettings, type TrustOptions } from './service.js';
import { TrustStore } from './store.js';

let current: TrustService | undefined;

/** The trust service of the server that started last, if there is one. */
export function getTrust(): TrustService | undefined {
  return current;
}

/** Forgets the shared service (tests). */
export function resetTrust(service?: TrustService): void {
  current = service;
}

export interface StartServerTrustOptions {
  /** Without a server-side board there is no gate to honour, and trust does not start. */
  board?: BoardService;
  store?: BoardStore;
  /** The names of the profiles on this server. */
  profiles?: () => string[];
  /** Where a delegation's parked run is decided. Absent: delegations parked at a profile's gate are not covered. */
  directory?: DecidingDirectory;
  wake?: () => void;
  bus?: PresenceBus;
  trustStore?: TrustStore;
  log?: TrustOptions['log'];
}

export function startServerTrust(options: StartServerTrustOptions): TrustService | undefined {
  const { board, store } = options;
  if (!board || !store) return undefined;
  const settings = trustSettings();
  const service = new TrustService({
    store: options.trustStore ?? new TrustStore(),
    board,
    money: store,
    flatUsdPerMTok: () => store.settings().usdPerMillionTokens,
    delegations: options.directory ? ledgerDelegations(options.directory, () => store.settings().usdPerMillionTokens) : undefined,
    bus: options.bus ?? getPresenceBus(),
    settings,
    wake: options.wake,
    log: options.log,
    profile: (id) => {
      const entry = getA2ARuntime()?.registry().get(id);
      return entry ? { sensitive: entry.access.sensitive, classification: entry.access.classification } : undefined;
    },
    knownProfile: options.profiles ? (id) => options.profiles!().includes(id) : undefined,
  }).start();
  current = service;
  return service;
}
