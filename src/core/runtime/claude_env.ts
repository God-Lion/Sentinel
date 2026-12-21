import { omitEnvKeysCaseInsensitive } from '../tools/mcp/sanitizer.js';

export interface ClaudeCodeExecutionParams {
  prompt: string;
  workspaceRoot?: string;
  workingDir?: string;
  allowedTools?: string;
  maxTurns?: number;
  timeoutMs?: number;
  tenantId?: string;
}

export interface ClaudeCodeExecutionResult {
  status: 'COMPLETED' | 'FAILED' | 'BLOCKED';
  output: any;
  stderr: string | null;
  simulated?: boolean;
  error?: string;
}

export function sanitizeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = [
    'PATH',
    'HOME',
    'USER',
    'SHELL',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    // Windows: without these, spawned CLIs cannot locate the system, their config or a temp dir
    'SystemRoot',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'TEMP',
    'TMP',
    'PATHEXT',
    'COMSPEC',
    'HOMEDRIVE',
    'HOMEPATH',
    // Claude Code routing (not secrets themselves): endpoint, model and extra request headers
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_MODEL',
    'ANTHROPIC_CUSTOM_HEADERS',
  ];

  return omitEnvKeysCaseInsensitive(
    Object.fromEntries(allowed.filter((k) => env[k] !== undefined).map((k) => [k, env[k]])),
    { allowlist: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_CUSTOM_HEADERS'] }
  );
}

/**
 * API keys that are not scoped to a workspace must send `anthropic-workspace-id`. Setting
 * ANTHROPIC_WORKSPACE_ID is the short way to do that; explicit ANTHROPIC_CUSTOM_HEADERS wins.
 */
export function anthropicWorkspaceHeader(env: NodeJS.ProcessEnv): Record<string, string> {
  const id = env.ANTHROPIC_WORKSPACE_ID?.trim();
  if (!id || env.ANTHROPIC_CUSTOM_HEADERS) return {};
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return {};
  return { ANTHROPIC_CUSTOM_HEADERS: `anthropic-workspace-id: ${id}` };
}
