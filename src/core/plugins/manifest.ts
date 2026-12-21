/**
 * Runtime mirror of the frozen `@agentp/plugin-sdk` manifest ABI (`1.0.0`) for the core host.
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

export interface PluginValidationResult {
  valid: boolean;
  errors: string[];
  manifest?: PluginManifest;
}

const ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function isNonEmptyStringArray(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim().length > 0);
}

function validateCapabilities(rawCaps: unknown, errors: string[]): void {
  if (!rawCaps || typeof rawCaps !== 'object' || Array.isArray(rawCaps)) {
    errors.push('capabilities must be an object');
    return;
  }
  const caps = rawCaps as Record<string, unknown>;
  if (caps.egressHosts !== undefined && !isNonEmptyStringArray(caps.egressHosts)) {
    errors.push('capabilities.egressHosts must be an array of non-empty strings');
  }
  if (caps.workspaceGlobs !== undefined && !isNonEmptyStringArray(caps.workspaceGlobs)) {
    errors.push('capabilities.workspaceGlobs must be an array of non-empty strings');
  }
  if (
    caps.kvQuotaBytes !== undefined &&
    (typeof caps.kvQuotaBytes !== 'number' || !Number.isInteger(caps.kvQuotaBytes) || caps.kvQuotaBytes < 1024)
  ) {
    errors.push('capabilities.kvQuotaBytes must be an integer >= 1024');
  }
}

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
  if (
    m.timeoutMs !== undefined &&
    (typeof m.timeoutMs !== 'number' || !Number.isInteger(m.timeoutMs) || m.timeoutMs < 100 || m.timeoutMs > 60_000)
  ) {
    errors.push('timeoutMs must be an integer between 100 and 60000');
  }
  validateCapabilities(m.capabilities, errors);

  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, errors: [], manifest: m as unknown as PluginManifest };
}
