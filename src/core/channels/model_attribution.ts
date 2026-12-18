/**
 * Lightweight, zero-dependency store for the most recent local SLM model attribution per chat thread.
 * Allows `/api/chat/ws` and grounded "which model answered?" queries to report real telemetry
 * without pulling the full reply/escalation pipeline into lightweight modules.
 */
export interface ModelAttributionRecord {
  model: string;
  provider: 'primary' | 'secondary';
  lane: 'decision' | 'agent' | 'background';
  latencyMs: number;
  at: number;
}

const lastAttributionByKey = new Map<string, ModelAttributionRecord>();
let lastAttributionGlobal: ModelAttributionRecord | undefined;

export function recordModelAttribution(record: ModelAttributionRecord, threadKey?: string): void {
  lastAttributionGlobal = record;
  if (threadKey) {
    lastAttributionByKey.set(threadKey, record);
    if (lastAttributionByKey.size > 100) {
      const oldest = lastAttributionByKey.keys().next().value;
      if (oldest !== undefined) lastAttributionByKey.delete(oldest);
    }
  }
}

export function getLastModelAttribution(threadKey?: string): ModelAttributionRecord | undefined {
  return (threadKey ? lastAttributionByKey.get(threadKey) : undefined) ?? lastAttributionGlobal;
}

export function resetModelAttributionForTesting(): void {
  lastAttributionByKey.clear();
  lastAttributionGlobal = undefined;
}
