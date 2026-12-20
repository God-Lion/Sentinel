/**
 * Document & Widget Sandbox Guard (`src/core/subsystems/artifacts/widget_guard.ts`).
 *
 * Provides:
 * - Strict artifact ID & `fsRoot` path containment (prevents `..` traversal, null bytes, and symlink escape)
 * - Fail-closed sandboxed HTTP headers (`Cache-Control: no-store`, `Referrer-Policy: no-referrer`, strict CSP)
 * - Off-thread JS syntax validation via `worker_offload.ts` for large HTML/widget payloads
 */
import { existsSync, realpathSync } from 'node:fs';
import * as path from 'node:path';
import { PAYLOAD_BOUNDS } from '../../security/provenance.js';
import { validateScriptSyntaxAsync } from '../../utils/worker_offload.js';

const ARTIFACT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SCRIPT_TAG_RE = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
const EXTERNAL_SRC_RE = /\bsrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i;
const JAVASCRIPT_URI_RE = /\b(?:href|src|action)\s*=\s*["']?\s*javascript:/i;

export class ArtifactPathError extends Error {
  constructor(message: string, readonly status: number = 400) {
    super(message);
    this.name = 'ArtifactPathError';
  }
}

export interface SandboxHeaderOptions {
  /** Allowed `frame-ancestors` directive value. Defaults to `'none'`. */
  frameAncestors?: string;
  /** Allowed `connect-src` directive value. Defaults to `'none'`. */
  connectSrc?: string;
  /** Whether inline scripts are allowed inside the sandboxed widget. Defaults to `true`. */
  allowInlineScript?: boolean;
  /** Optional CSP nonce for strict script execution without `'unsafe-inline'`. */
  scriptNonce?: string;
}

export interface WidgetValidationOptions {
  maxBytes?: number;
  forceWorker?: boolean;
}

export interface WidgetValidationResult {
  ok: boolean;
  bytes: number;
  scriptsChecked: number;
  offloaded: boolean;
  errors: string[];
}

/** Validates and normalizes an artifact or widget identifier. */
export function normalizeArtifactId(rawId: string): string {
  const id = String(rawId ?? '').trim();
  if (!id || id.includes('..') || id.includes('\0') || !ARTIFACT_ID_RE.test(id)) {
    throw new ArtifactPathError(
      `Invalid artifact id "${id.slice(0, 64)}": must match ${ARTIFACT_ID_RE.source} without path traversal.`
    );
  }
  return id;
}

/**
 * Resolves `relativePath` strictly inside `fsRoot`.
 * Rejects null bytes, absolute/UNC escapes, `..` traversal, and symlinks pointing outside `fsRoot`.
 */
export function resolveContainedArtifactPath(fsRoot: string, relativePath: string): string {
  if (!fsRoot || !fsRoot.trim()) {
    throw new ArtifactPathError('Artifact fsRoot must be a non-empty directory path.');
  }
  if (!relativePath || relativePath.includes('\0')) {
    throw new ArtifactPathError('Artifact path is empty or contains a null byte.');
  }
  const normalizedRel = relativePath.replace(/\\/g, '/').trim();
  if (path.isAbsolute(normalizedRel) || /^[a-zA-Z]:/.test(normalizedRel) || normalizedRel.startsWith('//')) {
    throw new ArtifactPathError(`Artifact path "${relativePath}" must be relative to fsRoot.`);
  }

  const rootAbs = path.resolve(fsRoot);
  const rootReal = existsSync(rootAbs) ? realpathSync(rootAbs) : rootAbs;
  const candidate = path.resolve(rootReal, normalizedRel);

  const rel = path.relative(rootReal, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ArtifactPathError(`Artifact path "${relativePath}" escapes fsRoot.`, 403);
  }

  if (existsSync(candidate)) {
    const candidateReal = realpathSync(candidate);
    const realRel = path.relative(rootReal, candidateReal);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new ArtifactPathError(`Artifact symlink "${relativePath}" escapes fsRoot.`, 403);
    }
    return candidateReal;
  }

  return candidate;
}

/**
 * Builds strict, fail-closed security headers for serving HTML reports, canvas documents, and widgets.
 */
export function buildSandboxHeaders(options: SandboxHeaderOptions = {}): Record<string, string> {
  const frameAncestors = options.frameAncestors ?? "'none'";
  const connectSrc = options.connectSrc ?? "'none'";
  const scriptSrc = options.scriptNonce
    ? `'nonce-${options.scriptNonce}'`
    : options.allowInlineScript === false
      ? "'none'"
      : "'unsafe-inline'";

  const csp = [
    "default-src 'none'",
    `script-src ${scriptSrc}`,
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    `connect-src ${connectSrc}`,
    `frame-ancestors ${frameAncestors}`,
    "base-uri 'none'",
    "form-action 'none'",
    'sandbox allow-scripts',
  ].join('; ');

  return {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': csp,
  };
}

/**
 * Validates an HTML/widget payload: enforces byte bounds, blocks remote `<script src=...>` and
 * `javascript:` URIs, and syntax-checks embedded `<script>` blocks off-thread via `worker_offload.ts`.
 */
export async function validateWidgetPayloadAsync(
  html: string,
  options: WidgetValidationOptions = {}
): Promise<WidgetValidationResult> {
  const maxBytes = options.maxBytes ?? PAYLOAD_BOUNDS.maxWidgetBytes;
  const bytes = Buffer.byteLength(html, 'utf8');
  const errors: string[] = [];

  if (bytes > maxBytes) {
    return {
      ok: false,
      bytes,
      scriptsChecked: 0,
      offloaded: false,
      errors: [`Widget payload exceeds maximum size (${bytes} > ${maxBytes} bytes).`],
    };
  }

  if (JAVASCRIPT_URI_RE.test(html)) {
    errors.push('Disallowed javascript: URI found in widget markup.');
  }

  let scriptsChecked = 0;
  let offloaded = false;
  SCRIPT_TAG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SCRIPT_TAG_RE.exec(html)) !== null) {
    const attrs = match[1] ?? '';
    const body = (match[2] ?? '').trim();
    if (EXTERNAL_SRC_RE.test(attrs)) {
      errors.push('External <script src="..."> tags are forbidden inside sandboxed widgets.');
      continue;
    }
    if (!body) continue;
    scriptsChecked++;
    const check = await validateScriptSyntaxAsync(body, {
      filename: `widget-script-${scriptsChecked}.js`,
      forceWorker: options.forceWorker,
    });
    if (check.offloaded) offloaded = true;
    if (!check.valid) {
      errors.push(`Script #${scriptsChecked} syntax error: ${check.error ?? 'invalid JavaScript'}`);
    }
  }

  return {
    ok: errors.length === 0,
    bytes,
    scriptsChecked,
    offloaded,
    errors,
  };
}
