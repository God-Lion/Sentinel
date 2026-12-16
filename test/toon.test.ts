import { describe, it, expect } from 'vitest';
import { decode, encode, encodeTable, type ToonValue } from '../src/core/utils/toon.js';

const roundTrip = (value: ToonValue) => expect(decode(encode(value))).toEqual(value);

describe('toon encode', () => {
  it('writes uniform objects as one table with the keys declared once', () => {
    const text = encode({ tasks: [{ id: 'T-1', title: 'Fix login', status: 'running' }, { id: 'T-2', title: 'Write docs', status: 'todo' }] });
    expect(text).toBe('tasks[2]{id,title,status}:\n  T-1,Fix login,running\n  T-2,Write docs,todo');
  });

  it('quotes only what would be misread or would break a row', () => {
    const text = encode({ rows: [{ a: 'plain', b: 'with, comma', c: '42', d: '', e: 'true', f: 'a: b', g: ' padded', h: '- dash', i: 'say "hi"\nnow' }] });
    expect(text).toBe('rows[1]{a,b,c,d,e,f,g,h,i}:\n  plain,"with, comma","42","","true","a: b"," padded","- dash","say \\"hi\\"\\nnow"');
  });

  it('writes primitives, nested objects and primitive arrays', () => {
    expect(encode({ name: 'x', count: 3, ok: true, none: null, nested: { tags: ['a', 'b'], empty: [] } })).toBe(
      'name: x\ncount: 3\nok: true\nnone: null\nnested:\n  tags[2]: a,b\n  empty[0]:'
    );
  });

  it('turns non-finite numbers into null instead of writing text a reader would take for a word', () => {
    expect(encode({ a: Number.NaN, b: Infinity })).toBe('a: null\nb: null');
  });

  it('encodeTable drops columns nobody filled in and writes gaps as null', () => {
    const text = encodeTable('todo', [
      { id: 'T-1', note: undefined, who: 'team' },
      { id: 'T-2', note: '', who: undefined },
    ]);
    expect(text).toBe('todo[2]{id,who}:\n  T-1,team\n  T-2,null');
    expect(encodeTable('none', [])).toBe('');
    expect(encodeTable('blank', [{ a: undefined }])).toBe('');
  });
});

describe('toon decode', () => {
  it('round-trips every shape it writes', () => {
    roundTrip({ tasks: [{ id: 'T-1', title: 'Hello, "world"', n: 1.5, done: false, gap: null }] });
    roundTrip({ a: { b: { c: [1, 2, 3] } }, list: [] });
    roundTrip({ 'odd key': 'v', 'x-y': 1 });
    roundTrip([{ a: 1 }, { a: 2 }]);
    roundTrip([1, 'two', true, null]);
    roundTrip('just text');
    roundTrip({ text: 'multi\nline\ttabbed\\slash' });
    roundTrip({ mixed: [1, { a: 1, b: [1, 2] }, [3, 4], 'x', {}] });
    roundTrip({ items: [{ id: 1, rows: [{ x: 1, y: 2 }] }, { id: 2, other: 'z' }] });
    roundTrip({ items: [{ a: 1 }, { b: 2 }] });
  });

  it('keeps strings that look like other types as strings', () => {
    const value = { a: '42', b: 'true', c: 'null', d: '', e: '-1x' };
    expect(decode(encode(value))).toEqual(value);
  });

  it('rejects malformed input rather than guessing', () => {
    expect(() => decode('')).toThrow(/empty/);
    expect(() => decode('t[2]{a,b}:\n  1,2')).toThrow();
    expect(() => decode('t[1]{a,b}:\n  1')).toThrow(/columns/);
    expect(() => decode('t[2]: a')).toThrow(/expected 2 values/);
    expect(() => decode('a: "open')).toThrow(/unterminated/);
    expect(() => decode('a: 1\n b: 2')).toThrow(/indent/);
    expect(() => decode('a: 1\nnot a keyed line')).toThrow();
  });
});
