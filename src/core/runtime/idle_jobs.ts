/**
 * What the quiet hours are spent on: turning failed runs into lessons the next run can recall.
 *
 * Two jobs, one per engine, in the order the work flows:
 *   1. `failure-triage` (scout, the small fast model): reads a failed run's error and pulls out what it states: the failing
 *      component, the kind of error, the cause. A small model is enough for extraction, and when it cannot (or the answer is not
 *      JSON) a plain-text reading of the error stands in, so the next step never waits on it.
 *   2. `failure-lessons` (architect, the larger model): from those facts, writes a short lesson for the agents that will meet
 *      the same trouble, and keeps it in the lesson store.
 *
 * Only what the run recorded is used, and a lesson is marked as automatic and unverified, because lessons are shown to agents
 * and a small model's guess must not read as established fact. A provider outage is not a lesson, and neither is a stop.
 */
import { DeepSeekLlm } from '../utils/deepseek_llm.js';
import { isProviderTrouble } from '../board/failures.js';
import type { LessonStore } from '../memory/lessons.js';
import type { RunStat } from '../improvement/store.js';
import { isSelfMaintenanceRun } from '../improvement/self_maintenance.js';
import type { IdleJob } from './idle_work.js';
import { IdleStateStore } from './idle_store.js';
import { yieldForThermals } from '../config/hardware.js';

/** One question to a local model: the answer's text. Throws when `signal` aborts. */
export type LocalModelCall = (system: string, prompt: string, signal: AbortSignal) => Promise<string>;

/**
 * A model call has this long before it is given up on, whatever else it is doing: background work is patient, not endless.
 * A model that thinks aloud can take over a minute for one answer. `PIPELINE_IDLE_CALL_TIMEOUT_MS` changes it.
 */
export const callTimeoutMs = (env: NodeJS.ProcessEnv = process.env): number => {
  const n = Number(env.PIPELINE_IDLE_CALL_TIMEOUT_MS);
  return Number.isInteger(n) && n >= 5000 ? n : 120_000;
};
/** Room for a model that thinks aloud before it answers. */
const MAX_ANSWER_TOKENS = 1024;

export function localModelCall(options: { baseUrl: string; model: string }): LocalModelCall {
  const llm = new DeepSeekLlm({ provider: 'local', model: options.model, baseUrl: options.baseUrl });
  return async (system, prompt, signal) => {
    const request = { contents: [{ role: 'user', parts: [{ text: prompt }] }], config: { systemInstruction: system, temperature: 0.1, maxOutputTokens: MAX_ANSWER_TOKENS } } as any;
    let text = '';
    for await (const response of llm.generateContentAsync(request, false, AbortSignal.any([signal, AbortSignal.timeout(callTimeoutMs())]))) {
      text = (response.content?.parts ?? []).map((p: any) => (p.thought ? '' : (p.text ?? ''))).join('');
    }
    return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  };
}

/** The JSON object in a model's answer, which may hold prose or fences around it, or think aloud first. */
export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const last = text.lastIndexOf('}');
  if (last < 0) return undefined;
  // The longest object that parses: earlier braces may belong to prose, not to the answer
  for (let start = text.indexOf('{'); start >= 0 && start < last; start = text.indexOf('{', start + 1)) {
    try {
      const value = JSON.parse(text.slice(start, last + 1));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // not an object yet: try from the next brace
    }
  }
  return undefined;
}

/** What a failed run's error states. */
export interface Dossier {
  runId: number;
  component: string;
  errorClass: string;
  cause: string;
  /** Whether the small model read it, or the plain-text reading stood in. */
  source: 'scout' | 'text';
}

/** The error as plain text: `"<agent> failed: <message>"` is how the runner words it. */
export function readErrorText(error: string): Pick<Dossier, 'component' | 'errorClass' | 'cause'> {
  const failed = /^\s*([A-Za-z0-9_.-]+) failed:\s*(.*)$/s.exec(error);
  const cause = (failed?.[2] ?? error).trim().slice(0, 240);
  const errorClass = /\b([A-Z][A-Za-z]*Error)\b/.exec(cause)?.[1] ?? (/\btimed? ?out\b/i.test(cause) ? 'Timeout' : 'Unknown');
  return { component: failed?.[1] ?? 'unknown', errorClass, cause };
}

const short = (value: unknown, max: number): string => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export interface FailureJobsOptions {
  /** Recent runs, newest first. */
  runs: () => RunStat[];
  lessons: () => LessonStore;
  /** The small model and the large one. */
  scout: LocalModelCall;
  architect: LocalModelCall;
  /** Runs handled per job run. Default 3 for the scout, 2 for the architect: a unit small enough to be thrown away. */
  scoutBatch?: number;
  architectBatch?: number;
  cooldownMs?: number;
  /** Where the facts and the verdicts are kept, so a restart does not make the models read everything again. Default: in the process. */
  store?: IdleStateStore;
}

/**
 * The small model follows an example far better than an instruction (asked only to "reply with JSON" it answered in prose every
 * time), and double quotes inside its values break the JSON, so the example shows single ones.
 */
export const SCOUT_SYSTEM =
  'You extract facts from an error message and reply with one JSON object and nothing else. ' +
  'Inside values use single quotes, never double quotes. Say only what the message says. Example.\n' +
  'Error message:\nbuilder failed: ReferenceError: foo is not defined at build (src/b.ts:3:1)\n' +
  'Answer:\n{"component":"builder","errorClass":"ReferenceError","cause":"foo is used in src/b.ts but was never defined"}';

