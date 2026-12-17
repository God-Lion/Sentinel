import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchPrompt } from '../src/core/channels/slm_dispatcher.js';

describe('a spoken question the small model is slow to start on', () => {
  let server: http.Server;
  let posts = 0;
  beforeEach(async () => {
    posts = 0;
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return void res.end(JSON.stringify({ data: [{ id: 'fake-llama' }] }));
        }
        posts++;
        // The first request is still reading the prompt when the deadline passes; what it read is kept, so the second is quick
        const after = posts === 1 ? 3000 : 20;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const timer = setTimeout(() => {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Three tasks.' } }] })}\n\n`);
          res.end('data: [DONE]\n\n');
        }, after);
        res.on('close', () => clearTimeout(timer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('SECONDARY_SLM_BASE_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    vi.stubEnv('SECONDARY_SLM_MODEL', 'fake-llama');
    // Nothing listens here: asking the primary would fail, and take its own time
    vi.stubEnv('PRIMARY_SLM_BASE_URL', 'http://127.0.0.1:1');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('is asked again with more patience before the slower primary model is tried', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const tokens: string[] = [];
    const result = await dispatchPrompt('how many tasks?', {
      voice: true,
      preferSecondary: true,
      onToken: (d) => tokens.push(d),
      timeoutMs: 8000,
      secondaryTimeoutMs: 8000,
      firstTokenTimeoutMs: 300,
    });
    expect(result).toMatchObject({ content: 'Three tasks.', provider: 'ollama', reason: 'voice_preferred' });
    expect(posts).toBe(2);
    expect(tokens).toEqual(['Three tasks.']);
  });

  it('does not call the secondary model a third time when primary fallback also fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // Keep every secondary request stalled past both first-word deadlines; primary (127.0.0.1:1) fails too.
    const hangingServer = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return void res.end(JSON.stringify({ data: [{ id: 'fake-llama' }] }));
        }
        posts++;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      });
    });
    await new Promise<void>((resolve) => hangingServer.listen(0, '127.0.0.1', resolve));
    vi.stubEnv('SECONDARY_SLM_BASE_URL', `http://127.0.0.1:${(hangingServer.address() as AddressInfo).port}`);
    try {
      await expect(
        dispatchPrompt('how many tasks?', {
          voice: true,
          preferSecondary: true,
          onToken: () => undefined,
          timeoutMs: 1000,
          secondaryTimeoutMs: 1000,
          firstTokenTimeoutMs: 150,
        })
      ).rejects.toThrow();
      expect(posts).toBe(2);
    } finally {
      hangingServer.closeAllConnections();
      await new Promise((resolve) => hangingServer.close(resolve));
    }
  });
});

describe('the small model re-reading its prompt', () => {
  it('happens after a turn only when the start of the prompt changed (or it has been idle for minutes)', async () => {
    const { primeVoiceModel, resetVoicePrimer } = await import('../src/core/channels/voice_primer.js');
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.method === 'GET') return void res.end(JSON.stringify({ data: [{ id: 'fake-llama' }] }));
        seen.push(JSON.parse(body).messages?.[1]?.content ?? '');
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      vi.stubEnv('SECONDARY_SLM_BASE_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      vi.stubEnv('SECONDARY_SLM_MODEL', 'fake-llama');
      vi.stubEnv('VOICE_SLM_PROVIDER', 'ollama');
      vi.stubEnv('PIPELINE_VOICE_PRIME', '1');
      resetVoicePrimer();
      await expect(primeVoiceModel()).resolves.toBe(true);
      const sent = seen.length;
      // Nothing changed: no second request
      await expect(primeVoiceModel(undefined, { ifChanged: true })).resolves.toBe(false);
      expect(seen.length).toBe(sent);
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
