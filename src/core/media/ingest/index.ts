/**
 * Bounded Streaming Media Ingest (`media:ingest`).
 *
 * Prevents raw base64/binary blobs from flooding local SLM context windows
 * (e.g. Colab L4 dual-SLM with 16K context) by sniffing magic bytes, enforcing
 * strict size/chunk caps, content-addressing with SHA-256, and emitting a compact
 * provenance-tagged envelope written to external temp storage.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { StepHandler } from '../../pipelines/step_registry.js';

export interface MediaIngestOptions {
  /** Maximum input size in bytes (default: 10 MiB). */
  maxBytes?: number;
  /** Maximum characters per extracted chunk (default: 4000). */
  chunkChars?: number;
  /** Maximum number of chunks retained (default: 32). */
  maxChunks?: number;
  /** External temp directory for content-addressed envelopes (never inside repo DBs). */
  tempDir?: string;
  /** Optional local STT transcriber (e.g. Parakeet/Whisper) for audio inputs. */
  transcribeAudio?: (bytes: Buffer, mime: string) => Promise<{ text: string; durationSec?: number }>;
}

export interface MediaIngestEnvelope {
  sourceHash: string;
  mime: string;
  bytes: number;
  pagesOrDuration: number;
  extractedText: string;
  chunks: string[];
  truncated: boolean;
  storedPath?: string;
}

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_CHUNK_CHARS = 4_000;
const DEFAULT_MAX_CHUNKS = 32;

const MAGIC_SIGNATURES: ReadonlyArray<{ mime: string; offset?: number; bytes: readonly number[] }> = [
  { mime: 'application/pdf', bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] }, // %PDF-
  { mime: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47] },
  { mime: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  { mime: 'image/gif', bytes: [0x47, 0x49, 0x46, 0x38] }, // GIF8
  { mime: 'audio/mpeg', bytes: [0x49, 0x44, 0x33] }, // ID3
  { mime: 'audio/ogg', bytes: [0x4f, 0x67, 0x67, 0x53] }, // OggS
  { mime: 'video/webm', bytes: [0x1a, 0x45, 0xdf, 0xa3] },
  { mime: 'application/zip', bytes: [0x50, 0x4b, 0x03, 0x04] },
];

function matchesBytes(buf: Buffer, bytes: readonly number[], offset = 0): boolean {
  if (buf.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (buf[offset + i] !== bytes[i]) return false;
  }
  return true;
}

function isWavBuffer(buf: Buffer): boolean {
  return matchesBytes(buf, [0x52, 0x49, 0x46, 0x46], 0) && matchesBytes(buf, [0x57, 0x41, 0x56, 0x45], 8);
}

function isMpegFrameSync(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0;
}

function sniffUtf8TextMime(buf: Buffer): string {
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  if (sample.includes(0)) return 'application/octet-stream';
  const trimmed = sample.toString('utf8').trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      JSON.parse(buf.toString('utf8'));
      return 'application/json';
    } catch {
      return 'text/plain';
    }
  }
  return 'text/plain';
}

/**
 * Sniffs MIME type strictly from magic bytes (never trusts file extensions).
 */
export function sniffMimeFromBytes(buf: Buffer): string {
  for (const sig of MAGIC_SIGNATURES) {
    if (matchesBytes(buf, sig.bytes, sig.offset)) return sig.mime;
  }
  if (isWavBuffer(buf)) return 'audio/wav';
  if (isMpegFrameSync(buf)) return 'audio/mpeg';
  return sniffUtf8TextMime(buf);
}

function extractTextFromPdfBytes(buf: Buffer): { text: string; pages: number } {
  const latin = buf.toString('latin1');
  const pageMatches = latin.match(/\/Type\s*\/Page\b/g);
  const pages = pageMatches ? pageMatches.length : 1;
  // Lightweight printable text extraction from PDF literal strings `(...)`
  const parts: string[] = [];
  const regex = /\(([^()\\]{2,200})\)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(latin)) !== null) {
    const clean = m[1].replace(/[^\x20-\x7e]+/g, ' ').trim();
    if (clean.length >= 2) parts.push(clean);
    if (parts.length >= 2000) break;
  }
  return { text: parts.join(' ').trim(), pages };
}

