import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { setWorkspaceRoot, readWorkspaceFileTool, listWorkspaceDirTool } from '../src/core/index.js';
import { invokeTool } from '../src/core/utils/tool_helper.js';
import { renderTaskBrief } from '../src/core/a2a/dispatcher.js';
import { createContext, createTask } from '../src/core/a2a/index.js';
import { decode, toonIfSmaller, TOON_NOTE } from '../src/core/utils/toon.js';
import { runContextSizeSuite, syntheticBankFeed, syntheticDirectory } from '../src/core/evals/context_size.js';
import { resetRunGuards } from '../src/core/runtime/run_guards.js';

/**
 * The places an agent is handed uniform JSON: a long directory listing, a JSON data file, the input of a delegated task. Each is
 * written as a TOON table only when that is shorter, and only when PIPELINE_TOON is on. A developer's .env may turn it on, so each
 * test says which it means.
 */

const savedToon = process.env.PIPELINE_TOON;
const setToon = (on: boolean) => (on ? (process.env.PIPELINE_TOON = '1') : delete process.env.PIPELINE_TOON);

let workspace: string;

beforeAll(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'toon-test-'));
  setWorkspaceRoot(workspace);
  await fs.writeFile(path.join(workspace, 'feed.json'), JSON.stringify(syntheticBankFeed(60)));
  await fs.writeFile(path.join(workspace, 'notes.txt'), 'not json at all');
  for (const entry of syntheticDirectory(80)) {
    if (entry.isDirectory) await fs.mkdir(path.join(workspace, 'big', entry.name), { recursive: true });
    else {
      await fs.mkdir(path.join(workspace, 'big'), { recursive: true });
      await fs.writeFile(path.join(workspace, 'big', entry.name), '');
    }
  }
  await fs.mkdir(path.join(workspace, 'small'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'small', 'a.ts'), '');
});

afterAll(async () => {
  await fs.rm(workspace, { recursive: true, force: true }).catch(() => undefined);
});

beforeEach(() => {
  resetRunGuards();
});

afterEach(() => {
  if (savedToon === undefined) delete process.env.PIPELINE_TOON;
  else process.env.PIPELINE_TOON = savedToon;
});

describe('read_workspace_file format "toon"', () => {
  beforeEach(() => setToon(false));

  it('returns a JSON data file as a table that decodes back to the same records, about half the size', async () => {
    const raw: any = await invokeTool(readWorkspaceFileTool, { path: 'feed.json' });
    const res: any = await invokeTool(readWorkspaceFileTool, { path: 'feed.json', format: 'toon' });
    expect(res.status).toBe('SUCCESS');
    expect(res.format).toBe('toon');
    expect(res.content.startsWith(TOON_NOTE)).toBe(true);
    expect(res.content).toContain('[60]{id,date,amount,vendor,tax_code,reference}:');
    expect(res.content.length).toBeLessThan(raw.content.length * 0.6);
    // Nothing lost: the same records come back out
    const records = decode(res.content.slice(TOON_NOTE.length + 1));
    expect(records).toEqual(JSON.parse(raw.content));
  });

  it('works whatever PIPELINE_TOON says, since the agent asked for it', async () => {
    setToon(true);
    const res: any = await invokeTool(readWorkspaceFileTool, { path: 'feed.json', format: 'toon' });
    expect(res.format).toBe('toon');
  });

  it('refuses a file that is not JSON instead of guessing', async () => {
    const res: any = await invokeTool(readWorkspaceFileTool, { path: 'notes.txt', format: 'toon' });
    expect(res.status).toBe('ERROR');
    expect(res.error).toMatch(/not valid JSON/);
  });

  it('leaves a raw read exactly as it was', async () => {
    const res: any = await invokeTool(readWorkspaceFileTool, { path: 'feed.json' });
    expect(res.format).toBeUndefined();
    expect(JSON.parse(res.content)).toHaveLength(60);
  });
});

describe('list_workspace_directory', () => {
  it('lists a long folder as a table when TOON is on, and says how to read it', async () => {
    setToon(true);
    const res: any = await invokeTool(listWorkspaceDirTool, { path: 'big' });
    expect(res.status).toBe('SUCCESS');
    expect(res.entriesFormat).toBe(TOON_NOTE);
    expect(typeof res.entries).toBe('string');
    expect(res.entries).toContain('[80]{name,isDirectory}:');
    expect(res.entries).toContain('source_file_1.ts,false');
  });

  it('is plain JSON objects when TOON is off', async () => {
    setToon(false);
    const res: any = await invokeTool(listWorkspaceDirTool, { path: 'big' });
    expect(Array.isArray(res.entries)).toBe(true);
    expect(res.entries).toHaveLength(80);
    expect(res.entriesFormat).toBeUndefined();
  });

  it('keeps a short folder as JSON even when TOON is on: the note would cost more than the table saves', async () => {
    setToon(true);
    const res: any = await invokeTool(listWorkspaceDirTool, { path: 'small' });
    expect(res.entries).toEqual([{ name: 'a.ts', isDirectory: false }]);
  });
});

describe('the delegation brief', () => {
  const brief = (input: Record<string, unknown>) => renderTaskBrief(createTask({ sender: 'assistant', recipient: 'accounting', instruction: 'Reconcile', context: createContext({ principal: { id: 'o', roles: ['owner'], attributes: {} } }), input }));

  it('hands records over as a table when TOON is on and they are many', () => {
    setToon(true);
    const input = { period: '2026-09', transactions: syntheticBankFeed(40) };
    const text = brief(input);
    expect(text).toContain(`Input (${TOON_NOTE}):`);
    expect(text).toContain('transactions[40]{id,date,amount,vendor,tax_code,reference}:');
    expect(text).not.toContain('"transactions":[');
  });

  it('keeps JSON when TOON is off, and for a small input', () => {
    setToon(false);
    expect(brief({ transactions: syntheticBankFeed(40) })).toContain('"transactions":[');
    setToon(true);
    expect(brief({ account: 'checking' })).toContain('Input: {"account":"checking"}');
  });
});

describe('toonIfSmaller', () => {
  it('is off unless PIPELINE_TOON is on, and only wins when it beats the explaining note', () => {
    const feed = syntheticBankFeed(30);
    expect(toonIfSmaller(feed, undefined, {})).toBeUndefined();
    expect(toonIfSmaller(feed, undefined, { PIPELINE_TOON: '1' })).toContain('[30]{');
    expect(toonIfSmaller(syntheticBankFeed(1), undefined, { PIPELINE_TOON: '1' })).toBeUndefined();
  });
});

describe('context size suite', () => {
  it('shows TOON about halving the JSON of a bank feed, and roughly matching CSV', () => {
    const rows = runContextSizeSuite();
    const feed = rows.find((r) => r.name.startsWith('bank feed, 500'))!;
    expect(feed.savedVsJson).toBeGreaterThan(0.45);
    // A feed that is a table already gains nothing from TOON: it lands within a few percent of the CSV
    expect(Math.abs(feed.toonChars - feed.csvChars!) / feed.csvChars!).toBeLessThan(0.1);
    expect(rows.find((r) => r.name.startsWith('directory listing, 200'))!.savedVsJson).toBeGreaterThan(0.4);
    expect(rows.find((r) => r.name.startsWith('delegation input'))!.savedVsJson).toBeGreaterThan(0.4);
  });
});
