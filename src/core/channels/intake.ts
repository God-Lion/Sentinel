/**
 * Chat Intake Gate: Analyze -> Clarify -> Scope -> Board Task.
 *
 * Ensures raw or underspecified chat requests are analyzed for intent, ambiguity, scope,
 * codebase/graph context, target profile, and `isHighImpact` before writing to `board.db`.
 */
import type { BoardService } from '../board/service.js';
import type { BoardLauncher } from '../board/contracts.js';
import { routerProfile } from '../board/router_profile.js';
import { getA2ARuntime } from '../a2a/state.js';
import { parseProfileMention, placeTask, type Placement } from '../a2a/task_placement.js';
import { evaluateCognitiveLoad, computeSynapticThreshold } from '../config/bascule.js';
import { classifyByRules, classifyOperationalDomain, type CerebralHemisphere } from './intent_classifier.js';
import { isExplicitConvertToTask } from './normalizer.js';
import { sensoryResponder } from './sensory_responder.js';
import { synthesizeTaskFromHistory, type ConversationTurn } from './slm_dispatcher.js';
import {
  gatherIntakeEnrichment,
  extractExplicitPaths,
  extractIntakeKeywords,
  findActiveRun,
  findRelatedTasks,
} from './intake_enrichment.js';
import { assembleIntakeContext, type IntakeContextPacket } from './intake_context.js';
import { ANAPHORIC_EDIT_FOLLOWUP_REGEX } from './patterns.js';
import {
  assessIntakeReadiness,
  buildClarifyingQuestions,
  buildNormalizedDescription,
  detectHighImpact,
  formatClarifyingReply,
  isIntakeCancel,
  isIntakeConfirm,
  parseIntakeConfirmation,
} from './intake_assessment.js';
import { tryHandleDraftAction } from './intake_actions.js';
import { findDuplicateBoardTask, parseExecutionRequest, rememberThreadTask, replyWithImmediateLaunch, replyWithReusedTask } from './execution_commands.js';
import {
  intakeKeyOf,
  type IntakeArtifactRef,
  type IntakeDraft,
  type IntakeDraftStore,
  type IntakeEnrichment,
  type IntakeMemoryRef,
  type IntakeMissingField,
} from './intake_store.js';
import type { InboundMessage } from './types.js';

export * from './intake_assessment.js';

export type IntakeReply = (text: string, markdown?: string) => Promise<void>;

export interface IntakeDeps {
  board?: BoardService;
  launcher?: BoardLauncher;
  defaultApp?: string;
  intakeStore: IntakeDraftStore;
  history?: ConversationTurn[];
  referenceArtifactIds?: string[];
  clock: () => number;
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
  guestOf: (msg: InboundMessage) => [] | [{ origin: 'agent' | 'human'; createdBy: string }];
}

function mergeArtifactRefs(a: readonly IntakeArtifactRef[] = [], b: readonly IntakeArtifactRef[] = []): IntakeArtifactRef[] {
  const byId = new Map<string, IntakeArtifactRef>();
  for (const item of [...a, ...b]) byId.set(item.artifactId, item);
  return [...byId.values()].slice(0, 4);
}

function mergeMemoryRefs(a: readonly IntakeMemoryRef[] = [], b: readonly IntakeMemoryRef[] = []): IntakeMemoryRef[] {
  const byId = new Map<string, IntakeMemoryRef>();
  for (const item of [...a, ...b]) byId.set(item.id, item);
  return [...byId.values()].slice(0, 4);
}

function collectKnownProfiles(draft: IntakeDraft, deps: IntakeDeps): string[] {
  const set = new Set<string>(draft.candidateProfiles ?? []);
  try {
    for (const entry of getA2ARuntime()?.registry().list() ?? []) set.add(entry.id);
  } catch {
    // Optional A2A runtime
  }
  if (deps.defaultApp) set.add(deps.defaultApp);
  return [...set];
}

