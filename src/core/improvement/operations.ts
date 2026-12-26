/**
 * The operations the `improver` profile's workflows call: `collect_run_evidence` (what a critic is shown about a team's
 * recent runs and one agent's prompt) and `submit_proposal` (hand the critic's answer to the improvement service, which
 * validates and keeps it for a person to review). Neither changes a profile.
 */
import type { OperationHandler } from '../pipelines/engine.js';
import { ServiceError } from '../server/initiative_service.js';
import { getImprovementService, type ImprovementService } from './service.js';
import { extractRecentCrashLogs } from './log_analyzer.js';
import { isProductionMode, type WriteProvenance } from '../security/provenance.js';

function autonomousProvenance(actor: string): WriteProvenance {
  return isProductionMode()
    ? { origin: 'autopilot', verified: false, actor }
    : { origin: 'internal_system', verified: true, actor };
}

/** `<profile>/<agent>`: the request's `targetDirectory` names what to improve. */
const TARGET = /^([a-z][a-z0-9-]{1,39})\/([a-z0-9][a-z0-9-]*)$/;

/** How much of the evidence is stored with a proposal so a reviewer can judge it. */
const EVIDENCE_KEPT_CHARS = 4000;

function serviceOrThrow(service: () => ImprovementService | undefined): ImprovementService {
  const found = service();
  if (!found) throw new ServiceError(503, 'Self-improvement is not available: this server has no profile directory to improve.');
  return found;
}

/** `<profile>/workflows/<workflow>`: the request's `targetDirectory` names a workflow's routing to improve. */
const WORKFLOW = /^([a-z][a-z0-9-]{1,39})\/workflows\/([a-z0-9][a-z0-9-]*)$/;

export function parseTarget(value: unknown): { profile: string; agent: string } {
  const match = TARGET.exec(String(value ?? '').trim());
  if (!match) throw new ServiceError(400, 'Name what to improve as targetDirectory "<profile>/<agent>", for example "my-team/software-engineer".');
  return { profile: match[1], agent: match[2] };
}

/** `<profile>/tools`: the request's `targetDirectory` asks for an engine tool, learning from that profile's runs. */
const TOOLS = /^([a-z][a-z0-9-]{1,39})\/tools$/;

export function parseToolsTarget(value: unknown): { profile: string } {
  const match = TOOLS.exec(String(value ?? '').trim());
  if (!match) throw new ServiceError(400, 'Name the profile whose runs to learn from as targetDirectory "<profile>/tools", for example "my-team/tools".');
  return { profile: match[1] };
}

export function parseWorkflowTarget(value: unknown): { profile: string; workflow: string } {
  const match = WORKFLOW.exec(String(value ?? '').trim());
  if (!match) throw new ServiceError(400, 'Name the routing to improve as targetDirectory "<profile>/workflows/<workflow>", for example "my-team/workflows/devlopement".');
  return { profile: match[1], workflow: match[2] };
}

/** `<profile>/server/routes/<name>` or `server/routes/<name>` or `engine/routes/<name>` */
const SERVER_ROUTE = /^([a-z][a-z0-9-]{1,39})\/server\/routes\/([a-z0-9_]+)$/;
const DIRECT_SERVER_ROUTE = /^(?:server|engine)\/routes\/([a-z0-9_]+)$/;

export function parseServerRouteTarget(value: unknown): { profile: string; name: string } {
  const str = String(value ?? '').trim();
  const directMatch = DIRECT_SERVER_ROUTE.exec(str);
  if (directMatch) return { profile: 'assistant', name: directMatch[1] };
  const match = SERVER_ROUTE.exec(str);
  if (!match) throw new ServiceError(400, 'Name server route target as "<profile>/server/routes/<name>" or "server/routes/<name>", for example "server/routes/analytics".');
  return { profile: match[1], name: match[2] };
}

/** `src/core/<path>` or `engine/core/<component>` */
const ENGINE_TARGET = /^engine\/core\/([a-z0-9_\/-]+)$/;
const DIRECT_CORE_PATH = /^(src\/core\/.+)$/;

