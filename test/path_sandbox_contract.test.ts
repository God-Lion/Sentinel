import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { validateWorkspacePath, WorkspaceSandboxViolation } from '../src/core/tools/pathSecurity.js';
import { assertNoSymlinkEscape, resolveWorkspacePath, sanitizePath } from '../src/core/runtime/tools.js';

/**
 * What the two path-sandbox checkers accept and refuse. They are pinned edge by edge because they guard file access: a refactor
 * of either must change none of these. Tests that need a link skip themselves where the OS will not create one.
 */
describe('path sandbox contract', () => {
  let root: string;
  let outside: string;

  /** A directory link (a junction on Windows, which needs no privilege). False when the OS refuses. */
  const link = (target: string, at: string): boolean => {
    for (const type of ['junction', 'dir'] as const) {
      try {
        fs.symlinkSync(target, at, type);
        return true;
      } catch {
        /* try the next kind */
      }
    }
    return false;
  };

  beforeEach(() => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-contract-'));
    root = path.join(base, 'workspace');
    outside = path.join(base, 'outside');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.txt'), 'a');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  });

  afterEach(() => {
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
  });

  describe('validateWorkspacePath', () => {
    const violation = (p: string, options?: Parameters<typeof validateWorkspacePath>[2]) => () => validateWorkspacePath(root, p, options);

    it.each([
      ['an empty path', ''],
      ['a blank path', '   '],
      ['a null byte', 'a\0b'],
      ['an encoded dot-dot', '%2e%2e/secret.txt'],
      ['an encoded null byte', 'a%00b'],
      ['an encoded leading slash', '%2fetc/passwd'],
      ['a malformed escape', '%E0%A4%A'],
      ['a posix absolute path', '/etc/passwd'],
      ['a windows absolute path', 'C:\\Windows\\win.ini'],
      ['a drive-relative path', 'C:win.ini'],
      ['a UNC path', '\\\\server\\share\\x'],
      ['a leading backslash', '\\x'],
      ['a colon (alternate data stream)', 'a.txt:stream'],
      ['a plain traversal', '../outside/secret.txt'],
      ['a traversal after a folder', 'src/../../outside/secret.txt'],
    ])('refuses %s', (_name, p) => {
      expect(violation(p)).toThrow(WorkspaceSandboxViolation);
    });

    it('names the offending path and the root on the error', () => {
      try {
        validateWorkspacePath(root, '../x');
        throw new Error('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(WorkspaceSandboxViolation);
        expect((err as WorkspaceSandboxViolation).attemptedPath).toBe('../x');
        expect((err as WorkspaceSandboxViolation).workspaceRoot).toBe(root);
        expect((err as WorkspaceSandboxViolation).code).toBe('WORKSPACE_SANDBOX_VIOLATION');
      }
    });

    it('returns the canonical path of a file that exists', () => {
      expect(validateWorkspacePath(root, 'src/a.txt')).toBe(fs.realpathSync(path.join(root, 'src', 'a.txt')));
    });

    it('returns the resolved path of one that does not exist yet, and refuses it when it must exist', () => {
      expect(validateWorkspacePath(root, 'src/new/deep.txt')).toBe(path.join(fs.realpathSync(root), 'src', 'new', 'deep.txt'));
      expect(violation('src/missing.txt', { mustExist: true })).toThrow(/does not exist/);
      expect(validateWorkspacePath(root, 'src/a.txt', { mustExist: true })).toBeTruthy();
    });

    it('refuses an existing file reached through a link that leaves the workspace', () => {
      if (!link(outside, path.join(root, 'out'))) return;
      expect(violation('out/secret.txt')).toThrow(/Symlink escape/);
    });

    it('refuses a new file under a linked folder that leaves the workspace, unless ancestors are not checked', () => {
      if (!link(outside, path.join(root, 'out'))) return;
      expect(violation('out/new.txt')).toThrow(WorkspaceSandboxViolation);
      expect(violation('out/new.txt', { checkAncestors: true })).toThrow(WorkspaceSandboxViolation);
      expect(validateWorkspacePath(root, 'out/new.txt', { checkAncestors: false })).toBe(path.join(fs.realpathSync(root), 'out', 'new.txt'));
    });

    it('allows a link that stays inside the workspace', () => {
      if (!link(path.join(root, 'src'), path.join(root, 'alias'))) return;
      expect(validateWorkspacePath(root, 'alias/a.txt')).toBe(fs.realpathSync(path.join(root, 'src', 'a.txt')));
      expect(() => validateWorkspacePath(root, 'alias/new.txt')).not.toThrow();
    });

    it('refuses a link whose target is gone when it pointed outside, and allows one that pointed inside', () => {
      const gone = path.join(path.dirname(root), 'gone');
      fs.mkdirSync(gone);
      if (!link(gone, path.join(root, 'dangling-out'))) return;
      fs.rmdirSync(gone);
      expect(violation('dangling-out')).toThrow(WorkspaceSandboxViolation);

      const goneInside = path.join(root, 'gone-inside');
      fs.mkdirSync(goneInside);
      if (!link(goneInside, path.join(root, 'dangling-in'))) return;
      fs.rmdirSync(goneInside);
      expect(() => validateWorkspacePath(root, 'dangling-in')).not.toThrow();
    });

    it('works when the root itself does not exist yet', () => {
      const missingRoot = path.join(path.dirname(root), 'not-created');
      expect(validateWorkspacePath(missingRoot, 'x.txt')).toBe(path.join(missingRoot, 'x.txt'));
      expect(() => validateWorkspacePath(missingRoot, '../x.txt')).toThrow(WorkspaceSandboxViolation);
    });
  });

  describe('resolveWorkspacePath and sanitizePath', () => {
    it('resolves a relative path inside the root, existing or not', () => {
      expect(resolveWorkspacePath(root, 'src/a.txt')).toBe(path.resolve(root, 'src', 'a.txt'));
      expect(resolveWorkspacePath(root, 'src/new.txt')).toBe(path.resolve(root, 'src', 'new.txt'));
    });

    it('refuses an empty path and a null byte', () => {
      expect(() => resolveWorkspacePath(root, '')).toThrow(/null bytes or empty/);
      expect(() => resolveWorkspacePath(root, 'a\0b')).toThrow(/null bytes or empty/);
    });

    it('refuses traversal', () => {
      expect(() => resolveWorkspacePath(root, '../outside')).toThrow(/escapes workspace root/);
      expect(() => resolveWorkspacePath(root, 'src/../../outside')).toThrow(/traversal/i);
    });

    it('refuses an absolute path, and says what to send instead when it points inside the root', () => {
      expect(() => resolveWorkspacePath(root, path.join(root, 'src', 'a.txt'))).toThrow(/use the workspace-relative path 'src\/a\.txt'/);
      expect(() => resolveWorkspacePath(root, path.join(outside, 'secret.txt'))).toThrow(/pass a path relative to the workspace root/);
      expect(() => resolveWorkspacePath(root, '/etc/passwd')).toThrow(/absolute paths are not permitted/);
      expect(() => resolveWorkspacePath(root, '\\x')).toThrow(/absolute paths are not permitted/);
    });

    it('sanitizePath wraps the same refusals as a Security Violation', () => {
      expect(() => sanitizePath('../outside', root)).toThrow(/^Security Violation: Path traversal detected/);
      expect(sanitizePath('src/a.txt', root)).toBe(path.resolve(root, 'src', 'a.txt'));
    });
  });

  describe('assertNoSymlinkEscape', () => {
    it('accepts a path inside the root, existing or not, even under folders that do not exist', async () => {
      await expect(assertNoSymlinkEscape(root, path.join(root, 'src', 'a.txt'))).resolves.toBeUndefined();
      await expect(assertNoSymlinkEscape(root, path.join(root, 'src', 'new.txt'))).resolves.toBeUndefined();
      await expect(assertNoSymlinkEscape(root, path.join(root, 'no', 'such', 'folder', 'x.txt'))).resolves.toBeUndefined();
    });

    it('refuses an existing path outside the root', async () => {
      await expect(assertNoSymlinkEscape(root, path.join(outside, 'secret.txt'))).rejects.toThrow(/^Security Violation: Symlink escape detected targeting/);
    });

    it('refuses a null byte in either argument', async () => {
      await expect(assertNoSymlinkEscape(root, 'a\0b')).rejects.toThrow(/^Security Violation: Null byte/);
      await expect(assertNoSymlinkEscape('a\0b', root)).rejects.toThrow(/^Security Violation: Null byte/);
    });

    it('creates a workspace root that is missing, then judges the path against it', async () => {
      const fresh = path.join(path.dirname(root), 'fresh-root');
      await expect(assertNoSymlinkEscape(fresh, path.join(fresh, 'x.txt'))).resolves.toBeUndefined();
      expect(fs.existsSync(fresh)).toBe(true);
    });

    it('refuses a new file under a linked folder that leaves the root', async () => {
      if (!link(outside, path.join(root, 'out'))) return;
      await expect(assertNoSymlinkEscape(root, path.join(root, 'out', 'new.txt'))).rejects.toThrow(/Security Violation: Symlink escape detected/);
      await expect(assertNoSymlinkEscape(root, path.join(root, 'out', 'secret.txt'))).rejects.toThrow(/Security Violation: Symlink escape detected targeting/);
    });

    it('allows a link that stays inside the root', async () => {
      if (!link(path.join(root, 'src'), path.join(root, 'alias'))) return;
      await expect(assertNoSymlinkEscape(root, path.join(root, 'alias', 'a.txt'))).resolves.toBeUndefined();
      await expect(assertNoSymlinkEscape(root, path.join(root, 'alias', 'new.txt'))).resolves.toBeUndefined();
    });

    it('refuses a link whose target is gone when it pointed outside the root', async () => {
      const gone = path.join(path.dirname(root), 'gone');
      fs.mkdirSync(gone);
      if (!link(gone, path.join(root, 'dangling-out'))) return;
      fs.rmdirSync(gone);
      await expect(assertNoSymlinkEscape(root, path.join(root, 'dangling-out'))).rejects.toThrow(/Security Violation: Symlink escape detected/);
    });
  });
});
