import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { describeWorkspace, resolveTargetDirectory, setWorkspaceRoot, getWorkspaceRoot, listWorkspaceDirTool, readWorkspaceFile } from '../src/core/index.js';
import { invokeTool } from '../src/core/utils/tool_helper.js';

describe('workspace briefing', () => {
  let dir: string;
  const write = async (rel: string, content = '') => {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), content);
  };

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'brief-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('names the root, explains path rules and lists what is there', async () => {
    await write('package.json', JSON.stringify({ name: 'api', scripts: { build: 'tsc', test: 'vitest' } }));
    await write('pnpm-lock.yaml');
    await write('tsconfig.json', '{}');
    await write('README.md');
    await write('app/main.ts');
    await write('node_modules/dep/index.js');

    const brief = await describeWorkspace(dir);
    expect(brief).toContain(`Workspace root: ${path.resolve(dir)}`);
    expect(brief).toContain('RELATIVE to this root');
    expect(brief).toContain('app/');
    expect(brief).toContain('package.json');
    expect(brief).not.toContain('node_modules');
    expect(brief).toContain('Node.js (pnpm) "api"');
    expect(brief).toContain('TypeScript');
    expect(brief).toContain('Scripts: build, test');
    expect(brief).toContain('README.md');
    expect(brief).toContain('graphify_* tools will answer NO_GRAPH');
  });

  it('finds sub-projects of a monorepo', async () => {
    await write('package.json', JSON.stringify({ name: 'root', workspaces: ['packages/*'] }));
    await write('packages/core-auth/package.json', JSON.stringify({ name: '@acme/core-auth' }));
    await write('packages/core-auth/app/user.ts');

    const brief = await describeWorkspace(dir);
    expect(brief).toContain('a workspace of several packages');
    expect(brief).toContain('packages/core-auth ("@acme/core-auth")');
  });

  it('says plainly when the target directory does not exist, and where a folder of that name is', async () => {
    await write('packages/core-auth/src/index.ts');
    await write('docs/readme.md');

    const brief = await describeWorkspace(dir, 'src');
    expect(brief).toContain('Target directory "src" DOES NOT EXIST');
    expect(brief).toContain('packages/core-auth/src');
  });

  it('describes a target directory that exists, and ignores the workspace-root placeholder', async () => {
    await write('src/index.ts');
    await write('src/util/a.ts');

    const brief = await describeWorkspace(dir, './src/');
    expect(brief).toContain('Target directory "src" exists. It contains: ');
    expect(brief).toContain('index.ts');
    expect(brief).toContain('util/');
    expect(await describeWorkspace(dir, 'the workspace root')).not.toContain('Target directory');
    expect(await describeWorkspace(dir, '.')).not.toContain('Target directory');
  });

  it('refuses a target outside the root', async () => {
    expect(await describeWorkspace(dir, '../elsewhere')).toContain('outside the workspace root');
  });

  it('reports a graph when the workspace has one', async () => {
    await write('graphify-out/graph.json', '{"nodes":[],"links":[]}');
    expect(await describeWorkspace(dir)).toContain('graphify_* tools describe THIS workspace');
  });

  it('says so for an empty or missing workspace, and never throws', async () => {
    expect(await describeWorkspace(dir)).toContain('The workspace is empty');
    expect(await describeWorkspace(path.join(dir, 'not-created-yet'))).toContain('does not exist yet');
  });
});

describe('workspace tools tell an agent where it is', () => {
  let dir: string;
  const previousRoot = getWorkspaceRoot();

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tools-'));
    await fs.mkdir(path.join(dir, 'empty'));
    await fs.mkdir(path.join(dir, 'app'));
    await fs.writeFile(path.join(dir, 'app', 'main.ts'), 'x');
    setWorkspaceRoot(dir);
  });
  afterEach(async () => {
    setWorkspaceRoot(previousRoot);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('reports NOT_FOUND for a folder that is not there, but SUCCESS for one that is merely empty', async () => {
    const missing = await invokeTool(listWorkspaceDirTool as any, { path: 'src' });
    expect(missing.status).toBe('NOT_FOUND');
    expect(missing.message).toContain(path.resolve(dir));

    const empty = await invokeTool(listWorkspaceDirTool as any, { path: 'empty' });
    expect(empty.status).toBe('SUCCESS');
    expect(empty.entries).toEqual([]);
  });

  it('turns an absolute path inside the root into the relative one to send instead', async () => {
    await expect(readWorkspaceFile(path.join(dir, 'app', 'main.ts'))).rejects.toThrow("use the workspace-relative path 'app/main.ts'");
  });

  it('tells the agent the root for an absolute path that is somewhere else', async () => {
    const outside = path.resolve(os.tmpdir(), 'other', 'x.ts');
    await expect(readWorkspaceFile(outside)).rejects.toThrow(`relative to the workspace root (${path.resolve(dir)})`);
  });
});

describe('workspace briefing in a multi-package workspace', () => {
  it('warns when the target directory sits beside the packages instead of inside one', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'brief-mono-'));
    try {
      for (const pkg of ['a', 'b']) {
        await fs.mkdir(path.join(dir, 'packages', pkg, 'src'), { recursive: true });
        await fs.writeFile(path.join(dir, 'packages', pkg, 'package.json'), JSON.stringify({ name: pkg }));
      }
      await fs.mkdir(path.join(dir, 'src'));
      await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'root', workspaces: ['packages/*'] }));

      expect(await describeWorkspace(dir, 'src')).toContain('outside every sub-project');
      expect(await describeWorkspace(dir, 'packages/a/src')).not.toContain('outside every sub-project');
      expect(await describeWorkspace(dir, 'packages')).not.toContain('outside every sub-project');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('resolveTargetDirectory', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'target-'));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('turns the guessed "src" into the root in a project that has no src folder (AdonisJS layout)', async () => {
    for (const d of ['app', 'config', 'start']) await fs.mkdir(path.join(dir, d));
    await fs.writeFile(path.join(dir, 'package.json'), '{}');
    expect(await resolveTargetDirectory(dir, 'src')).toBe('.');
    expect(await resolveTargetDirectory(dir, './src/')).toBe('.');
  });

  it('keeps "src" when it exists, when the workspace is empty or missing, and keeps any other folder as typed', async () => {
    expect(await resolveTargetDirectory(dir, 'src')).toBe('src');
    expect(await resolveTargetDirectory(path.join(dir, 'nope'), 'src')).toBe('src');
    await fs.writeFile(path.join(dir, 'package.json'), '{}');
    expect(await resolveTargetDirectory(dir, 'app/models')).toBe('app/models');
    await fs.mkdir(path.join(dir, 'src'));
    expect(await resolveTargetDirectory(dir, 'src')).toBe('src');
  });
});
