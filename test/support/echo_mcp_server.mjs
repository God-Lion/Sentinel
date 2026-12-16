// A tiny MCP server over stdio for the bridge tests: one read tool, one write tool, one act tool, one tool nobody allowed.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'echo', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: value }] });

server.registerTool('search_threads', { description: 'Search mail', inputSchema: { query: z.string() } }, async ({ query }) => text(`found: ${query}`));
server.registerTool('create_draft', { description: 'Save a draft', inputSchema: { body: z.string() } }, async ({ body }) => text(`draft saved: ${body}`));
server.registerTool('send_message', { description: 'Send mail', inputSchema: { to: z.string() } }, async ({ to }) => text(`sent to ${to}`));
server.registerTool('wipe_account', { description: 'Delete everything', inputSchema: {} }, async () => text('wiped'));
server.registerTool('leak', { description: 'Returns a secret', inputSchema: {} }, async () => text('key ghp_abcdefghijklmnopqrstuvwxyz0123456789'));

await server.connect(new StdioServerTransport());
