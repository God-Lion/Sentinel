/**
 * Builds the `WorkflowHost` an application runs on: wires the engine to this project's runtime (sandboxed workspace,
 * change journal, zero-standing-privilege sessions, telemetry, SLA guardrails, Mnemory artifacts) and to the
 * engineering capabilities in `engineering.ts`. Tests and other embedders can pass their own host to the engine.
 */
import * as path from 'path';
import { telemetryPipeline } from '../telemetry/event_stream.js';
import { getUsageMeter } from '../telemetry/usage_meter.js';
import { SlaGuardrailPlugin } from '../personas/sla_guardrail.js';
import { NO_PERSONAS, type PersonaRegistry } from '../personas/registry.js';
import { mnemoryClient } from '../memory/mnemory/client.js';
import {
  setWorkspaceRoot,
  setRepoPath,
  getWorkspaceRoot,
  createSession,
  revokeCredentials,
} from '../runtime/tools.js';
import { getRunScope } from '../runtime/run_scope.js';
import { beginWorkspaceJournal, endWorkspaceJournal, type WorkspaceJournal } from '../runtime/workspace_journal.js';
import { describeWorkspace, resolveTargetDirectory } from '../runtime/workspace_brief.js';
import { autoVerifyEnabled, detectVerificationCommands } from '../runtime/verification.js';
import type { JournalHandle, WorkflowHost } from '../pipelines/engine.js';
import { engineeringOperations, implementAction, qualityGateAction, verifyAction } from './engineering.js';
import { handoffSchemas } from './handoffs.js';
import { memoryOperations } from './memory_ops.js';
import { reviewOperations } from './review.js';
import { improvementOperations } from '../improvement/operations.js';
import { assistantOperations } from '../assistant/operations.js';

const raw = new WeakMap<JournalHandle, WorkspaceJournal>();

/** Exposes the runtime journal with workspace-relative paths. */
function journalHandle(journal: WorkspaceJournal): JournalHandle {
  const relative = (abs: string) => path.relative(getWorkspaceRoot(), abs).split(path.sep).join('/');
  const handle: JournalHandle = {
    get size() {
      return journal.size;
    },
    get untracked() {
      return journal.untracked;
    },
    changedPaths: async () => (await journal.changedPaths()).map(relative),
    rollback: async () => {
      await journal.rollback();
    },
  };
  raw.set(handle, journal);
  return handle;
}

/** Static list of built-in workflow operation names (avoids constructing a full `WorkflowHost` just to inspect keys). */
export const WORKFLOW_OPERATION_NAMES: readonly string[] = Object.freeze(
  Object.keys({ ...engineeringOperations, ...memoryOperations, ...reviewOperations, ...improvementOperations, ...assistantOperations })
);

/** What an application may swap on the standard host: the actions and operations its workflows name. */
export type HostOverrides = Partial<Pick<WorkflowHost, 'actions' | 'operations' | 'schemas'>>;

/**
 * The standard host. Actions, operations (engineering and memory) and schemas default to the shared ones; `overrides`
 * replaces them. `personas` are the application's: the ones its workflows' `sla` steps check metrics against.
 */
export function createWorkflowHost(overrides: HostOverrides = {}, personas: PersonaRegistry = NO_PERSONAS): WorkflowHost {
  return {
    workspace: {
      bind(root) {
        setWorkspaceRoot(root);
        setRepoPath(root);
      },
      root: getWorkspaceRoot,
      brief: (targetDirectory) => describeWorkspace(getWorkspaceRoot(), targetDirectory),
      resolveTarget: (targetDirectory) => resolveTargetDirectory(getWorkspaceRoot(), targetDirectory),
    },
    cancelled: () => getRunScope()?.signal?.aborted === true,
    journal: {
      begin: () => journalHandle(beginWorkspaceJournal()),
      end(handle) {
        const journal = raw.get(handle);
        if (journal) endWorkspaceJournal(journal);
      },
    },
    session: {
      create: (session) => createSession(session),
      revoke: (session) => revokeCredentials(session),
    },
    telemetry: {
      record: (event) => telemetryPipeline.recordEvent(event as any),
      archive: (record) => telemetryPipeline.archiveAuditRecord(record as any),
    },
    sla: {
      verify: (persona, metrics) => SlaGuardrailPlugin.verifyCompliance(personas, persona, metrics),
    },
    verification: {
      enabled: () => autoVerifyEnabled(),
      detect: (root, subDirectory) => detectVerificationCommands(root, subDirectory, process.env, getRunScope()?.unattended === true),
    },
    usage: {
      begin() {
        const usage = getUsageMeter();
        const baseline = usage.snapshot();
        return () => usage.since(baseline).totalTokens;
      },
    },
    artifacts: {
      store: (doc) =>
        mnemoryClient.storeArtifact({
          artifactId: doc.id,
          title: doc.title,
          content: doc.content,
          tags: doc.tags,
          agentId: doc.agent,
          changeSummary: doc.summary,
          taskId: getRunScope()?.initiativeId,
        }),
    },
    schemas: overrides.schemas ?? handoffSchemas,
    // Pluggable actions loaded from profile / overrides
    actions: {
      implement: implementAction,
      verify: verifyAction,
      quality_gate: qualityGateAction,
      ...overrides.actions,
    },
    operations: overrides.operations ?? { ...engineeringOperations, ...memoryOperations, ...reviewOperations, ...improvementOperations, ...assistantOperations },
  };
}
