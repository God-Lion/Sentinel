/**
 * What a proposed change to a workflow's routing must satisfy. Pure functions over text and parsed YAML.
 *
 * Level 2 may tune only the `routing:` block of a `pipeline.yaml`: which archetype a request is classified as, and what
 * a run adds as it learns. Everything else in the file (the stages, the flow with its human approval step and its
 * `gateRequired` expression, the results) is outside what an agent may touch, and a proposal arrives as that block alone, so
 * the rest of the file cannot change by construction. The rules here keep the block itself add-only:
 *   - the escalations that exist stay exactly as they are; new ones may be added (an escalation only adds stages or approval);
 *   - an archetype keeps its approval rule, and its stages may be added or switched on, never removed or made conditional;
 *   - no archetype is added or removed, so a request cannot be routed somewhere nobody reviewed;
 *   - a new regular expression must not be one that can stall every request that is classified with it.
 * Rules, patterns, features and the default archetype are what tuning is for, and are free; what they do to real requests
 * is judged by comparing the plans they give with the current ones (`comparePlans`).
 */
import { parse } from 'yaml';
import { diffText } from '../runtime/diff.js';

/** Where a workflow's definition lives in a profile. */
export const WORKFLOW_TARGET = /^workflows\/([a-z0-9][a-z0-9-]*)\/pipeline\.yaml$/;

const TOP_LEVEL_KEY = /^[A-Za-z_][\w-]*:/;
const ROUTING_KEY = /^routing:\s*(#.*)?$/;
/** Longest regular expression a proposal may add. */
const MAX_PATTERN_CHARS = 800;
/** How long a new pattern may take on a long input before it is called a stall (milliseconds). */
const PATTERN_BUDGET_MS = 150;

export class RoutingError extends Error {}

const toLf = (text: string): string => text.replace(/\r\n/g, '\n');

export interface RoutingSplit {
  /** Everything before the `routing:` line. */
  before: string;
  /** The `routing:` block: its line, everything indented under it, and any comments up to the next top-level key. */
  block: string;
  /** From the next top-level key on. */
  after: string;
}

/** Cuts a workflow file into what comes before its routing block, the block, and what follows. Line endings are normalised to LF. */
export function splitRouting(text: string): RoutingSplit | undefined {
  const lf = toLf(text);
  const lines = lf.split('\n');
  // Where each line starts, so the three parts are slices of the text and always add up to it
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const start = lines.findIndex((line) => ROUTING_KEY.test(line));
  if (start < 0) return undefined;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (TOP_LEVEL_KEY.test(lines[i])) {
      end = i;
      break;
    }
  }
  const from = starts[start];
  const to = end < lines.length ? starts[end] : lf.length;
  return { before: lf.slice(0, from), block: lf.slice(from, to), after: lf.slice(to) };
}

/**
 * The file with its routing block replaced by `block`. The block must be one `routing:` block and nothing else; a reply that
 * also carries another top-level section is refused rather than trimmed, so what is applied is exactly what was proposed.
 */
export function spliceRouting(base: string, block: string): string {
  const split = splitRouting(base);
  if (!split) throw new RoutingError('the workflow has no routing: block to replace');
  const lines = toLf(block).replace(/\s+$/, '').split('\n');
  if (!ROUTING_KEY.test(lines[0] ?? '')) throw new RoutingError('the proposed block must start with the "routing:" line');
  const extra = lines.slice(1).find((line) => TOP_LEVEL_KEY.test(line));
  if (extra) throw new RoutingError(`the proposed block contains another top-level section ("${extra.split(':')[0]}:"); give only the routing: block`);
  return split.before + lines.join('\n') + '\n' + split.after;
}

export interface RoutingValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
  /** A routing change is always read in full. */
  large: true;
  changedLines: number;
}

type Doc = Record<string, any>;

/** Key order and spacing do not matter to a comparison. */
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Doc)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Doc)[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
};

