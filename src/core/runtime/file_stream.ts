import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { assertNoSymlinkEscape, resolveWorkspacePath } from '../tools/pathSecurity.js';
import { assertReadAllowed } from './change_policy.js';

function countNewlinesInBuffer(buf: Buffer, end: number): number {
  let count = 0;
  for (let i = 0; i < end; i++) {
    if (buf[i] === 0x0a) count++;
  }
  return count;
}

export interface FileStreamResult {
  content: string;
  totalBytes: number;
  readBytes: number;
  isTruncated: boolean;
  startLine: number;
  endLine: number;
  totalLines?: number;
}

const INDEX_CHUNK_SIZE = 65536;
const MAX_LINE_INDEX_ENTRIES = 32;

interface LineIndexEntry {
  prefixNewlines: number[];
  totalLines: number;
}

const lineIndexCache = new Map<string, LineIndexEntry>();

function getOrCacheLineIndex(key: string, entry?: LineIndexEntry): LineIndexEntry | undefined {
  if (entry) {
    lineIndexCache.delete(key);
    lineIndexCache.set(key, entry);
    if (lineIndexCache.size > MAX_LINE_INDEX_ENTRIES) {
      const oldest = lineIndexCache.keys().next().value;
      if (oldest !== undefined) lineIndexCache.delete(oldest);
    }
    return entry;
  }
  const hit = lineIndexCache.get(key);
  if (hit) {
    lineIndexCache.delete(key);
    lineIndexCache.set(key, hit);
  }
  return hit;
}

async function resolveLinePosition(
  handle: fs.FileHandle,
  cacheKey: string,
  fileSize: number,
  start: number
): Promise<{ startLine: number; totalLines: number }> {
  let index = getOrCacheLineIndex(cacheKey);
  if (!index) {
    const scanChunk = Buffer.allocUnsafe(INDEX_CHUNK_SIZE);
    const prefixNewlines: number[] = [];
    let pos = 0;
    let totalNewlines = 0;
    while (pos < fileSize) {
      const toRead = Math.min(INDEX_CHUNK_SIZE, fileSize - pos);
      const { bytesRead: n } = await handle.read(scanChunk, 0, toRead, pos);
      if (n <= 0) break;
      totalNewlines += countNewlinesInBuffer(scanChunk, n);
      prefixNewlines.push(totalNewlines);
      pos += n;
    }
    index = getOrCacheLineIndex(cacheKey, { prefixNewlines, totalLines: totalNewlines + 1 })!;
  }
  const chunkIdx = Math.floor(start / INDEX_CHUNK_SIZE);
  let newlinesBeforeStart = chunkIdx > 0 ? (index.prefixNewlines[chunkIdx - 1] ?? 0) : 0;
  const tailOffset = start - chunkIdx * INDEX_CHUNK_SIZE;
  if (tailOffset > 0) {
    const tailBuf = Buffer.allocUnsafe(tailOffset);
    const { bytesRead: n } = await handle.read(tailBuf, 0, tailOffset, chunkIdx * INDEX_CHUNK_SIZE);
    newlinesBeforeStart += countNewlinesInBuffer(tailBuf, n);
  }
  return { startLine: newlinesBeforeStart + 1, totalLines: index.totalLines };
}

export async function readFileStreamBounded(
  root: string,
  filePath: string,
  options: { offset?: number; length?: number; maxFileSize: number; maxReadChars: number }
): Promise<FileStreamResult> {
  const target = resolveWorkspacePath(root, filePath);
  await assertNoSymlinkEscape(root, target);
  assertReadAllowed(path.relative(root, target));

  const stats = await fs.stat(target);
  if (stats.isDirectory()) {
    throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${filePath}'`), { code: 'EISDIR' });
  }
  if (stats.size > options.maxFileSize) {
    throw new Error(`File exceeds maximum allowed size (${options.maxFileSize} bytes)`);
  }

  const start = Math.min(Math.max(0, Math.floor(options.offset ?? 0)), stats.size);
  const length = Math.min(options.length ?? options.maxReadChars, Math.max(0, stats.size - start));
  const end = Math.min(start + length, stats.size);

  if (start >= stats.size || length <= 0) {
    return {
      content: '',
      totalBytes: stats.size,
      readBytes: 0,
      isTruncated: false,
      startLine: 1,
      endLine: 1,
      totalLines: stats.size === 0 ? 0 : undefined,
    };
  }

  const buf = Buffer.allocUnsafe(end - start);
  const handle = await fs.open(target, 'r');
  let bytesRead = 0;
  let startLine = 1;
  let totalLines: number | undefined;
  try {
    ({ bytesRead } = await handle.read(buf, 0, end - start, start));
    if (stats.size <= 2 * 1024 * 1024 && (start > 0 || end < stats.size)) {
      const cacheKey = `${target}:${stats.mtimeMs}:${stats.size}`;
      ({ startLine, totalLines } = await resolveLinePosition(handle, cacheKey, stats.size, start));
    }
  } finally {
    await handle.close();
  }

  const content = buf.subarray(0, bytesRead).toString('utf-8');
  const chunkNewlines = countNewlinesInBuffer(buf, bytesRead);
  const endLine = startLine + chunkNewlines;
  if (totalLines === undefined && start === 0 && end >= stats.size) {
    totalLines = endLine;
  }
  return {
    content,
    totalBytes: stats.size,
    readBytes: Buffer.byteLength(content, 'utf-8'),
    isTruncated: end < stats.size,
    startLine,
    endLine,
    ...(totalLines !== undefined ? { totalLines } : {}),
  };
}
