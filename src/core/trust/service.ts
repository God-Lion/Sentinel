/**
 * Earned trust: the owner's standing permissions, and the gate that honours them.
 *
 * A grant is a decision the owner made in advance ("this profile may run this kind of work without asking while the risk is low, up to
 * $Y a day, for N days"). It is made only through the app's own API, by a person; Seraph can *propose* one, with the evidence, and
 * nothing here lets it grant itself or anyone else anything. When a task parks at the approval gate and a grant covers it, the gate is
 * lifted in the grant's name: `BoardService.decide` is called as it would be for a person, with who decided and why in the record.
 *
 * What a grant never does:
 *   - cover `high` risk (the classifier can only raise a level, and a level above `medium` is always a person's call);
 *   - outlive its expiry, exceed its own daily allowance or its run count, or spend past the board's daily ceiling. At the ceiling it
 *     asks the owner for more, once, with an amount; it does not stop silently and it does not go on;
 *   - cover work a stranger put on the board, or work an agent derived from content, because those are `high`.
 * A run that fails or is rolled back raises the risk of the next one in that profile, so a good record has to be kept to be used.
 */
import type { BoardSettings } from '../board/types.js';
import type { BoardTask, TaskStatus } from '../board/types.js';
import type { SettledEvent } from '../board/contracts.js';
import { startOfLocalDay } from '../board/store.js';
import type { PresenceBus } from '../presence/bus.js';
import { ceilingFor } from './owner.js';
import type { TrustDelegationPort, WaitingDelegation } from './delegations.js';
import { DeviceTrust } from './devices.js';
import { riskOfClass } from '../home/policy.js';
import type { PendingAction } from '../home/actuator.js';
import { buildProposals, type TrustProposal } from './proposals.js';
import { assessRisk, riskLimitsFromEnv, within, type RiskAssessment, type RiskFacts, type RiskLevel } from './risk.js';
import type { DecisionRoute, GrantUse, TrustEvent, TrustGrant, TrustStore } from './store.js';

const DAY_MS = 86_400_000;
const FAILURE_WINDOW_MS = 7 * DAY_MS;
const PROPOSAL_REPEAT_MS = 7 * DAY_MS;
const MAX_KEYWORDS = 10;
const MAX_KEYWORD_CHARS = 40;
const MAX_NOTE_CHARS = 200;

export class TrustError extends Error {
  constructor(message: string, readonly status: number = 400) {
    super(message);
    this.name = 'TrustError';
  }
}

export interface TrustSettings {
  /** `PIPELINE_TRUST=0` switches the gate off: no grant lifts anything, but they stay on record. */
  enabled: boolean;
  /** The largest daily allowance a grant may carry, in dollars. */
  maxDailyUsd: number;
  /** The longest a grant may last, in days. There is no grant without an end. */
  maxDays: number;
  /** The most the day's budget may be extended by a word or a tap in all, in dollars. */
  maxExtensionUsd: number;
  /** Gated runs that went well before a permission is proposed. */
  proposeMinRuns: number;
}

export function trustSettings(env: NodeJS.ProcessEnv = process.env): TrustSettings {
  const num = (raw: string | undefined, fallback: number, min: number) => {
    const n = Number(raw);
    return raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n >= min ? n : fallback;
  };
  return {
    enabled: !/^(0|off|false|no|disabled?)$/i.test(env.PIPELINE_TRUST?.trim() ?? ''),
    maxDailyUsd: num(env.PIPELINE_TRUST_MAX_DAILY_USD, 25, 0.01),
    maxDays: Math.floor(num(env.PIPELINE_TRUST_MAX_DAYS, 30, 1)),
    maxExtensionUsd: num(env.PIPELINE_TRUST_MAX_EXTENSION_USD, 25, 0.01),
    proposeMinRuns: Math.floor(num(env.PIPELINE_TRUST_PROPOSE_MIN_RUNS, 5, 1)),
  };
}

/** What the gate needs of the board. */
export interface TrustBoardPort {
  onSettled(listener: (event: SettledEvent) => void): () => void;
  get(id: string): BoardTask;
  tasks(): BoardTask[];
  tasksWithStatus(status: TaskStatus): BoardTask[];
  decide(id: string, raw: unknown): { initiativeId: string };
  extendBudget(raw: unknown): BoardSettings;
}

/** What the gate needs to know about the day's money. */
export interface TrustMoneyPort {
  spentToday(now: number): number;
  dailyLimit(now: number): number;
  budgetExtraToday(now: number): number;
}

