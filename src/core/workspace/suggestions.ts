/**
 * Decides what to offer for a workspace, as Quick Prompts (one-line asks for the Board) or Quick Missions (fuller briefs for
 * the Studio). It is a pure function of three things, so it can be tested without a server:
 *
 *  1. what the folder looks like (`WorkspaceProfile`): a folder with no tests is offered tests, one with a UI framework an
 *     accessibility pass; ready-made presets that name folders the workspace does not have are left out;
 *  2. what has happened here (`WorkspaceHistory`): a failed task is offered again as a narrower step, finished work is offered a
 *     review, a saved deliverable is offered as the thing to build from, and a lesson or a recorded decision is offered as a check;
 *  3. what its people did with earlier suggestions (`FeedbackRow`): what they pick comes up more, what they turn down goes away
 *     for a week (for good after three times), and what was just picked is not offered again at once.
 *
 * The companion note is a reading of how recent runs ended (a streak of failures, a streak of successes, a long absence). It
 * does not read anyone's words and does not claim to know how anyone feels.
 */
import type { TaskStatus } from '../board/types.js';
import type { CatalogPreset } from '../server/catalog.js';
import type { WorkspaceProfile } from './analyze.js';
import { testCommandOf } from './analyze.js';
import type { FeedbackRow } from './store.js';
import type { CompanionNote, Mood, Suggestion, SuggestionKind, SuggestionSource } from './types.js';

const DAY = 86_400_000;

export interface TaskDigest {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  note?: string;
  /** When the task last changed (milliseconds): finished, or else updated. */
  at: number;
  createdAt: number;
  files: string[];
  referenceArtifactIds: string[];
}

export interface WorkspaceHistory {
  tasks: TaskDigest[];
  lessons: Array<{ title: string; text: string; outcome: 'failed' | 'recovered'; at: number }>;
  artifacts: Array<{ artifactId: string; title: string; at: number }>;
  memories: Array<{ content: string; category: string; at: number }>;
}

export const emptyHistory = (): WorkspaceHistory => ({ tasks: [], lessons: [], artifacts: [], memories: [] });

interface Candidate {
  key: string;
  category: string;
  source: SuggestionSource;
  base: number;
  title: string;
  /** The short ask, used for a Quick Prompt. */
  prompt: string;
  /** The fuller brief, used for a Quick Mission; the prompt when absent. */
  mission?: string;
  dir: string;
  highImpact?: boolean;
  budgetUsd?: number;
  reason: string;
  /** Too big for a one-line ask: offered as a mission only. */
  missionOnly?: boolean;
  /** Recent finished work on this topic means the suggestion is already taken care of. */
  topic?: RegExp;
  referenceArtifactIds?: string[];
}

const slug = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'item';
const short = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};
const sameTitle = (a: string, b: string): boolean => slug(a) === slug(b);

// ---- what the folder calls for ----

const API_FRAMEWORKS = ['express', 'fastify', 'koa', 'nest', 'adonis', 'hono'];
const UI_FRAMEWORKS = ['react', 'vue', 'angular', 'svelte', 'next'];

