import { describe, it, expect } from 'vitest';
import { formatLogFile, formatLogLine, logFileName } from '../src/profiles/shared/log_file.js';

const T0 = Date.UTC(2026, 8, 29, 20, 41, 33, 553);
const now = new Date(Date.UTC(2026, 8, 29, 21, 0, 0));

describe('log file export', () => {
  it('renders one ISO-8601 line per entry', () => {
    expect(formatLogLine({ level: 'warn', component: 'Backend', message: 'slow', at: T0 })).toBe(
      '2026-09-29T20:41:33.553Z WARN    [Backend] slow'
    );
  });

  it('orders newest-first store input chronologically', () => {
    const text = formatLogFile(
      [
        { level: 'info', component: 'A', message: 'third', at: T0 + 2000 },
        { level: 'info', component: 'A', message: 'second', at: T0 + 1000 },
        { level: 'info', component: 'A', message: 'first', at: T0 },
      ],
      { now }
    );
    const lines = text.trimEnd().split('\n').filter((l) => !l.startsWith('#') && l);
    expect(lines.map((l) => l.split('] ')[1])).toEqual(['first', 'second', 'third']);
  });

  it('keeps entries with equal timestamps in their original store order (newest first input)', () => {
    const text = formatLogFile(
      [
        { level: 'info', component: 'A', message: 'later', at: T0 },
        { level: 'info', component: 'A', message: 'earlier', at: T0 },
      ],
      { now }
    );
    expect(text.indexOf('earlier')).toBeLessThan(text.indexOf('later'));
  });

  it('redacts secrets in messages and components', () => {
    const text = formatLogFile(
      [
        {
          level: 'error',
          component: 'Auth',
          message: 'call failed Authorization: Bearer abc.def.ghi key sk-abcdefghijklmnopqrstuvwx',
          at: T0,
        },
      ],
      { now }
    );
    expect(text).not.toContain('abc.def.ghi');
    expect(text).not.toContain('sk-abcdefghijklmnopqrstuvwx');
    expect(text).toContain('[REDACTED');
  });

  it('indents continuation lines so multi-line messages stay one entry', () => {
    const line = formatLogLine({ level: 'error', component: 'X', message: 'boom\nat foo\r\nat bar', at: T0 });
    expect(line.split('\n')).toEqual([
      '2026-09-29T20:41:33.553Z ERROR   [X] boom',
      '    at foo',
      '    at bar',
    ]);
  });

  it('states when a filtered export leaves entries out', () => {
    const text = formatLogFile([{ level: 'error', component: 'X', message: 'e', at: T0 }], {
      now,
      filter: 'error',
      totalEntries: 5,
    });
    expect(text).toContain('# Entries: 1 of 5 (filter: error)');
    expect(text).toContain('# Generated: 2026-09-29T21:00:00.000Z');
  });

  it('survives an invalid timestamp and an empty log', () => {
    expect(formatLogLine({ level: 'info', component: 'X', message: 'm', at: NaN })).toContain('unknown-time');
    expect(formatLogFile([], { now })).toContain('# Entries: 0');
  });

  it('builds a file name that is valid on Windows', () => {
    expect(logFileName(new Date(Date.UTC(2026, 8, 29, 20, 41, 33, 553)))).toBe('agent-pipeline-2026-09-29T20-41-33Z.log');
  });
});
