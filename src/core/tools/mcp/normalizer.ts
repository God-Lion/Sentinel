/**
 * @license
 * Copyright 2026 Enterprise Agent Pipeline Architecture
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import {
  NormalizedMcpServerConfig,
  NormalizedMcpServerConfigSchema,
  RawMcpServerDefinition,
  McpTransportType,
} from '../../types/mcp.js';
import {
  sanitizeCliArgs,
  sanitizeEnvRecord,
  sanitizeHeaders,
  sanitizeString,
} from './sanitizer.js';
import { getWorkspaceRoot } from '../../runtime/tools.js';

const CANONICAL_ALIAS_MAP: Record<string, string> = {
  'chrome-devtools-mcp': 'chrome-devtools',
};

/** An argument or URL still holding a template slot (`[IP_ADDRESS]`, `<token>`, `YOUR_KEY_HERE`): the entry cannot work until it is filled in. */
const PLACEHOLDER = /\[[A-Z][A-Z0-9_ ]{2,}\]|<[A-Za-z][A-Za-z0-9_ -]*>|YOUR_[A-Z0-9_]+/;
const WINDOWS_ONLY_PATH = /^[A-Za-z]:[/\\]|\.exe$/i;

function findPlaceholder(values: string[]): string | undefined {
  return values.find((v) => PLACEHOLDER.test(v));
}

/**
 * Infers transport type from configuration declaration.
 */
export function inferMcpTransport(raw: RawMcpServerDefinition): McpTransportType {
  if (raw.type === 'streamable-http') return 'streamable-http';
  if (raw.type === 'sse') return 'sse';
  if (raw.type === 'stdio') return 'stdio';

  if (raw.url && /^https?:\/\//i.test(raw.url) && !raw.command) {
    return 'streamable-http';
  }

  return 'stdio';
}

/**
 * Normalizes a raw server definition into a NormalizedMcpServerConfig.
 */
export function normalizeSingleServer(
  id: string,
  raw: RawMcpServerDefinition,
  sourceFormat: 'mcpServers_block' | 'root_entry' | 'cascade_plugin',
  platform: string = process.platform
): NormalizedMcpServerConfig {
  const canonicalId = CANONICAL_ALIAS_MAP[id] ?? id;
  const transport = inferMcpTransport(raw);

  const rawArgs = Array.isArray(raw.args) ? raw.args.map(String) : [];
  const rawEnv = raw.env && typeof raw.env === 'object'
    ? Object.fromEntries(Object.entries(raw.env).map(([k, v]) => [k, String(v)]))
    : {};
  const rawHeaders = raw.headers && typeof raw.headers === 'object'
    ? Object.fromEntries(Object.entries(raw.headers).map(([k, v]) => [k, String(v)]))
    : {};

  const config: NormalizedMcpServerConfig = {
    id: canonicalId,
    displayName: canonicalId,
    transport,
    command: raw.command ? String(raw.command) : undefined,
    rawArgs,
    args: sanitizeCliArgs(rawArgs),
    url: raw.url ? String(raw.url) : undefined,
    rawHeaders,
    headers: sanitizeHeaders(rawHeaders),
    rawEnv,
    env: sanitizeEnvRecord(rawEnv),
    disabled: Boolean(raw.disabled),
    sourceFormat,
  };
  const placeholder = findPlaceholder([...rawArgs, raw.url ? String(raw.url) : '', ...Object.values(rawHeaders), ...Object.values(rawEnv)]);
  if (placeholder) {
    config.problem = `an unfilled placeholder is left in the entry: ${sanitizeString(placeholder).slice(0, 80)}`;
  } else if (!config.disabled && config.transport === 'stdio' && platform !== 'win32') {
    const winArg = [config.command ?? '', ...rawArgs].find((v) => WINDOWS_ONLY_PATH.test(v));
    if (winArg) {
      config.problem = `Windows-only path cannot run on this platform: ${sanitizeString(winArg).slice(0, 80)}`;
    }
  }

  return NormalizedMcpServerConfigSchema.parse(config);
}

export interface NormalizeOptions {
  deduplicate?: boolean;
}

/**
 * Parses and normalizes an entire .mcp.json JSON object.
 */
