/**
 * Narrow Compute Portability (`WorkerTransport`) & Stateless Mutual-Ed25519 Remote Worker Daemon.
 *
 * Runs locally in-process (`LocalWorkerTransport`) by default, and scales out to
 * stateless remote worker daemons (`RemoteEd25519WorkerDaemon` + `RemoteEd25519WorkerClient`)
 * authenticated via mutual Ed25519 DPoP proofs + SHA-256 verified artifact delta transfers.
 */
import * as http from 'node:http';
import { createHash, sign as cryptoSign, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import {
  DpopReplayCache,
  issueDeviceAccessToken,
  signDpopProof,
  verifyDpopRequest,
  type DeviceKeyPair,
  type DpopKey,
} from '../security/dpop.js';

export interface ArtifactDelta {
  path: string;
  sha256: string;
  content?: string;
  deleted?: boolean;
}

export interface WorkerTaskRequest {
  taskId: string;
  runId: string;
  kind: string;
  payload: Record<string, unknown>;
  artifactDeltas?: ArtifactDelta[];
  deadlineMs?: number;
}

export interface WorkerTaskResult {
  ok: boolean;
  taskId: string;
  workerId: string;
  output?: unknown;
  artifactDeltas?: ArtifactDelta[];
  error?: string;
  durationMs: number;
}

export type WorkerTaskHandler = (
  req: WorkerTaskRequest,
  signal: AbortSignal
) => Promise<{ output?: unknown; artifactDeltas?: ArtifactDelta[] }>;

export interface WorkerTransport {
  readonly kind: 'local' | 'remote-ed25519';
  dispatch(req: WorkerTaskRequest, signal?: AbortSignal): Promise<WorkerTaskResult>;
  close(): Promise<void>;
}

/** Computes a SHA-256 content-addressed artifact delta. */
export function createArtifactDelta(path: string, content: string): ArtifactDelta {
  return {
    path,
    sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
    content,
  };
}

/** Verifies every non-deleted artifact delta matches its declared SHA-256 digest. */
export function verifyArtifactDeltas(deltas: readonly ArtifactDelta[] | undefined): boolean {
  if (!deltas || deltas.length === 0) return true;
  for (const d of deltas) {
    if (d.deleted) continue;
    const actual = createHash('sha256').update(d.content ?? '', 'utf8').digest('hex');
    if (actual !== d.sha256) return false;
  }
  return true;
}

/** Zero-hop local in-process WorkerTransport with explicit deadline/AbortSignal enforcement. */
export class LocalWorkerTransport implements WorkerTransport {
  readonly kind = 'local' as const;

  constructor(
    private readonly handler: WorkerTaskHandler,
    private readonly workerId = 'local-worker'
  ) {}

  async dispatch(req: WorkerTaskRequest, externalSignal?: AbortSignal): Promise<WorkerTaskResult> {
    const startedAt = Date.now();
    if (!verifyArtifactDeltas(req.artifactDeltas)) {
      return {
        ok: false,
        taskId: req.taskId,
        workerId: this.workerId,
        error: 'Artifact delta SHA-256 integrity check failed',
        durationMs: Date.now() - startedAt,
      };
    }

    const deadlineMs = Math.max(50, req.deadlineMs ?? 60_000);
    const controller = new AbortController();
    const onAbort = () => controller.abort(externalSignal?.reason);
    externalSignal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error(`Worker timed out after ${deadlineMs}ms`)), deadlineMs);

    try {
      const res = await Promise.race([
        this.handler(req, controller.signal),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener('abort', () => reject(new Error('Worker task aborted or timed out')), { once: true });
        }),
      ]);
      return {
        ok: true,
        taskId: req.taskId,
        workerId: this.workerId,
        output: res.output,
        artifactDeltas: res.artifactDeltas,
        durationMs: Date.now() - startedAt,
      };
    } catch (err: any) {
      return {
        ok: false,
        taskId: req.taskId,
        workerId: this.workerId,
        error: err?.message ?? String(err),
        durationMs: Date.now() - startedAt,
      };
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onAbort);
    }
  }

  async close(): Promise<void> {}
}

/**
 * Stateless Remote Worker Daemon authenticated via mutual Ed25519:
 * - Verifies incoming coordinator DPoP proof + access token (`cnf.jkt`).
 * - Verifies incoming artifact delta SHA-256 hashes.
 * - Signs the JSON response body with the worker's Ed25519 private key (`x-worker-signature`).
 */
export class RemoteEd25519WorkerDaemon {
  private server: http.Server | null = null;
  private port = 0;
  private readonly replayCache = new DpopReplayCache();
  private readonly local: LocalWorkerTransport;

  constructor(
    private readonly options: {
      workerIdentity: DeviceKeyPair;
      coordinatorIssuerPublicKey: DpopKey;
      handler: WorkerTaskHandler;
      maxBodyBytes?: number;
    }
  ) {
    this.local = new LocalWorkerTransport(options.handler, options.workerIdentity.deviceId);
  }

