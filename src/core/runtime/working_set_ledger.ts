/**
 * Loop-Aware Ephemeral Working-Set Ledger (per-run / per-session).
 *
 * Tracks:
 * - Read byte/line ranges already in context (invalidated when a file is written)
 * - Failed command signatures and error digests
 * - Last typecheck/build error hash paired with the written-file state hash
 * - Active worktree path
 *
 * Produces deterministic, timestamp-free summaries ("already in context / unchanged
 * since last error") so prompt prefixes stay KV-cache-friendly and agents stop
 * burning turns in `cat`/`grep`/typecheck loops.
 */
import { createHash } from 'node:crypto';
import * as path from 'node:path';

export interface ReadRangeRecord {
  startOffset: number;
  endOffset: number;
  contentHash: string;
}

export interface FailedCommandRecord {
  signature: string;
  command: string;
  errorHash: string;
  summary: string;
  count: number;
}

export interface TypecheckErrorRecord {
  errorHash: string;
  fileStateHash: string;
  summary: string;
}

export interface WorkingSetMetrics {
  totalReads: number;
  duplicateReadHits: number;
  totalCommandChecks: number;
  duplicateFailedCommandHits: number;
  unchangedTypecheckHits: number;
  repeatRate: number;
}

export interface WorkingSetSnapshot {
  activeWorktreePath?: string;
  readFiles: Array<{ path: string; ranges: ReadRangeRecord[] }>;
  failedCommands: FailedCommandRecord[];
  lastTypecheckError?: TypecheckErrorRecord;
  fileHashes: Array<{ path: string; hash: string }>;
  metrics: WorkingSetMetrics;
}

function normalizePath(filePath: string): string {
  return path.posix.normalize(filePath.replace(/\\/g, '/')).replace(/^\.\//, '');
}

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ');
}

export function shortDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

export class WorkingSetLedger {
  private activeWorktreePath?: string;
  private readonly readRanges = new Map<string, ReadRangeRecord[]>();
  private readonly failedCommands = new Map<string, FailedCommandRecord>();
  private readonly fileHashes = new Map<string, string>();
  private lastTypecheckError?: TypecheckErrorRecord;

  private totalReads = 0;
  private duplicateReadHits = 0;
  private totalCommandChecks = 0;
  private duplicateFailedCommandHits = 0;
  private unchangedTypecheckHits = 0;

  setWorktreePath(worktreePath: string | undefined): void {
    this.activeWorktreePath = worktreePath?.trim() || undefined;
  }

  getWorktreePath(): string | undefined {
    return this.activeWorktreePath;
  }

  /** Computes a deterministic digest of all files written so far in this run. */
  currentFileStateHash(): string {
    const entries = [...this.fileHashes.entries()].sort(([a], [b]) => a.localeCompare(b));
    return shortDigest(JSON.stringify(entries));
  }

  /**
   * Records a file read range. Returns an "already in context" notice if an identical
   * or covering range with the same content hash is already present in this run's working set.
   */
  recordReadRange(
    filePath: string,
    startOffset: number,
    endOffset: number,
    contentOrHash: string
  ): { alreadyInContext: boolean; notice?: string; contentHash: string } {
    this.totalReads++;
    const key = normalizePath(filePath);
    const contentHash = contentOrHash.length === 12 && /^[0-9a-f]+$/.test(contentOrHash)
      ? contentOrHash
      : shortDigest(contentOrHash);
    const existing = this.readRanges.get(key) ?? [];
    const hit = existing.find(
      (r) => r.startOffset <= startOffset && r.endOffset >= endOffset && r.contentHash === contentHash
    );
    if (hit) {
      this.duplicateReadHits++;
      return {
        alreadyInContext: true,
        contentHash,
        notice: `Already in context: '${key}' bytes ${startOffset}..${endOffset} (hash ${contentHash}) is unchanged since your earlier read. Reuse the content already in context instead of re-reading.`,
      };
    }
    existing.push({ startOffset, endOffset, contentHash });
    // Keep at most 16 ranges per file to bound memory
    if (existing.length > 16) existing.shift();
    this.readRanges.set(key, existing);
    return { alreadyInContext: false, contentHash };
  }

  /** Invalidates cached read ranges for `filePath` and updates its written-file hash. */
  recordFileWrite(filePath: string, content: string): string {
    const key = normalizePath(filePath);
    const hash = shortDigest(content);
    this.fileHashes.set(key, hash);
    this.readRanges.delete(key);
    return hash;
  }

