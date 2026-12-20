/**
 * Unified log sanitization & redacted tail commands:
 *   agentp logs sanitize <file|->
 *   agentp logs tail [--file <path>] [--lines <n>]
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactCwe532Secrets } from '../../core/telemetry/log_sanitizer.js';
import { CliError, EXIT_CODE, type CommandHandler } from '../contracts.js';

const EXTRA_LOG_SECRET_PATTERNS: ReadonlyArray<{ regex: RegExp; replacement: string }> = [
  // Opaque Bearer headers in plain text or JSON strings
  { regex: /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, replacement: '$1[REDACTED]' },
  // Pipeline API token header in plain text or JSON
  { regex: /(x-pipeline-token["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, replacement: '$1[REDACTED]' },
  // Env-style secret assignments (PIPELINE_GH_TOKEN=..., GEMINI_API_KEY=..., etc.)
  {
    regex: /(\b(?:PIPELINE_)?(?:GH_TOKEN|GITHUB_TOKEN|API_TOKEN|GEMINI_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|WEBHOOK_SECRET|PASSWORD|SECRET_KEY)\s*=\s*["']?)[^\s"',}]+/gi,
    replacement: '$1[REDACTED]',
  },
  // Multi-line pretty-printed JSON secret fields ("password": "...", "token": "...", etc.)
  {
    regex: /("(?:authorization|access_?token|refresh_?token|api_?key|private_?key|password|passphrase|secret|client_?secret|token)"\s*:\s*")[^"]+(")/gi,
    replacement: '$1[REDACTED]$2',
  },
];

/**
 * Deeply redacts raw log text:
 *  - Parses single-line JSON log records through `redactCwe532Secrets` so nested secret keys are scrubbed
 *  - Applies CWE-532 regex patterns + Bearer / x-pipeline-token / env-assignment patterns
 */
export function sanitizeLogText(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map((line) => {
      let current = line;
      const trimmed = line.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          current = JSON.stringify(redactCwe532Secrets(parsed));
        } catch {
          // Not valid JSON; fall through to string redaction
        }
      }
      current = redactCwe532Secrets(current);
      for (const { regex, replacement } of EXTRA_LOG_SECRET_PATTERNS) {
        current = current.replace(regex, replacement);
      }
      return current;
    })
    .join('\n');
}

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

  const sanitized = sanitizeLogText(raw);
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
  const tailLines = allLines.slice(-lineCount).map((line) => sanitizeLogText(line));
  const text = tailLines.join('\n');

  return {
    data: ctx.flags.json ? { file: target, lineCount: tailLines.length, lines: tailLines } : text,
    mode: 'local',
    human: text,
  };
};
