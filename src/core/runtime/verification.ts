/**
 * Automatic verification for runs that changed code but configured no build/test command.
 *
 * Without it a run that breaks the build still passes the QualityGate ("nothing was executed") and
 * is reported as a success. The commands chosen here go through the same allow-list and sandbox as
 * any `verificationCommands`, so a failure feeds the normal remediation loop and, in the end, the
 * rollback.
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { resolveWorkspacePath } from './tools.js';

/** Fast static checks come first. The full test suite can be slow or flaky, so it stays opt-in (`AUTO_VERIFY_TESTS`). */
const SCRIPT_PREFERENCE = ['typecheck', 'build'] as const;

/**
 * `AUTO_VERIFY_TESTS=1` (or true/on/yes) also runs the project's `test` script, after the static check; `0` (or false/off/no)
 * never does. Unset, a run nobody is watching (Autopilot, a schedule) runs it, because nobody else would notice what the type
 * check cannot see, and a run a person started does not.
 */
export function autoVerifyTestsEnabled(env: NodeJS.ProcessEnv = process.env, unattended = false): boolean {
  const value = env.AUTO_VERIFY_TESTS?.trim() ?? '';
  if (/^(1|true|on|yes)$/i.test(value)) return true;
  if (/^(0|false|off|no)$/i.test(value)) return false;
  return unattended;
}

/** What `npm init` writes for a project with no tests: running it can only fail, so it is not a test script. */
const PLACEHOLDER_TEST_SCRIPT = /no test specified/i;

/** `AUTO_VERIFY=0` (or false/off/no) switches automatic verification off. */
export function autoVerifyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(0|false|off|no)$/i.test(env.AUTO_VERIFY?.trim() ?? '');
}

const exists = (p: string) => fs.access(p).then(() => true, () => false);

/** The lockfile nearest the project decides the package manager: its own folder first, then the workspace root. */
async function packageManagerFor(dirs: string[]): Promise<'pnpm' | 'yarn' | 'npm'> {
  for (const dir of dirs) {
    if (await exists(path.join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
    if (await exists(path.join(dir, 'yarn.lock'))) return 'yarn';
    if (await exists(path.join(dir, 'package-lock.json'))) return 'npm';
  }
  return 'npm';
}

/**
 * The project's own type-check (preferred) or build script as an allow-listed command, followed by its test script when
 * `AUTO_VERIFY_TESTS` asks for it (or the run is `unattended`); none when the project has neither (or is not a Node project).
 * Commands run in order and the first failure stops the rest, so the cheap check guards the expensive one.
 */
export async function detectVerificationCommands(
  root: string,
  subDirectory: string = '.',
  env: NodeJS.ProcessEnv = process.env,
  unattended = false
): Promise<string[]> {
  let dir: string;
  try {
    dir = resolveWorkspacePath(root, subDirectory.trim() || '.');
  } catch {
    return [];
  }

  let scripts: Record<string, unknown>;
  try {
    scripts = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf-8'))?.scripts ?? {};
  } catch {
    return [];
  }

  const wanted: string[] = [];
  const script = SCRIPT_PREFERENCE.find((name) => typeof scripts[name] === 'string');
  if (script) wanted.push(script);
  if (autoVerifyTestsEnabled(env, unattended) && typeof scripts.test === 'string' && !PLACEHOLDER_TEST_SCRIPT.test(scripts.test)) wanted.push('test');
  if (wanted.length === 0) return [];

  const manager = await packageManagerFor(dir === path.resolve(root) ? [dir] : [dir, path.resolve(root)]);
  return wanted.map((name) => `${manager} run ${name}`);
}
