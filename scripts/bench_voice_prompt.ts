/**
 * Time to the first word of the small model for a spoken question: the prompt a typed chat sends it (before) against the one a spoken
 * question sends it now (after), with the board of this machine, against the live Ollama model. Read-only: the board is a copy.
 *
 *   npx tsx scripts/bench_voice_prompt.ts [board.db] [rounds] [before|after|primed]
 *
 * Each variant asks the same five questions one after another (the way a conversation goes), so the first is as cold as the model's
 * cache leaves it and the rest show what the cache keeps. "after + primed" sends the start of the prompt first, as a voice session does
 * when it opens. Numbers are milliseconds to the first streamed word; nothing here writes to your data.
 */
import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoardService, useBoardService } from '../src/core/board/service.js';
import { BoardStore } from '../src/core/board/store.js';
import { modelPrompts, type ChatTurn } from '../src/core/channels/reply_pipeline.js';
import { voiceSystemMessage } from '../src/core/channels/voice_primer.js';
import { buildSystemSnapshot, snapshotBudget } from '../src/core/channels/system_snapshot.js';
import type { SensoryResponseContext } from '../src/core/channels/types.js';
import { getDbDir } from '../src/core/utils/sqlite_file.js';

const source = process.argv[2] ?? process.env.PIPELINE_BOARD_DB?.trim() ?? join(getDbDir(), 'board.db');
const rounds = Number(process.argv[3] ?? 2);
const copy = join(mkdtempSync(join(tmpdir(), 'bench-board-')), 'board.db');
copyFileSync(source, copy);
useBoardService(new BoardService({ store: new BoardStore(copy), launcher: {} as any, artifactsOf: async () => [], log: () => undefined }));

const base = (process.env.SECONDARY_SLM_BASE_URL || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');
const model = process.env.SECONDARY_SLM_MODEL || 'qwen3:8b';
const QUESTIONS = ['What are you working on today?', 'Which tasks failed last night?', 'How is the backlog looking?', 'What did we finish this week?', 'Is anything waiting for my approval?'];

const turnFor = (text: string) =>
  ({
    recordedPref: false,
    targetTask: undefined,
    memoryText: '',
    snapshotFor: (reader: 'primary' | 'secondary' | 'frontier') => buildSystemSnapshot({ text, budgetChars: snapshotBudget(reader) }),
  }) as unknown as ChatTurn;
const promptFor = (voice: boolean, text: string) =>
  modelPrompts({ channel: 'web', senderName: 'the owner', text, voice, history: [], receivedAt: Date.now() } as SensoryResponseContext, turnFor(text)).secondaryMessages;

async function firstWord(messages: Array<{ role: string; content: string }>, maxTokens = 40): Promise<{ ms: number; chars: number }> {
  const started = performance.now();
  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, stream: true, max_tokens: maxTokens, temperature: 0.3 }),
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let first: number | undefined;
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    if (first === undefined && /"content":"[^"]/.test(buffer)) first = performance.now() - started;
    buffer = buffer.slice(-200);
  }
  return { ms: Math.round(first ?? performance.now() - started), chars: messages.reduce((n, m) => n + m.content.length, 0) };
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function run(label: string, voice: boolean, primed: boolean): Promise<void> {
  const firsts: number[] = [];
  const rest: number[] = [];
  let chars = 0;
  for (let r = 0; r < rounds; r++) {
    // A different system message than the one before it, so the round starts as cold as the cache allows
    await firstWord([{ role: 'system', content: `Cache buster ${Math.random()} ${'x '.repeat(40)}` }, { role: 'user', content: 'hi' }], 1);
    if (primed) await firstWord([{ role: 'system', content: voiceSystemMessage() }, { role: 'user', content: 'Ready?' }], 1);
    for (const [i, q] of QUESTIONS.entries()) {
      const { ms, chars: c } = await firstWord(promptFor(voice, q));
      chars = Math.max(chars, c);
      (i === 0 ? firsts : rest).push(ms);
    }
  }
  console.log(`${label.padEnd(18)} prompt ~${String(Math.round(chars / 4)).padStart(4)} tokens | first question p50 ${String(median(firsts)).padStart(6)} ms | the next four p50 ${String(median(rest)).padStart(6)} ms  (worst ${Math.max(...firsts, ...rest)} ms)`);
}

console.log(`Ollama model ${model}, ${rounds} round(s) of ${QUESTIONS.length} questions, board copied from ${source}\n`);
await firstWord([{ role: 'user', content: 'warm up' }], 1);
const only = process.argv[4];
if (!only || only === 'before') await run('before (typed)', false, false);
if (!only || only === 'after') await run('after', true, false);
if (!only || only === 'primed') await run('after + primed', true, true);
process.exit(0);
