/**
 * Direct chat / slash-command action to build or refresh `graphify-out/graph.json`
 * for the active workspace root, returning truthful node/edge counts.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getWorkspaceRoot } from '../runtime/tools.js';
import { graphifyClientFor } from '../tools/graphify/client.js';

const execFileAsync = promisify(execFile);

export interface GraphifyRefreshResult {
  ok: boolean;
  text: string;
  markdown: string;
  nodes?: number;
  edges?: number;
}

export type GraphifyRunner = (
  cmd: string,
  args: string[],
  cwd: string
) => Promise<{ stdout: string; stderr: string }>;

const defaultRunner: GraphifyRunner = (cmd, args, cwd) =>
  execFileAsync(cmd, args, { cwd, timeout: 120_000, windowsHide: true });

/**
 * Runs Graphify extraction (`python -m graphify extract src --code-only`, falling back to `python3` or `PIPELINE_GRAPHIFY_CMD`)
 * and reports the live graph stats.
 */
export async function runGraphifyRefresh(
  workspaceRoot: string = getWorkspaceRoot(),
  runner: GraphifyRunner = defaultRunner
): Promise<GraphifyRefreshResult> {
  const customCmd = process.env.PIPELINE_GRAPHIFY_CMD?.trim();
  const candidates: Array<[string, string[]]> = [
    ...(customCmd ? ([[customCmd, ['extract', 'src', '--code-only']]] as Array<[string, string[]]>) : []),
    ['python', ['-m', 'graphify', 'extract', 'src', '--code-only']],
    ['python3', ['-m', 'graphify', 'extract', 'src', '--code-only']],
    ['graphify', ['extract', 'src', '--code-only']],
  ];

  let lastErr = '';
  let succeeded = false;
  for (const [cmd, args] of candidates) {
    try {
      await runner(cmd, args, workspaceRoot);
      succeeded = true;
      break;
    } catch (err: any) {
      lastErr = String(err?.stderr || err?.message || err).trim().split('\n')[0] || 'command failed';
    }
  }

  if (!succeeded) {
    const text = `Could not run Graphify extraction in ${workspaceRoot}: ${lastErr}. Run "pnpm graphify:extract" on the host to inspect Python/graphify availability.`;
    return {
      ok: false,
      text,
      markdown: `❌ **Graphify refresh failed** in \`${workspaceRoot}\`: \`${lastErr}\``,
    };
  }

  const graphPath = join(workspaceRoot, 'graphify-out', 'graph.json');
  if (!existsSync(graphPath)) {
    const text = `Graphify extraction finished, but ${graphPath} was not created.`;
    return { ok: false, text, markdown: `⚠️ ${text}` };
  }

  try {
    const stats = await graphifyClientFor(workspaceRoot).getStats();
    const nodes = stats.totalNodes ?? 0;
    const edges = stats.totalEdges ?? 0;
    const text = `Graphify code graph refreshed (${nodes} nodes, ${edges} edges) at graphify-out/graph.json.`;
    const markdown = `🕸️ **Graphify code graph refreshed**\n- **Nodes:** ${nodes}\n- **Edges:** ${edges}\n- **Path:** \`graphify-out/graph.json\``;
    return { ok: true, text, markdown, nodes, edges };
  } catch {
    const text = 'Graphify code graph refreshed at graphify-out/graph.json.';
    return { ok: true, text, markdown: `🕸️ ${text}` };
  }
}
