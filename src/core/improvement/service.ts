/**
 * Turns agent proposals into operator-reviewed changes with versioned rollback.
 * Built-in profiles and the improver profile itself are never targets.
 */
import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { diffText } from '../runtime/diff.js';
import { evaluatePath } from '../runtime/change_policy.js';
import { ServiceError } from '../server/initiative_service.js';
import { checkImprovementApplyAllowed, isProductionMode } from '../security/provenance.js';
import { getImprovementStore, type ImprovementStore, type Proposal, type ProposalQuery } from './store.js';
import { contentHash, validatePromptProposal, PROMPT_TARGET } from './validate.js';
import { buildToolPatch, isToolPatch, registerInHost, toolPaths, validateToolProposal } from './tools.js';
import { serverRoutePaths, validateRouteProposal, registerInRouteIndex } from './routes.js';
import { validateEngineUpgradeProposal } from './engine_upgrades.js';
import { applyInWorktreeIfGitRepo, rollbackLevel4Proposal, scheduleAutoRestartIfAllowed } from './apply_helpers.js';
import { getRegisteredRoutes } from '../server/routes/index.js';
import { WORKFLOW_TARGET, RoutingError, comparePlans, corpusFor, spliceRouting, splitRouting, validateRoutingProposal } from './routing.js';
import { renderEvidence, renderRoutingEvidence, recentRunsForProfile, PRIOR_SHOWN } from './evidence_render.js';
import {
  ApplyQueue,
  CORPUS_RUNS,
  IMPROVER_PROFILE,
  LOSSES_SHOWN,
  RECENT_RUNS,
  ROUTING_RUNS,
  engineDirectoryListing,
  errorText,
  extractToolFiles,
  isDirectory,
  lineFeeds,
  matchLineEndings,
  pnpm,
  readFileIfPresent,
  summarizeRuns,
  type ApplyProposalOptions,
  type ChangeEffect,
  type CommandResult,
  type Evidence,
  type Judgement,
  type ProfileAccess,
  type PromptProposalInput,
  type RoutingEvidence,
  type RoutingProposalInput,
  type RunSummary,
  type ToolEvidence,
  type ToolsContext,
} from './service_helpers.js';

export {
  ApplyQueue,
  IMPROVER_PROFILE,
  extractToolFiles,
  matchLineEndings,
  type ApplyProposalOptions,
  type ChangeEffect,
  type CommandResult,
  type Evidence,
  type ProfileAccess,
  type PromptProposalInput,
  type RoutingEvidence,
  type RoutingProposalInput,
  type RunSummary,
  type ToolEvidence,
  type ToolsContext,
} from './service_helpers.js';

export class ImprovementService {
  private readonly proposalListeners: Array<(proposal: Proposal) => void | Promise<void>> = [];
  private activeRunsProvider?: () => number;

  constructor(
    private readonly profiles: ProfileAccess,
    private readonly store: () => ImprovementStore = getImprovementStore,
    private readonly tools?: ToolsContext
  ) {
    if (/^(1|true|yes|on)$/i.test(process.env.PIPELINE_SELF_IMPROVEMENT_AUTO_APPLY?.trim() ?? '') && !isProductionMode()) {
      this.onProposal(async (p) => {
        if (p.status !== 'pending') return;
        await this.applyProposal(p.id, { decidedBy: 'autonomous-auto-apply', provenance: { origin: 'internal_system', verified: true, actor: 'autonomous-auto-apply' } })
          .catch((err) => console.warn(`[ImprovementService] Auto-apply failed for proposal ${p.id}:`, err));
      });
    }
  }

