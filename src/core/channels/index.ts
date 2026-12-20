/**
 * Multi-channel messaging gateway module.
 *
 * Connects external messaging platforms (WhatsApp, Telegram, Slack, Discord, Webhooks)
 * to the enterprise multi-agent governance pipeline.
 */
export * from './types.js';
export * from './normalizer.js';
export * from './intent_classifier.js';
export * from './auth.js';
export * from './adapters/index.js';
export * from './gateway.js';
export * from './slm_dispatcher.js';
export * from './intake_store.js';
export * from './intake_enrichment.js';
export { formatDraftPreview, parseDraftAction, type DraftAction } from './intake_actions.js';
export {
  clearThreadTasks,
  findDuplicateBoardTask,
  handleExecutionRequest,
  parseExecutionRequest,
  rememberThreadTask,
  taskFingerprint,
  type ExecutionRequest,
} from './execution_commands.js';
export {
  buildMemorySynthesisBrief,
  isCodebaseContinuation,
  isCodebaseUpdateQuery,
  isCommitCompareOrExplainQuery,
  isGraphifyQuery,
  isMemorySynthesisQuery,
  readCodebaseUpdateBrief,
  readCommitCompareBrief,
  readGraphifyStatsBrief,
  type CodebaseUpdateBrief,
  type CommitCompareBrief,
  type GraphifyStatsBrief,
  type MemorySynthesisBrief,
} from './repo_delta_reader.js';
export {
  applyReplyFooter,
  handleReplyFooterCommand,
  handleSessionExportRequest,
  isAuthorshipQuery,
  isBacklogBriefingQuery,
  isSessionExportRequest,
  isTaskOutcomeQuery,
  parseReplyFooterCommand,
  readBacklogBrief,
  readRepoAuthorshipBrief,
  readTaskOutcomeBrief,
  type ReplyFooterCommand,
} from './grounded_answers.js';
export * from './intake_context.js';
export * from './intake_assessment.js';
export * from './intake.js';
export * from './ingress_admission.js';
export * from './idempotency.js';
export * from './reply_shaper.js';
