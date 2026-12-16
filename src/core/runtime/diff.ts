/**
 * Line diffs of what a run changed, for the change policy (how much changed, what was added) and for the reviewer
 * (what to read). Pure functions over text; no dependency, no file access.
 *
 * Unchanged lines at both ends are trimmed first, which makes the common case (a local edit to a big file) cheap, and
 * the middle is compared with an LCS table. A middle too large for that is shown as replaced wholesale: honest about
 * the size of the change, if not minimal.
 */

/** One file a run changed. `before` and `after` are absent for a missing side and for a binary file. */
export interface FileChange {
  /** Path relative to the workspace root, with `/` separators. */
  path: string;
  status: 'added' | 'modified' | 'deleted';
  binary: boolean;
  before?: string;
  after?: string;
}

export interface LineDiff {
  /** Unified-diff hunks (without file headers). */
  text: string;
  added: number;
  removed: number;
}

/** Above this many cells the LCS table is not built (about 16 MB at 4 bytes a cell). */
const MAX_LCS_CELLS = 4_000_000;
const CONTEXT = 3;

type Op = { kind: ' ' | '-' | '+'; line: string };

const linesOf = (text: string): string[] => {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
};

/** The edit script turning `a` into `b`. */
function script(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const ops: Op[] = a.slice(0, start).map((line) => ({ kind: ' ', line }));
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (midA.length * midB.length > MAX_LCS_CELLS) {
    ops.push(...midA.map((line): Op => ({ kind: '-', line })), ...midB.map((line): Op => ({ kind: '+', line })));
  } else if (midA.length === 0 || midB.length === 0) {
    ops.push(...midA.map((line): Op => ({ kind: '-', line })), ...midB.map((line): Op => ({ kind: '+', line })));
  } else {
    const n = midA.length;
    const m = midB.length;
    // lcs[i][j]: length of the longest common subsequence of midA[i..] and midB[j..]
    const width = m + 1;
    const lcs = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * width + j] = midA[i] === midB[j] ? lcs[(i + 1) * width + j + 1] + 1 : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ kind: ' ', line: midA[i] });
        i++;
        j++;
      } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
        ops.push({ kind: '-', line: midA[i++] });
      } else {
        ops.push({ kind: '+', line: midB[j++] });
      }
    }
    while (i < n) ops.push({ kind: '-', line: midA[i++] });
    while (j < m) ops.push({ kind: '+', line: midB[j++] });
  }

  ops.push(...a.slice(endA).map((line): Op => ({ kind: ' ', line })));
  return ops;
}

/** The unified diff of two texts. A missing side (`undefined`) is an empty file. */
export function diffText(before: string | undefined, after: string | undefined, context = CONTEXT): LineDiff {
  const ops = script(linesOf(before ?? ''), linesOf(after ?? ''));
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.kind === '+') added++;
    else if (op.kind === '-') removed++;
  }
  if (added === 0 && removed === 0) return { text: '', added, removed };

  // Mark every op within `context` lines of a change, then emit the marked runs as hunks
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((op, index) => {
    if (op.kind === ' ') return;
    for (let k = Math.max(0, index - context); k <= Math.min(ops.length - 1, index + context); k++) keep[k] = true;
  });

  const out: string[] = [];
  // Position in the old and new file of each op, so a hunk can say where it starts
  let oldLine = 1;
  let newLine = 1;
  const position = ops.map((op) => {
    const at = { oldLine, newLine };
    if (op.kind !== '+') oldLine++;
    if (op.kind !== '-') newLine++;
    return at;
  });

  for (let index = 0; index < ops.length; ) {
    if (!keep[index]) {
      index++;
      continue;
    }
    let end = index;
    while (end < ops.length && keep[end]) end++;
    const run = ops.slice(index, end);
    const oldCount = run.filter((op) => op.kind !== '+').length;
    const newCount = run.filter((op) => op.kind !== '-').length;
    out.push(`@@ -${oldCount === 0 ? position[index].oldLine - 1 : position[index].oldLine},${oldCount} +${newCount === 0 ? position[index].newLine - 1 : position[index].newLine},${newCount} @@`);
    for (const op of run) out.push(`${op.kind}${op.line}`);
    index = end;
  }
  return { text: out.join('\n'), added, removed };
}

/** How much changed in one file: lines added and removed. A binary file counts as no lines. */
export function changeSize(change: FileChange): { added: number; removed: number } {
  if (change.binary) return { added: 0, removed: 0 };
  const { added, removed } = diffText(change.before, change.after);
  return { added, removed };
}

export interface RenderedChanges {
  /** The changes as one unified diff, cut to fit. */
  text: string;
  /** True when something was left out to fit. */
  truncated: boolean;
}

const MAX_FILE_CHARS = 8000;

/**
 * The change set as one unified diff of at most about `maxChars` characters. Each file is cut to its own share first, so
 * one huge file cannot crowd the rest out; a file that did not fit says so, and a binary file is named, not shown.
 */
export function renderChanges(changes: readonly FileChange[], maxChars: number): RenderedChanges {
  const parts: string[] = [];
  let used = 0;
  let truncated = false;

  for (const change of [...changes].sort((a, b) => a.path.localeCompare(b.path))) {
    const header = `--- ${change.status === 'added' ? '/dev/null' : `a/${change.path}`}\n+++ ${change.status === 'deleted' ? '/dev/null' : `b/${change.path}`}`;
    let body: string;
    if (change.binary) {
      body = '(binary file)';
    } else {
      body = diffText(change.before, change.after).text;
      if (body.length > MAX_FILE_CHARS) {
        body = `${body.slice(0, MAX_FILE_CHARS)}\n... (this file's diff continues; read the file for the rest)`;
        truncated = true;
      }
    }
    const part = `${header}\n${body}`;
    if (used + part.length > maxChars) {
      parts.push(`--- ${change.path}\n(diff left out: the size limit for the review was reached)`);
      truncated = true;
      continue;
    }
    parts.push(part);
    used += part.length;
  }
  return { text: parts.join('\n'), truncated };
}
