/**
 * What happened while nobody was looking.
 *
 * Autopilot, the Scheduler and the entity's routines work through the night. The board's alerts say what needs a person right
 * now, but they are kept in memory and only the last 50; this is the other half: a summary of a period (default the last 12
 * hours) built from what the board stored, so it is still right after a restart. It answers four questions in the order a person
 * reads them: what needs me (gate, failed), what got done (and where the branch and pull request are), what it cost, what is next.
 *
 * `buildDigest` is pure (records in, summary out) and `renderDigest` turns it into markdown, so a webhook, a channel or the UI can
 * show the same text. Only ids, titles, notes and counts are included, never a run's write-up.
 */
import type { AlertRecord } from './alerts.js';
import type { BoardRunRecord, TaskRecord } from './store.js';

export interface DigestTask {
  id: string;
  title: string;
  app: string;
  /** Why it is listed: the note of a failed or waiting task, or the run's summary. */
  note: string;
  costUsd: number;
  finishedAt: number | null;
  branch?: string;
  pullRequestUrl?: string;
  pullRequestNote?: string;
}

export interface Digest {
  from: number;
  to: number;
  /** Tasks that finished their run in the period. */
  done: DigestTask[];
  failed: DigestTask[];
  /** Waiting at the approval gate now, whenever they got there. */
  awaitingApproval: DigestTask[];
  running: DigestTask[];
  /** Ready to run and not started. */
  todoCount: number;
  runs: { total: number; byOutcome: Record<string, number>; autopilot: number; human: number; planner: number };
  spend: {
    /** Runs the board launched, planner turns included. */
    boardUsd: number;
    /** Runs it did not launch: the UI, schedules, routines. */
    otherUsd: number;
    totalUsd: number;
    tokens: number;
  };
  /** Branches pushed in the period, with their pull requests: the work a person reviews and merges. */
  branches: Array<{ taskId: string; title: string; branch: string; url?: string; note?: string; tier?: 'autonomous' | 'notify' | 'review'; tierReasons?: string[] }>;
  /** Alerts still open (in memory: they are gone after a restart). */
  openAlerts: Array<{ kind: string; severity: string; title: string; at: number }>;
}

export interface DigestInput {
  from: number;
  to: number;
  finished: readonly TaskRecord[];
  running: readonly TaskRecord[];
  awaiting: readonly TaskRecord[];
  todoCount: number;
  runs: readonly BoardRunRecord[];
  external: ReadonlyArray<{ costUsd: number; tokens: number }>;
  alerts?: readonly AlertRecord[];
}

const MAX_LISTED = 25;

const summarise = (t: TaskRecord): DigestTask => ({
  id: t.id,
  title: t.title,
  app: t.app,
  note: (t.note ?? t.result?.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 240),
  costUsd: t.costUsd,
  finishedAt: t.finishedAt,
  branch: t.result?.pullRequest?.branch,
  pullRequestUrl: t.result?.pullRequest?.url,
  pullRequestNote: t.result?.pullRequest?.note,
});

export function buildDigest(input: DigestInput): Digest {
  const byOutcome: Record<string, number> = {};
  let autopilot = 0;
  let human = 0;
  let planner = 0;
  let boardUsd = 0;
  let tokens = 0;
  for (const run of input.runs) {
    byOutcome[run.status] = (byOutcome[run.status] ?? 0) + 1;
    if (run.mode === 'planner') planner++;
    else if (run.trigger === 'autopilot') autopilot++;
    else human++;
    boardUsd += run.costUsd;
    tokens += run.tokens;
  }
  let otherUsd = 0;
  for (const run of input.external) {
    otherUsd += run.costUsd;
    tokens += run.tokens;
  }
  const done = input.finished.filter((t) => t.status === 'done').map(summarise);
  return {
    from: input.from,
    to: input.to,
    done,
    failed: input.finished.filter((t) => t.status === 'failed').map(summarise),
    awaitingApproval: input.awaiting.map(summarise),
    running: input.running.map(summarise),
    todoCount: input.todoCount,
    runs: { total: input.runs.length, byOutcome, autopilot, human, planner },
    spend: { boardUsd, otherUsd, totalUsd: boardUsd + otherUsd, tokens },
    branches: input.finished
      .filter((t) => t.result?.pullRequest)
      .map((t) => ({ taskId: t.id, title: t.title, branch: t.result!.pullRequest!.branch, url: t.result!.pullRequest!.url, note: t.result!.pullRequest!.note, tier: t.result!.pullRequest!.tier, tierReasons: t.result!.pullRequest!.tierReasons })),
    openAlerts: (input.alerts ?? []).filter((a) => a.resolvedAt === null).map((a) => ({ kind: a.kind, severity: a.severity, title: a.title, at: a.at })),
  };
}

