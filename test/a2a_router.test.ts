import { describe, it, expect } from 'vitest';
import { BUILTIN_PROFILES_DIR, REPO_ROOT } from '../src/core/app/profile.js';
import { join } from 'node:path';
import {
  A2AAuditLog,
  CapabilityRegistry,
  EmbeddingScorer,
  FallbackScorer,
  LexicalScorer,
  RegistryEntrySchema,
  SemanticRouter,
  loadRegistry,
  newTraceId,
  routeScorerFromEnv,
  tokenize,
  type RegistryEntry,
  type RouteScorer,
} from '../src/core/a2a/index.js';

const REPO_PROFILES = join(REPO_ROOT, 'profiles');
const shipped = () =>
  loadRegistry({
    file: join(REPO_PROFILES, 'registry.yaml'),
    roots: [
      { dir: BUILTIN_PROFILES_DIR, builtin: true },
      { dir: REPO_PROFILES, builtin: false },
    ],
  }).registry;

const entry = (id: string, capabilities: string[], extra: Partial<RegistryEntry> = {}): RegistryEntry =>
  RegistryEntrySchema.parse({ id, summary: `${id} profile`, capabilities, sla: { typical_seconds: 60, max_seconds: 600 }, ...extra });

describe('SERAPH routing: lexical scorer', () => {
  it('tokenizes without stopwords and meets word forms at a stem', () => {
    expect(tokenize('Please reconcile the invoices')).toEqual(tokenize('reconciling invoice'));
    expect(tokenize('the and of to')).toEqual([]);
  });

  it('scores a related description above an unrelated one, and an unrelated one at zero', async () => {
    const { scores } = await new LexicalScorer().score('draw the cloud architecture diagram', [
      'cloud architecture and C4 diagrams',
      'tax deductions and invoices',
    ]);
    expect(scores[0]).toBeGreaterThan(0.2);
    expect(scores[1]).toBe(0);
  });
});

describe('SERAPH routing: the shipped registry, by meaning of the request', () => {
  const router = new SemanticRouter(shipped, new LexicalScorer());
  const cases: Array<[string, string]> = [
    ['Reconcile the March bank statement against the ledger', 'accounting'],
    ['Which of these expenses are tax deductible?', 'accounting'],
    ['Draw the C4 container diagram for the billing service', 'architecture'],
    ['What would this deployment cost on AWS per month?', 'architecture'],
    ['Write a 60-second explainer video script', 'media-production'],
    ['Storyboard the product launch trailer', 'media-production'],
    ['Write the postmortem for last night\'s outage', 'general-it'],
    ['Grant Maria read access to the finance share', 'general-it'],
    ['Summarise the recent papers on retrieval-augmented generation', 'research-and-writing'],
    ['Break the website relaunch into milestones and tasks', 'project-management'],
  ];
  it.each(cases)('routes "%s" to %s', async (request, profile) => {
    const decision = await router.route(request);
    expect(decision.outcome).toBe('route');
    expect(decision.chosen?.profile).toBe(profile);
    expect(decision.scorer).toBe('lexical');
  });

  it('names the agent when one clearly owns the request', async () => {
    const decision = await router.route('Check the tax treatment of this accrual');
    expect(decision.chosen).toMatchObject({ profile: 'accounting', agent: 'tax-analyst' });
  });

  it('finds nothing for a request that resembles no profile', async () => {
    const decision = await router.route('Is it going to rain in Lisbon tomorrow?');
    expect(decision.outcome).toBe('no_match');
    expect(decision.chosen).toBeUndefined();
    expect(decision.confidence).toBe(0);
  });

  it('is not routable on an empty request or an empty registry', async () => {
    expect((await router.route('   ')).outcome).toBe('no_match');
    expect((await new SemanticRouter(() => new CapabilityRegistry(), new LexicalScorer()).route('anything')).outcome).toBe('no_match');
  });
});