function chunkText(text: string, chunkChars: number, maxChunks: number): { chunks: string[]; truncated: boolean } {
  if (!text) return { chunks: [], truncated: false };
  const chunks: string[] = [];
  let offset = 0;
  while (offset < text.length && chunks.length < maxChunks) {
    chunks.push(text.slice(offset, offset + chunkChars));
    offset += chunkChars;
  }
  return { chunks, truncated: offset < text.length };
}

export async function ingestMediaBuffer(
  input: Buffer | Uint8Array | string,
  options: MediaIngestOptions = {}
): Promise<MediaIngestEnvelope> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const chunkChars = options.chunkChars ?? DEFAULT_CHUNK_CHARS;
  const maxChunks = options.maxChunks ?? DEFAULT_MAX_CHUNKS;

  const rawBuf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  if (rawBuf.length > maxBytes) {
    throw new Error(`Media payload exceeds maxBytes cap (${rawBuf.length} > ${maxBytes})`);
  }

  const sourceHash = createHash('sha256').update(rawBuf).digest('hex');
  const mime = sniffMimeFromBytes(rawBuf);

  let extractedText = '';
  let pagesOrDuration = 0;

  if (mime === 'text/plain' || mime === 'application/json') {
    extractedText = rawBuf.toString('utf8');
    pagesOrDuration = Math.max(1, Math.ceil(extractedText.length / chunkChars));
  } else if (mime === 'application/pdf') {
    const pdf = extractTextFromPdfBytes(rawBuf);
    extractedText = pdf.text;
    pagesOrDuration = pdf.pages;
  } else if (mime.startsWith('audio/') && options.transcribeAudio) {
    const stt = await options.transcribeAudio(rawBuf, mime);
    extractedText = stt.text;
    pagesOrDuration = stt.durationSec ?? 0;
  } else {
    extractedText = `[binary:${mime} bytes=${rawBuf.length} sha256=${sourceHash.slice(0, 12)}]`;
    pagesOrDuration = 1;
  }

  const { chunks, truncated } = chunkText(extractedText, chunkChars, maxChunks);
  const boundedText = chunks.join('\n');

  const envelope: MediaIngestEnvelope = {
    sourceHash,
    mime,
    bytes: rawBuf.length,
    pagesOrDuration,
    extractedText: boundedText,
    chunks,
    truncated,
  };

  if (options.tempDir !== '') {
    const dir = resolve(options.tempDir ?? join(tmpdir(), 'agentp-temp-media'));
    mkdirSync(dir, { recursive: true });
    const storedPath = join(dir, `${sourceHash}.json`);
    writeFileSync(storedPath, JSON.stringify(envelope, null, 2), 'utf8');
    envelope.storedPath = storedPath;
  }

  return envelope;
}

/**
 * Creates a `media` workflow step handler that ingests media from scope and stores
 * the compact `MediaIngestEnvelope` into `step.into`.
 */
export function createMediaStepHandler(options: MediaIngestOptions = {}): StepHandler<any, undefined> {
  return {
    kind: 'media',
    parse(_raw, cx) {
      const { step, where, base, allow, fail, mapOf, onlyKeys, expression, isUsableName } = cx;
      allow('into');
      const m = mapOf(step.media, `${where}.media`);
      onlyKeys(m, ['source', 'max_bytes'], `${where}.media`);
      if (step.into !== undefined && !isUsableName(step.into)) {
        fail(`${where}.into is not a usable name`);
      }
      return {
        ...base,
        kind: 'media',
        source: expression(m.source, `${where}.media.source`),
        maxBytes: typeof m.max_bytes === 'number' ? m.max_bytes : undefined,
        into: step.into ?? 'mediaEnvelope',
      };
    },
    async exec(step, ec) {
      const { evaluate } = await import('../../pipelines/expr.js');
      const raw = evaluate(step.source, ec.scope);
      const buf =
        Buffer.isBuffer(raw) || raw instanceof Uint8Array
          ? raw
          : typeof raw === 'string'
            ? Buffer.from(raw, 'utf8')
            : Buffer.from(JSON.stringify(raw ?? ''), 'utf8');
      const envelope = await ingestMediaBuffer(buf, {
        ...options,
        maxBytes: step.maxBytes ?? options.maxBytes,
      });
      ec.scope[step.into ?? 'mediaEnvelope'] = envelope;
      return undefined;
    },
  };
}