function syntheticMessage(initiative: Record<string, unknown>, text: string): InboundMessage {
  return {
    channel: (typeof initiative.source === 'string' ? initiative.source : 'web') as InboundMessage['channel'],
    threadId: typeof initiative.sourceThreadId === 'string' ? initiative.sourceThreadId : 'direct',
    userId: typeof initiative.requestedBy === 'string' ? initiative.requestedBy : 'chat',
    text,
    kind: 'text',
    raw: {},
    timestamp: Date.now(),
  };
}

/** Resolves specialist profile placement when the gateway serves the router profile (`assistant`). */
async function resolvePlacement(
  text: string,
  app: string | undefined,
  defaultApp: string | undefined,
  domain?: CerebralHemisphere
): Promise<{ app: string; placement: Placement; strippedTitle?: string; strippedDescription?: string }> {
  const baseApp = app ?? defaultApp ?? 'assistant';
  if (baseApp !== routerProfile()) {
    return { app: baseApp, placement: { kind: 'none', text, reason: 'Direct profile' } };
  }
  const runtime = getA2ARuntime();
  if (!runtime) {
    return { app: baseApp, placement: { kind: 'none', text, reason: 'A2A runtime unavailable' } };
  }
  const placement = await placeTask(text, runtime);
  if (placement.kind === 'placed') {
    if (placement.explicit) {
      const lines = placement.text.split('\n').map((l) => l.trim()).filter(Boolean);
      return {
        app: placement.app,
        placement,
        strippedTitle: (lines[0] ?? placement.text).slice(0, 200),
        strippedDescription: lines.slice(1).join('\n') || placement.text,
      };
    }
    return { app: placement.app, placement };
  }
  if (placement.kind === 'ask') {
    return { app: baseApp, placement };
  }

  const wantsCodeWork =
    domain === 'engineering' ||
    /\b(codebase|repo(?:sitory)?|source\s*code|src\/|refactor|bug|test|architecture|module)\b/i.test(text);
  if (wantsCodeWork) {
    const known = runtime.registry().list().map((e) => e.id);
    const preferred = ['software-engineering', 'godlion', 'engineering'].find((id) => known.includes(id));
    if (preferred) return { app: preferred, placement };
  }
  return { app: baseApp, placement };
}

function titleFromDraftText(text: string, fallback = 'Chat request'): string {
  const first = text.split('\n').map((l) => l.trim()).find(Boolean) ?? fallback;
  return first.length > 160 ? `${first.slice(0, 157)}...` : first;
}

function resolveBoardAssignee(
  deps: IntakeDeps,
  draft: IntakeDraft,
  targetApp: string
): { kind: 'team' } | { kind: 'agent'; agentId: string } | undefined {
  if (draft.source !== 'convert_to_task') return undefined;
  if (draft.assignee && draft.assignee !== 'team') {
    const assignable = deps.launcher ? deps.launcher.assignableAgents(targetApp) : [];
    if (assignable.includes(draft.assignee)) return { kind: 'agent', agentId: draft.assignee };
  }
  return { kind: 'team' };
}

function formatConvertedConfirmation(
  task: { id: string; title: string; assignee?: { kind: string; agentId?: string } | null },
  targetApp: string,
  defaultApp: string | undefined,
  isHighImpact: boolean
): { text: string; markdown: string } {
  const assigneeLabel = task.assignee?.kind === 'agent' && task.assignee.agentId ? task.assignee.agentId : 'Team';
  const routedNote = targetApp !== (defaultApp ?? 'assistant') ? ` · profile: ${targetApp}` : '';
  const text = `✅ Created Task \`${task.id}\` on the Board (To Do: Assigned to ${assigneeLabel})${routedNote}`;
  const markdown = [
    '📋 **Task Created on Board**',
    `- **ID:** \`${task.id}\``,
    `- **Title:** ${task.title}`,
    `- **Profile:** ${targetApp}`,
    `- **Assignee:** ${assigneeLabel}`,
    `- **High Impact:** ${isHighImpact ? 'Yes' : 'No'}`,
    `- **Status:** To Do`,
  ].join('\n');
  return { text, markdown };
}

