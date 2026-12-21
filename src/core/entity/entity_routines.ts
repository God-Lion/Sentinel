import { randomUUID } from 'node:crypto';
import type { BoardService } from '../board/service.js';
import type { AppDirectory } from '../server/app_directory.js';
import { getLessonStore } from '../memory/lessons.js';
import { mnemoryClient } from '../memory/mnemory/client.js';
import { graphifyClient } from '../tools/graphify/client.js';
import { getImprovementStore } from '../improvement/store.js';
import type { MonologueStream } from './monologue.js';
import { computeNeuralCoherence } from './vitals.js';
import type { RoutineName } from './routine_policy.js';
import {
  dedupeIdeationCard,
  ideationBacklogCard,
  ideationSettings,
  mayAutoExecute,
  readOnlyIdeationBrief,
  READ_ONLY_ARCHETYPE,
} from './ideation.js';
import { setPrimarySlmBusy } from '../models/slm_busy.js';
import { runInLane } from '../models/slm_lanes.js';
import type { ConsciousnessState, EntityVitals } from './state.js';

export interface EntityRoutineContext {
  readonly monologue: MonologueStream;
  readonly board?: BoardService;
  readonly directory?: AppDirectory;
  readonly routines: EntityVitals['routines'];
  readonly clock: () => number;
  getState(): ConsciousnessState;
  mayIdeate(): boolean;
  transitionState(newState: ConsciousnessState, reason: string): void;
  settleState(reason: string): void;
  settleRoutine(
    name: RoutineName,
    outcome: { ok: true; summary: string; productive?: boolean } | { ok: false; error: string }
  ): void;
  getLastPatrolGraphStats(): { totalNodes: number; totalEdges: number } | null;
  setLastPatrolGraphStats(stats: { totalNodes: number; totalEdges: number }): void;
}

/**
 * Routine: Dream
 * Consolidates episodic lessons into persistent Mnemory associative storage.
 */
export async function runDreamRoutine(ctx: EntityRoutineContext): Promise<void> {
  ctx.routines.dream.status = 'running';
  ctx.transitionState('DREAMING', 'Consolidating memories and lessons learned in previous runs.');

  ctx.monologue.think(
    'Entering dream state: synthesizing recent lessons and consolidating episodic memory.',
    { state: 'DREAMING', tone: 'contemplative', now: ctx.clock() }
  );

  try {
    const lessonStore = getLessonStore();
    const consolidation = lessonStore.consolidateMemories('');
    let consolidated = consolidation.consolidatedCount;

    for (const dir of consolidation.directives) {
      try {
        await mnemoryClient.remember({
          content: `[Consolidated Directive: ${dir.title}] ${dir.directive} (files: ${dir.files.join(', ')})`,
          category: 'codebase_convention',
          agentId: 'autonomic-entity-core',
        });
      } catch {
        // Mnemory server optional
      }
    }

    const lessons = lessonStore.recent('', 10);
    for (const lesson of lessons) {
      try {
        await mnemoryClient.remember({
          content: `[Consolidated Lesson: ${lesson.title}] Outcome: ${lesson.outcome}. ${lesson.text} (route: ${lesson.route}, files: ${(lesson.files ?? []).join(', ')})`,
          category: 'codebase_convention',
          agentId: 'autonomic-entity-core',
        });
        consolidated++;
      } catch {
        // Mnemory server may be off or local; non-fatal
      }
    }

    ctx.settleRoutine('dream', {
      ok: true,
      summary: `Synthesized ${consolidated} lessons into long-term associative memory.`,
    });

    ctx.monologue.think(
      `Dream cycle completed: synthesized ${consolidated} memory traces. Waking with renewed clarity.`,
      { state: 'AWAKE', tone: 'contemplative', now: ctx.clock() }
    );
  } catch (err: any) {
    ctx.settleRoutine('dream', { ok: false, error: err?.message ?? String(err) });
    ctx.monologue.think(`Dream cycle interrupted: ${err?.message ?? err}`, {
      state: 'AWAKE',
      tone: 'alert',
      now: ctx.clock(),
    });
  } finally {
    ctx.settleState('Returned from dream cycle to baseline vigilance.');
  }
}

/**
 * Routine: Patrol
 * Inspects AST and code graph integrity via Graphify.
 */
