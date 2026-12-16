import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import { BUILTIN_PROFILES_DIR, SELF_IMPROVEMENT_PROFILES_DIR } from '../src/core/app/profile.js';
import { createWorkflowHost } from '../src/core/app/host.js';
import { ProfileManager } from '../src/core/server/profile_manager.js';
import { createServer } from '../src/core/server/index.js';
import { ImprovementStore, useImprovementStore } from '../src/core/improvement/store.js';
import { ImprovementService, useImprovementService } from '../src/core/improvement/service.js';

const REPO = path.resolve(__dirname, '..');

const VALID_TOOL_SOURCE = [
  "import type { OperationHandler } from '../../pipelines/engine.js';",
  '',
  'export const operations: Record<string, OperationHandler> = {',
  '  mock_upgrade_tool: (args: { text?: unknown }) => ({ processed: String(args.text ?? "").toUpperCase() }),',
  '};',
  '',
].join('\n');

const VALID_TOOL_TEST = [
  "import { describe, it, expect } from 'vitest';",
  "import { operations } from '../src/core/app/ops/mock_upgrade_tool.js';",
  '',
  "describe('mock_upgrade_tool', () => {",
  "  it('processes text', () => {",
  "    expect(operations.mock_upgrade_tool({ text: 'hello' }, {} as any)).toEqual({ processed: 'HELLO' });",
  '  });',
  '});',
  '',
].join('\n');

let testDir: string;
let fakeRepoRoot: string;
let manager: ProfileManager;
let store: ImprovementStore;
let service: ImprovementService;
let servers: Array<ReturnType<typeof createServer>> = [];

beforeEach(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-upgrade-test-'));
  fakeRepoRoot = path.join(testDir, 'repo');
  fs.mkdirSync(path.join(fakeRepoRoot, 'src/core/app/ops'), { recursive: true });
  fs.mkdirSync(path.join(fakeRepoRoot, 'test'), { recursive: true });

  // Copy real host.ts to fake repo
  const realHost = fs.readFileSync(path.join(REPO, 'src/core/app/host.ts'), 'utf8');
  fs.writeFileSync(path.join(fakeRepoRoot, 'src/core/app/host.ts'), realHost, 'utf8');

  const userProfilesDir = path.join(testDir, 'profiles');
  fs.mkdirSync(userProfilesDir);

  store = new ImprovementStore();
  useImprovementStore(store);

  manager = new ProfileManager({
    roots: [
      { dir: BUILTIN_PROFILES_DIR, builtin: true },
      { dir: SELF_IMPROVEMENT_PROFILES_DIR, builtin: true },
      { dir: userProfilesDir, builtin: false },
    ],
    refreshMs: 60_000,
  });
  manager.profiles.create({ id: 'custom-team', name: 'Custom Team', from: 'godlion' });

  service = new ImprovementService(
    manager.profiles,
    () => store,
    { repoRoot: fakeRepoRoot, operationNames: () => Object.keys(createWorkflowHost().operations) }
  );
  useImprovementService(service);
});

afterEach(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  servers = [];
  useImprovementService(undefined);
  useImprovementStore(new ImprovementStore());
  fs.rmSync(testDir, { recursive: true, force: true });
});