/** Creates the board task (or launches directly if no board) from a ready draft. */
async function commitDraftToBoard(
  deps: IntakeDeps,
  draft: IntakeDraft,
  msg: InboundMessage | undefined,
  reply: IntakeReply,
  options: { rawDescription?: string; executeNow?: boolean } = {}
): Promise<void> {
  const targetApp = draft.targetProfile ?? deps.defaultApp ?? (deps.launcher ? deps.launcher.defaultApp() : 'assistant');
  const description = options.rawDescription ?? buildNormalizedDescription(draft);

  if (deps.board) {
    try {
      const dup = findDuplicateBoardTask(deps.board, draft.title, targetApp, { now: deps.clock() });
      if (dup) {
        deps.intakeStore.delete(draft.key);
        rememberThreadTask(draft.key, dup.task.id, dup.task.title, deps.clock());
        await replyWithReusedTask(deps.board, dup.task, Boolean(options.executeNow), reply);
        return;
      }

      const guest = msg ? deps.guestOf(msg) : [];
      const assignee = resolveBoardAssignee(deps, draft, targetApp);
      const isConvert = draft.source === 'convert_to_task';
      const task = deps.board.create(
        targetApp,
        {
          title: draft.title,
          description,
          ...(isConvert && { targetDirectory: draft.targetDirectory || 'src', assignee, status: 'todo' }),
          ...(!isConvert && draft.targetDirectory !== 'src' && { targetDirectory: draft.targetDirectory }),
          origin: 'human',
          ...(isConvert
            ? { createdBy: `chat:${msg?.userName ?? msg?.userId ?? 'operator'}` }
            : { requestedBy: draft.requestedBy }),
          ...(draft.isHighImpact && { highImpact: true }),
          ...(draft.priority !== undefined && { priority: draft.priority }),
          ...(draft.referencedArtifacts?.length && { referenceArtifactIds: draft.referencedArtifacts.map((a) => a.artifactId) }),
        },
        ...guest
      );

      deps.intakeStore.delete(draft.key);
      rememberThreadTask(draft.key, task.id, task.title, deps.clock());
      if (options.executeNow) {
        await replyWithImmediateLaunch(deps.board, task, reply);
        return;
      }
      const msgOut = isConvert
        ? formatConvertedConfirmation(task, targetApp, deps.defaultApp, draft.isHighImpact)
        : sensoryResponder.formatInitiativeConfirmation(task.id, task.title);
      await reply(msgOut.text, msgOut.markdown);
      return;
    } catch (err: any) {
      await reply(`Failed to queue task on board: ${err?.message ?? err}`);
      return;
    }
  }

  if (deps.launcher) {
    try {
      const launchPromise = deps.launcher.launch(targetApp, {
        title: draft.title,
        description,
        requestedBy: draft.requestedBy,
      });
      void launchPromise.catch((err) => {
        deps.log('error', `Direct launch failed: ${err?.message ?? err}`);
      });
      deps.intakeStore.delete(draft.key);
      await reply(`🚀 Initiative "${draft.title}" submitted to ${targetApp}.`);
      return;
    } catch (err: any) {
      await reply(`Failed to launch initiative: ${err?.message ?? err}`);
      return;
    }
  }

  await reply('No board or workflow launcher available to handle this request.');
}

async function computeLoadEscalation(title: string, description: string, files: string[]): Promise<boolean> {
  try {
    const metrics = await evaluateCognitiveLoad({
      text: `${title} ${description}`,
      ...(files.length > 0 && { files }),
    });
    return computeSynapticThreshold(metrics).targetTier === 'frontier';
  } catch {
    return false;
  }
}

function isNaturalGoal(title: string, description: string): boolean {
  return /^goal:\s*/i.test(title) || /^goal:\s*/i.test(description);
}

