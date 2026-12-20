/**
 * Thin HTTP client for `agentp` -> local API server.
 *
 * - Resolves auth token from `--token-file`, `PIPELINE_API_TOKEN`, or `<dbDir>/api-token`.
 * - Sends `x-pipeline-client: ui` + `x-pipeline-token` (when auth is enabled).
 * - Automatically retries transient `503 Retry-After` responses during graceful server drains.
 */
import { existsSync, readFileSync } from 'node:fs';
import { API_TOKEN_HEADER, apiAuthDisabled, resolveApiTokenFile } from '../core/server/api_auth.js';
import { CliError, EXIT_CODE } from './contracts.js';

export interface CliClientOptions {
  baseUrl?: string;
  tokenFile?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxDrainRetries?: number;
  fetchImpl?: typeof fetch;
}

export interface ApiRequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxDrainRetries?: number;
}

export interface ApiResponse<T = unknown> {
  status: number;
  ok: boolean;
  headers: Headers;
  data: T;
}

export function resolveApiBaseUrl(explicitUrl?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (explicitUrl?.trim()) return explicitUrl.trim().replace(/\/+$/, '');
  if (env.PIPELINE_API_URL?.trim()) return env.PIPELINE_API_URL.trim().replace(/\/+$/, '');
  const port = env.SERVER_PORT?.trim() || '8787';
  return `http://127.0.0.1:${port}`;
}

export function resolveCliToken(options: { tokenFile?: string; env?: NodeJS.ProcessEnv } = {}): {
  token?: string;
  source: 'disabled' | 'token-file' | 'env' | 'default-token-file' | 'missing';
  tokenFilePath?: string;
} {
  const env = options.env ?? process.env;
  if (apiAuthDisabled(env)) return { source: 'disabled' };

  if (options.tokenFile) {
    if (!existsSync(options.tokenFile)) {
      throw new CliError(EXIT_CODE.AUTH_OR_POLICY, 'TOKEN_FILE_NOT_FOUND', `Token file not found: ${options.tokenFile}`);
    }
    const token = readFileSync(options.tokenFile, 'utf8').trim();
    if (!token) {
      throw new CliError(EXIT_CODE.AUTH_OR_POLICY, 'TOKEN_FILE_EMPTY', `Token file is empty: ${options.tokenFile}`);
    }
    return { token, source: 'token-file', tokenFilePath: options.tokenFile };
  }

  const fromEnv = env.PIPELINE_API_TOKEN?.trim();
  if (fromEnv) return { token: fromEnv, source: 'env' };

  const defaultFile = resolveApiTokenFile(env);
  if (existsSync(defaultFile)) {
    const token = readFileSync(defaultFile, 'utf8').trim();
    if (token) return { token, source: 'default-token-file', tokenFilePath: defaultFile };
  }
  return { source: 'missing', tokenFilePath: defaultFile };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class CliApiClient {
  readonly baseUrl: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly tokenFile?: string;
  private readonly defaultTimeoutMs: number;
  private readonly defaultDrainRetries: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: CliClientOptions = {}) {
    this.env = options.env ?? process.env;
    this.baseUrl = resolveApiBaseUrl(options.baseUrl, this.env);
    this.tokenFile = options.tokenFile;
    this.defaultTimeoutMs = options.timeoutMs ?? 15_000;
    this.defaultDrainRetries = options.maxDrainRetries ?? 3;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  headers(): Record<string, string> {
    const headers: Record<string, string> = {
      'x-pipeline-client': 'ui',
      accept: 'application/json',
    };
    const resolved = resolveCliToken({ tokenFile: this.tokenFile, env: this.env });
    if (resolved.token) headers[API_TOKEN_HEADER] = resolved.token;
    return headers;
  }

  async request<T = unknown>(pathname: string, opts: ApiRequestOptions = {}): Promise<ApiResponse<T>> {
    const url = `${this.baseUrl}${pathname.startsWith('/') ? pathname : `/${pathname}`}`;
    const maxRetries = opts.maxDrainRetries ?? this.defaultDrainRetries;
    const timeoutMs = opts.timeoutMs ?? this.defaultTimeoutMs;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const headers = this.headers();
      let bodyStr: string | undefined;
      if (opts.body !== undefined) {
        headers['content-type'] = 'application/json';
        bodyStr = JSON.stringify(opts.body);
      }

      const timeoutController = new AbortController();
      const timer = setTimeout(() => timeoutController.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
      const signal = opts.signal
        ? AbortSignal.any([opts.signal, timeoutController.signal])
        : timeoutController.signal;

      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: opts.method ?? 'GET',
          headers,
          body: bodyStr,
          signal,
        });
      } catch (err) {
        clearTimeout(timer);
        const msg = err instanceof Error ? err.message : String(err);
        throw new CliError(EXIT_CODE.UPSTREAM_TIMEOUT, 'UPSTREAM_UNREACHABLE', `Failed to reach ${url}: ${msg}`);
      }
      clearTimeout(timer);

      if (res.status === 503 && attempt < maxRetries) {
        const retryAfterSec = Number(res.headers.get('retry-after') || '1');
        const waitMs = Math.min(5_000, Math.max(100, Number.isFinite(retryAfterSec) ? retryAfterSec * 1000 : 1_000));
        await sleep(waitMs, opts.signal);
        continue;
      }

      const text = await res.text();
      let data: unknown = text;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = text;
        }
      } else {
        data = {};
      }

      if (res.status === 401 || res.status === 403) {
        const errMsg = typeof (data as { error?: unknown })?.error === 'string'
          ? (data as { error: string }).error
          : `HTTP ${res.status} from ${pathname}`;
        throw new CliError(EXIT_CODE.AUTH_OR_POLICY, 'API_AUTH_REFUSED', errMsg, { status: res.status, pathname });
      }

      return { status: res.status, ok: res.ok, headers: res.headers, data: data as T };
    }

    throw new CliError(EXIT_CODE.UPSTREAM_TIMEOUT, 'SERVER_DRAINING', `Server remained draining at ${pathname}`);
  }
}
