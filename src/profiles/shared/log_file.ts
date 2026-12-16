/**
 * Plain-text log file export.
 *
 * Turns the in-memory console entries into a shareable `.log` document: chronological, one
 * ISO 8601 timestamp per line and CWE-532 sanitized, since the text leaves the app once it is
 * copied or downloaded. Pure and free of Node/DOM APIs so the UI and tests can both use it.
 */

import { redactCwe532Secrets } from './log_sanitizer.js';

export interface LogFileEntry {
  level: string;
  component: string;
  message: string;
  /** Epoch ms. */
  at: number;
  /** Tags entries of one run, so runs interleaved in a shared file can be told apart. */
  runId?: string;
}

export interface LogFileOptions {
  /** Shown in the header, e.g. the active level filter. */
  filter?: string;
  /** Total entries held before filtering, so a filtered export says what it left out. */
  totalEntries?: number;
  /** Clock override for deterministic output in tests. */
  now?: Date;
}

const LEVEL_WIDTH = 8;

const clean = (value: string): string => redactCwe532Secrets(value);

/** Continuation lines are indented so a multi-line message never looks like several entries. */
const formatMessage = (message: string): string => clean(message).replace(/\r?\n/g, '\n    ');

export function formatLogLine(entry: LogFileEntry): string {
  const at = Number.isFinite(entry.at) ? new Date(entry.at).toISOString() : 'unknown-time';
  const level = clean(entry.level).toUpperCase().padEnd(LEVEL_WIDTH);
  const run = entry.runId ? `[run:${clean(entry.runId)}]` : '';
  return `${at} ${level}${run}[${clean(entry.component)}] ${formatMessage(entry.message)}`;
}

/**
 * The store prepends new entries, so input is newest-first; the file is always oldest-first.
 * Entries with the same millisecond are flipped back with it, keeping their real order.
 */
export function formatLogFile(entries: readonly LogFileEntry[], options: LogFileOptions = {}): string {
  const chronological = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => a.entry.at - b.entry.at || b.index - a.index)
    .map(({ entry }) => entry);

  const generatedAt = (options.now ?? new Date()).toISOString();
  const header = [
    '# Agent Pipeline log',
    `# Generated: ${generatedAt}`,
    `# Entries: ${chronological.length}${
      options.totalEntries !== undefined && options.totalEntries !== chronological.length
        ? ` of ${options.totalEntries} (filter: ${options.filter ?? 'none'})`
        : ''
    }`,
    '# Secrets and credentials are redacted (CWE-532).',
    '',
  ];

  return [...header, ...chronological.map(formatLogLine)].join('\n') + '\n';
}

/** `agent-pipeline-2026-09-29T20-41-33Z.log`: colons are not valid in Windows file names. */
export function logFileName(now: Date = new Date()): string {
  return `agent-pipeline-${now.toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-')}.log`;
}
