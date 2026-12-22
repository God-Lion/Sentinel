export interface ReadCursor {
  nextOffset: number;
  totalBytes: number;
  endLine?: number;
  totalLines?: number;
}

export interface CachedReadDigest {
  readonly filePath: string;
  readonly offset: number;
  readonly contentHash: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly totalBytes: number;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly totalLines?: number;
  readonly headPreview: string;
  readonly tailPreview: string;
  readonly recordedAt: number;
}

export interface ToolLoopEntry {
  toolName: string;
  argsHash: string;
  outputHash: string;
}

export interface CachedToolOutcome {
  toolName: string;
  argsHash: string;
  outputHash: string;
  output: unknown;
  recordedAt: number;
}

export interface ValidationFailureBreakerResult {
  tripped: boolean;
  count: number;
  limit: number;
  failoverRecommended: boolean;
  message: string;
}

export function formatValidationBreakerWarning(toolName: string, count: number): string {
  return (
    `VALIDATION CIRCUIT BREAKER: '${toolName}' failed schema validation ${count} times in this run. ` +
    `Stop retrying malformed tool calls and fail over to secondary SLM (qwen3:8b) or call escalate_to_frontier.`
  );
}

export function formatValidationFailurePrompt(toolName: string, next: number, max: number, summary: string, tripped: boolean): string {
  return tripped
    ? `VALIDATION CIRCUIT BREAKER (${next}/${max} malformed '${toolName}' calls): ${summary}. Fail over to secondary SLM (qwen3:8b) or escalate_to_frontier instead of retrying truncated JSON.`
    : `Tool '${toolName}' argument validation failed (${next}/${max}): ${summary}. Fix the schema and emit required keys first.`;
}
