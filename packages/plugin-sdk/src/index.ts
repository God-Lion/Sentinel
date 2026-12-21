/**
 * @agentp/plugin-sdk — Semver-frozen Plugin ABI (types + JSON schema + manifest validator only).
 * Zero runtime dependencies; never imports from `src/core/*`.
 */

export const PLUGIN_SDK_ABI_VERSION = '1.0.0' as const;

export interface PluginCapabilities {
  egressHosts?: string[];
  allowLoopback?: boolean;
  workspaceGlobs?: string[];
  kvQuotaBytes?: number;
}

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  abiVersion: string;
  description?: string;
  timeoutMs?: number;
  capabilities: PluginCapabilities;
}

export interface PluginKvClient {
  get(namespace: string, key: string): Promise<unknown>;
  set(namespace: string, key: string, value: unknown): Promise<void>;
  delete(namespace: string, key: string): Promise<void>;
}

export interface PluginFetchResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  text: string;
}

export interface PluginRuntimeApi {
  kv: PluginKvClient;
  fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<PluginFetchResponse>;
}

export interface PluginValidationResult {
  valid: boolean;
  errors: string[];
  manifest?: PluginManifest;
}

export const PLUGIN_MANIFEST_JSON_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'AgentpPluginManifest',
  type: 'object',
  required: ['id', 'name', 'version', 'abiVersion', 'capabilities'],
  additionalProperties: false,
  properties: {
    id: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{1,63}$' },
    name: { type: 'string', minLength: 1, maxLength: 120 },
    version: { type: 'string', pattern: '^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$' },
    abiVersion: { type: 'string', const: PLUGIN_SDK_ABI_VERSION },
    description: { type: 'string', maxLength: 500 },
    timeoutMs: { type: 'integer', minimum: 100, maximum: 60000 },
    capabilities: {
      type: 'object',
      additionalProperties: false,
      properties: {
        egressHosts: { type: 'array', items: { type: 'string', minLength: 1 } },
        allowLoopback: { type: 'boolean' },
        workspaceGlobs: { type: 'array', items: { type: 'string', minLength: 1 } },
        kvQuotaBytes: { type: 'integer', minimum: 1024, maximum: 10485760 },
      },
    },
  },
} as const;

const ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function validatePluginManifest(raw: unknown): PluginValidationResult {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { valid: false, errors: ['Manifest must be a JSON object'] };
  }
  const m = raw as Record<string, unknown>;
  if (typeof m.id !== 'string' || !ID_RE.test(m.id)) {
    errors.push('id must match ^[a-z0-9][a-z0-9._-]{1,63}$');
  }
  if (typeof m.name !== 'string' || m.name.trim().length === 0) {
    errors.push('name must be a non-empty string');
  }
  if (typeof m.version !== 'string' || !SEMVER_RE.test(m.version)) {
    errors.push('version must be a valid semver string');
  }
  if (m.abiVersion !== PLUGIN_SDK_ABI_VERSION) {
    errors.push(`abiVersion must be "${PLUGIN_SDK_ABI_VERSION}"`);
  }
  if (m.timeoutMs !== undefined && (typeof m.timeoutMs !== 'number' || !Number.isInteger(m.timeoutMs) || m.timeoutMs < 100 || m.timeoutMs > 60_000)) {
    errors.push('timeoutMs must be an integer between 100 and 60000');
  }
  if (!m.capabilities || typeof m.capabilities !== 'object' || Array.isArray(m.capabilities)) {
    errors.push('capabilities must be an object');
  } else {
    const caps = m.capabilities as Record<string, unknown>;
    if (caps.egressHosts !== undefined && (!Array.isArray(caps.egressHosts) || caps.egressHosts.some((h) => typeof h !== 'string' || !h.trim()))) {
      errors.push('capabilities.egressHosts must be an array of non-empty strings');
    }
    if (caps.workspaceGlobs !== undefined && (!Array.isArray(caps.workspaceGlobs) || caps.workspaceGlobs.some((g) => typeof g !== 'string' || !g.trim()))) {
      errors.push('capabilities.workspaceGlobs must be an array of non-empty strings');
    }
    if (caps.kvQuotaBytes !== undefined && (typeof caps.kvQuotaBytes !== 'number' || !Number.isInteger(caps.kvQuotaBytes) || caps.kvQuotaBytes < 1024)) {
      errors.push('capabilities.kvQuotaBytes must be an integer >= 1024');
    }
  }

  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, errors: [], manifest: m as unknown as PluginManifest };
}
