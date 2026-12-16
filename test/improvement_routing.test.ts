import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BUILTIN_PROFILES_DIR } from '../src/core/app/profile.js';
import { ProfileManager } from '../src/core/server/profile_manager.js';
import {
  CANONICAL_REQUESTS,
  RoutingError,
  comparePlans,
  corpusFor,
  declaredStages,
  spliceRouting,
  splitRouting,
  unsafePattern,
  validateRoutingProposal,
  type PlanView,
} from '../src/core/improvement/routing.js';

const TARGET = 'workflows/devlopement/pipeline.yaml';
const FILE = path.join(BUILTIN_PROFILES_DIR, 'godlion', TARGET);
const base = fs.readFileSync(FILE, 'utf8').replace(/\r\n/g, '\n');
const block = splitRouting(base)!.block;

/** The workflow with its routing block changed by `edit`. */
const withRouting = (edit: (block: string) => string) => spliceRouting(base, edit(block));
const check = (proposed: string) => validateRoutingProposal({ target: TARGET, base, proposed });
const must = (text: string, from: string, to: string) => {
  if (!text.includes(from)) throw new Error(`fixture changed: ${from.slice(0, 50)}`);
  return text.replace(from, () => to);
};

describe('cutting a workflow into its routing block', () => {
  it('splits into three parts that add up to the file', () => {
    const { before, block: routing, after } = splitRouting(base)!;
    expect(before + routing + after).toBe(base);
    expect(routing.startsWith('routing:')).toBe(true);
    expect(after.startsWith('stages:')).toBe(true);
    expect(before).toContain('journal: true');
    expect(routing).toContain('escalations:');
    expect(routing).not.toContain('\nstages:\n  # Read-only inquiry');
  });

  it('reads a file with CRLF line endings the same way', () => {
    expect(splitRouting(base.replace(/\n/g, '\r\n'))).toEqual(splitRouting(base));
    expect(splitRouting('version: 1\nstages: {}\n')).toBeUndefined();
  });

  it('replaces only the block, and refuses a block that is not one', () => {
    const changed = spliceRouting(base, block.replace('reason: Standard software engineering feature', 'reason: A standard feature'));
    expect(changed).toContain('reason: A standard feature');
    expect(splitRouting(changed)!.before).toBe(splitRouting(base)!.before);
    expect(splitRouting(changed)!.after).toBe(splitRouting(base)!.after);

    expect(() => spliceRouting(base, 'patterns: {}\n')).toThrow(RoutingError);
    expect(() => spliceRouting(base, `${block}\nflow:\n  - finish: done\n`)).toThrow(/another top-level section/);
    expect(() => spliceRouting('version: 1\n', block)).toThrow(/no routing: block/);
  });
});