async function createNaturalGoal(
  deps: IntakeDeps,
  title: string,
  description: string,
  app: string | undefined,
  reply: IntakeReply
): Promise<void> {
  if (!deps.board || typeof (deps.board as any).createGoal !== 'function') return;
  const targetApp = app ?? deps.defaultApp ?? 'assistant';
  const goalTitle = title.replace(/^goal:\s*/i, '').trim() || title;
  const goalDesc = description.replace(/^goal:\s*/i, '').trim() || goalTitle;
  const goal = (deps.board as any).createGoal(targetApp, {
    title: goalTitle,
    description: goalDesc,
    successCriteria: [goalTitle],
  });
  const text = `🎯 Created business goal "${goal.title}" [${goal.id}] on the board.`;
  const md = `🎯 *Business Goal Queued on Board*\n*Goal*: ${goal.title}\n*ID*: \`${goal.id}\`\n\nThe autonomous engine will decompose and drive milestones toward this goal.`;
  await reply(text, md);
}

function fastDirectEnrichment(deps: IntakeDeps, rawText: string, targetFiles: string[]): IntakeEnrichment {
  const activeRun = findActiveRun();
  return {
    relatedTasks: findRelatedTasks(deps.board, extractIntakeKeywords(rawText)),
    ...(activeRun && { activeRun }),
    graphHits: [],
    workspaceFiles: targetFiles,
  };
}

function buildInitiativeDraft(args: {
  rawText: string;
  title: string;
  description: string;
  effectiveMsg: InboundMessage;
  requestedBy: string;
  domain: CerebralHemisphere;
  placed: { app: string; placement: Placement; strippedTitle?: string; strippedDescription?: string };
  enrichment: IntakeEnrichment;
  packet?: IntakeContextPacket;
  escalatedToFrontier: boolean;
  now: number;
}): { draft: IntakeDraft; ready: boolean } {
  const finalTitle = args.placed.strippedTitle ?? args.title;
  const finalDescription = args.placed.strippedDescription ?? (args.description || args.title);
  const assessment = assessIntakeReadiness({
    text: args.rawText,
    title: finalTitle,
    description: finalDescription,
    source: 'initiative',
    placement: args.placed.placement,
  });
  const impact = detectHighImpact(
    args.rawText,
    args.placed.placement.kind === 'ask' ? undefined : args.placed.app,
    args.escalatedToFrontier
  );

  const draft: IntakeDraft = {
    key: intakeKeyOf(args.effectiveMsg),
    channel: args.effectiveMsg.channel,
    threadId: args.effectiveMsg.threadId,
    userId: args.effectiveMsg.userId,
    ...(args.effectiveMsg.userName && { userName: args.effectiveMsg.userName }),
    requestedBy: args.requestedBy,
    source: 'initiative',
    rawRequests: [args.rawText],
    title: finalTitle,
    description: finalDescription,
    acceptanceCriteria: assessment.structured.acceptanceCriteria,
    constraints: assessment.structured.constraints,
    targetDirectory: assessment.structured.targetDirectory,
    targetFiles: assessment.structured.targetFiles,
    ...(args.placed.placement.kind !== 'ask' && { targetProfile: args.placed.app }),
    ...(args.placed.placement.kind === 'ask' && {
      candidateProfiles: args.placed.placement.candidates,
      profileQuestion: args.placed.placement.question,
    }),
    domain: args.domain,
    isHighImpact: impact.isHighImpact || args.escalatedToFrontier,
    highImpactReasons: impact.reasons,
    ...(args.escalatedToFrontier && { priority: 2 }),
    missing: assessment.missing,
    clarifyingQuestions: [],
    enrichment: args.enrichment,
    ...(args.packet?.artifacts.length && { referencedArtifacts: args.packet.artifacts }),
    ...(args.packet?.memories.length && { memoryRefs: args.packet.memories }),
    ...(args.packet?.summary && { contextSummary: args.packet.summary }),
    turns: 1,
    createdAt: args.now,
    updatedAt: args.now,
  };
  return { draft, ready: assessment.ready };
}

