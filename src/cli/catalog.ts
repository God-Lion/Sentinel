/**
 * Lazy command catalog for `agentp`.
 *
 * Subcommand implementations are imported dynamically only when invoked, so
 * `--help` and `--version` never pull in SQLite, Ollama, or server modules.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CommandHandler } from './contracts.js';
import { resolveCommandPolicy, type CommandPolicy } from './policy.js';

export interface CommandEntry {
  readonly path: string;
  readonly summary: string;
  readonly usage: string;
  readonly policy: CommandPolicy;
  readonly load: () => Promise<CommandHandler>;
}

function readPackageVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgPath = resolve(here, '..', '..', 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const CLI_VERSION = readPackageVersion();

const entry = (
  path: string,
  summary: string,
  usage: string,
  load: () => Promise<CommandHandler>
): CommandEntry => ({
  path,
  summary,
  usage,
  policy: resolveCommandPolicy(path),
  load,
});

export const COMMAND_CATALOG: readonly CommandEntry[] = [
  entry(
    'help',
    'Show CLI usage and available commands',
    'agentp help [command]',
    async () => async (ctx) => {
      const target = ctx.args.join(' ').trim();
      const text = formatHelp(target || undefined);
      return {
        data: {
          version: CLI_VERSION,
          commands: COMMAND_CATALOG.map((c) => ({ path: c.path, summary: c.summary, usage: c.usage })),
        },
        mode: 'local',
        human: text,
      };
    }
  ),
  entry(
    'version',
    'Print agentp version without touching config, DB, or network',
    'agentp --version',
    async () => async () => ({
      data: { name: 'agentp', version: CLI_VERSION, node: process.version },
      mode: 'local',
      human: `agentp ${CLI_VERSION}`,
    })
  ),
  entry(
    'up',
    'Start the API server with a lease file and readiness gate',
    'agentp up [--port <port>] [--daemon] [--timeout-ms <ms>]',
    async () => (await import('./commands/lifecycle.js')).cmdUp
  ),
  entry(
    'down',
    'Gracefully drain and stop the leased API server (no pkill -f)',
    'agentp down [--drain-ms <ms>] [--force]',
    async () => (await import('./commands/lifecycle.js')).cmdDown
  ),
  entry(
    'reload',
    'Drain in-flight requests and restart the API server cleanly',
    'agentp reload [--drain-ms <ms>] [--port <port>]',
    async () => (await import('./commands/lifecycle.js')).cmdReload
  ),
  entry(
    'status',
    'Show lease, API health, active requests, and uptime',
    'agentp status [--json]',
    async () => (await import('./commands/lifecycle.js')).cmdStatus
  ),
  entry(
    'doctor',
    'Run environment, lease, SQLite WAL/integrity, Ollama, and API diagnostics',
    'agentp doctor [--deep] [--local] [--json]',
    async () => (await import('./commands/lifecycle.js')).cmdDoctor
  ),
  entry(
    'runs diagnose',
    'Correlate run traces, scorecard metrics, and logs to root-cause loops/500s/empty diffs',
    'agentp runs diagnose [<runId>|--latest] [--log <path>] [--ollama-log <path>] [--json]',
    async () => (await import('./commands/runs_diagnose.js')).cmdRunsDiagnose
  ),
  entry(
    'logs sanitize',
    'Redact secrets (CWE-532) from a log file or stdin stream',
    'agentp logs sanitize <file|->',
    async () => (await import('./commands/logs.js')).cmdLogsSanitize
  ),
  entry(
    'logs tail',
    'Print redacted tail of pipeline/ollama logs',
    'agentp logs tail [--file <path>] [--lines <n>]',
    async () => (await import('./commands/logs.js')).cmdLogsTail
  ),
  entry(
    'bundle export',
    'Export a WAL-safe, secret-redacted session bundle with SHA-256 manifest',
    'agentp bundle export [--out <dir>] [--label <name>] [--drive <dir>] [--json]',
    async () => (await import('./commands/bundle.js')).cmdBundleExport
  ),
  entry(
    'bundle verify',
    'Verify bundle SHA-256 checksums, secret exclusions, and SQLite PRAGMA integrity_check',
    'agentp bundle verify <archive.tar.gz> [--json]',
    async () => (await import('./commands/bundle.js')).cmdBundleVerify
  ),
  entry(
    'auth status',
    'Inspect API token, JWT, and GitHub auth posture without printing secrets',
    'agentp auth status [--json]',
    async () => (await import('./commands/auth.js')).cmdAuthStatus
  ),
  entry(
    'auth token',
    'Validate API token presence and file permissions (never prints raw token)',
    'agentp auth token [--check] [--json]',
    async () => (await import('./commands/auth.js')).cmdAuthToken
  ),
  entry(
    'auth gh',
    'Check GitHub CLI / token auth status without exposing credentials',
    'agentp auth gh [--status] [--json]',
    async () => (await import('./commands/auth.js')).cmdAuthGh
  ),
  entry(
    'completions',
    'Generate shell completions (bash, zsh, fish, powershell) from the command catalog',
    'agentp completions <bash|zsh|fish|powershell>',
    async () => (await import('./commands/completions.js')).cmdCompletions
  ),
];

const CATALOG_MAP = new Map(COMMAND_CATALOG.map((c) => [c.path, c]));

export function matchCommand(positionals: readonly string[]): {
  entry?: CommandEntry;
  consumed: number;
} {
  if (positionals.length === 0) return { consumed: 0 };
  if (positionals.length >= 2) {
    const twoWord = `${positionals[0]} ${positionals[1]}`;
    const foundTwo = CATALOG_MAP.get(twoWord);
    if (foundTwo) return { entry: foundTwo, consumed: 2 };
  }
  const foundOne = CATALOG_MAP.get(positionals[0]!);
  if (foundOne) return { entry: foundOne, consumed: 1 };
  return { consumed: 0 };
}

export function formatHelp(commandFilter?: string): string {
  if (commandFilter) {
    const exact = CATALOG_MAP.get(commandFilter);
    if (exact) {
      return [
        `Usage: ${exact.usage}`,
        '',
        `  ${exact.summary}`,
        '',
        `Policy: config=${exact.policy.configMode}, db=${exact.policy.dbAccess}, auth=${exact.policy.authRequired ? 'required' : 'optional'}`,
      ].join('\n');
    }
  }

  const lines = [
    `agentp v${CLI_VERSION} — Unified Control-Plane CLI for agent_pipline`,
    '',
    'Usage: agentp <command> [options]',
    '',
    'Global Options:',
    '  --json                Emit machine-readable JSON envelope on stdout',
    '  --local               Run offline/local diagnostics without contacting the API',
    '  --url <url>           Override API server base URL (default: http://127.0.0.1:$SERVER_PORT)',
    '  --token-file <path>   Read API auth token from a specific file',
    '  -v, --verbose         Emit additional diagnostics to stderr',
    '  -V, --version         Print version and exit',
    '  -h, --help            Show help',
    '',
    'Commands:',
  ];

  const pad = Math.max(...COMMAND_CATALOG.map((c) => c.path.length)) + 2;
  for (const c of COMMAND_CATALOG) {
    if (c.path === 'help' || c.path === 'version') continue;
    lines.push(`  ${c.path.padEnd(pad)}${c.summary}`);
  }
  lines.push('');
  lines.push('Exit Codes: 0=ok, 2=usage/validation, 3=auth/policy, 4=upstream/timeout, 5=gate/integrity');
  return lines.join('\n');
}
