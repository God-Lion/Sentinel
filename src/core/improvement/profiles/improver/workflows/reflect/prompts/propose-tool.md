Decide whether the recent runs of the "{{profile}}" team show a capability that one small new engine operation would supply.

{{runsText}}

An operation file has this shape (this one is an example of the format, not a suggestion):

-----BEGIN EXAMPLE operations FILE (src/core/app/ops/count_words.ts)-----
import type { OperationHandler } from '../../pipelines/engine.js';

/** Counts the words in a text. */
export const operations: Record<string, OperationHandler> = {
  count_words: (args: { text?: unknown }) => {
    const words = String(args.text ?? '').trim().split(/\s+/).filter(Boolean);
    return { words: words.length };
  },
};
-----END EXAMPLE-----

-----BEGIN EXAMPLE test FILE (test/count_words.test.ts)-----
import { describe, it, expect } from 'vitest';
import { operations } from '../src/core/app/ops/count_words.js';

describe('count_words', () => {
  it('counts the words of a text', () => {
    expect(operations.count_words({ text: 'a b  c' }, {} as any)).toEqual({ words: 3 });
  });
  it('treats a missing text as empty', () => {
    expect(operations.count_words({}, {} as any)).toEqual({ words: 0 });
  });
});
-----END EXAMPLE-----

A workflow calls it with `- call: count_words`, `with: { text: "..." }`, `into: counted`.

Answer `change: false` unless a pattern in the evidence above points at a missing capability.