/**
 * Processes an `initiative` action through the Analyze -> Clarify -> Scope -> Board Task gate.
 */
export async function processInitiativeIntake(
  deps: IntakeDeps,
  initiative: Record<string, unknown>,
  app: string | undefined,
  reply: IntakeReply,
  msg?: InboundMessage
): Promise<{ created: boolean }> {
  const title = String(initiative.title ?? 'Chat initiative');
  const description = String(initiative.description ?? '');
  if (isNaturalGoal(title, description) && deps.board && typeof (deps.board as any).createGoal === 'function') {
    await createNaturalGoal(deps, title, description, app, reply);
    return { created: false };
  }

  const rawText = description && description !== title ? `${title}\n${description}` : title;
  const effectiveMsg = msg ?? syntheticMessage(initiative, rawText);
  const now = deps.clock();
  const domain = typeof initiative.domain === 'string' ? (initiative.domain as CerebralHemisphere) : classifyOperationalDomain(rawText).domain;
  const files = Array.isArray(initiative.files) ? (initiative.files as string[]) : [];

  const baseApp = app ?? deps.defaultApp ?? 'assistant';
  const needsRouter = baseApp === routerProfile() && Boolean(getA2ARuntime());
  const quickAssessment = assessIntakeReadiness({
    text: rawText,
    title,
    description: description || title,
    source: 'initiative',
    placement: { kind: 'none', text: rawText, reason: 'Pre-check' },
  });

  let placed: { app: string; placement: Placement; strippedTitle?: string; strippedDescription?: string };
  let enrichment: IntakeEnrichment;
  let packet: IntakeContextPacket | undefined;
  let escalatedToFrontier = false;
  const isAnaphoricEdit = ANAPHORIC_EDIT_FOLLOWUP_REGEX.test(rawText.trim());

  if (!needsRouter && quickAssessment.ready && !isAnaphoricEdit) {
    placed = { app: baseApp, placement: { kind: 'none', text: rawText, reason: 'Direct profile' } };
    enrichment = fastDirectEnrichment(deps, rawText, quickAssessment.structured.targetFiles);
    try {
      const metrics = await evaluateCognitiveLoad({
        text: `${title} ${description}`,
        ...(files.length > 0 && { files }),
      });
      escalatedToFrontier = computeSynapticThreshold(metrics).targetTier === 'frontier';
    } catch {
      escalatedToFrontier = false;
    }
  } else {
    [placed, packet, escalatedToFrontier] = await Promise.all([
      resolvePlacement(rawText, app, deps.defaultApp, domain),
      assembleIntakeContext({
        queryText: rawText,
        msg: effectiveMsg,
        history: deps.history,
        referenceArtifactIds: deps.referenceArtifactIds,
        board: deps.board,
      }),
      computeLoadEscalation(title, description, files),
    ]);
    enrichment = packet.enrichment;
  }

  const { draft, ready } = buildInitiativeDraft({
    rawText,
    title,
    description,
    effectiveMsg,
    requestedBy: String(initiative.requestedBy ?? 'chat'),
    domain,
    placed,
    enrichment,
    packet,
    escalatedToFrontier,
    now,
  });

  if (!ready) {
    draft.clarifyingQuestions = buildClarifyingQuestions(draft);
    deps.intakeStore.upsert(draft);
    const prompt = formatClarifyingReply(draft);
    await reply(prompt.text, prompt.markdown);
    return { created: false };
  }

  await commitDraftToBoard(deps, draft, msg, reply);
  return { created: true };
}

/**
 * Processes a `convert_to_task` request through the Analyze -> Clarify -> Scope -> Board Task gate.
 */