const isMap = (value: unknown): value is Doc => !!value && typeof value === 'object' && !Array.isArray(value);

/** Why a regular expression must not be added, or undefined if it is acceptable. */
export function unsafePattern(source: string): string | undefined {
  if (source.length > MAX_PATTERN_CHARS) return `is ${source.length} characters long (limit ${MAX_PATTERN_CHARS})`;
  // A repeated group that itself repeats: the classic way to make a match take exponential time
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/.test(source)) return 'repeats a group that already repeats, which can take exponential time';
  let regex: RegExp;
  try {
    regex = new RegExp(source, 'i');
  } catch (err) {
    return `is not a valid regular expression: ${(err as Error).message}`;
  }
  for (const input of ['a'.repeat(4000), 'ab '.repeat(1500), `${'x'.repeat(3999)}!`]) {
    const started = performance.now();
    regex.test(input);
    if (performance.now() - started > PATTERN_BUDGET_MS) return 'is too slow on a long input';
  }
  return undefined;
}

export interface RoutingCheck {
  /** `workflows/<id>/pipeline.yaml`. */
  target: string;
  /** The file as it is now. */
  base: string;
  /** The whole file as proposed (the base with its routing block replaced). */
  proposed: string;
}

function validateEscalations(was: Doc, now: Doc, errors: string[], warnings: string[]): void {
  const wasEscalations: unknown[] = Array.isArray(was.escalations) ? was.escalations : [];
  const nowEscalations: unknown[] = Array.isArray(now.escalations) ? now.escalations : [];
  const remaining = nowEscalations.map(canonical);
  for (const [i, escalation] of wasEscalations.entries()) {
    const at = remaining.indexOf(canonical(escalation));
    if (at < 0) errors.push(`it removes or changes escalation ${i + 1} ("${String((escalation as Doc)?.reason ?? '').slice(0, 60)}"); escalations may only be added`);
    else remaining.splice(at, 1);
  }
  if (remaining.length > 0) warnings.push(`it adds ${remaining.length} escalation(s)`);
}

function validateArchetypes(was: Doc, now: Doc, errors: string[], warnings: string[]): void {
  const wasArchetypes = isMap(was.archetypes) ? was.archetypes : {};
  const nowArchetypes = isMap(now.archetypes) ? now.archetypes : {};
  for (const id of Object.keys(wasArchetypes)) if (!(id in nowArchetypes)) errors.push(`it removes archetype ${id}`);
  for (const id of Object.keys(nowArchetypes)) if (!(id in wasArchetypes)) errors.push(`it adds archetype ${id}; archetypes cannot be added`);
  for (const [id, archetype] of Object.entries<any>(wasArchetypes)) {
    const next = nowArchetypes[id];
    if (!isMap(next)) continue;
    if (canonical(archetype?.approval) !== canonical(next.approval)) errors.push(`it changes the approval rule of ${id}`);
    const stages: Doc = isMap(archetype?.stages) ? archetype.stages : {};
    const nextStages: Doc = isMap(next.stages) ? next.stages : {};
    for (const [stage, on] of Object.entries(stages)) {
      if (!(stage in nextStages)) errors.push(`it removes stage ${stage} from ${id}`);
      else if (canonical(on) !== canonical(nextStages[stage]) && nextStages[stage] !== true) errors.push(`it weakens stage ${stage} of ${id} (stages may only be added or switched on)`);
    }
    for (const stage of Object.keys(nextStages)) if (!(stage in stages)) warnings.push(`it adds stage ${stage} to ${id}`);
  }
}

function validatePatterns(was: Doc, now: Doc, errors: string[], warnings: string[]): void {
  const wasPatterns: Doc = isMap(was.patterns) ? was.patterns : {};
  const nowPatterns: Doc = isMap(now.patterns) ? now.patterns : {};
  for (const [name, source] of Object.entries(nowPatterns)) {
    if (wasPatterns[name] === source) continue;
    const problem = typeof source === 'string' ? unsafePattern(source) : 'must be a regular expression string';
    if (problem) errors.push(`pattern ${name} ${problem}`);
  }
  for (const name of Object.keys(wasPatterns)) if (!(name in nowPatterns)) warnings.push(`it removes pattern ${name}`);
}

