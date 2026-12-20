import { FunctionTool, BaseTool } from '@google/adk';
import { z } from 'zod';
import * as fs from 'fs/promises';
import * as path from 'path';
import { spawn } from 'child_process';
import { promisify } from 'util';
import { exec, execFile } from 'child_process';
import { telemetryPipeline } from '../telemetry/event_stream.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import * as fsSync from 'fs';
import { getActiveJournal } from './workspace_journal.js';
import { getRunScope } from './run_scope.js';
import { checkCapability } from '../security/trust_tiers.js';
import { parseVerificationCommand, runVerificationCommand } from './verification_commands.js';
import { getRequestTenant } from '../tenancy/tenant_context.js';
import { encode, TOON_NOTE, toonIfSmaller, type ToonValue } from '../utils/toon.js';
import {
  CLAUDE_DEFAULT_ALLOWED_TOOLS,
  CLAUDE_DEFAULT_MAX_TURNS,
  CLAUDE_DEFAULT_TIMEOUT_MS,
  WORKSPACE_PATH,
  envInt,
} from '../config/env_defaults.js';
import { assertWritable, withProtectedTrees } from './protected_paths.js';
import { assertNotDenied, PolicyViolation } from './change_policy.js';
import { EditScopeViolation, evaluateEditScope } from './edit_scope.js';
import {
  captureFileSnapshot,
  PreGateRollbackError,
  validateWriteOrRollback,
  type PreGateRollbackOptions,
} from './pregate_guard.js';
import {
  buildFileReadPivot,
  checkConfigRewrite,
  gateDirList,
  gateFileRead,
  gateVerification,
  getCachedReadDigest,
  getWorkingSetLedger,
  invalidateFileRead,
  recordDeniedWrite,
  recordFileReadCursor,
  recordFileReadDigest,
  recordWorkspaceFileWrite,
  validateConfigWrite,
  type VerificationGate,
} from './run_guards.js';
import { assertNoSymlinkEscape, resolveWorkspacePath } from '../tools/pathSecurity.js';
import { omitEnvKeysCaseInsensitive } from '../tools/mcp/sanitizer.js';

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

// ============================================================================
// Helper: Make ADK FunctionTools callable as direct async functions
// ============================================================================

export { unwrapTool, makeCallableTool } from './tool_wrap.js';
import { makeCallableTool } from './tool_wrap.js';

// ============================================================================
// 1. Workspace Configuration & Path Traversal Guardrails
// ============================================================================

/** Process-level defaults; inside a run scope the run's own values take precedence. */
let defaultWorkspaceRoot = path.resolve(WORKSPACE_PATH || './workspace');
/** The largest file the workspace tools read or write (default 5 MB; `PIPELINE_MAX_FILE_SIZE_BYTES`). */
export const MAX_WORKSPACE_FILE_SIZE = envInt('PIPELINE_MAX_FILE_SIZE_BYTES', 5 * 1024 * 1024);
/**
 * The most characters one `read_workspace_file` call hands back to the model (default 60000, about 15-20k tokens;
 * `PIPELINE_MAX_READ_CHARS`). A file that fits the size limit can still be far larger than a context window
 * (a 3 MB graph.json is about a million tokens), so the rest is paged in with `offset`.
 */
export const MAX_READ_CHARS = envInt('PIPELINE_MAX_READ_CHARS', 60_000);

export function setWorkspaceRoot(newRoot: string): void {
  const scope = getRunScope();
  if (scope) scope.workspaceRoot = path.resolve(newRoot);
  else defaultWorkspaceRoot = path.resolve(newRoot);
}

export function getWorkspaceRoot(): string {
  return getRunScope()?.workspaceRoot ?? defaultWorkspaceRoot;
}

/** The two sandbox checks the workspace tools use live in tools/pathSecurity.ts, with the profile editor's. */
export { assertNoSymlinkEscape, resolveWorkspacePath };

/**
 * Legacy path sanitization function with security violation formatting.
 */
export function sanitizePath(relativePath: string, rootDir?: string): string {
  const base = rootDir || getWorkspaceRoot();
  try {
    return resolveWorkspacePath(base, relativePath);
  } catch (err: any) {
    throw new Error(`Security Violation: ${err.message}`);
  }
}

export interface ProjectConnectionResult {
  status: 'CONNECTED';
  projectPath: string;
  projectName: string;
  detectedEntries: Array<{ name: string; isDirectory: boolean }>;
  isNodeProject: boolean;
  hasGit: boolean;
  timestamp: string;
}

/**
 * Optional policy consulted before the sandbox is (re)pointed at another folder. The API server
 * installs one so an LLM calling `connect_project_workspace` cannot escape the initiative's root.
 */
let defaultRootGuard: ((resolvedRoot: string) => boolean) | null = null;

export function setWorkspaceRootGuard(guard: ((resolvedRoot: string) => boolean) | null): void {
  const scope = getRunScope();
  if (scope) scope.rootGuard = guard;
  else defaultRootGuard = guard;
}

export async function connectWorkspaceProject(projectPath: string): Promise<ProjectConnectionResult> {
  const resolved = path.resolve(projectPath);
  const guard = getRunScope()?.rootGuard ?? defaultRootGuard;
  if (guard && !guard(resolved)) {
    throw new Error(`Security Violation: '${resolved}' is outside the workspace roots permitted for this run`);
  }
  try {
    await fs.mkdir(resolved, { recursive: true });
  } catch {
    // Directory already exists
  }

  setWorkspaceRoot(resolved);
  setRepoPath(resolved);

  let entries: Array<{ name: string; isDirectory: boolean }> = [];
  try {
    entries = await listWorkspaceDir('.');
  } catch {
    entries = [];
  }

  const entryNames = entries.map((e) => e.name);
  const isNodeProject = entryNames.includes('package.json');
  const hasGit = entryNames.includes('.git');
  const projectName = path.basename(resolved) || 'root-workspace';

  return {
    status: 'CONNECTED',
    projectPath: resolved,
    projectName,
    detectedEntries: entries.slice(0, 30),
    isNodeProject,
    hasGit,
    timestamp: new Date().toISOString(),
  };
}