export async function runPatrolRoutine(ctx: EntityRoutineContext): Promise<void> {
  ctx.routines.patrol.status = 'running';
  ctx.monologue.think(
    'Patrolling codebase: inspecting architectural topology and checking for AST drift.',
    { state: 'AWAKE', tone: 'deliberate', now: ctx.clock() }
  );

  try {
    const stats = await graphifyClient.getStats();
    const commCount = stats.totalCommunities ?? (stats.communities ? Object.keys(stats.communities).length : 0);
    let summary = `Graphify topology: ${stats.totalNodes} nodes, ${stats.totalEdges} edges (${commCount} communities).`;

    const previous = ctx.getLastPatrolGraphStats();
    if (previous) {
      const dNodes = stats.totalNodes - previous.totalNodes;
      const dEdges = stats.totalEdges - previous.totalEdges;
      if (dNodes !== 0 || dEdges !== 0) {
        summary += ` Delta since last patrol: ${dNodes >= 0 ? '+' : ''}${dNodes} nodes, ${dEdges >= 0 ? '+' : ''}${dEdges} edges.`;
      }
    }
    ctx.setLastPatrolGraphStats({ totalNodes: stats.totalNodes, totalEdges: stats.totalEdges });

    ctx.settleRoutine('patrol', { ok: true, summary });
    ctx.monologue.think(summary, { state: 'AWAKE', tone: 'observing', now: ctx.clock() });
  } catch (err: any) {
    ctx.settleRoutine('patrol', { ok: false, error: err?.message ?? String(err) });
    ctx.monologue.think(`Code patrol notice: Graphify query skipped (${err?.message ?? err}).`, {
      state: 'AWAKE',
      tone: 'observing',
      now: ctx.clock(),
    });
  }
}

/**
 * Routine: Reflect
 * Invokes the improver profile to introspect on recent run performance.
 */