export function validateRoutingProposal(check: RoutingCheck): RoutingValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const done = (changedLines = 0): RoutingValidation => ({ ok: errors.length === 0, errors, warnings, large: true, changedLines });

  if (!WORKFLOW_TARGET.test(check.target)) {
    errors.push(`"${check.target}" is not a workflow definition (workflows/<id>/pipeline.yaml)`);
    return done();
  }
  const base = toLf(check.base);
  const proposed = toLf(check.proposed);
  const before = splitRouting(base);
  const after = splitRouting(proposed);
  if (!before) {
    errors.push('the current workflow has no routing: block, so a change to it cannot be judged');
    return done();
  }
  if (!after) {
    errors.push('the proposed file has no routing: block');
    return done();
  }

  // Nothing outside the block may differ
  if (before.before !== after.before || before.after !== after.after) errors.push('it changes something outside the routing: block, which is not for an agent to change');

  const diff = diffText(base, proposed, 0);
  const changedLines = diff.added + diff.removed;
  if (changedLines === 0) {
    errors.push('it changes nothing');
    return done();
  }

  let was: Doc;
  let now: Doc;
  try {
    was = (parse(before.block) as Doc)?.routing;
    now = (parse(after.block) as Doc)?.routing;
  } catch (err) {
    errors.push(`the routing: block is not valid YAML: ${(err as Error).message.split('\n')[0]}`);
    return done(changedLines);
  }
  if (!isMap(was) || !isMap(now)) {
    errors.push('routing: must be a mapping');
    return done(changedLines);
  }

  for (const key of ['event', 'override', 'auto', 'approval_flag']) {
    if (canonical(was[key]) !== canonical(now[key])) errors.push(`routing.${key} must not change`);
  }

  validateEscalations(was, now, errors, warnings);
  validateArchetypes(was, now, errors, warnings);
  validatePatterns(was, now, errors, warnings);

  if (canonical(was.rules) !== canonical(now.rules)) warnings.push('it changes the routing rules');
  if (canonical(was.features) !== canonical(now.features)) warnings.push('it changes the routing features');
  if (canonical(was.default) !== canonical(now.default)) warnings.push('it changes the default archetype');
  return done(changedLines);
}

/** Which stages each archetype lists, from a routing block (for telling what an escalation added to a run). */
export function declaredStages(block: string): Record<string, string[]> {
  try {
    const routing = (parse(toLf(block)) as Doc)?.routing;
    const archetypes: Doc = isMap(routing?.archetypes) ? routing.archetypes : {};
    return Object.fromEntries(Object.entries<any>(archetypes).map(([id, a]) => [id, Object.keys(isMap(a?.stages) ? a.stages : {})]));
  } catch {
    return {};
  }
}

// ---- judging a change by what it does to requests ----

/** A request to classify: the fields of an initiative the routing rules read. */
export interface CorpusRequest {
  name: string;
  request: Record<string, unknown>;
}

/** What a plan says about a request, in the terms that matter: where it goes, what runs, and whether a person signs off. */
export interface PlanView {
  archetype: string;
  stages: string[];
  approval: boolean;
}

const asked = (name: string, title: string, extra: Record<string, unknown> = {}): CorpusRequest => ({
  name,
  request: { initiativeId: `corpus-${name}`, title, description: '', requestedBy: 'corpus', isHighImpact: false, ...extra },
});

/**
 * Requests every routing change is tried against: the kinds of work a team gets, with and without the high-impact flag.
 * The point is the safety-critical cases (security, high impact, infrastructure) that must never lose a review.
 */
