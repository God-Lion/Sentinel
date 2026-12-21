import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  RemoteNodeHost,
  RemoteNodeClient,
  RemoteEd25519WorkerClient,
  createArtifactDelta,
} from '../src/core/workers/index.js';
import { generateDeviceKeyPair } from '../src/core/security/dpop.js';
import { issueCapabilityToken } from '../src/core/security/capabilities.js';
import { composeKernel, DEFAULT_LEGO_KITS } from '../src/core/kernel/index.js';

describe('compute:node-host — Remote Node MCP Host', () => {
  it('enforces workspaceRoot confinement, allowlists, and maxOutputBytes on local node tools', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentp-node-host-'));
    try {
      mkdirSync(join(root, 'docs'), { recursive: true });
      writeFileSync(join(root, 'docs', 'hello.txt'), 'Hello from remote node!', 'utf8');
      writeFileSync(join(root, 'docs', 'big.txt'), 'A'.repeat(4096), 'utf8');

      const host = new RemoteNodeHost({
        nodeId: 'gpu-box-1',
        workspaceRoot: root,
        maxOutputBytes: 1024,
      });

      const client = new RemoteNodeClient(host.createLocalTransport());

      const ping = await client.ping();
      expect(ping.ok).toBe(true);
      expect(ping.nodeId).toBe('gpu-box-1');

      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(
        expect.arrayContaining(['node_info', 'node_read_file', 'node_list_dir'])
      );

      // Valid confined read
      const readOk = await client.callTool<{ content: string; truncated: boolean }>('node_read_file', {
        path: 'docs/hello.txt',
      });
      expect(readOk.ok).toBe(true);
      if (readOk.ok) {
        expect(readOk.output.content).toBe('Hello from remote node!');
        expect(readOk.output.truncated).toBe(false);
      }

      // Truncated read enforcing maxOutputBytes
      const readBig = await client.callTool<{ byteLength: number; truncated: boolean }>('node_read_file', {
        path: 'docs/big.txt',
      });
      expect(readBig.ok).toBe(true);
      if (readBig.ok) {
        expect(readBig.output.truncated).toBe(true);
        expect(readBig.output.byteLength).toBe(1024);
      }

      // Path traversal escape refused
      const traversal = await client.callTool('node_read_file', { path: '../../etc/passwd' });
      expect(traversal.ok).toBe(false);
      if (!traversal.ok) {
        expect(traversal.error).toMatch(/escapes workspaceRoot/i);
      }

      // Directory listing
      const dir = await client.callTool<{ entries: Array<{ name: string }> }>('node_list_dir', { path: 'docs' });
      expect(dir.ok).toBe(true);
      if (dir.ok) {
        expect(dir.output.entries.map((e) => e.name)).toEqual(expect.arrayContaining(['hello.txt', 'big.txt']));
      }

      await client.close();
      await host.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves node tools over mutual-Ed25519 DPoP daemon with capability-token gating & allowlists', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentp-node-ed25519-'));
    const secret = 'test-node-host-capability-secret';
    try {
      writeFileSync(join(root, 'notes.md'), 'Secret notes', 'utf8');

      const coordinatorIdentity = await generateDeviceKeyPair('coord-1');
      const workerIdentity = await generateDeviceKeyPair('worker-node-1');

      const host = new RemoteNodeHost({
        nodeId: 'worker-node-1',
        workspaceRoot: root,
        requireCapability: true,
        capabilitySecret: secret,
        allowedTools: ['node_info', 'node_read_file', 'echo_delta'],
      });

      host.registerTool({
        name: 'echo_delta',
        description: 'Echoes artifact deltas received by the remote node.',
        requiredAction: 'none',
        execute: async (_args, ctx) => ({
          deltaCount: ctx.artifactDeltas?.length ?? 0,
          firstPath: ctx.artifactDeltas?.[0]?.path,
        }),
      });

      const baseUrl = await host.startDaemon({
        workerIdentity,
        coordinatorIssuerPublicKey: coordinatorIdentity.publicKey,
      });

      const transport = new RemoteEd25519WorkerClient({
        baseUrl,
        coordinatorIdentity,
        workerPublicKey: workerIdentity.publicKey,
      });
      const client = new RemoteNodeClient(transport);

      try {
        // node_list_dir is NOT in allowedTools
        const listed = await client.listTools();
        expect(listed.map((t) => t.name)).toEqual(['node_info', 'node_read_file', 'echo_delta']);

        // Missing capability token -> refused
        const noCap = await client.callTool('node_read_file', { path: 'notes.md' });
        expect(noCap.ok).toBe(false);
        if (!noCap.ok) expect(noCap.error).toMatch(/Missing required signed capabilityToken/i);

        // Valid signed capability token scoped to *.md
        const capToken = issueCapabilityToken(
          {
            agentId: 'coord-1',
            fsGlobs: ['*.md'],
            egressDomains: [],
            mode: 'read',
            maxTokens: 1000,
          },
          secret
        );

        const okRead = await client.callTool<{ content: string }>(
          'node_read_file',
          { path: 'notes.md' },
          { capabilityToken: capToken }
        );
        expect(okRead.ok).toBe(true);
        if (okRead.ok) {
          expect(okRead.output.content).toBe('Secret notes');
          expect(okRead.workerId).toBe(workerIdentity.deviceId);
        }

        // SHA-256 verified artifact delta passed to custom tool
        const deltaRes = await client.callTool<{ deltaCount: number; firstPath: string }>(
          'echo_delta',
          {},
          {
            capabilityToken: capToken,
            artifactDeltas: [createArtifactDelta('patch.diff', '+hello')],
          }
        );
        expect(deltaRes.ok).toBe(true);
        if (deltaRes.ok) {
          expect(deltaRes.output).toEqual({ deltaCount: 1, firstPath: 'patch.diff' });
        }

        // Disallowed tool rejected
        const blockedTool = await client.callTool('node_list_dir', { path: '.' }, { capabilityToken: capToken });
        expect(blockedTool.ok).toBe(false);
        if (!blockedTool.ok) expect(blockedTool.error).toMatch(/not permitted by node allowlist/i);
      } finally {
        await client.close();
        await host.stop();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('exposes an McpServer facade and boots lazily in strict kernel mode (excluded from lean-colab)', async () => {
    expect(DEFAULT_LEGO_KITS['lean-colab']).not.toContain('compute:node-host');
    expect(DEFAULT_LEGO_KITS.distributed).toContain('compute:node-host');

    const { kernel, skipped } = composeKernel(['sec:identity', 'compute:remote', 'compute:node-host'], {
      strict: true,
    });
    expect(skipped).toEqual([]);

    const boot = await kernel.boot();
    expect(boot.deferred).toContain('compute:node-host');

    const cap = await kernel.getCapability<{ host: RemoteNodeHost }>('compute:node-host');
    expect(cap.host).toBeInstanceOf(RemoteNodeHost);

    const mcpServer = cap.host.createMcpServer();
    expect(mcpServer).toBeDefined();
    await mcpServer.close();

    expect(kernel.getTool('node_host_list_tools')).toBeDefined();
    expect(kernel.getTool('node_host_call_tool')).toBeDefined();

    await kernel.shutdown();
    expect(kernel.getTool('node_host_list_tools')).toBeUndefined();
    expect(kernel.getTool('node_host_call_tool')).toBeUndefined();
  });
});