export async function processConvertToTaskIntake(
  deps: IntakeDeps,
  msg: InboundMessage,
  history: ConversationTurn[],
  reply: IntakeReply
): Promise<{ created: boolean }> {
  if (!deps.board) {
    await reply('Task board is not enabled on this server.');
    return { created: false };
  }

  const key = intakeKeyOf(msg);
  const existing = deps.intakeStore.get(key);
  if (existing) {
    const prompt = formatClarifyingReply(existing);
    await reply(prompt.text, prompt.markdown);
    return { created: false };
  }

  const substantiveHistory = history.filter((t) => !isExplicitConvertToTask(t.content.trim()));
  const taskDraft = await synthesizeTaskFromHistory(substantiveHistory.length > 0 ? substantiveHistory : history, msg.text);
  const combinedHistoryText = substantiveHistory.map((t) => t.content).join('\n').trim();
  const analysisText = combinedHistoryText || taskDraft.description || msg.text || '';

  const [placed, packet] = await Promise.all([
    resolvePlacement(`${taskDraft.title}. ${taskDraft.description}`, undefined, deps.defaultApp),
    assembleIntakeContext({
      queryText: analysisText,
      msg,
      history,
      referenceArtifactIds: deps.referenceArtifactIds,
      board: deps.board,
    }),
  ]);
  const enrichment = packet.enrichment;

  const assessment = assessIntakeReadiness({
    text: combinedHistoryText || taskDraft.title,
    title: taskDraft.title,
    description: taskDraft.description,
    source: 'convert_to_task',
    placement: placed.placement,
    synthesized: substantiveHistory.length > 0,
    targetDirectory: taskDraft.targetDirectory,
  });

  const impact = detectHighImpact(`${taskDraft.title}\n${taskDraft.description}`, placed.placement.kind === 'ask' ? undefined : placed.app);
  const now = deps.clock();
  const draft: IntakeDraft = {
    key,
    channel: msg.channel,
    threadId: msg.threadId,
    userId: msg.userId,
    ...(msg.userName && { userName: msg.userName }),
    requestedBy: `${msg.channel}:${msg.userName ?? msg.userId ?? 'operator'}`,
    source: 'convert_to_task',
    rawRequests: combinedHistoryText ? [combinedHistoryText] : [],
    title: taskDraft.title,
    description: taskDraft.description,
    acceptanceCriteria: assessment.structured.acceptanceCriteria,
    constraints: assessment.structured.constraints,
    targetDirectory: taskDraft.targetDirectory || assessment.structured.targetDirectory || 'src',
    targetFiles: assessment.structured.targetFiles,
    ...(placed.placement.kind !== 'ask' && { targetProfile: placed.app }),
    ...(placed.placement.kind === 'ask' && {
      candidateProfiles: placed.placement.candidates,
      profileQuestion: placed.placement.question,
    }),
    assignee: taskDraft.assignee,
    isHighImpact: impact.isHighImpact,
    highImpactReasons: impact.reasons,
    missing: assessment.missing,
    clarifyingQuestions: [],
    enrichment,
    ...(packet.artifacts.length && { referencedArtifacts: packet.artifacts }),
    ...(packet.memories.length && { memoryRefs: packet.memories }),
    ...(packet.summary && { contextSummary: packet.summary }),
    turns: 1,
    createdAt: now,
    updatedAt: now,
  };

  if (!assessment.ready || substantiveHistory.length === 0) {
    if (substantiveHistory.length === 0 && !draft.missing.includes('acceptance_criteria')) {
      draft.missing = [...new Set([...draft.missing, 'target_files', 'acceptance_criteria'])] as IntakeMissingField[];
    }
    draft.clarifyingQuestions = buildClarifyingQuestions(draft);
    deps.intakeStore.upsert(draft);
    const prompt = formatClarifyingReply(draft);
    await reply(prompt.text, prompt.markdown);
    return { created: false };
  }

  await commitDraftToBoard(deps, draft, msg, reply, { rawDescription: draft.description });
  return { created: true };
}

