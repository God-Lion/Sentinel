/**
 * @license
 * Copyright 2026 Enterprise Agent Pipeline Architecture
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';

// ============================================================================
// 1. Primitive Enums & Domain Literals
// ============================================================================

export const McpTransportTypeSchema = z.enum([
  'stdio',
  'streamable-http',
  'sse',
]);
export type McpTransportType = z.infer<typeof McpTransportTypeSchema>;

export const McpServerStatusSchema = z.enum([
  'ONLINE',
  'OFFLINE',
  'DISABLED',
  'UNREACHABLE',
  'CONFIGURED_UNCONNECTED',
]);
export type McpServerStatus = z.infer<typeof McpServerStatusSchema>;

export const McpToolRiskTierSchema = z.enum([
  'READ_ONLY',
  'ENVIRONMENT_PROBE',
  'STATE_MUTATION',
  'EXTERNAL_NETWORK',
]);
export type McpToolRiskTier = z.infer<typeof McpToolRiskTierSchema>;

// ============================================================================
// 2. Raw Configuration & Normalization Contracts
// ============================================================================

/** Raw definition entry found in .mcp.json */
export const RawMcpServerDefinitionSchema = z.object({
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  type: z.string().optional(),
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  disabled: z.boolean().optional(),
  $typeName: z.string().optional(),
  description: z.string().optional(),
}).passthrough();

export type RawMcpServerDefinition = z.infer<typeof RawMcpServerDefinitionSchema>;

/** Normalized canonical server configuration */
export const NormalizedMcpServerConfigSchema = z.object({
  id: z.string().describe('Unique canonical identifier for the MCP server'),
  displayName: z.string(),
  transport: McpTransportTypeSchema,
  command: z.string().optional().describe('Executable binary or script for stdio transport'),
  args: z.array(z.string()).default([]).describe('Sanitized argument array for inspection'),
  rawArgs: z.array(z.string()).default([]).describe('Original unsanitized argument array for internal transport execution'),
  url: z.string().optional().describe('Target HTTP/SSE URL for network transports'),
  headers: z.record(z.string(), z.string()).default({}).describe('Sanitized headers for inspection'),
  rawHeaders: z.record(z.string(), z.string()).default({}).describe('Original headers with secrets for internal transport execution'),
  env: z.record(z.string(), z.string()).default({}).describe('Sanitized environment variables for inspection'),
  rawEnv: z.record(z.string(), z.string()).default({}).describe('Original environment variables for internal transport execution'),
  disabled: z.boolean().default(false).describe('Whether the server is explicitly flagged disabled in config'),
  sourceFormat: z.enum(['mcpServers_block', 'root_entry', 'cascade_plugin']),
  problem: z.string().optional().describe('Why the entry cannot work as written (an unfilled placeholder), when it cannot'),
});

export type NormalizedMcpServerConfig = z.infer<typeof NormalizedMcpServerConfigSchema>;

// ============================================================================
// 3. Introspected Tool Contracts
// ============================================================================

export const McpToolDescriptorSchema = z.object({
  name: z.string().describe('Global tool name as registered on the MCP server'),
  namespacedName: z.string().describe('Qualified name: "<serverName>:<toolName>"'),
  serverName: z.string().describe('Owning MCP server identifier'),
  description: z.string().default(''),
  category: z.string().default('general'),
  riskTier: McpToolRiskTierSchema,
  zspScopeRequired: z.string().describe('Required ZSP authorization scope'),
  inputSchema: z.record(z.string(), z.any()).describe('JSON Schema parameter definition for LLM tool calling'),
});

export type McpToolDescriptor = z.infer<typeof McpToolDescriptorSchema>;

export const McpServerCatalogEntrySchema = z.object({
  serverName: z.string(),
  status: McpServerStatusSchema,
  transport: McpTransportTypeSchema,
  endpoint: z.string().describe('Command or URL string (credentials redacted)'),
  toolCount: z.number().default(0),
  tools: z.array(McpToolDescriptorSchema).default([]),
  errorMessage: z.string().optional().describe('Diagnostic reason if OFFLINE or UNREACHABLE'),
  latencyMs: z.number().optional().describe('Probing round-trip latency in milliseconds'),
  lastChecked: z.string().describe('ISO timestamp of last probing check'),
});

export type McpServerCatalogEntry = z.infer<typeof McpServerCatalogEntrySchema>;

// ============================================================================
// 4. Query Filter & Output Contracts
// ============================================================================

export const McpDiscoveryQueryFilterSchema = z.object({
  serverName: z.string().optional().describe('Filter tools belonging to a specific MCP server (case-insensitive)'),
  includeDisabled: z.boolean().default(false).describe('Whether to include disabled endpoints (e.g. mysql) in discovery'),
  detailedSchemas: z.boolean().default(true).describe('If false, returns parameter keys and types without full nested schemas'),
  riskTier: McpToolRiskTierSchema.optional().describe('Filter tools by operational risk classification'),
  refreshCache: z.boolean().default(false).describe('Bypass 60s in-memory cache and re-probe active endpoints'),
});

export type McpDiscoveryQueryFilter = z.infer<typeof McpDiscoveryQueryFilterSchema>;

export const McpDiscoveryCatalogResultSchema = z.object({
  status: z.enum(['SUCCESS', 'PARTIAL_ERROR', 'ERROR']),
  timestamp: z.string(),
  totalServersConfigured: z.number(),
  totalServersQueried: z.number(),
  onlineServersCount: z.number(),
  totalToolsAvailable: z.number(),
  cached: z.boolean(),
  latencyMs: z.number(),
  servers: z.array(McpServerCatalogEntrySchema),
  error: z.string().optional(),
});

export type McpDiscoveryCatalogResult = z.infer<typeof McpDiscoveryCatalogResultSchema>;
