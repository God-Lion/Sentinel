import { describe, it, expect } from 'vitest';
import { objectSlices, parseLooseJson, repairJsonText } from '../src/core/utils/loose_json.js';

describe('loose JSON for local-model replies', () => {
  it('leaves valid JSON alone', () => {
    expect(parseLooseJson('{"a": 1, "b": [true, null]}')).toEqual({ ok: true, value: { a: 1, b: [true, null] } });
  });

  it('repairs what small models get wrong: quotes, keys, Python literals, trailing commas', () => {
    expect(parseLooseJson("{a: 1, 'b': True, c: None, d: False,}")).toEqual({
      ok: true,
      value: { a: 1, b: true, c: null, d: false },
    });
    expect(parseLooseJson('[1, 2, 3,]')).toEqual({ ok: true, value: [1, 2, 3] });
    expect(parseLooseJson('{a: foo}')).toEqual({ ok: true, value: { a: 'foo' } });
    expect(parseLooseJson('[undefined, NaN, Infinity]')).toEqual({ ok: true, value: [null, null, null] });
  });

  it('strips comments outside strings but not inside them', () => {
    expect(parseLooseJson('{"a": 1} // done')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseLooseJson('/* note */ {"a": 1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseLooseJson('{"url": "http://x/y"}')).toEqual({ ok: true, value: { url: 'http://x/y' } });
  });

  it('accepts smart quotes', () => {
    expect(parseLooseJson('{“a”: “hi”}')).toEqual({ ok: true, value: { a: 'hi' } });
  });

  it('keeps escapes JSON does not know as literals instead of failing', () => {
    expect(parseLooseJson('{"re": "\\d+\\x"}')).toEqual({ ok: true, value: { re: '\\d+\\x' } });
    expect(parseLooseJson('{"a": "line\nbreak"}')).toEqual({ ok: true, value: { a: 'line\nbreak' } });
  });

  it('fixes .5 and +1 numbers', () => {
    expect(parseLooseJson('[.5, +1, -2]')).toEqual({ ok: true, value: [0.5, 1, -2] });
  });

  it('returns the strict error when the reply is not JSON at all', () => {
    const result = parseLooseJson('definitely not json');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/JSON|Unexpected/);
  });

  it('repairJsonText makes no promise the input was meant as JSON', () => {
    expect(repairJsonText('plain words')).toBe('"plain" "words"');
  });
});

describe('object slices in a reply', () => {
  it('finds balanced objects, ignores braces inside strings, and skips unmatched ones', () => {
    expect(objectSlices('x {"a": {"b": 1}} y')).toEqual(['{"a": {"b": 1}}']);
    expect(objectSlices('{"a": "}"}')).toEqual(['{"a": "}"}']);
    expect(objectSlices('{ not closed')).toEqual([]);
    expect(objectSlices('{bad} {"good": true}')).toEqual(['{bad}', '{"good": true}']);
  });
});