  get baseUrl(): string {
    if (!this.port) throw new Error('RemoteEd25519WorkerDaemon is not running');
    return `http://127.0.0.1:${this.port}`;
  }

  async start(port = 0): Promise<string> {
    if (this.server) return this.baseUrl;
    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, '127.0.0.1', () => {
        const addr = this.server!.address();
        this.port = typeof addr === 'object' && addr ? addr.port : port;
        resolve();
      });
    });
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.port = 0;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== 'POST' || req.url !== '/worker/execute') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    const auth = await verifyDpopRequest({
      authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      dpopProof: typeof req.headers.dpop === 'string' ? req.headers.dpop : undefined,
      method: 'POST',
      url: `${this.baseUrl}/worker/execute`,
      issuerPublicKey: this.options.coordinatorIssuerPublicKey,
      replayCache: this.replayCache,
    });
    if (!auth.ok) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: auth.error, code: auth.code }));
      return;
    }

    const maxBytes = this.options.maxBodyBytes ?? 4 * 1024 * 1024;
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Payload too large' }));
        return;
      }
      chunks.push(buf);
    }

    let taskReq: WorkerTaskRequest;
    try {
      taskReq = JSON.parse(Buffer.concat(chunks).toString('utf8')) as WorkerTaskRequest;
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON request body' }));
      return;
    }

    const result = await this.local.dispatch(taskReq);
    const bodyStr = JSON.stringify(result);
    const sig = cryptoSign(null, Buffer.from(bodyStr, 'utf8'), this.options.workerIdentity.privateKey as KeyObject).toString('base64url');
    res.writeHead(result.ok ? 200 : 400, {
      'content-type': 'application/json',
      'x-worker-id': this.options.workerIdentity.deviceId,
      'x-worker-signature': sig,
    });
    res.end(bodyStr);
  }
}

/** Coordinator client that dispatches tasks to a `RemoteEd25519WorkerDaemon` with mutual Ed25519 verification. */
export class RemoteEd25519WorkerClient implements WorkerTransport {
  readonly kind = 'remote-ed25519' as const;

  constructor(
    private readonly options: {
      baseUrl: string;
      coordinatorIdentity: DeviceKeyPair;
      workerPublicKey: KeyObject;
      fetch?: typeof fetch;
    }
  ) {}

  async dispatch(req: WorkerTaskRequest, signal?: AbortSignal): Promise<WorkerTaskResult> {
    const startedAt = Date.now();
    const url = `${this.options.baseUrl.replace(/\/+$/, '')}/worker/execute`;
    const accessToken = await issueDeviceAccessToken(this.options.coordinatorIdentity.privateKey, {
      sub: this.options.coordinatorIdentity.deviceId,
      deviceJkt: this.options.coordinatorIdentity.jkt,
      scopes: ['worker:execute'],
      ttlSec: 60,
    });
    const dpopProof = await signDpopProof(this.options.coordinatorIdentity, {
      htm: 'POST',
      htu: url,
      accessToken,
    });

    const httpFetch = this.options.fetch ?? fetch;
    const res = await httpFetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `DPoP ${accessToken}`,
        dpop: dpopProof,
      },
      body: JSON.stringify(req),
      signal,
    });

    const rawBody = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        taskId: req.taskId,
        workerId: res.headers.get('x-worker-id') ?? 'remote-worker',
        error: `Remote worker HTTP ${res.status}: ${rawBody}`,
        durationMs: Date.now() - startedAt,
      };
    }

    const sig = res.headers.get('x-worker-signature');
    if (!sig) {
      return {
        ok: false,
        taskId: req.taskId,
        workerId: res.headers.get('x-worker-id') ?? 'remote-worker',
        error: 'Missing x-worker-signature header (mutual Ed25519 auth failed)',
        durationMs: Date.now() - startedAt,
      };
    }

    const validSig = cryptoVerify(null, Buffer.from(rawBody, 'utf8'), this.options.workerPublicKey, Buffer.from(sig, 'base64url'));
    if (!validSig) {
      return {
        ok: false,
        taskId: req.taskId,
        workerId: res.headers.get('x-worker-id') ?? 'remote-worker',
        error: 'Invalid worker Ed25519 response signature',
        durationMs: Date.now() - startedAt,
      };
    }

    const parsed = JSON.parse(rawBody) as WorkerTaskResult;
    if (!verifyArtifactDeltas(parsed.artifactDeltas)) {
      return {
        ok: false,
        taskId: req.taskId,
        workerId: parsed.workerId,
        error: 'Returned artifact delta SHA-256 verification failed',
        durationMs: Date.now() - startedAt,
      };
    }
    return parsed;
  }

  async close(): Promise<void> {}
}