  /**
   * Checks whether `command` has already failed with unchanged files since its last failure.
   */
  checkFailedCommand(command: string): { repeated: boolean; notice?: string; record?: FailedCommandRecord } {
    this.totalCommandChecks++;
    const normalized = normalizeCommand(command);
    const sig = `${shortDigest(normalized)}:${this.currentFileStateHash()}`;
    const prev = this.failedCommands.get(sig);
    if (prev) {
      this.duplicateFailedCommandHits++;
      return {
        repeated: true,
        record: prev,
        notice: `Unchanged since last error (${prev.errorHash}): '${normalized}' already failed ${prev.count} time(s) with no file edits in between (${prev.summary}). Edit the source file before re-running.`,
      };
    }
    return { repeated: false };
  }

  /** Records a failed command signature + error digest for the current file state. */
  recordFailedCommand(command: string, errorOutput: string): FailedCommandRecord {
    const normalized = normalizeCommand(command);
    const sig = `${shortDigest(normalized)}:${this.currentFileStateHash()}`;
    const errorHash = shortDigest(errorOutput.trim().slice(-2000));
    const summary = errorOutput.trim().split(/\r?\n/).find(Boolean)?.slice(0, 160) ?? 'command failed';
    const existing = this.failedCommands.get(sig);
    const next: FailedCommandRecord = existing
      ? { ...existing, errorHash, summary, count: existing.count + 1 }
      : { signature: sig, command: normalized, errorHash, summary, count: 1 };
    this.failedCommands.set(sig, next);
    return next;
  }

  /**
   * Checks if typecheck/build is being re-invoked while files are unchanged since the last typecheck error.
   */
  checkTypecheckUnchanged(): { unchanged: boolean; notice?: string } {
    if (!this.lastTypecheckError) return { unchanged: false };
    const currentHash = this.currentFileStateHash();
    if (this.lastTypecheckError.fileStateHash === currentHash) {
      this.unchangedTypecheckHits++;
      return {
        unchanged: true,
        notice: `Unchanged since last typecheck error (${this.lastTypecheckError.errorHash}): no files have been modified since '${this.lastTypecheckError.summary}'. Fix the reported error before re-running typecheck.`,
      };
    }
    return { unchanged: false };
  }

  /** Records the outcome of a typecheck/build run (clears last error on success). */
  recordTypecheckOutcome(passed: boolean, errorOutput = ''): void {
    if (passed) {
      this.lastTypecheckError = undefined;
      return;
    }
    const errorHash = shortDigest(errorOutput.trim().slice(-2000));
    const summary = errorOutput.trim().split(/\r?\n/).find(Boolean)?.slice(0, 160) ?? 'typecheck failed';
    this.lastTypecheckError = {
      errorHash,
      fileStateHash: this.currentFileStateHash(),
      summary,
    };
  }

  metrics(): WorkingSetMetrics {
    const total = this.totalReads + this.totalCommandChecks;
    const repeats = this.duplicateReadHits + this.duplicateFailedCommandHits + this.unchangedTypecheckHits;
    return {
      totalReads: this.totalReads,
      duplicateReadHits: this.duplicateReadHits,
      totalCommandChecks: this.totalCommandChecks,
      duplicateFailedCommandHits: this.duplicateFailedCommandHits,
      unchangedTypecheckHits: this.unchangedTypecheckHits,
      repeatRate: total > 0 ? Math.min(1, repeats / total) : 0,
    };
  }

  snapshot(): WorkingSetSnapshot {
    return {
      ...(this.activeWorktreePath ? { activeWorktreePath: this.activeWorktreePath } : {}),
      readFiles: [...this.readRanges.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([p, ranges]) => ({ path: p, ranges: [...ranges] })),
      failedCommands: [...this.failedCommands.values()].sort((a, b) => a.signature.localeCompare(b.signature)),
      ...(this.lastTypecheckError ? { lastTypecheckError: { ...this.lastTypecheckError } } : {}),
      fileHashes: [...this.fileHashes.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([p, hash]) => ({ path: p, hash })),
      metrics: this.metrics(),
    };
  }

  /**
   * Produces a deterministic, prefix-stable summary (sorted keys, zero volatile timestamps)
   * suitable for appending to a scratchpad without busting LLM KV-cache prefixes.
   */
  formatStableSummary(): string {
    const lines: string[] = [];
    if (this.activeWorktreePath) {
      lines.push(`worktree: ${this.activeWorktreePath}`);
    }
    const readKeys = [...this.readRanges.keys()].sort();
    if (readKeys.length > 0) {
      lines.push(`in_context_reads: ${readKeys.join(', ')}`);
    }
    if (this.lastTypecheckError) {
      lines.push(
        `last_typecheck_error: [${this.lastTypecheckError.errorHash}] ${this.lastTypecheckError.summary}`
      );
    }
    const failed = [...this.failedCommands.values()].sort((a, b) => a.command.localeCompare(b.command));
    if (failed.length > 0) {
      lines.push(
        `failed_commands: ${failed.map((f) => `${f.command} (${f.errorHash} x${f.count})`).join(' | ')}`
      );
    }
    return lines.join('\n');
  }
}