export const connectProjectWorkspaceTool = makeCallableTool(
  new FunctionTool({
    name: 'connect_project_workspace',
    description: 'Connects the AI Studio Enterprise orchestrator to any codebase folder or project path on the filesystem.',
    parameters: z.object({
      projectPath: z.string().describe('Absolute or relative directory path of the codebase to connect to'),
    }),
    execute: async ({ projectPath }: { projectPath: string }) => {
      try {
        const result = await connectWorkspaceProject(projectPath);
        const table = toonIfSmaller(result.detectedEntries);
        return table ? { ...result, detectedEntries: table, detectedEntriesFormat: TOON_NOTE } : result;
      } catch (err: any) {
        return { status: 'ERROR', error: sanitizeLogValue(err.message) };
      }
    },
  })
);

// ============================================================================
// 2. Sandboxed Filesystem Tools & Core Handlers
// ============================================================================

export async function readWorkspaceFile(filePath: string, rootDir?: string): Promise<string> {
  const root = rootDir || getWorkspaceRoot();
  const target = resolveWorkspacePath(root, filePath);
  await assertNoSymlinkEscape(root, target);

  const stats = await fs.stat(target);
  if (stats.isDirectory()) {
    throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${filePath}'`), { code: 'EISDIR' });
  }
  if (stats.size > MAX_WORKSPACE_FILE_SIZE) {
    throw new Error(`File exceeds maximum allowed size (${MAX_WORKSPACE_FILE_SIZE} bytes)`);
  }

  return await fs.readFile(target, 'utf-8');
}

/**
 * Streams a chunk of a file using byte-range offsets, preventing Node.js process OOM crashes
 * when agents read large files (e.g. 5 MB) under concurrent loads.
 */
function countNewlinesInBuffer(buf: Buffer, end: number): number {
  let count = 0;
  for (let i = 0; i < end; i++) {
    if (buf[i] === 0x0a) count++;
  }
  return count;
}

export async function readWorkspaceFileStream(
  filePath: string,
  options: { offset?: number; length?: number } = {},
  rootDir?: string
): Promise<{
  content: string;
  totalBytes: number;
  readBytes: number;
  isTruncated: boolean;
  startLine: number;
  endLine: number;
  totalLines?: number;
}> {
  const root = rootDir || getWorkspaceRoot();
  const target = resolveWorkspacePath(root, filePath);
  await assertNoSymlinkEscape(root, target);

  const stats = await fs.stat(target);
  if (stats.isDirectory()) {
    throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${filePath}'`), { code: 'EISDIR' });
  }
  if (stats.size > MAX_WORKSPACE_FILE_SIZE) {
    throw new Error(`File exceeds maximum allowed size (${MAX_WORKSPACE_FILE_SIZE} bytes)`);
  }

  const start = Math.min(Math.max(0, Math.floor(options.offset ?? 0)), stats.size);
  const length = Math.min(options.length ?? MAX_READ_CHARS, Math.max(0, stats.size - start));
  const end = Math.min(start + length, stats.size);

  if (start >= stats.size || length <= 0) {
    return { content: '', totalBytes: stats.size, readBytes: 0, isTruncated: false, startLine: 1, endLine: 1, totalLines: stats.size === 0 ? 0 : undefined };
  }

  const buf = Buffer.allocUnsafe(end - start);
  const handle = await fs.open(target, 'r');
  let bytesRead = 0;
  let startLine = 1;
  let totalLines: number | undefined;
  try {
    ({ bytesRead } = await handle.read(buf, 0, end - start, start));
    // Count lines before `start` and total lines for reasonably sized text files (<= 2 MB)
    if (stats.size <= 2 * 1024 * 1024 && (start > 0 || end < stats.size)) {
      const scanChunk = Buffer.allocUnsafe(65536);
      let pos = 0;
      let newlinesBeforeStart = 0;
      let totalNewlines = 0;
      while (pos < stats.size) {
        const toRead = Math.min(scanChunk.length, stats.size - pos);
        const { bytesRead: n } = await handle.read(scanChunk, 0, toRead, pos);
        if (n <= 0) break;
        if (pos + n <= start) {
          newlinesBeforeStart += countNewlinesInBuffer(scanChunk, n);
        } else if (pos < start) {
          newlinesBeforeStart += countNewlinesInBuffer(scanChunk, start - pos);
        }
        totalNewlines += countNewlinesInBuffer(scanChunk, n);
        pos += n;
      }
      startLine = newlinesBeforeStart + 1;
      totalLines = totalNewlines + 1;
    }
  } finally {
    await handle.close();
  }

  const content = buf.subarray(0, bytesRead).toString('utf-8');
  const chunkNewlines = countNewlinesInBuffer(buf, bytesRead);
  const endLine = startLine + chunkNewlines;
  if (totalLines === undefined && start === 0 && end >= stats.size) {
    totalLines = endLine;
  }
  return {
    content,
    totalBytes: stats.size,
    readBytes: Buffer.byteLength(content, 'utf-8'),
    isTruncated: end < stats.size,
    startLine,
    endLine,
    ...(totalLines !== undefined ? { totalLines } : {}),
  };
}