describe('SERAPH routing: confidence and the question to the owner', () => {
  const fixed = (scores: number[], scorer = 'lexical'): RouteScorer => ({ name: scorer, score: async () => ({ scores, scorer, degraded: false }) });
  const registry = () => new CapabilityRegistry([entry('alpha', ['one']), entry('beta', ['two']), entry('gamma', ['three'])]);

  it('routes when one profile leads clearly', async () => {
    const decision = await new SemanticRouter(registry, fixed([0.6, 0.1, 0.05])).route('x');
    expect(decision).toMatchObject({ outcome: 'route', ambiguous: false });
    expect(decision.confidence).toBeGreaterThan(0.9);
  });

  it('asks the owner when two profiles are too close to call', async () => {
    const decision = await new SemanticRouter(registry, fixed([0.5, 0.48, 0.05])).route('x');
    expect(decision.outcome).toBe('ask_owner');
    expect(decision.ambiguous).toBe(true);
    expect(decision.candidates.map((c) => c.profile)).toEqual(['alpha', 'beta']);
    expect(decision.question).toMatch(/alpha or beta/);
  });

  it('asks the owner when the best fit is barely related', async () => {
    const decision = await new SemanticRouter(registry, fixed([0.1, 0.09, 0.09])).route('x');
    expect(decision.outcome).toBe('ask_owner');
  });

  it('uses the calibration of the scorer that actually answered', async () => {
    // 0.2 is related for TF-IDF (floor 0.08) but unrelated for an embedding model (floor 0.3)
    expect((await new SemanticRouter(registry, fixed([0.2, 0, 0], 'lexical')).route('x')).outcome).toBe('route');
    expect((await new SemanticRouter(registry, fixed([0.2, 0, 0], 'embedding')).route('x')).outcome).toBe('no_match');
  });

  it('records the decision under the trace id when given one', async () => {
    const audit = new A2AAuditLog();
    const trace = newTraceId();
    await new SemanticRouter(registry, fixed([0.6, 0.1, 0.05]), { audit }).route('x', trace);
    const [record] = audit.trace(trace);
    expect(record).toMatchObject({ kind: 'routing_decision', actor: 'assistant', target: 'alpha' });
    expect(record.detail).toMatchObject({ outcome: 'route', scorer: 'lexical', degraded: false });
    // No trace id, no record: a routing question outside a request is not part of any request's story
    await new SemanticRouter(registry, fixed([0.6, 0.1, 0.05]), { audit }).route('x');
    expect(audit.recent()).toHaveLength(1);
  });
});

describe('SERAPH routing: embeddings with a fallback', () => {
  const okFetch = (vectors: Record<string, number[]>) =>
    (async (_url: unknown, init: { body: string }) => {
      const { input } = JSON.parse(init.body) as { input: string[] };
      return { ok: true, status: 200, json: async () => ({ data: input.map((text, index) => ({ index, embedding: vectors[text] ?? [0, 0, 1] })) }) };
    }) as unknown as typeof fetch;

  it('scores by cosine of the embeddings and embeds each description once', async () => {
    let calls = 0;
    const fetchFn = okFetch({ request: [1, 0, 0], near: [1, 0.1, 0], far: [0, 1, 0] });
    const counting = ((url: unknown, init: { body: string }) => (calls++, (fetchFn as any)(url, init))) as unknown as typeof fetch;
    const scorer = new EmbeddingScorer({ baseUrl: 'http://x/v1', model: 'm', fetch: counting });
    const first = await scorer.score('request', ['near', 'far']);
    expect(first.scorer).toBe('embedding');
    expect(first.scores[0]).toBeGreaterThan(0.95);
    expect(first.scores[1]).toBe(0);
    await scorer.score('request', ['near', 'far']);
    expect(calls).toBe(2);
  });

  it('falls back to lexical scoring and says it did', async () => {
    const failing = (async () => ({ ok: false, status: 503 })) as unknown as typeof fetch;
    const seen: unknown[] = [];
    const scorer = new FallbackScorer(new EmbeddingScorer({ baseUrl: 'http://x/v1', model: 'm', fetch: failing }), new LexicalScorer(), (e) => seen.push(e));
    const result = await scorer.score('reconcile the bank statement', ['bank reconciliation', 'cloud costs']);
    expect(result).toMatchObject({ scorer: 'lexical', degraded: true });
    expect(result.scores[0]).toBeGreaterThan(result.scores[1]);
    expect(seen).toHaveLength(1);

    const router = new SemanticRouter(shipped, scorer);
    const decision = await router.route('Reconcile the March bank statement against the ledger');
    expect(decision).toMatchObject({ outcome: 'route', degraded: true, scorer: 'lexical' });
    expect(decision.chosen?.profile).toBe('accounting');
  });

  it('refuses a malformed embedding reply', async () => {
    const bad = (async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) })) as unknown as typeof fetch;
    await expect(new EmbeddingScorer({ baseUrl: 'http://x/v1', model: 'm', fetch: bad }).score('a', ['b'])).rejects.toThrow(/unexpected shape/);
  });

  it('chooses the scorer from the environment', () => {
    expect(routeScorerFromEnv({}).name).toBe('lexical');
    expect(routeScorerFromEnv({ PIPELINE_A2A_EMBEDDING_MODEL: 'nomic' }).name).toBe('embedding>lexical');
  });
});