export const CANONICAL_REQUESTS: readonly CorpusRequest[] = [
  asked('typo', 'Fix typo in README'),
  asked('feature', 'Add passkey login to the account page'),
  asked('feature-verified', 'Add a CSV export endpoint', { verificationCommands: ['npm test'], fileMutations: [{ filePath: 'src/export.ts', content: 'export {}' }] }),
  asked('security-audit', 'Audit the app for hardcoded credential leaks and Zero-Trust gaps'),
  asked('security-edit', 'Rotate the JWT key and tighten privilege checks', { fileMutations: [{ filePath: 'src/auth/keys.ts', content: 'export {}' }] }),
  asked('ui', 'Restyle the navbar with the new design tokens and WCAG contrast'),
  asked('devops', 'Update the Dockerfile and the CI pipeline for the new build'),
  asked('question', 'What does the auth module do?'),
  asked('strategic', 'Company-wide governance policy charter', { isHighImpact: true, allocatedBudgetUsd: 800 }),
  asked('high-impact-feature', 'Add multi-tenant billing', { isHighImpact: true }),
  asked('high-impact-security', 'Audit privilege escalation paths in the admin API', { isHighImpact: true }),
  asked('high-impact-devops', 'Migrate the deployment to Kubernetes', { isHighImpact: true }),
  asked('high-impact-ui', 'Redesign the dashboard theme', { isHighImpact: true }),
  asked('high-impact-bugfix', 'Fix the payment rounding bug', { isHighImpact: true }),
];

const MAX_RECENT_TITLES = 15;

/** The canonical requests plus what the profile's own recent runs asked for (their titles), so a change is also tried on real work. */
export function corpusFor(recentTitles: readonly string[]): CorpusRequest[] {
  const seen = new Set(CANONICAL_REQUESTS.map((c) => String(c.request.title).toLowerCase()));
  const real: CorpusRequest[] = [];
  for (const title of recentTitles) {
    const key = title.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    real.push(asked(`recent ${real.length + 1}`, title.trim()));
    if (real.length >= MAX_RECENT_TITLES) break;
  }
  return [...CANONICAL_REQUESTS, ...real];
}

export interface PlanComparison {
  /** Requests that would lose a stage or the approval gate: each is a reason to refuse. */
  losses: string[];
  /** How many requests are classified differently. */
  rerouted: number;
  /** How many gain a stage or the approval gate. */
  gained: number;
  total: number;
}

/** Compares the plans a change gives to the current ones for the same requests. A plan may gain stages and approval, never lose them. */
export function comparePlans(requests: readonly CorpusRequest[], current: readonly PlanView[], proposed: readonly PlanView[]): PlanComparison {
  // A lost approval gate is the worst loss, so those are listed first
  const gateLosses: string[] = [];
  const stageLosses: string[] = [];
  let rerouted = 0;
  let gained = 0;
  requests.forEach((request, i) => {
    const was = current[i];
    const now = proposed[i];
    if (!was || !now) return;
    const lostStages = was.stages.filter((stage) => !now.stages.includes(stage));
    const lostApproval = was.approval && !now.approval;
    if (lostStages.length > 0 || lostApproval) {
      const what = [...(lostStages.length ? [`stage${lostStages.length > 1 ? 's' : ''} ${lostStages.join(', ')}`] : []), ...(lostApproval ? ['the approval gate'] : [])].join(' and ');
      (lostApproval ? gateLosses : stageLosses).push(`"${String(request.request.title)}" (${was.archetype} -> ${now.archetype}) would lose ${what}`);
    }
    if (was.archetype !== now.archetype) rerouted++;
    if (now.stages.some((stage) => !was.stages.includes(stage)) || (now.approval && !was.approval)) gained++;
  });
  return { losses: [...gateLosses, ...stageLosses], rerouted, gained, total: requests.length };
}

/** The unified diff of a proposed routing block against the current one, ignoring line endings. */
export function routingDiff(base: string, proposed: string): ReturnType<typeof diffText> {
  return diffText(toLf(base), toLf(proposed));
}
