import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A setting nobody can find is a setting nobody can use, and 126 of them had grown past the one place a person looks.
 * Every PIPELINE_* name the code reads must appear in `.env.example` (as a commented line is enough).
 */

const walk = (dir: string, out: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === 'graphify-out' || name === 'node_modules') continue;
      walk(full, out);
    } else if (/\.(ts|tsx|mjs)$/.test(name)) out.push(full);
  }
  return out;
};

/** Names that are not settings: a file name constant, and prefixes a family of settings share. */
const NOT_SETTINGS = new Set(['PIPELINE_FILE_NAME', 'PIPELINE_AUTH_', 'PIPELINE_PRICE_']);

describe('the settings the code reads', () => {
  const used = new Set<string>();
  // vite.config.ts is outside src/ and reads PIPELINE_UI_HOST and the API token settings
  for (const file of [...walk('src'), ...walk('scripts'), 'vite.config.ts']) {
    for (const match of readFileSync(file, 'utf8').matchAll(/PIPELINE_[A-Z0-9_]+/g)) used.add(match[0]);
  }
  const documented = readFileSync('.env.example', 'utf8');

  it('are all in .env.example', () => {
    const missing = [...used].filter((name) => !NOT_SETTINGS.has(name) && !documented.includes(name)).sort();
    expect(missing, `Add these to .env.example (a commented line with what it does and its default): ${missing.join(', ')}`).toEqual([]);
  });

  it('are found in the code at all (the scan is working)', () => {
    expect(used.size).toBeGreaterThan(100);
    expect(used.has('PIPELINE_RUN_MAX_TOKENS')).toBe(true);
  });

  it('do not include documented names the code has stopped reading', () => {
    const stale = [...documented.matchAll(/PIPELINE_[A-Z0-9_]+/g)]
      .map((m) => m[0])
      .filter((name, i, all) => all.indexOf(name) === i)
      // A family built at runtime (`PIPELINE_PRICE_${provider}`) is read through its prefix
      .filter((name) => !used.has(name) && !/_$/.test(name) && ![...used].some((u) => u.endsWith('_') && name.startsWith(u)));
    expect(stale, `These are documented but nothing reads them: ${stale.join(', ')}`).toEqual([]);
  });
});
