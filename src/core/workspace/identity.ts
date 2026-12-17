/**
 * The cryptography behind a workspace's identity: how a folder is told apart from its other spellings, how a block is hashed,
 * and how a ledger is checked. Pure, no I/O.
 *
 * Each block commits to the one before it (`hash = SHA-256(prevHash, seq, time, kind, ref, data)`), so changing or removing a
 * block breaks every hash after it. That makes a ledger tamper-evident to anyone who holds a copy of its head hash; it is not
 * tamper-proof against someone who can rewrite the whole file, and it is not a signature.
 */
import { createHash, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import type { ChainBlock, ChainKind, ChainVerification } from './types.js';

export const ZERO_HASH = '0'.repeat(64);
const ID_HEX_CHARS = 24;

/** One folder, one key: absolute, forward slashes, no trailing slash, and lower case where the file system ignores case (Windows). */
export function rootKey(folder: string): string {
  const absolute = resolve(folder).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

/** JSON with every object's keys in order, so the same data always hashes the same. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export interface BlockFields {
  seq: number;
  /** Milliseconds since the epoch. */
  at: number;
  kind: ChainKind;
  ref: string;
  data: Record<string, unknown>;
  prevHash: string;
}

export function blockHash(block: BlockFields): string {
  return createHash('sha256')
    .update([block.prevHash, block.seq, block.at, block.kind, block.ref, canonicalJson(block.data)].join('\n'))
    .digest('hex');
}

/** The id of the workspace whose ledger starts with the block that hashes to `genesisHash`. */
export const workspaceIdOf = (genesisHash: string): string => `ws-${genesisHash.slice(0, ID_HEX_CHARS)}`;

/** The first block of a new workspace's ledger. The random nonce makes two workspaces at one path (after a delete) different identities. */
export function genesisBlock(input: { root: string; name: string; at: number }): BlockFields & { hash: string; id: string } {
  const fields: BlockFields = {
    seq: 0,
    at: input.at,
    kind: 'workspace.created',
    ref: 'genesis',
    data: { version: 1, root: input.root, name: input.name, nonce: randomBytes(16).toString('hex') },
    prevHash: ZERO_HASH,
  };
  const hash = blockHash(fields);
  return { ...fields, hash, id: workspaceIdOf(hash) };
}

/** Checks a ledger front to back (oldest first): numbering, links, hashes, and, when given, that the id belongs to the first block. */
export function verifyChain(blocks: ChainBlock[], expectedId?: string): ChainVerification {
  let prev = ZERO_HASH;
  for (const [index, block] of blocks.entries()) {
    const fail = (reason: string): ChainVerification => ({ ok: false, blocks: blocks.length, head: blocks.at(-1)?.hash ?? ZERO_HASH, brokenAt: block.seq, reason });
    if (block.seq !== index) return fail(`block ${index} is numbered ${block.seq}`);
    if (block.prevHash !== prev) return fail('it does not follow the block before it');
    const at = Date.parse(block.at);
    if (!Number.isFinite(at)) return fail('its time cannot be read');
    if (blockHash({ seq: block.seq, at, kind: block.kind, ref: block.ref, data: block.data, prevHash: block.prevHash }) !== block.hash) return fail('its contents do not match its hash');
    if (index === 0 && expectedId && workspaceIdOf(block.hash) !== expectedId) return fail('the first block does not belong to this workspace id');
    prev = block.hash;
  }
  if (blocks.length === 0) return { ok: false, blocks: 0, head: ZERO_HASH, brokenAt: 0, reason: 'the ledger is empty' };
  return { ok: true, blocks: blocks.length, head: prev };
}
