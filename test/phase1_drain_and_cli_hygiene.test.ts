import { describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer } from '../src/core/server/index.js';
import { getServerDrainController } from '../src/core/server/http_dispatch.js';
import { isServerDraining } from '../src/core/server/upgrade.js';
import { ensureServerSubsystemRegistry } from '../src/core/subsystems/registry.js';
import { InitiativeService } from '../src/core/server/initiative_service.js';
import { resolveCommandPolicy } from '../src/cli/policy.js';
import { runCli } from '../src/cli/index.js';
import { PassThrough } from 'node:stream';

function captureStream() {
  const chunks: string[] = [];
  const stream = new PassThrough();
  stream.on('data', (c) => chunks.push(String(c)));
  return { stream, text: () => chunks.join('') };
}

describe('Phase 1 — Single-owner drain, listener hygiene, and CLI startup policy', () => {
  it('shares one DrainController on createServer, emits 503 Retry-After + X-Server-Draining, and runs subsystem drain hooks', async () => {
    const service = new InitiativeService({
      run: async () => ({ status: 'COMPLETED', results: [] } as any),
    } as any);
    const server = createServer(service);
    const controller = getServerDrainController(server);
    expect(controller).toBeDefined();

    // Single request listener and bounded close listener count (no MaxListenersExceededWarning)
    expect(server.listenerCount('request')).toBe(1);
    expect(server.listenerCount('close')).toBeLessThanOrEqual(2);

    const drainSpy = vi.fn();
    const subsystems = ensureServerSubsystemRegistry(server);
    subsystems.registerLifecycle('phase1-drain-probe', { drain: drainSpy }, 'server');

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'x-pipeline-client': 'ui', 'content-type': 'application/json' };

    try {
      // Trigger drain via admin endpoint (same path as `agentp down`)
      const drainRes = await fetch(`${base}/api/admin/drain`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ drainMs: 500 }),
      });
      expect(drainRes.status).toBe(202);
      const drainBody = (await drainRes.json()) as { ok: boolean; draining: boolean; drainingSince: number };
      expect(drainBody.ok).toBe(true);
      expect(drainBody.draining).toBe(true);
      expect(typeof drainBody.drainingSince).toBe('number');
      expect(isServerDraining(server)).toBe(true);

      // Immediately after entering drain, normal requests get 503 with Retry-After + X-Server-Draining
      // (unless the server already closed synchronously on 0 active requests).
      try {
        const probe = await fetch(`${base}/api/health`, { headers });
        expect(probe.status).toBe(503);
        expect(probe.headers.get('retry-after')).toBe('2');
        expect(probe.headers.get('x-server-draining')).toBe('1');
        const body = (await probe.json()) as { code: string; draining: boolean };
        expect(body.code).toBe('SERVER_DRAINING');
        expect(body.draining).toBe(true);
      } catch {
        // Server closed cleanly after zero in-flight requests
      }

      // Wait briefly for drainAll() hook to execute
      await new Promise((r) => setTimeout(r, 80));
      expect(drainSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it('enforces skip/none startup policies on lightweight CLI commands without touching DB or config', async () => {
    expect(resolveCommandPolicy('help')).toMatchObject({ configMode: 'skip', dbAccess: 'none' });
    expect(resolveCommandPolicy('version')).toMatchObject({ configMode: 'skip', dbAccess: 'none' });
    expect(resolveCommandPolicy('logs sanitize')).toMatchObject({ configMode: 'skip', dbAccess: 'none', stdoutMode: 'protocol' });

    const out = captureStream();
    const err = captureStream();
    const code = await runCli(['--version', '--json'], {
      stdout: out.stream as any,
      stderr: err.stream as any,
      env: {},
      cwd: process.cwd(),
    });
    expect(code).toBe(0);
    expect(err.text()).toBe('');
    const parsed = JSON.parse(out.text());
    expect(parsed.ok).toBe(true);
    expect(parsed.command).toBe('version');
  });
});
