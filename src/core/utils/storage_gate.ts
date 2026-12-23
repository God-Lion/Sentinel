/**
 * Read-only SQLite storage inspection and explicit PostgreSQL migration deferral gate.
 *
 * Partitioned SQLite (WAL) remains Sentinel's default database engine. PostgreSQL migration
 * is only scoped when sustained write contention, latency, WAL growth, or multi-node write
 * requirements cross the explicit thresholds below.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { PIPELINE_DB_REGISTRY } from './db_registry.js';

export interface PostgresGateThresholds {
  maxBusyEventsPerMinute: number;
  maxWriteP95Ms: number;
  maxWalSizeMb: number;
  sustainedWindowMinutes: number;
  maxConcurrentNodes: number;
}

export const DEFAULT_POSTGRES_GATE_THRESHOLDS: Readonly<PostgresGateThresholds> = {
  maxBusyEventsPerMinute: 10,
  maxWriteP95Ms: 150,
  maxWalSizeMb: 64,
  sustainedWindowMinutes: 15,
  maxConcurrentNodes: 1,
};

export interface WalFileEntry {
  name: string;
  walSizeMb: number;
}

export interface SqliteContentionSnapshot {
  nodeCount: number;
  busyEventsPerMinute: number;
  writeP95Ms: number;
  maxWalSizeMb: number;
  sustainedMinutes: number;
  dbCount: number;
  totalSizeMb: number;
  walFiles: WalFileEntry[];
}

export type PostgresMigrationGateTrigger =
  | 'multi_node_writes'
  | 'sustained_busy_contention'
  | 'sustained_write_latency'
  | 'sustained_wal_growth';

export interface PostgresMigrationVerdict {
  engine: 'sqlite-wal';
  decision: 'keep_sqlite' | 'scope_postgres_migration';
  triggeredGates: PostgresMigrationGateTrigger[];
  reason: string;
  thresholds: PostgresGateThresholds;
  snapshot: SqliteContentionSnapshot;
}

const BYTES_PER_MB = 1024 * 1024;
const roundMb = (bytes: number): number => Math.round((bytes / BYTES_PER_MB) * 1000) / 1000;

export function evaluatePostgresMigrationGate(
  snapshot: SqliteContentionSnapshot,
  overrides: Partial<PostgresGateThresholds> = {}
): PostgresMigrationVerdict {
  const thresholds: PostgresGateThresholds = { ...DEFAULT_POSTGRES_GATE_THRESHOLDS, ...overrides };
  const triggeredGates: PostgresMigrationGateTrigger[] = [];

  if (snapshot.nodeCount > thresholds.maxConcurrentNodes) {
    triggeredGates.push('multi_node_writes');
  }

  const sustained = snapshot.sustainedMinutes >= thresholds.sustainedWindowMinutes;
  if (sustained && snapshot.busyEventsPerMinute > thresholds.maxBusyEventsPerMinute) {
    triggeredGates.push('sustained_busy_contention');
  }
  if (sustained && snapshot.writeP95Ms > thresholds.maxWriteP95Ms) {
    triggeredGates.push('sustained_write_latency');
  }
  if (sustained && snapshot.maxWalSizeMb > thresholds.maxWalSizeMb) {
    triggeredGates.push('sustained_wal_growth');
  }

  const decision = triggeredGates.length > 0 ? 'scope_postgres_migration' : 'keep_sqlite';
  const reason =
    decision === 'keep_sqlite'
      ? 'Partitioned SQLite (WAL) remains within thresholds; PostgreSQL migration deferred.'
      : `PostgreSQL migration gate triggered by: ${triggeredGates.join(', ')}.`;

  return {
    engine: 'sqlite-wal',
    decision,
    triggeredGates,
    reason,
    thresholds,
    snapshot,
  };
}

export interface InspectStorageOptions {
  nodeCount?: number;
  busyEventsPerMinute?: number;
  writeP95Ms?: number;
  sustainedMinutes?: number;
  thresholds?: Partial<PostgresGateThresholds>;
}

function safeFileSize(filePath: string): number {
  try {
    const st = statSync(filePath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

export function inspectSqliteStorageDirectory(
  dbDir: string,
  options: InspectStorageOptions = {}
): PostgresMigrationVerdict {
  const dbNames = new Set<string>();
  for (const spec of PIPELINE_DB_REGISTRY) {
    if (spec.defaultFile.endsWith('.db')) dbNames.add(path.basename(spec.defaultFile));
  }
  if (existsSync(dbDir)) {
    try {
      for (const entry of readdirSync(dbDir)) {
        if (entry.endsWith('.db')) dbNames.add(entry);
      }
    } catch {
      // Unreadable dir: report empty snapshot without mutating anything.
    }
  }

  let dbCount = 0;
  let totalBytes = 0;
  let maxWalBytes = 0;
  const walFiles: WalFileEntry[] = [];

  for (const name of [...dbNames].sort()) {
    const dbPath = path.join(dbDir, name);
    const size = safeFileSize(dbPath);
    if (size === 0 && !existsSync(dbPath)) continue;
    dbCount += 1;
    totalBytes += size;
    const walPath = `${dbPath}-wal`;
    if (existsSync(walPath)) {
      const walBytes = safeFileSize(walPath);
      if (walBytes > maxWalBytes) maxWalBytes = walBytes;
      walFiles.push({ name: `${name}-wal`, walSizeMb: roundMb(walBytes) });
    }
  }

  const snapshot: SqliteContentionSnapshot = {
    nodeCount: options.nodeCount ?? 1,
    busyEventsPerMinute: options.busyEventsPerMinute ?? 0,
    writeP95Ms: options.writeP95Ms ?? 0,
    maxWalSizeMb: roundMb(maxWalBytes),
    sustainedMinutes: options.sustainedMinutes ?? 0,
    dbCount,
    totalSizeMb: roundMb(totalBytes),
    walFiles,
  };

  return evaluatePostgresMigrationGate(snapshot, options.thresholds);
}
