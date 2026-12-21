/**
 * Append-Only Temporal Entity-Relation Knowledge Graph with Contradiction Detection.
 *
 * Stores `(subject -> predicate -> object)` triples with `valid_from`, `valid_to`,
 * `source_trace_id`, and `superseded_by` provenance. Asserting a conflicting object
 * for the same `(tenant, subject, predicate)` atomically closes the prior fact and
 * returns the contradicted record(s), solving stale-fact compaction drift.
 */
import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import { openDatabase } from '../utils/sqlite_file.js';

export interface TemporalFact {
  id: string;
  tenantId: string;
  subject: string;
  predicate: string;
  object: string;
  validFrom: number;
  validTo: number | null;
  sourceTraceId?: string;
  confidence: number;
  supersededBy?: string;
}

export interface AssertFactInput {
  tenantId?: string;
  subject: string;
  predicate: string;
  object: string;
  validFrom?: number;
  sourceTraceId?: string;
  confidence?: number;
}

export interface AssertFactResult {
  status: 'inserted' | 'unchanged' | 'superseded';
  fact: TemporalFact;
  contradicted: TemporalFact[];
}

export interface TemporalQueryOptions {
  tenantId?: string;
  subject?: string;
  predicate?: string;
  object?: string;
  /** Point-in-time timestamp (ms). Defaults to current active facts (`valid_to IS NULL`). */
  asOf?: number;
  limit?: number;
}

interface FactRow {
  id: string;
  tenant_id: string;
  subject: string;
  predicate: string;
  object: string;
  valid_from: number;
  valid_to: number | null;
  source_trace_id: string | null;
  confidence: number;
  superseded_by: string | null;
}

function rowToFact(r: FactRow): TemporalFact {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    subject: r.subject,
    predicate: r.predicate,
    object: r.object,
    validFrom: r.valid_from,
    validTo: r.valid_to,
    ...(r.source_trace_id ? { sourceTraceId: r.source_trace_id } : {}),
    confidence: r.confidence,
    ...(r.superseded_by ? { supersededBy: r.superseded_by } : {}),
  };
}

function norm(s: string): string {
  return s.trim().replace(/\s+/g, ' ');
}

export class TemporalKnowledgeGraph {
  private conn: Database.Database | null = null;

  constructor(private readonly dbPath: string = ':memory:') {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS temporal_facts (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          subject TEXT NOT NULL,
          predicate TEXT NOT NULL,
          object TEXT NOT NULL,
          valid_from INTEGER NOT NULL,
          valid_to INTEGER,
          source_trace_id TEXT,
          confidence REAL NOT NULL DEFAULT 1.0,
          superseded_by TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_tf_active ON temporal_facts (tenant_id, subject, predicate, valid_to);
        CREATE INDEX IF NOT EXISTS idx_tf_time ON temporal_facts (tenant_id, valid_from, valid_to);
      `);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  /**
   * Asserts a fact with automatic contradiction detection and atomic temporal superseding.
   */
  assertFact(input: AssertFactInput): AssertFactResult {
    const tenantId = (input.tenantId ?? 'default').trim() || 'default';
    const subject = norm(input.subject);
    const predicate = norm(input.predicate);
    const object = norm(input.object);
    if (!subject || !predicate || !object) {
      throw new Error('Temporal fact requires non-empty subject, predicate, and object');
    }
    const validFrom = input.validFrom ?? Date.now();
    const confidence = Math.max(0, Math.min(1, input.confidence ?? 1.0));

    const tx = this.db.transaction((): AssertFactResult => {
      const activeRows = this.db
        .prepare(
          `SELECT * FROM temporal_facts
           WHERE tenant_id = ? AND lower(subject) = lower(?) AND lower(predicate) = lower(?) AND valid_to IS NULL`
        )
        .all(tenantId, subject, predicate) as FactRow[];

      const same = activeRows.find((r) => r.object.toLowerCase() === object.toLowerCase());
      if (same && activeRows.length === 1) {
        return { status: 'unchanged', fact: rowToFact(same), contradicted: [] };
      }

      const newId = `tf_${randomBytes(10).toString('hex')}`;
      const contradicted: TemporalFact[] = [];
      const closeStmt = this.db.prepare(
        'UPDATE temporal_facts SET valid_to = ?, superseded_by = ? WHERE id = ?'
      );

      for (const prior of activeRows) {
        if (prior.object.toLowerCase() === object.toLowerCase()) continue;
        closeStmt.run(validFrom, newId, prior.id);
        contradicted.push({ ...rowToFact(prior), validTo: validFrom, supersededBy: newId });
      }

      this.db
        .prepare(
          `INSERT INTO temporal_facts (id, tenant_id, subject, predicate, object, valid_from, valid_to, source_trace_id, confidence, superseded_by)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL)`
        )
        .run(newId, tenantId, subject, predicate, object, validFrom, input.sourceTraceId ?? null, confidence);

      const fact: TemporalFact = {
        id: newId,
        tenantId,
        subject,
        predicate,
        object,
        validFrom,
        validTo: null,
        ...(input.sourceTraceId ? { sourceTraceId: input.sourceTraceId } : {}),
        confidence,
      };

      return {
        status: contradicted.length > 0 ? 'superseded' : 'inserted',
        fact,
        contradicted,
      };
    });

    return tx();
  }

  /** Point-in-time or current active query with strict `limit` bound. */
  queryAt(options: TemporalQueryOptions = {}): TemporalFact[] {
    const tenantId = (options.tenantId ?? 'default').trim() || 'default';
    const limit = Math.max(1, Math.min(options.limit ?? 100, 1000));
    const where: string[] = ['tenant_id = ?'];
    const params: unknown[] = [tenantId];

    if (options.subject) {
      where.push('lower(subject) = lower(?)');
      params.push(norm(options.subject));
    }
    if (options.predicate) {
      where.push('lower(predicate) = lower(?)');
      params.push(norm(options.predicate));
    }
    if (options.object) {
      where.push('lower(object) = lower(?)');
      params.push(norm(options.object));
    }
    if (options.asOf !== undefined) {
      where.push('valid_from <= ? AND (valid_to IS NULL OR valid_to > ?)');
      params.push(options.asOf, options.asOf);
    } else {
      where.push('valid_to IS NULL');
    }

    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM temporal_facts WHERE ${where.join(' AND ')} ORDER BY valid_from DESC LIMIT ?`)
      .all(...params) as FactRow[];
    return rows.map(rowToFact);
  }

  /** Returns full chronological history for a `(subject, predicate)` pair. */
  history(tenantId: string, subject: string, predicate: string, limit = 50): TemporalFact[] {
    const capped = Math.max(1, Math.min(limit, 500));
    const rows = this.db
      .prepare(
        `SELECT * FROM temporal_facts
         WHERE tenant_id = ? AND lower(subject) = lower(?) AND lower(predicate) = lower(?)
         ORDER BY valid_from ASC
         LIMIT ?`
      )
      .all(tenantId, norm(subject), norm(predicate), capped) as FactRow[];
    return rows.map(rowToFact);
  }
}
