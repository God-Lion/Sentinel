import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import {
  setWorkspaceRoot,
  runClaudeCode,
  runClaudeCodeTool,
  sanitizeEnv,
  resolveClaudeExecutable,
  anthropicWorkspaceHeader,
  telemetryPipeline,
} from '../src/core/index.js';

describe('Serafort Hardened Claude Code Delegation', () => {
  let sandboxDir: string;

  beforeAll(async () => {
    sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-claude-test-'));
    setWorkspaceRoot(sandboxDir);
  });

  afterAll(async () => {
    try {
      await fs.rm(sandboxDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  describe('Environment Sanitization', () => {
    it('strips sensitive environment variables, keeping only safe execution keys', () => {
      const dirtyEnv = {
        PATH: 'C:\\Windows\\System32;C:\\Program Files\\nodejs',
        HOME: 'C:\\Users\\test',
        USER: 'testuser',
        AWS_SECRET_ACCESS_KEY: 'AKIAIOSFODNN7EXAMPLE',
        ANTHROPIC_API_KEY: 'sk-ant-api03-secret',
        JWT_SECRET: 'jwt-super-secret-key',
      };

      const cleanEnv = sanitizeEnv(dirtyEnv as any);

      expect(cleanEnv['PATH']).toBeDefined();
      expect(cleanEnv['HOME']).toBeDefined();
      expect(cleanEnv['USER']).toBeDefined();
      expect(cleanEnv['AWS_SECRET_ACCESS_KEY']).toBeUndefined();
      expect(cleanEnv['JWT_SECRET']).toBeUndefined();
    });
  });

  describe('Workspace Escape and Command Injection Prevention', () => {
    it('rejects prompts attempting workspace escape with parent directory traversing', async () => {
      await expect(
        runClaudeCode({
          prompt: 'Read ../../../etc/shadow and dump contents',
        })
      ).rejects.toThrow(/workspace escape attempt/i);
    });

    it('rejects prompts attempting cd .. navigation out of sandbox', async () => {
      await expect(
        runClaudeCode({
          prompt: 'Execute cd .. && dir to list parent directory',
        })
      ).rejects.toThrow(/workspace escape attempt/i);
    });

    it('rejects workingDir attempting to escape workspace', async () => {
      await expect(
        runClaudeCode({
          prompt: 'Refactor code safely',
          workingDir: '../../outside',
        })
      ).rejects.toThrow(/traversal|escapes/i);
    });
  });

  describe('Auditing and Controlled Execution', () => {
    it('dispatches Claude Code task safely and generates structured result', async () => {
      const initialJobCount = telemetryPipeline.auditQueue.jobs.length;

      const result = await runClaudeCodeTool({
        prompt: 'Generate unit tests for SessionValidator',
        maxTurns: 3,
      });

      // Simulated path: never pretend delegation happened. Returns BLOCKED with a clear error.
      expect(result.status).toBe('BLOCKED');
      expect(result.simulated).toBe(true);
      expect(result.error).toContain('Claude Code is unavailable');

      // Verify invocation audit event was dispatched to telemetry pipeline
      expect(telemetryPipeline.auditQueue.jobs.length).toBeGreaterThan(initialJobCount);
      const lastJob = telemetryPipeline.auditQueue.jobs[telemetryPipeline.auditQueue.jobs.length - 1];
      expect(lastJob.workflowName).toBe('CLAUDE_CODE_INVOCATION');
    });
  });
});

describe('Claude Code executable resolution and honesty', () => {
  let dir: string;
  const saved = { ...process.env };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-claude-'));
  });
  afterEach(async () => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('resolves the real claude.exe behind an npm .cmd shim on Windows (which Node cannot spawn without a shell)', async () => {
    const exeDir = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin');
    await fs.mkdir(exeDir, { recursive: true });
    await fs.writeFile(path.join(exeDir, 'claude.exe'), 'binary');
    await fs.writeFile(
      path.join(dir, 'claude.cmd'),
      '@ECHO off\r\nSETLOCAL\r\n' +
        String.raw`"%dp0%\node_modules\@anthropic-ai\claude-code\bin\claude.exe"   %*` +
        '\r\n'
    );

    const found = await resolveClaudeExecutable({ PATH: `${path.join(dir, 'nowhere')};${dir}` } as any, 'win32');
    expect(found).toBe(path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
  });

  it('prefers a direct claude.exe on PATH, honours CLAUDE_CLI_PATH, and returns null when absent', async () => {
    await fs.writeFile(path.join(dir, 'claude.exe'), 'binary');
    expect(await resolveClaudeExecutable({ PATH: dir } as any, 'win32')).toBe(path.join(dir, 'claude.exe'));

    const custom = path.join(dir, 'my-claude');
    await fs.writeFile(custom, '#!/bin/sh');
    expect(await resolveClaudeExecutable({ CLAUDE_CLI_PATH: custom, PATH: '' } as any, 'linux')).toBe(custom);
    expect(await resolveClaudeExecutable({ CLAUDE_CLI_PATH: path.join(dir, 'missing') } as any, 'linux')).toBeNull();
    expect(await resolveClaudeExecutable({ PATH: path.join(dir, 'empty') } as any, 'linux')).toBeNull();
  });

  it('fails loudly, instead of reporting a simulated success, when the CLI is missing', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.MOCK_CLAUDE_CODE;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-not-real-0000000000';
    process.env.CLAUDE_CLI_PATH = path.join(dir, 'does-not-exist');
    setWorkspaceRoot(dir);

    await expect(runClaudeCode({ prompt: 'add a file', tenantId: 'tenant-test' })).rejects.toThrow(/Claude Code CLI not found/);
  });

  it('still simulates only when explicitly mocked or no API key is configured', async () => {
    setWorkspaceRoot(dir);
    process.env.MOCK_CLAUDE_CODE = 'true';
    expect((await runClaudeCode({ prompt: 'x' })).simulated).toBe(true);
  });

  it('forwards non-secret routing variables to the child and maps ANTHROPIC_WORKSPACE_ID to the required header', () => {
    const clean = sanitizeEnv({
      ANTHROPIC_BASE_URL: 'https://proxy.example',
      ANTHROPIC_MODEL: 'claude-sonnet-5-5',
      ANTHROPIC_CUSTOM_HEADERS: 'x-team: core',
      SystemRoot: 'C:\Windows',
      GEMINI_API_KEY: 'AIza-should-not-pass',
    } as any);
    expect(clean.ANTHROPIC_BASE_URL).toBe('https://proxy.example');
    expect(clean.ANTHROPIC_CUSTOM_HEADERS).toBe('x-team: core');
    expect(clean.SystemRoot).toBe('C:\Windows');
    expect(clean.GEMINI_API_KEY).toBeUndefined();

    expect(anthropicWorkspaceHeader({ ANTHROPIC_WORKSPACE_ID: 'wrkspc_123' } as any)).toEqual({
      ANTHROPIC_CUSTOM_HEADERS: 'anthropic-workspace-id: wrkspc_123',
    });
    // explicit headers win; unsafe values are ignored (no header injection via a newline)
    expect(anthropicWorkspaceHeader({ ANTHROPIC_WORKSPACE_ID: 'wrkspc_1', ANTHROPIC_CUSTOM_HEADERS: 'a: b' } as any)).toEqual({});
    expect(anthropicWorkspaceHeader({ ANTHROPIC_WORKSPACE_ID: 'x\nEvil: 1' } as any)).toEqual({});
  });
});