function resolveProfileReply(text: string, candidates: readonly string[] | undefined): string | undefined {
  if (!candidates || candidates.length === 0) return undefined;
  const trimmed = text.trim();
  const mention = parseProfileMention(trimmed, candidates);
  if (mention.profile) return mention.profile;
  const exact = candidates.find((c) => c.toLowerCase() === trimmed.replace(/^@/, '').toLowerCase());
  if (exact) return exact;
  const inline = trimmed.match(/\b([a-z0-9][a-z0-9_-]*)\b/gi);
  if (!inline) return undefined;
  return candidates.find((c) => inline.some((tok) => tok.toLowerCase() === c.toLowerCase()));
}

async function mergeFollowUpDraft(
  deps: IntakeDeps,
  draft: IntakeDraft,
  text: string,
  msg?: InboundMessage
): Promise<{ updated: IntakeDraft; readyToPromote: boolean }> {
  const mergedRequests = [...draft.rawRequests, text];
  const mergedText = mergedRequests.join('\n');
  const domain = draft.domain ?? classifyOperationalDomain(mergedText).domain;

  const [placed, packet, escalatedToFrontier] = await Promise.all([
    draft.targetProfile
      ? Promise.resolve({ app: draft.targetProfile, placement: { kind: 'placed', app: draft.targetProfile, text: mergedText, explicit: true, reason: 'Resolved profile' } as Placement })
      : resolvePlacement(mergedText, undefined, deps.defaultApp, domain),
    assembleIntakeContext({
      queryText: mergedText,
      msg,
      history: deps.history,
      referenceArtifactIds: deps.referenceArtifactIds,
      board: deps.board,
    }),
    computeLoadEscalation(draft.title, mergedText, extractExplicitPaths(mergedText)),
  ]);
  const enrichment = packet.enrichment;

  const assessment = assessIntakeReadiness({
    text: mergedText,
    title: draft.title,
    description: mergedText,
    source: draft.source,
    placement: placed.placement,
    multilineOutcome: false,
  });

  const resolvedProfile = draft.targetProfile ?? (placed.placement.kind !== 'ask' ? placed.app : undefined);
  const impact = detectHighImpact(mergedText, resolvedProfile, draft.isHighImpact || escalatedToFrontier);
  const referencedArtifacts = mergeArtifactRefs(draft.referencedArtifacts, packet.artifacts);
  const memoryRefs = mergeMemoryRefs(draft.memoryRefs, packet.memories);
  const updated: IntakeDraft = {
    ...draft,
    rawRequests: mergedRequests,
    description: mergedText,
    acceptanceCriteria: [...new Set([...draft.acceptanceCriteria, ...assessment.structured.acceptanceCriteria])],
    constraints: [...new Set([...draft.constraints, ...assessment.structured.constraints])],
    targetFiles: [...new Set([...draft.targetFiles, ...assessment.structured.targetFiles])],
    targetDirectory: assessment.structured.targetDirectory !== 'src' ? assessment.structured.targetDirectory : draft.targetDirectory,
    ...(resolvedProfile && { targetProfile: resolvedProfile }),
    ...(placed.placement.kind === 'ask' && !resolvedProfile && {
      candidateProfiles: placed.placement.candidates,
      profileQuestion: placed.placement.question,
    }),
    domain,
    isHighImpact: impact.isHighImpact,
    highImpactReasons: impact.reasons,
    ...(escalatedToFrontier && { priority: 2 }),
    missing: assessment.missing,
    enrichment,
    ...(referencedArtifacts.length && { referencedArtifacts }),
    ...(memoryRefs.length && { memoryRefs }),
    ...(packet.summary && { contextSummary: packet.summary }),
    turns: draft.turns + 1,
    updatedAt: deps.clock(),
  };

  const readyToPromote =
    assessment.ready ||
    (updated.turns >= 2 && !updated.missing.includes('target_profile') && (updated.targetFiles.length > 0 || updated.acceptanceCriteria.length > 0));
  if (readyToPromote && updated.title.split(/\s+/).length <= 5 && assessment.structured.targetFiles.length > 0 && !updated.title.includes(assessment.structured.targetFiles[0])) {
    updated.title = titleFromDraftText(`${updated.title} (${assessment.structured.targetFiles[0]})`, updated.title);
  }
  return { updated, readyToPromote };
}

