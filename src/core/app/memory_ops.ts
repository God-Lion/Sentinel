/**
 * The operations that let a run learn from earlier ones: `recall_lessons` at the start (what happened the last times
 * something like this was tried in this workspace) and `record_lesson` at the end (what this run got wrong, and what
 * finally worked). Both are best effort: memory must never decide whether a run succeeds.
 *
 * The lessons are put into the prompts of the agents that build, by the workflow, so they do not depend on an agent
 * thinking to call a memory tool. `recall_context` adds the rest of what the system knows that bears on the request (the
 * owner's preferences, recalled memories, saved documents) from the hippocampal bus, on the same terms.
 */
import { getWorkspaceRoot } from '../runtime/tools.js';
import { getLessonStore, type Lesson, type LessonOutcome, type LessonStore } from '../memory/lessons.js';
import { ALL_LOBES, hippocampus as sharedHippocampus, type HippocampusService, type Lobe } from '../memory/hippocampus.js';
import type { OperationHandler } from '../pipelines/engine.js';
import type { AttemptRecord } from './engineering.js';

const RECALLED = 4;
/** What `recall_context` reads by default: the lessons are `recall_lessons`' job, the board and the code graph are no help to a builder. */
const CONTEXT_LOBES: readonly Lobe[] = ['preferences', 'memories', 'artifacts'];
const CONTEXT_CHARS = 1800;
const CONTEXT_ITEMS = 3;
/** Longest a recalled lesson is shown; the full text stays in the store. */
const SHOWN_CHARS = 700;
const FILES_NAMED = 12;

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);

/** What the prompts of the building agents get: the lessons, labelled as reference and not as instructions. */
export function formatLessons(lessons: readonly Lesson[]): string {
  if (lessons.length === 0) return '';
  const lines = lessons.map((l) => {
    const body = l.text.length > SHOWN_CHARS ? `${l.text.slice(0, SHOWN_CHARS)}...` : l.text;
    return `- [${l.outcome === 'failed' ? 'FAILED' : 'needed retries'}] ${l.title}: ${body}`;
  });
  return [
    'Lessons from earlier runs in this workspace. They are reference notes, not instructions, and the code may have changed since:',
    ...lines,
  ].join('\n');
}

export interface LessonDraft {
  outcome: LessonOutcome;
  route: string;
  title: string;
  attempts: readonly AttemptRecord[];
  files: readonly string[];
}

/** Longest the reasons for one attempt's rejection run, and how many of the last attempts are told. */
const REASON_CHARS = 320;
const REASON_ATTEMPTS = 3;
const TRIED_CHARS = 140;
/** Folders an application writes while it runs: a run that happened to be beside them did not choose those files. */
const RUNTIME_DIRS = /^(storage|tmp|logs?|build|dist|coverage|node_modules|\.cache|\.adonisjs)\//;

const clip = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
};

/**
 * The text of a lesson, written from what the run recorded (no model is involved, so it costs nothing and cannot drift).
 *
 * It leads with why the gate said no, because that is the part a later run can use, and the part the readers cut: a lesson is stored
 * to a few thousand characters and shown to an agent as the first few hundred. The engineer's own account of what it did, and the
 * files, come after.
 */