export const scoutPrompt = (error: string): string => `Error message:\n${error}\nAnswer:`;

const ARCHITECT_SYSTEM =
  'You write short lessons for software agents from failed runs, so the next agent avoids the same trouble. ' +
  'Reply with one JSON object and nothing else: {"skip": true} when the facts give no advice that would help, otherwise ' +
  '{"title": under 80 characters, "lesson": 30 to 300 characters of advice to the next agent, "files": file paths named in the facts, if any}. ' +
  'State only what the facts support. Do not guess at causes the facts do not give.';

const DOSSIERS = 'postmortem-dossier';
const SETTLED = 'postmortem-settled';

/** The lessons are recalled into agent prompts: say what they are. */
const LESSON_PREFIX = 'Automatic post-mortem (unverified): ';

export function createFailurePostmortemJobs(options: FailureJobsOptions): IdleJob[] {
  const store = options.store ?? new IdleStateStore(':memory:');
  const dossierOf = (id: number) => store.get<Dossier>(DOSSIERS, String(id));
  /** Runs the architect has looked at and kept no lesson for (it saw nothing to teach), so they are not asked about again. */
  const isSettled = (id: number) => store.has(SETTLED, String(id));
  const settle = (id: number) => {
    store.put(SETTLED, String(id), true);
    store.prune(SETTLED, 2000);
  };
  const marker = (run: RunStat) => `[run ${run.id}]`;

  const hasLesson = (run: RunStat): boolean => options.lessons().recent(run.workspace, 200).some((l) => l.title.includes(marker(run)));

  /** Failed runs that taught something and have not been written up. */
  const candidates = (): RunStat[] =>
    options
      .runs()
      // The system's own reflection runs are not about the workspace: a lesson drawn from them is advice about plumbing, recalled into
      // prompts for unrelated work
      .filter((r) => !isSelfMaintenanceRun(r) && r.error && r.status !== 'CANCELLED' && !isProviderTrouble(r.error) && !isSettled(r.id) && !hasLesson(r))
      .slice(0, 30);

  const scout: IdleJob = {
    id: 'failure-triage',
    engine: 'scout',
    cooldownMs: options.cooldownMs ?? 120_000,
    due: () => candidates().some((r) => !dossierOf(r.id)),
    async run({ signal, log }) {
      let done = 0;
      for (const run of candidates().filter((r) => !dossierOf(r.id)).slice(0, options.scoutBatch ?? 3)) {
        if (signal.aborted) break;
        let facts: Pick<Dossier, 'component' | 'errorClass' | 'cause'> & { source: Dossier['source'] } = { ...readErrorText(run.error!), source: 'text' };
        const answer = parseJsonObject(await options.scout(SCOUT_SYSTEM, scoutPrompt(run.error!), signal));
        if (answer && typeof answer.cause === 'string' && answer.cause.trim() && !/^unknown$/i.test(answer.cause.trim())) {
          facts = { component: short(answer.component, 60) || facts.component, errorClass: short(answer.errorClass, 60) || facts.errorClass, cause: short(answer.cause, 240), source: 'scout' };
        }
        store.put(DOSSIERS, String(run.id), { runId: run.id, ...facts });
        store.prune(DOSSIERS, 200);
        done++;
        log(`run ${run.id}: ${facts.errorClass} in ${facts.component} (${facts.source})`);
        await yieldForThermals(signal);
      }
      return `read the errors of ${done} failed run(s)`;
    },
  };

  const architect: IdleJob = {
    id: 'failure-lessons',
    engine: 'architect',
    cooldownMs: options.cooldownMs ?? 120_000,
    due: () => candidates().some((r) => dossierOf(r.id)),
    async run({ signal, log }) {
      let written = 0;
      let skipped = 0;
      for (const run of candidates().filter((r) => dossierOf(r.id)).slice(0, options.architectBatch ?? 2)) {
        if (signal.aborted) break;
        const facts = dossierOf(run.id)!;
        const prompt = [
          `Run: ${short(run.title, 120) || run.initiativeId} (profile ${run.profile}, route ${run.archetype})`,
          `How it ended: ${run.status}${run.attempts ? `, quality gate attempts: ${run.attempts}` : ''}`,
          `Failing component: ${facts.component}`,
          `Kind of error: ${facts.errorClass}`,
          `What went wrong: ${facts.cause}`,
        ].join('\n');
        const answer = parseJsonObject(await options.architect(ARCHITECT_SYSTEM, prompt, signal));
        const lesson = typeof answer?.lesson === 'string' ? short(answer.lesson, 300) : '';
        if (!answer || answer.skip === true || lesson.length < 30) {
          settle(run.id);
          skipped++;
          continue;
        }
        const files = Array.isArray(answer.files) ? answer.files.filter((f): f is string => typeof f === 'string').slice(0, 5) : [];
        const stored = options.lessons().record({
          workspace: run.workspace,
          outcome: 'failed',
          route: run.archetype,
          title: `${marker(run)} ${short(answer.title, 80) || facts.errorClass}`,
          text: `${LESSON_PREFIX}${lesson}`,
          files,
          verified: false,
        });
        // A lesson the store refused (a duplicate, or text it will not keep) is as written up as it will get
        if (!stored) settle(run.id);
        else written++;
        store.delete(DOSSIERS, String(run.id));
        log(`run ${run.id}: ${stored ? 'lesson kept' : 'no lesson kept'}`);
        await yieldForThermals(signal);
      }
      return `${written} lesson(s) written, ${skipped} run(s) with nothing to teach`;
    },
  };

  return [scout, architect];
}
