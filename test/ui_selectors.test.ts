import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? files(full) : /\.(ts|tsx)$/.test(name) ? [full] : [];
  });

// A zustand selector is called on every render and compared by identity. One that builds a new array or object when a
// value is missing (`s.items ?? []`) or always (`(s) => ({ a: s.a })`) looks different each time, so React re-renders
// without end and the screen never opens. Node tests cannot see it (nothing renders); a browser shows a blank page.
// Use a constant for the empty value, and one selector per value.
const EMPTY_FALLBACK = /\buse\w*Store\(\s*\(?\w+\)?\s*=>[^\n]*\?\?\s*(\[\]|\{\})/;
const FRESH_VALUE = /\buse\w*Store\(\s*\(?\w+\)?\s*=>\s*\(?\s*(\[|\{\s*\w+\s*[:,}])/;
const mistake = (line: string) => EMPTY_FALLBACK.test(line) || FRESH_VALUE.test(line);

describe('zustand selectors in the UI', () => {
  const offenders = files('src/ui').flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .map((text, i) => ({ file, line: i + 1, text: text.trim() }))
      .filter(({ text }) => mistake(text))
  );

  it('never build a fresh array or object inside the selector', () => {
    expect(offenders.map((o) => `${o.file}:${o.line}  ${o.text}`)).toEqual([]);
  });

  it('the guard recognises the mistakes it is there to catch, and leaves the fine forms alone', () => {
    expect(mistake('const a = useProfileStore((s) => s.overview?.profiles ?? []);')).toBe(true);
    expect(mistake('const a = useProfileStore(s => s.overview?.map ?? {});')).toBe(true);
    expect(mistake('const a = useThingStore((s) => ({ a: s.a, b: s.b }));')).toBe(true);
    expect(mistake('const a = useThingStore((s) => [s.a, s.b]);')).toBe(true);
    expect(mistake('const a = useProfileStore((s) => s.overview?.profiles ?? NO_PROFILES);')).toBe(false);
    expect(mistake("const a = useThingStore((s) => s.items.find((i) => i.id === 'x'));")).toBe(false);
    expect(mistake('const a = useThingStore((s) => dirtyPaths(s).length);')).toBe(false);
    expect(mistake('const { a, b } = useProfileEditorStore();')).toBe(false);
  });
});
