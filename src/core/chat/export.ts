/** A conversation as a file a person can keep: Markdown to read, JSON to process. */
import type { ChatMessage, Conversation } from './store.js';

export type ExportFormat = 'markdown' | 'json';

export const isExportFormat = (value: unknown): value is ExportFormat => value === 'markdown' || value === 'json';

const iso = (ms: number): string => new Date(ms).toISOString();

const speaker = (m: ChatMessage): string => (m.role === 'user' ? (m.author ?? 'You') : 'Assistant');

/** The shown branch as Markdown: a heading, then each message under who wrote it. Unfinished answers are marked. */
export function conversationToMarkdown(conversation: Conversation, messages: readonly ChatMessage[]): string {
  const lines = [`# ${conversation.title}`, '', `_${conversation.channel === 'web' ? 'Web chat' : `${conversation.channel} chat`}, started ${iso(conversation.createdAt)}, exported ${iso(Date.now())}_`, ''];
  for (const m of messages) {
    const note = m.status === 'pending' ? ' _(still being written)_' : m.status === 'interrupted' ? ' _(interrupted)_' : m.status === 'error' ? ' _(failed)_' : '';
    lines.push(`## ${speaker(m)} · ${iso(m.createdAt)}${note}`, '', m.markdown || m.content || '_(empty)_', '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

/** `all` adds every message of every branch, each with its `parentId`, so the whole tree can be rebuilt; otherwise just the branch shown. */
export function conversationToJson(conversation: Conversation, messages: readonly ChatMessage[], all: boolean): string {
  return `${JSON.stringify({ exportedAt: iso(Date.now()), scope: all ? 'all-branches' : 'active-branch', conversation, messages }, null, 2)}\n`;
}

/** A file name from a title: letters, digits and dashes only, so it is safe in a header and on any file system. */
export function exportFileName(title: string, format: ExportFormat): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'chat';
  return `${slug}.${format === 'markdown' ? 'md' : 'json'}`;
}
