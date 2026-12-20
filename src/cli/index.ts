/**
 * Main `agentp` CLI router & execution harness.
 *
 * Enforces:
 * - Command-Path Startup Policy Table (no DB/network/config touch for `skip` commands)
 * - Strict stdout/stderr separation (`stdout` = payload only, `stderr` = diagnostics)
 * - Deterministic exit codes (0, 2, 3, 4, 5)
 * - `AbortSignal` propagation for clean Ctrl+C / SIGTERM termination
 */
import { matchCommand, formatHelp } from './catalog.js';
import {
  CliError,
  EXIT_CODE,
  toCliError,
  type CliEnvelope,
  type CliIO,
  type ExitCode,
  type GlobalCliFlags,
} from './contracts.js';
import { resolveCommandPolicy } from './policy.js';

function parseGlobalArgs(argv: readonly string[]): {
  flags: GlobalCliFlags;
  rest: string[];
} {
  const flags: GlobalCliFlags = {
    json: false,
    local: false,
    verbose: false,
    help: false,
    version: false,
  };
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--local') {
      flags.local = true;
    } else if (arg === '-v' || arg === '--verbose') {
      flags.verbose = true;
    } else if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg === '-V' || arg === '--version') {
      flags.version = true;
    } else if (arg === '--url') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new CliError(EXIT_CODE.USAGE_ERROR, 'MISSING_FLAG_VALUE', '--url requires a value');
      }
      flags.url = next;
      i++;
    } else if (arg.startsWith('--url=')) {
      flags.url = arg.slice('--url='.length);
    } else if (arg === '--token-file') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new CliError(EXIT_CODE.USAGE_ERROR, 'MISSING_FLAG_VALUE', '--token-file requires a path');
      }
      flags.tokenFile = next;
      i++;
    } else if (arg.startsWith('--token-file=')) {
      flags.tokenFile = arg.slice('--token-file='.length);
    } else {
      rest.push(arg);
    }
  }

  return { flags, rest };
}

function defaultIO(): CliIO {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    cwd: process.cwd(),
  };
}

export async function runCli(argv: readonly string[], io: CliIO = defaultIO()): Promise<ExitCode> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const signal = io.signal ? AbortSignal.any([io.signal, controller.signal]) : controller.signal;

  let commandPath = 'help';
  let jsonMode = argv.includes('--json');

  try {
    const { flags, rest } = parseGlobalArgs(argv);
    jsonMode = flags.json;

    const positionals: string[] = [];
    for (const token of rest) {
      if (token.startsWith('-')) break;
      positionals.push(token);
    }

    if (flags.version && positionals.length === 0) {
      commandPath = 'version';
    } else if (flags.help || positionals.length === 0) {
      const matchedForHelp = matchCommand(positionals);
      if (flags.help && matchedForHelp.entry && matchedForHelp.entry.path !== 'help') {
        const text = formatHelp(matchedForHelp.entry.path);
        if (flags.json) {
          const envelope: CliEnvelope = {
            ok: true,
            command: matchedForHelp.entry.path,
            schemaVersion: 1,
            exitCode: EXIT_CODE.OK,
            data: {
              path: matchedForHelp.entry.path,
              summary: matchedForHelp.entry.summary,
              usage: matchedForHelp.entry.usage,
              policy: matchedForHelp.entry.policy,
            },
            meta: { durationMs: Date.now() - startedAt, mode: 'local' },
          };
          io.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
        } else {
          io.stdout.write(`${text}\n`);
        }
        return EXIT_CODE.OK;
      }
      commandPath = 'help';
    } else {
      const matched = matchCommand(positionals);
      if (!matched.entry) {
        throw new CliError(
          EXIT_CODE.USAGE_ERROR,
          'UNKNOWN_COMMAND',
          `Unknown command: "${positionals.join(' ')}". Run "agentp --help" for available commands.`
        );
      }
      commandPath = matched.entry.path;
      const commandArgs = rest.slice(matched.consumed);
      const policy = resolveCommandPolicy(commandPath);

      if (flags.verbose) {
        io.stderr.write(`[agentp] command=${commandPath} config=${policy.configMode} db=${policy.dbAccess}\n`);
      }

      const handler = await matched.entry.load();
      const result = await handler({
        commandPath,
        args: commandArgs,
        flags,
        io,
        signal,
      });

      const exitCode = result.exitCode ?? EXIT_CODE.OK;
      const mode = result.mode ?? (flags.local ? 'local' : 'client');

      if (flags.json) {
        const envelope: CliEnvelope = {
          ok: exitCode === EXIT_CODE.OK,
          command: commandPath,
          schemaVersion: 1,
          exitCode,
          data: result.data,
          meta: { durationMs: Date.now() - startedAt, mode },
        };
        io.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
      } else if (result.human !== undefined) {
        io.stdout.write(result.human.endsWith('\n') ? result.human : `${result.human}\n`);
      } else if (policy.stdoutMode === 'protocol' && typeof result.data === 'string') {
        io.stdout.write(result.data);
      } else {
        io.stdout.write(`${JSON.stringify(result.data, null, 2)}\n`);
      }

      return exitCode;
    }

    // Handle `help` and `version` through the catalog
    const builtin = matchCommand([commandPath]);
    const handler = await builtin.entry!.load();
    const result = await handler({
      commandPath,
      args: commandPath === 'help' ? rest.filter((a) => !a.startsWith('-')) : [],
      flags,
      io,
      signal,
    });

    if (flags.json) {
      const envelope: CliEnvelope = {
        ok: true,
        command: commandPath,
        schemaVersion: 1,
        exitCode: EXIT_CODE.OK,
        data: result.data,
        meta: { durationMs: Date.now() - startedAt, mode: 'local' },
      };
      io.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
    } else if (result.human !== undefined) {
      io.stdout.write(result.human.endsWith('\n') ? result.human : `${result.human}\n`);
    }
    return EXIT_CODE.OK;
  } catch (err) {
    const cliErr = toCliError(err);
    if (jsonMode) {
      const envelope: CliEnvelope = {
        ok: false,
        command: commandPath,
        schemaVersion: 1,
        exitCode: cliErr.exitCode,
        error: {
          code: cliErr.code,
          message: cliErr.message,
          ...(cliErr.receipt ? { receipt: cliErr.receipt } : {}),
        },
        meta: { durationMs: Date.now() - startedAt, mode: 'local' },
      };
      io.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
    } else {
      io.stderr.write(`✖ [${cliErr.code}] ${cliErr.message}\n`);
    }
    return cliErr.exitCode;
  }
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const controller = new AbortController();
  const onSignal = (sig: string) => {
    controller.abort(new Error(`Interrupted by ${sig}`));
  };
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));

  const exitCode = await runCli(argv, {
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
    cwd: process.cwd(),
    signal: controller.signal,
  });
  process.exitCode = exitCode;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))) {
  void main();
}
