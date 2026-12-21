/**
 * System Snapshot: everything the assistant can see about the running system, as one budgeted block of text.
 *
 * The local models answering in chat know nothing but what is in their prompt. This reads every store the owner might ask
 * about (board, running work, approvals, goals, schedules, alerts, delegated A2A tasks, run history, lessons, notes,
 * self-improvement proposals, entity vitals, profiles) and renders it as labelled sections.
 *
 * The whole picture does not always fit: a 2B model on a CPU reads ~100 tokens a second and a 1B one has less room still. Each
 * section is therefore built twice, `brief` (always cheap) and `full`, and the sections the question is about are upgraded to
 * `full` first, as far as the model's character budget allows. A question about failures gets the failures in full and the
 * schedules in one line; "what's up" gets a balanced picture.
 *
 * The same sections feed `answerFromSnapshot`, a deterministic reply for when no model answers, so "what is running?" is never
 * met with a canned acknowledgement.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { getEntity } from '../entity/index.js';
import { getBoardService } from '../board/service.js';
import type { BoardTask } from '../board/types.js';
import type { Alerts } from '../board/alerts.js';
import type { Scheduler } from '../scheduler/scheduler.js';
import type { AppDirectory } from '../server/app_directory.js';
import { getA2ARuntime } from '../a2a/state.js';
import { queryA2AEvidence, queryTraceEvidence } from '../telemetry/evidence_query.js';
import { buildHardwarePerformanceProfile, buildPerformanceBreakdown } from '../telemetry/performance_model.js';
import { generateOptimizationRecommendations } from '../telemetry/optimization_advisor.js';
import { runTraceCollector } from '../telemetry/trace_store.js';
import { getVramSnapshot } from '../models/vram_policy.js';
import { getImprovementStore } from '../improvement/store.js';
import { getLessonStore } from '../memory/lessons.js';
import { getNoteStore } from '../assistant/notes.js';
import { getWorkspaceRoot } from '../runtime/index.js';
import { graphifyClientFor } from '../tools/graphify/client.js';
import { PRIMARY_SLM_MODEL, SECONDARY_SLM_MODEL } from '../config/env.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { encodeTable, toonEnabled, type Primitive } from '../utils/toon.js';
import type { SituationModel } from '../presence/situation.js';
import { clampSnapshotBudget } from '../models/vram_policy.js';

export { toonEnabled };

/** The services that have no global accessor; the gateway hands them over when the server attaches them. */
export interface SnapshotSources {
  scheduler?: Pick<Scheduler, 'list'>;
  alerts?: Pick<Alerts, 'recent'>;
  directory?: Pick<AppDirectory, 'names' | 'defaultName' | 'runningInitiatives'>;
  launcher?: { activeRuns(): number };
  /** The live picture of what happened (presence layer): the "Since you last spoke" section. */
  situation?: Pick<SituationModel, 'lines' | 'hasNotableUnseen'>;
  /** The house (Home Assistant), as last heard. Local readers only: see `SnapshotOptions.exclude`. */
  house?: { lines(detail: 'brief' | 'full'): string[] | undefined };
}

let sources: SnapshotSources = {};

/** Registers (merges) the sources the snapshot reads. Pass `undefined` for a key to forget it. */
export function useSnapshotSources(next: SnapshotSources): void {
  sources = { ...sources, ...next };
}

export function resetSnapshotSources(): void {
  sources = {};
}

export type SectionKey =
  | 'overview'
  | 'recent'
  | 'target'
  | 'running'
  | 'approvals'
  | 'queue'
  | 'finished'
  | 'failures'
  | 'goals'
  | 'schedules'
  | 'alerts'
  | 'house'
  | 'delegations'
  | 'traces'
  | 'runs'
  | 'lessons'
  | 'notes'
  | 'proposals'
  | 'memory'
  | 'codebase'
  | 'profiles';

export interface SnapshotSection {
  key: SectionKey;
  title: string;
  /** What goes in the prompt: TOON tables when that is on, prose lines otherwise. */
  body: string;
  /** The same section as prose for a person to read (set only when `body` is TOON). */
  plain?: string;
}

export interface SystemSnapshot {
  /** The prompt block, within the budget. */
  text: string;
  /** The sections that went in, in reading order. */
  sections: SnapshotSection[];
  /** What the question is about (empty: nothing in particular, so a balanced picture). */
  topics: SectionKey[];
}

export interface SnapshotOptions {
  /** The owner's message: decides which sections are given in full. */
  text?: string;
  /** Character budget for the whole block. */
  budgetChars: number;
  /** A board task the message names, always given in full. */
  targetTask?: BoardTask;
  /** The Mnemory / hippocampus slice already assembled for the question. */
  memoryText?: string;
  /** Write lists as TOON tables (one header, a row per item) instead of one prose line per item. Default: `PIPELINE_TOON`. */
  toon?: boolean;
  /**
   * Write the snapshot so that it does not change by itself: no clock line, and times as the clock showed them ("10:31") instead of
   * how long ago ("5m ago"). A prompt that starts with the same text as the last one is not read again by a local model, so the part
   * of the prompt that only changes when the system does must not change with the time. See `chat_prompt.ts`.
   */
  stable?: boolean;
  /** Sections to leave out whatever the question, e.g. the ones that change with every message. */
  exclude?: readonly SectionKey[];
  /** Test seam. */
  now?: () => number;
}

