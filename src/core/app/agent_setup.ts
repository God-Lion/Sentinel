/**
 * What an application gives the generic agent loader (`src/core/pipelines/agents.ts`): the tools its agent
 * definitions (`agents/*.md`) may list, the application's personas, the model choice and token accounting.
 */
import { AgentLibrary } from '../pipelines/agents.js';
import { resolveModel } from '../config/env.js';
import { recordModelUsage } from '../telemetry/usage_meter.js';
import { NO_PERSONAS, type PersonaRegistry } from '../personas/registry.js';
import {
  unwrapTool,
  readWorkspaceFileTool,
  writeWorkspaceFileTool,
  listWorkspaceDirTool,
  runClaudeCodeTool,
  connectProjectWorkspaceTool,
  evaluateZeroTrustPolicyTool,
  finOpsBudgetAssessmentTool,
  readFileTool,
  writeFileTool,
  runTestOrBuildTool,
  runClaudeCodeEngineerTool,
  auditZeroTrustPolicyTool,
  virtualizeWorkspaceContextTool,
} from '../runtime/tools.js';
import { runBashTool } from '../runtime/bash.js';
import {
  mnemoryRememberTool,
  mnemoryRecallTool,
  mnemoryInitializeTool,
  mnemoryStoreArtifactTool,
  mnemoryGetArtifactTool,
  mnemoryListArtifactsTool,
} from '../memory/mnemory/tools.js';
import {
  graphifyQueryTool,
  graphifyFindDependenciesTool,
  graphifyInterfaceContractsTool,
  graphifyExplainNodeTool,
  graphifyPathTool,
  graphifyStatsTool,
} from '../tools/graphify/tools.js';
import { BOARD_TOOLS } from '../board/tools.js';
import { webFetchTool, webSearchTool } from '../tools/web/web.js';
import { webUnfurlTool } from '../tools/web/links.js';
import { NOTES_TOOLS } from '../assistant/tools.js';
import { MCP_BRIDGE_TOOLS } from '../tools/mcp/bridge_tools.js';
import { HOME_TOOLS } from '../home/tools.js';
import {
  createA2ADiscoverTool,
  createA2ANegotiateTool,
  createA2ADelegateTool,
} from '../delegation/a2a_mcp.js';
import { escalateToFrontierTool } from '../tools/escalation.js';
import { A2A_TOOLS } from '../a2a/tools.js';
import { getActiveServerKernel } from './kernel_runtime.js';

export const APP_TOOLS = [
  ...BOARD_TOOLS,
  escalateToFrontierTool,
  // The personal assistant's: the web, the owner's notes, and the services the operator connected (see assistant.mcp.example.json)
  webFetchTool,
  webSearchTool,
  webUnfurlTool,
  ...NOTES_TOOLS,
  ...MCP_BRIDGE_TOOLS,
  // The house, when Home Assistant is connected (src/core/home): lights go ahead, anything else waits for the owner
  ...HOME_TOOLS,
  // Hands work to the other profiles (src/core/a2a); the registry says which, and the dispatcher keeps their gates in force
  ...A2A_TOOLS,
  createA2ADiscoverTool(),
  createA2ANegotiateTool(),
  createA2ADelegateTool('platform-agent'),
  readWorkspaceFileTool,
  writeWorkspaceFileTool,
  listWorkspaceDirTool,
  runClaudeCodeTool,
  connectProjectWorkspaceTool,
  evaluateZeroTrustPolicyTool,
  finOpsBudgetAssessmentTool,
  readFileTool,
  writeFileTool,
  runTestOrBuildTool,
  runBashTool,
  runClaudeCodeEngineerTool,
  auditZeroTrustPolicyTool,
  virtualizeWorkspaceContextTool,
  mnemoryRememberTool,
  mnemoryRecallTool,
  mnemoryInitializeTool,
  mnemoryStoreArtifactTool,
  mnemoryGetArtifactTool,
  mnemoryListArtifactsTool,
  graphifyQueryTool,
  graphifyFindDependenciesTool,
  graphifyInterfaceContractsTool,
  graphifyExplainNodeTool,
  graphifyPathTool,
  graphifyStatsTool,
];

/** The tools an agent definition may list in `tools:`, with what each one does. */
export function listAppTools(): Array<{ name: string; description: string }> {
  const byName = new Map<string, string>();
  for (const tool of APP_TOOLS) {
    const raw = unwrapTool(tool) as { name: string; description?: string };
    byName.set(raw.name, raw.description ?? '');
  }
  const kernel = getActiveServerKernel();
  if (kernel) {
    for (const entry of kernel.listTools()) {
      const raw = unwrapTool(entry.tool) as { name?: string; description?: string };
      if (!byName.has(entry.name)) {
        byName.set(entry.name, raw?.description ?? `Kernel tool (${entry.brickId})`);
      }
    }
  }
  return [...byName.entries()].map(([name, description]) => ({ name, description }));
}

/**
 * A library for one application's agents, with the shared tools registered and the model, token accounting and
 * persona defaults set. An application whose agents list tools beyond the shared set passes them as `extraTools`.
 * Every application gets its own library, so several can be built in one process.
 */
export function createAgentLibrary(extraTools: readonly unknown[] = [], personas: PersonaRegistry = NO_PERSONAS): AgentLibrary {
  const library = new AgentLibrary();
  for (const tool of [...APP_TOOLS, ...extraTools]) {
    const raw = unwrapTool(tool) as { name: string };
    library.registerTool(raw.name, raw);
  }
  const kernel = getActiveServerKernel();
  if (kernel) {
    for (const entry of kernel.listTools()) {
      const raw = unwrapTool(entry.tool) as { name?: string };
      library.registerTool(entry.name, raw);
    }
  }
  library.registerTool('finOpsBudgetAssessmentTool', unwrapTool(finOpsBudgetAssessmentTool) as any);
  library.configure({
    model: (role) => resolveModel(role),
    afterModel: recordModelUsage,
    persona: (personaId) => personas.instruction(personaId),
  });
  return library;
}
