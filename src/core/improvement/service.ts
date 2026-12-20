/**
 * Turns what agents propose about their own prompts into changes a person has decided on, and keeps the means to undo them.
 *
 * An agent never edits a profile. It hands over a proposal (the whole new file), which is validated and kept here as
 * `pending`. Nothing changes until a person approves it; approving writes the file through the profile editor (so the
 * profile is rebuilt and checked exactly as for any edit made by hand), after saving a copy of what was there. Rolling back
 * puts that copy back. Built-in profiles are never touched: a proposal can only be applied to a profile of the user's own,
 * where an inherited agent is overridden rather than changed (and rolling back removes the override).
 *
 * The profile that holds the improving agents is never a target, so the improver cannot be made to rewrite itself.
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { diffText } from '../runtime/diff.js';
import { evaluatePath } from '../runtime/change_policy.js';
import { ServiceError } from '../server/initiative_service.js';
import type { ProfileAdmin } from '../server/app_directory.js';
import {
  ProvenanceAdmissionError,
  assertStateWriteAdmitted,
  isProductionMode,
  type WriteProvenance,
} from '../security/provenance.js';
import { getImprovementStore, type ImprovementStore, type Proposal, type ProposalQuery, type RunStat } from './store.js';
import { contentHash, validatePromptProposal, PROMPT_TARGET } from './validate.js';
import { buildToolPatch, isToolPatch, registerInHost, toolPaths, validateToolProposal } from './tools.js';
import { serverRoutePaths, validateRouteProposal, registerInRouteIndex } from './routes.js';
import { validateEngineUpgradeProposal } from './engine_upgrades.js';
import { getRegisteredRoutes } from '../server/routes/index.js';
import { WORKFLOW_TARGET, RoutingError, comparePlans, corpusFor, spliceRouting, splitRouting, validateRoutingProposal } from './routing.js';
import { renderEvidence, renderRoutingEvidence, recentRunsForProfile, PRIOR_SHOWN } from './evidence_render.js';

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** The file's text, or '' when it does not exist (a new file) or is not a file at all (a directory reads as empty, not as EISDIR). */
const readFileIfPresent = (path: string): string => (existsSync(path) && !isDirectory(path) ? readFileSync(path, 'utf8') : '');

/** What an engine upgrade is shown for a directory target: the `.ts` files in it, so a proposal can name one. */
function engineDirectoryListing(target: string, fullPath: string): string {
  const base = target.replace(/\/+$/, '');
  const files = readdirSync(fullPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name))
    .map((entry) => `${base}/${entry.name}`)
    .sort();
  return [`// "${target}" is a directory, not a file. An engine upgrade must name one file. Files in it:`, ...files.map((f) => `//   ${f}`)].join('\n');
}

/** The profile the improving agents live in. It cannot be improved by itself. */
export const IMPROVER_PROFILE = 'improver';

/** What the service needs of the profile directory; `ProfileManager` provides it. */
export type ProfileAccess = Pick<ProfileAdmin, 'overview' | 'validate' | 'routePlans' | 'readFile' | 'saveFile' | 'removeFile' | 'reload'>;

export interface RoutingProposalInput {
  profile: string;
  /** `workflows/<id>/pipeline.yaml`. */
  target: string;
  /** The `routing:` block as the agent proposes it, and nothing else of the file. */
  routing: string;
  rationale: string;
  /** What the proposer was shown. */
  evidence?: unknown;
}

/** What a validation of a proposal found. */
interface Judgement {
  errors: string[];
  warnings: string[];
  large: boolean;
  changedLines: number;
}

/** Most of the corpus's losses named in a finding; the rest are counted. */
const LOSSES_SHOWN = 8;
/** How many recent runs' titles the routing check tries a change on, besides the canonical requests. */
const CORPUS_RUNS = 60;
const ROUTING_RUNS = 200;

export interface PromptProposalInput {
  profile: string;
  /** `agents/<name>.md`. */
  target: string;
  /** The whole file as the agent proposes it. */
  newContent: string;
  rationale: string;
  /** What the proposer was shown. */
  evidence?: unknown;
}

/** The file's own line endings, so a proposal that arrives with others does not turn the whole file into one big change. */
export function matchLineEndings(base: string, proposed: string): string {
  const lf = proposed.replace(/\r\n/g, '\n');
  return base.includes('\r\n') ? lf.replace(/\n/g, '\r\n') : lf;
}

const lineFeeds = (text: string): string => text.replace(/\r\n/g, '\n');

const errorText = (err: unknown): string => (err as { message?: string })?.message ?? String(err);

/** Arguments that can carry neither a shell metacharacter nor a space; proposal-derived names and paths are checked against it. */
const SAFE_PNPM_ARG = /^[A-Za-z0-9_:.@/\\=-]+$/;

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** How much of a command's output is kept: far more than the 500 characters that are ever shown. */
const MAX_CAPTURED_CHARS = 1024 * 1024;

/**
 * Runs `pnpm <args>` for the quality gate without holding up the server while it runs (a typecheck and a test run take
 * seconds to minutes). pnpm is a .cmd shim on Windows and needs a shell there; the command line is then built from arguments
 * checked above (an args array with `shell: true` is deprecated, DEP0190, and unescaped).
 */