export async function writeWorkspaceFile(
  filePath: string,
  content: string,
  rootDir?: string
): Promise<{ filePath: string; bytesWritten: number; scopeWarning?: string }> {
  const scope = getRunScope();
  const writeCap = checkCapability('canWriteRepo', scope);
  if (!writeCap.allowed) {
    throw new Error(writeCap.reason);
  }
  const root = rootDir || getWorkspaceRoot();
  if (scope?.workspaceRoot && path.resolve(root) !== path.resolve(scope.workspaceRoot)) {
    const crossCap = checkCapability('canCrossRepoMutate', scope);
    if (!crossCap.allowed) {
      throw new Error(crossCap.reason);
    }
  }
  const target = resolveWorkspacePath(root, filePath);
  await assertNoSymlinkEscape(root, target);
  assertWritable(target);
  const relPath = path.relative(root, target).split(path.sep).join('/');
  // Some paths are never an agent's to write, whatever its tools or instructions say
  assertNotDenied(relPath);

  let scopeWarning: string | undefined;
  if (scope?.editScope) {
    let existingContent: string | undefined;
    if (scope.editScope.allowedSymbols) {
      existingContent = await fs.readFile(target, 'utf-8').catch(() => undefined);
    }
    const verdict = evaluateEditScope(relPath, scope.editScope, { existingContent, nextContent: content });
    if (!verdict.allowed) {
      throw new EditScopeViolation(relPath, verdict);
    }
    if (verdict.violation && verdict.message) {
      scopeWarning = verdict.message;
    }
  }

  const byteLength = Buffer.byteLength(content, 'utf-8');
  if (byteLength > MAX_WORKSPACE_FILE_SIZE) {
    throw new Error(`Content exceeds maximum allowed size (${MAX_WORKSPACE_FILE_SIZE} bytes)`);
  }

  const preGateCfg: PreGateRollbackOptions | null =
    scope?.preGateRollback === false
      ? null
      : typeof scope?.preGateRollback === 'object'
        ? scope.preGateRollback
        : scope?.preGateRollback === true || Boolean(scope?.initiativeId)
          ? {}
          : null;

  const snapshot = preGateCfg ? await captureFileSnapshot(target) : null;

  // Remember the original so a failed initiative can be rolled back (no-op outside an initiative)
  await getActiveJournal()?.recordFile(target);

  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content, 'utf-8');

  if (preGateCfg && snapshot) {
    await validateWriteOrRollback({
      filePath: relPath,
      absPath: target,
      content,
      snapshot,
      options: preGateCfg,
      initiativeId: scope?.initiativeId,
    });
  }

  return { filePath, bytesWritten: byteLength, ...(scopeWarning && { scopeWarning }) };
}

