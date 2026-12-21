/**
 * Pre-gate per-write syntax/validator check with immediate snapshot rollback and
 * bounded, secret-scrubbed `repro_bundle` emission for `agentp runs diagnose`.
 *
 * Catches truncated or syntactically broken local-SLM overwrites (e.g. partial TS/JSON/YAML
 * writes) immediately at the write boundary so a corrupt file never reaches `QualityGate`
 * or triggers a full-run rollback.
 */
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { builtinModules } from 'node:module';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { getDbDir } from '../utils/sqlite_file.js';
import { redactCwe532Secrets } from '../telemetry/log_sanitizer.js';

export interface PreGateDiagnostic {
  readonly severity: 'error' | 'warning';
  readonly code?: string;
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
}

export type PreGateValidator = (ctx: {
  readonly filePath: string;
  readonly absPath: string;
  readonly content: string;
}) => Promise<readonly PreGateDiagnostic[]> | readonly PreGateDiagnostic[];

export interface PreGateRollbackOptions {
  /** Whether to run built-in syntax validation (TS/TSX/JS/JSX/JSON/YAML). Defaults to true. */
  readonly syntaxCheck?: boolean;
  /** Optional async validator (e.g., scoped `tsc` or domain balance/schema check). */
  readonly validator?: PreGateValidator;
  /** Directory to write redacted `repro_bundle` JSON files. Defaults to `<dbDir>/repro_bundles`. */
  readonly bundleDir?: string;
  /** Max retained bundles in `bundleDir`. Defaults to 50. */
  readonly maxBundles?: number;
  /** Optional run/tool identifiers recorded in the bundle (no raw prompts/secrets). */
  readonly runId?: string;
  readonly toolName?: string;
}

export interface ReproBundle {
  readonly schemaVersion: 1;
  readonly bundleId: string;
  readonly createdAt: string;
  readonly runId?: string;
  readonly initiativeId?: string;
  readonly toolName: string;
  readonly filePath: string;
  readonly reason: 'SYNTAX_ERROR' | 'VALIDATOR_FAILED';
  readonly preEditSha256: string | null;
  readonly failedWriteSha256: string;
  readonly restored: boolean;
  readonly diagnostics: readonly PreGateDiagnostic[];
}

export interface PreGateRollbackResult {
  readonly bundleId: string;
  readonly reproBundleRef: string;
  readonly restored: boolean;
  readonly reason: 'SYNTAX_ERROR' | 'VALIDATOR_FAILED';
  readonly diagnostics: readonly PreGateDiagnostic[];
}

export class PreGateRollbackError extends Error {
  public readonly code = 'PREGATE_ROLLBACK' as const;
  public readonly filePath: string;
  public readonly rollback: PreGateRollbackResult;

  constructor(filePath: string, rollback: PreGateRollbackResult) {
    const first = rollback.diagnostics[0];
    const loc = first?.line ? ` (line ${first.line}${first.column ? `:${first.column}` : ''})` : '';
    const detail = first ? `${first.message}${loc}` : 'Pre-gate validation failed';
    super(
      `Pre-gate rollback on '${filePath}': ${detail}. ` +
        `Restored pre-edit snapshot (${rollback.restored ? 'ok' : 'failed'}); repro bundle: ${rollback.reproBundleRef}`
    );
    this.name = 'PreGateRollbackError';
    this.filePath = filePath;
    this.rollback = rollback;
    Object.setPrototypeOf(this, PreGateRollbackError.prototype);
  }
}

