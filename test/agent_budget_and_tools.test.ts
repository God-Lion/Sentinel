import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { setWorkspaceRoot, setRepoPath, listWorkspaceDirTool, resolveWorkspacePath } from '../src/core/index.js';
import { turnTimeoutMs, DEFAULT_TURN_TIMEOUT_MS, WRITER_TURN_TIMEOUT_MS, maxLlmCalls, DEFAULT_MAX_LLM_CALLS, WRITER_MAX_LLM_CALLS } from '../src/core/server/agent_runner.js';
import { invokeTool } from '../src/core/utils/tool_helper.js';
import { resetRunGuards } from '../src/core/runtime/run_guards.js';
import { godlion } from './support/apps.js'; // the application whose agents these tests use

const { getAgent } = godlion;
const softwareEngineerAgent = getAgent('software-engineer');
const systemArchitectAgent = getAgent('system-architect');
const workspaceAnalystAgent = getAgent('workspace-analyst');
const devOpsAgent = getAgent('dev-ops');

describe('per-agent time budget', () => {
  const tools = (...names: string[]) => ({ tools: names.map((name) => ({ name })) });

  it('gives agents that write files or run Claude Code the larger budget', () => {
    expect(turnTimeoutMs(tools('read_workspace_file', 'write_workspace_file'), {})).toBe(WRITER_TURN_TIMEOUT_MS);
    expect(turnTimeoutMs(tools('run_claude_code'), {})).toBe(WRITER_TURN_TIMEOUT_MS);
    expect(turnTimeoutMs(tools('write_serafort_file'), {})).toBe(WRITER_TURN_TIMEOUT_MS);
  });

  it('keeps read-only agents on the short budget', () => {
    expect(turnTimeoutMs(tools('read_workspace_file', 'list_workspace_directory', 'graphify_query'), {})).toBe(DEFAULT_TURN_TIMEOUT_MS);
    expect(turnTimeoutMs({}, {})).toBe(DEFAULT_TURN_TIMEOUT_MS);
    expect(turnTimeoutMs({ tools: [undefined, null] }, {})).toBe(DEFAULT_TURN_TIMEOUT_MS);
  });

  it('applies to the real agents: only the engineer builds, so only it gets the long budget', () => {
    expect(turnTimeoutMs(softwareEngineerAgent as any, {})).toBe(WRITER_TURN_TIMEOUT_MS);
    for (const reviewer of [systemArchitectAgent, workspaceAnalystAgent, devOpsAgent]) {
      expect(turnTimeoutMs(reviewer as any, {}), reviewer.name).toBe(DEFAULT_TURN_TIMEOUT_MS);
    }
  });

  it('honours overrides and ignores invalid ones', () => {
    expect(turnTimeoutMs(tools('write_workspace_file'), { PIPELINE_WRITER_TIMEOUT_MS: '900000' } as any)).toBe(900_000);
    expect(turnTimeoutMs(tools('read_workspace_file'), { PIPELINE_AGENT_TIMEOUT_MS: '60000' } as any)).toBe(60_000);
    // Each override only affects its own kind of agent
    expect(turnTimeoutMs(tools('write_workspace_file'), { PIPELINE_AGENT_TIMEOUT_MS: '60000' } as any)).toBe(WRITER_TURN_TIMEOUT_MS);
    for (const bad of ['', '0', '-5', 'abc', ' ']) {
      expect(turnTimeoutMs(tools('write_workspace_file'), { PIPELINE_WRITER_TIMEOUT_MS: bad } as any), bad).toBe(WRITER_TURN_TIMEOUT_MS);
    }
  });
});

describe('per-agent model-call budget', () => {
  const tools = (...names: string[]) => ({ tools: names.map((name) => ({ name })) });

  it('gives writers more calls than read-only agents', () => {
    expect(maxLlmCalls(tools('read_workspace_file', 'write_workspace_file'), {})).toBe(WRITER_MAX_LLM_CALLS);
    expect(maxLlmCalls(tools('read_workspace_file'), {})).toBe(DEFAULT_MAX_LLM_CALLS);
    expect(maxLlmCalls(softwareEngineerAgent as any, {})).toBe(WRITER_MAX_LLM_CALLS);
    expect(maxLlmCalls(systemArchitectAgent as any, {})).toBe(DEFAULT_MAX_LLM_CALLS);
  });

  it('honours MAX_LLM_CALLS_PER_TURN and ignores invalid values', () => {
    expect(maxLlmCalls(tools('write_workspace_file'), { MAX_LLM_CALLS_PER_TURN: '80' } as any)).toBe(80);
    for (const bad of ['', '0', '-5', 'abc']) {
      expect(maxLlmCalls(tools('write_workspace_file'), { MAX_LLM_CALLS_PER_TURN: bad } as any), bad).toBe(WRITER_MAX_LLM_CALLS);
    }
  });
});

describe('list_workspace_directory with a blank path', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-list-'));
    await fs.mkdir(path.join(dir, 'src'));
    await fs.writeFile(path.join(dir, 'README.md'), 'x');
    setWorkspaceRoot(dir);
    setRepoPath(dir);
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  const names = async (args: Record<string, unknown>) => {
    resetRunGuards();
    const res: any = await invokeTool(listWorkspaceDirTool as any, args);
    return { status: res.status, names: (res.entries ?? []).map((e: any) => e.name).sort() };
  };

  it('lists the workspace root when the model sends an empty or blank path', async () => {
    const root = { status: 'SUCCESS', names: ['README.md', 'src'] };
    expect(await names({ path: '' })).toEqual(root);
    expect(await names({ path: '   ' })).toEqual(root);
    expect(await names({ dirPath: '' })).toEqual(root);
    expect(await names({})).toEqual(root);
  });

  it('still lists a named folder, and prefers a non-blank alias over a blank path', async () => {
    expect(await names({ path: 'src' })).toEqual({ status: 'SUCCESS', names: [] });
    await fs.writeFile(path.join(dir, 'src', 'a.ts'), 'x');
    expect(await names({ path: '', dirPath: 'src' })).toEqual({ status: 'SUCCESS', names: ['a.ts'] });
  });

  it('keeps the strict validator strict for everything else', async () => {
    expect(() => resolveWorkspacePath(dir, '')).toThrow(/empty path/);
    await expect(invokeTool(listWorkspaceDirTool as any, { path: '../outside' })).rejects.toThrow();
  });
});
