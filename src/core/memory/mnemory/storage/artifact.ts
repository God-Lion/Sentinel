/**
 * Artifact store for detailed content (slow memory tier).
 *
 * Supports two backends:
 * - S3 (MinIO compatible) for production/Kubernetes deployments
 * - Local filesystem for development and simple setups
 *
 * Artifacts are stored as objects keyed by: {user_id}/{artifact_id}/{filename}
 */

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { ArtifactConfig } from '../config.js';
import { recordMnemoryStorageError } from './error_counters.js';
import type { ArtifactMetadata } from '../types.js';
import {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';

const SAFE_PATH_COMPONENT = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]*$/;

export function validatePathComponent(value: string, name: string): void {
  if (!value) {
    throw new Error(`${name} must not be empty`);
  }
  if (value.length > 256) {
    throw new Error(`${name} too long (max 256 chars)`);
  }
  if (value.includes('..')) {
    throw new Error(`${name} must not contain '..'`);
  }
  if (!SAFE_PATH_COMPONENT.test(value)) {
    throw new Error(
      `${name} contains invalid characters: ${JSON.stringify(value)}. ` +
        'Only alphanumeric, hyphens, underscores, dots, colons, at signs, and forward slashes are allowed.'
    );
  }
}

export interface ArtifactBackend {
  save(
    userId: string,
    artifactId: string,
    filename: string,
    content: Buffer,
    contentType: string
  ): Promise<void>;

  load(userId: string, artifactId: string, filename: string): Promise<Buffer>;

  delete(userId: string, artifactId: string, filename: string): Promise<void>;

  deleteArtifact(userId: string, artifactId: string): Promise<void>;

  deleteAllForUser(userId: string): Promise<void>;

  exists(userId: string, artifactId: string, filename: string): Promise<boolean>;
}

export class FilesystemBackend implements ArtifactBackend {
  private basePath: string;

  constructor(config: ArtifactConfig) {
    this.basePath = path.resolve(config.filesystem_path);
    fsSync.mkdirSync(this.basePath, { recursive: true });
  }

  private resolvePath(userId: string, artifactId: string, filename: string): string {
    validatePathComponent(userId, 'user_id');
    validatePathComponent(artifactId, 'artifact_id');
    validatePathComponent(filename, 'filename');

    const fullPath = path.resolve(this.basePath, userId, artifactId, filename);
    if (!fullPath.startsWith(this.basePath + path.sep) && fullPath !== this.basePath) {
      throw new Error('Invalid path components: resolved path escapes base directory');
    }
    return fullPath;
  }

  async save(
    userId: string,
    artifactId: string,
    filename: string,
    content: Buffer,
    contentType: string
  ): Promise<void> {
    const fullPath = this.resolvePath(userId, artifactId, filename);
    const parentDir = path.dirname(fullPath);
    await fs.mkdir(parentDir, { recursive: true });
    await fs.writeFile(fullPath, content);

    const metaPath = path.join(parentDir, '.metadata.json');
    let meta: Record<string, { content_type: string; size: number }> = {};
    try {
      const existing = await fs.readFile(metaPath, 'utf-8');
      meta = JSON.parse(existing);
    } catch (err) { recordMnemoryStorageError('artifact', 'storage_op', err); }

    meta[filename] = { content_type: contentType, size: content.length };
    await fs.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf-8');
  }

  async load(userId: string, artifactId: string, filename: string): Promise<Buffer> {
    const fullPath = this.resolvePath(userId, artifactId, filename);
    try {
      return await fs.readFile(fullPath);
    } catch (err: any) {
      throw new Error(`Artifact not found: ${fullPath}`);
    }
  }

  async delete(userId: string, artifactId: string, filename: string): Promise<void> {
    const fullPath = this.resolvePath(userId, artifactId, filename);
    try {
      await fs.unlink(fullPath);
    } catch (err) { recordMnemoryStorageError('artifact', 'storage_op', err); }

    const parentDir = path.dirname(fullPath);
    try {
      const entries = await fs.readdir(parentDir);
      const remainingFiles = entries.filter((e) => e !== '.metadata.json');
      if (remainingFiles.length === 0) {
        await fs.rm(parentDir, { recursive: true, force: true });
      }
    } catch (err) { recordMnemoryStorageError('artifact', 'storage_op', err); }
  }

