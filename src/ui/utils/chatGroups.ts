import type { Conversation } from '../services/chatApi.js';

export interface ConversationGroup {
  label: string;
  conversations: Conversation[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

const startOfDay = (ms: number): number => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/**
 * The sidebar's sections, in the order a chat app shows them: pinned, then by how recently each was touched. The list arrives
 * pinned-first and newest-first, and that order is kept inside each section. Empty sections are left out.
 */
export function groupConversations(conversations: readonly Conversation[], now: number = Date.now()): ConversationGroup[] {
  const today = startOfDay(now);
  const sections: ConversationGroup[] = [
    { label: 'Pinned', conversations: [] },
    { label: 'Today', conversations: [] },
    { label: 'Yesterday', conversations: [] },
    { label: 'Previous 7 days', conversations: [] },
    { label: 'Previous 30 days', conversations: [] },
    { label: 'Older', conversations: [] },
  ];
  for (const c of conversations) {
    const index = c.pinned
      ? 0
      : c.updatedAt >= today
        ? 1
        : c.updatedAt >= today - DAY_MS
          ? 2
          : c.updatedAt >= today - 7 * DAY_MS
            ? 3
            : c.updatedAt >= today - 30 * DAY_MS
              ? 4
              : 5;
    sections[index].conversations.push(c);
  }
  return sections.filter((s) => s.conversations.length > 0);
}