export function parseEngineTarget(value: unknown): { profile: string; target: string } {
  const str = String(value ?? '').trim();
  const coreMatch = DIRECT_CORE_PATH.exec(str);
  if (coreMatch) return { profile: 'assistant', target: coreMatch[1] };
  const engineMatch = ENGINE_TARGET.exec(str);
  if (engineMatch) return { profile: 'assistant', target: `src/core/${engineMatch[1]}` };
  throw new ServiceError(400, 'Name engine upgrade target as "src/core/<path>" or "engine/core/<component>".');
}

export function createImprovementOperations(service: () => ImprovementService | undefined = getImprovementService): Record<string, OperationHandler> {
  return {
    /** `{ profile, agent, target, base, own, text, runs }`. Fails (400/404/409) when the target cannot be improved. */
    collect_run_evidence: (args: { target?: unknown }) => {
      const { profile, agent } = parseTarget(args.target);
      return serviceOrThrow(service).evidenceFor(profile, agent);
    },

    /** `{ submitted, status, id?, findings }`. `submitted` is false when the critic found nothing worth changing. */
    submit_proposal: (args: { profile?: unknown; agent?: unknown; reply?: unknown; evidence?: unknown }) => {
      const reply = (args.reply ?? {}) as { change?: unknown; newContent?: unknown; rationale?: unknown };
      if (reply.change !== true || typeof reply.newContent !== 'string' || !reply.newContent.trim()) {
        return { submitted: false, status: 'no_change', findings: [String(reply.rationale ?? 'The critic proposed no change.')] };
      }
      const evidence = (args.evidence ?? {}) as { text?: unknown; runs?: unknown };
      const proposal = serviceOrThrow(service).proposePrompt({
        profile: String(args.profile),
        target: `agents/${String(args.agent)}.md`,
        newContent: reply.newContent,
        rationale: String(reply.rationale ?? ''),
        evidence: { runs: evidence.runs, text: String(evidence.text ?? '').slice(0, EVIDENCE_KEPT_CHARS) },
      });
      return { submitted: proposal.status === 'pending', status: proposal.status, id: proposal.id, findings: proposal.findings };
    },

    /** `{ profile, workflow, target, block, own, text, runs }`. Fails (400/404/409) when the routing cannot be improved. */
    collect_routing_evidence: (args: { target?: unknown }) => {
      const { profile, workflow } = parseWorkflowTarget(args.target);
      return serviceOrThrow(service).routingEvidenceFor(profile, workflow);
    },

    /** `{ profile, text, runs, existing }`. Fails (400/404/409/503) when tools cannot be proposed for the profile. */
    collect_tool_evidence: (args: { target?: unknown }) => {
      const { profile } = parseToolsTarget(args.target);
      return serviceOrThrow(service).toolEvidenceFor(profile);
    },

    /** Like `submit_proposal`, for an engine tool: `{ submitted, status, id?, findings, applied? }`. */
    submit_tool_proposal: async (args: { profile?: unknown; reply?: unknown; evidence?: unknown; autoApply?: unknown; autoRestart?: unknown; skipQualityGate?: unknown }) => {
      const reply = (args.reply ?? {}) as { change?: unknown; name?: unknown; source?: unknown; test?: unknown; rationale?: unknown };
      if (reply.change !== true || typeof reply.name !== 'string' || typeof reply.source !== 'string' || typeof reply.test !== 'string' || !reply.source.trim()) {
        return { submitted: false, status: 'no_change', findings: [String(reply.rationale ?? 'The critic proposed no tool.')] };
      }
      const evidence = (args.evidence ?? {}) as { text?: unknown; runs?: unknown };
      const s = serviceOrThrow(service);
      const proposal = s.proposeTool({
        profile: String(args.profile),
        name: reply.name,
        source: reply.source,
        test: reply.test,
        rationale: String(reply.rationale ?? ''),
        evidence: { runs: evidence.runs, text: String(evidence.text ?? '').slice(0, EVIDENCE_KEPT_CHARS), tool: { name: reply.name, source: reply.source, test: reply.test } },
      });
      if (args.autoApply === true && proposal.status === 'pending') {
        const applied = await s.applyProposal(proposal.id, {
          decidedBy: 'autonomous-engine',
          note: 'Auto-applied via submit_tool_proposal',
          autoRestart: args.autoRestart === true,
          skipQualityGate: isProductionMode() ? false : args.skipQualityGate === true,
          provenance: autonomousProvenance('autonomous-engine'),
        });
        return { submitted: true, applied: applied.status === 'applied', status: applied.status, id: applied.id, findings: applied.findings };
      }
      return { submitted: proposal.status === 'pending', status: proposal.status, id: proposal.id, findings: proposal.findings };
    },

    /** Applies a proposal and runs the Quality Gate verification. `{ applied, status, id, findings }`. */
    apply_proposal: async (args: { id?: unknown; decidedBy?: unknown; note?: unknown; autoRestart?: unknown; skipQualityGate?: unknown }) => {
      const id = Number(args.id);
      if (!Number.isFinite(id)) throw new ServiceError(400, 'id must be a number');
      const decidedBy = typeof args.decidedBy === 'string' ? args.decidedBy : 'autonomous-engine';
      const proposal = await serviceOrThrow(service).applyProposal(id, {
        decidedBy,
        note: typeof args.note === 'string' ? args.note : 'Auto-applied by workflow',
        autoRestart: args.autoRestart === true,
        skipQualityGate: isProductionMode() ? false : args.skipQualityGate === true,
        provenance: autonomousProvenance(decidedBy),
      });
      return { applied: proposal.status === 'applied', status: proposal.status, id: proposal.id, findings: proposal.findings };
    },

    /** Like `submit_proposal`, for a routing block. */
    submit_routing_proposal: (args: { profile?: unknown; workflow?: unknown; reply?: unknown; evidence?: unknown }) => {
      const reply = (args.reply ?? {}) as { change?: unknown; routing?: unknown; rationale?: unknown };
      if (reply.change !== true || typeof reply.routing !== 'string' || !reply.routing.trim()) {
        return { submitted: false, status: 'no_change', findings: [String(reply.rationale ?? 'The critic proposed no change.')] };
      }
      const evidence = (args.evidence ?? {}) as { text?: unknown; runs?: unknown };
      const proposal = serviceOrThrow(service).proposeRouting({
        profile: String(args.profile),
        target: `workflows/${String(args.workflow)}/pipeline.yaml`,
        routing: reply.routing,
        rationale: String(reply.rationale ?? ''),
        evidence: { runs: evidence.runs, text: String(evidence.text ?? '').slice(0, EVIDENCE_KEPT_CHARS) },
      });
      return { submitted: proposal.status === 'pending', status: proposal.status, id: proposal.id, findings: proposal.findings };
    },

    /** Collects evidence for server route proposal: { profile, name, target, text, runs, existingRoutes } */
    collect_server_evidence: (args: { target?: unknown }) => {
      const { profile, name } = parseServerRouteTarget(args.target);
      const ev = serviceOrThrow(service).serverEvidenceFor(profile);
      return { ...ev, name, target: `src/core/server/routes/${name}.ts` };
    },

    /** Submits a server route proposal and optionally auto-applies with Quality Gate */
    submit_server_route_proposal: async (args: { profile?: unknown; target?: unknown; reply?: unknown; evidence?: unknown; autoApply?: unknown; autoRestart?: unknown; skipQualityGate?: unknown }) => {
      const reply = (args.reply ?? {}) as { change?: unknown; name?: unknown; source?: unknown; test?: unknown; rationale?: unknown };
      const name = String(reply.name ?? '').trim() || (typeof args.target === 'string' ? args.target.split('/').pop()?.replace(/\.ts$/, '') : '');
      if (reply.change !== true || !name || typeof reply.source !== 'string' || typeof reply.test !== 'string' || !reply.source.trim()) {
        return { submitted: false, status: 'no_change', findings: [String(reply.rationale ?? 'The critic proposed no server route.')] };
      }
      const evidence = (args.evidence ?? {}) as { text?: unknown; runs?: unknown };
      const s = serviceOrThrow(service);
      const proposal = s.proposeServerRoute({
        profile: String(args.profile ?? 'assistant'),
        name,
        source: reply.source,
        test: reply.test,
        rationale: String(reply.rationale ?? ''),
        evidence: { runs: evidence.runs, text: String(evidence.text ?? '').slice(0, EVIDENCE_KEPT_CHARS), route: { name, source: reply.source, test: reply.test } },
      });
      if (args.autoApply === true && proposal.status === 'pending') {
        const applied = await s.applyProposal(proposal.id, {
          decidedBy: 'autonomous-engine',
          note: 'Auto-applied via submit_server_route_proposal',
          autoRestart: args.autoRestart === true,
          skipQualityGate: isProductionMode() ? false : args.skipQualityGate === true,
          provenance: autonomousProvenance('autonomous-engine'),
        });
        return { submitted: true, applied: applied.status === 'applied', status: applied.status, id: applied.id, findings: applied.findings };
      }
      return { submitted: proposal.status === 'pending', status: proposal.status, id: proposal.id, findings: proposal.findings };
    },

    /** Collects evidence for engine upgrade: { profile, target, text, runs, currentContent } */
    collect_engine_evidence: (args: { target?: unknown }) => {
      const { profile, target } = parseEngineTarget(args.target);
      return serviceOrThrow(service).engineEvidenceFor(profile, target);
    },

    /** Submits an engine upgrade proposal and optionally auto-applies with Quality Gate */
    submit_engine_upgrade_proposal: async (args: { profile?: unknown; target?: unknown; reply?: unknown; evidence?: unknown; autoApply?: unknown; autoRestart?: unknown; skipQualityGate?: unknown }) => {
      const reply = (args.reply ?? {}) as { change?: unknown; target?: unknown; source?: unknown; test?: unknown; rationale?: unknown };
      const target = String(reply.target ?? args.target ?? '').trim();
      if (reply.change !== true || !target || typeof reply.source !== 'string' || !reply.source.trim()) {
        return { submitted: false, status: 'no_change', findings: [String(reply.rationale ?? 'The critic proposed no engine upgrade.')] };
      }
      const evidence = (args.evidence ?? {}) as { text?: unknown; runs?: unknown };
      const s = serviceOrThrow(service);
      const proposal = s.proposeEngineUpgrade({
        profile: String(args.profile ?? 'assistant'),
        target,
        source: reply.source,
        test: typeof reply.test === 'string' ? reply.test : undefined,
        rationale: String(reply.rationale ?? ''),
        evidence: { runs: evidence.runs, text: String(evidence.text ?? '').slice(0, EVIDENCE_KEPT_CHARS), engineUpgrade: { target, source: reply.source, test: reply.test } },
      });
      if (args.autoApply === true && proposal.status === 'pending') {
        const applied = await s.applyProposal(proposal.id, {
          decidedBy: 'autonomous-engine',
          note: 'Auto-applied via submit_engine_upgrade_proposal',
          autoRestart: args.autoRestart === true,
          skipQualityGate: isProductionMode() ? false : args.skipQualityGate === true,
          provenance: autonomousProvenance('autonomous-engine'),
        });
        return { submitted: true, applied: applied.status === 'applied', status: applied.status, id: applied.id, findings: applied.findings };
      }
      return { submitted: proposal.status === 'pending', status: proposal.status, id: proposal.id, findings: proposal.findings };
    },

    /** Reads recent error logs and crash diagnostics from logs/: { logFile, errorMessages, stackTrace, summary, rawSnippet } */
    read_recent_logs: (args: { limit?: unknown; runId?: unknown }) => {
      const limit = typeof args.limit === 'number' ? args.limit : 100;
      const runId = typeof args.runId === 'string' ? args.runId : undefined;
      return extractRecentCrashLogs({ maxLines: limit, runId });
    },
  };
}

export const improvementOperations = createImprovementOperations();
