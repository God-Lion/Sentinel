/**
 * Bridges Composio SaaS actions into @google/adk FunctionTool instances.
 *
 * Integrates directly with the MCP risk tier classifier and the three-level
 * access model (read | write | act) so destructive actions remain governed
 * by the zero-trust perimeter.
 */
import { FunctionTool } from '@google/adk';
export type McpAccess = 'read' | 'write' | 'act';
import type { ComposioActionDefinition, ComposioClient } from './client.js';

/** Action name words */
function tokenize(name: string): string[] {
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Expands unigrams with adjacent snake_case bigrams so compound verbs (e.g. `create_draft`, `add_row`) match. */
function expandTokens(tokens: string[]): string[] {
  const expanded = [...tokens];
  for (let i = 0; i < tokens.length - 1; i++) {
    expanded.push(`${tokens[i]}_${tokens[i + 1]}`);
  }
  return expanded;
}

const READ_VERBS = new Set([
  'list', 'get', 'fetch', 'read', 'search', 'query', 'find', 'retrieve', 'inspect', 'describe', 'check', 'view',
]);

const WRITE_VERBS = new Set([
  'create_draft', 'draft', 'update', 'append', 'add_row', 'set', 'modify', 'batch_update', 'edit', 'save', 'tag',
]);

const ACT_VERBS = new Set([
  'send', 'delete', 'remove', 'drop', 'post', 'publish', 'merge', 'push', 'fork', 'pay', 'transfer', 'execute', 'kill',
  'charge', 'refund', 'revoke', 'grant', 'deploy', 'invite', 'purge', 'wipe', 'terminate',
]);

/**
 * Classifies a Composio action into 'read', 'write', or 'act'.
 * Fails closed to 'act' (requires human verification) when intent is uncertain.
 */
export function classifyComposioAction(actionName: string, description: string = ''): McpAccess {
  const tokens = expandTokens(tokenize(actionName));

  // 1. Act verbs take highest precedence (external side effects or destructive actions)
  if (tokens.some((t) => ACT_VERBS.has(t))) {
    return 'act';
  }

  // 2. Write verbs (owner's private state, draft edits, reversible modifications)
  if (tokens.some((t) => WRITE_VERBS.has(t))) {
    return 'write';
  }

  // 3. Read verbs (information lookups)
  if (tokens.some((t) => READ_VERBS.has(t))) {
    return 'read';
  }

  // 4. Check description tokens if name was ambiguous
  const descTokens = expandTokens(tokenize(description));
  if (descTokens.some((t) => ACT_VERBS.has(t))) {
    return 'act';
  }
  if (descTokens.some((t) => WRITE_VERBS.has(t))) {
    return 'write';
  }
  if (descTokens.some((t) => READ_VERBS.has(t))) {
    return 'read';
  }

  // 5. Fail closed
  return 'act';
}

/**
 * Converts a Composio action definition into an ADK FunctionTool.
 */
export function composioActionToTool(
  action: ComposioActionDefinition,
  client: ComposioClient
): FunctionTool {
  const access = classifyComposioAction(action.name, action.description);
  const toolName = `composio_${action.name.toLowerCase()}`;
  const description = `[${action.appName.toUpperCase()} - ${access.toUpperCase()}] ${action.description}`;

  return new FunctionTool({
    name: toolName,
    description,
    parameters: action.parameters as any,
    execute: async (params: any) => {
      const result = await client.executeAction(action.name, params || {});
      if (!result.success) {
        return {
          error: result.error || `Execution of ${action.name} failed`,
          action: action.name,
          appName: action.appName,
          access,
        };
      }
      return {
        success: true,
        action: action.name,
        appName: action.appName,
        access,
        result: result.data,
      };
    },
  });
}

/**
 * Builds a collection of ADK FunctionTools from Composio actions.
 */
export async function buildComposioTools(
  client: ComposioClient,
  filterActionsOrApps?: string[]
): Promise<FunctionTool[]> {
  const definitions = await client.listActions();
  const allowed = filterActionsOrApps && filterActionsOrApps.length > 0
    ? new Set(filterActionsOrApps.map((a) => a.toLowerCase().replace(/[^a-z0-9]/g, '')))
    : null;

  const tools: FunctionTool[] = [];
  for (const def of definitions) {
    if (allowed) {
      const normName = def.name.toLowerCase().replace(/[^a-z0-9]/g, '');
      const normApp = def.appName.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (!allowed.has(normName) && !allowed.has(normApp)) {
        continue;
      }
    }
    tools.push(composioActionToTool(def, client));
  }

  return tools;
}
