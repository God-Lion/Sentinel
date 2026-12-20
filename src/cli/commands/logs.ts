/**
 * Unified log sanitization & redacted tail commands:
 *   agentp logs sanitize <file|->
 *   agentp logs tail [--file <path>] [--lines <n>]
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactCwe532Secrets } from '../../core/telemetry/log_sanitizer.js';
import { CliError, EXIT_CODE, type CommandHandler } from '../contracts.js';

function readFlagValue(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) return args[i + 1];
    if (args[i]?.startsWith(`${name}=`)) return args[i]!.slice(name.length + 1);
  }
  return undefined;
}

export const cmdLogsSanitize: CommandHandler = async (ctx) => {
  const target = ctx.args.find((a) => !a.startsWith('-') || a === '-');
  if (!target) {
    throw new CliError(EXIT_CODE.USAGE_ERROR, 'MISSING_TARGET', 'Usage: agentp logs sanitize <file|->');
  }

  let raw: string;
  if (target === '-') {
    raw = readFileSync(0, 'utf8');
  } else {
    if (!existsSync(target)) {
      throw new CliError(EXIT_CODE.USAGE_ERROR, 'FILE_NOT_FOUND', `Log file not found: ${target}`);
    }
    raw = readFileSync(target, 'utf8');
  }

  const sanitized = redactCwe532Secrets(raw);
  return {
    data: ctx.flags.json ? { target, bytes: Buffer.byteLength(sanitized, 'utf8'), sanitized } : sanitized,
    mode: 'local',
    human: sanitized,
  };
};

export const cmdLogsTail: CommandHandler = async (ctx) => {
  const explicitFile = readFlagValue(ctx.args, '--file');
  const linesFlag = Number(readFlagValue(ctx.args, '--lines') ?? '80');
  const lineCount = Number.isFinite(linesFlag) && linesFlag > 0 ? Math.min(2000, Math.floor(linesFlag)) : 80;

  const candidates = [
    explicitFile,
    '/content/pipeline.log',
    join(ctx.io.cwd, 'logs', 'agentp-server.log'),
    join(ctx.io.cwd, 'logs', 'colab-pipeline.log'),
  ].filter((p): p is string => Boolean(p));

  const target = candidates.find((p) => existsSync(p));
  if (!target) {
    throw new CliError(
      EXIT_CODE.USAGE_ERROR,
      'LOG_NOT_FOUND',
      explicitFile ? `Log file not found: ${explicitFile}` : 'No pipeline log file found (pass --file <path>)'
    );
  }

  const allLines = readFileSync(target, 'utf8').split(/\r?\n/);
  const tailLines = allLines.slice(-lineCount).map((line) => redactCwe532Secrets(line));
  const text = tailLines.join('\n');

  return {
    data: ctx.flags.json ? { file: target, lineCount: tailLines.length, lines: tailLines } : text,
    mode: 'local',
    human: text,
  };
};
