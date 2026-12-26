import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import * as fs from 'fs/promises';
import * as path from 'path';
import { spawn } from 'child_process';
import { telemetryPipeline } from '../telemetry/event_stream.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { getActiveJournal } from './workspace_journal.js';
import { getRunScope } from './run_scope.js';
import { getRequestTenant } from '../tenancy/tenant_context.js';
import {
  CLAUDE_DEFAULT_ALLOWED_TOOLS,
  CLAUDE_DEFAULT_MAX_TURNS,
  CLAUDE_DEFAULT_TIMEOUT_MS,
} from '../config/env_defaults.js';
import { assertWritable, withProtectedTrees } from './protected_paths.js';
import { assertNotDenied } from './change_policy.js';
import { checkCapability } from '../security/trust_tiers.js';
import { assertNoSymlinkEscape, resolveWorkspacePath } from '../tools/pathSecurity.js';
import { makeCallableTool } from './tool_wrap.js';
import {
  anthropicWorkspaceHeader,
  sanitizeEnv,
  type ClaudeCodeExecutionParams,
  type ClaudeCodeExecutionResult,
} from './claude_env.js';

const fileExists = (p: string) => fs.access(p).then(() => true, () => false);

/**
 * Finds the Claude Code executable so it can be spawned directly, without a shell (the prompt is
 * arbitrary text, so shell quoting is not an option). On Windows the npm install exposes a
 * `claude.cmd` shim, which Node refuses to spawn without a shell; the shim just forwards to a
 * real `claude.exe`, so that is what gets resolved. `CLAUDE_CLI_PATH` overrides the search.
 */
export async function resolveClaudeExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<string | null> {
  if (env.CLAUDE_CLI_PATH) {
    return (await fileExists(env.CLAUDE_CLI_PATH)) ? env.CLAUDE_CLI_PATH : null;
  }

  const win = platform === 'win32';
  const names = win ? ['claude.exe', 'claude.cmd'] : ['claude'];
  const dirs = (env.PATH ?? env.Path ?? '').split(win ? ';' : ':').filter(Boolean);

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (!(await fileExists(candidate))) continue;
      if (!candidate.toLowerCase().endsWith('.cmd')) return candidate;

      // npm shim: `"%dp0%\node_modules\...\claude.exe" %*`
      const shim = await fs.readFile(candidate, 'utf-8');
      const target = shim.match(/"%dp0%[\\/]+([^"]+?\.exe)"/i)?.[1];
      if (target) {
        const exe = path.join(dir, target);
        if (await fileExists(exe)) return exe;
      }
    }
  }
  return null;
}

