/**
 * Sensory Front-Door Cognitive Responder.
 *
 * Uses Tier-1 SLM (or entity-state templating) to respond in a living,
 * first-person voice enriched with assistant notes, metabolic energy,
 * and current focus.
 */
import { performance } from 'node:perf_hooks';
import { getEntity } from '../entity/index.js';
import { getNoteStore, PREFERENCE_TAG } from '../assistant/notes.js';
import { getBoardService } from '../board/service.js';
import type { BoardTask } from '../board/types.js';
import { STATUS_QUERY_REGEX } from './normalizer.js';
import { hippocampus, selectLobesForQuery, type CognitiveContext, type Lobe } from '../memory/hippocampus.js';
import { answerFromSnapshot, buildSystemSnapshot, snapshotBudget, type SystemSnapshot } from './system_snapshot.js';
import { recordChatStage, recordChatTier, recordTierDecision } from './chat_metrics.js';
import { compactMemorySummary, recalledForQuestion } from './chat_prompt.js';
import type { SensoryResponseContext } from './types.js';

// Submodule exports for clean architecture & modularity
export * from './identity.js';
export * from './task_format.js';
export * from './commands.js';
export * from './escalation.js';
export * from './reply_pipeline.js';
export { compactMemorySummary, recalledForQuestion };

import { handleSlashCommand } from './commands.js';
import { formatInitiativeConfirmation } from './task_format.js';
import { escalateToFrontier } from './escalation.js';
import { classifyByRules, type IntentClassification } from './intent_classifier.js';
import { classifyReflex } from './reflex.js';
import {
  type ChatTurn,
  replyWithoutContext,
  replyFromData,
  replyFromModel,
  replyWithoutModel,
} from './reply_pipeline.js';

const PREFERENCE_TRIGGERS = /\b(prefer|remember that|note that|make sure to|(?:we|i)\s+always|always\s+(?:use|set|run|keep|format|write|create|choose|pick|reply|do|build|deploy|include|avoid|put)|never(?!\s+mind)\s+[a-z]+)\b/i;
const QUESTION_LOOKUP_REGEX = /^(?:why|how|what|when|where|is|does|did|will|would|can|could)\b/i;

export class SensoryResponder {
  constructor() {}