async function promoteConfirmedDraft(
  deps: IntakeDeps,
  draft: IntakeDraft,
  msg: InboundMessage,
  reply: IntakeReply,
  targetProfile?: string,
  executeNow = false
): Promise<{ handled: boolean; created: boolean }> {
  if (targetProfile) {
    draft.targetProfile = targetProfile;
    draft.missing = draft.missing.filter((m) => m !== 'target_profile');
    const impact = detectHighImpact(draft.rawRequests.join('\n'), targetProfile, draft.isHighImpact);
    draft.isHighImpact = impact.isHighImpact;
    draft.highImpactReasons = impact.reasons;
  }
  if (draft.missing.includes('target_profile')) {
    const prompt = formatClarifyingReply(draft);
    await reply(prompt.text, prompt.markdown);
    return { handled: true, created: false };
  }
  await commitDraftToBoard(deps, draft, msg, reply, { executeNow });
  return { handled: true, created: true };
}

/**
 * Handles follow-up turns when a pending intake draft exists for the sender's thread/session.
 * Returns `{ handled: false }` if there is no draft or the message is a slash/read-only command.
 */
export async function handlePendingDraftReply(
  deps: IntakeDeps,
  msg: InboundMessage,
  rawText: string,
  reply: IntakeReply
): Promise<{ handled: boolean; created: boolean }> {
  const text = rawText.trim();
  if (!text || text.startsWith('/')) return { handled: false, created: false };

  const key = intakeKeyOf(msg);
  const draft = deps.intakeStore.get(key);
  if (!draft) return { handled: false, created: false };

  if (isIntakeCancel(text)) {
    deps.intakeStore.delete(key);
    await reply(`Cancelled pending task draft "${draft.title}". Nothing was added to the board.`);
    return { handled: true, created: false };
  }

  const knownProfiles = collectKnownProfiles(draft, deps);
  const handledAction = await tryHandleDraftAction(
    { board: deps.board, intakeStore: deps.intakeStore, knownProfiles, clock: deps.clock },
    draft,
    key,
    text,
    reply
  );
  if (handledAction) {
    return { handled: true, created: false };
  }

  const execReq = parseExecutionRequest(text);
  if (execReq?.kind === 'execute_latest') {
    return promoteConfirmedDraft(deps, draft, msg, reply, undefined, true);
  }

  const confirmation = parseIntakeConfirmation(text, knownProfiles);
  if (confirmation.confirmed || isIntakeConfirm(text)) {
    return promoteConfirmedDraft(deps, draft, msg, reply, confirmation.targetProfile);
  }

  const ruleIntent = classifyByRules(text);
  if (ruleIntent?.intent === 'command' || ruleIntent?.intent === 'convert_to_task') {
    return { handled: false, created: false };
  }

  const chosenProfile = draft.missing.includes('target_profile') ? resolveProfileReply(text, draft.candidateProfiles) : undefined;
  if (chosenProfile) {
    draft.targetProfile = chosenProfile;
    draft.missing = draft.missing.filter((m) => m !== 'target_profile');
  }
  if (chosenProfile && draft.missing.length === 0) {
    return promoteConfirmedDraft(deps, draft, msg, reply, chosenProfile);
  }

  const { updated, readyToPromote } = await mergeFollowUpDraft(deps, draft, text, msg);
  if (!readyToPromote) {
    updated.clarifyingQuestions = buildClarifyingQuestions(updated);
    deps.intakeStore.upsert(updated);
    const prompt = formatClarifyingReply(updated);
    await reply(prompt.text, prompt.markdown);
    return { handled: true, created: false };
  }

  await commitDraftToBoard(deps, updated, msg, reply);
  return { handled: true, created: true };
}