export async function listWorkspaceDir(
  dirPath: string = '.',
  rootDir?: string
): Promise<Array<{ name: string; isDirectory: boolean }>> {
  const root = rootDir || getWorkspaceRoot();
  const target = resolveWorkspacePath(root, dirPath);
  await assertNoSymlinkEscape(root, target);

  try {
    const entries = await fs.readdir(target, { withFileTypes: true });
    return entries.map((e) => ({
      name: e.name,
      isDirectory: typeof e.isDirectory === 'function' ? e.isDirectory() : Boolean((e as any).isDirectory),
    }));
  } catch (err: any) {
    if (err.code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

export const virtualizeWorkspaceContextTool = makeCallableTool(
  new FunctionTool({
    name: 'virtualize_workspace_context',
    description: 'Context Virtualizer: Fetches a skeletonized summary of a file (interfaces, function signatures, classes) to compress context and optimize KV cache reuse. Use this before reading full files to stay within context limits.',
    parameters: z.object({
      filePath: z.string().describe('Relative path to target file'),
      querySymbol: z.string().optional().describe('Specific function or class body to fetch fully instead of the skeleton summary'),
    }),
    execute: async (params: { filePath: string; querySymbol?: string }) => {
      const full = await readWorkspaceFile(params.filePath);
      
      if (params.querySymbol) {
        // Simple extraction heuristic for queried symbol
        const lines = full.split('\n');
        const start = lines.findIndex(l => l.includes(params.querySymbol!));
        if (start === -1) return { status: 'NOT_FOUND', symbol: params.querySymbol };
        // Just return a chunk around it for virtualization
        const body = lines.slice(Math.max(0, start - 2), start + 50).join('\n');
        return { status: 'SUCCESS', type: 'symbol_body', content: body };
      }

      // Skeletonize
      const lines = full.split('\n');
      const skeleton = lines.filter(l => 
        l.trim().startsWith('export') || 
        l.trim().startsWith('interface') || 
        l.trim().startsWith('class') || 
        l.trim().startsWith('function') || 
        l.trim().startsWith('type') ||
        l.includes('=>') // arrow functions
      );

      return { 
        status: 'SUCCESS', 
        type: 'skeleton', 
        summary: skeleton.length > 0 ? skeleton.join('\n') : 'No recognizable top-level signatures found. File may be plain text or data.',
        originalLines: lines.length
      };
    },
  })
);

export const readWorkspaceFileTool = makeCallableTool(
  new FunctionTool({
    name: 'read_workspace_file',
    description: `Reads contents of a file within the workspace sandbox. At most ${MAX_READ_CHARS} characters come back per call; if the file is longer the result says TRUNCATED and gives the 'offset' that continues it. Do not read generated or machine-written files (graph.json, lockfiles, dist/, node_modules/) in full: search them with a dedicated tool instead.`,
    parameters: z.object({
      path: z.string().optional().describe('Relative path to the file inside workspace'),
      filePath: z.string().optional().describe('Relative path to the file inside workspace (alias)'),
      offset: z.number().int().min(0).optional().describe('Character offset to start reading from, to continue a TRUNCATED read'),
      format: z.enum(['raw', 'toon']).optional().describe("'toon' reads a JSON data file (a list of records such as transactions, rows or ledger entries) as a compact table with the field names stated once, about half the size. Use it to analyse or reconcile data, never to edit a file: the file itself is not changed."),
    }),
    execute: async (params: { path?: string; filePath?: string; offset?: number; format?: 'raw' | 'toon' }) => {
      const targetPath = params.path ?? params.filePath;
      if (!targetPath) {
        throw new Error('Missing path parameter');
      }

      const requestedOffset = Math.max(0, Math.floor(params.offset ?? 0));
      const existingDigest = params.format !== 'toon' ? getCachedReadDigest(targetPath, requestedOffset) : undefined;
      const readRefusal = gateFileRead(targetPath, requestedOffset);
      if (readRefusal) {
        return {
          status: 'BLOCKED',
          filePath: targetPath,
          error: readRefusal,
          pivot: buildFileReadPivot(targetPath, requestedOffset),
          ...(existingDigest && { cachedDigest: existingDigest }),
        };
      }

      if (existingDigest) {
        const pivot = buildFileReadPivot(targetPath, requestedOffset);
        return {
          status: 'CACHED_DIGEST',
          cached: true,
          filePath: targetPath,
          offset: requestedOffset,
          totalChars: existingDigest.totalBytes,
          digest: existingDigest,
          pivot,
          message:
            `Unchanged since previous read (sha256=${existingDigest.contentHash}, bytes ${existingDigest.startOffset}-${existingDigest.endOffset}/${existingDigest.totalBytes}). ` +
            `Returned compact cached digest instead of re-sending full content. ${pivot.suggestedNextAction}`,
        };
      }

      if (params.format !== 'toon') {
        let streamed: Awaited<ReturnType<typeof readWorkspaceFileStream>>;
        try {
          streamed = await readWorkspaceFileStream(targetPath, { offset: params.offset, length: MAX_READ_CHARS });
        } catch (err: any) {
          if (err?.code === 'EISDIR') {
            return {
              status: 'ERROR',
              filePath: targetPath,
              error: `'${targetPath}' is a directory, not a file. Use list_workspace_directory to inspect folders.`,
            };
          }
          throw err;
        }
        const requestedOffset = Math.max(0, Math.floor(params.offset ?? 0));
        if (requestedOffset > 0 && requestedOffset >= streamed.totalBytes) {
          return {
            status: 'ERROR',
            filePath: targetPath,
            totalChars: streamed.totalBytes,
            error: `Offset ${requestedOffset} is past end of file '${targetPath}' (file length is ${streamed.totalBytes} bytes). Pass offset=0 or a value < ${streamed.totalBytes}.`,
          };
        }
        const start = Math.min(requestedOffset, streamed.totalBytes);
        const nextOffset = start + streamed.readBytes;
        getWorkingSetLedger().recordReadRange(targetPath, start, nextOffset, streamed.content);
        recordFileReadDigest(targetPath, start, streamed.content, {
          startOffset: start,
          endOffset: nextOffset,
          totalBytes: streamed.totalBytes,
          startLine: streamed.startLine,
          endLine: streamed.endLine,
          totalLines: streamed.totalLines,
        });
        if (streamed.isTruncated) recordFileReadCursor(targetPath, nextOffset, streamed.totalBytes, streamed.endLine, streamed.totalLines);
        const lineSummary =
          streamed.totalLines !== undefined
            ? ` (lines ${streamed.startLine}-${streamed.endLine} of ${streamed.totalLines})`
            : ` (lines ${streamed.startLine}-${streamed.endLine})`;
        return {
          status: streamed.isTruncated ? 'TRUNCATED' : 'SUCCESS',
          filePath: targetPath,
          content: streamed.content,
          offset: start,
          totalChars: streamed.totalBytes,
          startLine: streamed.startLine,
          endLine: streamed.endLine,
          ...(streamed.totalLines !== undefined ? { totalLines: streamed.totalLines } : {}),
          ...(streamed.isTruncated
            ? {
                nextOffset,
                message: `Showing bytes ${start}-${nextOffset} of ${streamed.totalBytes}${lineSummary}. Call read_workspace_file with offset=${nextOffset} to continue (do NOT re-read offset ${start}); for large files prefer targeted search or virtualize_workspace_context.`,
              }
            : {}),
        };
      }

      let full = await readWorkspaceFile(targetPath);
      const rawChars = full.length;
      let data: ToonValue;
      try {
        data = JSON.parse(full) as ToonValue;
      } catch {
        return { status: 'ERROR', filePath: targetPath, error: "format 'toon' reads JSON files only; this file is not valid JSON. Read it without a format." };
      }
      full = `${TOON_NOTE}\n${encode(data)}`;
      const start = Math.min(Math.max(0, Math.floor(params.offset ?? 0)), full.length);
      if (start === 0 && full.length <= MAX_READ_CHARS) {
        return { status: 'SUCCESS', filePath: targetPath, content: full, format: 'toon', rawChars };
      }
      const end = Math.min(start + MAX_READ_CHARS, full.length);
      const truncated = end < full.length;
      return {
        status: truncated ? 'TRUNCATED' : 'SUCCESS',
        filePath: targetPath,
        content: full.slice(start, end),
        offset: start,
        totalChars: full.length,
        format: 'toon',
        rawChars,
        ...(truncated
          ? {
              nextOffset: end,
              message: `Showing characters ${start}-${end} of ${full.length}. Call read_workspace_file again with offset ${end} and the same format 'toon' (offsets count the converted text) for the next part, but only if you really need the rest; a large file is usually better searched than read whole.`,
            }
          : {}),
      };
    },
  })
);

export const writeWorkspaceFileTool = makeCallableTool(
  new FunctionTool({
    name: 'write_workspace_file',
    description:
      'Creates or updates a file within the workspace sandbox. Always emit "filePath" FIRST before "content". For large files, prefer small targeted edits/modules instead of massive single-call JSON blobs.',
    parameters: z.object({
      filePath: z.string().describe('REQUIRED FIRST: Relative path to target file (e.g. "src/example.ts")'),
      path: z.string().optional().describe('Alias for filePath'),
      content: z.string().describe('File content to write'),
    }),
    execute: async (params: { filePath?: string; path?: string; content?: string }) => {
      const targetPath = (params.filePath ?? params.path ?? '').trim();
      if (!targetPath) {
        return {
          status: 'ERROR',
          error:
            'Missing required "filePath" parameter (possible JSON truncation). Always emit "filePath" FIRST before "content", and keep individual file writes concise.',
        };
      }
      if (typeof params.content !== 'string') {
        return {
          status: 'ERROR',
          filePath: targetPath,
          error: 'Missing required "content" string parameter.',
        };
      }

      // Catch malformed JSON or TS5090 non-relative `paths` before touching tsconfig.json
      const configError = validateConfigWrite(targetPath, params.content);
      if (configError) return { status: 'BLOCKED', filePath: targetPath, error: configError };

      // A build/config file rewritten again and again is a loop, not progress
      const refusal = checkConfigRewrite(targetPath);
      if (refusal) return { status: 'BLOCKED', filePath: targetPath, error: refusal };

      try {
        const result = await writeWorkspaceFile(targetPath, params.content);
        invalidateFileRead(targetPath);
        recordWorkspaceFileWrite(targetPath, params.content);
        return {
          status: 'SUCCESS',
          filePath: result.filePath,
          bytesWritten: result.bytesWritten,
          ...(result.scopeWarning && { scopeWarning: result.scopeWarning }),
        };
      } catch (err) {
        if (err instanceof PreGateRollbackError) {
          return {
            status: 'ROLLED_BACK',
            errorCode: err.code,
            filePath: targetPath,
            restored: err.rollback.restored,
            reason: err.rollback.reason,
            bundleId: err.rollback.bundleId,
            reproBundleRef: err.rollback.reproBundleRef,
            diagnostics: err.rollback.diagnostics,
            error: err.message,
          };
        }
        if (err instanceof EditScopeViolation) {
          const breaker = recordDeniedWrite(targetPath);
          return {
            status: 'BLOCKED',
            errorCode: err.code,
            filePath: targetPath,
            violation: err.verdict.violation,
            allowedFiles: err.verdict.allowedFiles,
            ...(err.verdict.disallowedSymbols && { disallowedSymbols: err.verdict.disallowedSymbols }),
            error: breaker ? `${err.message} ${breaker}` : err.message,
          };
        }
        if (err instanceof PolicyViolation) {
          const breaker = recordDeniedWrite(targetPath);
          if (breaker) return { status: 'BLOCKED', filePath: targetPath, error: `${err.message} ${breaker}` };
        }
        throw err;
      }
    },
  })
);

export const listWorkspaceDirTool = makeCallableTool(
  new FunctionTool({
    name: 'list_workspace_directory',
    description: 'Lists files and folders within a specific workspace directory.',
    parameters: z.object({
      path: z.string().optional().describe('Relative directory path'),
      dirPath: z.string().optional().describe('Relative directory path (alias)'),
    }),
    execute: async (params: { path?: string; dirPath?: string }) => {
      // Models often send `path: ""` for "the root"; `??` would let that blank through to the strict validator
      const targetDir = [params.path, params.dirPath].find((p) => p?.trim())?.trim() ?? '.';
      const dirRefusal = gateDirList(targetDir);
      if (dirRefusal) {
        return { status: 'REFUSED', entries: [], message: dirRefusal };
      }
      const entries = await listWorkspaceDir(targetDir);
      // `listWorkspaceDir` answers [] for a missing folder; an agent must be able to tell that from an empty one
      if (entries.length === 0) {
        const root = getWorkspaceRoot();
        const isDirectory = await fs.stat(resolveWorkspacePath(root, targetDir)).then((s) => s.isDirectory(), () => false);
        if (!isDirectory) {
          return {
            status: 'NOT_FOUND',
            entries: [],
            message: `'${targetDir}' does not exist under the workspace root (${root}). Paths are relative to that root: list '.' to see what is there.`,
          };
        }
      }
      // A long listing is one `{name,isDirectory}` object per entry: with TOON on it goes as a table when that is shorter
      const table = toonIfSmaller(entries);
      return table ? { status: 'SUCCESS', entries: table, entriesFormat: TOON_NOTE } : { status: 'SUCCESS', entries };
    },
  })
);

// ============================================================================
// 3. Sub-AI Delegation Tool: Headless Claude Code Runner (spawn, shell: false)
// ============================================================================

export interface ClaudeCodeExecutionParams {
  prompt: string;
  workspaceRoot?: string;
  workingDir?: string;
  allowedTools?: string;
  maxTurns?: number;
  timeoutMs?: number;
  tenantId?: string;
}

export interface ClaudeCodeExecutionResult {
  status: 'COMPLETED' | 'FAILED' | 'BLOCKED';
  output: any;
  stderr: string | null;
  simulated?: boolean;
  error?: string;
}

export function sanitizeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = [
    'PATH',
    'HOME',
    'USER',
    'SHELL',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    // Windows: without these, spawned CLIs cannot locate the system, their config or a temp dir
    'SystemRoot',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'TEMP',
    'TMP',
    'PATHEXT',
    'COMSPEC',
    'HOMEDRIVE',
    'HOMEPATH',
    // Claude Code routing (not secrets themselves): endpoint, model and extra request headers
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_MODEL',
    'ANTHROPIC_CUSTOM_HEADERS',
  ];

  return omitEnvKeysCaseInsensitive(
    Object.fromEntries(allowed.filter((k) => env[k] !== undefined).map((k) => [k, env[k]])),
    { allowlist: ['ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_CUSTOM_HEADERS'] }
  );
}

/**
 * API keys that are not scoped to a workspace must send `anthropic-workspace-id`. Setting
 * ANTHROPIC_WORKSPACE_ID is the short way to do that; explicit ANTHROPIC_CUSTOM_HEADERS wins.
 */
export function anthropicWorkspaceHeader(env: NodeJS.ProcessEnv): Record<string, string> {
  const id = env.ANTHROPIC_WORKSPACE_ID?.trim();
  if (!id || env.ANTHROPIC_CUSTOM_HEADERS) return {};
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return {};
  return { ANTHROPIC_CUSTOM_HEADERS: `anthropic-workspace-id: ${id}` };
}

const fileExists = (p: string) => fs.access(p).then(() => true, () => false);

/**
 * Finds the Claude Code executable so it can be spawned directly, without a shell (the prompt is
 * arbitrary text, so shell quoting is not an option). On Windows the npm install exposes a
 * `claude.cmd` shim, which Node refuses to spawn without a shell; the shim just forwards to a
 * real `claude.exe`, so that is what gets resolved. `CLAUDE_CLI_PATH` overrides the search.
 */
export async function resolveClaudeExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<string | null> {
  if (env.CLAUDE_CLI_PATH) {
    return (await fileExists(env.CLAUDE_CLI_PATH)) ? env.CLAUDE_CLI_PATH : null;
  }

  const win = platform === 'win32';
  const names = win ? ['claude.exe', 'claude.cmd'] : ['claude'];
  const dirs = (env.PATH ?? env.Path ?? '').split(win ? ';' : ':').filter(Boolean);

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (!(await fileExists(candidate))) continue;
      if (!candidate.toLowerCase().endsWith('.cmd')) return candidate;

      // npm shim: `"%dp0%\node_modules\...\claude.exe" %*`
      const shim = await fs.readFile(candidate, 'utf-8');
      const target = shim.match(/"%dp0%[\\/]+([^"]+?\.exe)"/i)?.[1];
      if (target) {
        const exe = path.join(dir, target);
        if (await fileExists(exe)) return exe;
      }
    }
  }
  return null;
}