export interface TrustOptions {
  store: TrustStore;
  board: TrustBoardPort;
  money: TrustMoneyPort;
  bus: Pick<PresenceBus, 'publish'> & Partial<Pick<PresenceBus, 'subscribe'>>;
  /** The assistant's delegations parked at a profile's own gate. Absent: only board tasks are covered. */
  delegations?: TrustDelegationPort;
  /** Seraph's actions on the house that wait for the owner. Absent: Home Assistant is not connected. */
  home?: HomeActionsPort;
  /** The board's flat price per million tokens, which turns a run's tokens into the dollars it is held to. */
  flatUsdPerMTok?: () => number;
  settings?: TrustSettings;
  now?: () => number;
  /** What the registry says of a profile; absent or undefined for one it does not list. */
  profile?: (id: string) => { sensitive: boolean; classification: 'public' | 'internal' | 'confidential' } | undefined;
  /** Whether a profile exists, so a grant cannot name one that does not. Absent: any name is accepted. */
  knownProfile?: (id: string) => boolean;
  /** Told when the day's budget changed, so Autopilot looks for work at once. */
  wake?: () => void;
  log?: (level: 'info' | 'warn', message: string) => void;
}

/** A grant as the app shows it. */
export interface GrantView extends TrustGrant {
  active: boolean;
  spentTodayUsd: number;
  runsToday: number;
  remainingUsd: number;
}

export type GateResult =
  | { kind: 'approved'; grant: TrustGrant; assessment: RiskAssessment }
  | { kind: 'uncovered'; assessment: RiskAssessment }
  | { kind: 'high'; assessment: RiskAssessment }
  | { kind: 'allowance' | 'ceiling' | 'busy' | 'already' | 'off' | 'gone' | 'refused'; reason?: string };

/** What the gate looks at, whether it is a board task or a delegation parked at a profile's gate. */
interface GateSubject {
  id: string;
  kind: 'task' | 'delegation';
  profile: string;
  title: string;
  /** The words a permission's keywords are matched against. */
  text: string;
  assessment: RiskAssessment;
  baselineUsd: number;
}

/** What the trust service needs of the house: the requests that wait for the owner, and the owner's answers. */
export interface HomeActionsPort {
  pending(): PendingAction[];
  approve(id: string, route: DecisionRoute): Promise<{ ok: boolean; message: string }>;
  reject(id: string): { ok: boolean; message: string };
}

export interface BudgetAsk {
  id: string;
  day: number;
  amountUsd: number;
  status: 'open' | 'extended' | 'declined';
}

export interface PendingGate {
  id: string;
  /** A board task, work the assistant delegated to a profile, or an action on the house. */
  kind: 'task' | 'delegation' | 'action';
  title: string;
  app: string;
  risk: RiskLevel;
  reasons: string[];
}

export interface Pending {
  gates: PendingGate[];
  budget?: BudgetAsk;
}

const asRecord = (raw: unknown): Record<string, unknown> => (raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {});
const money = (usd: number): string => `$${usd.toFixed(usd >= 10 || Number.isInteger(usd) ? 0 : 2)}`;

/** Files and folders a task names in its words, so the change policy can look at them. */
const PATH_IN_TEXT = /(?:[\w.-]+\/)*[\w.-]+\.(?:ts|tsx|js|jsx|mjs|json|ya?ml|sql|env|pem|key|toml|lock)\b|(?<![\w/])\.env(?:\.[\w-]+)?\b|\bdockerfile\b|\.github\/workflows\/[\w.-]+/gi;

export function pathsIn(text: string): string[] {
  return [...new Set(text.match(PATH_IN_TEXT) ?? [])].slice(0, 10);
}

/** A task is covered by a grant's words when it holds any of them (a grant with none covers all of the profile's work). */
export function matchesGrant(grant: Pick<TrustGrant, 'keywords'>, task: Pick<BoardTask, 'title' | 'description'>): boolean {
  if (grant.keywords.length === 0) return true;
  const text = `${task.title} ${task.description}`.toLowerCase();
  return grant.keywords.some((word) => text.includes(word));
}

/** The words that narrow a permission to one kind of work. */
function parseKeywords(raw: unknown): string[] {
  const rawWords = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const keywords = [...new Set(rawWords.map((w) => String(w).trim().toLowerCase()).filter(Boolean))];
  if (keywords.length > MAX_KEYWORDS || keywords.some((w) => w.length > MAX_KEYWORD_CHARS)) {
    throw new TrustError(`keywords: at most ${MAX_KEYWORDS} words of at most ${MAX_KEYWORD_CHARS} characters`);
  }
  return keywords;
}

