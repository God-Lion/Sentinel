import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import {
  setWorkspaceRoot,
  getWorkspaceRoot,
  resolveWorkspacePath,
  assertNoSymlinkEscape,
  readWorkspaceFile,
  writeWorkspaceFile,
  listWorkspaceDir,
  readWorkspaceFileTool,
  writeWorkspaceFileTool,
  listWorkspaceDirTool,
  MAX_WORKSPACE_FILE_SIZE,
  MAX_READ_CHARS,
} from '../src/core/index.js';

describe('Serafort Sandboxed Filesystem Tools & Security Guardrails', () => {
  let sandboxDir: string;
  let outsideDir: string;

  beforeAll(async () => {
    sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-sandbox-'));
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-outside-'));
    setWorkspaceRoot(sandboxDir);

    // Create a sensitive file outside the sandbox
    await fs.writeFile(path.join(outsideDir, 'secret_passwords.txt'), 'SUPER_SECRET_VALUE');
  });

  afterAll(async () => {
    try {
      await fs.rm(sandboxDir, { recursive: true, force: true });
      await fs.rm(outsideDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  describe('Path Traversal Resistance', () => {
    it('rejects path traversal attempting to escape via ..', async () => {
      await expect(
        readWorkspaceFileTool({ path: '../../etc/passwd' })
      ).rejects.toThrow(/traversal/i);
    });

    it('rejects absolute paths', async () => {
      await expect(
        readWorkspaceFileTool({ path: '/etc/passwd' })
      ).rejects.toThrow(/traversal|absolute/i);
    });

    it('rejects null byte injection in file paths', async () => {
      await expect(
        readWorkspaceFileTool({ path: 'safe.txt\0/etc/passwd' })
      ).rejects.toThrow(/invalid path|null byte/i);
    });

    it('rejects write operations attempting path traversal', async () => {
      await expect(
        writeWorkspaceFileTool({ path: '../escape.txt', content: 'hacked' })
      ).rejects.toThrow(/traversal/i);
    });

    it('rejects directory listing attempting path traversal', async () => {
      await expect(
        listWorkspaceDirTool({ path: '../../' })
      ).rejects.toThrow(/traversal/i);
    });
  });

  describe('Symlink Escape Prevention', () => {
    it('rejects symlink escape when link points outside workspace', async () => {
      const symlinkPath = path.join(sandboxDir, 'link-to-outside');
      try {
        await fs.symlink(outsideDir, symlinkPath, 'junction');
      } catch (err: any) {
        // Fallback for non-elevated symlink on Windows
        try {
          await fs.symlink(outsideDir, symlinkPath, 'dir');
        } catch {
          // If symlink creation not permitted by OS policy, test the assertNoSymlinkEscape directly
        }
      }

      // Check if symlink was successfully created
      const exists = await fs.lstat(symlinkPath).catch(() => null);
      if (exists) {
        await expect(
          readWorkspaceFileTool({ path: 'link-to-outside/secret_passwords.txt' })
        ).rejects.toThrow(/escape/i);
      } else {
        // Directly test assertNoSymlinkEscape function
        await expect(
          assertNoSymlinkEscape(sandboxDir, path.join(outsideDir, 'secret_passwords.txt'))
        ).rejects.toThrow(/escape/i);
      }
    });
  });

  describe('Max File Size Constraints & Sanitization', () => {
    it('successfully writes and reads legitimate files inside sandbox', async () => {
      const writeRes = await writeWorkspaceFileTool({
        path: 'src/config/app.ts',
        content: 'export const APP_NAME = "Serafort";',
      });
      expect(writeRes.status).toBe('SUCCESS');
      expect(writeRes.filePath).toBe('src/config/app.ts');

      const readRes = await readWorkspaceFileTool({
        path: 'src/config/app.ts',
      });
      expect(readRes.status).toBe('SUCCESS');
      expect(readRes.content).toBe('export const APP_NAME = "Serafort";');
    });

    it('pages a file larger than one read instead of returning it whole', async () => {
      const big = 'abcdefghij'.repeat(MAX_READ_CHARS / 10 + 5000); // 1.5x the per-call cap, under the file-size limit
      await writeWorkspaceFileTool({ path: 'generated/graph.json', content: big });

      const first = await readWorkspaceFileTool({ path: 'generated/graph.json' });
      expect(first.status).toBe('TRUNCATED');
      expect(first.content.length).toBe(MAX_READ_CHARS);
      expect(first.totalChars).toBe(big.length);
      expect(first.nextOffset).toBe(MAX_READ_CHARS);

      const second = await readWorkspaceFileTool({ path: 'generated/graph.json', offset: first.nextOffset });
      expect(second.status).toBe('SUCCESS');
      expect(first.content + second.content).toBe(big);
    });

    it('rejects file writes exceeding maximum allowed size', async () => {
      const hugeBuffer = 'x'.repeat(MAX_WORKSPACE_FILE_SIZE + 100);
      await expect(
        writeWorkspaceFileTool({
          path: 'huge_file.bin',
          content: hugeBuffer,
        })
      ).rejects.toThrow(/exceeds maximum allowed size/i);
    });

    it('lists directory contents accurately within sandbox', async () => {
      await writeWorkspaceFile('docs/intro.md', '# Welcome');
      await writeWorkspaceFile('docs/license.md', '# License');

      const listRes = await listWorkspaceDirTool({ path: 'docs' });
      expect(listRes.status).toBe('SUCCESS');
      const names = listRes.entries.map((e: any) => e.name);
      expect(names).toContain('intro.md');
      expect(names).toContain('license.md');
    });
  });
});