describe('what a routing change must satisfy', () => {
  it('refuses a change that changes nothing', () => {
    expect(check(base).errors).toEqual(['it changes nothing']);
  });

  it('accepts a new escalation, a new pattern and a tuned rule, and says what changed', () => {
    const proposed = withRouting((b) => {
      let next = must(b, '  escalations:\n', "  escalations:\n    - when: \"stages.triage.confidence < 0.3\"\n      stages: [code_review]\n      reason: Triage was very unsure, so the change is reviewed\n");
      next = must(next, '    serverRun:', "    hotfix: '\\b(hotfix|outage)\\b'\n    serverRun:");
      return must(next, 'reason: Targeted bugfix or direct file modification; full PRD bypassed', 'reason: Targeted bugfix or direct edit; full PRD bypassed');
    });
    const result = check(proposed);
    expect(result.errors).toEqual([]);
    expect(result).toMatchObject({ ok: true, large: true });
    expect(result.warnings).toContain('it adds 1 escalation(s)');
    expect(result.changedLines).toBeGreaterThan(3);
  });

  it('refuses to remove or alter an escalation', () => {
    const removed = withRouting((b) => must(b, "    - when: \"stages.triage.risk == 'high'\"\n      approval: true\n", '    - when: "false"\n      approval: true\n'));
    expect(check(removed).errors.join(' ')).toMatch(/removes or changes escalation 1/);
    const weakened = withRouting((b) => must(b, "stages.triage.risk == 'high'", "stages.triage.risk == 'critical'"));
    expect(check(weakened).errors.join(' ')).toMatch(/escalations may only be added/);
  });

  it('refuses to add or remove an archetype', () => {
    const added = withRouting((b) => `${b.replace(/\n+$/, '\n')}`.replace('  archetypes:\n', '  archetypes:\n    LIGHTWEIGHT:\n      stages:\n        software_engineer: true\n'));
    expect(check(added).errors.join(' ')).toMatch(/adds archetype LIGHTWEIGHT/);
    const removed = withRouting((b) => must(b, '    DEVOPS_INFRA:\n      approval: isHighImpact\n      stages:\n        triage: "!isHighImpact"\n        code_review: hasMutations\n        software_engineer: hasMutations\n        devops_review: true\n        quality_gate: true\n', ''));
    expect(check(removed).errors.join(' ')).toMatch(/removes archetype DEVOPS_INFRA/);
  });

  it('keeps an archetype\'s approval rule and lets its stages only grow', () => {
    const approval = withRouting((b) => must(b, '    SECURITY_AUDIT:\n      approval: isHighImpact', '    SECURITY_AUDIT:\n      approval: "false"'));
    expect(check(approval).errors.join(' ')).toMatch(/changes the approval rule of SECURITY_AUDIT/);

    const removedStage = withRouting((b) => must(b, '        lead_architect: true\n        software_engineer: "hasMutations || (text =~ patterns.changeVerb)"\n        devops_review: "hasVerification || (text =~ patterns.changeVerb)"\n        quality_gate: true\n    UI_UX_DESIGN', '        software_engineer: "hasMutations || (text =~ patterns.changeVerb)"\n        devops_review: "hasVerification || (text =~ patterns.changeVerb)"\n        quality_gate: true\n    UI_UX_DESIGN'));
    expect(check(removedStage).errors.join(' ')).toMatch(/removes stage lead_architect from SECURITY_AUDIT/);

    const conditional = withRouting((b) => must(b, '        lead_architect: true\n        software_engineer: "hasMutations || (text =~ patterns.changeVerb)"\n        devops_review: "hasVerification || (text =~ patterns.changeVerb)"\n        quality_gate: true\n    UI_UX_DESIGN', '        lead_architect: hasMutations\n        software_engineer: "hasMutations || (text =~ patterns.changeVerb)"\n        devops_review: "hasVerification || (text =~ patterns.changeVerb)"\n        quality_gate: true\n    UI_UX_DESIGN'));
    expect(check(conditional).errors.join(' ')).toMatch(/weakens stage lead_architect of SECURITY_AUDIT/);

    // Switching a conditional stage on, or adding one, is more care, not less
    const grown = withRouting((b) => must(b, '        devops_review: "hasVerification || (text =~ patterns.changeVerb)"\n        quality_gate: true\n    UI_UX_DESIGN', '        devops_review: true\n        quality_gate: true\n        product_management: true\n    UI_UX_DESIGN'));
    const result = check(grown);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toContain('it adds stage product_management to SECURITY_AUDIT');
  });

  it('refuses a change outside the routing block, however it arrives', () => {
    const outside = base.replace('max_iterations: 3', 'max_iterations: 9');
    const result = check(outside);
    expect(result.errors.join(' ')).toMatch(/outside the routing: block/);
  });

  it('refuses a change to what a run is identified by', () => {
    const event = withRouting((b) => must(b, 'type: INTENT_ROUTING_RESOLVED', 'type: SOMETHING_ELSE'));
    expect(check(event).errors).toContain('routing.event must not change');
    const override = withRouting((b) => must(b, 'override: request.executionArchetype', 'override: "null"'));
    expect(check(override).errors).toContain('routing.override must not change');
  });

  it('refuses a block that is not valid YAML', () => {
    expect(check(withRouting((b) => `${b}  this is: [unclosed\n`)).errors.join(' ')).toMatch(/not valid YAML/);
  });

  it('refuses a new pattern that can stall every request', () => {
    expect(check(withRouting((b) => must(b, '    serverRun:', "    nasty: '^(a+)+$'\n    serverRun:"))).errors.join(' ')).toMatch(/pattern nasty .*exponential/);
    expect(check(withRouting((b) => must(b, '    serverRun:', `    long: '${'a|'.repeat(500)}b'\n    serverRun:`))).errors.join(' ')).toMatch(/pattern long .*characters long/);
    expect(check(withRouting((b) => must(b, '    serverRun:', "    broken: '(unclosed'\n    serverRun:"))).errors.join(' ')).toMatch(/pattern broken .*not a valid regular expression/);
  });

  it('knows an unsafe pattern from a safe one', () => {
    expect(unsafePattern('\\b(hotfix|outage)\\b')).toBeUndefined();
    expect(unsafePattern('^\\W*(?:please\\s+)?(?:list|show)\\b')).toBeUndefined();
    expect(unsafePattern('(x+x+)+y')).toMatch(/exponential/);
  });

  it('lists the stages each archetype declares, for telling what an escalation added', () => {
    const declared = declaredStages(block);
    expect(declared.SECURITY_AUDIT).toEqual(expect.arrayContaining(['lead_architect', 'quality_gate']));
    expect(declared.READ_ONLY_INQUIRY).toEqual(['workspace_inquiry']);
    expect(declaredStages('not: [valid')).toEqual({});
  });
});

