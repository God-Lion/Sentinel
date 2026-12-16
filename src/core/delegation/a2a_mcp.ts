/**
 * Agent-to-Agent (A2A) MCP Bridge Protocol.
 * 
 * Implements a decentralized A2A message routing and delegation protocol
 * over authenticated Model Context Protocol (MCP) bridges. This allows 
 * agents in this platform to discover, negotiate, and delegate sub-tasks 
 * to agents running in other enterprises or external ecosystems securely.
 */

import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import { getMcpBridge } from '../tools/mcp/bridge.js';
import { getSharedDelegationManager } from './delegation_protocol.js';

/**
 * Creates an ADK FunctionTool for discovering agents available on a remote enterprise MCP bridge.
 */
export function createA2ADiscoverTool(): FunctionTool {
  return new FunctionTool({
    name: 'a2a_discover',
    description: '[A2A BRIDGE] Discovers agents available for delegation on an external enterprise MCP server.',
    parameters: z.object({
      serverId: z.string().describe('The configured MCP server ID representing the remote enterprise or ecosystem'),
    }),
    execute: async ({ serverId }: { serverId: string }) => {
      const bridge = getMcpBridge();
      
      // Standard A2A discovery endpoint over MCP
      const res = await bridge.call(serverId, 'a2a_discover_agents', {}, ['read']);
      
      if (res.status !== 'SUCCESS') {
        return {
          success: false,
          error: `Failed to discover agents on external server "${serverId}": ${res.error}`
        };
      }
      
      return {
        success: true,
        serverId,
        remoteAgents: res.result,
      };
    },
  });
}

/**
 * Creates an ADK FunctionTool to negotiate task parameters or budget with a remote agent.
 */
export function createA2ANegotiateTool(): FunctionTool {
  return new FunctionTool({
    name: 'a2a_negotiate',
    description: '[A2A BRIDGE] Negotiates task parameters, requirements, or budget with an external remote agent before delegation.',
    parameters: z.object({
      serverId: z.string().describe('The configured MCP server ID representing the remote enterprise'),
      remoteAgent: z.string().describe('The remote agent name/identifier to negotiate with'),
      proposal: z.string().describe('The task requirements, budget proposal, or terms to negotiate'),
    }),
    execute: async ({ serverId, remoteAgent, proposal }: { serverId: string; remoteAgent: string; proposal: string }) => {
      const bridge = getMcpBridge();
      
      const res = await bridge.call(serverId, 'a2a_negotiate_task', { agent: remoteAgent, proposal }, ['act', 'write']);
      
      if (res.status !== 'SUCCESS') {
        return {
          success: false,
          error: `Failed to negotiate with "${remoteAgent}" on "${serverId}": ${res.error}`
        };
      }
      
      return {
        success: true,
        serverId,
        remoteAgent,
        negotiationResult: res.result,
      };
    },
  });
}

/**
 * Creates an ADK FunctionTool to delegate a sub-task to a remote agent via MCP.
 */
export function createA2ADelegateTool(currentAgentName: string): FunctionTool {
  return new FunctionTool({
    name: 'a2a_delegate',
    description: '[A2A BRIDGE] Delegates a sub-task to an external agent running in another enterprise ecosystem over an authenticated MCP bridge.',
    parameters: z.object({
      serverId: z.string().describe('The configured MCP server ID representing the remote enterprise'),
      remoteAgent: z.string().describe('The external agent to delegate the task to'),
      task: z.string().describe('Clear instructions for what the external agent must accomplish'),
      input: z.record(z.string(), z.unknown()).optional().describe('Structured input data or context for the external task'),
    }),
    execute: async ({ serverId, remoteAgent, task, input }: { serverId: string; remoteAgent: string; task: string; input?: Record<string, unknown> }) => {
      const bridge = getMcpBridge();
      
      // Attempt to route the delegation via the remote MCP server's a2a_delegate_task tool
      const res = await bridge.call(serverId, 'a2a_delegate_task', {
        fromAgent: currentAgentName,
        toAgent: remoteAgent,
        task,
        input: input || {}
      }, ['act', 'write']);
      
      if (res.status !== 'SUCCESS') {
        return {
          success: false,
          error: `Failed to delegate task to "${remoteAgent}" on "${serverId}": ${res.error}`
        };
      }
      
      return {
        success: true,
        serverId,
        remoteAgent,
        result: res.result,
      };
    },
  });
}

/**
 * A bundled set of A2A Bridge tools for an agent.
 */
export function getA2ABridgeTools(currentAgentName: string): FunctionTool[] {
  return [
    createA2ADiscoverTool(),
    createA2ANegotiateTool(),
    createA2ADelegateTool(currentAgentName)
  ];
}