  async deleteArtifact(userId: string, artifactId: string): Promise<void> {
    validatePathComponent(userId, 'user_id');
    validatePathComponent(artifactId, 'artifact_id');
    const artifactDir = path.resolve(this.basePath, userId, artifactId);
    if (!artifactDir.startsWith(this.basePath + path.sep) && artifactDir !== this.basePath) {
      throw new Error('Invalid path components: resolved path escapes base directory');
    }
    try {
      await fs.rm(artifactDir, { recursive: true, force: true });
    } catch (err) { recordMnemoryStorageError('artifact', 'storage_op', err); }
  }

  async deleteAllForUser(userId: string): Promise<void> {
    validatePathComponent(userId, 'user_id');
    const userDir = path.resolve(this.basePath, userId);
    if (!userDir.startsWith(this.basePath + path.sep) && userDir !== this.basePath) {
      throw new Error('Invalid path components: resolved path escapes base directory');
    }
    try {
      await fs.rm(userDir, { recursive: true, force: true });
    } catch (err) { recordMnemoryStorageError('artifact', 'storage_op', err); }
  }

  async exists(userId: string, artifactId: string, filename?: string): Promise<boolean> {
    try {
      if (!filename) {
        validatePathComponent(userId, 'user_id');
        validatePathComponent(artifactId, 'artifact_id');
        const artifactDir = path.resolve(this.basePath, userId, artifactId);
        await fs.access(artifactDir);
        return true;
      }
      const fullPath = this.resolvePath(userId, artifactId, filename);
      await fs.access(fullPath);
      return true;
    } catch {
      return false;
    }
  }
}

export class S3Backend implements ArtifactBackend {
  private client: S3Client;
  private bucket: string;

  constructor(config: ArtifactConfig) {
    this.bucket = config.s3_bucket;
    this.client = new S3Client({
      endpoint: config.s3_endpoint,
      region: config.s3_region || 'us-east-1',
      credentials: {
        accessKeyId: config.s3_access_key,
        secretAccessKey: config.s3_secret_key,
      },
      forcePathStyle: true,
    });
    this.ensureBucket().catch((err) => {
      recordMnemoryStorageError('artifact', 'ensureBucket', err);
    });
  }

  private async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      try {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
      } catch (err) { recordMnemoryStorageError('artifact', 'storage_op', err); }
    }
  }

  private getKey(userId: string, artifactId: string, filename: string): string {
    validatePathComponent(userId, 'user_id');
    validatePathComponent(artifactId, 'artifact_id');
    validatePathComponent(filename, 'filename');
    return `${userId}/${artifactId}/${filename}`;
  }

  async save(
    userId: string,
    artifactId: string,
    filename: string,
    content: Buffer,
    contentType: string
  ): Promise<void> {
    const key = this.getKey(userId, artifactId, filename);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: content,
        ContentType: contentType,
      })
    );
  }

  async load(userId: string, artifactId: string, filename: string): Promise<Buffer> {
    const key = this.getKey(userId, artifactId, filename);
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      })
    );
    if (!res.Body) {
      throw new Error(`Empty response for artifact key ${key}`);
    }
    const chunks: Buffer[] = [];
    for await (const chunk of res.Body as any) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  async delete(userId: string, artifactId: string, filename: string): Promise<void> {
    const key = this.getKey(userId, artifactId, filename);
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      })
    );
  }

  async deleteArtifact(userId: string, artifactId: string): Promise<void> {
    const prefix = `${userId}/${artifactId}/`;
    let continuationToken: string | undefined;

    do {
      const res = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        })
      );

      const objects = res.Contents || [];
      if (objects.length > 0) {
        await this.client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: {
              Objects: objects.map((o) => ({ Key: o.Key! })),
            },
          })
        );
      }
      continuationToken = res.NextContinuationToken;
    } while (continuationToken);
  }

  async deleteAllForUser(userId: string): Promise<void> {
    validatePathComponent(userId, 'user_id');
    const prefix = `${userId}/`;
    let continuationToken: string | undefined;

    do {
      const res = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        })
      );

      const objects = res.Contents || [];
      if (objects.length > 0) {
        await this.client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: {
              Objects: objects.map((o) => ({ Key: o.Key! })),
            },
          })
        );
      }
      continuationToken = res.NextContinuationToken;
    } while (continuationToken);
  }

  async exists(userId: string, artifactId: string, filename: string): Promise<boolean> {
    const key = this.getKey(userId, artifactId, filename);
    try {
      await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: key,
        })
      );
      return true;
    } catch {
      return false;
    }
  }
}