/** What the question is about, section by section. A message can be about several things. */
const TOPIC_PATTERNS: Array<[SectionKey[], RegExp]> = [
  [['recent'], /\b(what'?s new|whats new|anything new|news|did i miss|i missed|miss(?:ed)? anything|since (?:i|we|my|last)|while i was|lately|any updates?|update me|catch me up|what happened|just happened|latest)\b/i],
  [['running', 'approvals', 'queue'], /\b(running|runs?|working|doing|process(?:es|ing)?|current(?:ly)?|right now|happening|going on|active|progress|status|busy|executing|in flight|what'?s up|whats up|what up|sup)\b/i],
  [['finished', 'failures', 'runs'], /\b(done|what did|did (?:you|we|the team) do|finished|completed?|history|recent(?:ly)?|happened|so far|results?|achieved|accomplished|shipped|delivered|outcome|report|summary|summari[sz]e|catch me up|what have)\b/i],
  [['failures', 'alerts', 'runs', 'traces', 'lessons'], /\b(fail(?:ed|ing|ures?)?|errors?|broken|wrong|problems?|issues?|crash(?:ed)?|bugs?|stuck|why)\b/i],
  [['queue', 'approvals'], /\b(to-?do|queue[d]?|backlog|next|pending|waiting|upcoming|planned|scheduled for)\b/i],
  [['approvals'], /\b(approv\w*|gate|sign-?off|reviews?|human|permission|reject\w*)\b/i],
  [['goals'], /\b(goals?|objectives?|milestones?|mission)\b/i],
  [['schedules'], /\b(schedul\w*|cron|recurring|routines?|daily|weekly|hourly|every (?:day|hour|week|night|morning))\b/i],
  [['house'], /\b(house|apartment|flat|doors?|windows?|garage|alarm|locks?|locked|unlocked|lights?|lamps?|thermostat|heating|heater|temperature|humidity|warm|cold|hot|chilly|blinds|shutters|porch|camera|anyone (?:home|in)|who'?s (?:home|in)|at home|home assistant|(?:my|the) home)\b/i],
  [['alerts'], /\b(alerts?|warnings?|incidents?|notifications?|webhook)\b/i],
  [['delegations', 'profiles'], /\b(delegat\w*|a2a|profiles?|teams?|agents?|specialists?|handed|assigned|assignees?|communicat\w*|handoffs?)\b/i],
  [['traces', 'runs'], /\b(traces?|latency|slow|stalls?|ttft|bottlenecks?|diagnos\w*|vram|cache\s*miss|delay\w*|transcrib\w*)\b/i],
  [['lessons'], /\b(lessons?|learn(?:ed|t|ing)?|mistakes?|heuristics?|directives?)\b/i],
  [['notes', 'memory'], /\b(remember|memor(?:y|ies)|notes?|prefer\w*|knows?|recall|told you)\b/i],
  [['proposals', 'runs'], /\b(improv\w*|proposals?|self-?|evolv\w*|upgrade[sd]?|optimi[sz]\w*)\b/i],
  [['overview', 'runs'], /\b(cost|budget|spend|spent|tokens?|energy|metabolism|usage|money|\$)\b/i],
  [['codebase', 'profiles'], /\b(codebase|repo(?:sitory)?|source\s*code|src\/|architecture|modules?|files?|folder|directory|workspace|graphify|code\s*graph|how\s+(?:are\s+you|is\s+this)\s+(?:built|coded|structured|implemented))\b/i],
  [['profiles', 'overview'], /\b(models?|llm|slm|gemma|llama|ollama|lm studio|local)\b/i],
];

/** Reading order, and the order sections win space when nothing in the question separates them. */
const ORDER: SectionKey[] = [
  'overview',
  'recent',
  'target',
  'running',
  'approvals',
  'finished',
  'failures',
  'queue',
  'alerts',
  'house',
  'goals',
  'schedules',
  'delegations',
  'traces',
  'runs',
  'proposals',
  'lessons',
  'notes',
  'memory',
  'codebase',
  'profiles',
];

const TITLES: Record<SectionKey, string> = {
  overview: 'System overview',
  recent: 'Since you last spoke',
  target: 'Task you were asked about',
  running: 'Running now',
  approvals: 'Waiting for your approval',
  queue: 'Queued (To Do / Backlog)',
  finished: 'Recently finished',
  failures: 'Recent failures',
  goals: 'Goals',
  schedules: 'Schedules',
  alerts: 'Alerts',
  house: 'The house',
  delegations: 'Delegated tasks (A2A)',
  traces: 'Execution traces & diagnostics',
  runs: 'Pipeline run history',
  lessons: 'Lessons learned',
  notes: 'Your notes and preferences',
  proposals: 'Self-improvement proposals',
  memory: 'Recalled memory',
  codebase: 'Connected codebase & architecture',
  profiles: 'Profiles and models',
};

/** Topics a question is about; empty when it names nothing in particular. */
export function detectTopics(text: string): SectionKey[] {
  const found = new Set<SectionKey>();
  for (const [keys, pattern] of TOPIC_PATTERNS) if (pattern.test(text)) for (const key of keys) found.add(key);
  return ORDER.filter((key) => found.has(key));
}

const clean = (value: unknown, max: number): string => {
  const text = String(sanitizeLogValue(String(value ?? ''))).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/** Set for the length of one (synchronous) `buildSystemSnapshot` call that asked for a stable snapshot: `ago` then names the time. */
let absoluteTimes = false;

/** A moment as the clock showed it: the time of day for today, with the date for any other day. */
const clockTime = (ms: number, now: number): string => {
  const at = new Date(ms);
  const sameDay = at.toDateString() === new Date(now).toDateString();
  return sameDay
    ? at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
    : at.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
};

const ago = (when: number | string | undefined | null, now: number): string => {
  if (when === undefined || when === null) return '';
  const ms = typeof when === 'number' ? when : Date.parse(when);
  if (!Number.isFinite(ms)) return '';
  if (absoluteTimes) return `at ${clockTime(ms, now)}`;
  const seconds = Math.max(0, Math.round((now - ms) / 1000));
  if (seconds < 90) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
};

const who = (task: BoardTask): string => (task.assignee?.kind === 'agent' ? task.assignee.agentId : 'team');

const taskLine = (task: BoardTask, now: number, withNote = 100): string => {
  const note = task.note && withNote > 0 ? ` — ${clean(task.note, withNote)}` : '';
  return `- [${task.id}] "${clean(task.title, 90)}" (${task.status.toUpperCase()}, ${task.app}, ${who(task)}, ${ago(task.updatedAt, now)})${note}`;
};

type Detail = 'brief' | 'full';

/** A list of items that share their fields. `line` is the prose form of a row, `cells` the same row as table values. */
interface Table {
  name: string;
  /** Prose mode only: the line that introduces the rows. */
  heading?: string;
  /** TOON mode only: a line that follows the table. */
  hint?: string;
  rows: Array<{ line: string; cells: Record<string, Primitive | undefined> }>;
}
type Item = string | Table;
type Builder = (detail: Detail) => Item[] | undefined;

const isTable = (item: Item): item is Table => typeof item !== 'string';
const present = (items: Item[]): Item[] => items.filter((item) => isTable(item) || item !== '');

const asProse = (items: Item[]): string =>
  present(items)
    .flatMap((item) => (isTable(item) ? [...(item.heading ? [item.heading] : []), ...item.rows.map((r) => r.line)] : [item]))
    .join('\n');

const asToon = (items: Item[]): string =>
  present(items)
    .flatMap((item) => {
      if (!isTable(item)) return [item];
      const encoded = encodeTable(item.name, item.rows.map((r) => r.cells), { hoistAfter: 3 });
      return encoded ? [encoded, ...(item.hint ? [item.hint] : [])] : [...(item.heading ? [item.heading] : []), ...item.rows.map((r) => r.line)];
    })
    .join('\n');

/** One legend line for a model that has not met TOON; sent once, and only when a table is in the prompt. */
export const TOON_LEGEND = 'Tables: `name[n]{columns}:` then one comma-separated row per item.';

const tableOf = (name: string, rows: Table['rows'], extra: Pick<Table, 'heading' | 'hint'> = {}): Item[] => (rows.length ? [{ name, rows, ...extra }] : []);

import { describeConnectedCodebase as describeCodebase } from './snapshot_codebase.js';

const describeConnectedCodebase = (root: string, detail: 'brief' | 'full', now: number) =>
  describeCodebase(root, detail, now, clean);

/** Runs one reader; a store that is down or not set up is left out of the picture, never an error. */
const guarded = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch {
    return undefined;
  }
};

function buildBuilders(options: SnapshotOptions, now: number, topics: readonly SectionKey[]): Record<SectionKey, Builder> {
  const board = getBoardService();
  const snap = guarded(() => board?.snapshot());
  const tasks: BoardTask[] = snap?.tasks ?? [];
  const byStatus = (...statuses: BoardTask['status'][]) => tasks.filter((t) => statuses.includes(t.status));
  const finishedAt = (t: BoardTask) => Date.parse(t.finishedAt ?? t.updatedAt) || 0;
  const cap = (detail: Detail, brief: number, full: number) => (detail === 'full' ? full : brief);

  return {
    overview: () => {
      // A stable snapshot has no clock line: the time goes with the question (see chat_prompt.ts), not into the part that is reused
      const stable = Boolean(options.stable);
      const lines: string[] = stable ? [] : [`Now: ${new Date(now).toLocaleString()}`];
      const vitals = guarded(() => getEntity().getVitals());
      if (vitals) {
        const focus = vitals.currentFocus?.title ? `working on "${clean(vitals.currentFocus.title, 80)}"${vitals.currentFocus.taskId ? ` [${vitals.currentFocus.taskId}]` : ''}` : 'idle and vigilant';
        lines.push(`Assistant state: ${vitals.state} (${clean(vitals.stateReason, 100)}), ${focus}.`);
        // The exact spend, energy %, pass rate and failure count drift by a few cents / a point every few seconds on an always-on
        // agent. In the REUSED prefix (stable) that would change a byte every turn and cost a full cold prompt-eval on a CPU, so the
        // stable base keeps only the discrete on/off and health word; the live numbers ride the per-turn snapshot (see chat_prompt.ts).
        if (stable) {
          lines.push(
            vitals.metabolism.frontierEnabled
              ? 'Frontier models are on.'
              : 'Frontier models are off: only the local models are in use (no spend).'
          );
          lines.push(`Health: ${vitals.coherence.healthStatus}.`);
        } else {
          lines.push(
            vitals.metabolism.frontierEnabled
              ? `Frontier energy ${vitals.metabolism.energyPercent}% ($${vitals.metabolism.spentTodayUsd} of $${vitals.metabolism.dailyBudgetUsd} today).`
              : 'Frontier models are off: only the local models are in use (no spend).'
          );
          lines.push(`Health: ${vitals.coherence.healthStatus}, quality-gate pass rate ${vitals.coherence.qualityGatePassRate}%, ${vitals.coherence.unresolvedTraumas} consecutive recent failure(s).`);
        }
      }
      if (snap) {
        // Board counts move as background tasks finish; kept out of the reused prefix for the same reason (the per-turn snapshot and
        // the data-first answer still carry them in full).
        if (!stable) {
          const counts: Record<string, number> = { backlog: 0, todo: 0, running: 0, awaiting_approval: 0, done: 0, failed: 0 };
          for (const t of tasks) counts[t.status] = (counts[t.status] ?? 0) + 1;
          lines.push(
            `Board: ${counts.running} running, ${counts.awaiting_approval} awaiting approval, ${counts.todo} to do, ${counts.backlog} backlog, ${counts.done} done, ${counts.failed} failed (${tasks.length} tasks in all).`
          );
        }
        const settings = guarded(() => board?.settings());
        if (settings) lines.push(`Autopilot is ${settings.autopilotEnabled ? 'ON' : 'OFF'}; governance ${settings.governanceMode ?? 'dual'}; daily budget $${settings.dailyBudgetUsd}.`);
      } else {
        lines.push('The task board is not available.');
      }
      const active = guarded(() => sources.launcher?.activeRuns());
      if (!stable && active !== undefined) lines.push(`Active pipeline runs: ${active}.`);
      return lines;
    },

    recent: (detail) => guarded(() => sources.situation?.lines(detail, options.stable)),

    target: () => {
      const t = options.targetTask;
      if (!t) return undefined;
      return [
        `[${t.id}] "${clean(t.title, 120)}" — ${t.status.toUpperCase()}, app ${t.app}, assignee ${who(t)}, created ${ago(t.createdAt, now)}, updated ${ago(t.updatedAt, now)}`,
        t.description ? `Description: ${clean(t.description, 500)}` : '',
        t.note ? `Outcome: ${clean(t.note, 400)}` : '',
        t.result?.summary ? `Summary: ${clean(t.result.summary, 700)}` : '',
        t.result?.qualityGate ? `Quality gate: ${t.result.qualityGate.passed ? 'PASSED' : 'FAILED'}` : '',
        t.result?.mutatedFiles?.length ? `Files changed (${t.result.mutatedFiles.length}): ${t.result.mutatedFiles.slice(0, 12).join(', ')}` : '',
        t.result?.steps?.length ? `Steps: ${t.result.steps.slice(0, 10).map((s) => `${s.name}=${s.status}`).join('; ')}` : '',
        t.artifactIds?.length ? `Artifacts: ${t.artifactIds.join(', ')}` : '',
        t.totalTokens ? `Usage: ${t.totalTokens.toLocaleString()} tokens ($${(t.costUsd || 0).toFixed(4)})` : '',
      ].filter(Boolean);
    },

    running: (detail) => {
      const items: Item[] = tableOf(
        'running',
        byStatus('running')
          .slice(0, cap(detail, 4, 12))
          .map((t) => ({
            line:
              detail === 'full'
                ? `- [${t.id}] "${clean(t.title, 100)}" — app ${t.app}, ${who(t)}, started ${ago(t.startedAt ?? t.updatedAt, now)}; ${clean(t.description, 140)}`
                : `- [${t.id}] "${clean(t.title, 70)}" (${who(t)}, started ${ago(t.startedAt ?? t.updatedAt, now)})`,
            cells: { id: t.id, title: clean(t.title, detail === 'full' ? 100 : 70), app: detail === 'full' ? t.app : undefined, by: who(t), started: ago(t.startedAt ?? t.updatedAt, now), what: detail === 'full' ? clean(t.description, 140) : undefined },
          }))
      );
      const ids = new Set(tasks.map((t) => t.id));
      const inits = (guarded(() => sources.directory?.runningInitiatives?.()) ?? []).filter((i) => !ids.has(i.initiativeId)).slice(0, cap(detail, 3, 8));
      items.push(
        ...tableOf(
          'initiatives',
          inits.map((i) => ({
            line: `- initiative ${i.initiativeId} "${clean(i.title, 80)}" in profile ${i.app} (not a board task)`,
            cells: { id: i.initiativeId, title: clean(i.title, 80), profile: i.app },
          })),
          { hint: 'These initiatives are not board tasks.' }
        )
      );
      return items.length ? items : ['Nothing is running right now.'];
    },

    approvals: (detail) => {
      const list = byStatus('awaiting_approval');
      if (!list.length) return ['Nothing is waiting for approval.'];
      return tableOf(
        'approvals',
        list.slice(0, cap(detail, 4, 10)).map((t) => ({
          line: `${taskLine(t, now, detail === 'full' ? 160 : 60)} — reply /approve ${t.id} or /reject ${t.id}`,
          cells: { id: t.id, title: clean(t.title, 90), app: t.app, by: who(t), updated: ago(t.updatedAt, now), note: clean(t.note, detail === 'full' ? 160 : 60) },
        })),
        { hint: 'To decide one, reply /approve <id> or /reject <id>.' }
      );
    },

    queue: (detail) => {
      const todo = byStatus('todo');
      const backlog = byStatus('backlog');
      const rows = (list: BoardTask[], n: number) =>
        list.slice(0, n).map((t) => ({ line: taskLine(t, now, 0), cells: { id: t.id, title: clean(t.title, 90), app: t.app, by: who(t), updated: ago(t.updatedAt, now) } }));
      const items: Item[] = [
        ...tableOf('todo', rows(todo, cap(detail, 4, 12)), { heading: `To Do (${todo.length}):` }),
        ...tableOf('backlog', rows(backlog, cap(detail, 3, 10)), { heading: `Backlog (${backlog.length}):` }),
      ];
      return items.length ? items : ['Nothing is queued.'];
    },

    finished: (detail) => {
      const list = byStatus('done').sort((a, b) => finishedAt(b) - finishedAt(a));
      if (!list.length) return ['No task has finished yet.'];
      return tableOf(
        'finished',
        list.slice(0, cap(detail, 4, 12)).map((t) => {
          const head = taskLine(t, now, detail === 'full' ? 0 : 90);
          const extras =
            detail === 'full'
              ? [
                  t.result?.summary ? `summary: ${clean(t.result.summary, 260)}` : t.note ? `outcome: ${clean(t.note, 200)}` : '',
                  t.result?.qualityGate ? `gate ${t.result.qualityGate.passed ? 'passed' : 'failed'}` : '',
                  t.result?.mutatedFiles?.length ? `${t.result.mutatedFiles.length} file(s) changed` : '',
                ].filter(Boolean)
              : [];
          return {
            line: extras.length ? `${head}\n  ${extras.join('; ')}` : head,
            cells: {
              id: t.id,
              title: clean(t.title, 90),
              app: t.app,
              by: who(t),
              updated: ago(t.updatedAt, now),
              outcome: detail === 'full' ? clean(t.result?.summary || t.note, t.result?.summary ? 260 : 200) : clean(t.note, 90),
              gate: detail === 'full' && t.result?.qualityGate ? (t.result.qualityGate.passed ? 'passed' : 'failed') : undefined,
              files: detail === 'full' ? t.result?.mutatedFiles?.length : undefined,
            },
          };
        })
      );
    },

    failures: (detail) => {
      const list = byStatus('failed').sort((a, b) => finishedAt(b) - finishedAt(a));
      if (!list.length) return ['No failed tasks.'];
      return tableOf(
        'failed',
        list.slice(0, cap(detail, 3, 8)).map((t) => ({
          line: taskLine(t, now, detail === 'full' ? 260 : 100),
          cells: { id: t.id, title: clean(t.title, 90), app: t.app, by: who(t), updated: ago(t.updatedAt, now), reason: clean(t.note, detail === 'full' ? 260 : 100) },
        }))
      );
    },

    goals: (detail) => {
      const goals = snap?.goals ?? [];
      if (!goals.length) return ['No goals are set.'];
      return tableOf(
        'goals',
        goals.slice(0, cap(detail, 3, 8)).map((g) => {
          const base = `- [${g.id}] "${clean(g.title, 80)}" (${g.status.toUpperCase()}) ${g.open} open / ${g.done} done / ${g.failed} failed, $${g.spentUsd.toFixed(2)} of $${g.budgetUsd}`;
          return {
            line: detail === 'full' && (g.progress || g.statusNote) ? `${base}; ${clean(g.progress || g.statusNote, 220)}` : base,
            cells: {
              id: g.id,
              title: clean(g.title, 80),
              status: g.status,
              open: g.open,
              done: g.done,
              failed: g.failed,
              spentUsd: Number(g.spentUsd.toFixed(2)),
              budgetUsd: g.budgetUsd,
              progress: detail === 'full' ? clean(g.progress || g.statusNote, 220) : undefined,
            },
          };
        })
      );
    },

    schedules: (detail) => {
      const list = guarded(() => sources.scheduler?.list()) ?? [];
      if (!list.length) return ['No schedules are configured.'];
      return tableOf(
        'schedules',
        list.slice(0, cap(detail, 4, 12)).map((s) => {
          const base = `- [${s.id}] ${clean(s.name, 60)} — ${s.when}, ${s.enabled ? 'enabled' : 'disabled'}, next ${s.nextRunAt ?? 'never'}`;
          const full = detail === 'full';
          return {
            line: full ? `${base}, last ${s.lastStatus ?? 'never run'}${s.lastRunAt ? ` (${ago(s.lastRunAt, now)})` : ''}, ${s.runCount} run(s), ${s.failures} failure(s)${s.lastError ? `, error: ${clean(s.lastError, 120)}` : ''}` : base,
            cells: {
              id: s.id,
              name: clean(s.name, 60),
              when: s.when,
              enabled: s.enabled,
              next: s.nextRunAt ?? 'never',
              last: full ? `${s.lastStatus ?? 'never run'}${s.lastRunAt ? ` (${ago(s.lastRunAt, now)})` : ''}` : undefined,
              runs: full ? s.runCount : undefined,
              failures: full ? s.failures : undefined,
              error: full && s.lastError ? clean(s.lastError, 120) : undefined,
            },
          };
        })
      );
    },

    alerts: (detail) => {
      const list = (guarded(() => sources.alerts?.recent()) ?? []).slice().sort((a, b) => b.at - a.at);
      if (!list.length) return ['No alerts have been raised.'];
      const open = list.filter((a) => a.resolvedAt === null);
      const shown = (detail === 'full' ? list : open.length ? open : list).slice(0, cap(detail, 3, 10));
      return [
        `${open.length} unresolved alert(s).`,
        ...tableOf(
          'alerts',
          shown.map((a) => ({
            line: `- [${a.severity.toUpperCase()}] ${clean(a.title, 90)}${a.detail && detail === 'full' ? `: ${clean(a.detail, 160)}` : ''} (${ago(a.at, now)}${a.resolvedAt === null ? '' : ', resolved'})`,
            cells: { severity: a.severity, title: clean(a.title, 90), detail: detail === 'full' ? clean(a.detail, 160) : undefined, age: ago(a.at, now), resolved: a.resolvedAt === null ? undefined : true },
          }))
        ),
      ];
    },

    house: (detail) => guarded(() => sources.house?.lines(detail)),

    delegations: (detail) => {
      const evidence = guarded(() => queryA2AEvidence({ limit: cap(detail, 4, 12) }));
      if (!evidence?.available) return undefined;
      const runtime = getA2ARuntime();
      const open = guarded(() => runtime?.ledger.open()) ?? [];
      const edges = evidence.edges.slice(0, cap(detail, 4, 12));
      if (!open.length && !edges.length) return ['No A2A delegations or communication events are recorded.'];
      return [
        open.length ? `${open.length} delegated task(s) still open.` : 'No delegated task is open.',
        ...tableOf(
          'delegations',
          edges.map((e) => {
            const completion =
              e.kind === 'handoff'
                ? e.hasCompletion
                  ? e.outcome.toUpperCase()
                  : `${e.outcome.toUpperCase()}, no completion recorded`
                : e.outcome.toUpperCase();
            const extra =
              detail === 'full'
                ? e.errorMessage
                  ? `; error: ${clean(e.errorMessage, 120)}`
                  : e.replySummary
                    ? `; reply: ${clean(e.replySummary, 120)}`
                    : e.reason
                      ? `; ${clean(e.reason, 120)}`
                      : ''
                : '';
            const idPart = e.taskId ? `${e.taskId} ` : '';
            return {
              line: `- ${idPart}${e.sender} → ${e.recipient} (${e.kind}): ${completion}${extra} [${e.traceId.slice(0, 8)}], ${ago(e.at, now)}`,
              cells: {
                task: e.taskId,
                from: e.sender,
                to: e.recipient,
                kind: e.kind,
                outcome: e.hasCompletion ? e.outcome : `${e.outcome} (no completion)`,
                trace: e.traceId.slice(0, 8),
                updated: ago(e.at, now),
                detail: detail === 'full' ? clean(e.errorMessage ?? e.replySummary ?? e.reason ?? '', 120) || undefined : undefined,
              },
            };
          })
        ),
      ];
    },

    traces: (detail) => {
      const items = guarded(() => queryTraceEvidence({ limit: cap(detail, 3, 8) })) ?? [];
      if (!items.length) return undefined;
      const vram = guarded(() => getVramSnapshot());
      const rawTraces = guarded(() => runTraceCollector.listTraces(detail === 'full' ? 20 : 5)) ?? [];
      const rows = tableOf(
        'traces',
        items.map((t) => {
          const dur = t.durationMs !== undefined ? `${Math.round(t.durationMs / 1000)}s` : 'running';
          const failed = t.failedSpans.length > 0 ? `; failed spans: ${t.failedSpans.slice(0, 3).map((s) => s.name).join(', ')}` : '';
          const diag = detail === 'full' || t.diagnostic.signature !== 'ok' ? `; diag=${t.diagnostic.signature} (${clean(t.diagnostic.reason, 110)})` : '';
          const receiptNote = detail === 'full' && t.receipts.length > 0 ? `; ${t.receipts.length} receipt(s)` : '';
          return {
            line: `- [${t.traceId.slice(0, 8)}] ${t.profile} (${t.initiativeId}): ${t.status}, ${dur}${failed}${diag}${receiptNote}, ${ago(t.startedAt, now)}`,
            cells: {
              trace: t.traceId.slice(0, 8),
              profile: t.profile,
              status: t.status,
              dur,
              diag: t.diagnostic.signature,
              failedSpans: t.failedSpans.length > 0 ? t.failedSpans.slice(0, 3).map((s) => s.name).join(',') : undefined,
              age: ago(t.startedAt, now),
            },
          };
        })
      );
      if (detail === 'full' && rawTraces.length > 0) {
        const latest = guarded(() => buildPerformanceBreakdown(rawTraces[0]!, { vram }));
        const hwProfile = guarded(() => buildHardwarePerformanceProfile(rawTraces, { vram }));
        if (latest) rows.push(latest.summary);
        if (hwProfile && hwProfile.sampleCount >= 2) {
          rows.push(
            `Perf profile (n=${hwProfile.sampleCount}): total p50=${Math.round(hwProfile.totalDuration.p50Ms / 1000)}s p95=${Math.round(hwProfile.totalDuration.p95Ms / 1000)}s; contention=${hwProfile.contentionRatePct}%${hwProfile.missingSignals.length ? ` [missing: ${hwProfile.missingSignals.join(', ')}]` : ''}.`
          );
          const advice = guarded(() => generateOptimizationRecommendations(hwProfile));
          if (advice && advice.recommendations.length > 0) {
            const top = advice.recommendations[0]!;
            rows.push(
              `Advisor (approval required, autoApply=false): ${top.title} — ${clean(top.evidence, 120)} (conf=${top.confidence}).`
            );
          }
        }
      }
      return rows;
    },

    runs: (detail) => {
      const list = guarded(() => getImprovementStore().recentRunsAll(cap(detail, 4, 12))) ?? [];
      if (!list.length) return ['No pipeline runs are recorded.'];
      return tableOf(
        'runs',
        list.map((r) => {
          const base = `- #${r.id} ${r.profile}: "${clean(r.title ?? r.archetype, 70)}" — ${r.status}${r.gatePassed === undefined ? '' : r.gatePassed ? ', gate passed' : ', gate failed'}, ${Math.round(r.durationMs / 1000)}s, ${ago(r.createdAt, now)}`;
          return {
            line: detail === 'full' && r.error ? `${base}; error: ${clean(r.error, 140)}` : base,
            cells: {
              id: r.id,
              profile: r.profile,
              title: clean(r.title ?? r.archetype, 70),
              status: r.status,
              gate: r.gatePassed === undefined ? undefined : r.gatePassed ? 'passed' : 'failed',
              secs: Math.round(r.durationMs / 1000),
              age: ago(r.createdAt, now),
              error: detail === 'full' ? clean(r.error, 140) : undefined,
            },
          };
        })
      );
    },

    lessons: (detail) => {
      const list = guarded(() => getLessonStore().recent(getWorkspaceRoot(), cap(detail, 3, 8))) ?? [];
      if (!list.length) return ['No lessons are recorded.'];
      return tableOf(
        'lessons',
        list.map((l) => ({
          line: `- [${l.outcome.toUpperCase()}] ${clean(l.title, 80)}${detail === 'full' ? `: ${clean(l.text, 220)}` : ''}`,
          cells: { outcome: l.outcome, title: clean(l.title, 80), text: detail === 'full' ? clean(l.text, 220) : undefined },
        }))
      );
    },

    notes: (detail) => {
      const list = guarded(() => getNoteStore().list({ limit: cap(detail, 4, 12) })) ?? [];
      if (!list.length) return ['No notes are saved.'];
      const seen = new Set<string>();
      const rows: Table['rows'] = [];
      for (const n of list) {
        const key = clean(n.title, 60).replace(/\d{9,}/g, '');
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push({
          line: `- ${clean(n.title, 70)}${detail === 'full' ? `: ${clean(n.body, 160)}` : ''}`,
          cells: { title: clean(n.title, 70), body: detail === 'full' ? clean(n.body, 160) : undefined },
        });
      }
      return tableOf('notes', rows);
    },

    proposals: (detail) => {
      const list = guarded(() => getImprovementStore().listProposals({ status: 'pending', limit: cap(detail, 3, 8) })) ?? [];
      if (!list.length) return ['No self-improvement proposal is waiting for review.'];
      return tableOf(
        'proposals',
        list.map((p) => ({
          line: `- #${p.id} level ${p.level} on ${p.profile} ${p.target}${detail === 'full' ? `: ${clean(p.rationale, 180)}` : ''}`,
          cells: { id: p.id, level: p.level, profile: p.profile, target: p.target, why: detail === 'full' ? clean(p.rationale, 180) : undefined },
        }))
      );
    },

    memory: (detail) => {
      const text = options.memoryText?.trim();
      if (!text) return undefined;
      const max = detail === 'full' ? 2400 : 500;
      return [text.length > max ? `${text.slice(0, max)}…` : text];
    },

    codebase: (detail) => {
      if (options.budgetChars < 4000 && topics.length > 0 && !topics.includes('codebase')) return undefined;
      return describeConnectedCodebase(getWorkspaceRoot(), detail, now);
    },

    profiles: (detail) => {
      const names = guarded(() => sources.directory?.names()) ?? [];
      const primaryUrl = process.env.PRIMARY_SLM_BASE_URL || '';
      const primaryBackend = /:11434\b|ollama/i.test(primaryUrl) ? 'Ollama' : 'LM Studio';
      const lines = [
        `Local models: ${process.env.PRIMARY_SLM_MODEL || PRIMARY_SLM_MODEL} (primary, ${primaryBackend}) and ${process.env.SECONDARY_SLM_MODEL || SECONDARY_SLM_MODEL} (secondary, Ollama).`,
        `Workspace: ${getWorkspaceRoot()}.`,
      ];
      if (names.length) lines.push(`Profiles: ${names.join(', ')}${guarded(() => sources.directory?.defaultName()) ? ` (default: ${sources.directory?.defaultName()})` : ''}.`);
      if (detail === 'full') {
        const agents = guarded(() => getBoardService()?.snapshot().tasks.length);
        if (agents !== undefined) lines.push(`Tasks ever created on this board: ${agents}.`);
      }
      return lines;
    },
  };
}

/** How strongly a section claims space: `target` is what was asked about by name, `overview` the frame for everything else. */
function relevanceOf(key: SectionKey, topicRank: number): number {
  if (key === 'target') return 1000;
  if (key === 'overview') return 900;
  if (topicRank >= 0) return 500 - topicRank;
  // Something worth telling that happened since the owner last spoke goes in front even when the question is about something else
  return key === 'recent' && guarded(() => sources.situation?.hasNotableUnseen()) === true ? 450 : 0;
}

/**
 * Reads the system and renders it within `budgetChars`. The sections the question is about are given in full first; the rest are
 * kept to a line or two. Overview is always present, and what does not fit is dropped from the least relevant end.
 */
export function buildSystemSnapshot(options: SnapshotOptions): SystemSnapshot {
  const before = absoluteTimes;
  absoluteTimes = options.stable === true;
  try {
    return buildSnapshot(options);
  } finally {
    absoluteTimes = before;
  }
}

function buildSnapshot(options: SnapshotOptions): SystemSnapshot {
  const now = (options.now ?? Date.now)();
  const topics = detectTopics(options.text ?? '');
  const builders = buildBuilders(options, now, topics);
  const toon = options.toon ?? toonEnabled();
  /** A section is written as tables only where that is shorter than its prose: a short list loses to its own header. */
  const render = (items: Item[], prose: string): string => {
    if (!toon) return prose;
    const tables = asToon(items);
    return tables.length < prose.length ? tables : prose;
  };

  interface Candidate {
    key: SectionKey;
    brief: string;
    full: string;
    /** The same two, as prose (for the reply made without a model). */
    briefPlain: string;
    fullPlain: string;
    /** Whether either size is written as tables, which is when the legend is needed. */
    tabular: boolean;
    relevance: number;
  }
  const candidates: Candidate[] = [];
  for (const key of ORDER) {
    if (options.exclude?.includes(key)) continue;
    const brief = guarded(() => builders[key]('brief'));
    if (!brief || present(brief).length === 0) continue;
    const full = guarded(() => builders[key]('full')) ?? brief;
    const relevance = relevanceOf(key, topics.indexOf(key));
    const [briefPlain, fullPlain] = [asProse(brief), asProse(full)];
    const [briefText, fullText] = [render(brief, briefPlain), render(full, fullPlain)];
    candidates.push({ key, brief: briefText, full: fullText, briefPlain, fullPlain, tabular: briefText !== briefPlain || fullText !== fullPlain, relevance });
  }

  const headerCost = (key: SectionKey) => TITLES[key].length + 5;
  const chosen = new Map<SectionKey, 'brief' | 'full'>();
  // The legend is paid for up front when a table could end up in the prompt, and left out if none does
  let used = toon && candidates.some((c) => c.tabular) ? TOON_LEGEND.length + 2 : 0;
  // 1. A line or two of everything, most relevant first (ties: the reading order), until the budget is spent
  for (const c of [...candidates].sort((a, b) => b.relevance - a.relevance)) {
    const cost = c.brief.length + headerCost(c.key);
    if (used + cost > options.budgetChars && c.key !== 'overview') continue;
    chosen.set(c.key, 'brief');
    used += cost;
  }
  // 2. Then the relevant sections in full, and after them whatever else still fits, most relevant first
  for (const c of [...candidates].sort((a, b) => b.relevance - a.relevance)) {
    if (!chosen.has(c.key) || c.full === c.brief) continue;
    const extra = c.full.length - c.brief.length;
    if (used + extra > options.budgetChars) continue;
    chosen.set(c.key, 'full');
    used += extra;
  }

  const sections: SnapshotSection[] = candidates
    .filter((c) => chosen.has(c.key))
    .map((c) => {
      const full = chosen.get(c.key) === 'full';
      const body = full ? c.full : c.brief;
      const plain = full ? c.fullPlain : c.briefPlain;
      return { key: c.key, title: TITLES[c.key], body, ...(toon && plain !== body ? { plain } : {}) };
    });

  // TOON has to pay for its legend: if the tables saved less than that, the prose snapshot is the better one
  const saved = sections.reduce((sum, s) => sum + (s.plain === undefined ? 0 : s.plain.length - s.body.length), 0);
  if (toon && sections.some((s) => s.plain !== undefined) && saved <= TOON_LEGEND.length + 2) return buildSystemSnapshot({ ...options, toon: false });

  let text = sections.map((s) => `## ${s.title}\n${s.body}`).join('\n\n');
  if (toon && sections.some((s) => s.plain !== undefined)) text = `${TOON_LEGEND}\n\n${text}`;
  if (text.length > options.budgetChars) text = `${text.slice(0, options.budgetChars - 1)}…`;
  return { text, sections, topics };
}

/** Character budgets by reader: what each local model can read in a sensible time. */
export function snapshotBudget(reader: 'primary' | 'secondary' | 'frontier' | 'voice', env: NodeJS.ProcessEnv = process.env): number {
  const pick = (name: string, fallback: number) => {
    const n = Number(env[name]);
    return Number.isFinite(n) && n >= 1000 ? Math.floor(n) : fallback;
  };
  if (reader === 'frontier') return pick('PIPELINE_CHAT_CONTEXT_CHARS_FRONTIER', 40_000);
  // Spoken: the small model reads the whole prompt before its first word (~80 tokens/s on this CPU), so a voice turn gets a short one
  const raw =
    reader === 'voice'
      ? pick('PIPELINE_CHAT_CONTEXT_CHARS_VOICE', 1_500)
      : reader === 'secondary'
        ? pick('PIPELINE_CHAT_CONTEXT_CHARS_SECONDARY', 4_500)
        : pick('PIPELINE_CHAT_CONTEXT_CHARS', 12_000);
  return clampSnapshotBudget(raw, reader, env);
}

/**
 * A reply made from the snapshot alone, for when no model answered. Gives the sections the question is about (or a balanced
 * picture when it names nothing), as plain text. Returns undefined when the snapshot holds nothing worth saying.
 */
export function answerFromSnapshot(snapshot: SystemSnapshot, options: { spoken?: boolean } = {}): string | undefined {
  // Said aloud, only what was asked about: no preface, no overview, and no clock line
  if (options.spoken && snapshot.topics.length > 0) {
    // A question about "failures" also touches alerts, runs and lessons: the first two are what a voice can usefully say
    const asked = snapshot.sections.filter((s) => snapshot.topics.includes(s.key) && s.key !== 'overview' && s.key !== 'target').slice(0, 2);
    if (asked.length > 0) return asked.map((s) => s.plain ?? s.body).join('\n');
  }
  const wanted = snapshot.topics.length ? new Set<SectionKey>(snapshot.topics) : new Set<SectionKey>(['overview', 'recent', 'running', 'approvals', 'finished', 'queue']);
  wanted.add('overview');
  wanted.add('target');
  const parts = snapshot.sections.filter((s) => wanted.has(s.key));
  if (parts.length === 0) return undefined;
  return ['Here is what I can see right now:', '', ...parts.map((s) => `${s.title}\n${s.plain ?? s.body}`)].join('\n\n');
}