  /** Supplies the live count of active pipeline runs so self-upgrade reloads never interrupt in-flight work. */
  setActiveRunsProvider(provider: () => number): void {
    this.activeRunsProvider = provider;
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
    const blocked = checkImprovementApplyAllowed(options);
    if (blocked) throw new ServiceError(403, blocked);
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
      scheduleAutoRestartIfAllowed(proposal.id, applied.restartLabel, this.activeRunsProvider);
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
    this.assertWritable(paths.registry);

    let source = evidence.route?.source;
    let test = evidence.route?.test;
    if (!source || !test) {
      const extracted = extractToolFiles(proposal, routeName);
      source = source ?? extracted.source;
      test = test ?? extracted.test;
    }

    const registryBase = existsSync(registryPath) ? await fsPromises.readFile(registryPath, 'utf8') : '';
    const patchedRegistry = registerInRouteIndex(routeName, registryBase);

    const wtWrites = [{ path: paths.source, content: source }, { path: paths.test, content: test }];
    if (registryBase && patchedRegistry !== registryBase) wtWrites.push({ path: paths.registry, content: patchedRegistry });
    if (await applyInWorktreeIfGitRepo({ repoRoot: tools.repoRoot, proposalId: proposal.id, store: this.store(), decidedBy: options.decidedBy, commitMessage: `chore(improve): apply route proposal ${proposal.id} (${routeName})`, writes: wtWrites, testFiles: [paths.test], skipQualityGate: options.skipQualityGate })) {
      return this.finishApply(proposal, options, { path: paths.source, content: source, appliedHash: contentHash(proposal.newContent), note: 'Server route applied and verified in isolated worktree.', restartLabel: 'Route proposal' });
    }

    await fsPromises.mkdir(dirname(sourcePath), { recursive: true });
    await fsPromises.mkdir(dirname(testPath), { recursive: true });
    await fsPromises.writeFile(sourcePath, source, 'utf8');
    await fsPromises.writeFile(testPath, test, 'utf8');
    if (registryBase && patchedRegistry !== registryBase) await fsPromises.writeFile(registryPath, patchedRegistry, 'utf8');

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
    const originalContent = existsSync(fullTarget) ? await fsPromises.readFile(fullTarget, 'utf8') : null;
    const upgradeSource = evidence.engineUpgrade?.source ?? proposal.newContent;
    const upgradeTest = evidence.engineUpgrade?.test;
    const relTestPath = upgradeTest ? `test/engine_${contentHash(targetPath).slice(0, 8)}.test.ts` : undefined;
    const testPath = relTestPath ? join(tools.repoRoot, relTestPath) : undefined;
    this.store().addVersion({ profile: proposal.profile, path: targetPath, sha256: contentHash(originalContent ?? ''), content: originalContent ?? '', own: originalContent !== null, source: 'baseline' });
    const wtWrites = [{ path: targetPath, content: upgradeSource }, ...(upgradeTest && relTestPath ? [{ path: relTestPath, content: upgradeTest }] : [])];
    if (await applyInWorktreeIfGitRepo({ repoRoot: tools.repoRoot, proposalId: proposal.id, store: this.store(), decidedBy: options.decidedBy, commitMessage: `chore(improve): apply engine upgrade ${proposal.id}`, writes: wtWrites, testFiles: relTestPath ? [relTestPath] : undefined, skipQualityGate: options.skipQualityGate })) {
      return this.finishApply(proposal, options, { path: targetPath, content: upgradeSource, appliedHash: contentHash(upgradeSource), note: 'Engine upgrade applied and verified in isolated worktree.', restartLabel: 'Engine upgrade' });
    }

    await fsPromises.mkdir(dirname(fullTarget), { recursive: true });
    await fsPromises.writeFile(fullTarget, upgradeSource, 'utf8');
    if (upgradeTest && testPath) {
      await fsPromises.mkdir(dirname(testPath), { recursive: true });
      await fsPromises.writeFile(testPath, upgradeTest, 'utf8');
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
    if (proposal.level === 4) return rollbackLevel4Proposal({ proposal, store: this.store(), repoRoot: this.requireTools().repoRoot, decidedBy, note, contentHash });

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