/** A time of day, local to the server. */
export interface DigestTime {
  hour: number;
  minute: number;
}

/** `07:00` or `7:5` as a time of day; anything else (including `off`, `0`, empty) is no schedule. */
export function parseDigestTime(raw: string | undefined): DigestTime | undefined {
  const m = /^\s*(\d{1,2}):(\d{1,2})\s*$/.exec(raw ?? '');
  if (!m) return undefined;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  return hour < 24 && minute < 60 ? { hour, minute } : undefined;
}

/** The longest stretch one digest covers, so a server that was off for days does not send a week of history. */
const MAX_WINDOW_MS = 48 * 3_600_000;
const DEFAULT_WINDOW_MS = 12 * 3_600_000;

/**
 * Whether today's digest is due and what period it covers. Due once the day's time has passed and nothing was sent since it;
 * a server that was down at 7:00 sends when it is back up, the same day. The period starts where the last digest ended, so
 * consecutive digests neither overlap nor skip anything; the first one covers the last 12 hours.
 */
export function digestWindow(now: number, lastSentAt: number | undefined, at: DigestTime): { due: boolean; since: number } {
  const scheduled = new Date(now);
  scheduled.setHours(at.hour, at.minute, 0, 0);
  const due = now >= scheduled.getTime() && (lastSentAt === undefined || lastSentAt < scheduled.getTime());
  const since = Math.max(lastSentAt ?? now - DEFAULT_WINDOW_MS, now - MAX_WINDOW_MS);
  return { due, since };
}

/** Chat webhooks refuse long messages (Discord: 2000 characters): the top of the digest is what matters, the rest is one GET away. */
export function clipForChat(markdown: string, max = 1900): string {
  if (markdown.length <= max) return markdown;
  const tail = '\n...(cut short; the full digest is at GET /api/board/digest?format=markdown)';
  return markdown.slice(0, max - tail.length).trimEnd() + tail;
}

/** How much review a pull request deserves (see `evaluateBlastRadius`). */
const TIER_LABEL = { review: 'REVIEW REQUIRED', notify: 'NOTIFY', autonomous: 'AUTONOMOUS' } as const;
const TIER_BADGE = { review: ':rotating_light: *REVIEW REQUIRED*', notify: ':information_source: *NOTIFY*', autonomous: ':zap: *AUTONOMOUS*' } as const;

const usd = (n: number) => `$${n.toFixed(2)}`;
const tokensText = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const list = (tasks: readonly DigestTask[], line: (t: DigestTask) => string): string[] => {
  const shown = tasks.slice(0, MAX_LISTED).map((t) => `- ${line(t)}`);
  if (tasks.length > MAX_LISTED) shown.push(`- ...and ${tasks.length - MAX_LISTED} more`);
  return shown;
};

/** A Slack message: Block Kit blocks, and the plain text Slack shows in notifications and where blocks are not supported. */
export interface SlackDigest {
  text: string;
  blocks: Array<Record<string, unknown>>;
}

/** Slack's limits: 3000 characters per section, 150 per header, 50 blocks per message. */
const SLACK_SECTION_MAX = 2800;
const SLACK_HEADER_MAX = 150;
const SLACK_BLOCKS_MAX = 50;

