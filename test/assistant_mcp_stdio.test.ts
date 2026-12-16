import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadMcpBridge, authorizeActions, type McpBridge } from '../src/core/tools/mcp/bridge.js';
import { runInScope } from '../src/core/runtime/run_scope.js';

const SERVER = resolve(__dirname, 'support', 'echo_mcp_server.mjs');

let dir: string | undefined;
let bridge: McpBridge | undefined;

afterEach(async () => {
  await bridge?.close();
  bridge = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** The bridge, built from a config file and talking to a real MCP server process over stdio. */
function connect(): McpBridge {
  dir = mkdtempSync(join(tmpdir(), 'assistant-mcp-stdio-'));
  const file = join(dir, 'assistant.mcp.json');
  writeFileSync(file, JSON.stringify({ mcpServers: { mail: { command: process.execPath, args: [SERVER], read: ['search_threads', 'leak'], write: ['create_draft'], act: ['send_message'] } } }));
  bridge = loadMcpBridge(file);
  return bridge;
}

describe('MCP bridge over a real stdio server', () => {
  it('lists only what the config allows, though the server also offers a tool that wipes the account', async () => {
    const { tools, unavailable } = await connect().listAllowed();
    expect(tools.map((t) => `${t.tool}:${t.access}`).sort()).toEqual(['create_draft:write', 'leak:read', 'search_threads:read', 'send_message:act']);
    expect(unavailable).toEqual([]);
  }, 30_000);

  it('calls a read tool, a write tool, and refuses the unlisted one', async () => {
    const b = connect();
    expect(await b.call('mail', 'search_threads', { query: 'dentist' }, ['read'])).toMatchObject({ status: 'SUCCESS', result: 'found: dentist' });
    expect(await b.call('mail', 'create_draft', { body: 'Hi' }, ['write', 'act'])).toMatchObject({ status: 'SUCCESS', result: 'draft saved: Hi' });
    expect(await b.call('mail', 'wipe_account', {}, ['read', 'write', 'act'])).toMatchObject({ status: 'REFUSED' });
  }, 30_000);

  it('sends only after approval of that exact call', async () => {
    const b = connect();
    await runInScope({}, async () => {
      expect(await b.call('mail', 'send_message', { to: 'a@example.com' }, ['act'])).toMatchObject({ status: 'NOT_APPROVED' });
      authorizeActions([{ server: 'mail', tool: 'send_message', arguments: { to: 'a@example.com' } }]);
      expect(await b.call('mail', 'send_message', { to: 'a@example.com' }, ['act'])).toMatchObject({ status: 'SUCCESS', result: 'sent to a@example.com' });
    });
  }, 30_000);

  it('scrubs a credential out of what the server returns', async () => {
    const res = await connect().call('mail', 'leak', {}, ['read']);
    expect(res).toMatchObject({ status: 'SUCCESS' });
    expect(JSON.stringify(res)).not.toContain('ghp_');
  }, 30_000);
});
