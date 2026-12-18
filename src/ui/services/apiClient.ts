let API_BASE = '/api';

/** Points the UI at another backend (tests, or a non-proxied deployment). */
export function setApiBase(base: string): void {
  API_BASE = base.replace(/\/$/, '');
  pollCooldownUntil = 0;
  inFlightGets.clear();
}

/** Full URL of an API path under the current base. */
export const apiUrl = (path: string): string => `${API_BASE}${path}`;

/** Custom header: cross-site pages cannot send it without a CORS preflight, which the server refuses. */
export const API_HEADERS = { 'content-type': 'application/json', 'x-pipeline-client': 'ui' };

/** Names the profile a request is for (the server's `APP_HEADER`; that module is server-side, so the name is repeated here). */
export const PROFILE_HEADER = 'x-pipeline-app';

let activeProfile: string | null = null;

/** The profile every following request is for, or null to let the server answer with its default. */
export function setActiveProfile(id: string | null): void {
  activeProfile = id;
}

export const getActiveProfile = (): string | null => activeProfile;

/**
 * A run belongs to the profile it started on, and the server routes a decision or a re-attach to the profile holding
 * the initiative. Naming another profile there (the user switched while the run waited) would send it to the wrong one.
 */
const isRunScoped = (path: string): boolean => /^\/initiatives\/[^/?]+\/(decision|events)(\?|$)/.test(path);

/** Headers for a request to `path`: the standard ones, plus the active profile unless the path is scoped to a run. */
export function apiHeaders(path: string, profile: string | null = activeProfile): Record<string, string> {
  return profile && !isRunScoped(path) ? { ...API_HEADERS, [PROFILE_HEADER]: profile } : API_HEADERS;
}

/** A failed API call. `status` is 0 when the backend could not be reached at all. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The error body the server sent, when it was JSON (a refusal can carry more than its message). */
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export type ApiMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** Shared cooldown window for read-only GET polling after a 429 / 502 / 503 response. */
let pollCooldownUntil = 0;
let pollCooldownStatus = 429;
/** Single-flight map for identical concurrent GET requests (prevents multi-hook polling stampedes). */
const inFlightGets = new Map<string, Promise<unknown>>();

function noteRetryBackoff(status: number, retryAfterHeader: string | null): void {
  if (status !== 429 && status !== 502 && status !== 503) return;
  const parsedSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
  const baseMs = Number.isFinite(parsedSec) && parsedSec > 0
    ? Math.min(30_000, parsedSec * 1000)
    : status === 429
      ? 3_000
      : 1_500;
  const jitterMs = Math.round(baseMs * (0.85 + Math.random() * 0.3));
  pollCooldownUntil = Math.max(pollCooldownUntil, Date.now() + jitterMs);
  pollCooldownStatus = status;
}

/** `profile` addresses the request to that profile instead of the active one (a screen that works on one profile while another is open). */
export async function apiFetch(path: string, body?: unknown, method: ApiMethod = 'POST', profile?: string): Promise<Response> {
  if (method === 'GET' && pollCooldownUntil > Date.now()) {
    const waitSec = Math.max(1, Math.ceil((pollCooldownUntil - Date.now()) / 1000));
    throw new ApiError(
      pollCooldownStatus === 429
        ? `Rate limited — retrying in ${waitSec}s`
        : `Backend restarting (${pollCooldownStatus}) — retrying in ${waitSec}s`,
      pollCooldownStatus
    );
  }
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: apiHeaders(path, profile ?? activeProfile),
      ...((method === 'POST' || method === 'PUT' || method === 'PATCH') && { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError('Backend not reachable. Start it with "pnpm run server" (or "pnpm start").', 0);
  }
  if (!res.ok) {
    noteRetryBackoff(res.status, res.headers?.get?.('retry-after') ?? null);
    let message = `Backend responded ${res.status}`;
    let details: Record<string, unknown> | undefined;
    try {
      details = await res.json();
      message = (details as { error?: string } | undefined)?.error ?? message;
    } catch {
      // keep the status-based message
    }
    throw new ApiError(message, res.status, details);
  }
  return res;
}

export async function apiJson<T>(path: string, body?: unknown, method: ApiMethod = 'POST', profile?: string): Promise<T> {
  if (method === 'GET') {
    const key = `${profile ?? activeProfile ?? ''}::${path}`;
    const existing = inFlightGets.get(key);
    if (existing) return existing as Promise<T>;
    const req = (async () => (await (await apiFetch(path, body, method, profile)).json()) as T)().finally(() => {
      inFlightGets.delete(key);
    });
    inFlightGets.set(key, req);
    return req;
  }
  return (await (await apiFetch(path, body, method, profile)).json()) as T;
}

/** Text for an error shown to the user. */
export const errorMessage = (err: unknown): string => (err as { message?: string })?.message ?? String(err);
