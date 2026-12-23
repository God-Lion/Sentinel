/**
 * Build and config file guards: build files are rewritten, not iterated on.
 *
 * These stay separate from `run_guards.ts` so the guard state machine remains readable and within the
 * file-size budget. They are re-exported from `run_guards.ts` to keep the public import path stable.
 */

const CONFIG_FILE = /(^|\/)(tsconfig[\w.-]*\.json|package\.json|(vite|vitest|jest|webpack|rollup|tsup|eslint)\.config\.\w+|\.eslintrc[\w.]*|\.babelrc[\w.]*)$/i;

export function isBuildConfigFile(filePath: string): boolean {
  return CONFIG_FILE.test(filePath.replace(/\\/g, '/'));
}

const TSCONFIG_FILE = /(^|\/)tsconfig[\w.-]*\.json$/i;

/** Strips JSONC comments and trailing commas so tsconfig.json can be parsed before touching disk. */
function stripJsonc(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

/**
 * Validates build config content before writing to disk so a malformed edit or TS5090 `paths` mistake
 * never corrupts `tsconfig.json` and starts a rewrite loop. Returns a refusal message or null when valid.
 */
export function validateConfigWrite(filePath: string, content: string): string | null {
  const normalized = filePath.replace(/\\/g, '/');
  if (!TSCONFIG_FILE.test(normalized)) return null;
  let parsed: any;
  try {
    parsed = JSON.parse(stripJsonc(content));
  } catch (err) {
    return `Write refused: '${filePath}' is not valid JSON/JSONC (${(err as Error).message}). Fix the syntax before writing, or fix the source file instead of editing ${filePath}.`;
  }
  const compilerOptions = parsed?.compilerOptions;
  if (compilerOptions && typeof compilerOptions === 'object' && compilerOptions.paths && !compilerOptions.baseUrl) {
    for (const [alias, targets] of Object.entries(compilerOptions.paths)) {
      if (!Array.isArray(targets)) continue;
      for (const target of targets) {
        if (typeof target === 'string' && !/^(\.\/|\.\.\/|\/)/.test(target)) {
          return (
            `Write refused: '${filePath}' would trigger TS5090 — path mapping '${alias}' -> '${target}' is non-relative without 'baseUrl'. ` +
            `Prefix path targets with './' (or set 'baseUrl'), or fix the import in the source file instead of editing ${filePath}.`
          );
        }
      }
    }
  }
  return null;
}