/** The money and the time a permission allows: what one run may cost, what a day may, how many runs, for how long. */
function parseAllowance(body: Record<string, unknown>, limits: TrustSettings): { dailyBudgetUsd: number; maxRunUsd: number; maxRunsPerDay: number; days: number } {
  const dailyBudgetUsd = Number(body.dailyBudgetUsd);
  if (!Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd <= 0 || dailyBudgetUsd > limits.maxDailyUsd) {
    throw new TrustError(`dailyBudgetUsd must be above 0 and at most ${limits.maxDailyUsd}`);
  }
  // What one run may cost. The run is stopped when it reaches this, so it is a ceiling and not a guess, and it is what a run is reserved at
  const maxRunUsd = body.maxRunUsd === undefined ? Math.min(dailyBudgetUsd, 1) : Number(body.maxRunUsd);
  if (!Number.isFinite(maxRunUsd) || maxRunUsd <= 0 || maxRunUsd > dailyBudgetUsd) throw new TrustError('maxRunUsd must be above 0 and no more than the daily allowance');
  const maxRunsPerDay = body.maxRunsPerDay === undefined ? 5 : Number(body.maxRunsPerDay);
  if (!Number.isInteger(maxRunsPerDay) || maxRunsPerDay < 1 || maxRunsPerDay > 50) throw new TrustError('maxRunsPerDay must be a whole number from 1 to 50');
  const days = body.days === undefined ? 7 : Number(body.days);
  if (!Number.isFinite(days) || days <= 0 || days > limits.maxDays) throw new TrustError(`days must be above 0 and at most ${limits.maxDays}: a permission always ends`);
  return { dailyBudgetUsd: Math.round(dailyBudgetUsd * 100) / 100, maxRunUsd: Math.round(maxRunUsd * 100) / 100, maxRunsPerDay, days };
}

/** What a permission is made of, checked: every limit a permission has is enforced here, before anything is stored. */
function parseGrant(body: Record<string, unknown>, limits: TrustSettings): Pick<TrustGrant, 'profile' | 'keywords' | 'maxRisk' | 'dailyBudgetUsd' | 'maxRunUsd' | 'maxRunsPerDay' | 'note'> & { days: number } {
  const profile = typeof body.profile === 'string' ? body.profile.trim() : '';
  if (!profile) throw new TrustError('profile must name the profile the permission is for');

  const maxRisk = body.maxRisk === undefined ? 'low' : body.maxRisk;
  if (maxRisk === 'high') throw new TrustError('A permission never covers high risk work: that is always your call.');
  if (maxRisk !== 'low' && maxRisk !== 'medium') throw new TrustError("maxRisk must be 'low' or 'medium'");

  const allowance = parseAllowance(body, limits);
  const keywords = parseKeywords(body.keywords);
  const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim().slice(0, MAX_NOTE_CHARS) : undefined;
  return { profile, keywords, maxRisk, ...allowance, ...(note && { note }) };
}

const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

const decidedBy = (grant: TrustGrant): string => `Standing permission ${grant.id} (granted by the owner)`;

const justification = (grant: TrustGrant, subject: GateSubject): string =>
  `Covered by permission ${grant.id}: ${subject.assessment.level} risk, at most ${money(grant.maxRunUsd)} a run and ${money(grant.dailyBudgetUsd)} a day for ${grant.profile}${grant.keywords.length ? ` (${grant.keywords.join(', ')})` : ''}.`;

/** Work a person who is not the owner put on the board (see the gateway: it marks them). */
const isGuestWork = (task: Pick<BoardTask, 'createdBy'>): boolean => task.createdBy.startsWith('chat:guest:');

