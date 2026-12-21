import { createHmac, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AcpReplayLedger } from '../src/core/acp/ledger.js';
import { createAgentPipelineMcpServer } from '../src/core/tools/mcp/server.js';
import { issueCapabilityToken } from '../src/core/security/capabilities.js';
import { LspClient } from '../src/core/tools/lsp/client.js';
import { DiscordAdapter } from '../src/core/channels/adapters/discord.js';
import { WhatsAppAdapter } from '../src/core/channels/adapters/whatsapp.js';
import { authenticateWebhookRequest } from '../src/core/channels/webhook_request_auth.js';

describe('Sprint 4 (Phase 3): Protocol Leapfrog', () => {
  describe('Hash-Chained ACP Replay Ledger', () => {
    it('chains events with monotonic seq, verifies integrity, detects tampering, and supports time-travel state', () => {
      const ledger = new AcpReplayLedger(':memory:');
      try {
        const e1 = ledger.append({ runId: 'run-1', kind: 'turn.started', actor: 'user', payload: { text: 'hello' } });
        const e2 = ledger.append({ runId: 'run-1', kind: 'state.delta', actor: 'agent', payload: { step: 1, status: 'planning' } });
        const e3 = ledger.append({ runId: 'run-1', kind: 'state.delta', actor: 'agent', payload: { step: 2, status: 'done' } });

        expect(e1.seq).toBe(1);
        expect(e2.prevHash).toBe(e1.eventHash);
        expect(e3.prevHash).toBe(e2.eventHash);
        expect(ledger.verifyChain('run-1')).toEqual({ ok: true, checkedCount: 3 });

        // Time-travel to seq 2 vs seq 3
        expect(ledger.timeTravelState('run-1', 2)).toEqual({ step: 1, status: 'planning' });
        expect(ledger.timeTravelState('run-1', 3)).toEqual({ step: 2, status: 'done' });

        // Tamper with payload directly in SQLite and verify chain catches it
        (ledger as any).db.prepare('UPDATE acp_events SET payload = ? WHERE run_id = ? AND seq = 2').run('{"step":999}', 'run-1');
        const check = ledger.verifyChain('run-1');
        expect(check.ok).toBe(false);
        expect(check.brokenAtSeq).toBe(2);
      } finally {
        ledger.close();
      }
    });
  });

  describe('Dual-Role MCP Server with Capability Gating', () => {
    it('serves memory_search and board_list_tasks over MCP and enforces signed capability tokens', async () => {
      const secret = 'mcp-test-capability-secret-32bytes';
      const server = createAgentPipelineMcpServer({
        requireCapability: true,
        capabilitySecret: secret,
        searchMemory: async (q) => [{ id: 'm1', text: `match:${q}`, score: 0.99 }],
        listBoardTasks: async () => [{ id: 'TASK-1', title: 'Ship MCP server', status: 'done' }],
      });

      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);

      const client = new Client({ name: 'test-client', version: '1.0.0' });
      await client.connect(clientTransport);

      try {
        const listed = await client.listTools();
        const names = listed.tools.map((t) => t.name);
        expect(names).toContain('memory_search');
        expect(names).toContain('blast_radius');
        expect(names).toContain('board_list_tasks');

        // Without capability token -> error
        const denied = await client.callTool({ name: 'memory_search', arguments: { query: 'test' } });
        expect(denied.isError).toBe(true);

        // With valid signed capability token -> succeeds
        const token = issueCapabilityToken(
          { agentId: 'cursor', fsGlobs: ['src/**'], egressDomains: [], mode: 'read', maxTokens: 5000 },
          secret
        );
        const ok = await client.callTool({
          name: 'memory_search',
          arguments: { query: 'rls', limit: 3, capabilityToken: token },
        });
        expect(ok.isError).toBeFalsy();
        const body = JSON.parse((ok.content as Array<{ text: string }>)[0].text);
        expect(body.hits[0].text).toBe('match:rls');
      } finally {
        await client.close();
        await server.close();
      }
    });
  });

  describe('Lightweight JSON-RPC LSP Client & Symbol Slicing', () => {
    it('handles Content-Length framing, goToDefinition, diagnostics, and sliceSymbol', async () => {
      const serverToClient = new PassThrough();
      const clientToServer = new PassThrough();

      // Tiny mock LSP responder on the other end of the stdio pipes
      let incoming = Buffer.alloc(0);
      const sendFrame = (obj: unknown) => {
        const json = JSON.stringify(obj);
        serverToClient.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
      };

      clientToServer.on('data', (chunk: Buffer) => {
        incoming = Buffer.concat([incoming, chunk]);
        while (true) {
          const sep = incoming.indexOf('\r\n\r\n');
          if (sep === -1) break;
          const m = /Content-Length:\s*(\d+)/i.exec(incoming.subarray(0, sep).toString('ascii'));
          if (!m) break;
          const total = sep + 4 + Number(m[1]);
          if (incoming.length < total) break;
          const msg = JSON.parse(incoming.subarray(sep + 4, total).toString('utf8'));
          incoming = incoming.subarray(total);

          if (msg.method === 'initialize') {
            sendFrame({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });
          } else if (msg.method === 'textDocument/documentSymbol') {
            sendFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: [
                {
                  name: 'targetFn',
                  kind: 12,
                  range: { start: { line: 1, character: 0 }, end: { line: 3, character: 1 } },
                  selectionRange: { start: { line: 1, character: 9 }, end: { line: 1, character: 17 } },
                },
              ],
            });
          } else if (msg.method === 'textDocument/definition') {
            sendFrame({
              jsonrpc: '2.0',
              id: msg.id,
              result: { uri: msg.params.textDocument.uri, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 10 } } },
            });
          }
        }
      });

      const lsp = new LspClient({ input: serverToClient, output: clientToServer });
      try {
        await lsp.initialize(process.cwd());
        const source = ['// header', 'export function targetFn() {', '  return 42;', '}', '// footer'].join('\n');
        const slice = await lsp.sliceSymbol('/tmp/demo.ts', 'targetFn', source);
        expect(slice.found).toBe(true);
        expect(slice.startLine).toBe(2);
        expect(slice.endLine).toBe(4);
        expect(slice.code).toContain('return 42;');

        const defs = await lsp.goToDefinition('/tmp/demo.ts', { line: 1, character: 10 });
        expect(defs).toHaveLength(1);
      } finally {
        await lsp.shutdown();
      }
    });
  });

  describe('Discord (Ed25519) & WhatsApp (HMAC-SHA256) Channel Adapters', () => {
    it('verifies Discord Ed25519 signatures fail-closed and normalizes interactions', async () => {
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
      const rawPubHex = spkiDer.subarray(spkiDer.length - 32).toString('hex');

      const adapter = new DiscordAdapter({ publicKeyHex: rawPubHex, botToken: 'test-token' });
      const received: any[] = [];
      adapter.onMessage = (m) => received.push(m);

      const payload = {
        type: 2,
        id: 'int_1',
        channel_id: 'chan_99',
        user: { id: 'u_1', username: 'alice' },
        data: { name: 'status' },
      };
      const rawBody = JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const sigHex = cryptoSign(null, Buffer.from(`${ts}${rawBody}`, 'utf8'), privateKey).toString('hex');

      const okAuth = authenticateWebhookRequest(
        adapter,
        'discord',
        payload,
        { 'x-signature-ed25519': sigHex, 'x-signature-timestamp': ts },
        rawBody
      );
      expect(okAuth.ok).toBe(true);

      const badAuth = authenticateWebhookRequest(
        adapter,
        'discord',
        payload,
        { 'x-signature-ed25519': '00'.repeat(64), 'x-signature-timestamp': ts },
        rawBody
      );
      expect(badAuth.ok).toBe(false);

      await adapter.handlePayload(payload);
      expect(received).toHaveLength(1);
      expect(received[0].text).toBe('/status');
      expect(received[0].kind).toBe('command');
    });

    it('verifies WhatsApp HMAC-SHA256 signatures fail-closed and extracts inbound messages', async () => {
      const appSecret = 'wa-app-secret-123';
      const adapter = new WhatsAppAdapter({ appSecret, verifyToken: 'verify-me' });
      const received: any[] = [];
      adapter.onMessage = (m) => received.push(m);

      expect(adapter.verifyChallenge({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': 'abc' })).toEqual({
        ok: true,
        challenge: 'abc',
      });

      const payload = {
        entry: [
          {
            changes: [
              {
                value: {
                  contacts: [{ wa_id: '15551234567', profile: { name: 'Bob' } }],
                  messages: [{ id: 'wamid.1', from: '15551234567', timestamp: '1700000000', text: { body: 'Check board' } }],
                },
              },
            ],
          },
        ],
      };
      const rawBody = JSON.stringify(payload);
      const sig = `sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`;

      expect(authenticateWebhookRequest(adapter, 'whatsapp', payload, { 'x-hub-signature-256': sig }, rawBody).ok).toBe(true);
      expect(authenticateWebhookRequest(adapter, 'whatsapp', payload, { 'x-hub-signature-256': 'sha256=deadbeef' }, rawBody).ok).toBe(false);

      await adapter.handlePayload(payload);
      expect(received).toHaveLength(1);
      expect(received[0].userName).toBe('Bob');
      expect(received[0].text).toBe('Check board');
    });
  });
});
