/**
 * Task formatting and initiative confirmation helpers.
 */
import type { BoardTask } from '../board/types.js';
import type { MnemoryArtifact } from '../memory/mnemory/types.js';
import { getEntity } from '../entity/index.js';

/** Formats a structured cognitive summary of a specific board task */
export function formatTaskSummary(task: BoardTask, artifacts?: MnemoryArtifact[]): string {
  const statusEmoji =
    task.status === 'done'
      ? '✅'
      : task.status === 'failed'
        ? '❌'
        : task.status === 'running'
          ? '⏳'
          : task.status === 'awaiting_approval'
            ? '⏸️'
            : '📋';

  const lines = [
    `${statusEmoji} *Task Summary: \`${task.id}\`* — **${task.title}**`,
    '',
    `• **Status**: \`${task.status.toUpperCase()}\``,
    task.assignee ? `• **Assignee**: ${task.assignee.kind === 'agent' ? task.assignee.agentId : 'Team'}` : '',
    task.note ? `• **Outcome / Note**: ${task.note}` : '',
    task.result?.summary ? `• **Summary**: ${task.result.summary}` : '',
    task.result?.qualityGate
      ? `• **Quality Gate**: ${task.result.qualityGate.passed ? 'PASSED' : 'FAILED'}${task.result.qualityGate.remediationSummary ? ` — ${task.result.qualityGate.remediationSummary}` : task.result.qualityGate.reviewNotes?.length ? ` — ${task.result.qualityGate.reviewNotes.join('; ')}` : ''}`
      : '',
    task.result?.mutatedFiles && task.result.mutatedFiles.length > 0
      ? `• **Mutated Files (${task.result.mutatedFiles.length})**: ${task.result.mutatedFiles.join(', ')}`
      : '',
    task.artifactIds && task.artifactIds.length > 0
      ? `• **Artifacts**: ${task.artifactIds.join(', ')}`
      : '',
    task.totalTokens
      ? `• **Usage**: ${task.totalTokens.toLocaleString()} tokens ($${(task.costUsd || 0).toFixed(4)})`
      : '',
    task.finishedAt ? `• **Finished At**: ${task.finishedAt}` : '',
  ].filter(Boolean);

  if (artifacts && artifacts.length > 0) {
    lines.push('', '• **Mnemory Artifacts Recorded:**');
    for (const art of artifacts) {
      lines.push(`  - \`${art.artifactId}\` — *${art.title}*: ${art.content.slice(0, 160).replace(/\s+/g, ' ')}...`);
    }
  }

  if (task.result?.steps && task.result.steps.length > 0) {
    lines.push('', '• **Execution Steps:**');
    for (const step of task.result.steps) {
      lines.push(`  - [${step.status.toUpperCase()}] ${step.name}${step.outputSummary ? `: ${step.outputSummary}` : ''}`);
    }
  }

  return lines.join('\n');
}

/** First-person confirmation for queued initiatives */
export function formatInitiativeConfirmation(taskId: string, title: string): { text: string; markdown: string } {
  const entity = getEntity();
  const vitals = entity.getVitals();
  const running = vitals.currentFocus;

  let text: string;
  if (running && running.taskId !== taskId) {
    text = `Created task "${title}" [${taskId}]: I am currently focusing on "${running.title}", so I have placed this into my active planning queue.`;
  } else {
    text = `Created task "${title}" [${taskId}]: I have received your request and queued it for execution.`;
  }

  const md = `📋 *Personal Assistant Task Queued — Cognitive Reflex Initialized*\n\n${text}\n\n• *Task ID*: \`${taskId}\`\n• *Profile*: \`assistant\`\n• *State*: \`${vitals.state}\``;

  return { text, markdown: md };
}
