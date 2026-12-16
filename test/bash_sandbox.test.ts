import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { resolveBashExecutable, runBash, setWorkspaceRoot } from '../src/core/index.js';
import { planSandbox } from '../src/core/runtime/bash.js';

const cwd = path.join(os.tmpdir(), 'ws');

describe('planSandbox', () => {
  it('runs bash on the host unless a runtime is named', () => {
    expect(planSandbox('/bin/bash', 'ls', cwd, {})).toEqual({ exe: '/bin/bash', args: ['-c', 'ls'] });
    expect(planSandbox('/bin/bash', 'ls', cwd, { PIPELINE_SANDBOX_RUNTIME: 'none' } as any).exe).toBe('/bin/bash');
  });

  it.each(['wasi', 'gvisor', 'firecracker', 'podman', 'something'])('refuses %s instead of quietly running on the host', (runtime) => {
    expect(() => planSandbox('/bin/bash', 'ls', cwd, { PIPELINE_SANDBOX_RUNTIME: runtime } as any)).toThrow(/not supported/);
  });

  it('refuses docker without an image', () => {
    expect(() => planSandbox('/bin/bash', 'ls', cwd, { PIPELINE_SANDBOX_RUNTIME: 'docker' } as any)).toThrow(/PIPELINE_SANDBOX_IMAGE/);
  });

  it('confines a docker run: no network, no capabilities, limits, read-only root, only the working folder', () => {
    const plan = planSandbox('/bin/bash', 'ls', cwd, { PIPELINE_SANDBOX_RUNTIME: 'docker', PIPELINE_SANDBOX_IMAGE: 'node:22-bookworm' } as any, 'c1');
    const a = plan.args;
    expect(plan.exe).toBe('docker');
    expect(plan.container).toBe('c1');
    const after = (flag: string) => a[a.indexOf(flag) + 1];
    expect(after('--network')).toBe('none');
    expect(after('--cap-drop')).toBe('ALL');
    expect(after('--security-opt')).toBe('no-new-privileges');
    expect(after('--memory')).toBe('2g');
    expect(after('--cpus')).toBe('2');
    expect(after('--pids-limit')).toBe('256');
    expect(a).toContain('--read-only');
    expect(a).not.toContain('--privileged');
    // exactly one mount, of the working folder
    expect(a.filter((x) => x === '-v')).toHaveLength(1);
    expect(after('-v')).toBe(`${cwd}:/workspace`);
    // the host's environment is not passed through
    expect(a.filter((x) => x === '-e').length).toBeGreaterThan(0);
    expect(a.join(' ')).not.toMatch(/API_KEY|TOKEN|SECRET/i);
  });

  it('passes the command as one argument, whatever it contains', () => {
    const command = `echo "a"; rm -rf / # ' --privileged --network host`;
    const a = planSandbox('/bin/bash', command, cwd, { PIPELINE_SANDBOX_RUNTIME: 'docker', PIPELINE_SANDBOX_IMAGE: 'img' } as any).args;
    expect(a.slice(-4)).toEqual(['img', 'bash', '-c', command]);
    expect(a.filter((x) => x === '--network')).toHaveLength(1);
    expect(a).not.toContain('--privileged');
  });

  it('gives the container a network and other limits only when asked', () => {
    const a = planSandbox('/bin/bash', 'npm i', cwd, {
      PIPELINE_SANDBOX_RUNTIME: 'docker',
      PIPELINE_SANDBOX_IMAGE: 'img',
      PIPELINE_SANDBOX_NETWORK: '1',
      PIPELINE_SANDBOX_MEMORY: '512m',
    } as any).args;
    expect(a[a.indexOf('--network') + 1]).toBe('bridge');
    expect(a[a.indexOf('--memory') + 1]).toBe('512m');
  });
});

const bashPath = await resolveBashExecutable();
const withBash = bashPath ? it : it.skip;

describe('run_bash with a sandbox setting', () => {
  let root: string;
  const saved = { runtime: process.env.PIPELINE_SANDBOX_RUNTIME, image: process.env.PIPELINE_SANDBOX_IMAGE };
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sandbox-'));
    setWorkspaceRoot(root);
  });
  afterEach(() => {
    for (const [k, v] of [['PIPELINE_SANDBOX_RUNTIME', saved.runtime], ['PIPELINE_SANDBOX_IMAGE', saved.image]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  afterAll(() => fs.rm(root, { recursive: true, force: true }));

  withBash('does not run the command when the runtime is not one it can honour', async () => {
    process.env.PIPELINE_SANDBOX_RUNTIME = 'firecracker';
    const result = await runBash({ command: 'echo should-not-run > marker.txt' });
    expect(result.status).toBe('BLOCKED');
    expect(result.error).toMatch(/not supported/);
    await expect(fs.access(path.join(root, 'marker.txt'))).rejects.toThrow();
  });

  withBash('does not run the command when docker has no image', async () => {
    process.env.PIPELINE_SANDBOX_RUNTIME = 'docker';
    delete process.env.PIPELINE_SANDBOX_IMAGE;
    const result = await runBash({ command: 'echo should-not-run > marker.txt' });
    expect(result.status).toBe('BLOCKED');
    await expect(fs.access(path.join(root, 'marker.txt'))).rejects.toThrow();
  });
});