function workspaceCandidates(p: WorkspaceProfile): Candidate[] {
  const src = p.sourceDir ?? '.';
  const test = testCommandOf(p);
  const web = p.language === 'typescript' || p.language === 'javascript';
  const out: Candidate[] = [];

  if (p.empty) {
    return [
      {
        key: 'gap:scaffold',
        category: 'scaffold',
        source: 'workspace',
        base: 1,
        title: 'Scaffold the project',
        prompt: 'This folder is empty. Propose a minimal project layout for it (language, structure, test setup, README), then create it.',
        mission: 'This folder is empty. State your assumptions about what is being built, propose a minimal layout (language, structure, test setup, README), create it, and finish with a test command that passes.',
        dir: '.',
        reason: 'The folder is empty.',
        missionOnly: true,
        budgetUsd: 2000,
      },
    ];
  }

  if (!p.has.tests) {
    out.push({
      key: 'gap:tests',
      category: 'tests',
      source: 'workspace',
      base: 0.85,
      title: 'Add a test suite',
      prompt: `This workspace has no tests. Pick the most important modules in ${src}, add tests for them with the project's usual tooling, wire them into a test script, and run it.`,
      mission: `This workspace has no tests. Choose the modules whose failure would hurt most in ${src}, write tests for their behaviour and error paths, wire them into a test script, run it, and report what is still uncovered.`,
      dir: '.',
      reason: 'No test folder or test script was found.',
      topic: /\btests?\b|coverage|spec\b/i,
      budgetUsd: 2000,
    });
  } else {
    out.push({
      key: 'gap:coverage',
      category: 'tests',
      source: 'workspace',
      base: 0.45,
      title: 'Find untested code and cover it',
      prompt: `Find the modules in ${src} with the least coverage, add tests for their edge cases and error paths${test ? `, and make \`${test}\` pass` : ''}.`,
      mission: `Find the modules in ${src} with the thinnest tests, add tests for their edge cases and error paths${test ? `, and keep \`${test}\` green` : ''}. Report what is still uncovered and why.`,
      dir: '.',
      reason: 'Tests exist; the next gain is in what they miss.',
      topic: /\btests?\b|coverage|spec\b/i,
    });
  }

  if (!p.has.ci) {
    out.push({
      key: 'gap:ci',
      category: 'ci',
      source: 'workspace',
      base: 0.7,
      title: 'Set up continuous integration',
      prompt: `Add a CI workflow under .github/workflows that installs dependencies and runs ${test ? `\`${test}\`` : 'the tests'} on every push and pull request.`,
      mission: `Add a CI workflow under .github/workflows that installs dependencies, runs ${test ? `\`${test}\`` : 'the tests'}${p.has.lint ? ', lint' : ''} and the build on every push and pull request, caches dependencies, and fails on any error. Document it in the README.`,
      dir: '.',
      reason: 'No .github/workflows folder was found.',
      topic: /\bci\b|continuous integration|github actions/i,
    });
  }

  if (p.has.docker) {
    out.push({
      key: 'gap:docker-review',
      category: 'docker',
      source: 'workspace',
      base: 0.45,
      title: 'Review the container build',
      prompt: 'Review the Dockerfile and compose files: multi-stage build, non-root user, pinned base images, health checks, no secrets in layers. Fix what is wrong and verify the build.',
      dir: '.',
      reason: 'A Dockerfile or compose file is present.',
      topic: /docker|container/i,
    });
  } else if (p.scripts.includes('start')) {
    out.push({
      key: 'gap:containerize',
      category: 'docker',
      source: 'workspace',
      base: 0.35,
      title: 'Containerize the app',
      prompt: 'Add a multi-stage Dockerfile that builds and runs this app as a non-root user, with a health check, and verify the image builds.',
      mission: 'Add a multi-stage Dockerfile (and a compose file if it has services) that builds and runs this app as a non-root user with a health check, keep secrets out of the image, and verify that the build succeeds.',
      dir: '.',
      reason: 'It has a start script and no container setup.',
      missionOnly: true,
      topic: /docker|container/i,
    });
  }

  if (!p.has.readme) {
    out.push({
      key: 'gap:readme',
      category: 'docs',
      source: 'workspace',
      base: 0.65,
      title: 'Write a README',
      prompt: `Write a README: what this project is, how to install, run and test it${test ? ` (\`${test}\`)` : ''}, and how ${src === '.' ? 'the code' : src} is laid out.`,
      dir: '.',
      reason: 'No README was found.',
      topic: /readme/i,
    });
  } else if (!p.has.docs && p.sourceDir) {
    out.push({
      key: 'gap:architecture-doc',
      category: 'docs',
      source: 'workspace',
      base: 0.3,
      title: 'Map the architecture',
      prompt: `Read ${src} and write ARCHITECTURE.md: the main modules, how they depend on each other, and where a new feature would go.`,
      dir: '.',
      reason: 'There is a README but no architecture notes.',
      topic: /architecture/i,
    });
  }

  if (web && !p.has.lint) {
    out.push({
      key: 'gap:lint',
      category: 'quality',
      source: 'workspace',
      base: 0.45,
      title: 'Add linting and formatting',
      prompt: 'Add a linter and formatter with a sensible default config and a "lint" script, fix what it flags automatically, and list what needs a decision.',
      dir: '.',
      reason: 'No lint script or config was found.',
      topic: /\blint|eslint|prettier|format/i,
    });
  }
  if (p.language === 'typescript' && !p.has.typecheck) {
    out.push({
      key: 'gap:typecheck',
      category: 'quality',
      source: 'workspace',
      base: 0.45,
      title: 'Add a typecheck gate',
      prompt: 'Add a "typecheck" script (tsc --noEmit), fix the errors it reports, and keep it passing.',
      dir: '.',
      reason: 'TypeScript is used but there is no typecheck script.',
      topic: /typecheck|type-check|tsc/i,
    });
  }

  if (p.has.env && !p.has.envExample) {
    out.push({
      key: 'gap:env-example',
      category: 'docs',
      source: 'workspace',
      base: 0.5,
      title: 'Document the environment variables',
      prompt: 'Create a .env.example that lists every variable the code reads (names and a short note, never values) and mention it in the README.',
      dir: '.',
      reason: 'There is a .env file but no .env.example.',
      topic: /\.env|environment variable/i,
    });
  }

  const api = p.frameworks.find((f) => API_FRAMEWORKS.includes(f));
  if (api) {
    out.push({
      key: 'gap:api-hardening',
      category: 'api',
      source: 'workspace',
      base: 0.55,
      title: 'Harden the API',
      prompt: 'Review the HTTP routes: validate request bodies, return consistent error responses, add rate limiting and a health endpoint, and test each.',
      mission: 'Review every HTTP route: validate request bodies and params, return one consistent error shape, add rate limiting on write and auth routes and a health endpoint, and cover each change with a test.',
      dir: src,
      reason: `It uses ${api}, so it serves requests.`,
      topic: /api|route|endpoint|rate limit/i,
    });
  }

  const ui = p.frameworks.find((f) => UI_FRAMEWORKS.includes(f));
  if (ui) {
    out.push({
      key: 'gap:accessibility',
      category: 'ui',
      source: 'workspace',
      base: 0.55,
      title: 'Accessibility pass on the UI',
      prompt: 'Audit the UI components for WCAG 2.1 AA: color contrast, keyboard focus and order, labels and roles, and live regions for changing content. Fix what is clear-cut.',
      mission: 'Audit the UI for WCAG 2.1 AA: color contrast, keyboard operation and focus order, accessible names and roles, live regions for content that changes, and reduced motion. Fix what is clear-cut, and list the rest with the component each is in.',
      dir: src,
      reason: `It uses ${ui}.`,
      topic: /accessib|wcag|aria|contrast/i,
    });
  }

  if (p.sourceDir || p.language !== 'unknown') {
    out.push({
      key: 'gap:security',
      category: 'security',
      source: 'workspace',
      base: 0.6,
      title: `Security audit of ${src === '.' ? 'the code' : src}`,
      prompt: `Audit ${src === '.' ? 'the code' : src} for security problems: unvalidated input, secrets in code or logs, unsafe file or shell access, and vulnerable dependencies. Fix what is clear-cut and list the rest.`,
      mission: `Audit ${src === '.' ? 'the code' : src} for security problems: unvalidated input, secrets in code or logs, unsafe file or shell access, injection, and vulnerable dependencies. Fix what is clear-cut, add a regression test for each fix, and list what needs a decision.`,
      dir: src,
      highImpact: true,
      budgetUsd: 5000,
      reason: api ? 'It serves requests, so input handling matters.' : 'A periodic security pass is cheap insurance.',
      topic: /secur|vulnerab|audit/i,
    });
  }

  if (p.packageManager) {
    out.push({
      key: 'gap:dependencies',
      category: 'quality',
      source: 'workspace',
      base: 0.3,
      title: 'Review the dependencies',
      prompt: 'Find unused, outdated or vulnerable dependencies, remove or update the safe ones, run the tests, and list the risky upgrades separately.',
      dir: '.',
      reason: 'It is a Node project with dependencies to look after.',
      topic: /dependenc|outdated|upgrade/i,
    });
  }

  return out;
}

// ---- what has happened here ----

function historyCandidates(history: WorkspaceHistory, now: number): Candidate[] {
  const out: Candidate[] = [];
  const byRecent = [...history.tasks].sort((a, b) => b.at - a.at);

  const seen = new Set<string>();
  let retries = 0;
  for (const task of byRecent.filter((t) => t.status === 'failed' && now - t.at < 14 * DAY)) {
    const id = slug(task.title);
    if (seen.has(id)) continue;
    seen.add(id);
    // Fixed since, or already queued again
    if (history.tasks.some((t) => t.id !== task.id && sameTitle(t.title, task.title) && t.createdAt > task.at && t.status !== 'failed')) continue;
    if (retries++ >= 2) break;
    const why = task.note ? ` The last run reported: ${short(task.note, 240)}` : '';
    out.push({
      key: `retry:${id}`,
      category: 'retry',
      source: 'history',
      base: 0.9,
      title: `Fix: ${short(task.title, 60)}`,
      prompt: `Investigate why "${short(task.title, 100)}" failed and fix it.${why} Start with the smallest step you can verify, run the project's checks, and say what changed.`,
      dir: '.',
      reason: `This failed ${ago(now - task.at)}${task.note ? `: ${short(task.note, 100)}` : '.'}`,
    });
  }

  for (const task of byRecent.filter((t) => t.status === 'done' && t.files.length > 0 && now - t.at < 7 * DAY).slice(0, 2)) {
    if (history.tasks.some((t) => t.id !== task.id && t.createdAt > task.at && t.description.includes(short(task.title, 60)))) continue;
    out.push({
      key: `followup:${task.id}`,
      category: 'followup',
      source: 'history',
      base: 0.7,
      title: `Review and test: ${short(task.title, 50)}`,
      prompt: `Review the changes from "${short(task.title, 60)}" (${task.files.slice(0, 5).join(', ')}) for bugs and edge cases, and add tests that would have caught them.`,
      dir: '.',
      reason: `${task.files.length} file${task.files.length === 1 ? '' : 's'} changed ${ago(now - task.at)}; a second look pays off while it is fresh.`,
    });
  }

  const referenced = new Set(history.tasks.flatMap((t) => t.referenceArtifactIds));
  for (const artifact of [...history.artifacts].sort((a, b) => b.at - a.at).filter((a) => now - a.at < 14 * DAY && !referenced.has(a.artifactId)).slice(0, 2)) {
    out.push({
      key: `artifact:${artifact.artifactId}`,
      category: 'artifact',
      source: 'artifact',
      base: 0.6,
      title: `Build from: ${short(artifact.title, 55)}`,
      prompt: `Use the attached deliverable "${short(artifact.title, 80)}" as the plan and implement the next piece of it, with tests.`,
      dir: '.',
      reason: `A deliverable saved ${ago(now - artifact.at)} that no task has used yet.`,
      referenceArtifactIds: [artifact.artifactId],
      // Attaching a deliverable is what the Studio's composer does; a one-line ask on the Board has nowhere to put it
      missionOnly: true,
    });
  }

  for (const lesson of [...history.lessons].sort((a, b) => b.at - a.at).filter((l) => l.outcome === 'failed' && now - l.at < 30 * DAY).slice(0, 2)) {
    out.push({
      key: `lesson:${slug(lesson.title)}`,
      category: 'lesson',
      source: 'lesson',
      base: 0.55,
      title: `Apply the lesson: ${short(lesson.title, 50)}`,
      prompt: `An earlier run left this lesson: ${short(lesson.text, 300)} Find where the code still has that problem and fix it.`,
      dir: '.',
      reason: `A run learned this ${ago(now - lesson.at)}.`,
    });
  }

  const decisions = history.memories.filter((m) => ['architectural_decision', 'codebase_convention', 'security_policy', 'milestone'].includes(m.category));
  for (const memory of decisions.sort((a, b) => b.at - a.at).slice(0, 2)) {
    out.push({
      key: `memory:${slug(memory.content)}`,
      category: 'memory',
      source: 'memory',
      base: 0.4,
      title: `Check this still holds: ${short(memory.content, 50)}`,
      prompt: `The team recorded: "${short(memory.content, 200)}". Check that the code still follows it, and fix or report every place that does not.`,
      dir: '.',
      reason: `A ${memory.category.replace(/_/g, ' ')} recorded earlier for this workspace.`,
    });
  }

  return out;
}

