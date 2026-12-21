/**
 * Data migration runner for mnemory-ts.
 *
 * Runs startup migrations and tracks applied migrations in Qdrant `_mnemory_meta`.
 */

import type { QdrantClient } from '@qdrant/js-client-rest';
import { recordMnemoryStorageError } from './storage/error_counters.js';

export const META_COLLECTION = '_mnemory_meta';
export const META_POINT_ID = '00000000-0000-0000-0000-000000000000';

export interface MigrationProgress {
  [key: string]: any;
}

export interface MigrationState {
  applied: string[];
  applied_at: Record<string, string>;
  in_progress?: string | null;
  progress?: MigrationProgress | null;
}

export interface Migration {
  id: string;
  description: string;
  run(
    client: QdrantClient,
    progress: MigrationProgress | null,
    checkpoint: (progress: MigrationProgress) => Promise<void>
  ): Promise<void>;
}

export class MigrationRunner {
  private client: QdrantClient;
  private migrations: Migration[];

  constructor(client: QdrantClient, migrations: Migration[] = []) {
    this.client = client;
    this.migrations = migrations;
  }

  async ensureMetaCollection(): Promise<void> {
    try {
      const collections = await this.client.getCollections();
      const exists = collections.collections.some((c) => c.name === META_COLLECTION);
      if (!exists) {
        await this.client.createCollection(META_COLLECTION, {
          vectors: {
            size: 1,
            distance: 'Cosine',
          },
        });
      }
    } catch (err) {
      recordMnemoryStorageError('migration', 'ensureMetaCollection', err);
    }
  }

  async loadState(): Promise<MigrationState> {
    await this.ensureMetaCollection();
    try {
      const res = await this.client.retrieve(META_COLLECTION, {
        ids: [META_POINT_ID],
        with_payload: true,
      });

      if (res && res.length > 0 && res[0].payload) {
        const payload = res[0].payload as any;
        return {
          applied: Array.isArray(payload.applied) ? payload.applied : [],
          applied_at: payload.applied_at || {},
          in_progress: payload.in_progress || null,
          progress: payload.progress || null,
        };
      }
    } catch (err) { recordMnemoryStorageError('migration', 'run', err); }

    return {
      applied: [],
      applied_at: {},
      in_progress: null,
      progress: null,
    };
  }

  async saveState(state: MigrationState): Promise<void> {
    await this.ensureMetaCollection();
    await this.client.upsert(META_COLLECTION, {
      wait: true,
      points: [
        {
          id: META_POINT_ID,
          vector: [0.0],
          payload: state as any,
        },
      ],
    });
  }

  async runPending(): Promise<string[]> {
    const state = await this.loadState();
    const appliedSet = new Set(state.applied);
    const executed: string[] = [];

    for (const migration of this.migrations) {
      if (appliedSet.has(migration.id)) {
        continue;
      }

      state.in_progress = migration.id;
      await this.saveState(state);

      const checkpoint = async (progress: MigrationProgress) => {
        state.progress = progress;
        await this.saveState(state);
      };

      try {
        await migration.run(this.client, state.progress || null, checkpoint);
        state.applied.push(migration.id);
        state.applied_at[migration.id] = new Date().toISOString();
        state.in_progress = null;
        state.progress = null;
        await this.saveState(state);
        executed.push(migration.id);
      } catch (err) {
        state.in_progress = null;
        await this.saveState(state);
        throw err;
      }
    }

    return executed;
  }
}

/**
 * Default migrations for mnemory collection schema indexes.
 */
export function getDefaultMigrations(collectionName: string): Migration[] {
  return [
    {
      id: '001_ensure_core_indexes',
      description: 'Ensure payload indexes for fast tenant and metadata filtering',
      run: async (client: QdrantClient) => {
        const fields = [
          'user_id',
          'owner_id',
          'agent_id',
          'role',
          'memory_type',
          'importance',
          'pinned',
          'lineage_id',
          'revision_state',
          'memory_layer',
          'created_at_utc',
          'expires_at',
        ];

        for (const field of fields) {
          try {
            await client.createPayloadIndex(collectionName, {
              field_name: field,
              field_schema: 'keyword',
              wait: true,
            });
          } catch (err) { recordMnemoryStorageError('migration', 'run', err); }
        }
      },
    },
  ];
}

