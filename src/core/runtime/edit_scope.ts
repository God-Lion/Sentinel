/**
 * Per-run scoped edit manifest (`EditScopeManifest`) for light-kernel write governance.
 *
 * Restricts `write_workspace_file` / `write_file` mutations to declared target files/globs
 * (and optional top-level symbols) before disk mutation. When unset on `RunScope`, runs
 * remain permissive so general/assistant chats are unaffected.
 */

export type EditScopeMode = 'warn' | 'enforce';

export type EditScopeViolationKind = 'OUT_OF_SCOPE_FILE' | 'DENIED_GLOB' | 'OUT_OF_SCOPE_SYMBOL';

export interface EditScopeManifest {
  /** Exact relative paths or POSIX glob patterns permitted for mutation (e.g. "src/core/foo/*.ts"). */
  readonly allowedFiles: readonly string[];
  /** Optional globs explicitly blocked even if matched by `allowedFiles`. */
  readonly deniedGlobs?: readonly string[];
  /** Optional per-file allowed top-level symbol names (checked against TS/JS declarations). */
  readonly allowedSymbols?: Readonly<Record<string, readonly string[]>>;
  /** Defaults to `'enforce'`. `'warn'` permits the write and attaches a warning. */
  readonly mode?: EditScopeMode;
  /** Optional planner/policy reason attached to refusal messages. */
  readonly reason?: string;
}

export interface EditScopeVerdict {
  readonly allowed: boolean;
  readonly mode: EditScopeMode;
  readonly normalizedPath: string;
  readonly violation?: EditScopeViolationKind;
  readonly message?: string;
  readonly allowedFiles?: readonly string[];
  readonly disallowedSymbols?: readonly string[];
}

export class EditScopeViolation extends Error {
  public readonly code = 'SCOPE_VIOLATION' as const;
  public readonly filePath: string;
  public readonly verdict: EditScopeVerdict;

  constructor(filePath: string, verdict: EditScopeVerdict) {
    super(verdict.message ?? `'${filePath}' is outside the declared edit scope.`);
    this.name = 'EditScopeViolation';
    this.filePath = filePath;
    this.verdict = verdict;
    Object.setPrototypeOf(this, EditScopeViolation.prototype);
  }
}

export function normalizeScopePath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
    .trim();
}

function hasParentTraversal(normalized: string): boolean {
  return normalized === '..' || normalized.startsWith('../') || normalized.includes('/../') || normalized.endsWith('/..');
}