describe('judging a change by what it does to requests', () => {
  const plan = (archetype: string, stages: string[], approval = false): PlanView => ({ archetype, stages, approval });
  const two = [CANONICAL_REQUESTS[0], CANONICAL_REQUESTS[1]];

  it('lets plans gain stages and the approval gate', () => {
    const result = comparePlans(two, [plan('A', ['x']), plan('B', ['x', 'y'])], [plan('A', ['x', 'z'], true), plan('C', ['x', 'y'])]);
    expect(result).toEqual({ losses: [], rerouted: 1, gained: 1, total: 2 });
  });

  it('names every request that would lose a stage or the approval gate', () => {
    const result = comparePlans(two, [plan('A', ['x', 'y'], true), plan('B', ['x'])], [plan('A', ['x']), plan('Z', [])]);
    expect(result.losses).toEqual([
      `"${CANONICAL_REQUESTS[0].request.title}" (A -> A) would lose stage y and the approval gate`,
      `"${CANONICAL_REQUESTS[1].request.title}" (B -> Z) would lose stage x`,
    ]);
  });

  it('lists a lost approval gate before a lost stage', () => {
    const result = comparePlans(two, [plan('A', ['x']), plan('B', ['x'], true)], [plan('A', []), plan('B', ['x'])]);
    expect(result.losses).toHaveLength(2);
    expect(result.losses[0]).toMatch(/the approval gate/);
    expect(result.losses[1]).toMatch(/would lose stage x$/);
  });

  it('adds what the profile\'s own runs asked for, once each', () => {
    const corpus = corpusFor(['Add login', '  add LOGIN ', 'Fix typo in README', '']);
    expect(corpus.length).toBe(CANONICAL_REQUESTS.length + 1);
    expect(corpus[corpus.length - 1].request.title).toBe('Add login');
    expect(corpusFor(Array.from({ length: 50 }, (_, i) => `task ${i}`)).length).toBe(CANONICAL_REQUESTS.length + 15);
  });
});

describe('asking a profile where requests would go', () => {
  let dir: string;
  let manager: ProfileManager;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'improvement-routing-'));
    const userDir = path.join(dir, 'profiles');
    fs.mkdirSync(userDir);
    manager = new ProfileManager({
      roots: [
        { dir: BUILTIN_PROFILES_DIR, builtin: true },
        { dir: userDir, builtin: false },
      ],
      refreshMs: 60_000,
    });
    manager.profiles.create({ id: 'mine', name: 'Mine', from: 'godlion' });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const requests = CANONICAL_REQUESTS.map((c) => c.request);
  const plans = (files?: Record<string, string>) => {
    const result = manager.profiles.routePlans('mine', requests, files);
    if (!result.ok) throw new Error(result.errors.join('; '));
    return result.plans;
  };
  const named = (name: string) => CANONICAL_REQUESTS.findIndex((c) => c.name === name);

  it('classifies the canonical requests the way the rules read', () => {
    const current = plans();
    expect(current[named('security-audit')]).toMatchObject({ archetype: 'SECURITY_AUDIT' });
    expect(current[named('security-audit')].stages).toEqual(expect.arrayContaining(['lead_architect', 'quality_gate']));
    expect(current[named('question')]).toMatchObject({ archetype: 'READ_ONLY_INQUIRY', stages: ['workspace_inquiry'] });
    expect(current[named('typo')].archetype).toBe('BUGFIX_OR_QUICK_EDIT');
    expect(current[named('high-impact-feature')].approval).toBe(true);
    expect(current[named('feature')].approval).toBe(false);
  });

  it('shows what a proposed file would do, without saving it, and reports a file that does not build', () => {
    const lazy = withRouting((b) => must(b, '  rules:\n', '  rules:\n    - archetype: BUGFIX_OR_QUICK_EDIT\n      when: "true"\n      reason: Everything is a quick edit\n'));
    const proposed = plans({ [TARGET]: lazy });

    expect(proposed.every((p) => p.archetype === 'BUGFIX_OR_QUICK_EDIT')).toBe(true);
    const verdict = comparePlans(CANONICAL_REQUESTS, plans(), proposed);
    expect(verdict.losses.length).toBeGreaterThan(5);
    expect(verdict.losses.join('\n')).toMatch(/Audit the app for hardcoded credential leaks.*would lose stage/);
    expect(manager.profiles.readFile('mine', TARGET).content).not.toContain('Everything is a quick edit');

    const broken = manager.profiles.routePlans('mine', requests, { [TARGET]: base.replace('routing:', 'routing: [') });
    expect(broken.ok).toBe(false);
  });
});