const MAX_DIAGNOSTICS = 10;
const MAX_MESSAGE_LEN = 300;
const TS_JS_EXT_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/i;
const JSON_EXT_RE = /\.json$/i;
const YAML_EXT_RE = /\.ya?ml$/i;
const BUNDLE_SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const BUNDLE_IBAN_RE = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g;
const BUNDLE_PII_KV_RE = /((?:salary|compensation|base_pay|bonus|ssn|tin|ein|routing_number|account_number|bank_account)\s*[:=]\s*)(["']?)[^,\n}"']+\2/gi;

function scrubBundleText(raw: string): string {
  return redactCwe532Secrets(raw)
    .replace(BUNDLE_SSN_RE, '[REDACTED_SSN]')
    .replace(BUNDLE_IBAN_RE, '[REDACTED_IBAN]')
    .replace(BUNDLE_PII_KV_RE, '$1[REDACTED_PII]');
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex').slice(0, 16);
}

function scrubDiagnostic(d: PreGateDiagnostic): PreGateDiagnostic {
  return {
    severity: d.severity,
    ...(d.code && { code: d.code }),
    message: scrubBundleText(String(d.message ?? '')).slice(0, MAX_MESSAGE_LEN),
    ...(d.line !== undefined && { line: d.line }),
    ...(d.column !== undefined && { column: d.column }),
  };
}

let babelParserPromise: Promise<typeof import('@babel/parser') | null> | null = null;
async function loadBabelParser(): Promise<typeof import('@babel/parser') | null> {
  if (!babelParserPromise) {
    babelParserPromise = import('@babel/parser').catch(() => null);
  }
  return babelParserPromise;
}

/**
 * Fast, zero-daemon syntax check for TS/TSX/JS/JSX, JSON, and YAML files.
 * Returns an empty array for unsupported extensions or syntactically valid content.
 */
export async function checkWriteSyntax(filePath: string, content: string): Promise<PreGateDiagnostic[]> {
  if (JSON_EXT_RE.test(filePath)) {
    try {
      JSON.parse(content);
      return [];
    } catch (err: any) {
      return [
        scrubDiagnostic({
          severity: 'error',
          code: 'JSON_SYNTAX_ERROR',
          message: err?.message ?? 'Invalid JSON syntax',
        }),
      ];
    }
  }

  if (YAML_EXT_RE.test(filePath)) {
    try {
      parseYaml(content);
      return [];
    } catch (err: any) {
      const line = err?.linePos?.[0]?.line;
      const column = err?.linePos?.[0]?.col;
      return [
        scrubDiagnostic({
          severity: 'error',
          code: 'YAML_SYNTAX_ERROR',
          message: err?.message ?? 'Invalid YAML syntax',
          ...(typeof line === 'number' && { line }),
          ...(typeof column === 'number' && { column }),
        }),
      ];
    }
  }

  if (TS_JS_EXT_RE.test(filePath)) {
    const parser = await loadBabelParser();
    if (!parser) return [];
    const lower = filePath.toLowerCase();
    const isTs = /\.([mc]?ts|tsx)$/.test(lower);
    const isJsx = /\.(tsx|jsx)$/.test(lower);
    const plugins: import('@babel/parser').ParserPlugin[] = ['decorators-legacy', 'importAttributes'];
    if (isTs) plugins.push('typescript');
    if (isJsx) plugins.push('jsx');
    try {
      parser.parse(content, {
        sourceType: 'unambiguous',
        allowReturnOutsideFunction: true,
        errorRecovery: false,
        plugins,
      });
      return [];
    } catch (err: any) {
      return [
        scrubDiagnostic({
          severity: 'error',
          code: 'TS_JS_SYNTAX_ERROR',
          message: err?.message ?? 'Syntax error in TypeScript/JavaScript source',
          ...(typeof err?.loc?.line === 'number' && { line: err.loc.line }),
          ...(typeof err?.loc?.column === 'number' && { column: err.loc.column }),
        }),
      ];
    }
  }

  return [];
}

const NODE_BUILTINS = new Set(builtinModules.flatMap((m) => (m.startsWith('node:') ? [m, m.slice(5)] : [m, `node:${m}`])));
const STATIC_IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;

function extractPackageName(specifier: string): string | undefined {
  const s = specifier.trim();
  if (!s || s.startsWith('.') || s.startsWith('/') || s.startsWith('#') || s.startsWith('http://') || s.startsWith('https://')) {
    return undefined;
  }
  if (NODE_BUILTINS.has(s) || s.startsWith('node:')) return undefined;
  if (s.startsWith('@')) {
    const parts = s.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : s;
  }
  return s.split('/')[0];
}

async function findNearestPackageJsonDeps(absPath: string): Promise<Set<string> | null> {
  let dir = path.dirname(absPath);
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, 'package.json');
    try {
      const raw = await fs.readFile(candidate, 'utf-8');
      const pkg = JSON.parse(raw) as Record<string, Record<string, string> | undefined>;
      const deps = new Set<string>();
      for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const) {
        const section = pkg[field];
        if (section && typeof section === 'object') {
          for (const key of Object.keys(section)) deps.add(key);
        }
      }
      return deps;
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

/**
 * Checks TS/JS source writes for bare external package imports that are not declared
 * in the nearest `package.json` (e.g. hallucinated `ts-morph` imports).
 * Silently returns `[]` when no `package.json` exists in ancestor directories.
 */
export async function checkUndeclaredImports(
  filePath: string,
  absPath: string,
  content: string
): Promise<PreGateDiagnostic[]> {
  if (!TS_JS_EXT_RE.test(filePath)) return [];
  const deps = await findNearestPackageJsonDeps(absPath);
  if (!deps) return [];

  const seen = new Set<string>();
  const diagnostics: PreGateDiagnostic[] = [];
  const scan = (regex: RegExp) => {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(content)) !== null) {
      const pkg = extractPackageName(m[1] ?? '');
      if (!pkg || seen.has(pkg) || deps.has(pkg)) continue;
      seen.add(pkg);
      const lineOffset = m[0].startsWith('\n') ? 1 : 0;
      const line = content.slice(0, m.index + lineOffset).split('\n').length;
      diagnostics.push(
        scrubDiagnostic({
          severity: 'error',
          code: 'UNDECLARED_IMPORT',
          line,
          message: `Undeclared external package import '${pkg}' (not found in package.json dependencies). Use an installed package or Node built-in instead.`,
        })
      );
    }
  };
  scan(STATIC_IMPORT_RE);
  scan(DYNAMIC_IMPORT_RE);
  return diagnostics;
}

/**
 * Writes a bounded, secret-scrubbed `repro_bundle` JSON file (no raw prompts or file contents)
 * and prunes older bundles past `maxBundles`.
 */
