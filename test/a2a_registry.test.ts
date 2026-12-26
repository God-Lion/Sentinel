import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_PROFILES_DIR, REPO_ROOT, discoverProfiles } from '../src/core/app/profile.js';
import { CapabilityRegistry, loadRegistry } from '../src/core/a2a/index.js';

// The suites point PIPELINE_PROFILES_DIR away from the repo's profiles/, so the shipped file and folders are named outright
const REPO_PROFILES = join(REPO_ROOT, 'profiles');
const SHIPPED = {
  file: join(REPO_PROFILES, 'registry.yaml'),
  roots: [
    { dir: BUILTIN_PROFILES_DIR, builtin: true },
    { dir: REPO_PROFILES, builtin: false },
  ],
};

describe('SERAPH capabilities registry: the shipped file', () => {
  it('covers every routable profile with no problems', () => {
    const { registry, problems } = loadRegistry(SHIPPED);
    expect(problems).toEqual([]);
    expect(registry.list().map((e) => e.id).sort()).toEqual(
      [
        'accounting',
        'architecture',
        'arelis',
        'corporate-governance',
        'general-it',
        'godlion',
        'media-production',
        'project-management',
        'research-and-writing',
        'serafort',
        'software-engineering',
      ].sort(),
    );
    // The assistant is the router, not a target
    expect(registry.has('assistant')).toBe(false);
  });

  it('finds the profiles and agents that offer a capability', () => {
    const { registry } = loadRegistry(SHIPPED);
    const found = registry.findByCapability('Invoicing');
    expect(found.profiles.map((p) => p.id)).toEqual(['accounting']);
    expect(registry.findByCapability('code-review').agents).toEqual(
      expect.arrayContaining([
        { profile: 'software-engineering', agent: 'code-reviewer' },
        { profile: 'godlion', agent: 'code-reviewer' },
      ]),
    );
    expect(registry.findByCapability('nothing-like-this')).toEqual({ profiles: [], agents: [] });
  });

  it('describes itself for a prompt, one block per profile', () => {
    const text = loadRegistry(SHIPPED).registry.describe();
    expect(text).toMatch(/^- accounting: /m);
    expect(text).toMatch(/capabilities: invoicing, audit/);
  });

  it('discovers built-in serafort and godlion unambiguously with zero profile collisions', () => {
    const { profiles, problems } = discoverProfiles(SHIPPED.roots);
    expect(problems).toEqual([]);
    expect(profiles.get('serafort')?.builtin).toBe(true);
    expect(profiles.get('serafort')?.dir).toContain('src');
    expect(profiles.get('godlion')?.builtin).toBe(true);
    expect(profiles.get('godlion')?.dir).toContain('src');
  });

  it('surfaces simulated user/built-in profile-id collisions in loadRegistry problems', () => {
    const collisionDir = mkdtempSync(join(tmpdir(), 'a2a-collision-'));
    try {
      const fakeUser = join(collisionDir, 'profiles');
      mkdirSync(join(fakeUser, 'serafort'), { recursive: true });
      writeFileSync(join(fakeUser, 'serafort', 'profile.yaml'), 'version: 1\nid: serafort\nname: Shadow\nworkflow: enterprise\n');
      const result = loadRegistry({
        file: join(REPO_PROFILES, 'registry.yaml'),
        roots: [
          { dir: BUILTIN_PROFILES_DIR, builtin: true },
          { dir: fakeUser, builtin: false },
        ],
      });
      expect(result.problems.some((p) => p.id === 'serafort' && /profile-id collision/i.test(p.error))).toBe(true);
      expect(result.registry.has('serafort')).toBe(true);
    } finally {
      rmSync(collisionDir, { recursive: true, force: true });
    }
  });
});

