import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { PresenceBus, type Happening } from '../src/core/presence/bus.js';
import { SituationModel } from '../src/core/presence/situation.js';
import { CodebaseWatcher, formatCodebaseDelta, resetCodebaseDeltas } from '../src/core/presence/codebase_watch.js';
import { triageCodebaseDelta } from '../src/core/presence/delta_triage.js';
import { assembleIntakeContext } from '../src/core/channels/intake_context.js';
import { BoardStore } from '../src/core/board/store.js';
import { BoardService } from '../src/core/board/service.js';
import { FakeLauncher } from './support/fake_launcher.js';

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) => run('git', args, { cwd }).then((r) => r.stdout.trim());

async function commitFiles(repo: string, files: Record<string, string>, message: string): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(repo, name)), { recursive: true });
    await fs.writeFile(path.join(repo, name), content);
  }
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

describe('Context-Aware Delta Triage & Blast-Radius Briefs', () => {
  let repo: string;

  beforeEach(async () => {
    resetCodebaseDeltas();
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'delta-triage-'));
    await git(repo, 'init', '-q', '-b', 'main');
    await git(repo, 'config', 'user.email', 't@example.com');
    await git(repo, 'config', 'user.name', 't');
    await commitFiles(repo, { 'README.md': 'init\n' }, 'init');
  });

  afterEach(async () => {
    resetCodebaseDeltas();
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('flags authz/trust/security risks and sensitive profiles without calling an LLM', async () => {
    const secBrief = await triageCodebaseDelta(repo, ['src/core/security/rbac.ts', 'src/core/a2a/trust.ts']);
    expect(secBrief.riskTier).toBe('high');
    expect(secBrief.riskDomains).toEqual(expect.arrayContaining(['security', 'authz', 'trust']));
    expect(secBrief.summary).toContain('[HIGH:');

    const profileBrief = await triageCodebaseDelta(
      repo,
      ['src/profiles/serafort/workflows/enterprise/pipeline.yaml'],
      { sensitiveProfileIds: ['serafort', 'godlion'] }
    );
    expect(profileBrief.riskTier).toBe('high');
    expect(profileBrief.sensitiveProfiles).toEqual(['serafort']);
    expect(profileBrief.summary).toContain('sensitive profile(s): serafort');

    const docsBrief = await triageCodebaseDelta(repo, ['README.md', 'docs/guide.md']);
    expect(docsBrief.riskTier).toBe('low');
    expect(docsBrief.riskDomains).toEqual([]);
  });

  it('escalates risk tier and attaches shared junctions from graphify AST blast radius', async () => {
    const brief = await triageCodebaseDelta(repo, ['src/core/channels/gateway.ts'], {
      blastRadius: async () => ({
        riskTier: 'critical',
        affectedNodeCount: 18,
        sharedNodes: ['ChannelGateway', 'TurnStatus'],
      }),
    });
    expect(brief.riskTier).toBe('critical');
    expect(brief.affectedNodeCount).toBe(18);
    expect(brief.sharedNodes).toEqual(['ChannelGateway', 'TurnStatus']);
    expect(brief.summary).toContain('CRITICAL');
    expect(brief.summary).toContain('18 graph node(s)');
  });

  it('surfaces high-risk codebase deltas in PresenceBus, SituationModel, and intake context with zero board tasks', async () => {
    const bus = new PresenceBus();
    const events: Happening[] = [];
    bus.subscribe((e) => events.push(e));
    const situation = new SituationModel({ bus }).start();

    const watcher = new CodebaseWatcher({ bus, roots: () => [repo], debounceMs: 0, cooldownMs: 0, log: () => undefined });
    await watcher.start();
    await commitFiles(repo, { 'src/core/security/dpop_guard.ts': 'export const ok = true;\n' }, 'update security guard');
    const delta = await watcher.flush(path.resolve(repo));
    watcher.stop();

    expect(delta?.triage?.riskTier).toBe('high');
    expect(formatCodebaseDelta(delta!)).toContain('risk [HIGH:');

    const updatedEvent = events.find((e) => e.kind === 'codebase.updated') as Extract<Happening, { kind: 'codebase.updated' }>;
    expect(updatedEvent.riskTier).toBe('high');
    expect(updatedEvent.riskDomains).toEqual(expect.arrayContaining(['security', 'authz']));
    expect(situation.hasNotableUnseen()).toBe(true);
    expect(situation.lines('brief').join('\n')).toContain('[HIGH: security, authz]');

    const board = new BoardService({ store: new BoardStore(':memory:'), launcher: new FakeLauncher(), artifactsOf: async () => [], log: () => undefined });
    const packet = await assembleIntakeContext({ queryText: 'what changed in security?', workspaceRoot: repo, board, timeoutMs: 100 });
    expect(packet.codebaseChanges).toContain('risk [HIGH:');
    expect(packet.summary).toContain('Recent codebase changes');
    expect(board.snapshot().tasks).toHaveLength(0);
  });
});