/** Converts a normalized POSIX glob (`**`, `*`, `?`) into a anchored RegExp. */
export function globToRegExp(pattern: string): RegExp {
  const norm = normalizeScopePath(pattern);
  let regex = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        // `**/` matches zero or more path segments; trailing `**` matches anything
        if (norm[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += '$';
  return new RegExp(regex);
}

export function matchesScopePattern(normalizedPath: string, pattern: string): boolean {
  const normPattern = normalizeScopePath(pattern);
  if (!normPattern) return false;
  if (!/[*?]/.test(normPattern)) {
    return normalizedPath === normPattern;
  }
  return globToRegExp(normPattern).test(normalizedPath);
}

const TOP_LEVEL_DECL_RE =
  /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)\b/;

const NON_SYMBOL_BOUNDARY_RE = /^(?:import\b|export\s+(?:\*|\{|type\s+\{))/;

/**
 * Extracts top-level TS/JS declared symbols and their normalized source bodies.
 * Uses brace-depth tracking so nested helpers/locals are not mistaken for top-level symbols.
 */
export function extractTopLevelSymbols(source: string): Map<string, string> {
  const symbols = new Map<string, string>();
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  let depth = 0;
  let currentName: string | null = null;
  let currentLines: string[] = [];

  const flush = () => {
    if (currentName) {
      symbols.set(currentName, currentLines.join('\n').trim());
      currentName = null;
      currentLines = [];
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (depth === 0) {
      if (NON_SYMBOL_BOUNDARY_RE.test(trimmed)) {
        flush();
      } else {
        const match = TOP_LEVEL_DECL_RE.exec(trimmed);
        if (match) {
          flush();
          currentName = match[1];
          currentLines = [line];
        } else if (currentName && trimmed.length > 0 && !trimmed.startsWith('//') && !trimmed.startsWith('/*')) {
          // Multi-line statement continuation at depth 0 (e.g. chained type or const arrow)
          const prev = currentLines[currentLines.length - 1]?.trim() ?? '';
          if (!prev.endsWith(';') && !prev.endsWith('}')) {
            currentLines.push(line);
          } else {
            flush();
          }
        } else if (currentName && trimmed.length === 0) {
          flush();
        }
      }
    } else if (currentName) {
      currentLines.push(line);
    }

    // Update brace depth outside simple string literals and line comments
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const next = line[i + 1];
      if (escaped) {
        escaped = false;
        continue;
      }
      if ((inSingle || inDouble || inTemplate) && ch === '\\') {
        escaped = true;
        continue;
      }
      if (!inSingle && !inDouble && !inTemplate && ch === '/' && next === '/') break;
      if (ch === "'" && !inDouble && !inTemplate) {
        inSingle = !inSingle;
      } else if (ch === '"' && !inSingle && !inTemplate) {
        inDouble = !inDouble;
      } else if (ch === '`' && !inSingle && !inDouble) {
        inTemplate = !inTemplate;
      } else if (!inSingle && !inDouble && !inTemplate) {
        if (ch === '{') depth += 1;
        else if (ch === '}' && depth > 0) depth -= 1;
      }
    }

    if (depth === 0 && currentName) {
      const endTrim = trimmed;
      if (endTrim.endsWith('}') || endTrim.endsWith(';')) {
        flush();
      }
    }
  }
  flush();
  return symbols;
}

function findAllowedSymbolsForPath(
  normalizedPath: string,
  allowedSymbols?: Readonly<Record<string, readonly string[]>>
): readonly string[] | undefined {
  if (!allowedSymbols) return undefined;
  for (const [key, list] of Object.entries(allowedSymbols)) {
    if (matchesScopePattern(normalizedPath, key)) {
      return list;
    }
  }
  return undefined;
}

/**
 * Evaluates a proposed file write against an optional per-run `EditScopeManifest`.
 * When `manifest` is undefined, writes are allowed (permissive default).
 */
export function evaluateEditScope(
  relativePath: string,
  manifest: EditScopeManifest | undefined,
  options: { existingContent?: string; nextContent?: string } = {}
): EditScopeVerdict {
  const normalizedPath = normalizeScopePath(relativePath);
  if (!manifest) {
    return { allowed: true, mode: 'enforce', normalizedPath };
  }

  const mode: EditScopeMode = manifest.mode ?? 'enforce';
  const reasonSuffix = manifest.reason ? ` (${manifest.reason})` : '';

  const fail = (
    violation: EditScopeViolationKind,
    message: string,
    disallowedSymbols?: readonly string[]
  ): EditScopeVerdict => ({
    allowed: mode === 'warn',
    mode,
    normalizedPath,
    violation,
    message,
    allowedFiles: manifest.allowedFiles,
    ...(disallowedSymbols && disallowedSymbols.length > 0 && { disallowedSymbols }),
  });

  if (!normalizedPath || hasParentTraversal(normalizedPath)) {
    return fail(
      'OUT_OF_SCOPE_FILE',
      `Edit scope violation: '${relativePath}' is not a valid in-scope relative path${reasonSuffix}.`
    );
  }

  if (manifest.deniedGlobs?.some((glob) => matchesScopePattern(normalizedPath, glob))) {
    return fail(
      'DENIED_GLOB',
      `Edit scope violation: '${normalizedPath}' matches a denied glob in the run's edit manifest${reasonSuffix}.`
    );
  }

  const isFileAllowed =
    manifest.allowedFiles.length > 0 &&
    manifest.allowedFiles.some((pattern) => matchesScopePattern(normalizedPath, pattern));
  if (!isFileAllowed) {
    const allowedList =
      manifest.allowedFiles.length > 0
        ? manifest.allowedFiles.slice(0, 12).join(', ')
        : '(none — read-only scope)';
    return fail(
      'OUT_OF_SCOPE_FILE',
      `Edit scope violation: '${normalizedPath}' is outside allowedFiles [${allowedList}]${reasonSuffix}.`
    );
  }

  const allowedSymbolList = findAllowedSymbolsForPath(normalizedPath, manifest.allowedSymbols);
  if (allowedSymbolList && options.nextContent !== undefined) {
    const allowedSet = new Set(allowedSymbolList);
    const before = extractTopLevelSymbols(options.existingContent ?? '');
    const after = extractTopLevelSymbols(options.nextContent);
    const disallowed: string[] = [];

    for (const [sym, body] of before) {
      if (!after.has(sym) || after.get(sym) !== body) {
        if (!allowedSet.has(sym)) disallowed.push(sym);
      }
    }
    for (const sym of after.keys()) {
      if (!before.has(sym) && !allowedSet.has(sym)) {
        disallowed.push(sym);
      }
    }

    if (disallowed.length > 0) {
      const unique = [...new Set(disallowed)].sort();
      return fail(
        'OUT_OF_SCOPE_SYMBOL',
        `Edit scope violation: '${normalizedPath}' modified/added undeclared symbol(s) [${unique.join(', ')}] outside allowedSymbols [${allowedSymbolList.join(', ')}]${reasonSuffix}.`,
        unique
      );
    }
  }

  return { allowed: true, mode, normalizedPath };
}
