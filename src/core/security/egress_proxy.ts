/**
 * Loopback Credential-Injecting Egress Proxy (Zero Secrets in Agent Space).
 *
 * Sandboxed agents and bash scripts never see raw API keys or `.env` secrets.
 * Instead, they receive opaque placeholder tokens (`__EGRESS_SECRET_<id>__`).
 * This loopback HTTP proxy:
 *   1. Enforces strict destination hostname allowlists (fail-closed 403).
 *   2. Swaps placeholders for real secrets ONLY when forwarding to an allowlisted host.
 *   3. Redacts any occurrence of real secrets (raw or base64-encoded) from upstream
 *      responses before returning them to the agent/LLM context.
 */
import * as http from 'node:http';
import { randomBytes } from 'node:crypto';

export interface EgressSecretBinding {
  id: string;
  placeholder: string;
  secretValue: string;
  allowedHosts: string[];
}

export interface EgressProxyOptions {
  /** Custom fetch/upstream dispatcher (primarily for testing without real network). */
  upstreamFetch?: typeof fetch;
  /** Maximum request body size in bytes (default 2 MB). */
  maxBodyBytes?: number;
}

export class CredentialEgressProxy {
  private readonly bindings = new Map<string, EgressSecretBinding>();
  private readonly upstreamFetch: typeof fetch;
  private readonly maxBodyBytes: number;
  private server: http.Server | null = null;
  private listeningPort = 0;

  constructor(options: EgressProxyOptions = {}) {
    this.upstreamFetch = options.upstreamFetch ?? fetch;
    this.maxBodyBytes = options.maxBodyBytes ?? 2 * 1024 * 1024;
  }

  /** Registers a real secret and returns its safe placeholder token for agent/sandbox env. */
  registerSecret(secretValue: string, allowedHosts: string[], id?: string): string {
    if (!secretValue) throw new Error('Cannot register empty secret value');
    const cleanHosts = allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean);
    if (cleanHosts.length === 0) throw new Error('Egress secret requires at least one allowlisted host');
    const secretId = id ?? randomBytes(8).toString('hex');
    const placeholder = `__EGRESS_SECRET_${secretId}__`;
    this.bindings.set(placeholder, {
      id: secretId,
      placeholder,
      secretValue,
      allowedHosts: cleanHosts,
    });
    return placeholder;
  }

  /** Checks whether a target hostname is allowlisted by at least one registered binding. */
  isHostAllowed(host: string): boolean {
    const norm = host.toLowerCase();
    for (const b of this.bindings.values()) {
      if (b.allowedHosts.includes(norm)) return true;
    }
    return false;
  }

  /** Replaces placeholders ONLY for bindings that allowlist `targetHost`. */
  injectForHost(text: string, targetHost: string): string {
    const normHost = targetHost.toLowerCase();
    let out = text;
    for (const binding of this.bindings.values()) {
      if (!out.includes(binding.placeholder)) continue;
      if (binding.allowedHosts.includes(normHost)) {
        out = out.split(binding.placeholder).join(binding.secretValue);
      }
    }
    return out;
  }

  /** Redacts any registered secret (raw or base64-encoded) from response text before returning to LLM context. */
  redactResponse(text: string): string {
    let out = text;
    for (const binding of this.bindings.values()) {
      if (out.includes(binding.secretValue)) {
        out = out.split(binding.secretValue).join('[REDACTED_EGRESS_SECRET]');
      }
      const b64 = Buffer.from(binding.secretValue, 'utf8').toString('base64');
      if (b64.length >= 8 && out.includes(b64)) {
        out = out.split(b64).join('[REDACTED_EGRESS_SECRET]');
      }
    }
    return out;
  }

  get baseUrl(): string {
    if (!this.listeningPort) throw new Error('Egress proxy is not started');
    return `http://127.0.0.1:${this.listeningPort}`;
  }

  async start(port = 0): Promise<string> {
    if (this.server) return this.baseUrl;
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, '127.0.0.1', () => {
        const addr = this.server!.address();
        this.listeningPort = typeof addr === 'object' && addr ? addr.port : port;
        resolve();
      });
    });
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.listeningPort = 0;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const targetHeader = req.headers['x-egress-target'];
    const targetRaw = Array.isArray(targetHeader) ? targetHeader[0] : targetHeader;
    if (!targetRaw) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing x-egress-target header' }));
      return;
    }

    let targetUrl: URL;
    try {
      targetUrl = new URL(targetRaw);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid x-egress-target URL' }));
      return;
    }

    const host = targetUrl.hostname.toLowerCase();
    if (!this.isHostAllowed(host)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `Egress host "${host}" is not allowlisted` }));
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > this.maxBodyBytes) {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Request body exceeds egress proxy limit' }));
        return;
      }
      chunks.push(buf);
    }

    const rawBody = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : undefined;
    const injectedUrl = this.injectForHost(targetUrl.toString(), host);
    const injectedBody = rawBody !== undefined ? this.injectForHost(rawBody, host) : undefined;

    const forwardHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'x-egress-target' || lower === 'content-length') continue;
      const val = Array.isArray(v) ? v.join(', ') : v;
      if (val !== undefined) forwardHeaders[k] = this.injectForHost(val, host);
    }

    try {
      const upstreamRes = await this.upstreamFetch(injectedUrl, {
        method: req.method ?? 'GET',
        headers: forwardHeaders,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : injectedBody,
      });
      const text = await upstreamRes.text();
      const redacted = this.redactResponse(text);
      res.writeHead(upstreamRes.status, {
        'content-type': upstreamRes.headers.get('content-type') ?? 'application/json',
      });
      res.end(redacted);
    } catch (err: any) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `Upstream egress error: ${this.redactResponse(err?.message ?? String(err))}` }));
    }
  }
}
