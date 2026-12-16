import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyMcpTool } from '../src/core/tools/mcp/classifier.js';
import { normalizeMcpConfig, loadAndNormalizeMcpConfig } from '../src/core/tools/mcp/normalizer.js';
import { buildMcpCatalog } from '../src/core/tools/mcp/catalog.js';
import { McpBridge, parseMcpConfig } from '../src/core/tools/mcp/bridge.js';

const GITHUB_TOKEN = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`;
const CTX_KEY = 'ctx7sk-0123456789abcdef-0123';

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const writeConfig = (config: unknown): string => {
  dir = mkdtempSync(join(tmpdir(), 'mcp-catalog-'));
  const file = join(dir, '.mcp.json');
  writeFileSync(file, typeof config === 'string' ? config : JSON.stringify(config));
  return file;
};

describe('classifyMcpTool', () => {
  it.each([
    ['git', 'git_push'],
    ['github', 'push_files'],
    ['github', 'merge_pull_request'],
    ['github', 'fork_repository'],
    ['redis', 'hset'],
    ['github', 'createIssue'],
    ['github', 'create-pull-request'],
    ['chrome-devtools', 'click'],
    ['somewhere', 'frobnicate'],
  ])('treats %s %s as a state mutation, including names it has never seen', (server, tool) => {
    expect(classifyMcpTool(server, tool).riskTier).toBe('STATE_MUTATION');
  });

  it.each([
    ['github', 'get_file_contents', 'READ_ONLY'],
    ['github', 'searchRepositories', 'READ_ONLY'],
    ['git', 'git_diff', 'READ_ONLY'],
    ['chrome-devtools', 'take_snapshot', 'ENVIRONMENT_PROBE'],
    ['chrome-devtools', 'list_console_messages', 'ENVIRONMENT_PROBE'],
    ['context7', 'query-docs', 'EXTERNAL_NETWORK'],
    ['somewhere', 'fetch_web_page', 'EXTERNAL_NETWORK'],
  ] as const)('puts %s %s in %s', (server, tool, tier) => {
    expect(classifyMcpTool(server, tool).riskTier).toBe(tier);
  });

  it('reads network hints from a description with spaces in it', () => {
    expect(classifyMcpTool('docs', 'lookup_docs', 'Search the web for documentation').riskTier).toBe('EXTERNAL_NETWORK');
  });

  it('does not let a description that mentions deleting turn a lookup into a mutation', () => {
    expect(classifyMcpTool('notes', 'get_note', 'Returns a note. Does not delete or update anything.').riskTier).toBe('READ_ONLY');
  });
});

describe('normalizeMcpConfig', () => {
  it('keeps the working duplicate when the other copy still has a placeholder in it', () => {
    const { servers } = normalizeMcpConfig({
      mcpServers: {
        'chrome-devtools': { command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest', '--browser-url=http://[IP_ADDRESS]'] },
        'chrome-devtools-mcp': { command: 'npx', args: ['-y', 'chrome-devtools-mcp@latest'] },
      },
    });
    expect(servers).toHaveLength(1);
    expect(servers[0].id).toBe('chrome-devtools');
    expect(servers[0].rawArgs).toEqual(['-y', 'chrome-devtools-mcp@latest']);
    expect(servers[0].problem).toBeUndefined();
  });

  it('flags a placeholder that has no working twin', () => {
    const { servers } = normalizeMcpConfig({ mcpServers: { cdp: { command: 'npx', args: ['--browser-url=http://[IP_ADDRESS]'] } } });
    expect(servers[0].problem).toMatch(/placeholder/);
  });

  it('reports a malformed file instead of throwing', async () => {
    const result = await loadAndNormalizeMcpConfig(writeConfig('{ not json'));
    expect(result.servers).toEqual([]);
    expect(result.error).toBeTruthy();
  });
});

describe('buildMcpCatalog', () => {
  const config = {
    mcpServers: {
      graphify: { command: 'python', args: ['-m', 'graphify.serve', 'graphify-out/graph.json'] },
      context7: { command: 'node', args: ['ctx.js', '--api-key', CTX_KEY] },
      github: { command: 'node', args: ['gh.js'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: GITHUB_TOKEN } },
      safe: { command: 'node', args: ['safe.js'], env: { API_TOKEN: '${SAFE_TOKEN}' } },
      mnemory: { type: 'streamable-http', url: 'http://localhost:8050/mcp', headers: { 'X-Agent-Id': 'me' } },
      mysql: { command: 'uvx', args: ['mysql-mcp-server'], disabled: true },
    },
  };

  it('lists every server without starting any, and marks the disabled one', async () => {
    const catalog = await buildMcpCatalog(writeConfig(config));
    expect(catalog.totalServersConfigured).toBe(6);
    expect(catalog.onlineServersCount).toBe(0);
    expect(Object.fromEntries(catalog.servers.map((s) => [s.serverName, s.status]))).toMatchObject({ graphify: 'CONFIGURED_UNCONNECTED', mysql: 'DISABLED', mnemory: 'CONFIGURED_UNCONNECTED' });
  });

  it('names the entries that hold a credential, without repeating it anywhere', async () => {
    const catalog = await buildMcpCatalog(writeConfig(config));
    expect(catalog.findings.some((f) => f.startsWith('context7:'))).toBe(true);
    expect(catalog.findings.some((f) => f.startsWith('github:') && f.includes('GITHUB_PERSONAL_ACCESS_TOKEN'))).toBe(true);
    expect(catalog.findings.some((f) => f.startsWith('safe:'))).toBe(false);
    const text = JSON.stringify(catalog);
    expect(text).not.toContain(GITHUB_TOKEN);
    expect(text).not.toContain(CTX_KEY);
  });

  it('accepts credentials written as ${NAME} references, in an argument, a header string, an env and a header', async () => {
    const catalog = await buildMcpCatalog(
      writeConfig({
        mcpServers: {
          ctx: { command: 'node', args: ['ctx.js', '--api-key', '${CONTEXT7_API_KEY}'] },
          stitch: { command: 'npx', args: ['mcp-remote', '--header', 'X-Goog-Api-Key: ${STITCH_API_KEY}'] },
          gh: { command: 'node', args: ['gh.js'], env: { GITHUB_PERSONAL_ACCESS_TOKEN: '${GITHUB_PERSONAL_ACCESS_TOKEN}' } },
          web: { url: 'https://example.com/mcp', headers: { Authorization: 'Bearer ${WEB_TOKEN}' } },
        },
      })
    );
    expect(catalog.findings).toEqual([]);
    expect(catalog.status).toBe('SUCCESS');
  });

  it('is an error, not a crash, when the file is not JSON', async () => {
    const catalog = await buildMcpCatalog(writeConfig('nope'));
    expect(catalog.status).toBe('ERROR');
    expect(catalog.servers).toEqual([]);
  });
});

describe('the bridge status', () => {
  it('masks the value after a credential flag even when it matches no known key format', () => {
    const { servers } = parseMcpConfig({ mcpServers: { svc: { command: 'node', args: ['svc.js', '--api-key', 'plain-looking-value'] } } });
    const bridge = new McpBridge(new Map(servers.map((s) => [s.id, s])));
    expect(JSON.stringify(bridge.status())).not.toContain('plain-looking-value');
  });
});