  /** Checks if the message expresses a preference and archives it in notes */
  recordPreferenceIfDetected(text: string): boolean {
    const trimmed = (text || '').trim();
    if (!trimmed) return false;
    if (trimmed.endsWith('?') || QUESTION_LOOKUP_REGEX.test(trimmed)) {
      if (!/\b(prefer|remember that|note that|make sure to)\b/i.test(trimmed)) {
        return false;
      }
    }
    if (!PREFERENCE_TRIGGERS.test(trimmed)) return false;
    try {
      const noteStore = getNoteStore();
      const snippet = trimmed.slice(0, 100);
      noteStore.save({
        title: `Preference: ${snippet}`,
        body: trimmed,
        tags: [PREFERENCE_TAG, 'sensory-chat'],
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Intercepts slash commands with fast sensory/deterministic responses */
  async handleCommand(command: string, args: Record<string, unknown> = {}): Promise<string> {
    const cmd = command.toLowerCase().replace(/^\//, '');
    switch (cmd) {
      case 'help': {
        return [
          '🤖 *Agent Pipeline — Registered Commands*',
          '',
          '• `/help` — Prints registered commands (/help, /status, /slm, /task, /clear)',
          '• `/status` — Returns current server vitals, active run IDs, and Autopilot state',
          '• `/slm` — Queries SLM Dispatcher health (Primary: LM Studio, Secondary: Ollama)',
          '• `/task [title]` — Explicit manual trigger to create a task, `/task create` to transform chat, or `/task` to list active tasks',
          '• `/clear` — Clear current conversation context',
          '• `/run <id>` — Launch a board task or schedule',
          '• `/stop <id>` — Cancel a running initiative or task',
          '• `/approve <id> [reason]` — Approve a task awaiting human sign-off',
          '• `/reject <id> [reason]` — Reject a task at an approval gate',
          '• `/extend [usd]` — Add to the budget for today; `/trust` — What waits for you, and the standing permissions in force',
          '',
          'Or enter any natural-language request to initiate an autonomous task.',
        ].join('\n');
      }

      case 'status': {
        const entity = getEntity();
        const vitals = entity.getVitals();
        const frontierActive = vitals.metabolism.frontierEnabled;
        const energyDesc = frontierActive
          ? `${vitals.metabolism.energyPercent}% ($${vitals.metabolism.spentTodayUsd} / $${vitals.metabolism.dailyBudgetUsd})`
          : 'Unmetered (Local SLMs Active — Frontier Disabled)';
        const focusDesc = vitals.currentFocus ? `"${vitals.currentFocus.title}" (${vitals.currentFocus.taskId})` : 'Idle / Vigilant';

        const board = getBoardService();
        const snapshot = board?.snapshot();
        const runningTasks = snapshot?.tasks.filter((t) => t.status === 'running') ?? [];
        const activeRunIds = runningTasks.length > 0
          ? runningTasks.map((t) => t.id).join(', ')
          : (vitals.currentFocus?.taskId ? vitals.currentFocus.taskId : 'None');

        const settings = typeof board?.settings === 'function' ? board.settings() : undefined;
        const autopilotActive = settings ? settings.autopilotEnabled !== false : true;
        const autopilotDesc = autopilotActive ? 'Active' : 'Standby / Paused';

        return [
          '📊 *System Vitals & Pipeline Status*',
          '',
          `• *Consciousness State*: ${vitals.state} (${vitals.stateReason})`,
          `• *Frontier Energy*: ${energyDesc}`,
          `• *Current Focus*: ${focusDesc}`,
          `• *Active Run IDs*: ${activeRunIds}`,
          `• *Autopilot State*: ${autopilotDesc}`,
        ].join('\n');
      }

      default:
        return handleSlashCommand(command, args);
    }
  }

  /** Escalate complex inquiries, audit analyses, or task queries to System 2 Frontier model */
  async escalateToFrontier(
    ctx: SensoryResponseContext,
    targetTask?: BoardTask,
    cognitive?: CognitiveContext
  ): Promise<string> {
    return escalateToFrontier(ctx, targetTask, cognitive);
  }

  /** First-person confirmation for queued initiatives */
  formatInitiativeConfirmation(taskId: string, title: string): { text: string; markdown: string } {
    return formatInitiativeConfirmation(taskId, title);
  }

  /** Looks up everything the answer may draw on: the task asked about, the memory, a snapshot of the system, and what was asked. */
  async readTurn(ctx: SensoryResponseContext, trimmed: string, startedAt: number): Promise<ChatTurn> {
    const vitals = getEntity().getVitals();
    const recordedPref = this.recordPreferenceIfDetected(ctx.text);

    // Inspect board service for specific task queries or general task summaries
    const board = getBoardService();
    const taskMatch = trimmed.match(/\b(TASK-[A-Z0-9]+)\b/i);
    let targetTask: BoardTask | undefined;

    if (taskMatch && board) {
      const targetId = taskMatch[1].toUpperCase();
      try {
        targetTask = board.get(targetId);
      } catch {
        const snap = board.snapshot();
        targetTask = snap.tasks.find((t) => t.id.toUpperCase() === targetId || t.id.toUpperCase().includes(targetId));
      }
    }

    const lobes = selectLobesForQuery(trimmed, {
      hasTargetTask: Boolean(targetTask),
      taskId: targetTask?.id || (taskMatch ? taskMatch[1] : undefined),
    });

    const chatTimeoutMs = ctx.deadlineAt
      ? Math.min(800, Math.max(100, ctx.deadlineAt - Date.now()))
      : 800;

    // Assemble cognitive context: use the speculative prefetch started in parallel with classification when present,
    // falling back to a fresh fetch if the prefetch resolved undefined (error or no-op path).
    const prefetched = ctx.prefetchPromise ? await ctx.prefetchPromise : undefined;
    const cognitive = prefetched ?? await hippocampus.assembleContext({
      taskId: targetTask?.id || (taskMatch ? taskMatch[1] : undefined),
      text: trimmed,
      lobes,
      timeoutMs: chatTimeoutMs,
    });

    if (!targetTask && cognitive.activeTask) {
      targetTask = cognitive.activeTask;
    }

    const isAskingTaskSummary = Boolean(
      targetTask &&
      (/\b(?:summarize|summary|what\s+did|what\s+has|what\s+have|report|details?|done|status|overview|findings?|audit)\b/i.test(trimmed) ||
       trimmed.toLowerCase().includes(targetTask.id.toLowerCase()))
    );

    const isAskingRecentTasks =
      !taskMatch &&
      /\b(?:recent\s+tasks?|what\s+(?:tasks?\s+)?(?:have\s+been\s+)?done|completed\s+tasks?|summary\s+of\s+(?:recent\s+)?tasks?|what\s+did\s+(?:we|the\s+team|you)\s+do)\b/i.test(trimmed);

    // The memory slice without the task list: the snapshot already carries the board, in more detail
    const memoryText = hippocampus.formatContextForPrompt({ ...cognitive, activeTask: undefined, recentTasks: [] });
    const _snapshotCache = new Map<string, SystemSnapshot>();
    const snapshotFor = (reader: 'primary' | 'secondary' | 'frontier'): SystemSnapshot => {
      const cached = _snapshotCache.get(reader);
      if (cached) return cached;
      const snapshot = buildSystemSnapshot({ text: trimmed, budgetChars: snapshotBudget(reader), targetTask, memoryText, ...(reader === 'frontier' && { exclude: ['house'] as const }) });
      _snapshotCache.set(reader, snapshot);
      return snapshot;
    };
    const snapshotStartedAt = performance.now();
    const primarySnapshot = snapshotFor('primary');
    recordChatStage('snapshot', performance.now() - snapshotStartedAt);

    const isAskingStatus =
      STATUS_QUERY_REGEX.test(trimmed) ||
      /\b(?:what|which|any)\s+(?:is\s+)?(?:currently\s+)?(?:processing|running|executing|working|happening)\b|\b(?:status|progress|active\s+tasks?|what('s|\s+is)\s+going\s+on)\b/i.test(
        trimmed
      );

    return {
      trimmed,
      startedAt,
      vitals,
      recordedPref,
      board,
      taskMatch,
      targetTask,
      cognitive,
      memoryText,
      isAskingTaskSummary,
      isAskingRecentTasks,
      isAskingStatus,
      primarySnapshot,
      fromSnapshot: answerFromSnapshot(primarySnapshot),
      snapshotFor,
      escalateToFrontier: (c, t, cog) => this.escalateToFrontier(c, t, cog),
    };
  }

  /** Generates a first-person living cognitive reply */
  async generateReply(ctx: SensoryResponseContext): Promise<string> {
    if (ctx.signal?.aborted) throw ctx.signal.reason ?? new Error('aborted');
    const trimmed = (ctx.text || '').trim();
    const startedAt = performance.now();
    const waited = () => (ctx.receivedAt !== undefined ? Date.now() - ctx.receivedAt : performance.now() - startedAt);
    const reflex = (text: string, provider = 'rules', reasonCategory = 'rules'): string => {
      const ms = waited();
      recordChatTier('reflex', ms);
      recordTierDecision({ tier: 'reflex', provider, reasonCategory, ms, ts: Date.now() });
      return text;
    };

    // Stage 1: Context-Free
    const withoutContext = await replyWithoutContext(trimmed);
    if (withoutContext !== undefined) return reflex(withoutContext);

    // Stage 2, 3, 4: Context reading & evaluation
    ctx.onStatus?.('checking');
    const turn = await this.readTurn(ctx, trimmed, startedAt);

    // Stage 2: Data-First
    const fromData = replyFromData(turn, ctx.voice === true);
    if (fromData !== undefined) return reflex(fromData, 'data', 'data');

    // Stage 3: SLM / Model Dispatch
    const fromModel = await replyFromModel(ctx, turn, waited);
    if (fromModel !== undefined) return fromModel;

    // Stage 4: Deterministic Fallback
    return reflex(await replyWithoutModel(ctx, turn), 'data', 'fallback');
  }

  async replyWithoutContext(trimmed: string): Promise<string | undefined> {
    return replyWithoutContext(trimmed);
  }

  replyFromData(turn: ChatTurn, spoken = false): string | undefined {
    return replyFromData(turn, spoken);
  }

  async replyFromModel(ctx: SensoryResponseContext, turn: ChatTurn, waited: () => number): Promise<string | undefined> {
    return replyFromModel(ctx, turn, waited);
  }

  async replyWithoutModel(ctx: SensoryResponseContext, turn: ChatTurn): Promise<string> {
    return replyWithoutModel(ctx, turn);
  }

  /** Pre-computes speculative routing decision on continuous incoming voice stream before utterance finishes. */
  precomputeStreamRouting(partialTranscript: string): (IntentClassification & { speculative: true }) | undefined {
    const trimmed = (partialTranscript || '').trim();
    if (!trimmed) return undefined;
    const byRules = classifyByRules(trimmed) ?? classifyReflex(trimmed);
    if (byRules) {
      return {
        ...byRules,
        speculative: true,
      };
    }
    return undefined;
  }
}

export const sensoryResponder = new SensoryResponder();