/** Slack reads `&`, `<` and `>` in text as markup; a title or note that holds them must be escaped. */
const slackEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Slack bold is a single `*`, so a `*` inside the text would end it early. */
const slackBold = (s: string) => `*${slackEscape(s).replace(/\*/g, '')}*`;

/** Groups lines into section blocks that fit Slack's per-section limit. */
const sectionBlocks = (lines: string[]): Array<Record<string, unknown>> => {
  const blocks: Array<Record<string, unknown>> = [];
  let current = '';
  for (const line of lines) {
    const clipped = line.length > SLACK_SECTION_MAX ? `${line.slice(0, SLACK_SECTION_MAX - 3)}...` : line;
    if (current && current.length + clipped.length + 1 > SLACK_SECTION_MAX) {
      blocks.push({ type: 'section', text: { type: 'mrkdwn', text: current } });
      current = '';
    }
    current += (current ? '\n' : '') + clipped;
  }
  if (current) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: current } });
  return blocks;
};

/**
 * The digest as Slack Block Kit. Slack has no `#` headings and no `**bold**`: it takes `*bold*`, `<url|label>` links and header
 * blocks, so the markdown of `renderDigest` shows up there as literal symbols. Same order: what needs a person, what got done,
 * what it cost, what is next.
 */
export function renderDigestSlack(d: Digest): SlackDigest {
  const hours = Math.max(1, Math.round((d.to - d.from) / 3_600_000));
  const needs = d.awaitingApproval.length + d.failed.length + d.openAlerts.length;
  const verdict = needs === 0 ? ':white_check_mark: *Nothing needs you.*' : `:rotating_light: *${needs} thing(s) need you.*`;
  const blocks: Array<Record<string, unknown>> = [
    { type: 'header', text: { type: 'plain_text', text: `Overnight digest (last ${hours} h)`.slice(0, SLACK_HEADER_MAX), emoji: true } },
    { type: 'section', text: { type: 'mrkdwn', text: verdict } },
  ];

  const group = (emoji: string, title: string, count: number, lines: string[]) => {
    if (!count) return;
    blocks.push({ type: 'divider' }, ...sectionBlocks([`${emoji} *${title}* (${count})`, ...lines]));
  };
  const tasks = (items: readonly DigestTask[], line: (t: DigestTask) => string): string[] => {
    const shown = items.slice(0, MAX_LISTED).map((t) => `• ${line(t)}`);
    if (items.length > MAX_LISTED) shown.push(`• _...and ${items.length - MAX_LISTED} more_`);
    return shown;
  };
  const note = (t: DigestTask, fallback = '') => {
    const text = t.note || fallback;
    return text ? `\n> ${slackEscape(text)}` : '';
  };

  group(':hourglass_flowing_sand:', 'Waiting at the gate', d.awaitingApproval.length, tasks(d.awaitingApproval, (t) => `${slackBold(t.title)} \`${t.id}\`${note(t, 'waiting for approval')}`));
  group(':x:', 'Failed', d.failed.length, tasks(d.failed, (t) => `${slackBold(t.title)} \`${t.id}\`${note(t, 'no reason recorded')}`));
  group(':warning:', 'Open alerts', d.openAlerts.length, d.openAlerts.map((a) => `• [${slackEscape(a.severity)}] ${slackEscape(a.title)}`));
  group(':white_check_mark:', 'Done', d.done.length, tasks(d.done, (t) => `${slackBold(t.title)} \`${t.id}\` · ${usd(t.costUsd)}${note(t)}`));
  group(
    ':twisted_rightwards_arrows:',
    'Branches to review',
    d.branches.length,
    d.branches.slice(0, MAX_LISTED).map((b) => {
      const where = b.url && /^https?:\/\//.test(b.url) ? `<${b.url}|Open pull request>` : slackEscape(b.url ?? b.note ?? 'no pull request');
      const reasons = b.tierReasons?.length ? '\n> ' + slackEscape(b.tierReasons.join('; ')) : '';
      return `• ${b.tier ? `${TIER_BADGE[b.tier]} ` : ''}\`${b.branch}\` for ${slackBold(b.title)}: ${where}${reasons}`;
    })
  );

  const outcomes = Object.entries(d.runs.byOutcome).map(([k, v]) => `${v} ${k}`).join(', ');
  blocks.push(
    { type: 'divider' },
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*Runs*\n${d.runs.total}${outcomes ? ` (${slackEscape(outcomes)})` : ''}` },
        { type: 'mrkdwn', text: `*Spent*\n${usd(d.spend.totalUsd)} · ${tokensText(d.spend.tokens)} tokens` },
        { type: 'mrkdwn', text: `*Started by*\n${d.runs.autopilot} Autopilot · ${d.runs.human} person · ${d.runs.planner} planner` },
        { type: 'mrkdwn', text: `*Next*\n${d.todoCount} in To Do · ${d.running.length} running` },
      ],
    },
    { type: 'context', elements: [{ type: 'mrkdwn', text: `Board ${usd(d.spend.boardUsd)} · UI, schedules and routines ${usd(d.spend.otherUsd)}` }] }
  );

  // Slack refuses a message with more than 50 blocks: keep the top, which is what needs a person
  if (blocks.length > SLACK_BLOCKS_MAX) {
    blocks.length = SLACK_BLOCKS_MAX - 1;
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: '_Cut short; the full digest is at GET /api/board/digest?format=markdown_' }] });
  }
  const summary = `Overnight digest (last ${hours} h): ${needs === 0 ? 'nothing needs you' : `${needs} thing(s) need you`}, ${d.done.length} done, ${usd(d.spend.totalUsd)} spent`;
  return { text: summary, blocks };
}

/** The digest as markdown: what needs a person first, then what got done, what it cost and what is next. */
export function renderDigest(d: Digest): string {
  const hours = Math.max(1, Math.round((d.to - d.from) / 3_600_000));
  const out: string[] = [`# Overnight digest (last ${hours} h)`];
  const needs = d.awaitingApproval.length + d.failed.length + d.openAlerts.length;
  out.push(needs === 0 ? 'Nothing needs you.' : `${needs} thing(s) need you.`, '');

  if (d.awaitingApproval.length) out.push(`## Waiting at the gate (${d.awaitingApproval.length})`, ...list(d.awaitingApproval, (t) => `**${t.title}** (${t.id}): ${t.note || 'waiting for approval'}`), '');
  if (d.failed.length) out.push(`## Failed (${d.failed.length})`, ...list(d.failed, (t) => `**${t.title}** (${t.id}): ${t.note || 'no reason recorded'}`), '');
  if (d.openAlerts.length) out.push(`## Open alerts (${d.openAlerts.length})`, ...d.openAlerts.map((a) => `- [${a.severity}] ${a.title}`), '');

  if (d.done.length) out.push(`## Done (${d.done.length})`, ...list(d.done, (t) => `**${t.title}** (${t.id}), ${usd(t.costUsd)}${t.note ? `: ${t.note}` : ''}`), '');
  if (d.branches.length) {
    out.push(`## Branches to review (${d.branches.length})`, ...d.branches.slice(0, MAX_LISTED).map((b) => `- ${b.tier ? `[${TIER_LABEL[b.tier]}] ` : ''}\`${b.branch}\` for **${b.title}**: ${b.url ?? b.note ?? 'no pull request'}`), '');
  }

  const outcomes = Object.entries(d.runs.byOutcome).map(([k, v]) => `${v} ${k}`).join(', ');
  out.push(
    '## Cost and activity',
    `- ${d.runs.total} run(s)${outcomes ? ` (${outcomes})` : ''}: ${d.runs.autopilot} by Autopilot, ${d.runs.human} by a person, ${d.runs.planner} planner turn(s)`,
    `- Spent ${usd(d.spend.totalUsd)} (board ${usd(d.spend.boardUsd)}, UI/schedules/routines ${usd(d.spend.otherUsd)}), ${tokensText(d.spend.tokens)} tokens`,
    `- Next: ${d.todoCount} in To Do, ${d.running.length} running`
  );
  return out.join('\n');
}
