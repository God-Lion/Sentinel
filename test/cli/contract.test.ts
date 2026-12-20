import { describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli/index.js';
import { EXIT_CODE, type CliEnvelope, type CliIO } from '../../src/cli/contracts.js';
import { resolveCommandPolicy, shouldEmitBanner } from '../../src/cli/policy.js';
import { CliApiClient } from '../../src/cli/client.js';

function createMemoryIO(overrides: Partial<CliIO> = {}) {
  let stdoutBuf = '';
  let stderrBuf = '';
  const io: CliIO = {
    stdout: { write: (c: string) => { stdoutBuf += c; return true; }, isTTY: false },
    stderr: { write: (c: string) => { stderrBuf += c; return true; }, isTTY: false },
    env: { ...process.env, PIPELINE_API_AUTH: 'off' },
    cwd: process.cwd(),
    ...overrides,
  };
  return { io, get stdout() { return stdoutBuf; }, get stderr() { return stderrBuf; } };
}

describe('agentp CLI contracts (Slice A)', () => {
  it('--version emits pure JSON envelope when --json is passed and skips DB/network', async () => {
    const mem = createMemoryIO();
    const code = await runCli(['--version', '--json'], mem.io);
    expect(code).toBe(EXIT_CODE.OK);
    expect(mem.stderr).toBe('');
    const parsed = JSON.parse(mem.stdout) as CliEnvelope<{ name: string; version: string }>;
    expect(parsed.ok).toBe(true);
    expect(parsed.command).toBe('version');
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.exitCode).toBe(0);
    expect(parsed.data?.name).toBe('agentp');
    expect(parsed.meta.mode).toBe('local');
  });

  it('--help returns 0 and lists commands without touching config or DB', async () => {
    const mem = createMemoryIO();
    const code = await runCli(['--help'], mem.io);
    expect(code).toBe(EXIT_CODE.OK);
    expect(mem.stdout).toContain('agentp v');
    expect(mem.stdout).toContain('runs diagnose');
    expect(mem.stdout).toContain('bundle verify');
    expect(mem.stderr).toBe('');
  });

  it('unknown command returns EXIT_CODE.USAGE_ERROR (2) with JSON error envelope', async () => {
    const mem = createMemoryIO();
    const code = await runCli(['nonexistent-cmd', '--json'], mem.io);
    expect(code).toBe(EXIT_CODE.USAGE_ERROR);
    const parsed = JSON.parse(mem.stdout) as CliEnvelope;
    expect(parsed.ok).toBe(false);
    expect(parsed.exitCode).toBe(2);
    expect(parsed.error?.code).toBe('UNKNOWN_COMMAND');
  });

  it('missing --token-file returns EXIT_CODE.AUTH_OR_POLICY (3) when client resolves headers', () => {
    const client = new CliApiClient({
      tokenFile: '/definitely/missing/token-file-xyz',
      env: { PIPELINE_API_AUTH: 'on' },
    });
    expect(() => client.headers()).toThrowError(/Token file not found/);
    try {
      client.headers();
    } catch (err: any) {
      expect(err.exitCode).toBe(EXIT_CODE.AUTH_OR_POLICY);
    }
  });

  it('startup policy suppresses banners in non-TTY and --json modes', () => {
    const helpPolicy = resolveCommandPolicy('help');
    expect(helpPolicy.configMode).toBe('skip');
    expect(helpPolicy.dbAccess).toBe('none');
    expect(shouldEmitBanner(helpPolicy, { json: false }, true)).toBe(true);
    expect(shouldEmitBanner(helpPolicy, { json: true }, true)).toBe(false);
    expect(shouldEmitBanner(helpPolicy, { json: false }, false)).toBe(false);
  });

  it('CliApiClient retries 503 Retry-After during server drain and succeeds', async () => {
    let calls = 0;
    const fakeFetch: typeof fetch = async () => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({ draining: true }), {
          status: 503,
          headers: { 'retry-after': '0.05', 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ status: 'ok' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const client = new CliApiClient({
      baseUrl: 'http://127.0.0.1:8787',
      env: { PIPELINE_API_AUTH: 'off' },
      fetchImpl: fakeFetch,
      maxDrainRetries: 2,
    });
    const res = await client.request<{ status: string }>('/api/health');
    expect(calls).toBe(2);
    expect(res.ok).toBe(true);
    expect(res.data.status).toBe('ok');
  });
});
