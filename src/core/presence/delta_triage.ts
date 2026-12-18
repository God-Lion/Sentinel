/**
 * Context-aware, read-only blast-radius triage for repository change deltas.
 *
 * Maps changed file paths against security/trust/governance/routing boundaries,
 * `profiles/registry.yaml` sensitivity flags, and (when present) `graphify-out/graph.json`
 * AST dependency hops — without invoking any LLM or creating board tasks.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { getA2ARuntime } from '../a2a/state.js';
import { calculateBlastRadius, type BlastRadiusAssessment } from '../tools/graphify/synapses.js';

export type DeltaRiskTier = 'low' | 'medium' | 'high' | 'critical';

export interface DeltaRiskBrief {
  riskTier: DeltaRiskTier;
  riskDomains: string[];
  sensitiveProfiles: string[];
  affectedNodeCount: number;
  sharedNodes: string[];
  reasons: string[];
  summary: string;
}

export interface DeltaTriageOptions {
  /** Test seam for injecting AST blast-radius results without a live graph.json. */
  blastRadius?: (files: string[], root: string) => Promise<Pick<BlastRadiusAssessment, 'riskTier' | 'affectedNodeCount' | 'sharedNodes'>>;
  /** Test seam for injecting sensitive profile IDs without loading profiles/registry.yaml. */
  sensitiveProfileIds?: readonly string[];
}

const TIER_RANK: Record<DeltaRiskTier, number> = { low: 0, medium: 1, high: 2, critical: 3 };
const maxTier = (a: DeltaRiskTier, b: DeltaRiskTier): DeltaRiskTier => (TIER_RANK[b] > TIER_RANK[a] ? b : a);

interface RiskRule {
  test: RegExp;
  domains: string[];
  tier: DeltaRiskTier;
  reason: string;
}

const RISK_RULES: readonly RiskRule[] = [
  {
    test: /(?:^|\/)(?:src\/core\/security\/|.*(?:authz|rbac|dpop|jwt|oauth|rls|credentials|policy_engine)[^/]*\.ts$)/i,
    domains: ['security', 'authz'],
    tier: 'high',
    reason: 'touches security / authorization boundaries',
  },
  {
    test: /(?:^|\/)(?:src\/core\/a2a\/(?:authz|trust|registry|router|dispatcher)|src\/core\/trust\/|profiles\/registry\.yaml|actuation\.yaml|change_policy\.ts)/i,
    domains: ['authz', 'trust'],
    tier: 'high',
    reason: 'touches A2A trust, routing registry, or change policy',
  },
  {
    test: /(?:^|\/)(?:src\/core\/execution\/|src\/core\/pipelines\/engine\.ts|src\/core\/runtime\/(?:worktree|sandbox|bash_sandbox))/i,
    domains: ['execution'],
    tier: 'medium',
    reason: 'modifies execution engine or sandbox runtime',
  },
  {
    test: /(?:^|\/)(?:src\/core\/channels\/(?:gateway|intake|intent_classifier|slm_dispatcher)|src\/core\/server\/api_auth)/i,
    domains: ['routing'],
    tier: 'medium',
    reason: 'modifies chat intake, intent routing, or API auth',
  },
  {
    test: /(?:^|\/)(?:deploy\/|scripts\/start\.mjs|Dockerfile|\.github\/workflows\/)/i,
    domains: ['deploy'],
    tier: 'medium',
    reason: 'modifies deployment or startup scripts',
  },
];

function resolveSensitiveProfiles(explicit?: readonly string[]): Set<string> {
  if (explicit) return new Set(explicit.map((id) => id.toLowerCase()));
  const out = new Set<string>();
  try {
    for (const entry of getA2ARuntime()?.registry?.()?.list?.() ?? []) {
      if (entry.access?.sensitive) out.add(entry.id.toLowerCase());
    }
  } catch {
    // Optional registry lookup
  }
  return out;
}

/** Formats a single compact line summarizing a delta's blast-radius risk. */
export function formatRiskBrief(brief: Omit<DeltaRiskBrief, 'summary'>): string {
  const tag = brief.riskDomains.length
    ? `${brief.riskTier.toUpperCase()}: ${brief.riskDomains.slice(0, 3).join(', ')}`
    : brief.riskTier.toUpperCase();
  const extras: string[] = [];
  if (brief.affectedNodeCount > 0) {
    extras.push(`${brief.affectedNodeCount} graph node(s)${brief.sharedNodes.length ? ` (shared: ${brief.sharedNodes.slice(0, 3).join(', ')})` : ''}`);
  }
  if (brief.sensitiveProfiles.length > 0) {
    extras.push(`sensitive profile(s): ${brief.sensitiveProfiles.slice(0, 3).join(', ')}`);
  }
  return extras.length ? `[${tag}] ${extras.join('; ')}` : `[${tag}]`;
}

/**
 * Computes a read-only blast-radius and policy risk brief for a set of changed repo paths.
 * Never invokes an LLM and never creates board tasks.
 */
export async function triageCodebaseDelta(
  root: string,
  changedFiles: readonly string[],
  options: DeltaTriageOptions = {}
): Promise<DeltaRiskBrief> {
  let riskTier: DeltaRiskTier = 'low';
  const domains = new Set<string>();
  const reasons = new Set<string>();
  const sensitiveProfiles = new Set<string>();
  const knownSensitive = resolveSensitiveProfiles(options.sensitiveProfileIds);

  for (const raw of changedFiles) {
    const norm = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    for (const rule of RISK_RULES) {
      if (rule.test.test(norm)) {
        riskTier = maxTier(riskTier, rule.tier);
        for (const d of rule.domains) domains.add(d);
        reasons.add(rule.reason);
      }
    }
    const profileMatch = /^(?:src\/)?profiles\/([a-z0-9_-]+)\//i.exec(norm);
    if (profileMatch) {
      const id = profileMatch[1].toLowerCase();
      if (knownSensitive.has(id)) {
        sensitiveProfiles.add(id);
        domains.add('governance');
        riskTier = maxTier(riskTier, 'high');
        reasons.add(`touches sensitive profile "${id}"`);
      }
    }
  }

  let affectedNodeCount = 0;
  let sharedNodes: string[] = [];
  const shouldCheckGraph = Boolean(options.blastRadius) || existsSync(join(root, 'graphify-out', 'graph.json'));
  if (shouldCheckGraph && changedFiles.length > 0) {
    try {
      const sample = changedFiles.slice(0, 12).map((f) => f.replace(/\\/g, '/'));
      const blast = options.blastRadius
        ? await options.blastRadius(sample, root)
        : await calculateBlastRadius(sample, { root, maxDepth: 2 });
      affectedNodeCount = blast.affectedNodeCount ?? 0;
      sharedNodes = (blast.sharedNodes ?? []).slice(0, 4);
      riskTier = maxTier(riskTier, blast.riskTier);
      if (sharedNodes.length > 0) {
        reasons.add(`shared graph junctions: ${sharedNodes.slice(0, 3).join(', ')}`);
      }
    } catch {
      // Graph enrichment is best-effort
    }
  }

  const base = {
    riskTier,
    riskDomains: [...domains].slice(0, 5),
    sensitiveProfiles: [...sensitiveProfiles].slice(0, 4),
    affectedNodeCount,
    sharedNodes,
    reasons: [...reasons].slice(0, 3),
  };
  return { ...base, summary: formatRiskBrief(base) };
}