export async function runClaudeCode(params: ClaudeCodeExecutionParams): Promise<ClaudeCodeExecutionResult> {
  const {
    prompt,
    workingDir = '.',
    allowedTools = CLAUDE_DEFAULT_ALLOWED_TOOLS,
    maxTurns = CLAUDE_DEFAULT_MAX_TURNS,
    timeoutMs = CLAUDE_DEFAULT_TIMEOUT_MS,
  } = params;
  const targetRoot =
    params.workspaceRoot ||
    (getRepoPath() !== path.resolve('..') ? getRepoPath() : getWorkspaceRoot());
  const cwd = resolveWorkspacePath(targetRoot, workingDir);
  await assertNoSymlinkEscape(targetRoot, cwd);
  assertWritable(cwd);
  assertNotDenied(path.relative(targetRoot, cwd).split(path.sep).join('/'));

  // Reject prompts targeting policy-denied paths (e.g. src/core/models/types.ts, .git/, .ssh/, node_modules/)
  const promptPaths = prompt.match(/(?:^|[\s'"`(\[])(?:\.?\/)?(?:[\w.-]+[\\/])+[\w.-]+/g) ?? [];
  for (const raw of promptPaths) {
    const cleaned = raw.replace(/^[\s'"`(\[]+/, '').replace(/['"`,;:\])]+$/, '').replace(/\\/g, '/');
    if (cleaned) assertNotDenied(cleaned);
  }

  // Security guardrail: Reject prompts attempting workspace escape or shell command injection
  if (
    prompt.includes('../') ||
    prompt.includes('..\\') ||
    /cd\s+\.\./i.test(prompt) ||
    /(\/etc\/passwd|C:\\Windows)/i.test(prompt)
  ) {
    throw new Error('Security Violation: Prompt contains prohibited workspace escape attempt.');
  }

  const tenantId = params.tenantId ?? getRunScope()?.tenantId ?? getRequestTenant()?.tenantId;
  if (!tenantId && process.env.NODE_ENV !== 'test') {
    throw new Error('Tenant Boundary Violation: Sandbox operation requires an explicit tenant context.');
  }

  // Audit event for Claude Code invocation
  await telemetryPipeline.recordEvent({
    runId: getRunScope()?.initiativeId ?? `claude-${globalThis.crypto.randomUUID()}`,
    tenantId: tenantId ?? 'test-tenant',
    eventType: 'CLAUDE_CODE_INVOCATION',
    payload: {
      prompt: sanitizeLogValue(prompt),
      cwd: path.relative(targetRoot, cwd) || '.',
      maxTurns,
      allowedTools,
    },
  });

  // Simulated fallback in test or mock environments: never pretend delegation happened.
  // Returning COMPLETED hides the fact that no code was written, which causes agents to
  // believe work was done when it was not.
  if (
    process.env.MOCK_CLAUDE_CODE === 'true' ||
    process.env.NODE_ENV === 'test' ||
    !process.env.ANTHROPIC_API_KEY
  ) {
    return {
      status: 'BLOCKED',
      simulated: true,
      output: null,
      error: `Claude Code is unavailable: ANTHROPIC_API_KEY is not set and MOCK_CLAUDE_CODE is not enabled. Install the Claude Code CLI, set CLAUDE_CLI_PATH, or configure ANTHROPIC_API_KEY to enable real delegation.`,
      stderr: null,
    };
  }

  const executable = await resolveClaudeExecutable();
  if (!executable) {
    // Never pretend the delegation happened: a "successful" simulated run would hide that no code was written
    throw new Error(
      'Claude Code CLI not found on PATH. Install it (npm i -g @anthropic-ai/claude-code), set CLAUDE_CLI_PATH, ' +
        'or set MOCK_CLAUDE_CODE=true to simulate delegation explicitly.'
    );
  }

  // Claude Code edits files from a separate process, so diff the working tree around the run to
  // journal (and later roll back) whatever it changed. Fails closed if the tree is too large.
  const watch = (await getActiveJournal()?.watchTree(cwd)) ?? null;

  try {
    // The CLI cannot be kept out of the profiles folders under cwd, so whatever it changes there is undone and refused
    return await withProtectedTrees(cwd, () => new Promise<ClaudeCodeExecutionResult>((resolve, reject) => {
      const child = spawn(
        executable,
        [
          '-p',
          prompt,
          '--bare',
          '--output-format',
          'json',
          '--max-turns',
          String(maxTurns),
          '--allowed-tools',
          allowedTools,
        ],
        {
          cwd,
          env: {
            ...sanitizeEnv(process.env),
            ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
            ...anthropicWorkspaceHeader(process.env),
          },
          shell: false,
          // stdin closed: an open pipe makes the CLI wait for input that never comes
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: timeoutMs,
          // The operator's stop kills the CLI instead of leaving it editing files
          signal: getRunScope()?.signal,
        }
      );

      let stdout = '';
      let stderr = '';

      child.stdout.on('data', (d) => (stdout += d.toString()));
      child.stderr.on('data', (d) => (stderr += d.toString()));

      child.on('error', reject);

      child.on('close', (code) => {
        if (code !== 0) {
          // In --output-format json mode the CLI reports failures on stdout, so include both streams
          let detail = '';
          try {
            const parsed = JSON.parse(stdout);
            if (parsed?.is_error && typeof parsed.result === 'string') detail = parsed.result;
          } catch {
            // not JSON: fall through to the raw streams
          }
          detail = String(sanitizeLogValue(detail || `${stderr}
${stdout}`)).trim().slice(-1500);
          reject(new Error(`Claude Code failed with code ${code}: ${detail}`));
          return;
        }

        try {
          const parsed = JSON.parse(stdout);
          resolve({
            status: 'COMPLETED',
            output: parsed,
            stderr: stderr || null,
          });
        } catch {
          resolve({
            status: 'COMPLETED',
            output: stdout,
            stderr: stderr || null,
          });
        }
      });
    }));
  } finally {
    await watch?.finish();
  }
}

export const runClaudeCodeTool = makeCallableTool(
  new FunctionTool({
    name: 'run_claude_code',
    description: 'Dispatches a software engineering task to Claude Code CLI in headless non-interactive mode with hardened sandbox execution.',
    parameters: z.object({
      prompt: z.string().describe('Precise coding task or prompt for Claude Code'),
      workingDir: z.string().optional().describe('Sub-directory inside workspace to run in'),
      workspaceRoot: z.string().optional().describe('Target workspace root directory'),
      allowedTools: z.string().default(CLAUDE_DEFAULT_ALLOWED_TOOLS).describe('Comma-delimited allow-list of Claude tools'),
      maxTurns: z.number().default(CLAUDE_DEFAULT_MAX_TURNS).describe('Safety cap on agentic turns'),
      timeoutMs: z.number().default(CLAUDE_DEFAULT_TIMEOUT_MS).describe('Execution timeout in milliseconds'),
      tenantId: z.string().optional().describe('Explicit tenant boundary identifier for multi-tenant isolation'),
    }),
    execute: async (params: ClaudeCodeExecutionParams) => {
      return await runClaudeCode(params);
    },
  })
);

// ============================================================================
// 4. Zero Standing Privilege (ZSP) Session & Policy Store — moved to zsp_policy.ts
// ============================================================================

export {
  createSession,
  getSession,
  revokeSession,
  revokeCredentials,
  evaluateZeroTrustPolicy,
  evaluateZeroTrustPolicyTool,
  finOpsBudgetAssessmentTool,
} from './zsp_policy.js';

// ============================================================================
// 5. Operational Codebase Tools (Authentication/ & boilerplate/)
// ============================================================================

let defaultRepoPath = path.resolve(process.env.REPO_PATH || '..');

export function setRepoPath(newPath: string): void {
  const scope = getRunScope();
  if (scope) scope.repoPath = path.resolve(newPath);
  else defaultRepoPath = path.resolve(newPath);
}

export function getRepoPath(): string {
  return getRunScope()?.repoPath ?? defaultRepoPath;
}

export function resolveSafePath(relPath: string): string {
  return sanitizePath(relPath, getRepoPath());
}

export async function readFile(filePath: string): Promise<string> {
  return await readWorkspaceFile(filePath, getRepoPath());
}

export async function writeFile(
  filePath: string,
  content: string
): Promise<{ filePath: string; bytesWritten: number; scopeWarning?: string }> {
  return await writeWorkspaceFile(filePath, content, getRepoPath());
}

export const readFileTool = makeCallableTool(
  new FunctionTool({
    name: 'read_file',
    description: 'Reads source files inside Authentication/ or boilerplate/ directories of repo.',
    parameters: z.object({
      filePath: z.string().describe('Relative path within repo, e.g. "Authentication/adonisrc.ts"'),
    }),
    execute: async ({ filePath }: { filePath: string }) => {
      try {
        const content = await readFile(filePath);
        return { status: 'SUCCESS', filePath, content };
      } catch (err: any) {
        return { status: 'ERROR', error: sanitizeLogValue(err.message) };
      }
    },
  })
);

export const writeFileTool = makeCallableTool(
  new FunctionTool({
    name: 'write_file',
    description: 'Writes or updates source code inside the repository.',
    parameters: z.object({
      filePath: z.string().describe('Relative path to write, e.g. "Authentication/app/jobs/scim_sync.ts"'),
      content: z.string().describe('Full updated file content'),
    }),
    execute: async ({ filePath, content }: { filePath: string; content: string }) => {
      try {
        const result = await writeFile(filePath, content);
        return {
          status: 'SUCCESS',
          filePath: result.filePath,
          bytesWritten: result.bytesWritten,
          ...(result.scopeWarning && { scopeWarning: result.scopeWarning }),
        };
      } catch (err: any) {
        if (err instanceof PreGateRollbackError) {
          return {
            status: 'ROLLED_BACK',
            errorCode: err.code,
            filePath,
            restored: err.rollback.restored,
            reason: err.rollback.reason,
            bundleId: err.rollback.bundleId,
            reproBundleRef: err.rollback.reproBundleRef,
            diagnostics: err.rollback.diagnostics,
            error: err.message,
          };
        }
        if (err instanceof EditScopeViolation) {
          const breaker = recordDeniedWrite(filePath);
          return {
            status: 'BLOCKED',
            errorCode: err.code,
            filePath,
            violation: err.verdict.violation,
            allowedFiles: err.verdict.allowedFiles,
            ...(err.verdict.disallowedSymbols && { disallowedSymbols: err.verdict.disallowedSymbols }),
            error: breaker ? `${err.message} ${breaker}` : err.message,
          };
        }
        return { status: 'ERROR', error: sanitizeLogValue(err.message) };
      }
    },
  })
);

export {
  describeVerificationPolicy,
  parseVerificationCommand,
  runVerificationCommand,
  setVerificationExecutor,
  verificationTimeoutMs,
  type VerificationCommandResult,
  type VerificationExecutor,
} from './verification_commands.js';

export const runTestOrBuildTool = makeCallableTool(
  new FunctionTool({
    name: 'run_test_or_build',
    description: 'Runs an allow-listed npm/pnpm/yarn test, build, lint or typecheck script in the connected codebase folder or specified subfolder.',
    parameters: z.object({
      subDirectory: z.string().default('.').describe('Sub-directory inside the connected codebase'),
      command: z.string().default('npm test').describe('Package-manager command, e.g. "npm test" or "pnpm run build"'),
    }),
    execute: async ({ subDirectory = '.', command = 'npm test' }: { subDirectory?: string; command?: string }) => {
      // Only a command that passes the allow-list counts against the loop guards; a rejected one is reported by the runner
      let gate: VerificationGate | null = null;
      try {
        parseVerificationCommand(command);
        gate = gateVerification(command, { requireFileChange: true });
      } catch {
        // not permitted: runVerificationCommand explains why
      }
      if (gate?.refusal) return { status: 'BLOCKED', subDirectory, command, error: gate.refusal };

      const result = await runVerificationCommand(command, subDirectory, getRepoPath());
      const hint = gate?.record(result.status);
      if (result.status === 'SUCCESS') {
        return {
          status: 'SUCCESS',
          subDirectory,
          command,
          ...(result.simulated && { simulated: true }),
          stdout: result.stdout,
          stderr: result.stderr,
        };
      }
      return { status: 'FAILED', subDirectory, command, error: result.error, stderr: result.stderr, ...(hint && { hint }) };
    },
  })
);

export const runClaudeCodeEngineerTool = makeCallableTool(
  new FunctionTool({
    name: 'run_claude_code_engineer',
    description: 'Dispatches refactoring, TypeScript coding, or bug fixes to Claude Code CLI in headless mode in the connected codebase.',
    parameters: z.object({
      prompt: z.string().describe('Detailed engineering specification for Claude Code'),
      subDirectory: z.string().default('.').describe('Sub-directory inside the connected project to run in'),
      allowedTools: z.string().default(CLAUDE_DEFAULT_ALLOWED_TOOLS).describe('Tools allowed for Claude Code'),
      maxTurns: z.number().default(CLAUDE_DEFAULT_MAX_TURNS),
    }),
    execute: async ({ prompt, subDirectory = '.', allowedTools, maxTurns }: { prompt: string; subDirectory?: string; allowedTools?: string; maxTurns?: number }) => {
      return await runClaudeCode({
        prompt,
        workingDir: subDirectory,
        allowedTools,
        maxTurns,
      });
    },
  })
);

export function auditZeroTrustPolicy(routeOrFile: string, codeSnippet: string) {
  const findings: string[] = [];

  if (codeSnippet.includes('query(') && !codeSnippet.includes('app.current_tenant_id') && !codeSnippet.includes('withTenantTransaction') && !codeSnippet.includes('withTenantContext')) {
    findings.push('CRITICAL: Database query lacks scoped tenant context (tenant-scope risk). Must use scoped context to prevent cross-tenant leaks.');
  }

  if (/role:\s*['"]admin['"]/i.test(codeSnippet) && !codeSnippet.includes('expiresAt')) {
    findings.push('VIOLATION: Static administrative entitlement detected. Violates Zero Standing Privilege.');
  }

  if (codeSnippet.includes('revokeSession') && !codeSnippet.includes('redis')) {
    findings.push('WARNING: Session revocation must sync immediately with Redis 7 token blacklist.');
  }

  return {
    passed: findings.length === 0,
    findings,
    reviewedTarget: routeOrFile,
    tenantScopeCompliant: !findings.some((f) => f.includes('tenant-scope risk')),
    zspEnforced: !findings.some((f) => f.includes('Zero Standing Privilege')),
    redisRevocationActive: !findings.some((f) => f.includes('Redis 7 token blacklist')),
  };
}

export const auditZeroTrustPolicyTool = makeCallableTool(
  new FunctionTool({
    name: 'audit_zero_trust_policy',
    description: 'Verifies continuous risk re-scoring hooks, tenant scoping, and zero standing privilege rules in source code.',
    parameters: z.object({
      routeOrFile: z.string().describe('Target route or filename being audited'),
      codeSnippet: z.string().describe('Code snippet to evaluate for security compliance'),
    }),
    execute: async ({ routeOrFile, codeSnippet }: { routeOrFile: string; codeSnippet: string }) => {
      return auditZeroTrustPolicy(routeOrFile, codeSnippet);
    },
  })
);
