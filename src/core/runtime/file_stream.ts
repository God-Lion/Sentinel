import * as fs from 'node:fs/promises';
import { assertNoSymlinkEscape, resolveWorkspacePath } from '../tools/pathSecurity.js';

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

export async function readFileStreamBounded(
  root: string,
  filePath: string,
  options: { offset?: number; length?: number; maxFileSize: number; maxReadChars: number }
): Promise<FileStreamResult> {
  const target = resolveWorkspacePath(root, filePath);
  await assertNoSymlinkEscape(root, target);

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
      const scanChunk = Buffer.allocUnsafe(65536);
      let pos = 0;
      let newlinesBeforeStart = 0;
      let totalNewlines = 0;
      while (pos < stats.size) {
        const toRead = Math.min(scanChunk.length, stats.size - pos);
        const { bytesRead: n } = await handle.read(scanChunk, 0, toRead, pos);
        if (n <= 0) break;
        if (pos + n <= start) {
          newlinesBeforeStart += countNewlinesInBuffer(scanChunk, n);
        } else if (pos < start) {
          newlinesBeforeStart += countNewlinesInBuffer(scanChunk, start - pos);
        }
        totalNewlines += countNewlinesInBuffer(scanChunk, n);
        pos += n;
      }
      startLine = newlinesBeforeStart + 1;
      totalLines = totalNewlines + 1;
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