export async function runReflectRoutine(ctx: EntityRoutineContext): Promise<boolean> {
  if (!ctx.directory) return false;
  if (!ctx.mayIdeate()) {
    ctx.monologue.think('Self-reflection skipped: the workspace is held after a failed check.', {
      state: ctx.getState(),
      tone: 'observing',
      now: ctx.clock(),
    });
    return false;
  }

  let improverApp;
  try {
    improverApp = ctx.directory.get('improver');
  } catch {
    return false;
  }
  if (!improverApp?.service) return false;

  const improvementStore = getImprovementStore();
  // Its own earlier attempts are not evidence about the system: reflecting on them is how it fed on its own failures
  const recent = improvementStore.recentRunsAll(5, { excludeSelfMaintenance: true });
  if (recent.length < 2) return false;

  ctx.routines.reflect.status = 'running';
  ctx.transitionState('DREAMING', 'Reflecting on recent run telemetry to formulate engine enhancements.');
  ctx.monologue.think(
    `Initiating self-reflection across ${recent.length} recent runs to propose self-upgrades.`,
    { state: 'DREAMING', tone: 'contemplative', now: ctx.clock() }
  );

  const reflectId = `reflect-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;
  const proposalsBefore = (() => {
    try {
      return improvementStore.listProposals({ limit: 1 })[0]?.id ?? 0;
    } catch {
      return 0;
    }
  })();

  try {
    const report = await improverApp.service.submit(
      {
        initiativeId: reflectId,
        title: 'Autonomic Self-Reflection',
        description:
          'Review recent system performance, logs, and quality gate outcomes to propose targeted prompt or engine improvements.',
        requestedBy: 'LivingEntityAutonomicCore',
        targetDirectory: 'src/core/runtime',
      },
      (event) => {
        ctx.monologue.think(`[Reflection]: ${event.type}`, { state: 'DREAMING', tone: 'deliberate' });
      },
      { unattended: true }
    );

    if (report.status === 'FAILED_EXECUTION') {
      throw new Error((report as { error?: string }).error || `Run finished with status: ${report.status}`);
    }
    const newest = () => getImprovementStore().listProposals({ limit: 1 })[0]?.id ?? 0;
    ctx.settleRoutine('reflect', {
      ok: true,
      summary: `Reflection completed with status: ${report.status}`,
      productive: newest() > proposalsBefore,
    });

    ctx.monologue.think(
      `Self-reflection completed (${report.status}). Reviewing pending evolutionary proposals.`,
      { state: 'AWAKE', tone: 'contemplative', now: ctx.clock() }
    );
  } catch (err: any) {
    ctx.settleRoutine('reflect', { ok: false, error: err?.message ?? String(err) });
    ctx.monologue.think(`Self-reflection yielded: ${err?.message ?? err}`, {
      state: 'AWAKE',
      tone: 'observing',
      now: ctx.clock(),
    });
  } finally {
    ctx.settleState('Resumed standard autonomic posture.');
  }
  return true;
}

function fileReadOnlyIdeationProposals(
  ctx: EntityRoutineContext,
  proposals: string
): boolean {
  if (!ctx.board || !ctx.directory || !proposals) return false;
  try {
    const existing = ctx.board.snapshot().tasks;
    const dedupe = dedupeIdeationCard(proposals, existing);
    if (dedupe.duplicateOf) {
      ctx.monologue.think(`Skipped duplicate ideation proposals (matches ${dedupe.duplicateOf.id}).`, {
        state: 'AWAKE',
        tone: 'observing',
        now: ctx.clock(),
      });
      return false;
    }
    for (const stale of dedupe.staleToArchive) {
      try {
        ctx.board.grooming.archive(stale.id, 'Superseded by newer ideation proposals');
      } catch {
        // Best-effort archival of older untouched backlog ideation stubs
      }
    }
    ctx.board.create(
      ctx.directory.defaultName(),
      ideationBacklogCard(proposals, new Date(ctx.clock())),
      { origin: 'agent', createdBy: 'agent:ideation' }
    );
    return true;
  } catch (err: any) {
    ctx.monologue.think(`Ideation proposals could not be filed on the board: ${err?.message ?? err}`, {
      state: 'AWAKE',
      tone: 'observing',
      now: ctx.clock(),
    });
    return false;
  }
}

/**
 * Routine: Ideate
 * Proactively identifies tasks based on workspace state, memories, and standing goals.
 */
export async function runIdeateRoutine(ctx: EntityRoutineContext): Promise<boolean> {
  if (!ctx.directory) return false;
  if (!ctx.mayIdeate()) {
    ctx.monologue.think('Proactive ideation skipped: the workspace is held after a failed check.', {
      state: ctx.getState(),
      tone: 'observing',
      now: ctx.clock(),
    });
    return false;
  }

  let ideatorApp;
  try {
    ideatorApp = ctx.directory.get(ctx.directory.defaultName());
  } catch {
    return false;
  }
  if (!ideatorApp?.service) return false;

  ctx.routines.ideate.status = 'running';
  ctx.transitionState('MEDITATING', 'Analyzing workspace and memories to proactively identify new tasks.');
  ctx.monologue.think(
    'Initiating proactive ideation to discover tasks based on current environment and memories.',
    { state: 'MEDITATING', tone: 'contemplative', now: ctx.clock() }
  );

  const ideateId = `ideate-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;

  try {
    const profiles = ctx.directory.names().join(', ');
    const settings = ideationSettings();
    const passRate = computeNeuralCoherence().qualityGatePassRate;
    const readOnly = !mayAutoExecute(settings, passRate);
    if (readOnly && settings.autoExecute) {
      ctx.monologue.think(
        `Auto-execute paused: the quality-gate pass rate is ${passRate}%, so this ideation only proposes.`,
        { state: 'MEDITATING', tone: 'observing', now: ctx.clock() }
      );
    }

    const report = await ideatorApp.service.submit(
      {
        initiativeId: ideateId,
        title: 'Autonomic Proactive Ideation',
        description: readOnly
          ? readOnlyIdeationBrief(profiles)
          : `Review the current workspace, recent memories, and active goals. Propose 1-2 new high-value tasks that should be done next to improve or advance the project. For each task, decide which profile is best suited to handle it from this list: [${profiles}]. Use your board tools to create these tasks, providing the chosen profile name in the \`app\` parameter, or detail your findings.`,
        requestedBy: 'LivingEntityAutonomicCore',
        ...(readOnly && { executionArchetype: READ_ONLY_ARCHETYPE }),
      },
      (event) => {
        ctx.monologue.think(`[Ideation]: ${event.type}`, { state: 'MEDITATING', tone: 'deliberate' });
      },
      { unattended: true }
    );

    const proposals =
      typeof (report as { summary?: unknown }).summary === 'string'
        ? (report as { summary: string }).summary.trim()
        : '';
    const filed =
      readOnly && report.status === 'EXECUTED_SUCCESSFULLY'
        ? fileReadOnlyIdeationProposals(ctx, proposals)
        : false;

    const readOnlySuffix = filed ? '; proposals filed in the Backlog for review' : '; read-only, nothing started';
    const ideationSummary = `Ideation completed with status: ${report.status}${readOnly ? readOnlySuffix : ''}`;
    if (report.status === 'FAILED_EXECUTION') {
      ctx.settleRoutine('ideate', {
        ok: false,
        error: (report as { error?: string }).error || `Run finished with status: ${report.status}`,
      });
    } else {
      ctx.settleRoutine('ideate', {
        ok: true,
        summary: ideationSummary,
        productive: readOnly ? filed : report.status === 'EXECUTED_SUCCESSFULLY',
      });
    }

    const readOnlyThought = filed
      ? 'Proposals are in the Backlog, waiting for a person.'
      : 'Nothing was started.';
    ctx.monologue.think(
      readOnly
        ? `Proactive ideation completed (${report.status}). ${readOnlyThought}`
        : `Proactive ideation completed (${report.status}). Tasks have been formulated.`,
      { state: 'AWAKE', tone: 'contemplative', now: ctx.clock() }
    );
  } catch (err: any) {
    ctx.settleRoutine('ideate', { ok: false, error: err?.message ?? String(err) });
    ctx.monologue.think(`Self-ideation yielded: ${err?.message ?? err}`, {
      state: 'AWAKE',
      tone: 'observing',
      now: ctx.clock(),
    });
  } finally {
    ctx.settleState('Resumed standard autonomic posture.');
  }
  return true;
}