describe('Autonomous Self-Upgrade Engine', () => {
  it('loads improver profile with autonomous governance', () => {
    const view = manager.profiles.manifest('improver');
    expect(view.resolved).toBeDefined();
    expect(view.resolved!.governance.mode).toBe('autonomous');
    expect(view.resolved!.governance.approverRole).toBe('owner');
    expect(view.resolved!.humanApproval).toBe('none');
  });

  it('notifies listeners when a proposal is registered', async () => {
    const received: number[] = [];
    const unsubscribe = service.onProposal((p) => {
      received.push(p.id);
    });

    const proposal = service.proposeTool({
      profile: 'custom-team',
      name: 'mock_upgrade_tool',
      source: VALID_TOOL_SOURCE,
      test: VALID_TOOL_TEST,
      rationale: 'Autonomous upgrade test',
    });

    expect(received).toContain(proposal.id);
    unsubscribe();
  });

  it('successfully applies a level 3 engine tool proposal with applyProposal (skipQualityGate for mock repo)', async () => {
    const proposal = service.proposeTool({
      profile: 'custom-team',
      name: 'mock_upgrade_tool',
      source: VALID_TOOL_SOURCE,
      test: VALID_TOOL_TEST,
      rationale: 'Need uppercase processor',
    });

    expect(proposal.status).toBe('pending');

    const opsPath = path.join(fakeRepoRoot, 'src/core/app/ops/mock_upgrade_tool.ts');
    const testPath = path.join(fakeRepoRoot, 'test/mock_upgrade_tool.test.ts');
    const hostPath = path.join(fakeRepoRoot, 'src/core/app/host.ts');

    expect(fs.existsSync(opsPath)).toBe(false);
    expect(fs.existsSync(testPath)).toBe(false);

    const applied = await service.applyProposal(proposal.id, {
      decidedBy: 'autonomous-pipeline',
      note: 'Auto applied by test',
      skipQualityGate: true,
    });

    expect(applied.status).toBe('applied');
    expect(fs.existsSync(opsPath)).toBe(true);
    expect(fs.existsSync(testPath)).toBe(true);
    expect(fs.readFileSync(opsPath, 'utf8')).toBe(VALID_TOOL_SOURCE);
    expect(fs.readFileSync(testPath, 'utf8')).toBe(VALID_TOOL_TEST);
    expect(fs.readFileSync(hostPath, 'utf8')).toContain('mockUpgradeToolOperations');
  });

  it('applies level 3 proposals via POST /api/improvements/:id/apply', async () => {
    const server = createServer(manager, { improvements: service });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;

    const proposal = service.proposeTool({
      profile: 'custom-team',
      name: 'mock_upgrade_tool',
      source: VALID_TOOL_SOURCE,
      test: VALID_TOOL_TEST,
      rationale: 'API test proposal',
    });

    const res = await fetch(`http://127.0.0.1:${port}/api/improvements/${proposal.id}/apply`, {
      method: 'POST',
      headers: { 'x-pipeline-client': 'ui', 'content-type': 'application/json' },
      body: JSON.stringify({ decidedBy: 'auto-agent', note: 'Testing HTTP apply', skipQualityGate: true }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.proposal).toMatchObject({
      id: proposal.id,
      status: 'applied',
      decidedBy: 'auto-agent',
    });

    const opsPath = path.join(fakeRepoRoot, 'src/core/app/ops/mock_upgrade_tool.ts');
    expect(fs.existsSync(opsPath)).toBe(true);
  });

  it('applies level 1 and 2 proposals transparently via applyProposal', async () => {
    const target = 'agents/triage.md';
    const originalContent = manager.profiles.readFile('custom-team', target).content;
    const promptProposal = service.proposePrompt({
      profile: 'custom-team',
      target,
      newContent: `${originalContent.trimEnd()}\nBe concise and direct.\n`,
      rationale: 'Enhance clarity',
    });

    expect(promptProposal.status).toBe('pending');
    const applied = await service.applyProposal(promptProposal.id, { decidedBy: 'auto-evaluator' });
    expect(applied.status).toBe('applied');
    expect(manager.profiles.readFile('custom-team', target).content).toContain('Be concise and direct.');
  });

  it('rolls back written files and marks proposal invalid if Quality Gate fails', async () => {
    const proposal = service.proposeTool({
      profile: 'custom-team',
      name: 'broken_tool',
      source: VALID_TOOL_SOURCE.replace('mock_upgrade_tool', 'broken_tool'),
      test: VALID_TOOL_TEST.replace(/mock_upgrade_tool/g, 'broken_tool'),
      rationale: 'Failure test',
    });

    const opsPath = path.join(fakeRepoRoot, 'src/core/app/ops/broken_tool.ts');
    const testPath = path.join(fakeRepoRoot, 'test/broken_tool.test.ts');
    const hostPath = path.join(fakeRepoRoot, 'src/core/app/host.ts');
    const hostOriginal = fs.readFileSync(hostPath, 'utf8');

    // fakeRepoRoot lacks node_modules / vitest, so Quality Gate will fail as expected
    await expect(service.applyProposal(proposal.id)).rejects.toThrow(/Quality Gate failed/);

    expect(fs.existsSync(opsPath)).toBe(false);
    expect(fs.existsSync(testPath)).toBe(false);
    expect(fs.readFileSync(hostPath, 'utf8')).toBe(hostOriginal);

    const stored = service.get(proposal.id);
    expect(stored.status).toBe('invalid');
    expect(stored.note).toMatch(/Quality Gate failed/);
  });

  it('runs reflect workflow with autoApply to automatically apply tool proposal', async () => {
    store.recordRun({
      initiativeId: 'run-prev-1',
      profile: 'custom-team',
      workspace: '/w',
      archetype: 'ENGINEERING_FEATURE',
      activeAgents: [],
      status: 'FAILED_EXECUTION',
      gatePassed: false,
      attempts: 3,
      durationMs: 5,
      title: 'Summarize changelog',
      error: 'Words were counted incorrectly',
    });

    let runAgentCalled = false;
    const testManager = new ProfileManager({
      roots: [
        { dir: BUILTIN_PROFILES_DIR, builtin: true },
        { dir: SELF_IMPROVEMENT_PROFILES_DIR, builtin: true },
        { dir: path.join(testDir, 'profiles'), builtin: false },
      ],
      refreshMs: 60_000,
      runAgent: (async (_agent: any, _prompt: any) => {
        runAgentCalled = true;
        return JSON.stringify({
          change: true,
          name: 'mock_upgrade_tool',
          source: VALID_TOOL_SOURCE,
          test: VALID_TOOL_TEST,
          rationale: 'Automated word counting tool needed',
        });
      }) as any,
    });

    const workflowService = new ImprovementService(
      testManager.profiles,
      () => store,
      { repoRoot: fakeRepoRoot, operationNames: () => Object.keys(createWorkflowHost().operations) }
    );
    useImprovementService(workflowService);

    const improverApp = testManager.get('improver');
    const report: any = await improverApp.service.submit(
      {
        initiativeId: 'auto-reflect-1',
        title: 'Autonomous tool upgrade',
        description: 'Auto propose and apply tool',
        requestedBy: 'operator',
        targetDirectory: 'custom-team/tools',
        autoApply: true,
        skipQualityGate: true,
      } as any,
      () => {}
    );

    expect(runAgentCalled).toBe(true);
    expect(report.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(report.summary).toContain('was applied and verified by Quality Gate');
    const [appliedProposal] = workflowService.list({ profile: 'custom-team' });
    expect(appliedProposal.status).toBe('applied');
  });
});