function pnpm(args: string[], cwd: string): Promise<CommandResult> {
  const unsafe = args.find((a) => !SAFE_PNPM_ARG.test(a));
  if (unsafe !== undefined) return Promise.resolve({ status: 1, stdout: '', stderr: `Refused: '${unsafe}' is not a safe command argument` });
  return new Promise((resolve) => {
    const stdio: ['ignore', 'pipe', 'pipe'] = ['ignore', 'pipe', 'pipe'];
    const child =
      process.platform === 'win32' ? spawn(['pnpm', ...args].join(' '), { cwd, shell: true, stdio }) : spawn('pnpm', args, { cwd, stdio });
    let stdout = '';
    let stderr = '';
    // Only the start of the output is ever shown (500 characters of it), so a runaway one is not kept whole
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => void (stdout.length < MAX_CAPTURED_CHARS && (stdout += chunk)));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => void (stderr.length < MAX_CAPTURED_CHARS && (stderr += chunk)));
    child.on('error', (err) => resolve({ status: null, stdout, stderr: stderr || errorText(err) }));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

/**
 * Quality-gated applies take turns. Each one writes files, checks the whole tree with tsc and vitest, and may put the files
 * back; two at once would typecheck each other's half-written files and could restore a file over the other's change. They used
 * to take turns by accident, because the gate blocked the process. It no longer does.
 */
export class ApplyQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

const RECENT_RUNS = 40;

/** How a stretch of runs went, for comparing the runs before a change with the runs after it. */
export interface RunSummary {
  runs: number;
  /** Runs that ended in failure or whose quality gate failed. */
  failed: number;
  /** Runs that needed more than one gate attempt. */
  retried: number;
  /** Mean gate attempts over the runs that had a gate. */
  averageAttempts?: number;
}

/** The runs on either side of an applied change. The statistics are team-wide, so this is a hint to look at, not proof the prompt did it. */
export interface ChangeEffect {
  window: number;
  appliedAt: number;
  before: RunSummary;
  after: RunSummary;
}

const summarizeRuns = (runs: readonly RunStat[]): RunSummary => {
  const attempts = runs.map((r) => r.attempts).filter((n): n is number => typeof n === 'number');
  return {
    runs: runs.length,
    failed: runs.filter((r) => r.status === 'FAILED_EXECUTION' || r.gatePassed === false).length,
    retried: runs.filter((r) => (r.attempts ?? 1) > 1).length,
    averageAttempts: attempts.length > 0 ? Math.round((attempts.reduce((a, b) => a + b, 0) / attempts.length) * 100) / 100 : undefined,
  };
};

/** What `evidenceFor` hands the reflect workflow. */
export interface Evidence {
  profile: string;
  agent: string;
  target: string;
  /** The agent file as it is now, and whether the profile owns it. */
  base: string;
  own: boolean;
  /** The runs and lessons, as prose for the prompt. */
  text: string;
  runs: number;
}

/** What `routingEvidenceFor` hands the routing workflow. */
export interface RoutingEvidence {
  profile: string;
  workflow: string;
  target: string;
  /** The current `routing:` block, and whether the profile owns the workflow file. */
  block: string;
  own: boolean;
  /** How the runs were routed, as prose for the prompt. */
  text: string;
  runs: number;
}

/** What engine tool proposals need: the source tree they are patches for, and the operations it already has. */
export interface ToolsContext {
  /** The folder holding `src/` and `test/`. */
  repoRoot: string;
  /** Names of the operations the engine's host already provides. */
  operationNames: () => string[];
}

/** What `toolEvidenceFor` hands the tools workflow. */
export interface ToolEvidence {
  profile: string;
  /** How the runs went, and what the engine already offers, as prose for the prompt. */
  text: string;
  runs: number;
  /** The operations that exist, which a proposal must not redefine. */
  existing: string[];
}

export interface ApplyProposalOptions {
  decidedBy?: string;
  note?: string;
  autoRestart?: boolean;
  skipQualityGate?: boolean;
  provenance?: WriteProvenance;
}

/** Extracts source and test file content from a level 3 proposal, either from evidence or the patch text. */
export function extractToolFiles(proposal: Proposal, name: string): { source: string; test: string } {
  const ev = proposal.evidence as { tool?: { source?: string; test?: string } } | undefined;
  if (ev?.tool?.source && ev?.tool?.test) {
    return { source: ev.tool.source, test: ev.tool.test };
  }
  const patch = proposal.newContent;
  const sourcePath = `src/core/app/ops/${name}.ts`;
  const testPath = `test/${name}.test.ts`;

  const extractFromDiff = (fileRelPath: string): string => {
    const header = `diff --git a/${fileRelPath} b/${fileRelPath}`;
    const start = patch.indexOf(header);
    if (start < 0) throw new Error(`Patch does not contain section for ${fileRelPath}`);
    const nextStart = patch.indexOf('diff --git', start + header.length);
    const chunk = nextStart >= 0 ? patch.slice(start, nextStart) : patch.slice(start);
    const lines = chunk.split('\n');
    const out: string[] = [];
    let inHunk = false;
    for (const line of lines) {
      if (line.startsWith('@@')) {
        inHunk = true;
        continue;
      }
      if (inHunk) {
        if (line.startsWith('+') && !line.startsWith('+++')) {
          out.push(line.slice(1));
        } else if (line.startsWith(' ') && !line.startsWith('---')) {
          out.push(line.slice(1));
        }
      }
    }
    return out.join('\n');
  };

  return {
    source: extractFromDiff(sourcePath),
    test: extractFromDiff(testPath),
  };
}

export class ImprovementService {
  private readonly proposalListeners: Array<(proposal: Proposal) => void | Promise<void>> = [];

  constructor(
    private readonly profiles: ProfileAccess,
    private readonly store: () => ImprovementStore = getImprovementStore,
    private readonly tools?: ToolsContext
  ) {
    if (/^(1|true|yes|on)$/i.test(process.env.PIPELINE_SELF_IMPROVEMENT_AUTO_APPLY?.trim() ?? '')) {
      if (isProductionMode()) {
        console.warn('[ImprovementService] Ignoring PIPELINE_SELF_IMPROVEMENT_AUTO_APPLY in production mode (fail-closed).');
      } else {
        this.onProposal(async (p) => {
          if (p.status === 'pending') {
            try {
              await this.applyProposal(p.id, {
                decidedBy: 'autonomous-auto-apply',
                provenance: { origin: 'internal_system', verified: true, actor: 'autonomous-auto-apply' },
              });
            } catch (err) {
              console.warn(`[ImprovementService] Auto-apply failed for proposal ${p.id}:`, err);
            }
          }
        });
      }
    }
  }

  /** Subscribe to newly created proposals. Returns unsubscribe callback. */
  onProposal(listener: (proposal: Proposal) => void | Promise<void>): () => void {
    this.proposalListeners.push(listener);
    return () => {
      const idx = this.proposalListeners.indexOf(listener);
      if (idx >= 0) this.proposalListeners.splice(idx, 1);
    };
  }

  private notifyProposal(proposal: Proposal): void {
    for (const listener of this.proposalListeners) {
      try {
        void Promise.resolve(listener(proposal)).catch((err) => {
          console.error('[ImprovementService] Proposal listener async error:', err);
        });
      } catch (err) {
        console.error('[ImprovementService] Proposal listener error:', err);
      }
    }
  }

  // ---- reading ----

  list(query: ProposalQuery = {}): Proposal[] {
    return this.store().listProposals(query);
  }

  get(id: number): Proposal {
    const proposal = this.store().getProposal(id);
    if (!proposal) throw new ServiceError(404, `No proposal ${id}`);
    return proposal;
  }

  /** The unified diff a reviewer reads: the file as it is now against what the proposal would make it. */
  diff(id: number): { diff: string; added: number; removed: number; current: string } {
    const proposal = this.get(id);
    // An engine tool or server/engine proposal is already a patch: it is shown as it is, and counted by its lines
    if (proposal.level === 3 || proposal.level === 4) {
      const lines = proposal.newContent.split('\n');
      const count = (mark: string, header: string) => lines.filter((line) => line.startsWith(mark) && !line.startsWith(header)).length;
      return { diff: proposal.newContent, added: count('+', '+++'), removed: count('-', '---'), current: '' };
    }
    const base = this.currentContent(proposal);
    const result = diffText(lineFeeds(base), lineFeeds(proposal.newContent));
    return { diff: result.text, added: result.added, removed: result.removed, current: base };
  }

  /**
   * How the profile's runs went before and after an applied proposal: the last `window` runs on each side of the moment
   * it was applied. Undefined for a proposal that was never applied.
   */
  effect(id: number, window = 10): ChangeEffect | undefined {
    const proposal = this.get(id);
    if (proposal.appliedAt === undefined) return undefined;
    const runs = this.store().recentRuns({ profile: proposal.profile, limit: 500 });
    const before = runs.filter((r) => r.createdAt < proposal.appliedAt!).slice(0, window);
    const after = runs.filter((r) => r.createdAt >= proposal.appliedAt!).slice(-window);
    return { window, appliedAt: proposal.appliedAt, before: summarizeRuns(before), after: summarizeRuns(after) };
  }

  private currentContent(proposal: Proposal): string {
    try {
      return this.profiles.readFile(proposal.profile, proposal.target).content;
    } catch {
      return '';
    }
  }

  // ---- evidence for the proposer ----

  /** What the reflect workflow shows its critic: how the profile's recent runs went, the lessons they left, the agent file and what was tried before. */
  evidenceFor(profile: string, agentName: string): Evidence {
    const target = `agents/${agentName}.md`;
    if (!PROMPT_TARGET.test(target)) throw new ServiceError(400, `"${agentName}" is not an agent name`);
    this.assertTargetable(profile);
    this.assertEditable(profile);

    const file = this.readTarget(profile, target);
    const runs = recentRunsForProfile(this.store(), this.profiles, profile, RECENT_RUNS);
    return { profile, agent: agentName, target, base: file.content, own: file.own, runs: runs.length, text: renderEvidence(this.store, profile, target, runs) };
  }

  // ---- proposing ----

  /**
   * Validates a proposed rewrite of an agent prompt and keeps it. It is stored `pending` when it passed, `invalid` (with
   * the reasons) when it did not, so a reviewer can see what the proposer got wrong. Never changes a profile.
   */
  proposePrompt(input: PromptProposalInput): Proposal {
    this.assertTargetable(input.profile);
    this.assertEditable(input.profile);
    const file = this.readTarget(input.profile, input.target);

    const newContent = matchLineEndings(file.content, input.newContent);
    return this.keep(1, input.profile, input.target, file, newContent, this.judge(1, input.profile, input.target, file.content, newContent), input.rationale, input.evidence);
  }

  /**
   * What the routing critic is shown about a workflow: how the profile's recent runs were routed and how they ended, the
   * current `routing:` block, and what was proposed for it before.
   */
  routingEvidenceFor(profile: string, workflowId: string): RoutingEvidence {
    const target = `workflows/${workflowId}/pipeline.yaml`;
    if (!WORKFLOW_TARGET.test(target)) throw new ServiceError(400, `"${workflowId}" is not a workflow name`);
    this.assertTargetable(profile);
    this.assertEditable(profile);

    const file = this.readTarget(profile, target);
    const split = splitRouting(file.content);
    if (!split) throw new ServiceError(409, `${target} of "${profile}" has no routing: block to improve`);
    const runs = recentRunsForProfile(this.store(), this.profiles, profile, ROUTING_RUNS);
    return { profile, workflow: workflowId, target, block: split.block, own: file.own, runs: runs.length, text: renderRoutingEvidence(this.store, profile, target, split.block, runs) };
  }

  /**
   * Validates a proposed `routing:` block and keeps it, as the whole workflow file with that block replaced. It is stored
   * `pending` when it passed, `invalid` (with the reasons) when it did not. Never changes a profile.
   */
  proposeRouting(input: RoutingProposalInput): Proposal {
    this.assertTargetable(input.profile);
    this.assertEditable(input.profile);
    const file = this.readTarget(input.profile, input.target);

    let newContent: string;
    try {
      newContent = matchLineEndings(file.content, spliceRouting(file.content, input.routing));
    } catch (err) {
      if (!(err instanceof RoutingError)) throw err;
      // Kept as it came, so a reviewer can see what the critic returned
      const judged: Judgement = { errors: [err.message], warnings: [], large: true, changedLines: 0 };
      return this.keep(2, input.profile, input.target, file, input.routing, judged, input.rationale, input.evidence);
    }
    return this.keep(2, input.profile, input.target, file, newContent, this.judge(2, input.profile, input.target, file.content, newContent), input.rationale, input.evidence);
  }

  /** Applies the rules of a level, then asks the profile loader whether the profile still builds, and for routing how requests would be planned. */
  private judge(level: 1 | 2, profile: string, target: string, base: string, proposed: string): Judgement {
    const checked = level === 1 ? validatePromptProposal({ target, base, proposed }) : validateRoutingProposal({ target, base, proposed });
    const errors = [...checked.errors];
    const warnings = [...checked.warnings];
    if (errors.length === 0) {
      // The static rules cannot know whether the profile still builds with this file: ask the profile loader
      const trial = this.profiles.validate(profile, { [target]: proposed });
      if (!trial.ok) errors.push(`the profile would not load: ${trial.errors.join('; ')}`);
    }
    if (level === 2 && errors.length === 0) this.judgeRouting(profile, target, proposed, errors, warnings);
    return { errors, warnings, large: checked.large, changedLines: checked.changedLines };
  }

  /** Tries the change on a corpus of requests: no request may lose a stage or the approval gate under it. */
  private judgeRouting(profile: string, target: string, proposed: string, errors: string[], warnings: string[]): void {
    const titles = this.store().recentRuns({ profile, limit: CORPUS_RUNS }).map((r) => r.title ?? '');
    const corpus = corpusFor(titles);
    const requests = corpus.map((c) => c.request);
    const current = this.profiles.routePlans(profile, requests);
    const next = this.profiles.routePlans(profile, requests, { [target]: proposed });
    if (!current.ok) return void errors.push(`the current routing could not be tried on the corpus: ${current.errors.join('; ')}`);
    if (!next.ok) return void errors.push(`its routing could not be tried on the corpus: ${next.errors.join('; ')}`);

    const verdict = comparePlans(corpus, current.plans, next.plans);
    errors.push(...verdict.losses.slice(0, LOSSES_SHOWN));
    if (verdict.losses.length > LOSSES_SHOWN) errors.push(`...and ${verdict.losses.length - LOSSES_SHOWN} more requests would lose a stage or the approval gate`);
    warnings.push(`tried on ${verdict.total} requests: ${verdict.rerouted} would be classified differently, ${verdict.gained} would gain stages or the approval gate`);
  }

  /** Stores a judged proposal, or returns the one already waiting for the same change. */
  private keep(level: 1 | 2 | 3 | 4, profile: string, target: string, file: { content: string; own: boolean }, newContent: string, judged: Judgement, rationale: string, evidence: unknown): Proposal {
    const baseHash = contentHash(file.content);
    if (judged.errors.length === 0) {
      const newHash = contentHash(newContent);
      const same = this.store().listProposals({ profile, status: 'pending', limit: 100 }).find((p) => p.target === target && p.baseHash === baseHash && contentHash(p.newContent) === newHash);
      if (same) {
        this.notifyProposal(same);
        return same;
      }
    }
    const created = this.store().addProposal({
      level,
      profile,
      target,
      baseHash,
      baseOwn: file.own,
      newContent,
      rationale,
      evidence,
      status: judged.errors.length > 0 ? 'invalid' : 'pending',
      large: judged.large,
      changedLines: judged.changedLines,
      findings: [...judged.errors, ...judged.warnings],
    });
    this.notifyProposal(created);
    return created;
  }

  // ---- engine tools (level 3) ----

  private requireTools(): ToolsContext {
    if (!this.tools || !existsSync(join(this.tools.repoRoot, toolPaths('x').host))) {
      throw new ServiceError(503, 'Engine tool proposals need the source tree (src/core/app/host.ts) next to the server, and this server does not have it.');
    }
    return this.tools;
  }

  /** What the tools critic is shown: how the profile's runs went and failed, the operations the engine already has, and tools proposed before. */
  toolEvidenceFor(profile: string): ToolEvidence {
    this.assertTargetable(profile);
    const tools = this.requireTools();
    const existing = tools.operationNames().sort();
    const runs = recentRunsForProfile(this.store(), this.profiles, profile, RECENT_RUNS);
    const parts = [renderEvidence(this.store, profile, '', runs), `Operations the engine already provides (a new tool must not reuse these names): ${existing.join(', ')}.`];

    const prior = this.store().listProposals({ profile, level: 3, limit: 100 }).filter((p) => p.status !== 'invalid').slice(0, PRIOR_SHOWN);
    if (prior.length > 0) {
      parts.push('Tools already proposed (do not propose the same thing again; a rejected one was judged wrong):');
      for (const p of prior) parts.push(`- #${p.id} ${p.target} ${p.status}: ${p.rationale.slice(0, 200)}${p.note ? ` (reviewer: ${p.note.slice(0, 200)})` : ''}`);
    }
    return { profile, text: parts.join('\n'), runs: runs.length, existing };
  }

  /**
   * Validates a proposed engine operation and its test, builds the patch that adds them and registers the operation in the
   * host, and keeps it. Stored `pending` when it passed, `invalid` (with the reasons, the files as they came) when it did not.
   * The pipeline never loads or applies it: a person reads the patch and applies it by hand.
   */
  proposeTool(input: { profile: string; name: string; source: string; test: string; rationale: string; evidence?: unknown }): Proposal {
    this.assertTargetable(input.profile);
    const tools = this.requireTools();
    const paths = toolPaths(input.name);
    const hostBase = readFileSync(join(tools.repoRoot, paths.host), 'utf8');

    const checked = validateToolProposal({ name: input.name, source: input.source, test: input.test, existingOperations: tools.operationNames() });
    const errors = [...checked.errors];
    if (errors.length === 0) {
      for (const file of [paths.source, paths.test]) if (existsSync(join(tools.repoRoot, file))) errors.push(`${file} already exists`);
    }
    let patch: string | undefined;
    if (errors.length === 0) {
      try {
        patch = buildToolPatch(input.name, input.source, input.test, hostBase).patch;
      } catch (err) {
        errors.push(errorText(err));
      }
    }

    // What is kept is the patch, or, for one that failed, the two files as they came so a reviewer can see what was wrong
    const newContent = patch ?? `// ${paths.source}\n${input.source}\n\n// ${paths.test}\n${input.test}\n`;
    const judged: Judgement = { errors, warnings: checked.warnings, large: true, changedLines: newContent.split('\n').length };
    const evidenceObj = typeof input.evidence === 'object' && input.evidence !== null ? { ...(input.evidence as object) } : {};
    (evidenceObj as Record<string, unknown>).tool = { name: input.name, source: input.source, test: input.test };
    return this.keep(3, input.profile, paths.source, { content: hostBase, own: false }, newContent, judged, input.rationale, evidenceObj);
  }

  // ---- server HTTP routes (level 4) ----

  /** What the route critic is shown: recent runs, existing custom & server routes, prior route proposals. */
  serverEvidenceFor(profile: string): { profile: string; text: string; runs: number; existingRoutes: string[] } {
    this.assertTargetable(profile);
    const runs = recentRunsForProfile(this.store(), this.profiles, profile, RECENT_RUNS);
    const existingRoutes = getRegisteredRoutes().map((r) => `${r.method} ${r.path}`);
    const parts = [
      renderEvidence(this.store, profile, '', runs),
      `Server routes currently registered: ${existingRoutes.join(', ') || 'none'}.`,
    ];

    const prior = this.store().listProposals({ profile, level: 4, limit: 100 }).filter((p) => p.status !== 'invalid').slice(0, PRIOR_SHOWN);
    if (prior.length > 0) {
      parts.push('Server routes already proposed:');
      for (const p of prior) parts.push(`- #${p.id} ${p.target} ${p.status}: ${p.rationale.slice(0, 200)}`);
    }
    return { profile, text: parts.join('\n'), runs: runs.length, existingRoutes };
  }

  /**
   * Validates a proposed server route and test, and keeps it as a pending level 4 proposal.
   */
  proposeServerRoute(input: { profile: string; name: string; source: string; test: string; rationale: string; evidence?: unknown }): Proposal {
    this.assertTargetable(input.profile);
    const tools = this.requireTools();
    const paths = serverRoutePaths(input.name);
    const registryPath = join(tools.repoRoot, paths.registry);
    const registryBase = existsSync(registryPath) ? readFileSync(registryPath, 'utf8') : '';

    const existingNames = getRegisteredRoutes().map((r) => r.name);
    const checked = validateRouteProposal({ name: input.name, source: input.source, test: input.test, existingRoutes: existingNames });
    const errors = [...checked.errors];
    if (existsSync(join(tools.repoRoot, paths.source))) errors.push(`${paths.source} already exists`);

    const newContent = `// ${paths.source}\n${input.source}\n\n// ${paths.test}\n${input.test}\n`;
    const judged: Judgement = { errors, warnings: checked.warnings, large: true, changedLines: newContent.split('\n').length };
    const evidenceObj = typeof input.evidence === 'object' && input.evidence !== null ? { ...(input.evidence as object) } : {};
    (evidenceObj as Record<string, unknown>).route = { name: input.name, source: input.source, test: input.test };
    return this.keep(4, input.profile, paths.source, { content: registryBase, own: false }, newContent, judged, input.rationale, evidenceObj);
  }

  // ---- core engine upgrades (level 4) ----

  /** What the engine upgrader is shown: target file content, recent runs, prior engine proposals. */
  engineEvidenceFor(profile: string, targetPath: string): { profile: string; target: string; text: string; runs: number; currentContent: string } {
    this.assertTargetable(profile);
    const tools = this.requireTools();
    const fullPath = join(tools.repoRoot, targetPath);
    // A directory (the entity's reflection names `src/core/runtime`) has no content to read: show its files so the architect
    // can name one, instead of failing the whole run with EISDIR
    const rawContent = isDirectory(fullPath) ? engineDirectoryListing(targetPath, fullPath) : readFileIfPresent(fullPath);
    let currentContent = rawContent;
    const localCtx = Number(process.env.LOCAL_LLM_CONTEXT_LENGTH || process.env.OLLAMA_CONTEXT_LENGTH || 16384);
    const maxEngineChars = Number.isFinite(localCtx) && localCtx <= 16384 ? 10_000 : 20_000;
    if (currentContent.length > maxEngineChars) {
      const lines = currentContent.split('\n');
      const headLines = maxEngineChars <= 10_000 ? 140 : 250;
      const tailLines = maxEngineChars <= 10_000 ? 60 : 100;
      const head = lines.slice(0, headLines).join('\n');
      const tail = lines.slice(-tailLines).join('\n');
      const omitted = Math.max(0, lines.length - headLines - tailLines);
      currentContent = `${head}\n\n// [... ${omitted} lines omitted for context budget; full file is in ${targetPath} ...]\n\n${tail}`;
      if (currentContent.length > maxEngineChars) {
        currentContent = `${currentContent.slice(0, maxEngineChars - 80)}\n// [...truncated for context budget...]`;
      }
    }
    const runs = recentRunsForProfile(this.store(), this.profiles, profile, RECENT_RUNS);
    const parts = [
      renderEvidence(this.store, profile, '', runs),
      `Target file: ${targetPath}`,
      `Current file length: ${rawContent.length} chars (budgeted: ${currentContent.length} chars)`,
    ];
    return { profile, target: targetPath, text: parts.join('\n'), runs: runs.length, currentContent };
  }

  /**
   * Validates a proposed upgrade to an engine file under src/core and keeps it as a level 4 proposal.
   */
  proposeEngineUpgrade(input: { profile: string; target: string; source: string; test?: string; rationale: string; evidence?: unknown }): Proposal {
    this.assertTargetable(input.profile);
    const tools = this.requireTools();
    const fullPath = join(tools.repoRoot, input.target);
    const currentContent = readFileIfPresent(fullPath);

    const checked = validateEngineUpgradeProposal({ targetPath: input.target, source: input.source, test: input.test });
    if (isDirectory(fullPath)) checked.errors.push(`Target "${input.target}" is a directory; name one file inside it, for example "${input.target.replace(/\/+$/, '')}/<file>.ts"`);
    const newContent = input.source;
    const judged: Judgement = { errors: checked.errors, warnings: checked.warnings, large: true, changedLines: newContent.split('\n').length };
    const evidenceObj = typeof input.evidence === 'object' && input.evidence !== null ? { ...(input.evidence as object) } : {};
    (evidenceObj as Record<string, unknown>).engineUpgrade = { target: input.target, source: input.source, test: input.test };
    return this.keep(4, input.profile, input.target, { content: currentContent, own: false }, newContent, judged, input.rationale, evidenceObj);
  }

  /** The patch of a pending or applied engine tool proposal, for download. */
  patch(id: number): { name: string; patch: string } {
    const proposal = this.get(id);
    if (proposal.level !== 3) throw new ServiceError(409, `Proposal ${id} is not an engine tool proposal, so it has no patch.`);
    const name = /^src\/core\/app\/ops\/([a-z0-9_]+)\.ts$/.exec(proposal.target)?.[1];
    if (!name || proposal.status === 'invalid' || !isToolPatch(name, proposal.newContent)) {
      throw new ServiceError(409, `Proposal ${id} did not pass the rules, so there is no patch to apply.`);
    }
    return { name: `${name}.patch`, patch: proposal.newContent };
  }

  /** Records that a person applied an engine tool patch by hand. Nothing is applied here. */
  markApplied(id: number, decidedBy = 'operator', note?: string): Proposal {
    const proposal = this.get(id);
    if (proposal.level !== 3) throw new ServiceError(409, `Proposal ${id} is applied by approving it, not by hand.`);
    this.assertStatus(proposal, 'pending', 'marked as applied');
    return this.store().updateProposal(id, { status: 'applied', decidedBy, note: note ?? 'Applied by hand.' })!;
  }

  // ---- deciding ----

  /** Applies a pending proposal to the profile. Throws a `ServiceError` (409 when the file moved on or the profile cannot take it). */
  approve(id: number, decidedBy = 'operator', note?: string): Proposal {
    const proposal = this.get(id);
    this.assertStatus(proposal, 'pending', 'approved');
    if (proposal.level === 3) throw new ServiceError(409, 'An engine tool patch is not applied here: review it and apply it by hand.');
    if (proposal.level === 4) throw new ServiceError(409, 'An engine or server proposal is not applied with approve: review it and apply it by hand, or with applyProposal.');
    this.assertTargetable(proposal.profile);
    this.assertEditable(proposal.profile);

    const current = this.readTarget(proposal.profile, proposal.target);
    if (contentHash(current.content) !== proposal.baseHash) {
      this.store().updateProposal(id, { status: 'stale', decidedBy, note: 'The file changed after this was proposed.' });
      throw new ServiceError(409, `${proposal.target} of "${proposal.profile}" changed after this was proposed; it has been marked stale. Ask for a new proposal.`);
    }
    // The rules are applied again: they may have changed since, and the file is about to be written
    const judged = this.judge(proposal.level === 2 ? 2 : 1, proposal.profile, proposal.target, current.content, proposal.newContent);
    if (judged.errors.length > 0) {
      const why = judged.errors.join('; ');
      this.store().updateProposal(id, { status: 'invalid', decidedBy, note: why });
      throw new ServiceError(409, `This proposal no longer passes: ${why}`);
    }

    // What was there is kept first, so it can be put back whatever happens next
    const store = this.store();
    const baseline = store.versionsOf(proposal.profile, proposal.target).find((v) => v.sha256 === proposal.baseHash);
    if (!baseline) store.addVersion({ profile: proposal.profile, path: proposal.target, sha256: proposal.baseHash, content: current.content, own: current.own, source: 'baseline' });

    this.profiles.saveFile(proposal.profile, proposal.target, proposal.newContent);
    const appliedHash = contentHash(proposal.newContent);
    store.addVersion({ profile: proposal.profile, path: proposal.target, sha256: appliedHash, content: proposal.newContent, own: true, source: 'proposal', proposalId: id });
    try {
      this.profiles.reload(proposal.profile);
    } catch (err) {
      // It would not load after all: put the file back and say so
      this.restore(proposal, { content: current.content, own: current.own });
      store.updateProposal(id, { status: 'invalid', decidedBy, note: `The profile could not be reloaded with it: ${errorText(err)}` });
      throw new ServiceError(409, `The profile could not be reloaded with this change, so it was undone: ${errorText(err)}`);
    }
    return store.updateProposal(id, { status: 'applied', decidedBy, note, appliedHash })!;
  }

  /**
   * Applies an approved proposal autonomously.
   * - For Level 1 (agent prompt) & Level 2 (workflow routing): calls approve().
   * - For Level 3 (engine tool): writes the ops & test files, registers the tool in host.ts,
   *   executes the Quality Gate verification (typecheck & vitest), rolling back if anything fails,
   *   and optionally restarts the process cleanly.
   * Applies take turns (see `ApplyQueue`); the server keeps answering while one waits on the Quality Gate.
   */
  applyProposal(id: number, options: ApplyProposalOptions = {}): Promise<Proposal> {
    return this.applyQueue.run(() => this.applyOne(id, options));
  }

  private readonly applyQueue = new ApplyQueue();

  private async applyOne(id: number, options: ApplyProposalOptions): Promise<Proposal> {
    if (options.provenance) {
      try {
        assertStateWriteAdmitted('self_improvement', options.provenance);
      } catch (err) {
        if (err instanceof ProvenanceAdmissionError) throw new ServiceError(err.status, err.message);
        throw err;
      }
    } else if (options.decidedBy === 'autonomous-auto-apply' && isProductionMode()) {
      throw new ServiceError(403, 'Autonomous self-improvement auto-apply is refused in production mode.');
    }
    const proposal = this.get(id);
    if (proposal.status === 'applied') return proposal;
    this.assertStatus(proposal, 'pending', 'applied');

    switch (proposal.level) {
      case 1:
      case 2:
        return this.approve(id, options.decidedBy ?? 'autonomous-engine', options.note ?? 'Auto-applied proposal.');
      case 3:
        return this.applyToolProposal(proposal, options);
      case 4: {
        const evidence = (proposal.evidence && typeof proposal.evidence === 'object' ? proposal.evidence : {}) as Record<string, any>;
        return proposal.target.startsWith('src/core/server/routes/') || evidence.route
          ? this.applyRouteProposal(proposal, evidence, options)
          : this.applyEngineUpgrade(proposal, evidence, options);
      }
      default:
        throw new ServiceError(400, `Unknown proposal level ${(proposal as { level: number }).level}`);
    }
  }

  /** Refuses a path the change policy does not allow writing to. */
  private assertWritable(path: string): void {
    const verdict = evaluatePath(path);
    if (verdict.decision === 'DENY') throw new ServiceError(403, `Policy denied writing to ${path}: ${verdict.reason}`);
  }

  /**
   * Runs the Quality Gate (typecheck, then the change's own test) over files that have just been written. When it fails the
   * files are put back by `restore`, the proposal is marked invalid, and this throws a 422 with the start of what went wrong.
   * Nothing runs when the caller asked to skip the gate.
   */
  private async runQualityGate(
    id: number,
    options: ApplyProposalOptions,
    repoRoot: string,
    change: { testFile?: string; testLabel: string; restore: () => void }
  ): Promise<void> {
    if (options.skipQualityGate) return;
    const typecheck = await pnpm(['exec', 'tsc', '--noEmit'], repoRoot);
    const tests: CommandResult = change.testFile ? await pnpm(['exec', 'vitest', 'run', change.testFile], repoRoot) : { status: 0, stdout: '', stderr: '' };
    if (typecheck.status === 0 && tests.status === 0) return;

    try {
      change.restore();
    } catch (rollbackErr) {
      console.error('[ImprovementService] Rollback error:', rollbackErr);
    }
    const startOf = (result: CommandResult) => (result.stderr || result.stdout || '').trim().slice(0, 500);
    const errors: string[] = [];
    if (typecheck.status !== 0) errors.push(`Typecheck failed: ${startOf(typecheck)}`);
    if (tests.status !== 0) errors.push(`${change.testLabel}: ${startOf(tests)}`);
    const failureNote = errors.join('; ');
    this.store().updateProposal(id, { status: 'invalid', decidedBy: options.decidedBy ?? 'quality-gate', note: `Quality Gate failed: ${failureNote}` });
    throw new ServiceError(422, `Quality Gate failed for proposal ${id}: ${failureNote}`);
  }

  /** Records a verified change: keeps the file it wrote as a version, marks the proposal applied, and restarts if asked to. */
  private finishApply(
    proposal: Proposal,
    options: ApplyProposalOptions,
    applied: { path: string; content: string; appliedHash: string; note: string; restartLabel: string }
  ): Proposal {
    const store = this.store();
    store.addVersion({ profile: proposal.profile, path: applied.path, sha256: contentHash(applied.content), content: applied.content, own: true, source: 'proposal', proposalId: proposal.id });
    const result = store.updateProposal(proposal.id, {
      status: 'applied',
      decidedBy: options.decidedBy ?? 'autonomous-engine',
      note: options.note ?? applied.note,
      appliedHash: applied.appliedHash,
    })!;
    if (options.autoRestart) {
      console.log(`[ImprovementService] ${applied.restartLabel} ${proposal.id} applied. Reloading server process...`);
      setTimeout(() => process.exit(0), 500);
    }
    return result;
  }

  /** A server route: its source and test are written, and the route index is patched to load it. */
  private async applyRouteProposal(proposal: Proposal, evidence: Record<string, any>, options: ApplyProposalOptions): Promise<Proposal> {
    const tools = this.requireTools();
    const nameMatch = /^src\/core\/server\/routes\/([a-z0-9_]+)\.ts$/.exec(proposal.target);
    const routeName = evidence.route?.name ?? (nameMatch ? nameMatch[1] : 'custom_route');
    const paths = serverRoutePaths(routeName);
    const sourcePath = join(tools.repoRoot, paths.source);
    const testPath = join(tools.repoRoot, paths.test);
    const registryPath = join(tools.repoRoot, paths.registry);
    this.assertWritable(paths.source);

    let source = evidence.route?.source;
    let test = evidence.route?.test;
    if (!source || !test) {
      const extracted = extractToolFiles(proposal, routeName);
      source = source ?? extracted.source;
      test = test ?? extracted.test;
    }

    const registryBase = existsSync(registryPath) ? readFileSync(registryPath, 'utf8') : '';
    const patchedRegistry = registerInRouteIndex(routeName, registryBase);

    mkdirSync(dirname(sourcePath), { recursive: true });
    mkdirSync(dirname(testPath), { recursive: true });
    writeFileSync(sourcePath, source, 'utf8');
    writeFileSync(testPath, test, 'utf8');
    if (registryBase && patchedRegistry !== registryBase) writeFileSync(registryPath, patchedRegistry, 'utf8');

    await this.runQualityGate(proposal.id, options, tools.repoRoot, {
      testFile: paths.test,
      testLabel: 'Test failed',
      restore: () => {
        if (existsSync(sourcePath)) unlinkSync(sourcePath);
        if (existsSync(testPath)) unlinkSync(testPath);
        if (registryBase) writeFileSync(registryPath, registryBase, 'utf8');
      },
    });
    return this.finishApply(proposal, options, {
      path: paths.source,
      content: source,
      appliedHash: contentHash(proposal.newContent),
      note: 'Server route applied and verified by Quality Gate.',
      restartLabel: 'Route proposal',
    });
  }

  /** A change to a file of the core engine, with a test when the proposal brought one. */
  private async applyEngineUpgrade(proposal: Proposal, evidence: Record<string, any>, options: ApplyProposalOptions): Promise<Proposal> {
    const tools = this.requireTools();
    const targetPath = proposal.target;
    const fullTarget = join(tools.repoRoot, targetPath);
    this.assertWritable(targetPath);

    if (isDirectory(fullTarget)) throw new ServiceError(400, `Target "${targetPath}" is a directory, not a file; this upgrade cannot be applied.`);
    const originalContent = existsSync(fullTarget) ? readFileSync(fullTarget, 'utf8') : null;
    const upgradeSource = evidence.engineUpgrade?.source ?? proposal.newContent;
    const upgradeTest = evidence.engineUpgrade?.test;
    const testPath = upgradeTest ? join(tools.repoRoot, `test/engine_${contentHash(targetPath).slice(0, 8)}.test.ts`) : undefined;

    mkdirSync(dirname(fullTarget), { recursive: true });
    writeFileSync(fullTarget, upgradeSource, 'utf8');
    if (upgradeTest && testPath) {
      mkdirSync(dirname(testPath), { recursive: true });
      writeFileSync(testPath, upgradeTest, 'utf8');
    }

    await this.runQualityGate(proposal.id, options, tools.repoRoot, {
      testFile: testPath,
      testLabel: 'Test failed',
      restore: () => {
        if (originalContent !== null) writeFileSync(fullTarget, originalContent, 'utf8');
        else if (existsSync(fullTarget)) unlinkSync(fullTarget);
        if (testPath && existsSync(testPath)) unlinkSync(testPath);
      },
    });
    return this.finishApply(proposal, options, {
      path: targetPath,
      content: upgradeSource,
      appliedHash: contentHash(upgradeSource),
      note: 'Engine upgrade applied and verified by Quality Gate.',
      restartLabel: 'Engine upgrade',
    });
  }

  /** An engine tool: its source and test are written, and the tool is registered in host.ts. */
  private async applyToolProposal(proposal: Proposal, options: ApplyProposalOptions): Promise<Proposal> {
    const tools = this.requireTools();
    const nameMatch = /^src\/core\/app\/ops\/([a-z0-9_]+)\.ts$/.exec(proposal.target);
    if (!nameMatch) throw new ServiceError(400, `Proposal ${proposal.id} target ${proposal.target} is not an engine operation path.`);
    const name = nameMatch[1];
    const paths = toolPaths(name);
    const hostPath = join(tools.repoRoot, paths.host);
    const sourcePath = join(tools.repoRoot, paths.source);
    const testPath = join(tools.repoRoot, paths.test);

    // Policy check: Zero-Trust change policy on the target path
    this.assertWritable(paths.source);

    const { source, test } = extractToolFiles(proposal, name);
    const hostBase = readFileSync(hostPath, 'utf8');
    let patchedHost: string;
    try {
      patchedHost = registerInHost(hostBase, name);
    } catch (err: any) {
      throw new ServiceError(409, `Could not register tool "${name}" in host.ts: ${err?.message ?? err}`);
    }

    // What host.ts was is kept first, so it can be put back whatever happens next
    this.store().addVersion({ profile: proposal.profile, path: paths.host, sha256: contentHash(hostBase), content: hostBase, own: true, source: 'baseline' });

    mkdirSync(dirname(sourcePath), { recursive: true });
    mkdirSync(dirname(testPath), { recursive: true });
    writeFileSync(sourcePath, source, 'utf8');
    writeFileSync(testPath, test, 'utf8');
    writeFileSync(hostPath, patchedHost, 'utf8');

    await this.runQualityGate(proposal.id, options, tools.repoRoot, {
      testFile: paths.test,
      testLabel: 'Test suite failed',
      restore: () => {
        if (existsSync(sourcePath)) unlinkSync(sourcePath);
        if (existsSync(testPath)) unlinkSync(testPath);
        writeFileSync(hostPath, hostBase, 'utf8');
      },
    });
    return this.finishApply(proposal, options, {
      path: paths.source,
      content: source,
      appliedHash: contentHash(proposal.newContent),
      note: 'Applied and verified by Quality Gate.',
      restartLabel: 'Proposal',
    });
  }

  reject(id: number, decidedBy = 'operator', note?: string): Proposal {
    const proposal = this.get(id);
    this.assertStatus(proposal, 'pending', 'rejected');
    return this.store().updateProposal(id, { status: 'rejected', decidedBy, note })!;
  }

  /** Puts the file back as it was before an applied proposal. Refused while a later change sits on top of it. */
  rollback(id: number, decidedBy = 'operator', note?: string): Proposal {
    const proposal = this.get(id);
    this.assertStatus(proposal, 'applied', 'rolled back');
    if (proposal.level === 3) throw new ServiceError(409, 'An engine tool patch was applied by hand, so it is reverted by hand (git revert, or undo the patch).');

    const store = this.store();
    const applied = store.versionOfProposal(id);
    const before = applied ? store.versionBefore(proposal.profile, proposal.target, applied.id) : undefined;
    if (!applied || !before) throw new ServiceError(409, `No earlier version of ${proposal.target} was kept for proposal ${id}`);

    const current = this.readTarget(proposal.profile, proposal.target);
    if (contentHash(current.content) !== proposal.appliedHash) {
      throw new ServiceError(409, `${proposal.target} of "${proposal.profile}" has changed since this was applied (a later change or an edit by hand), so it cannot be rolled back on its own.`);
    }

    this.restore(proposal, before);
    store.addVersion({ profile: proposal.profile, path: proposal.target, sha256: before.sha256, content: before.content, own: before.own, source: 'rollback', proposalId: id });
    let reloadNote: string | undefined;
    try {
      this.profiles.reload(proposal.profile);
    } catch (err) {
      reloadNote = `The file was restored, but the profile did not reload: ${errorText(err)}`;
    }
    return store.updateProposal(id, { status: 'rolled_back', decidedBy, note: [note, reloadNote].filter(Boolean).join(' ') || undefined })!;
  }

  // ---- helpers ----

  /** Writes a kept version back: its content, or, when the profile did not own the file then, removing the override. */
  private restore(proposal: Proposal, version: { content: string; own: boolean }): void {
    if (version.own) this.profiles.saveFile(proposal.profile, proposal.target, version.content);
    else this.profiles.removeFile(proposal.profile, proposal.target);
  }

  private readTarget(profile: string, target: string) {
    return this.profiles.readFile(profile, target);
  }

  /** The improver is never a target; a proposal for anything else must name a profile that exists. */
  private assertTargetable(profile: string): void {
    if (profile === IMPROVER_PROFILE) throw new ServiceError(409, `The "${IMPROVER_PROFILE}" profile holds the improving agents and cannot be improved by them.`);
    if (!this.profiles.overview().profiles.some((p) => p.id === profile)) throw new ServiceError(404, `Unknown profile '${profile}'`);
  }

  /** Built-in profiles ship with the code. A proposal applies to a profile of the user's own (made by copying or extending one). */
  private assertEditable(profile: string): void {
    const listing = this.profiles.overview().profiles.find((p) => p.id === profile);
    if (listing?.builtin) {
      throw new ServiceError(409, `"${profile}" is a built-in profile and is not changed in place. Create a profile that extends it and let that one improve.`);
    }
  }

  private assertStatus(proposal: Proposal, wanted: Proposal['status'], verb: string): void {
    if (proposal.status !== wanted) throw new ServiceError(409, `Proposal ${proposal.id} is ${proposal.status}; only a ${wanted} one can be ${verb}.`);
  }
}

let active: ImprovementService | undefined;

/** The service the pipeline's operations use. Absent until the server has a profile directory to work on. */
export const getImprovementService = (): ImprovementService | undefined => active;

export function useImprovementService(service: ImprovementService | undefined): void {
  active = service;
}
