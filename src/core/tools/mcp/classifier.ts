/**
 * @license
 * Copyright 2026 Enterprise Agent Pipeline Architecture
 * SPDX-License-Identifier: Apache-2.0
 */

import { McpToolRiskTier } from '../../types/mcp.js';

export interface ToolClassification {
  riskTier: McpToolRiskTier;
  zspScopeRequired: string;
}

/** Words of a name: `git_push`, `git-push`, `gitPush` and `Git Push` all give git, push. */
function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

const MUTATION = new Set([
  'write', 'delete', 'update', 'set', 'commit', 'create', 'exec', 'remove', 'drop', 'insert', 'modify', 'patch', 'mutate',
  'push', 'merge', 'fork', 'add', 'checkout', 'reset', 'rebase', 'clean', 'stash', 'tag', 'branch', 'send', 'post', 'put',
  'upload', 'move', 'rename', 'edit', 'save', 'clear', 'flush', 'del', 'hset', 'lpush', 'rpush', 'sadd', 'zadd', 'expire',
  'click', 'fill', 'type', 'press', 'drag', 'evaluate', 'navigate', 'emulate', 'run', 'kill', 'start', 'stop',
]);
const NETWORK = new Set(['web', 'http', 'https', 'crawl', 'download', 'curl', 'remote', 'browse']);
const PROBE = new Set(['ping', 'health', 'status', 'diagnostics', 'dom', 'console', 'metrics', 'profile', 'trace', 'probe', 'snapshot', 'screenshot']);
const READ_ONLY = new Set(['read', 'get', 'list', 'search', 'fetch', 'inspect', 'check', 'query', 'find', 'view', 'explain', 'show', 'describe', 'resolve', 'count', 'diff', 'log', 'blame']);

const EXTERNAL_NETWORK_SERVERS = new Set(['parallel-search', 'stitchmcp', 'context7']);

const has = (set: Set<string>, tokens: string[]): boolean => tokens.some((t) => set.has(t));

/**
 * Classifies an MCP tool into an operational risk tier and attaches the required ZSP scope.
 *
 * Fails closed: a tool whose name says nothing recognisable about being read-only is treated as a state mutation, so a name
 * this list has not seen (`merge_pull_request`, `fork_repository`) is never mistaken for a lookup. The tier is advisory and
 * for the operator's catalog; what an agent may actually call is decided only by the allowlist in the config (bridge.ts).
 */
export function classifyMcpTool(serverName: string, toolName: string, description: string = ''): ToolClassification {
  const normServer = serverName.toLowerCase();
  const name = words(toolName);
  const described = words(description);

  // 1. STATE_MUTATION takes highest precedence (destructiveness/side-effects). Only the name counts: a read tool's
  //    description often says "creates a summary" or "does not delete".
  if (has(MUTATION, name)) {
    return { riskTier: 'STATE_MUTATION', zspScopeRequired: 'mcp:tools:mutate' };
  }

  // 2. EXTERNAL_NETWORK endpoints (outbound requests, external cloud APIs, web search)
  if (EXTERNAL_NETWORK_SERVERS.has(normServer) || has(NETWORK, name) || has(NETWORK, described)) {
    return { riskTier: 'EXTERNAL_NETWORK', zspScopeRequired: 'mcp:tools:network' };
  }

  // 3. ENVIRONMENT_PROBE (devtools inspection, telemetry, diagnostics)
  if (has(PROBE, name)) {
    return { riskTier: 'ENVIRONMENT_PROBE', zspScopeRequired: 'mcp:tools:probe' };
  }

  // 4. READ_ONLY only when the name says so
  if (has(READ_ONLY, name)) {
    return { riskTier: 'READ_ONLY', zspScopeRequired: 'mcp:tools:read' };
  }

  // 5. Unknown: assume it changes something
  return { riskTier: 'STATE_MUTATION', zspScopeRequired: 'mcp:tools:mutate' };
}