export class TrustService {
  private readonly store: TrustStore;
  private readonly board: TrustBoardPort;
  private readonly money: TrustMoneyPort;
  private readonly bus: NonNullable<TrustOptions['bus']>;
  private readonly settings: TrustSettings;
  private readonly clock: () => number;
  private readonly log: NonNullable<TrustOptions['log']>;
  private ask: BudgetAsk | undefined;
  /** The owner's permissions for the house (`devices.ts`). */
  readonly devices: DeviceTrust;
  private home: HomeActionsPort | undefined;
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly options: TrustOptions) {
    this.store = options.store;
    this.board = options.board;
    this.money = options.money;
    this.bus = options.bus;
    this.settings = options.settings ?? trustSettings();
    this.clock = options.now ?? Date.now;
    this.log = options.log ?? ((level, message) => (level === 'warn' ? console.warn : console.log)(`[Trust] ${message}`));
    this.home = options.home;
    this.devices = new DeviceTrust(options.store, this.settings, this.clock, (kind, via, subject, detail) => options.store.record(kind, via, subject, detail, this.clock()));
  }

  /** Connects the house: its requests that wait for the owner are then listed and settled with the rest. */
  attachHome(home: HomeActionsPort | undefined): void {
    this.home = home;
  }

  get config(): TrustSettings {
    return this.settings;
  }

  /** Listens to the board: a run that parks at the gate is looked at straight away, and a run that ends under a grant is written up. */
  start(): this {
    if (this.unsubscribe) return this;
    const stopBoard = this.board.onSettled((event) => this.settled(event));
    // A delegation reaching a profile's gate is announced on the bus; look at it on the next turn, once the ledger has it
    const stopBus = this.bus.subscribe?.((event) => {
      if (event.kind !== 'a2a.task' || event.state !== 'waiting' || !this.options.delegations) return;
      const timer = setTimeout(() => this.safely(() => void this.evaluateDelegation(event.taskId)), 0);
      timer.unref?.();
    });
    this.unsubscribe = () => {
      stopBoard();
      stopBus?.();
    };
    return this;
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** Stops listening and closes the store. */
  close(): void {
    this.stop();
    this.store.close();
  }

  // ---- grants: made by the owner, through the app's API only ----

  createGrant(raw: unknown, via: DecisionRoute): TrustGrant {
    // A spoken or typed sentence is not enough to hand out standing permission; only the app's own screen and API are
    if (via !== 'ui' && via !== 'api') throw new TrustError('A standing permission is made in the app, not by voice or in a chat.', 403);
    const input = parseGrant(asRecord(raw), this.settings);
    if (this.options.knownProfile && !this.options.knownProfile(input.profile)) throw new TrustError(`There is no profile called '${input.profile}'`, 404);

    const now = this.clock();
    const { days, ...fields } = input;
    const grant = this.store.addGrant({ ...fields, createdAt: now, expiresAt: now + Math.round(days * DAY_MS), createdVia: via });
    this.store.record('grant.created', via, grant.id, `${grant.profile} up to ${grant.maxRisk} risk, ${money(grant.dailyBudgetUsd)} a day, until ${new Date(grant.expiresAt).toISOString()}`, now);
    this.log('info', `the owner granted ${grant.id}: ${grant.profile}, up to ${grant.maxRisk} risk, ${money(grant.dailyBudgetUsd)} a day`);
    return grant;
  }

  /** Takes a permission back at once. Work already running under it carries on; nothing new goes ahead. */
  revokeGrant(id: string, via: DecisionRoute): TrustGrant {
    const grant = this.store.grant(id);
    if (!grant) throw new TrustError(`There is no permission '${id}'`, 404);
    if (this.store.revokeGrant(id, this.clock())) this.store.record('grant.revoked', via, id, grant.profile, this.clock());
    return this.store.grant(id)!;
  }

  grants(): GrantView[] {
    const now = this.clock();
    const day = startOfLocalDay(now);
    return this.store.grants().map((grant) => {
      const used = this.store.spentUnder(grant.id, day);
      return {
        ...grant,
        active: grant.revokedAt === undefined && grant.expiresAt > now,
        spentTodayUsd: Math.round(used.usd * 100) / 100,
        runsToday: used.runs,
        remainingUsd: Math.max(0, Math.round((grant.dailyBudgetUsd - used.usd) * 100) / 100),
      };
    });
  }

  uses(grantId: string, limit = 50): GrantUse[] {
    return this.store.usesOf(grantId).slice(-limit).reverse();
  }

  audit(limit = 50): TrustEvent[] {
    return this.store.events(Math.min(Math.max(limit, 1), 500));
  }

  // ---- risk ----

  /** How risky a task is. Only ever the rules; the more cautious reading of any two always wins. */
  assess(task: BoardTask): RiskAssessment {
    const entry = this.options.profile?.(task.app);
    return this.rate(task.app, {
      profileSensitive: entry?.sensitive,
      classification: entry?.classification,
      highImpact: task.highImpact,
      origin: task.origin,
      paths: [task.targetDirectory, ...pathsIn(`${task.title} ${task.description}`)],
      tainted: isGuestWork(task),
    });
  }

  /** The same for work the assistant delegated to a profile. A delegation the owner did not ask for, or whose words look injected, is high. */
  assessDelegation(d: WaitingDelegation): RiskAssessment {
    const entry = this.options.profile?.(d.profile);
    const classification = entry?.classification === 'confidential' || d.classification === 'confidential' ? 'confidential' : (entry?.classification ?? d.classification);
    return this.rate(d.profile, {
      profileSensitive: entry?.sensitive,
      classification,
      highImpact: d.requireApproval,
      origin: 'delegation',
      paths: pathsIn(d.instruction),
      tainted: d.tainted || !d.byOwner,
    });
  }

  private rate(profile: string, facts: RiskFacts): RiskAssessment {
    const since = this.clock() - FAILURE_WINDOW_MS;
    const recentFailures = this.store.usesOfProfile(profile, since).filter((u) => u.clean === false).length;
    return assessRisk({ ...facts, estimatedCostUsd: this.expectedCost(profile), recentFailures }, riskLimitsFromEnv());
  }

  /** What a run of this profile usually costs, a little over its recent average, once there are runs to tell: nothing is said before that. */
  private expectedCost(profile: string): number | undefined {
    const costs = this.store
      .usesOfProfile(profile, this.clock() - 30 * DAY_MS, 20)
      .map((u) => u.costUsd)
      .filter((c): c is number => c !== undefined);
    if (costs.length < 3) return undefined;
    return Math.max(0.01, (costs.reduce((a, b) => a + b, 0) / costs.length) * 1.5);
  }

  // ---- the gate ----

  /** Whether a task waiting at the gate is covered by a permission, and if so lifts the gate in its name. */
  evaluate(taskId: string): GateResult {
    if (!this.settings.enabled) return { kind: 'off' };
    let task: BoardTask;
    try {
      task = this.board.get(taskId);
    } catch {
      return { kind: 'gone' };
    }
    if (task.status !== 'awaiting_approval') return { kind: 'gone' };
    const subject: GateSubject = { id: taskId, kind: 'task', profile: task.app, title: task.title, text: `${task.title} ${task.description}`, assessment: this.assess(task), baselineUsd: task.costUsd };
    return this.lift(subject, {
      ready: () => this.board.tasksWithStatus('running').length === 0,
      approve: (grant) => this.board.decide(taskId, { decision: 'APPROVED', decidedBy: decidedBy(grant), justification: justification(grant, subject), maxCostUsd: grant.maxRunUsd }),
    });
  }

  /** The same for a delegation parked at a profile's own gate. */
  evaluateDelegation(taskId: string): GateResult {
    const port = this.options.delegations;
    if (!this.settings.enabled || !port) return { kind: 'off' };
    const d = port.waiting().find((w) => w.taskId === taskId);
    if (!d) return { kind: 'gone' };
    const subject: GateSubject = { id: taskId, kind: 'delegation', profile: d.profile, title: oneLine(d.instruction, 90), text: d.instruction, assessment: this.assessDelegation(d), baselineUsd: 0 };
    return this.lift(subject, {
      approve: (grant) => {
        const run = port.decide(d, { decision: 'APPROVED', decidedBy: decidedBy(grant), justification: justification(grant, subject), costLimit: this.costLimit(grant) });
        void run.then(
          (end) => this.endUse(taskId, end.ok ? 'completed' : 'failed', end.costUsd, end.clean),
          // Refused at the door: it never ran, and counts for nothing
          () => this.store.voidUse(taskId)
        );
      },
    });
  }

  /** The dollar limit a run under `grant` is stopped at, counted the way the board books it. */
  private costLimit(grant: TrustGrant): { usd: number; flatUsdPerMTok: number } {
    return { usd: grant.maxRunUsd, flatUsdPerMTok: this.options.flatUsdPerMTok?.() ?? 1 };
  }

  /**
   * The part the two kinds share: find a permission that covers the subject and has room, and lift the gate in its name. A permission is
   * reserved at its per-run limit, which the run is held to, so the allowance and the day's ceiling are checked against what the run can
   * cost at most and not against a guess.
   */
  private lift(subject: GateSubject, how: { ready?: () => boolean; approve: (grant: TrustGrant) => void }): GateResult {
    const now = this.clock();
    // Stopping a second time on the same work is not covered by what covered the first: the owner decides it
    if (this.store.openUse(subject.id)) return { kind: 'already' };
    const { assessment } = subject;
    if (assessment.level === 'high') return { kind: 'high', assessment };
    const covering = this.store.activeGrants(now).filter((g) => g.profile === subject.profile && matchesGrant(g, { title: subject.text, description: '' }) && within(assessment.level, g.maxRisk));
    if (covering.length === 0) return { kind: 'uncovered', assessment };

    const day = startOfLocalDay(now);
    const open = covering
      .map((grant) => ({ grant, used: this.store.spentUnder(grant.id, day) }))
      .filter(({ grant, used }) => used.runs < grant.maxRunsPerDay && used.usd + grant.maxRunUsd <= grant.dailyBudgetUsd)
      .sort((a, b) => b.grant.dailyBudgetUsd - b.used.usd - (a.grant.dailyBudgetUsd - a.used.usd));
    if (open.length === 0) return { kind: 'allowance', reason: "the permission's allowance for today is used up" };

    // A permission spends inside the day's ceiling, never past it. Out of room it asks for more; it does not go on.
    const fits = open.find(({ grant }) => this.money.spentToday(now) + grant.maxRunUsd <= this.money.dailyLimit(now));
    if (!fits) {
      this.askForBudget(now);
      return { kind: 'ceiling', reason: "today's budget is used up" };
    }
    if (how.ready && !how.ready()) return { kind: 'busy' };

    const { grant } = fits;
    try {
      how.approve(grant);
    } catch (err) {
      return { kind: 'refused', reason: (err as Error)?.message ?? String(err) };
    }
    this.store.addUse({ grantId: grant.id, taskId: subject.id, profile: subject.profile, at: now, risk: assessment.level, reservedUsd: grant.maxRunUsd, baselineUsd: subject.baselineUsd });
    this.store.record('gate.auto', 'grant', subject.id, `${grant.id}: ${subject.title} (${assessment.level}${subject.kind === 'delegation' ? ', delegated' : ''})`, now);
    this.bus.publish({ kind: 'trust.auto', taskId: subject.id, title: subject.title, app: subject.profile, grantId: grant.id, risk: assessment.level === 'medium' ? 'medium' : 'low' });
    return { kind: 'approved', grant, assessment };
  }

  /** Looks at everything waiting at the gate, the day's budget, and the track records. Called on every Autopilot tick. */
  sweep(): void {
    if (!this.settings.enabled) return;
    for (const task of this.board.tasksWithStatus('awaiting_approval')) this.evaluate(task.id);
    for (const d of this.options.delegations?.waiting() ?? []) this.evaluateDelegation(d.taskId);
    this.checkBudget();
    this.proposeGrants();
  }

  private settled(event: SettledEvent): void {
    const now = this.clock();
    if (event.outcome === 'suspended') {
      let app = '';
      try {
        app = this.board.get(event.taskId).app;
      } catch {
        return;
      }
      this.store.record('gate.parked', event.trigger, event.taskId, app, now);
      // After the board has finished writing the task down
      const timer = setTimeout(() => this.safely(() => void this.evaluate(event.taskId)), 0);
      timer.unref?.();
      return;
    }
    const use = this.store.openUse(event.taskId);
    if (!use) return;
    let task: BoardTask | undefined;
    try {
      task = this.board.get(event.taskId);
    } catch {
      // the card is gone: the run still ended
    }
    const clean = event.outcome === 'completed' && task?.result?.pullRequest?.tier !== 'review' && task?.result?.qualityGate?.passed !== false;
    this.endUse(event.taskId, event.outcome, Math.max(0, (task?.costUsd ?? use.baselineUsd) - use.baselineUsd), clean);
  }

  /** Writes down how a run under a permission ended and what it cost. */
  private endUse(taskId: string, outcome: string, costUsd: number, clean: boolean): void {
    const use = this.store.openUse(taskId);
    if (!use) return;
    this.store.settleUse(use.id, { outcome, costUsd, clean, at: this.clock() });
    this.store.record(clean ? 'use.clean' : 'use.unclean', 'grant', taskId, `${use.grantId}: ${outcome}`, this.clock());
  }

  private safely(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.log('warn', `trust gate failed: ${(err as Error)?.message ?? err}`);
    }
  }

  // ---- the day's budget ----

  /** The open request for more budget, if there is one today. */
  budgetAsk(): BudgetAsk | undefined {
    const day = startOfLocalDay(this.clock());
    if (this.ask?.day === day) return this.ask;
    this.ask = undefined;
    // Asked before a restart, and not answered since: it stands
    const id = `budget-${day}`;
    const events = this.store.events(200).filter((e) => e.subject === id);
    if (events.some((e) => e.kind === 'budget.asked')) {
      const answer = events.find((e) => e.kind === 'budget.extended' || e.kind === 'budget.declined');
      const asked = events.find((e) => e.kind === 'budget.asked')!;
      this.ask = { id, day, amountUsd: Number(asked.detail) || 1, status: answer ? (answer.kind === 'budget.extended' ? 'extended' : 'declined') : 'open' };
    }
    return this.ask;
  }

  private checkBudget(): void {
    const now = this.clock();
    if (this.money.spentToday(now) < this.money.dailyLimit(now)) return;
    // Out of budget with nothing to spend it on is not worth a word
    if (this.board.tasksWithStatus('todo').length === 0 && this.board.tasksWithStatus('awaiting_approval').length === 0) return;
    this.askForBudget(now);
  }

  private askForBudget(now: number): void {
    const existing = this.budgetAsk();
    if (existing) return;
    const room = this.settings.maxExtensionUsd - this.money.budgetExtraToday(now);
    if (room <= 0) return;
    const limit = this.money.dailyLimit(now);
    const amountUsd = Math.min(room, Math.max(1, Math.round(limit * 50) / 100));
    const day = startOfLocalDay(now);
    const ask: BudgetAsk = { id: `budget-${day}`, day, amountUsd, status: 'open' };
    this.ask = ask;
    this.store.record('budget.asked', 'system', ask.id, String(amountUsd), now);
    this.bus.publish({
      kind: 'trust.ask',
      askId: ask.id,
      ask: 'budget',
      title: `Today's budget is used up (${money(this.money.spentToday(now))} of ${money(limit)}) and work is waiting`,
      detail: `Say "extend" to add ${money(amountUsd)} for today, or reply /extend ${amountUsd}.`,
      amountUsd,
    });
  }

  /**
   * Adds to today's budget on the owner's word. The amount defaults to what was asked; a word or a tap can add at most
   * `maxExtensionUsd` in a day in all, so no route here is a blank cheque.
   */
  extendBudget(amountUsd: number | undefined, route: DecisionRoute): { ok: boolean; message: string } {
    const now = this.clock();
    const ask = this.budgetAsk();
    const wanted = amountUsd ?? (ask?.status === 'open' ? ask.amountUsd : undefined);
    if (wanted === undefined) return { ok: false, message: 'Nothing is waiting for more budget. Say "extend 5" to add $5 for today.' };
    if (!Number.isFinite(wanted) || wanted <= 0) return { ok: false, message: 'The amount must be above zero.' };
    const room = this.settings.maxExtensionUsd - this.money.budgetExtraToday(now);
    if (room <= 0) return { ok: false, message: `Today's budget has already been extended by ${money(this.money.budgetExtraToday(now))}, the most a word or a tap can add in a day. Raise it in the app if you mean to.` };
    const amount = Math.round(Math.min(wanted, room) * 100) / 100;
    this.board.extendBudget({ amountUsd: amount });
    this.store.record('budget.extended', route, ask?.id ?? `budget-${startOfLocalDay(now)}`, String(amount), now);
    if (ask) ask.status = 'extended';
    this.options.wake?.();
    const capped = amount < wanted ? ` (the most that can be added by a word in a day is ${money(this.settings.maxExtensionUsd)})` : '';
    return { ok: true, message: `Added ${money(amount)} to today's budget${capped}. It is ${money(this.money.dailyLimit(now))} for today.` };
  }

  declineBudget(route: DecisionRoute): { ok: boolean; message: string } {
    const ask = this.budgetAsk();
    if (!ask || ask.status !== 'open') return { ok: false, message: 'No request for more budget is open.' };
    ask.status = 'declined';
    this.store.record('budget.declined', route, ask.id, String(ask.amountUsd), this.clock());
    return { ok: true, message: "Left today's budget as it is. Work resumes tomorrow." };
  }

  // ---- what waits for the owner, and quick decisions ----

  pending(): Pending {
    const tasks: PendingGate[] = this.board.tasksWithStatus('awaiting_approval').map((task) => {
      const assessment = this.assess(task);
      return { id: task.id, kind: 'task', title: task.title, app: task.app, risk: assessment.level, reasons: assessment.reasons };
    });
    const delegated: PendingGate[] = (this.options.delegations?.waiting() ?? []).map((d) => {
      const assessment = this.assessDelegation(d);
      return { id: d.taskId, kind: 'delegation', title: oneLine(d.instruction, 90), app: d.profile, risk: assessment.level, reasons: assessment.reasons };
    });
    const actions: PendingGate[] = (this.home?.pending() ?? []).map((a) => ({ id: a.id, kind: 'action', title: a.summary, app: 'home', risk: riskOfClass(a.class), reasons: [a.why] }));
    const gates = [...tasks, ...delegated, ...actions];
    const budget = this.budgetAsk();
    return { gates, ...(budget?.status === 'open' && { budget }) };
  }

  /**
   * "Approve" or "reject" without an id: settles the one thing that waits. With several, it lists them rather than guess, and a
   * decision by voice only settles what is no riskier than a voice may settle (see `owner.ts`). `handled: false` means nothing
   * waited, so the words were not about this and the message goes on as any other.
   */
  decideQuick(decision: 'APPROVED' | 'REJECTED', route: DecisionRoute, id?: string): { handled: boolean; message: string } {
    const pending = this.pending();
    const items = [...pending.gates.map((g) => ({ kind: 'gate' as const, gate: g })), ...(pending.budget ? [{ kind: 'budget' as const }] : [])];
    if (items.length === 0) return { handled: false, message: '' };
    const wanted = id ? items.find((i) => i.kind === 'gate' && i.gate.id === id) : items.length === 1 ? items[0] : undefined;
    if (!wanted) {
      const list = pending.gates.map((g) => `${g.id} "${g.title}" (${g.risk} risk)`).concat(pending.budget ? ['the budget request'] : []);
      return { handled: true, message: `${items.length} things are waiting: ${list.join('; ')}. Say which with /approve <id>.` };
    }
    if (wanted.kind === 'budget') {
      return decision === 'APPROVED' ? this.withHandled(this.extendBudget(undefined, route)) : this.withHandled(this.declineBudget(route));
    }
    const gate = wanted.gate;
    if (!within(gate.risk, ceilingFor(route))) {
      return { handled: true, message: `"${gate.title}" is ${gate.risk} risk${gate.reasons[0] ? ` (${gate.reasons[0]})` : ''}. Decide that one in the app, or type /${decision === 'APPROVED' ? 'approve' : 'reject'} ${gate.id}.` };
    }
    const said = { decision, decidedBy: `Owner (${route})`, justification: `${decision === 'APPROVED' ? 'Approved' : 'Rejected'} by the owner by ${route}.` };
    try {
      if (gate.kind === 'delegation') this.decideDelegation(gate.id, said);
      else if (gate.kind === 'action') return this.decideAction(gate, decision, route);
      else this.board.decide(gate.id, said);
    } catch (err) {
      return { handled: true, message: `Could not record that: ${(err as Error)?.message ?? err}` };
    }
    this.store.record('gate.owner', route, gate.id, `${decision}: ${gate.title}`, this.clock());
    return { handled: true, message: `${decision === 'APPROVED' ? 'Approved' : 'Rejected'} "${gate.title}".` };
  }

  /** The owner's word on something Seraph asked to do to the house. The action is done in the background; how it ended is announced. */
  private decideAction(gate: PendingGate, decision: 'APPROVED' | 'REJECTED', route: DecisionRoute): { handled: boolean; message: string } {
    const home = this.home;
    if (!home) return { handled: true, message: 'Home Assistant is not connected.' };
    this.store.record('gate.owner', route, gate.id, `${decision}: ${gate.title}`, this.clock());
    if (decision === 'REJECTED') return { handled: true, message: home.reject(gate.id).message };
    void home.approve(gate.id, route).then(
      (r) => this.bus.publish({ kind: 'home.result', ok: r.ok, summary: r.message }),
      (err) => this.bus.publish({ kind: 'home.result', ok: false, summary: `Could not do it: ${(err as Error)?.message ?? err}` })
    );
    return { handled: true, message: `Approved: ${gate.title}. Doing it now.` };
  }

  /** The owner's own decision on a delegation parked at a profile's gate. The run goes on in the background; the ledger is closed when it ends. */
  private decideDelegation(taskId: string, input: { decision: 'APPROVED' | 'REJECTED'; decidedBy: string; justification: string }): void {
    const port = this.options.delegations;
    const d = port?.waiting().find((w) => w.taskId === taskId);
    if (!port || !d) throw new TrustError('That delegation is no longer waiting for a decision.', 409);
    void port.decide(d, input).catch((err) => this.log('warn', `could not record the decision on ${taskId}: ${(err as Error)?.message ?? err}`));
  }

  private withHandled(result: { ok: boolean; message: string }): { handled: boolean; message: string } {
    return { handled: true, message: result.message };
  }

  // ---- proposals: Seraph suggests, the owner decides ----

  proposals(): TrustProposal[] {
    const now = this.clock();
    const gated = new Set(this.store.events(1000, 'gate.parked').map((e) => e.subject));
    const covered = new Set(this.store.activeGrants(now).map((g) => g.profile));
    return buildProposals({
      tasks: this.board.tasks(),
      gated,
      covered,
      assess: (task) => this.assess(task),
      now,
      minRuns: this.settings.proposeMinRuns,
    });
  }

  private proposeGrants(): void {
    const now = this.clock();
    for (const p of this.proposals()) {
      if (now - this.store.lastEvent('proposal.shown', p.profile) < PROPOSAL_REPEAT_MS) continue;
      this.store.record('proposal.shown', 'system', p.profile, p.line, now);
      this.bus.publish({ kind: 'trust.proposal', profile: p.profile, runs: p.runs, line: p.line });
    }
  }
}
