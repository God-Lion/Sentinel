/**
 * Command-Path Startup Policy Table.
 *
 * Every subcommand declares its startup contract upfront so lightweight commands
 * (`--version`, `--help`, `logs sanitize`, `bundle verify`) never touch SQLite,
 * Ollama, or MCP, and `--json` / piped stdout stays strictly machine-readable.
 */
import type { GlobalCliFlags } from './contracts.js';

export type ConfigMode = 'skip' | 'validate' | 'run';
export type DbAccessMode = 'none' | 'readonly' | 'lease';
export type StdoutMode = 'human' | 'json' | 'protocol';

export interface CommandPolicy {
  readonly path: string;
  readonly authRequired: boolean;
  readonly configMode: ConfigMode;
  readonly dbAccess: DbAccessMode;
  readonly stdoutMode: StdoutMode;
  readonly allowBanner: boolean;
}

export const DEFAULT_COMMAND_POLICY: CommandPolicy = {
  path: '*',
  authRequired: false,
  configMode: 'validate',
  dbAccess: 'none',
  stdoutMode: 'human',
  allowBanner: false,
};

export const COMMAND_POLICIES: Readonly<Record<string, CommandPolicy>> = {
  help: {
    path: 'help',
    authRequired: false,
    configMode: 'skip',
    dbAccess: 'none',
    stdoutMode: 'human',
    allowBanner: true,
  },
  version: {
    path: 'version',
    authRequired: false,
    configMode: 'skip',
    dbAccess: 'none',
    stdoutMode: 'human',
    allowBanner: false,
  },
  up: {
    path: 'up',
    authRequired: false,
    configMode: 'run',
    dbAccess: 'lease',
    stdoutMode: 'human',
    allowBanner: true,
  },
  down: {
    path: 'down',
    authRequired: true,
    configMode: 'validate',
    dbAccess: 'lease',
    stdoutMode: 'human',
    allowBanner: false,
  },
  reload: {
    path: 'reload',
    authRequired: true,
    configMode: 'run',
    dbAccess: 'lease',
    stdoutMode: 'human',
    allowBanner: false,
  },
  status: {
    path: 'status',
    authRequired: true,
    configMode: 'validate',
    dbAccess: 'readonly',
    stdoutMode: 'human',
    allowBanner: false,
  },
  doctor: {
    path: 'doctor',
    authRequired: false,
    configMode: 'validate',
    dbAccess: 'readonly',
    stdoutMode: 'human',
    allowBanner: false,
  },
  'runs diagnose': {
    path: 'runs diagnose',
    authRequired: false,
    configMode: 'validate',
    dbAccess: 'readonly',
    stdoutMode: 'human',
    allowBanner: false,
  },
  'logs sanitize': {
    path: 'logs sanitize',
    authRequired: false,
    configMode: 'skip',
    dbAccess: 'none',
    stdoutMode: 'protocol',
    allowBanner: false,
  },
  'logs tail': {
    path: 'logs tail',
    authRequired: false,
    configMode: 'skip',
    dbAccess: 'none',
    stdoutMode: 'protocol',
    allowBanner: false,
  },
  'bundle export': {
    path: 'bundle export',
    authRequired: false,
    configMode: 'validate',
    dbAccess: 'readonly',
    stdoutMode: 'human',
    allowBanner: false,
  },
  'bundle verify': {
    path: 'bundle verify',
    authRequired: false,
    configMode: 'skip',
    dbAccess: 'none',
    stdoutMode: 'human',
    allowBanner: false,
  },
  'auth status': {
    path: 'auth status',
    authRequired: false,
    configMode: 'validate',
    dbAccess: 'none',
    stdoutMode: 'human',
    allowBanner: false,
  },
  'auth token': {
    path: 'auth token',
    authRequired: false,
    configMode: 'validate',
    dbAccess: 'none',
    stdoutMode: 'human',
    allowBanner: false,
  },
  'auth gh': {
    path: 'auth gh',
    authRequired: false,
    configMode: 'skip',
    dbAccess: 'none',
    stdoutMode: 'human',
    allowBanner: false,
  },
  completions: {
    path: 'completions',
    authRequired: false,
    configMode: 'skip',
    dbAccess: 'none',
    stdoutMode: 'protocol',
    allowBanner: false,
  },
};

export function resolveCommandPolicy(commandPath: string): CommandPolicy {
  return COMMAND_POLICIES[commandPath] ?? DEFAULT_COMMAND_POLICY;
}

export function shouldEmitBanner(
  policy: CommandPolicy,
  flags: Pick<GlobalCliFlags, 'json'>,
  stdoutIsTTY: boolean | undefined
): boolean {
  if (!policy.allowBanner) return false;
  if (flags.json) return false;
  if (policy.stdoutMode !== 'human') return false;
  if (!stdoutIsTTY) return false;
  return true;
}