describe('SERAPH capabilities registry: checks against the profiles on disk', () => {
  let dir: string;
  let roots: Array<{ dir: string; builtin: boolean }>;

  const writeProfile = (id: string, agents: string[] = []) => {
    const folder = join(dir, 'profiles', id);
    mkdirSync(join(folder, 'agents'), { recursive: true });
    writeFileSync(join(folder, 'profile.yaml'), `version: 1\nid: ${id}\nname: ${id}\nworkflow: w\n`);
    for (const agent of agents) writeFileSync(join(folder, 'agents', `${agent}.md`), `---\nname: ${agent}\n---\n`);
  };
  const writeRegistry = (yaml: string) => {
    const file = join(dir, 'registry.yaml');
    writeFileSync(file, yaml);
    return file;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'a2a-registry-'));
    mkdirSync(join(dir, 'profiles'), { recursive: true });
    roots = [{ dir: join(dir, 'profiles'), builtin: false }];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('registers a new profile without any code change', () => {
    writeProfile('legal', ['contract-reviewer']);
    const file = writeRegistry(`
version: 1
entries:
  - id: legal
    summary: Contracts and legal review.
    capabilities: [contract-review]
    agents: [{ name: contract-reviewer, capabilities: [contract-review] }]
`);
    const { registry, problems } = loadRegistry({ file, roots });
    expect(problems).toEqual([]);
    expect(registry.get('legal')).toMatchObject({ summary: 'Contracts and legal review.', sla: { typical_seconds: 120, max_seconds: 900 } });
    expect(registry.findByCapability('contract-review').agents).toEqual([{ profile: 'legal', agent: 'contract-reviewer' }]);
  });

  it('reports a profile nobody registered, unless it is on the ignore list', () => {
    writeProfile('legal');
    writeProfile('assistant');
    const file = writeRegistry('version: 1\nignore: [assistant]\nentries: []\n');
    const { problems } = loadRegistry({ file, roots });
    expect(problems).toEqual([{ id: 'legal', error: expect.stringMatching(/no registry entry/) }]);
  });

  it('drops an entry whose profile is gone, and keeps the others', () => {
    writeProfile('legal');
    const file = writeRegistry(`
version: 1
entries:
  - { id: ghost, summary: Gone., capabilities: [haunting] }
  - { id: legal, summary: Contracts., capabilities: [contract-review] }
`);
    const { registry, problems } = loadRegistry({ file, roots });
    expect(registry.list().map((e) => e.id)).toEqual(['legal']);
    expect(problems).toEqual([{ id: 'ghost', error: expect.stringMatching(/no profile "ghost"/) }]);
  });

  it('keeps an entry whose agent is missing, minus that agent', () => {
    writeProfile('legal', ['contract-reviewer']);
    const file = writeRegistry(`
version: 1
entries:
  - id: legal
    summary: Contracts.
    capabilities: [contract-review]
    agents:
      - { name: contract-reviewer, capabilities: [contract-review] }
      - { name: negotiator, capabilities: [negotiation] }
`);
    const { registry, problems } = loadRegistry({ file, roots });
    expect(registry.get('legal')?.agents.map((a) => a.name)).toEqual(['contract-reviewer']);
    expect(problems).toEqual([{ id: 'legal', error: expect.stringMatching(/negotiator/) }]);
  });

  it('drops an invalid entry with the reason, and a duplicate', () => {
    writeProfile('legal');
    const file = writeRegistry(`
version: 1
entries:
  - { id: legal, summary: Contracts., capabilities: [Contract Review] }
  - { id: legal, summary: Contracts., capabilities: [contract-review] }
  - { id: legal, summary: Again., capabilities: [other] }
`);
    const { registry, problems } = loadRegistry({ file, roots });
    expect(problems[0].error).toMatch(/capabilities\.0/);
    expect(problems[1].error).toMatch(/more than once/);
    expect(registry.get('legal')?.capabilities).toEqual(['contract-review']);
  });

  it('gives an empty registry and a problem for a missing, broken or wrongly versioned file', () => {
    for (const content of [null, 'entries: [', 'version: 2\nentries: []\n']) {
      const file = join(dir, `r-${Math.random().toString(36).slice(2)}.yaml`);
      if (content !== null) writeFileSync(file, content);
      const { registry, problems } = loadRegistry({ file, roots });
      expect(registry.list()).toEqual([]);
      expect(problems[0].id).toBe('(file)');
    }
  });

  it('is an ordinary class: a registry can be built in memory', () => {
    const registry = new CapabilityRegistry();
    expect(registry.list()).toEqual([]);
    expect(registry.capabilities()).toEqual([]);
  });
});