export function normalizeMcpConfig(
  rawJson: Record<string, any>,
  options: NormalizeOptions = { deduplicate: true }
): {
  servers: NormalizedMcpServerConfig[];
  totalRawServersCount: number;
} {
  const normalizedList: NormalizedMcpServerConfig[] = [];
  let totalRawCount = 0;

  // 1. Process nested mcpServers block if present
  if (rawJson.mcpServers && typeof rawJson.mcpServers === 'object') {
    for (const [key, value] of Object.entries(rawJson.mcpServers)) {
      if (value && typeof value === 'object') {
        totalRawCount++;
        normalizedList.push(
          normalizeSingleServer(key, value as RawMcpServerDefinition, 'mcpServers_block')
        );
      }
    }
  }

  // 2. Process root entries
  for (const [key, value] of Object.entries(rawJson)) {
    if (key === 'mcpServers') continue;
    if (!value || typeof value !== 'object') continue;

    totalRawCount++;
    const isCascade = (value as any).$typeName === 'exa.cascade_plugins_pb.CascadePluginCommandTemplate';
    const sourceFormat = isCascade ? 'cascade_plugin' : 'root_entry';

    normalizedList.push(
      normalizeSingleServer(key, value as RawMcpServerDefinition, sourceFormat)
    );
  }

  if (!options.deduplicate) {
    return { servers: normalizedList, totalRawServersCount: totalRawCount };
  }

  // De-duplication: Group by canonical ID
  // If multiple entries map to the same ID (e.g. chrome-devtools and chrome-devtools-mcp), keep the one that can work:
  // an entry with an unfilled placeholder always loses; otherwise prefer the explicit --browser-url, then the root entry.
  const serverMap = new Map<string, NormalizedMcpServerConfig>();

  for (const server of normalizedList) {
    const existing = serverMap.get(server.id);
    if (!existing) {
      serverMap.set(server.id, server);
      continue;
    }

    if (existing.problem && !server.problem) {
      serverMap.set(server.id, server);
      continue;
    }
    if (server.problem && !existing.problem) continue;

    const hasBrowserUrl = server.rawArgs.some((arg) => arg.includes('--browser-url'));
    const existingHasBrowserUrl = existing.rawArgs.some((arg) => arg.includes('--browser-url'));

    if (hasBrowserUrl && !existingHasBrowserUrl) {
      serverMap.set(server.id, server);
    } else if (!existingHasBrowserUrl && server.sourceFormat === 'root_entry' && existing.sourceFormat === 'cascade_plugin') {
      serverMap.set(server.id, server);
    }
  }

  return {
    servers: Array.from(serverMap.values()),
    totalRawServersCount: totalRawCount,
  };
}

/**
 * Loads .mcp.json from the workspace filesystem and normalizes it.
 */
export async function loadAndNormalizeMcpConfig(
  customPath?: string,
  options?: NormalizeOptions
): Promise<{
  servers: NormalizedMcpServerConfig[];
  totalRawServersCount: number;
  /** Where the config was read from, when it was found. */
  path?: string;
  /** Why a found file could not be used (malformed JSON or an entry that does not fit). */
  error?: string;
}> {
  const candidatePaths: string[] = [];

  if (customPath) {
    candidatePaths.push(customPath);
  }
  const root = getWorkspaceRoot();
  candidatePaths.push(path.resolve(root, '.mcp.json'));
  candidatePaths.push(path.resolve(process.cwd(), '.mcp.json'));
  candidatePaths.push(path.resolve('.mcp.json'));

  let content: string | null = null;
  let foundAt: string | undefined;
  for (const p of candidatePaths) {
    try {
      content = await fs.readFile(p, 'utf-8');
      foundAt = p;
      break;
    } catch {
      // Continue to next candidate
    }
  }

  if (!content) {
    return { servers: [], totalRawServersCount: 0 };
  }

  try {
    return { ...normalizeMcpConfig(JSON.parse(content), options), path: foundAt };
  } catch (err) {
    return { servers: [], totalRawServersCount: 0, path: foundAt, error: sanitizeString((err as Error).message).slice(0, 300) };
  }
}
