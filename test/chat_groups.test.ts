import { describe, it, expect } from 'vitest';
import { groupConversations } from '../src/ui/utils/chatGroups.js';
import type { Conversation } from '../src/core/chat/store.js';

const DAY = 24 * 60 * 60 * 1000;
const noon = new Date(2026, 9, 7, 12, 0, 0).getTime();

const chat = (title: string, ageMs: number, pinned = false): Conversation => ({
  id: title,
  userId: 'web-user',
  title,
  titleEdited: false,
  pinned,
  archived: false,
  createdAt: noon - ageMs,
  updatedAt: noon - ageMs,
  messageCount: 2,
});

describe('groupConversations', () => {
  it('sections the sidebar like a chat app and drops empty sections', () => {
    const groups = groupConversations(
      [chat('pinned old', 40 * DAY, true), chat('now', 60_000), chat('yesterday', DAY), chat('last week', 4 * DAY), chat('last month', 20 * DAY), chat('ancient', 90 * DAY)],
      noon,
    );
    expect(groups.map((g) => [g.label, g.conversations.map((c) => c.title)])).toEqual([
      ['Pinned', ['pinned old']],
      ['Today', ['now']],
      ['Yesterday', ['yesterday']],
      ['Previous 7 days', ['last week']],
      ['Previous 30 days', ['last month']],
      ['Older', ['ancient']],
    ]);
    expect(groupConversations([chat('only', 1000)], noon).map((g) => g.label)).toEqual(['Today']);
    expect(groupConversations([], noon)).toEqual([]);
  });

  it('keeps the incoming order inside a section', () => {
    const groups = groupConversations([chat('b', 2000), chat('a', 1000)], noon);
    expect(groups[0].conversations.map((c) => c.title)).toEqual(['b', 'a']);
  });
});
