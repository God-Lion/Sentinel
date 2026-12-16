/**
 * @license
 * Copyright 2026 Enterprise Agent Pipeline Architecture
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * What `.mcp.json` declares, as a read-only catalog for the operator: which servers, over what transport, which are off,
 * which cannot work as written, and which hold a credential in the file.
 *
 * It only reads and redacts the file. It never starts a command or opens a connection: `.mcp.json` is a development file
 * (`npx` downloads, `node` scripts, tokens), and listing a server must not run it. Agents do not get their tools from here;
 * they call only what the operator's allowlist names (`assistant.mcp.json`, see bridge.ts).
 */
import type { McpDiscoveryCatalogResult, McpServerCatalogEntry } from '../../types/mcp.js';
import { loadAndNormalizeMcpConfig } from './normalizer.js';
import { sanitizeCliArgs, sanitizeEndpoint, sanitizeString } from './sanitizer.js';

export interface McpCatalog extends McpDiscoveryCatalogResult {
  /** Where the config was read from. */
  path?: string;
  /** Things to fix in the file, each naming the server and the entry but never the secret. */
  findings: string[];
}

const SECRET_KEY = /token|key|secret|password|auth|credential/i;

/** True when an argument carries a credential of its own: what is left after the `${NAME}` references are taken out still looks like one. */
const argHoldsCredential = (arg: string, masked: string): boolean => {
  if (masked === arg) return false;
  const rest = arg.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, '');
  return rest === arg || sanitizeString(rest) !== rest;
};

/** True when a value is a real credential written into the file rather than a `${NAME}` reference. */
const isLiteralSecret = (key: string, value: string): boolean => {
  if (value === '') return false;
  const rest = value.replace(/\$\{[A-Za-z_][A-Za-z0-9_]*\}/g, '');
  if (rest !== value) return sanitizeString(rest) !== rest; // `Bearer ${TOKEN}`: only what is written around the reference can be a secret
  return SECRET_KEY.test(key) || /(ghp_|ctx7sk-|AQ\.|sk-)[A-Za-z0-9_-]{8,}/.test(value);
};

export async function buildMcpCatalog(customPath?: string): Promise<McpCatalog> {
  const started = Date.now();
  const loaded = await loadAndNormalizeMcpConfig(customPath);
  const findings: string[] = [];
  if (loaded.error) findings.push(`${loaded.path ?? '.mcp.json'} could not be read: ${loaded.error}`);

  const servers: McpServerCatalogEntry[] = loaded.servers.map((s) => {
    const sanitizedArgs = sanitizeCliArgs(s.rawArgs);
    s.rawArgs.forEach((arg, i) => {
      if (argHoldsCredential(arg, sanitizedArgs[i])) findings.push(`${s.id}: argument ${i + 1} holds a credential; write \${NAME} and set NAME in the environment`);
    });
    for (const [k, v] of Object.entries(s.rawEnv)) if (isLiteralSecret(k, v)) findings.push(`${s.id}: env ${k} holds a credential; write \${NAME} and set NAME in the environment`);
    for (const [k, v] of Object.entries(s.rawHeaders)) if (isLiteralSecret(k, v)) findings.push(`${s.id}: header ${k} holds a credential; write \${NAME} and set NAME in the environment`);
    if (s.problem) findings.push(`${s.id}: ${s.problem}`);

    const endpoint = sanitizeEndpoint(s.transport === 'stdio' ? [s.command ?? '', ...sanitizedArgs].join(' ').trim() : (s.url ?? ''));
    return {
      serverName: s.id,
      status: s.disabled ? 'DISABLED' : s.problem ? 'OFFLINE' : 'CONFIGURED_UNCONNECTED',
      transport: s.transport,
      endpoint,
      toolCount: 0,
      tools: [],
      errorMessage: s.problem,
      lastChecked: new Date().toISOString(),
    };
  });

  return {
    status: loaded.error ? 'ERROR' : findings.length > 0 ? 'PARTIAL_ERROR' : 'SUCCESS',
    timestamp: new Date().toISOString(),
    totalServersConfigured: loaded.totalRawServersCount,
    totalServersQueried: servers.length,
    onlineServersCount: 0,
    totalToolsAvailable: 0,
    cached: false,
    latencyMs: Date.now() - started,
    servers,
    error: loaded.error,
    path: loaded.path,
    findings,
  };
}
