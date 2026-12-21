/**
 * Kernel Capability Guard — least-privilege manifest enforcement for Lego Bricks.
 *
 * Every brick receives a scoped permission checker built strictly from its declared
 * `permissions` manifest (fs globs, egress hosts, db tables, capabilities, event topics).
 */
import { matchGlob } from '../security/capabilities.js';
import type { BrickPermission } from './contracts.js';

export type PermissionCheck =
  | { kind: 'fs'; mode: 'read' | 'write'; path: string }
  | { kind: 'egress'; host: string }
  | { kind: 'db'; table: string };

export class BrickPermissionError extends Error {
  override readonly name = 'BrickPermissionError';
  constructor(
    readonly brickId: string,
    message: string
  ) {
    super(`[Brick:${brickId}] Permission denied: ${message}`);
  }
}

export function assertBrickPermission(
  brickId: string,
  permissions: readonly BrickPermission[],
  check: PermissionCheck
): void {
  if (check.kind === 'fs') {
    const allowed = permissions.some(
      (p) =>
        p.kind === 'fs' &&
        (p.mode === 'write' || check.mode === 'read') &&
        p.globs.some((g) => matchGlob(g, check.path))
    );
    if (!allowed) {
      throw new BrickPermissionError(brickId, `fs:${check.mode} on "${check.path}" is not in brick manifest`);
    }
    return;
  }

  if (check.kind === 'egress') {
    const host = check.host.toLowerCase();
    const allowed = permissions.some(
      (p) => p.kind === 'egress' && p.hosts.some((h) => h.toLowerCase() === host)
    );
    if (!allowed) {
      throw new BrickPermissionError(brickId, `egress host "${host}" is not in brick manifest`);
    }
    return;
  }

  const table = check.table.toLowerCase();
  const allowed = permissions.some(
    (p) => p.kind === 'db' && p.tables.some((t) => t === '*' || t.toLowerCase() === table)
  );
  if (!allowed) {
    throw new BrickPermissionError(brickId, `db table "${table}" is not in brick manifest`);
  }
}