export class ArtifactStore {
  private backend: ArtifactBackend;
  private maxSize: number;

  constructor(config: ArtifactConfig, maxArtifactSize = 10485760) {
    if (config.backend === 's3') {
      this.backend = new S3Backend(config);
    } else if (config.backend === 'filesystem') {
      this.backend = new FilesystemBackend(config);
    } else {
      throw new Error(`Unsupported artifact backend: ${config.backend}`);
    }
    this.maxSize = maxArtifactSize;
  }

  async save(
    userId: string,
    content: string | Buffer,
    filename = 'note.md',
    contentType = 'text/markdown',
    artifactId?: string | null
  ): Promise<ArtifactMetadata> {
    let contentBytes: Buffer;
    if (typeof content === 'string') {
      if (contentType.startsWith('text/')) {
        contentBytes = Buffer.from(content, 'utf-8');
      } else {
        contentBytes = Buffer.from(content, 'base64');
      }
    } else {
      contentBytes = content;
    }

    if (contentBytes.length > this.maxSize) {
      throw new Error(
        `Artifact too large: ${contentBytes.length} bytes (max ${this.maxSize}). ` +
          'Summarize the content or split into multiple artifacts.'
      );
    }

    const effectiveId = artifactId || crypto.randomUUID().replaceAll('-', '').slice(0, 12);
    const now = new Date().toISOString();

    await this.backend.save(userId, effectiveId, filename, contentBytes, contentType);

    return {
      id: effectiveId,
      filename,
      content_type: contentType,
      size: contentBytes.length,
      created_at: now,
    };
  }

  private resolveMeta(
    artifactsMeta: Array<Record<string, any>>,
    artifactId: string
  ): { filename: string; contentType: string } {
    for (const a of artifactsMeta) {
      if (a.id === artifactId) {
        return {
          filename: a.filename,
          contentType: a.content_type || 'text/plain',
        };
      }
    }
    throw new Error(`Artifact ${artifactId} not found in metadata`);
  }

  async exists(userId: string, artifactId: string, filename = ''): Promise<boolean> {
    return this.backend.exists(userId, artifactId, filename);
  }

  async load(
    userId: string,
    artifactId: string,
    artifactsMeta: Array<Record<string, any>>,
    offset = 0,
    limit = 5000
  ): Promise<{
    content: string;
    total_size: number;
    offset: number;
    is_text: boolean;
    has_more: boolean;
    content_type: string;
    filename: string;
  }> {
    const { filename, contentType } = this.resolveMeta(artifactsMeta, artifactId);
    const raw = await this.backend.load(userId, artifactId, filename);
    const isText = contentType.startsWith('text/');
    const totalSize = raw.length;

    if (isText) {
      const text = raw.toString('utf-8');
      const chunk = text.slice(offset, offset + limit);
      return {
        content: chunk,
        total_size: text.length,
        offset,
        is_text: true,
        has_more: offset + limit < text.length,
        content_type: contentType,
        filename,
      };
    } else {
      return {
        content: raw.toString('base64'),
        total_size: totalSize,
        offset: 0,
        is_text: false,
        has_more: false,
        content_type: contentType,
        filename,
      };
    }
  }

  async loadRaw(
    userId: string,
    artifactId: string,
    artifactsMeta: Array<Record<string, any>>
  ): Promise<{ data: Buffer; contentType: string; filename: string }> {
    const { filename, contentType } = this.resolveMeta(artifactsMeta, artifactId);
    const data = await this.backend.load(userId, artifactId, filename);
    return { data, contentType, filename };
  }

  async delete(
    userId: string,
    artifactId: string,
    artifactsMeta: Array<Record<string, any>>
  ): Promise<void> {
    const meta = artifactsMeta.find((a) => a.id === artifactId);
    if (!meta) {
      throw new Error(`Artifact ${artifactId} not found in metadata`);
    }
    await this.backend.delete(userId, artifactId, meta.filename);
  }

  async deleteById(userId: string, artifactId: string): Promise<void> {
    await this.backend.deleteArtifact(userId, artifactId);
  }

  async deleteAllForUser(userId: string): Promise<void> {
    await this.backend.deleteAllForUser(userId);
  }
}

