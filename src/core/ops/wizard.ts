/**
 * Interactive / Programmatic Profile Setup Wizard (`ui:wizard`).
 *
 * Generates and validates `agentp.profile.json`, verifies brick parity in strict mode,
 * and probes local Ollama models (e.g. `gemma4:12b`, `qwen3:8b`) over capability-scoped fetch.
 */
import { writeFileSync } from 'node:fs';
import {
  AgentpProfileSchema,
  DEFAULT_LEGO_KITS,
  type AgentpProfile,
  type LegoKitName,
} from '../kernel/kits.js';
import { composeKernel } from '../kernel/bricks/index.js';

export interface WizardBuildProfileInput {
  activeKit: LegoKitName;
  extraBricks?: string[];
  brickConfigs?: Record<string, Record<string, unknown>>;
}

export interface OllamaCheckResult {
  reachable: boolean;
  baseUrl: string;
  installedModels: string[];
  missingModels: string[];
  error?: string;
}

const KIT_DESCRIPTIONS: Record<LegoKitName, string> = {
  'lean-colab': 'Lean Colab Dual-SLM footprint (~40% smaller): zero unused media, bot, or Postgres overhead',
  'local-powerstation': 'Full local Windows/macOS/Linux workstation with voice, egress proxy, MCP server, and chat adapters',
  distributed: 'Multi-tenant / distributed deployment with DPoP identity, Postgres 16 RLS, ACP ledger, and remote Ed25519 workers',
};

/**
 * Builds a validated `agentp.profile.json` object and verifies Phase 1 brick parity in strict mode.
 */
export function buildValidatedProfile(input: WizardBuildProfileInput): {
  profile: AgentpProfile;
  registeredCount: number;
} {
  const kits: AgentpProfile['kits'] = {
    'lean-colab': { description: KIT_DESCRIPTIONS['lean-colab'], bricks: [...DEFAULT_LEGO_KITS['lean-colab']] },
    'local-powerstation': {
      description: KIT_DESCRIPTIONS['local-powerstation'],
      bricks: [...DEFAULT_LEGO_KITS['local-powerstation']],
    },
    distributed: { description: KIT_DESCRIPTIONS.distributed, bricks: [...DEFAULT_LEGO_KITS.distributed] },
  };

  if (input.extraBricks?.length) {
    kits[input.activeKit].bricks = [...new Set([...kits[input.activeKit].bricks, ...input.extraBricks])];
  }

  const profile = AgentpProfileSchema.parse({
    version: 1,
    activeKit: input.activeKit,
    kits,
    brickConfigs: input.brickConfigs ?? {},
  });

  // Enforce Phase 1 strict brick parity across the selected kit
  const { registered } = composeKernel(profile.kits[profile.activeKit].bricks, { strict: true });
  return { profile, registeredCount: registered.length };
}

export function writeValidatedProfile(profilePath: string, profile: AgentpProfile): void {
  const checked = AgentpProfileSchema.parse(profile);
  writeFileSync(profilePath, JSON.stringify(checked, null, 2) + '\n', 'utf8');
}

export async function checkLocalOllama(options: {
  baseUrl?: string;
  requiredModels?: string[];
  fetch?: typeof globalThis.fetch;
} = {}): Promise<OllamaCheckResult> {
  const baseUrl = (options.baseUrl ?? process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434').replace(/\/$/, '');
  const requiredModels = options.requiredModels ?? ['gemma4:12b', 'qwen3:8b'];
  const httpFetch = options.fetch ?? globalThis.fetch;

  try {
    const res = await httpFetch(`${baseUrl}/api/tags`, { method: 'GET' });
    if (!res.ok) {
      return {
        reachable: false,
        baseUrl,
        installedModels: [],
        missingModels: requiredModels,
        error: `Ollama answered HTTP ${res.status}`,
      };
    }
    const body = (await res.json()) as { models?: Array<{ name?: string }> };
    const installed = (body.models ?? []).map((m) => String(m.name ?? '')).filter(Boolean);
    const missing = requiredModels.filter((req) => !installed.some((name) => name === req || name.startsWith(`${req}:`)));
    return { reachable: true, baseUrl, installedModels: installed, missingModels: missing };
  } catch (err: any) {
    return {
      reachable: false,
      baseUrl,
      installedModels: [],
      missingModels: requiredModels,
      error: err?.message ?? String(err),
    };
  }
}
