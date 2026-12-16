import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { analyzeSource, compare, measure, nextBaseline, DEFAULT_LIMITS } from '../scripts/complexity_budget.mjs';

const limits = { maxCc: 3, maxLines: 10 };
const fn = (file: string, chain: string, cc: number) => ({ file, chain, cc, line: 1, lines: 5 });

describe('complexity budget: measuring', () => {
  it('counts branch points, and a function nested in another counts for itself', () => {
    const { functions } = analyzeSource(`
      export function outer(a: number, b: number) {
        if (a && b) return 1;            // if, &&
        const inner = () => (a ? 1 : 2); // its own: ?:
        for (const x of [a, b]) { void x; }
        return a ?? b;                   // ??
      }
    `);
    const byChain = Object.fromEntries(functions.map((f) => [f.chain, f.cc]));
    expect(byChain['outer']).toBe(1 + 1 + 1 + 1 + 1); // base, if, &&, for-of, ??
    expect(byChain['outer > inner']).toBe(2);
  });

  it('counts each case of a switch but not default, and a catch', () => {
    const { functions } = analyzeSource(`
      function f(x: string) {
        switch (x) { case 'a': return 1; case 'b': return 2; default: return 3; }
        try { g(); } catch { return 0; }
      }
    `);
    expect(functions[0].cc).toBe(1 + 2 + 1);
  });

  it('names methods by their class, arrows by what they are assigned to, and tells equal names apart', () => {
    const { functions } = analyzeSource(`
      class Board { update() {} private run() {} }
      const make = () => {};
      const handlers = { onTick() {} };
      function twin() {}
      function holder() { function twin() {} }
    `);
    expect(functions.map((f) => f.chain)).toEqual(['Board.update', 'Board.run', 'make', 'onTick', 'twin', 'holder', 'holder > twin']);
  });

  it('numbers functions that would otherwise share a name', () => {
    const { functions } = analyzeSource(`
      const first = { run() { const x = () => 1; const y = () => 2; } };
      const second = { run() {} };
    `);
    expect(functions.map((f) => f.chain)).toEqual(['run', 'run > x', 'run > y', 'run#2']);
  });

  it('reports the length of the file', () => {
    expect(analyzeSource('a;\nb;\nc;\n').lines).toBe(4);
  });
});

describe('complexity budget: comparing with the baseline', () => {
  const baseline = { functions: { 'a.ts::old': 5 }, files: { 'big.ts': 20 } };

  it('lets old offenders stay as they are', () => {
    const result = compare({ functions: [fn('a.ts', 'old', 5)], files: [{ file: 'big.ts', lines: 20 }] }, baseline, limits);
    expect(result.violations).toEqual([]);
    expect(result.overBudget).toHaveLength(2);
  });

  it('fails a new function over the limit, and a new long file', () => {
    const result = compare({ functions: [fn('b.ts', 'fresh', 4)], files: [{ file: 'new.ts', lines: 11 }] }, baseline, limits);
    expect(result.violations.map((v) => `${v.kind}:${v.key}`)).toEqual(['function:b.ts::fresh', 'file:new.ts']);
  });

  it('passes code that is within the limits', () => {
    expect(compare({ functions: [fn('b.ts', 'fine', 3)], files: [{ file: 'ok.ts', lines: 10 }] }, baseline, limits).violations).toEqual([]);
  });

  it('fails an old offender that got worse', () => {
    const result = compare({ functions: [fn('a.ts', 'old', 6)], files: [{ file: 'big.ts', lines: 21 }] }, baseline, limits);
    expect(result.violations.map((v) => v.why)).toEqual(['worse than its baseline (5)', 'longer than its baseline (20)']);
  });

  it('notes what improved, dropped under the limit, or went away, so the baseline can be tightened', () => {
    const result = compare({ functions: [fn('a.ts', 'old', 4)], files: [{ file: 'big.ts', lines: 9 }] }, { functions: { 'a.ts::old': 5, 'a.ts::gone': 9 }, files: { 'big.ts': 20 } }, limits);
    expect(result.violations).toEqual([]);
    expect(result.tightenable.map((t) => `${t.key}:${t.was}->${t.value}${t.gone ? ' gone' : ''}`)).toEqual(['a.ts::old:5->4', 'big.ts:20->9', 'a.ts::gone:9->0 gone']);
  });
});

describe('complexity budget: updating the baseline', () => {
  const baseline = { functions: { 'a.ts::old': 5, 'a.ts::gone': 9 }, files: {} };
  const measured = { functions: [fn('a.ts', 'old', 4), fn('b.ts', 'fresh', 7)], files: [] };

  it('only ever lowers what is recorded, and leaves out what is gone or now within the limit', () => {
    const next = nextBaseline(measured, baseline, limits);
    expect(next.functions).toEqual({ 'a.ts::old': 4 });
  });

  it('does not record a function that got worse unless told to', () => {
    expect(nextBaseline({ functions: [fn('a.ts', 'old', 8)], files: [] }, baseline, limits).functions).toEqual({ 'a.ts::old': 5 });
    expect(nextBaseline({ functions: [fn('a.ts', 'old', 8)], files: [] }, baseline, limits, true).functions).toEqual({ 'a.ts::old': 8 });
  });

  it('records a new offender only when told to', () => {
    expect(nextBaseline(measured, baseline, limits, true).functions).toEqual({ 'a.ts::old': 4, 'b.ts::fresh': 7 });
  });
});

describe('complexity budget: this repository', () => {
  it('is within the budget recorded in scripts/complexity_baseline.json', () => {
    const baseline = JSON.parse(readFileSync('scripts/complexity_baseline.json', 'utf8'));
    const result = compare(measure('src/core'), baseline, baseline.limits ?? DEFAULT_LIMITS);
    expect(result.violations.map((v) => `${v.key} -> ${v.value} (${v.why})`)).toEqual([]);
  }, 60_000);
});
