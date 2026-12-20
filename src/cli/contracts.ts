/**
 * Core contracts for the `agentp` CLI: deterministic exit codes,
 * machine-readable JSON envelopes, typed CLI errors, and injectable I/O.
 */

export const EXIT_CODE = {
  OK: 0,
  USAGE_ERROR: 2,
  AUTH_OR_POLICY: 3,
  UPSTREAM_TIMEOUT: 4,
  GATE_OR_ROLLBACK: 5,
} as const;

export type ExitCode = (typeof EXIT_CODE)[keyof typeof EXIT_CODE];

export type CliExecutionMode = 'client' | 'local';

export interface CliEnvelope<T = unknown> {
  ok: boolean;
  command: string;
  schemaVersion: 1;
  exitCode: ExitCode;
  data?: T;
  error?: {
    code: string;
    message: string;
    receipt?: Record<string, unknown>;
  };
  meta: {
    durationMs: number;
    mode: CliExecutionMode;
  };
}

export class CliError extends Error {
  readonly exitCode: ExitCode;
  readonly code: string;
  readonly receipt?: Record<string, unknown>;

  constructor(
    exitCode: ExitCode,
    code: string,
    message: string,
    receipt?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
    this.code = code;
    this.receipt = receipt;
  }
}

export function toCliError(err: unknown): CliError {
  if (err instanceof CliError) return err;
  const e = err as { name?: string; code?: string; message?: string; status?: number };
  const msg = e?.message || String(err);

  if (e?.name === 'AbortError' || e?.code === 'ABORT_ERR' || e?.code === 'ETIMEDOUT') {
    return new CliError(EXIT_CODE.UPSTREAM_TIMEOUT, 'UPSTREAM_TIMEOUT', msg);
  }
  if (e?.status === 401 || e?.status === 403) {
    return new CliError(EXIT_CODE.AUTH_OR_POLICY, 'AUTH_REFUSED', msg);
  }
  if (e?.code === 'ECONNREFUSED' || e?.code === 'ENOTFOUND' || (typeof e?.status === 'number' && e.status >= 500)) {
    return new CliError(EXIT_CODE.UPSTREAM_TIMEOUT, 'UPSTREAM_UNAVAILABLE', msg);
  }
  return new CliError(EXIT_CODE.USAGE_ERROR, 'CLI_ERROR', msg);
}

export interface CliIO {
  stdout: { write(chunk: string): unknown; isTTY?: boolean };
  stderr: { write(chunk: string): unknown; isTTY?: boolean };
  env: NodeJS.ProcessEnv;
  cwd: string;
  signal?: AbortSignal;
}

export interface GlobalCliFlags {
  json: boolean;
  local: boolean;
  verbose: boolean;
  help: boolean;
  version: boolean;
  url?: string;
  tokenFile?: string;
}

export interface CommandResult<T = unknown> {
  data: T;
  exitCode?: ExitCode;
  mode?: CliExecutionMode;
  /** Optional preformatted human output; skipped automatically when `--json` is set. */
  human?: string;
}

export interface CliRunContext {
  commandPath: string;
  args: string[];
  flags: GlobalCliFlags;
  io: CliIO;
  signal: AbortSignal;
}

export type CommandHandler<T = unknown> = (ctx: CliRunContext) => Promise<CommandResult<T>>;