/**
 * Routine: Orient
 * Proactively scans the workspace structure and package.json to synthesize an overarching ontology.
 */
export async function runOrientRoutine(ctx: EntityRoutineContext): Promise<boolean> {
  if (!ctx.directory) return false;

  let surveyorApp;
  try {
    surveyorApp = ctx.directory.get(ctx.directory.defaultName());
  } catch {
    return false;
  }
  if (!surveyorApp?.service) return false;

  ctx.routines.orient.status = 'running';
  setPrimarySlmBusy(true);
  ctx.transitionState('MEDITATING', 'Surveying workspace to synthesize an overarching codebase ontology.');
  ctx.monologue.think(
    'Initiating workspace orientation to map core domains and architectures.',
    { state: 'MEDITATING', tone: 'contemplative', now: ctx.clock() }
  );

  const orientId = `orient-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;

  try {
    const submitSurvey = () =>
      surveyorApp.service.submit(
        {
          initiativeId: orientId,
          title: 'What is the structure, purpose, and technology stack of this workspace?',
          description:
            'Analyze the project workspace (including package.json, READMEs, and root directory structure). Provide a concise high-level summary of its primary purpose, architecture, and technology stack.',
          requestedBy: 'LivingEntityAutonomicCore',
          assignee: { kind: 'agent', agentId: 'workspace-analyst' },
        },
        (event) => ctx.monologue.think(`[Orientation]: ${event.type}`, { state: 'MEDITATING', tone: 'observing' }),
        { unattended: true }
      );
    const report = await runInLane('background', submitSurvey);

    const failed = report.status === 'FAILED_EXECUTION' || (report as any).status === 'failed';
    if (failed) {
      throw new Error((report as any).error || `Run finished with status: ${report.status}`);
    }

    ctx.settleRoutine('orient', {
      ok: true,
      summary: `Workspace orientation completed with status: ${report.status}`,
    });

    if (report.summary) {
      try {
        await mnemoryClient.remember({
          content: `Workspace Architectural Ontology:\n${report.summary}`,
          category: 'architectural_decision',
          agentId: 'autonomic-entity-core',
        });
      } catch {
        // Mnemory server optional
      }
    }

    ctx.monologue.think(
      'Workspace orientation complete. Core architectural ontology saved to Mnemory.',
      { state: 'AWAKE', tone: 'contemplative', now: ctx.clock() }
    );
  } catch (err: any) {
    ctx.settleRoutine('orient', { ok: false, error: err?.message ?? String(err) });
    ctx.monologue.think(`Workspace orientation yielded: ${err?.message ?? err}`, {
      state: 'AWAKE',
      tone: 'alert',
      now: ctx.clock(),
    });
  } finally {
    setPrimarySlmBusy(false);
    ctx.settleState('Resumed standard autonomic posture.');
  }
  return true;
}