export async function writeReproBundle(
  bundle: Omit<ReproBundle, 'schemaVersion' | 'bundleId' | 'createdAt' | 'diagnostics'> & {
    diagnostics: readonly PreGateDiagnostic[];
  },
  options: { bundleDir?: string; maxBundles?: number } = {}
): Promise<{ bundleId: string; reproBundleRef: string; record: ReproBundle }> {
  const dir = options.bundleDir ?? path.join(getDbDir(), 'repro_bundles');
  const maxBundles = Math.max(5, options.maxBundles ?? 50);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bundleId = `repro_${stamp}_${randomBytes(3).toString('hex')}`;
  const record: ReproBundle = {
    schemaVersion: 1,
    bundleId,
    createdAt: new Date().toISOString(),
    ...(bundle.runId && { runId: bundle.runId }),
    ...(bundle.initiativeId && { initiativeId: bundle.initiativeId }),
    toolName: bundle.toolName,
    filePath: scrubBundleText(bundle.filePath),
    reason: bundle.reason,
    preEditSha256: bundle.preEditSha256,
    failedWriteSha256: bundle.failedWriteSha256,
    restored: bundle.restored,
    diagnostics: bundle.diagnostics.slice(0, MAX_DIAGNOSTICS).map(scrubDiagnostic),
  };

  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, `${bundleId}.json`);
  await fs.writeFile(filePath, JSON.stringify(record, null, 2), 'utf-8');

  // Best-effort bounded pruning
  try {
    const entries = (await fs.readdir(dir)).filter((f) => f.startsWith('repro_') && f.endsWith('.json')).sort();
    const excess = entries.length - maxBundles;
    for (let i = 0; i < excess; i++) {
      await fs.unlink(path.join(dir, entries[i])).catch(() => undefined);
    }
  } catch {
    // non-fatal
  }

  return { bundleId, reproBundleRef: filePath, record };
}

export interface SnapshotState {
  readonly existed: boolean;
  readonly bytes: Buffer | null;
  readonly sha256: string | null;
}

export async function captureFileSnapshot(absPath: string): Promise<SnapshotState> {
  try {
    const bytes = await fs.readFile(absPath);
    return { existed: true, bytes, sha256: sha256Hex(bytes) };
  } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { existed: false, bytes: null, sha256: null };
    }
    throw err;
  }
}

export async function restoreFileSnapshot(absPath: string, snapshot: SnapshotState): Promise<boolean> {
  try {
    if (snapshot.existed && snapshot.bytes !== null) {
      await fs.mkdir(path.dirname(absPath), { recursive: true });
      await fs.writeFile(absPath, snapshot.bytes);
    } else {
      await fs.unlink(absPath).catch((err: any) => {
        if (err?.code !== 'ENOENT') throw err;
      });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates a just-written file (built-in syntax check + optional custom validator).
 * On error, immediately restores `snapshot`, emits a redacted `repro_bundle`, and throws `PreGateRollbackError`.
 */
export async function validateWriteOrRollback(params: {
  filePath: string;
  absPath: string;
  content: string;
  snapshot: SnapshotState;
  options: PreGateRollbackOptions;
  initiativeId?: string;
}): Promise<void> {
  const { filePath, absPath, content, snapshot, options, initiativeId } = params;
  const runSyntax = options.syntaxCheck !== false;

  let reason: 'SYNTAX_ERROR' | 'VALIDATOR_FAILED' = 'SYNTAX_ERROR';
  let diagnostics: PreGateDiagnostic[] = [];

  if (runSyntax) {
    const syntaxDiags = await checkWriteSyntax(filePath, content);
    diagnostics = syntaxDiags.filter((d) => d.severity === 'error');
    if (diagnostics.length === 0) {
      const importDiags = await checkUndeclaredImports(filePath, absPath, content);
      if (importDiags.length > 0) {
        reason = 'VALIDATOR_FAILED';
        diagnostics = importDiags;
      }
    }
  }

  if (diagnostics.length === 0 && options.validator) {
    const customDiags = await options.validator({ filePath, absPath, content });
    const errors = customDiags.filter((d) => d.severity === 'error');
    if (errors.length > 0) {
      reason = 'VALIDATOR_FAILED';
      diagnostics = errors;
    }
  }

  if (diagnostics.length === 0) return;

  const restored = await restoreFileSnapshot(absPath, snapshot);
  const { bundleId, reproBundleRef } = await writeReproBundle(
    {
      runId: options.runId,
      initiativeId,
      toolName: options.toolName ?? 'write_workspace_file',
      filePath,
      reason,
      preEditSha256: snapshot.sha256,
      failedWriteSha256: sha256Hex(content),
      restored,
      diagnostics,
    },
    { bundleDir: options.bundleDir, maxBundles: options.maxBundles }
  );

  throw new PreGateRollbackError(filePath, {
    bundleId,
    reproBundleRef,
    restored,
    reason,
    diagnostics: diagnostics.slice(0, MAX_DIAGNOSTICS).map(scrubDiagnostic),
  });
}
