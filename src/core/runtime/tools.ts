import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import * as fs from 'fs/promises';
import * as path from 'path';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { getActiveJournal } from './workspace_journal.js';
import { getRunScope } from './run_scope.js';
import { checkCapability } from '../security/trust_tiers.js';
import { parseVerificationCommand, runVerificationCommand } from './verification_commands.js';
import { encode, TOON_NOTE, toonIfSmaller, type ToonValue } from '../utils/toon.js';
import { WORKSPACE_PATH, envInt } from '../config/env_defaults.js';
import { assertWritable } from './protected_paths.js';
import { assertNotDenied, assertReadAllowed, PolicyViolation } from './change_policy.js';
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
import {
  createClaudeCodeTools,
  executeClaudeCode,
  resolveClaudeExecutable,
} from './claude_runner.js';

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
  assertReadAllowed(path.relative(root, target));

  const stats = await fs.stat(target);
  if (stats.isDirectory()) {
    throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${filePath}'`), { code: 'EISDIR' });
  }
  if (stats.size > MAX_WORKSPACE_FILE_SIZE) {
    throw new Error(`File exceeds maximum allowed size (${MAX_WORKSPACE_FILE_SIZE} bytes)`);
  }

  return await fs.readFile(target, 'utf-8');
}

import { readFileStreamBounded } from './file_stream.js';
import {
  anthropicWorkspaceHeader,
  sanitizeEnv,
  type ClaudeCodeExecutionParams,
  type ClaudeCodeExecutionResult,
} from './claude_env.js';
export {
  anthropicWorkspaceHeader,
  sanitizeEnv,
  type ClaudeCodeExecutionParams,
  type ClaudeCodeExecutionResult,
} from './claude_env.js';
export { auditZeroTrustPolicy, auditZeroTrustPolicyTool } from './zero_trust_audit_tool.js';

export async function readWorkspaceFileStream(
  filePath: string,
  options: { offset?: number; length?: number } = {},
  rootDir?: string
) {
  return readFileStreamBounded(rootDir || getWorkspaceRoot(), filePath, {
    ...options,
    maxFileSize: MAX_WORKSPACE_FILE_SIZE,
    maxReadChars: MAX_READ_CHARS,
  });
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
      filePath: z.string().optional().describe('REQUIRED FIRST: Relative path to target file (e.g. "src/example.ts")'),
      path: z.string().optional().describe('Alias for filePath'),
      content: z.string().optional().describe('File content to write'),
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
// 3. Sub-AI Delegation Tool: Headless Claude Code Runner (moved to claude_runner.ts)
// ============================================================================

export { resolveClaudeExecutable };

export async function runClaudeCode(params: ClaudeCodeExecutionParams): Promise<ClaudeCodeExecutionResult> {
  return executeClaudeCode(params, () =>
    getRepoPath() !== path.resolve('..') ? getRepoPath() : getWorkspaceRoot()
  );
}

const claudeTools = createClaudeCodeTools(runClaudeCode);
export const runClaudeCodeTool = claudeTools.runClaudeCodeTool;
export const runClaudeCodeEngineerTool = claudeTools.runClaudeCodeEngineerTool;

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
      const hint = gate?.record(
        result.status,
        result.status === 'SUCCESS' ? undefined : `${result.stderr ?? ''}\n${result.stdout ?? ''}\n${result.error ?? ''}`
      );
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
