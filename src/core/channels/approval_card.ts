/**
 * The message that asks a person to sign off a run: what it is, who signs, roughly what it costs, and Approve and Reject buttons on the
 * channels that draw them. Every channel also gets the words (`/approve <id>`), because not every one has buttons.
 */
import type { OutboundMessage } from './types.js';

export interface ApprovalBrief {
  initiativeId: string;
  title: string;
  summary: string;
  impact?: 'low' | 'medium' | 'high' | 'critical';
  approverRole?: string;
  estimatedTokenCost?: number;
  mutatedFiles?: string[];
  allowRevision?: boolean;
}

function formatMutatedFiles(files?: string[]): string {
  if (!files?.length) return '';
  const shown = files.slice(0, 5).join(', ');
  const more = files.length > 5 ? ` (+${files.length - 5} more)` : '';
  return `\nFiles changed: ${shown}${more}`;
}

export function approvalMessage(brief: ApprovalBrief): OutboundMessage {
  const estimatedCostUsd = brief.estimatedTokenCost ? `~$${((brief.estimatedTokenCost / 1000) * 0.003).toFixed(3)} USD` : 'Nominal (<$0.01)';
  const filesNote = formatMutatedFiles(brief.mutatedFiles);
  const actions: Array<{ id: string; label: string; style: 'primary' | 'danger' | 'default'; initiativeId: string }> = [
    { id: 'approve', label: 'Approve & Execute', style: 'primary', initiativeId: brief.initiativeId },
    { id: 'reject', label: 'Reject Request', style: 'danger', initiativeId: brief.initiativeId },
  ];
  if (brief.allowRevision !== false) {
    actions.push({ id: 'revise', label: 'Request Revision', style: 'default', initiativeId: brief.initiativeId });
  }

  const card = {
    initiativeId: brief.initiativeId,
    title: brief.title,
    summary: `${brief.summary}${filesNote}`,
    impact: brief.impact ?? 'high',
    approverRole: brief.approverRole ?? 'Human Reviewer',
    budgetImpact: estimatedCostUsd,
    ...(brief.mutatedFiles?.length && { mutatedFiles: brief.mutatedFiles }),
    actions,
  };

  const reviseHint = brief.allowRevision !== false ? ` or /revise ${brief.initiativeId} <notes>` : '';
  const text = `🛡️ Approval Required: ${brief.title}
${brief.summary}${filesNote}
Sign-off role: ${card.approverRole} | Budget impact: ${card.budgetImpact}
Reply /approve ${brief.initiativeId}, /reject ${brief.initiativeId}${reviseHint}`;
  const markdown = `🛡️ *Governance Sign-Off Required*
*${brief.title}*
${brief.summary}${filesNote ? `\n• *Files*: \`${brief.mutatedFiles!.slice(0, 5).join(', ')}\`${brief.mutatedFiles!.length > 5 ? ` (+${brief.mutatedFiles!.length - 5} more)` : ''}` : ''}

• *Sign-off Role*: \`${card.approverRole}\`
• *Budget Impact*: \`${card.budgetImpact}\`

Click below or reply \`/approve ${brief.initiativeId}\`, \`/reject ${brief.initiativeId}\`${brief.allowRevision !== false ? `, or \`/revise ${brief.initiativeId} <notes>\`` : ''}.`;

  return { text, markdown, card };
}
