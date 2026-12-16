import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { BoardStore } from '../src/core/board/store.js';
import { boardMoveReply, parseMoveRequest } from '../src/core/channels/board_moves.js';
import { trustReply } from '../src/core/channels/trust_chat.js';
import { cleanDisfluencies } from '../src/core/voice/speech.js';
import type { InboundMessage } from '../src/core/channels/types.js';

const msg = (text: string): InboundMessage => ({ channel: 'web', threadId: 't', userId: 'web-user', kind: 'text', text, raw: {} }) as InboundMessage;

describe('what a stumbling recognizer wrote', () => {
  it('loses its hesitations and doubled small words, and nothing else', () => {
    expect(cleanDisfluencies('Um well you are')).toBe('well you are');
    expect(cleanDisfluencies('Task f um from backlog to to do')).toBe('Task f from backlog to to do');
    expect(cleanDisfluencies('I I think, uh, we should go')).toBe('I think, we should go');
    expect(cleanDisfluencies('Ahmed summed the album')).toBe('Ahmed summed the album');
  });
});

describe('a request to move a card', () => {
  it('is understood from the words that were actually spoken', () => {
    expect(parseMoveRequest('Could you move a task from backlog to to do?')).toEqual({ from: 'backlog', to: 'todo' });
    expect(parseMoveRequest("I'm not saying create a task. I say, could you move a task from backlog to to do")).toEqual({ from: 'backlog', to: 'todo' });
    expect(parseMoveRequest('Move the deploy canary task to the backlog')).toEqual({ to: 'backlog', ref: 'deploy canary' });
    expect(parseMoveRequest('put TASK-ABC123 back in the backlog')).toEqual({ to: 'backlog', ref: 'TASK-ABC123' });
    expect(parseMoveRequest('move the login fix to done')).toMatchObject({ to: 'other', toWord: 'done' });
  });

  it('is not mistaken for other talk', () => {
    expect(parseMoveRequest('Send the report to the team')).toBeUndefined();
    expect(parseMoveRequest('Put it off until I have something to do')).toBeUndefined();
    expect(parseMoveRequest('what is in the backlog?')).toBeUndefined();
    expect(parseMoveRequest('create a task to move the servers')).toBeUndefined();
  });
});

describe('moving a card on the board', () => {
  let board: BoardService;
  beforeEach(() => {
    board = new BoardService({ store: new BoardStore(':memory:'), launcher: {} as any, artifactsOf: async () => [], log: () => undefined });
    useBoardService(board);
  });
  afterEach(() => useBoardService(undefined));

  const idea = (title: string) => board.create('serafort', { title, description: 'x' });

  it('moves the only card in the Backlog to To Do, and does not create a task', () => {
    const only = idea('Tidy the release notes');
    const before = board.tasks().length;
    expect(boardMoveReply(msg('Could you move a task from backlog to to do'))).toBe('Moved "Tidy the release notes" to To Do.');
    expect(board.get(only.id).status).toBe('todo');
    expect(board.tasks()).toHaveLength(before);
  });

  it('asks which one when several fit, and moves nothing', () => {
    idea('Tidy the release notes');
    idea('Rotate the staging keys');
    const reply = boardMoveReply(msg('move a task from backlog to to do'))!;
    expect(reply).toMatch(/^2 cards fit: (?=.*Tidy the release notes)(?=.*Rotate the staging keys).*Which one/);
    expect(board.tasks().every((t) => t.status === 'backlog')).toBe(true);
  });

  it('finds a card by some words of its title, and puts it back', () => {
    idea('Tidy the release notes');
    const keys = idea('Rotate the staging keys');
    expect(boardMoveReply(msg('move the staging keys task to to do'))).toBe('Moved "Rotate the staging keys" to To Do.');
    expect(board.get(keys.id).status).toBe('todo');
    expect(boardMoveReply(msg('put rotate staging keys back in the backlog'))).toBe('Moved "Rotate the staging keys" to the Backlog.');
    expect(board.get(keys.id).status).toBe('backlog');
  });

  it('says so when there is nothing to move or no such card, and refuses other columns', () => {
    expect(boardMoveReply(msg('move a task from backlog to to do'))).toBe('There is nothing in the Backlog to move.');
    idea('Tidy the release notes');
    expect(boardMoveReply(msg('move the payroll task to to do'))).toBe('I could not find a card called "payroll".');
    expect(boardMoveReply(msg('move the release notes task to done'))).toMatch(/between the Backlog and To Do/);
  });

  it('is settled before any model, ahead of the usual routes', async () => {
    idea('Tidy the release notes');
    expect(await trustReply(msg('could you move a task from backlog to to do'), true)).toBe('Moved "Tidy the release notes" to To Do.');
    expect(await trustReply(msg('how is the weather'), true)).toBeUndefined();
  });
});