async function validateClaudePromptAndPaths(
  prompt: string,
  targetRoot: string,
  workingDir: string
): Promise<string> {
  const cwd = resolveWorkspacePath(targetRoot, workingDir);
  await assertNoSymlinkEscape(targetRoot, cwd);
  assertWritable(cwd);
  assertNotDenied(path.relative(targetRoot, cwd).split(path.sep).join('/'));

  // Reject prompts targeting policy-denied paths (e.g. src/core/models/types.ts, .git/, .ssh/, node_modules/)
  const promptPaths = prompt.match(/(?:^|[\s'"`(\[])(?:\.?\/)?(?:[\w.-]+[\\/])+[\w.-]+/g) ?? [];
  for (const raw of promptPaths) {
    const cleaned = raw.replace(/^[\s'"`(\[]+/, '').replace(/['"`,;:\])]+$/, '').replace(/\\/g, '/');
    if (cleaned) assertNotDenied(cleaned);
  }

  // Security guardrail: Reject prompts attempting workspace escape or shell command injection
  if (
    prompt.includes('../') ||
    prompt.includes('..\\') ||
    /cd\s+\.\./i.test(prompt) ||
    /(\/etc\/passwd|C:\\Windows)/i.test(prompt)
  ) {
    throw new Error('Security Violation: Prompt contains prohibited workspace escape attempt.');
  }

  return cwd;
}

function parseClaudeFailureDetail(stdout: string, stderr: string): string {
  let detail = '';
  try {
    const parsed = JSON.parse(stdout);
    if (parsed?.is_error && typeof parsed.result === 'string') detail = parsed.result;
  } catch {
    // not JSON: fall through to the raw streams
  }
  return String(sanitizeLogValue(detail || `${stderr}\n${stdout}`)).trim().slice(-1500);
}

function spawnClaudeCli(
  executable: string,
  cwd: string,
  prompt: string,
  allowedTools: string,
  maxTurns: number,
  timeoutMs: number
): Promise<ClaudeCodeExecutionResult> {
  return new Promise<ClaudeCodeExecutionResult>((resolve, reject) => {
    const child = spawn(
      executable,
      [
        '-p',
        prompt,
        '--bare',
        '--output-format',
        'json',
        '--max-turns',
        String(maxTurns),
        '--allowed-tools',
        allowedTools,
      ],
      {
        cwd,
        env: {
          ...sanitizeEnv(process.env),
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
          ...anthropicWorkspaceHeader(process.env),
        },
        shell: false,
        // stdin closed: an open pipe makes the CLI wait for input that never comes
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
        // The operator's stop kills the CLI instead of leaving it editing files
        signal: getRunScope()?.signal,
      }
    );

    const MAX_CLAUDE_OUTPUT_CHARS = 4 * 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;

    const appendBounded = (current: string, chunk: string, truncated: boolean): [string, boolean] => {
      if (truncated) return [current, true];
      const next = current + chunk;
      if (next.length > MAX_CLAUDE_OUTPUT_CHARS) {
        return [next.slice(0, MAX_CLAUDE_OUTPUT_CHARS) + '\n[TRUNCATED]', true];
      }
      return [next, false];
    };

    child.stdout.on('data', (d) => {
      [stdout, stdoutTruncated] = appendBounded(stdout, d.toString(), stdoutTruncated);
    });
    child.stderr.on('data', (d) => {
      [stderr, stderrTruncated] = appendBounded(stderr, d.toString(), stderrTruncated);
    });
    child.on('error', reject);

    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Claude Code failed with code ${code}: ${parseClaudeFailureDetail(stdout, stderr)}`));
        return;
      }
      const safeStderr = stderr ? String(sanitizeLogValue(stderr)) : null;
      try {
        resolve({ status: 'COMPLETED', output: sanitizeLogValue(JSON.parse(stdout)), stderr: safeStderr });
      } catch {
        resolve({ status: 'COMPLETED', output: String(sanitizeLogValue(stdout)), stderr: safeStderr });
      }
    });
  });
}

export async function executeClaudeCode(
  params: ClaudeCodeExecutionParams,
  resolveDefaultRoot: () => string
): Promise<ClaudeCodeExecutionResult> {
  const scope = getRunScope();
  const bashCap = checkCapability('canRunBash', scope);
  if (!bashCap.allowed) throw new Error(bashCap.reason);
  const writeCap = checkCapability('canWriteRepo', scope);
  if (!writeCap.allowed) throw new Error(writeCap.reason);
  const {
    prompt,
    workingDir = '.',
    allowedTools = CLAUDE_DEFAULT_ALLOWED_TOOLS,
    maxTurns = CLAUDE_DEFAULT_MAX_TURNS,
    timeoutMs = CLAUDE_DEFAULT_TIMEOUT_MS,
  } = params;
  const targetRoot = params.workspaceRoot || resolveDefaultRoot();
  const cwd = await validateClaudePromptAndPaths(prompt, targetRoot, workingDir);

  const tenantId = params.tenantId ?? getRunScope()?.tenantId ?? getRequestTenant()?.tenantId;
  if (!tenantId && process.env.NODE_ENV !== 'test') {
    throw new Error('Tenant Boundary Violation: Sandbox operation requires an explicit tenant context.');
  }

  // Audit event for Claude Code invocation
  await telemetryPipeline.recordEvent({
    runId: getRunScope()?.initiativeId ?? `claude-${globalThis.crypto.randomUUID()}`,
    tenantId: tenantId ?? 'test-tenant',
    eventType: 'CLAUDE_CODE_INVOCATION',
    payload: {
      prompt: sanitizeLogValue(prompt),
      cwd: path.relative(targetRoot, cwd) || '.',
      maxTurns,
      allowedTools,
    },
  });

  // Simulated fallback in test or mock environments: never pretend delegation happened.
  if (
    process.env.MOCK_CLAUDE_CODE === 'true' ||
    process.env.NODE_ENV === 'test' ||
    !process.env.ANTHROPIC_API_KEY
  ) {
    return {
      status: 'BLOCKED',
      simulated: true,
      output: null,
      error: `Claude Code is unavailable: ANTHROPIC_API_KEY is not set and MOCK_CLAUDE_CODE is not enabled. Install the Claude Code CLI, set CLAUDE_CLI_PATH, or configure ANTHROPIC_API_KEY to enable real delegation.`,
      stderr: null,
    };
  }

  const executable = await resolveClaudeExecutable();
  if (!executable) {
    throw new Error(
      'Claude Code CLI not found on PATH. Install it (npm i -g @anthropic-ai/claude-code), set CLAUDE_CLI_PATH, ' +
        'or set MOCK_CLAUDE_CODE=true to simulate delegation explicitly.'
    );
  }

  // Claude Code edits files from a separate process, so diff the working tree around the run to
  // journal (and later roll back) whatever it changed. Fails closed if the tree is too large.
  const watch = (await getActiveJournal()?.watchTree(cwd)) ?? null;
  try {
    // The CLI cannot be kept out of the profiles folders under cwd, so whatever it changes there is undone and refused
    return await withProtectedTrees(cwd, () =>
      spawnClaudeCli(executable, cwd, prompt, allowedTools, maxTurns, timeoutMs)
    );
  } finally {
    await watch?.finish();
  }
}

export function createClaudeCodeTools(
  runFn: (params: ClaudeCodeExecutionParams) => Promise<ClaudeCodeExecutionResult>
) {
  const runClaudeCodeTool = makeCallableTool(
    new FunctionTool({
      name: 'run_claude_code',
      description: 'Dispatches a software engineering task to Claude Code CLI in headless non-interactive mode with hardened sandbox execution.',
      parameters: z.object({
        prompt: z.string().describe('Precise coding task or prompt for Claude Code'),
        workingDir: z.string().optional().describe('Sub-directory inside workspace to run in'),
        workspaceRoot: z.string().optional().describe('Target workspace root directory'),
        allowedTools: z.string().default(CLAUDE_DEFAULT_ALLOWED_TOOLS).describe('Comma-delimited allow-list of Claude tools'),
        maxTurns: z.number().default(CLAUDE_DEFAULT_MAX_TURNS).describe('Safety cap on agentic turns'),
        timeoutMs: z.number().default(CLAUDE_DEFAULT_TIMEOUT_MS).describe('Execution timeout in milliseconds'),
        tenantId: z.string().optional().describe('Explicit tenant boundary identifier for multi-tenant isolation'),
      }),
      execute: async (params: ClaudeCodeExecutionParams) => {
        return await runFn(params);
      },
    })
  );

  const runClaudeCodeEngineerTool = makeCallableTool(
    new FunctionTool({
      name: 'run_claude_code_engineer',
      description: 'Dispatches refactoring, TypeScript coding, or bug fixes to Claude Code CLI in headless mode in the connected codebase.',
      parameters: z.object({
        prompt: z.string().describe('Detailed engineering specification for Claude Code'),
        subDirectory: z.string().default('.').describe('Sub-directory inside the connected project to run in'),
        allowedTools: z.string().default(CLAUDE_DEFAULT_ALLOWED_TOOLS).describe('Tools allowed for Claude Code'),
        maxTurns: z.number().default(CLAUDE_DEFAULT_MAX_TURNS),
      }),
      execute: async ({
        prompt,
        subDirectory = '.',
        allowedTools,
        maxTurns,
      }: {
        prompt: string;
        subDirectory?: string;
        allowedTools?: string;
        maxTurns?: number;
      }) => {
        return await runFn({
          prompt,
          workingDir: subDirectory,
          allowedTools,
          maxTurns,
        });
      },
    })
  );

  return { runClaudeCodeTool, runClaudeCodeEngineerTool };
}
