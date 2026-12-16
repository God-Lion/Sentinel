import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import {
  validateWorkspacePath,
  WorkspaceSandboxViolation,
} from '../src/core/tools/pathSecurity.js';

describe('Canonical Path Security & Sandboxing', () => {
  let sandboxDir: string;
  let outsideDir: string;

  beforeAll(async () => {
    sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-sandbox-'));
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-outside-'));

    // Create test files
    await fs.writeFile(path.join(outsideDir, 'secret_passwords.txt'), 'SUPER_SECRET_VALUE');
    await fs.writeFile(path.join(sandboxDir, 'valid_file.txt'), 'VALID_CONTENT');
    await fs.mkdir(path.join(sandboxDir, 'sub_dir'), { recursive: true });
    await fs.writeFile(path.join(sandboxDir, 'sub_dir', 'nested.txt'), 'NESTED_CONTENT');
  });

  afterAll(async () => {
    try {
      await fs.rm(sandboxDir, { recursive: true, force: true });
      await fs.rm(outsideDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  it('resolves valid relative paths inside the sandbox', () => {
    const resolved = validateWorkspacePath(sandboxDir, 'valid_file.txt');
    expect(resolved).toBe(path.resolve(sandboxDir, 'valid_file.txt'));
  });

  it('resolves valid nested paths inside the sandbox', () => {
    const resolved = validateWorkspacePath(sandboxDir, 'sub_dir/nested.txt');
    expect(resolved).toBe(path.resolve(sandboxDir, 'sub_dir', 'nested.txt'));
  });

  it('rejects path traversal attempting to escape via ..', () => {
    expect(() => {
      validateWorkspacePath(sandboxDir, '../../etc/passwd');
    }).toThrow(WorkspaceSandboxViolation);
  });

  it('rejects absolute paths', () => {
    expect(() => {
      validateWorkspacePath(sandboxDir, '/etc/passwd');
    }).toThrow(WorkspaceSandboxViolation);
  });

  it('rejects null byte injection in file paths', () => {
    expect(() => {
      validateWorkspacePath(sandboxDir, 'safe.txt\0/etc/passwd');
    }).toThrow(WorkspaceSandboxViolation);
  });

  it('rejects Windows drive letters or leading slashes', () => {
    expect(() => {
      validateWorkspacePath(sandboxDir, 'C:\\Windows\\System32');
    }).toThrow(WorkspaceSandboxViolation);
  });

  it('rejects symlink escaping the workspace root', async () => {
    const linkPath = path.join(sandboxDir, 'link_to_outside');
    try {
      await fs.symlink(outsideDir, linkPath, 'junction');
    } catch {
      try {
        await fs.symlink(outsideDir, linkPath, 'dir');
      } catch {
        // Symlink may require elevated rights on some Windows hosts
      }
    }

    const exists = await fs.lstat(linkPath).catch(() => null);
    if (exists) {
      expect(() => {
        validateWorkspacePath(sandboxDir, 'link_to_outside/secret_passwords.txt');
      }).toThrow(WorkspaceSandboxViolation);
    }
  });
});