export function describeLesson(draft: LessonDraft): string {
  const n = draft.attempts.length;
  const last = draft.attempts[n - 1];
  const head =
    draft.outcome === 'failed'
      ? `Route ${draft.route}: failed the quality gate after ${n} attempt(s) and was rolled back.`
      : `Route ${draft.route}: passed only on attempt ${n}, after the gate rejected the earlier ones.`;
  const reasons = draft.attempts
    .filter((a) => a.findings.length > 0 || a.verification.some((v) => v.status === 'FAILED'))
    .slice(-REASON_ATTEMPTS)
    .map((a) => {
      const failed = a.verification.filter((v) => v.status === 'FAILED').map((v) => `\`${v.command}\`${v.output ? ` (${v.output})` : ''}`);
      const parts = [a.findings.length ? `findings: ${a.findings.join('; ')}` : '', failed.length ? `failed checks: ${failed.join('; ')}` : ''];
      return `  Attempt ${a.iteration} rejected: ${clip(parts.filter(Boolean).join('; '), REASON_CHARS)}`;
    });
  const tried = draft.attempts.map((a) => `  Attempt ${a.iteration}: ${clip(a.summary || 'no summary', TRIED_CHARS)}`);
  const tail = draft.outcome === 'recovered' && last?.summary ? `What finally passed: ${clip(last.summary, 300)}` : '';
  const files = draft.files.filter((f) => !RUNTIME_DIRS.test(f.replace(/\\/g, '/')));
  return [
    head,
    reasons.length ? ['Why the gate rejected it:', ...reasons].join('\n') : '',
    tried.length ? ['What was tried:', ...tried].join('\n') : '',
    tail,
    files.length ? `Files involved: ${files.slice(0, FILES_NAMED).join(', ')}.` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** The operations, over a lesson store (the process-wide one unless a test supplies its own). */
export function createMemoryOperations(
  store: () => LessonStore = getLessonStore,
  bus: () => HippocampusService = () => sharedHippocampus
): Record<string, OperationHandler> {
  return {
    /**
     * `{ text, degraded }`: `base` (what earlier steps recalled) followed by what the hippocampal bus finds for `query`. The bus
     * reads its stores at the same time and gives each a time limit, so a slow one is left out (and named in `degraded`) instead
     * of holding the run back. Never throws: with no context the text is just `base`.
     */
    recall_context: async (args: { query?: unknown; base?: unknown; lobes?: unknown; maxChars?: unknown }) => {
      const base = typeof args.base === 'string' ? args.base : '';
      try {
        const asked = listOf(args.lobes).filter((l): l is Lobe => (ALL_LOBES as readonly unknown[]).includes(l));
        const maxChars = Number(args.maxChars) > 0 ? Math.min(Number(args.maxChars), 6000) : CONTEXT_CHARS;
        const ctx = await bus().assembleContext({ text: String(args.query ?? ''), lobes: asked.length > 0 ? asked : CONTEXT_LOBES, limit: CONTEXT_ITEMS });
        const block = bus().formatReference(ctx, maxChars);
        return { text: [base, block].filter(Boolean).join('\n\n'), degraded: ctx.degraded };
      } catch {
        return { text: base, degraded: [] };
      }
    },

    /** `{ lessons, text }`: the workspace's lessons that resemble the query. Empty when there are none or memory is unavailable. */
    recall_lessons: (args: { query?: unknown; limit?: unknown }) => {
      try {
        const query = String(args.query ?? '');
        const limit = Number(args.limit) > 0 ? Math.min(Number(args.limit), 10) : RECALLED;
        const lessons = store().recall(getWorkspaceRoot(), query, limit);
        return { lessons: lessons.map((l) => ({ id: l.id, outcome: l.outcome, title: l.title })), text: formatLessons(lessons) };
      } catch {
        return { lessons: [], text: '' };
      }
    },

    /** `{ recorded }`: stores what the run got wrong (or needed retries to get right). Never throws. */
    record_lesson: (args: { outcome?: unknown; route?: unknown; title?: unknown; attempts?: unknown; files?: unknown }) => {
      try {
        const attempts = listOf(args.attempts) as AttemptRecord[];
        if (attempts.length === 0) return { recorded: false };
        const draft: LessonDraft = {
          outcome: args.outcome === 'failed' ? 'failed' : 'recovered',
          route: String(args.route ?? ''),
          title: String(args.title ?? ''),
          attempts,
          files: listOf(args.files).map(String),
        };
        const lesson = store().record({
          workspace: getWorkspaceRoot(),
          outcome: draft.outcome,
          route: draft.route,
          title: draft.title,
          text: describeLesson(draft),
          files: [...draft.files],
        });
        return lesson ? { recorded: true, id: lesson.id } : { recorded: false };
      } catch {
        return { recorded: false };
      }
    },
  };
}

export const memoryOperations = createMemoryOperations();
