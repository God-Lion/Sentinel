import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import type { LlmAgent } from '@google/adk';
import { setWorkspaceRoot, setRepoPath } from '../src/core/index.js';
import { createInitiativeService } from './support/apps.js';
import { createServer } from '../src/core/server/index.js';
import { DailyLogWriter, dailyLogName, resolveLogDir, resolveLogMode, resolveLogPruneHour, resolveLogRetentionDays, msUntilNextPrune } from '../src/core/server/log_writer.js';

let logDir: string;
beforeEach(async () => {
  logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-logs-'));
});
afterEach(async () => {
  await fs.rm(logDir, { recursive: true, force: true });
});

const read = (name: string) => fs.readFile(path.join(logDir, name), 'utf-8');

describe('DailyLogWriter', () => {
  it('names the file after the UTC date', () => {
    expect(dailyLogName(Date.UTC(2026, 8, 29, 23, 59, 59))).toBe('agent-pipeline-2026-09-29.log');
    expect(dailyLogName(Date.UTC(2026, 8, 30, 0, 0, 0))).toBe('agent-pipeline-2026-09-30.log');
  });

  it('creates the directory and appends in order, rolling to a new file at midnight', async () => {
    let clock = Date.UTC(2026, 8, 29, 23, 59, 58);
    const writer = new DailyLogWriter({ dir: path.join(logDir, 'nested', 'logs'), now: () => clock });

    writer.write({ level: 'info', component: 'A', message: 'one' });
    writer.write({ level: 'warn', component: 'A', message: 'two' });
    clock = Date.UTC(2026, 8, 30, 0, 0, 1);
    writer.write({ level: 'error', component: 'B', message: 'three' });
    await writer.flush();

    const dir = path.join(logDir, 'nested', 'logs');
    const day1 = (await fs.readFile(path.join(dir, 'agent-pipeline-2026-09-29.log'), 'utf-8')).trimEnd().split('\n');
    const day2 = (await fs.readFile(path.join(dir, 'agent-pipeline-2026-09-30.log'), 'utf-8')).trimEnd().split('\n');
    expect(day1).toEqual([
      '2026-09-29T23:59:58.000Z INFO    [A] one',
      '2026-09-29T23:59:58.000Z WARN    [A] two',
    ]);
    expect(day2).toEqual(['2026-09-30T00:00:01.000Z ERROR   [B] three']);
  });

  it('redacts secrets and tags entries with the run id', async () => {
    const writer = new DailyLogWriter({ dir: logDir, now: () => Date.UTC(2026, 8, 29, 12) });
    writer.write({ level: 'error', component: 'Auth', message: 'boom Bearer abc.def.ghi', runId: 'ab12cd34' });
    await writer.flush();

    const text = await read('agent-pipeline-2026-09-29.log');
    expect(text).toContain('[run:ab12cd34][Auth]');
    expect(text).not.toContain('abc.def.ghi');
  });

  it('records node and tool events but not bulky agent output', async () => {
    const writer = new DailyLogWriter({ dir: logDir, now: () => Date.UTC(2026, 8, 29, 12) });
    writer.writeEvent({ type: 'node', name: 'CtoAgent', kind: 'agent', status: 'completed', cached: true, summary: 'ok', output: 'X'.repeat(500) });
    writer.writeEvent({ type: 'node', name: 'QualityGateNode', kind: 'node', status: 'failed', summary: 'lint' });
    writer.writeEvent({ type: 'tool', agent: 'EngineerAgent', tool: 'write_file', args: '{"path":"a.ts"}' });
    await writer.flush();

    const lines = (await read('agent-pipeline-2026-09-29.log')).trimEnd().split('\n');
    expect(lines[0]).toContain('INFO    [CtoAgent] agent completed (cached): ok');
    expect(lines[1]).toContain('ERROR   [QualityGateNode] node failed: lint');
    expect(lines[2]).toContain('[EngineerAgent] tool write_file {"path":"a.ts"}');
    expect(lines.join('\n')).not.toContain('XXXX');
  });

  it('verbose mode adds full prompts, outputs, untruncated tool data and thoughts', async () => {
    const writer = new DailyLogWriter({ dir: logDir, mode: 'verbose', now: () => Date.UTC(2026, 8, 29, 12) });
    writer.writeEvent({ type: 'node', name: 'CtoAgent', kind: 'agent', status: 'started', prompt: 'line one\nline two' }, 'ab12cd34');
    writer.writeEvent({ type: 'tool', agent: 'EngineerAgent', tool: 'write_file', args: '{"path":"a...', fullArgs: '{"path":"a.ts","body":"FULL"}' });
    writer.writeEvent({ type: 'tool_result', agent: 'EngineerAgent', tool: 'write_file', ok: true, ms: 4, detail: 'ok', fullDetail: 'ok' });
    writer.writeEvent({ type: 'node', name: 'CtoAgent', kind: 'agent', status: 'completed', summary: 'done', output: 'FULL OUTPUT\nsecond line' });
    writer.writeEvent({ type: 'thought', state: 'AWAKE', tone: 'deliberate', text: 'focusing' });
    await writer.flush();

    const text = await read('agent-pipeline-2026-09-29.log');
    expect(text).toContain('[run:ab12cd34][CtoAgent] agent started\n    --- prompt ---\n    line one\n    line two');
    expect(text).toContain('{"path":"a.ts","body":"FULL"}');
    expect(text).toContain('tool write_file ok in 4ms: ok');
    expect(text).toContain('agent completed: done\n    --- output ---\n    FULL OUTPUT');
    expect(text).toContain('DEBUG   [Thought] AWAKE/deliberate focusing');
  });

  it('quiet mode keeps only warnings and errors', async () => {
    const writer = new DailyLogWriter({ dir: logDir, mode: 'quiet', now: () => Date.UTC(2026, 8, 29, 12) });
    writer.write({ level: 'info', component: 'A', message: 'lifecycle' });
    writer.writeEvent({ type: 'node', name: 'CtoAgent', kind: 'agent', status: 'completed', summary: 'ok' });
    writer.writeEvent({ type: 'tool_result', agent: 'EngineerAgent', tool: 'write_file', ok: false, ms: 3, detail: 'denied' });
    writer.writeEvent({ type: 'node', name: 'QualityGateNode', kind: 'node', status: 'failed', summary: 'lint' });
    await writer.flush();

    const lines = (await read('agent-pipeline-2026-09-29.log')).trimEnd().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('WARN    [EngineerAgent] tool write_file FAILED');
    expect(lines[1]).toContain('ERROR   [QualityGateNode]');
  });

  it('reads PIPELINE_LOG_MODE, with PIPELINE_LOG_VERBOSE as a shortcut and standard as the fallback', () => {
    expect(resolveLogMode({} as any)).toBe('standard');
    expect(resolveLogMode({ PIPELINE_LOG_MODE: ' Verbose ' } as any)).toBe('verbose');
    expect(resolveLogMode({ PIPELINE_LOG_MODE: 'quiet' } as any)).toBe('quiet');
    expect(resolveLogMode({ PIPELINE_LOG_MODE: 'loud' } as any)).toBe('standard');
    expect(resolveLogMode({ PIPELINE_LOG_VERBOSE: '1' } as any)).toBe('verbose');
    expect(resolveLogMode({ PIPELINE_LOG_VERBOSE: '0' } as any)).toBe('standard');
    expect(resolveLogMode({ PIPELINE_LOG_MODE: 'quiet', PIPELINE_LOG_VERBOSE: '1' } as any)).toBe('quiet');
  });

  it('never throws when the log directory cannot be written, and warns once', async () => {
    const blocker = path.join(logDir, 'file');
    await fs.writeFile(blocker, 'x'); // a file where the directory should be
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const writer = new DailyLogWriter({ dir: path.join(blocker, 'logs') });

    writer.write({ level: 'info', component: 'A', message: 'one' });
    writer.write({ level: 'info', component: 'A', message: 'two' });
    await expect(writer.flush()).resolves.toBeUndefined();
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  it('resolves the directory from PIPELINE_LOG_DIR, defaulting to ./logs', () => {
    expect(resolveLogDir({ PIPELINE_LOG_DIR: ' /var/log/serafort ' } as any)).toBe('/var/log/serafort');
    expect(resolveLogDir({} as any)).toBe(path.join(process.cwd(), 'logs'));
  });
});

describe('log retention', () => {
  const NOW = Date.UTC(2026, 8, 29, 12); // 2026-09-29
  const seed = async (...names: string[]) => {
    for (const n of names) await fs.writeFile(path.join(logDir, n), 'x');
  };
  const remaining = async () => (await fs.readdir(logDir)).sort();

  it('deletes daily files older than 30 days and keeps the boundary day and newer', async () => {
    await seed(
      'agent-pipeline-2026-08-29.log', // exactly 31 days ago: pruned
      'agent-pipeline-2026-08-30.log', // exactly 30 days ago: kept
      'agent-pipeline-2026-09-28.log',
      'agent-pipeline-2026-09-29.log'
    );
    const writer = new DailyLogWriter({ dir: logDir, now: () => NOW });

    expect(await writer.prune()).toEqual(['agent-pipeline-2026-08-29.log']);
    expect(await remaining()).toEqual([
      'agent-pipeline-2026-08-30.log',
      'agent-pipeline-2026-09-28.log',
      'agent-pipeline-2026-09-29.log',
    ]);
  });

  it('only touches files it named itself, and only regular files', async () => {
    await seed('notes.txt', 'agent-pipeline-2020-01-01.log.bak', 'agent-pipeline-old.log', 'other-2020-01-01.log');
    await fs.mkdir(path.join(logDir, 'agent-pipeline-2020-01-02.log')); // a directory with a matching name
    const writer = new DailyLogWriter({ dir: logDir, now: () => NOW });

    expect(await writer.prune()).toEqual([]);
    expect(await remaining()).toHaveLength(5);
  });

  it('does not prune as a side effect of writing', async () => {
    await seed('agent-pipeline-2026-01-01.log');
    const writer = new DailyLogWriter({ dir: logDir, now: () => NOW });
    writer.write({ level: 'info', component: 'A', message: 'one' });
    await writer.flush();
    expect(await remaining()).toContain('agent-pipeline-2026-01-01.log');
  });

  it('computes the delay to the next local prune hour, always in the future', () => {
    const at = (h: number, m = 0) => new Date(2026, 8, 29, h, m, 0, 0).getTime();
    const HOUR = 3_600_000;
    expect(msUntilNextPrune(at(1), 3)).toBe(2 * HOUR);
    expect(msUntilNextPrune(at(2, 30), 3)).toBe(HOUR / 2);
    // At or past the hour, it waits for tomorrow's
    expect(msUntilNextPrune(at(3), 3)).toBe(24 * HOUR);
    expect(msUntilNextPrune(at(15), 3)).toBe(12 * HOUR);
  });

  describe('nightly schedule', () => {
    afterEach(() => vi.useRealTimers());

    it('prunes at startup, then every night at the configured hour, and stops on request', async () => {
      vi.useFakeTimers({ now: new Date(2026, 8, 29, 20, 0, 0) });
      await seed('agent-pipeline-2026-01-01.log');
      const writer = new DailyLogWriter({ dir: logDir, pruneHour: 3 });
      const prune = vi.spyOn(writer, 'prune');

      writer.startPruning();
      expect(prune).toHaveBeenCalledTimes(1); // startup catch-up
      writer.startPruning(); // idempotent
      expect(prune).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(6 * 3_600_000); // 02:00: not yet
      expect(prune).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1 * 3_600_000 + 1000); // just past 03:00
      expect(prune).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(24 * 3_600_000); // the next night
      expect(prune).toHaveBeenCalledTimes(3);

      writer.stopPruning();
      await vi.advanceTimersByTimeAsync(48 * 3_600_000);
      expect(prune).toHaveBeenCalledTimes(3);
    });

    it('does not schedule anything when retention is 0', async () => {
      vi.useFakeTimers();
      const writer = new DailyLogWriter({ dir: logDir, retentionDays: 0 });
      const prune = vi.spyOn(writer, 'prune');
      writer.startPruning();
      await vi.advanceTimersByTimeAsync(72 * 3_600_000);
      expect(prune).not.toHaveBeenCalled();
    });
  });

  it('keeps everything when retention is 0', async () => {
    await seed('agent-pipeline-2020-01-01.log');
    const writer = new DailyLogWriter({ dir: logDir, retentionDays: 0, now: () => NOW });
    writer.write({ level: 'info', component: 'A', message: 'one' });
    await writer.flush();
    expect(await writer.prune()).toEqual([]);
    expect(await remaining()).toContain('agent-pipeline-2020-01-01.log');
  });

  it('honours a custom retention and tolerates a missing directory', async () => {
    await seed('agent-pipeline-2026-09-20.log', 'agent-pipeline-2026-09-27.log');
    const writer = new DailyLogWriter({ dir: logDir, retentionDays: 7, now: () => NOW });
    expect(await writer.prune()).toEqual(['agent-pipeline-2026-09-20.log']);

    const nowhere = new DailyLogWriter({ dir: path.join(logDir, 'missing'), now: () => NOW });
    expect(await nowhere.prune()).toEqual([]);
  });

  it('reads PIPELINE_LOG_RETENTION_DAYS, falling back to 30 on anything invalid', () => {
    expect(resolveLogRetentionDays({} as any)).toBe(30);
    expect(resolveLogRetentionDays({ PIPELINE_LOG_RETENTION_DAYS: '7' } as any)).toBe(7);
    expect(resolveLogRetentionDays({ PIPELINE_LOG_RETENTION_DAYS: '0' } as any)).toBe(0);
    for (const bad of ['-5', 'abc', '1.5', ' ']) {
      expect(resolveLogRetentionDays({ PIPELINE_LOG_RETENTION_DAYS: bad } as any), bad).toBe(30);
    }
  });

  it('reads PIPELINE_LOG_PRUNE_HOUR as a local hour 0-23, falling back to 3', () => {
    expect(resolveLogPruneHour({} as any)).toBe(3);
    expect(resolveLogPruneHour({ PIPELINE_LOG_PRUNE_HOUR: '0' } as any)).toBe(0);
    expect(resolveLogPruneHour({ PIPELINE_LOG_PRUNE_HOUR: '23' } as any)).toBe(23);
    for (const bad of ['24', '-1', 'noon', '2.5', '']) {
      expect(resolveLogPruneHour({ PIPELINE_LOG_PRUNE_HOUR: bad } as any), bad).toBe(3);
    }
  });
});

describe('server run logging', () => {
  let ws: string;
  let server: ReturnType<typeof createServer>;

  beforeEach(async () => {
    ws = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-logws-'));
    setWorkspaceRoot(ws);
    setRepoPath(ws);
  });
  afterEach(async () => {
    await new Promise<void>((r) => server?.close(() => r()));
    await fs.rm(ws, { recursive: true, force: true });
  });

  const post = async (writer?: DailyLogWriter) => {
    server = createServer(
      createInitiativeService({ runAgent: async (a: LlmAgent) => `[${a.name}] reviewed` }),
      writer ? { logWriter: writer } : {}
    );
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/initiatives`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pipeline-client': 'ui' },
      body: JSON.stringify({
        initiative: {
          initiativeId: 'init-log-1',
          title: 'Fix typo in README',
          description: 'Quick fix',
          requestedBy: 'tester',
          isHighImpact: false,
          targetDirectory: 'src',
          workspaceRoot: ws,
          fileMutations: [{ filePath: 'src/a.ts', content: 'a' }],
        },
      }),
    });
    await res.text();
  };

  it('writes the run, its routing and its outcome to the daily file under one run tag', async () => {
    const writer = new DailyLogWriter({ dir: logDir });
    await post(writer);
    await writer.flush();

    const text = await read(dailyLogName(Date.now()));
    const lines = text.trimEnd().split('\n');
    expect(lines[0]).toMatch(/^\S+ INFO    \[run:[0-9a-f]{8}\]\[Server\] initiative run requested: init-log-1 - "Fix typo in README"$/);
    expect(text).toContain('[IntentRouter] Task archetype: BUGFIX_OR_QUICK_EDIT');
    expect(text).toContain('[SoftwareEngineerNode]');
    expect(text).toContain('run finished: EXECUTED_SUCCESSFULLY');
    // Every line of the run carries the same tag
    expect(new Set(lines.map((l) => l.match(/\[run:([0-9a-f]{8})\]/)?.[1])).size).toBe(1);
  });

  it('writes nothing when no log writer is configured', async () => {
    await post();
    expect(await fs.readdir(logDir)).toEqual([]);
  });

  it('verbose: the entity monologue reaches the file, and a run thought is not written twice', async () => {
    const { getEntity } = await import('../src/core/entity/index.js');
    const writer = new DailyLogWriter({ dir: logDir, mode: 'verbose' });
    await post(writer);
    getEntity().monologue.think('Drifting between tasks, nothing queued.', { state: 'AWAKE', tone: 'contemplative' });
    await writer.flush();

    const text = await read(dailyLogName(Date.now()));
    expect(text).toContain('DEBUG   [Thought] AWAKE/contemplative Drifting between tasks, nothing queued.');
    const thoughts = text.split('\n').filter((l) => l.includes('[Thought]'));
    expect(thoughts.length).toBeGreaterThan(1);
    expect(new Set(thoughts.map((l) => l.replace(/^\S+\s+/, '').replace(/\[run:[0-9a-f]{8}\]/, ''))).size).toBe(thoughts.length);
  });
});

describe('the cognitive stream and the console in the log file', () => {
  const NOON = Date.UTC(2026, 8, 29, 12);
  const lines = async () => (await read('agent-pipeline-2026-09-29.log')).trimEnd().split('\n');

  it('records a thought once when it arrives as a run event and again from the monologue', async () => {
    const writer = new DailyLogWriter({ dir: logDir, mode: 'verbose', now: () => NOON });
    writer.writeEvent({ type: 'thought', state: 'AWAKE', tone: 'deliberate', text: 'focusing' }, 'ab12cd34');
    writer.writeThought({ state: 'AWAKE', tone: 'deliberate', text: 'focusing' });
    writer.writeThought({ state: 'DREAMING', tone: 'contemplative', text: 'consolidating\n  the day' });
    await writer.flush();

    expect(await lines()).toEqual([
      '2026-09-29T12:00:00.000Z DEBUG   [run:ab12cd34][Thought] AWAKE/deliberate focusing',
      '2026-09-29T12:00:00.000Z DEBUG   [Thought] DREAMING/contemplative consolidating the day',
    ]);
  });

  it('keeps thoughts out of the file unless the mode is verbose', async () => {
    const writer = new DailyLogWriter({ dir: logDir, mode: 'standard', now: () => NOON });
    writer.writeThought({ state: 'AWAKE', text: 'quiet' });
    writer.write({ level: 'info', component: 'A', message: 'kept' });
    await writer.flush();
    expect(await lines()).toEqual(['2026-09-29T12:00:00.000Z INFO    [A] kept']);
  });

  it('mirrors console output with the [Tag] as the component, without repeating what the code wrote itself', async () => {
    const { captureConsole } = await import('../src/core/server/console_tee.js');
    const writer = new DailyLogWriter({ dir: logDir, now: () => NOON });
    const seen: string[] = [];
    const fake = { log: (...a: unknown[]) => seen.push(a.join(' ')), info: () => {}, debug: () => {}, warn: (...a: unknown[]) => seen.push(a.join(' ')), error: () => {} } as unknown as Console;

    const stop = captureConsole(writer, fake);
    fake.log('[SLM Dispatcher] Primary SLM answered probe');
    fake.warn('[Retry] waiting %ds before attempt %d', 5, 2);
    fake.log('plain line with Bearer abc.def.ghi');
    writer.write({ level: 'info', component: 'AutoHeal', message: 'forked' });
    fake.log('[AutoHeal] forked');
    fake.error('Log file write failed (x): boom');
    stop();
    fake.log('[After] not captured');
    await writer.flush();

    expect(seen).toHaveLength(5);
    const out = (await lines()).join('\n');
    expect(out).toContain('INFO    [SLM Dispatcher] Primary SLM answered probe');
    expect(out).toContain('WARN    [Retry] waiting 5s before attempt 2');
    expect(out).toContain('INFO    [Console] plain line with Bearer');
    expect(out).not.toContain('abc.def.ghi');
    expect(out.match(/\[AutoHeal\] forked/g)).toHaveLength(1);
    expect(out).not.toContain('boom');
    expect(out).not.toContain('After');
  });

  it('quiet mode still keeps mirrored warnings and errors', async () => {
    const { captureConsole } = await import('../src/core/server/console_tee.js');
    const writer = new DailyLogWriter({ dir: logDir, mode: 'quiet', now: () => NOON });
    const fake = { log: () => {}, info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as Console;
    const stop = captureConsole(writer, fake);
    fake.log('[A] chatter');
    fake.error('[B] broke');
    stop();
    await writer.flush();
    expect(await lines()).toEqual(['2026-09-29T12:00:00.000Z ERROR   [B] broke']);
  });
});
