/**
 * What the situation model makes of an event: how much the owner would want to hear of it (salience, 0..1), one line a person can
 * read, and what it is about. One small function per kind of event, so adding a kind to the bus is one entry in each table (the
 * compiler insists on it).
 */
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import type { Happening } from './bus.js';

type Kind = Happening['kind'];
type Of<K extends Kind> = Extract<Happening, { kind: K }>;
type Table<T, Extra extends unknown[] = []> = { [K in Kind]: (event: Of<K>, ...extra: Extra) => T };

const clean = (value: unknown, max: number): string => {
  const text = String(sanitizeLogValue(String(value ?? ''))).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const SUCCESS = 'EXECUTED_SUCCESSFULLY';
const isSuspended = (status: string) => /^(SUSPENDED|AWAITING)/.test(status);

// ---------------------------------------------------------------------------------------------------------------------------------
// Salience
// ---------------------------------------------------------------------------------------------------------------------------------

const taskSalience = (e: Of<'task.settled'>): number => {
  switch (e.outcome) {
    case 'suspended':
      return 0.9;
    case 'failed':
      // A provider outage on work Autopilot started is put back in To Do by itself: worth a line, not an interruption
      return e.transient && e.trigger === 'autopilot' ? 0.3 : 0.8;
    case 'completed':
      return e.trigger === 'human' ? 0.7 : 0.5;
    default:
      // rejected and cancelled are things a person just did
      return 0.2;
  }
};

const runSalience = (e: Of<'run.finished'>, isBoardTask: (id: string) => boolean): number => {
  // The board's own event speaks for a run that is a board task
  if (isBoardTask(e.initiativeId)) return 0.1;
  if (isSuspended(e.status)) return 0.85;
  if (e.status === SUCCESS) return 0.45;
  return e.status === 'CANCELLED' ? 0.2 : 0.7;
};

const scheduleSalience = (e: Of<'schedule.event'>): number => {
  // The run itself is announced by `run.finished`; a schedule switching itself off is the news here
  if (e.disabled) return 0.8;
  const byState = { missed: 0.5, failed: 0.3, fired: 0, completed: 0.2, cancelled: 0.2, skipped: 0.2 } as const;
  return byState[e.state];
};

const SALIENCE: Table<number, [(id: string) => boolean]> = {
  'alert.raised': (e) => (e.severity === 'critical' ? 1 : e.severity === 'warning' ? 0.75 : 0.4),
  'task.settled': taskSalience,
  'run.finished': runSalience,
  'graph.refreshed': () => 0.05,
  'graph.refresh_failed': () => 0.3,
  'schedule.event': scheduleSalience,
  'routine.settled': (e) => (e.ok ? 0.1 : 0.3),
  // A background task's end already reaches the owner as an alert; here it only fills in the picture
  'a2a.task': (e) => (e.state === 'queued' || e.state === 'running' ? 0 : e.state === 'cancelled' ? 0.2 : 0.3),
  // Chatter: on the bus for those who want it, no part of the picture
  'run.event': () => 0,
  'workspace.changed': () => 0,
  // Routine updates stay in "Since you last spoke" (0.3); high/critical security or trust deltas surface a compact risk notice (0.62)
  'codebase.updated': (e) => (e.riskTier === 'critical' || e.riskTier === 'high' ? 0.62 : 0.3),
  // Held for the owner: the thing they can settle with a word
  'trust.ask': () => 0.9,
  'trust.auto': () => 0.5,
  'trust.proposal': () => 0.35,
  // A door or an alarm changing is news; the rest of the house is chatter
  // An alarm going off is an emergency; a door or lock changing is news; anything else the owner chose to watch is a notice
  'home.alert': (e) => (e.to === 'triggered' ? 1 : e.class === 'critical' ? 0.85 : 0.7),
  'home.state': () => 0,
  // Not watching the house is a warning (it waits for the morning in quiet hours); having it back is a relief worth a line
  'home.link': (e) => (e.up ? 0.55 : 0.8),
  'home.result': (e) => (e.ok ? 0.3 : 0.8),
  'slm.model_state': () => 0,
  'slm.dispatch': () => 0,
  'job.queued': () => 0.1,
  'job.needs_input': () => 0.85,
  'job.completed': () => 0.6,
  'job.failed': () => 0.8,
};

/** How much the owner would want to know about an event. The order matters more than the numbers. */
export function salienceOf(event: Happening, isBoardTask: (id: string) => boolean = () => false): number {
  return (SALIENCE[event.kind] as (e: Happening, isBoardTask: (id: string) => boolean) => number)(event, isBoardTask);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// One line
// ---------------------------------------------------------------------------------------------------------------------------------

const taskLine = (e: Of<'task.settled'>): string => {
  const title = `"${clean(e.title, 90)}" [${e.taskId}]`;
  const note = e.note ? `: ${clean(e.note, 140)}` : '';
  switch (e.outcome) {
    case 'suspended':
      return `${title} is waiting for your approval (${e.app}). Reply /approve ${e.taskId} or /reject ${e.taskId}, or just say "approve" if it is the only one waiting.`;
    case 'completed':
      return `${title} finished (${e.app})${note}`;
    case 'failed':
      return e.transient ? `${title} hit a model-provider problem${e.trigger === 'autopilot' ? ' and will be retried' : ''}${note}` : `${title} failed (${e.app})${note}`;
    case 'rejected':
      return `${title} was rejected at the gate`;
    case 'cancelled':
      return `${title} was stopped`;
    default:
      return `${title} ended: ${e.outcome}`;
  }
};

const runLine = (e: Of<'run.finished'>): string => {
  const title = `"${clean(e.title ?? e.initiativeId, 90)}" in ${e.profile}`;
  if (isSuspended(e.status)) return `${title} is waiting for approval`;
  if (e.status === SUCCESS) return `${title} finished${e.filesChanged ? `, ${e.filesChanged} file(s) changed` : ''}`;
  if (e.status === 'CANCELLED') return `${title} was cancelled`;
  return `${title} failed${e.error ? `: ${clean(e.error, 140)}` : ''}`;
};

const scheduleLine = (e: Of<'schedule.event'>): string => {
  const name = `Schedule "${clean(e.name, 60)}"`;
  const detail = e.detail ? `: ${clean(e.detail, 140)}` : '';
  return e.disabled ? `${name} switched itself off${detail}` : `${name} ${e.state === 'fired' ? 'started' : e.state}${detail}`;
};

const routineLine = (e: Of<'routine.settled'>): string =>
  e.ok
    ? `The "${e.name}" routine finished${e.summary ? `: ${clean(e.summary, 140)}` : ''}`
    : `The "${e.name}" routine failed${e.failuresInRow > 1 ? ` (${e.failuresInRow} in a row)` : ''}: ${clean(e.error, 140)}`;

const spanOf = (ms: number): string => (ms < 90_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 90 * 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 3_600_000)} h`);

const homeLinkLine = (e: Of<'home.link'>): string => {
  const since = new Date(e.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  if (e.up) return `Home Assistant is reachable again${e.downMs ? ` after ${spanOf(e.downMs)}` : ''}: the house is watched once more. Doors and locks may have changed while it was out`;
  return `I cannot reach Home Assistant since ${since}${e.reason ? ` (${clean(e.reason, 100)})` : ''}: I am not watching the house, and a door or lock could change unheard`;
};

const filesLine = (e: Of<'workspace.changed'>): string =>
  `${e.files} file(s) changed in ${e.workspace}${e.sample.length ? ` (${e.sample.slice(0, 3).join(', ')}${e.files > 3 ? ', …' : ''})` : ''}`;

const LINE: Table<string> = {
  'task.settled': taskLine,
  'run.finished': runLine,
  'alert.raised': (e) => `${e.severity === 'info' ? 'Notice' : 'Alert'}: ${clean(e.title, 120)}${e.detail ? ` (${clean(e.detail, 140)})` : ''}`,
  'graph.refreshed': (e) => `The code graph of ${e.workspace} was refreshed`,
  'graph.refresh_failed': (e) => `The code graph of ${e.workspace} could not be refreshed: ${clean(e.error, 120)}`,
  'schedule.event': scheduleLine,
  'routine.settled': routineLine,
  'a2a.task': (e) => `A task delegated to ${e.recipient} is ${e.state}${e.background ? ' (in the background)' : ''}`,
  'run.event': (e) => `${clean(e.name, 60)} ${e.status}${e.summary ? `: ${clean(e.summary, 140)}` : ''}`,
  'workspace.changed': filesLine,
  'codebase.updated': (e) =>
    `${e.riskTier === 'high' || e.riskTier === 'critical' ? `[${e.riskTier.toUpperCase()}${e.riskDomains?.length ? `: ${e.riskDomains.slice(0, 3).join(', ')}` : ''}] ` : ''}The code in ${e.workspace} was updated on ${clean(e.branch, 40)} (${e.baseSha.slice(0, 7)}..${e.headSha.slice(0, 7)}): ${e.commits} commit(s), ${e.files} file(s)${e.subsystems.length ? ` in ${e.subsystems.slice(0, 3).join(', ')}` : ''}${e.sample.length ? `, e.g. ${e.sample.slice(0, 3).join(', ')}` : ''}`,
  'trust.ask': (e) => `${clean(e.title, 120)}${e.detail ? `: ${clean(e.detail, 200)}` : ''}`,
  'trust.auto': (e) => `"${clean(e.title, 90)}" [${e.taskId}] went ahead under your standing permission ${e.grantId} (${e.app}, ${e.risk} risk)`,
  'trust.proposal': (e) => clean(e.line, 220),
  'home.alert': (e) => `${clean(e.name, 80)} is now ${clean(e.to, 40)}${e.from ? ` (was ${clean(e.from, 40)})` : ''}`,
  'home.state': (e) => `${clean(e.name, 80)} is now ${clean(e.to, 40)}`,
  'home.link': homeLinkLine,
  'home.result': (e) => clean(e.summary, 200),
  'slm.model_state': (e) => `SLM ${e.modelId} (${clean(e.model, 40)}) is ${e.state}`,
  'slm.dispatch': (e) => `SLM dispatch ${e.lane} -> ${e.target}${e.fallbackFrom ? ` (fallback from ${e.fallbackFrom})` : ''}`,
  'job.queued': (e) => `Queued "${clean(e.title, 80)}" (${e.jobId})`,
  'job.needs_input': (e) => `"${clean(e.title, 80)}" (${e.jobId}) needs input${e.message ? `: ${clean(e.message, 140)}` : ''}`,
  'job.completed': (e) => `"${clean(e.title, 80)}" (${e.jobId}) completed${e.message ? `: ${clean(e.message, 140)}` : ''}`,
  'job.failed': (e) => `"${clean(e.title, 80)}" (${e.jobId}) failed${e.message ? `: ${clean(e.message, 140)}` : ''}`,
};

/** One line about an event, for the chat prompt and for a notice. */
export function describeEvent(event: Happening): string {
  return (LINE[event.kind] as (e: Happening) => string)(event);
}

// ---------------------------------------------------------------------------------------------------------------------------------
// What it is about
// ---------------------------------------------------------------------------------------------------------------------------------

const REF: Table<string> = {
  'task.settled': (e) => `task:${e.taskId}`,
  'run.finished': (e) => `run:${e.initiativeId}`,
  'alert.raised': (e) => `alert:${e.key}`,
  'graph.refreshed': (e) => `graph:${e.workspace}`,
  'graph.refresh_failed': (e) => `graph:${e.workspace}`,
  'schedule.event': (e) => `schedule:${e.scheduleId}`,
  'routine.settled': (e) => `routine:${e.name}`,
  'a2a.task': (e) => `a2a:${e.taskId}`,
  'run.event': (e) => `step:${e.initiativeId}:${e.name}`,
  'workspace.changed': (e) => `files:${e.workspace}`,
  'codebase.updated': (e) => `codebase:${e.workspace}`,
  'trust.ask': (e) => `trust:${e.askId}`,
  'trust.auto': (e) => `trust:auto:${e.taskId}`,
  'trust.proposal': (e) => `trust:proposal:${e.profile}`,
  'home.alert': (e) => `home:${e.entityId}`,
  'home.state': (e) => `home:${e.entityId}`,
  'home.link': () => 'home:link',
  'home.result': (e) => `home:result:${e.summary.slice(0, 40)}`,
  'slm.model_state': (e) => `slm:model:${e.modelId}`,
  'slm.dispatch': (e) => `slm:dispatch:${e.target}:${e.lane}`,
  'job.queued': (e) => `job:${e.jobId}`,
  'job.needs_input': (e) => `job:${e.jobId}`,
  'job.completed': (e) => `job:${e.jobId}`,
  'job.failed': (e) => `job:${e.jobId}`,
};

/** What an event is about: a later event about the same thing replaces it in the picture. */
export function refOf(event: Happening): string {
  return (REF[event.kind] as (e: Happening) => string)(event);
}