function ago(ms: number): string {
  const days = Math.floor(ms / DAY);
  if (days >= 1) return days === 1 ? 'yesterday' : `${days} days ago`;
  const hours = Math.floor(ms / 3_600_000);
  return hours >= 1 ? `${hours} hour${hours === 1 ? '' : 's'} ago` : 'a moment ago';
}

// ---- what a profile ships with ----

function presetCandidates(presets: CatalogPreset[], profile: WorkspaceProfile): Candidate[] {
  const out: Candidate[] = [];
  for (const preset of presets) {
    const target = (preset.targetDirectory ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
    const [top, second] = target.split('/');
    // A ready-made task about a folder this workspace does not have is about some other project
    if (target && target !== '.' && !(profile.dirs.includes(top) && (!second || profile.nested.includes(`${top}/${second}`)))) continue;
    out.push({
      key: `preset:${slug(preset.title)}`,
      category: 'preset',
      source: 'preset',
      base: 0.35,
      title: preset.title,
      prompt: preset.description,
      dir: target || '.',
      highImpact: preset.isHighImpact,
      budgetUsd: preset.allocatedBudgetUsd,
      reason: preset.requestedBy ? `Ready-made task from ${preset.requestedBy}, and ${target && target !== '.' ? `${target} exists here` : 'it applies to any folder'}.` : 'A ready-made task that fits this workspace.',
    });
  }
  return out;
}

// ---- how it has been going ----

export function companionOf(profile: WorkspaceProfile, history: WorkspaceHistory, now: number): CompanionNote {
  const settled = history.tasks.filter((t) => t.status === 'done' || t.status === 'failed').sort((a, b) => b.at - a.at);
  const finished = settled.filter((t) => t.status === 'done').length;
  const failed = settled.filter((t) => t.status === 'failed').length;
  const waiting = history.tasks.filter((t) => t.status === 'backlog' || t.status === 'todo').length;
  const awaiting = history.tasks.filter((t) => t.status === 'awaiting_approval').length;
  const lastAt = Math.max(0, ...history.tasks.map((t) => t.at), ...history.tasks.map((t) => t.createdAt));

  let failStreak = 0;
  for (const t of settled) {
    if (t.status !== 'failed') break;
    failStreak++;
  }
  let winStreak = 0;
  for (const t of settled) {
    if (t.status !== 'done') break;
    winStreak++;
  }

  let mood: Mood = 'steady';
  if (history.tasks.length === 0 && history.lessons.length === 0) mood = 'new';
  else if (failStreak >= 2) mood = 'struggling';
  else if (winStreak >= 3) mood = 'momentum';
  else if (lastAt > 0 && now - lastAt > 3 * DAY) mood = 'returning';

  const facts = [
    finished > 0 && `${finished} finished`,
    failed > 0 && `${failed} failed`,
    waiting > 0 && `${waiting} waiting`,
    awaiting > 0 && `${awaiting} awaiting your approval`,
    history.lessons.length > 0 && `${history.lessons.length} lesson${history.lessons.length === 1 ? '' : 's'} learned`,
    history.artifacts.length > 0 && `${history.artifacts.length} deliverable${history.artifacts.length === 1 ? '' : 's'}`,
  ].filter((f): f is string => Boolean(f));

  const approval = awaiting > 0 ? ` ${awaiting} run${awaiting === 1 ? ' is' : 's are'} waiting for your approval.` : '';
  const last = settled[0];

  switch (mood) {
    case 'new':
      return {
        mood,
        headline: `Hello, I'm getting to know ${profile.name}`,
        message: `I've looked around: ${describe(profile)}. These are good first steps. As you work, I'll notice what you pick and what you skip, and offer more of what helps.`,
        facts,
      };
    case 'struggling':
      return {
        mood,
        headline: 'A rough patch, so let\'s make the next step smaller',
        message: `The last ${failStreak} runs did not land${last?.note ? ` (${short(last.note, 100)})` : ''}. That usually means the task was too big or the checks were unclear, not that you are off track. I put the failed work first, as a narrower step.${approval}`,
        facts,
      };
    case 'momentum':
      return {
        mood,
        headline: `${winStreak} runs in a row finished cleanly`,
        message: `Good rhythm on ${profile.name}. This is a good moment for something with more weight.${approval}`,
        facts,
      };
    case 'returning': {
      const days = Math.floor((now - lastAt) / DAY);
      return {
        mood,
        headline: `Welcome back to ${profile.name}`,
        message: `It has been ${days} days.${last ? ` Last time, "${short(last.title, 60)}" ${last.status === 'done' ? 'finished' : 'failed'}.` : ''} Here is where I would pick up.${approval}`,
        facts,
      };
    }
    default:
      return {
        mood,
        headline: `Steady progress on ${profile.name}`,
        message: `${finished} finished so far${waiting > 0 ? `, ${waiting} waiting` : ''}. Here is what looks worth doing next.${approval}`,
        facts,
      };
  }
}

function describe(profile: WorkspaceProfile): string {
  const kind = profile.language === 'unknown' ? 'a project' : `a ${profile.language} project`;
  const using = profile.frameworks.length > 0 ? ` using ${profile.frameworks.slice(0, 3).join(', ')}` : '';
  return `${kind}${using}, ${profile.has.tests ? 'with tests' : 'without tests yet'}${profile.has.git ? ' and under git' : ''}`;
}

// ---- putting it together ----

export interface SuggestInput {
  kind: SuggestionKind;
  profile: WorkspaceProfile;
  history: WorkspaceHistory;
  /** Feedback of both kinds: a person's taste for a category carries over from prompts to missions. */
  feedback: FeedbackRow[];
  presets: CatalogPreset[];
  now: number;
  limit?: number;
}

const DEFAULT_LIMIT: Record<SuggestionKind, number> = { prompts: 5, missions: 4 };
const MAX_PER_CATEGORY = 2;

export function suggest(input: SuggestInput): { suggestions: Suggestion[]; companion: CompanionNote } {
  const { kind, profile, history, now } = input;
  const companion = companionOf(profile, history, now);
  const limit = input.limit ?? DEFAULT_LIMIT[kind];

  const candidates = [
    ...workspaceCandidates(profile),
    ...historyCandidates(history, now),
    ...(profile.empty ? [] : presetCandidates(input.presets, profile)),
  ].filter((c) => kind === 'missions' || !c.missionOnly);

  const own = new Map(input.feedback.filter((f) => f.kind === kind).map((f) => [f.key, f]));
  const taste = new Map<string, { used: number; dismissed: number }>();
  for (const f of input.feedback) {
    const entry = taste.get(f.category) ?? { used: 0, dismissed: 0 };
    entry.used += f.used;
    entry.dismissed += f.dismissed;
    taste.set(f.category, entry);
  }
  const doneRecently = history.tasks.filter((t) => t.status === 'done' && now - t.at < 3 * DAY);

  const scored: Array<{ candidate: Candidate; score: number }> = [];
  const taken = new Set<string>();
  for (const c of candidates) {
    if (taken.has(c.key)) continue;
    taken.add(c.key);
    const fb = own.get(c.key);
    if (fb) {
      if (fb.dismissed >= 3) continue;
      if (fb.dismissed >= 1 && now - fb.lastDismissedAt < 7 * DAY) continue;
      if (fb.used > 0 && now - fb.lastUsedAt < DAY) continue;
    }
    if (c.topic && c.source === 'workspace' && doneRecently.some((t) => c.topic!.test(`${t.title} ${t.description}`))) continue;

    let score = c.base;
    const t = taste.get(c.category);
    if (t) score += Math.min(0.25, 0.05 * t.used) - Math.min(0.25, 0.05 * t.dismissed);
    if (fb) {
      score -= 0.15 * fb.dismissed;
      if (fb.shown >= 6 && fb.used === 0) score -= 0.2;
    }
    if (companion.mood === 'struggling') {
      if (c.category === 'retry' || c.category === 'lesson') score += 0.1;
      if (c.category === 'followup' || c.highImpact) score -= 0.15;
    } else if (companion.mood === 'momentum' && c.highImpact) score += 0.1;
    else if (companion.mood === 'returning' && (c.category === 'retry' || c.category === 'followup')) score += 0.05;

    if (score > 0) scored.push({ candidate: c, score });
  }

  scored.sort((a, b) => b.score - a.score || a.candidate.key.localeCompare(b.candidate.key));
  const perCategory = new Map<string, number>();
  const picked: Array<{ candidate: Candidate; score: number }> = [];
  for (const entry of scored) {
    const n = perCategory.get(entry.candidate.category) ?? 0;
    if (n >= MAX_PER_CATEGORY) continue;
    perCategory.set(entry.candidate.category, n + 1);
    picked.push(entry);
    if (picked.length >= limit) break;
  }

  const suggestions = picked.map(({ candidate: c, score }): Suggestion => {
    const mission = kind === 'missions';
    const struggling = companion.mood === 'struggling' && c.category === 'retry';
    return {
      key: c.key,
      category: c.category,
      source: c.source,
      score: Math.round(score * 100) / 100,
      title: c.title,
      description: mission ? (c.mission ?? c.prompt) : c.prompt,
      targetDirectory: c.dir,
      isHighImpact: c.highImpact === true,
      ...(mission && { requestedBy: 'Workspace companion', allocatedBudgetUsd: c.budgetUsd ?? 500 }),
      reason: struggling ? `${c.reason} Starting small after a rough patch.` : c.reason,
      ...(c.referenceArtifactIds && { referenceArtifactIds: c.referenceArtifactIds }),
    };
  });
  return { suggestions, companion };
}
