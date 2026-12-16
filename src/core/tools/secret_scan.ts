/**
 * Scans a directory tree for hardcoded credentials. This is a real check, not a stand-in: it
 * reads the files and reports where secrets appear. Findings carry the file, line and kind of
 * secret but never the secret itself, so results are safe to log and return to a browser.
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import { SECRET_VALUE_PATTERNS } from '../telemetry/log_sanitizer.js';

export interface SecretFinding {
  file: string;
  line: number;
  kind: string;
}

export interface SecretScanResult {
  root: string;
  scannedFiles: number;
  skippedLarge: number;
  truncated: boolean;
  findings: SecretFinding[];
}

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.turbo', '.cache', 'graphify-out']);
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|7z|woff2?|ttf|otf|eot|mp[34]|mov|exe|dll|so|dylib|bin|db|sqlite|lock)$/i;
/** `.env*` files are the sanctioned, gitignored place for secrets, so they are not "hardcoded" ones. */
const SANCTIONED_SECRET_FILE = /^\.env(\..*)?$/i;

/** Names line up with SECRET_VALUE_PATTERNS, in order. */
const PATTERN_KINDS = ['api-key (sk-)', 'google-api-key', 'github-token', 'aws-access-key', 'slack-token'];

const KINDS: Array<{ kind: string; regex: RegExp }> = [
  ...SECRET_VALUE_PATTERNS.map((p, i) => ({
    kind: PATTERN_KINDS[i] ?? 'api-key',
    // The shared patterns are global (stateful); use a fresh non-global copy for per-line tests
    regex: new RegExp(p.regex.source),
  })),
  { kind: 'private-key', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY(?: BLOCK)?-----/ },
];

export async function scanDirectoryForSecrets(
  root: string,
  options: { maxFiles?: number; maxFileBytes?: number } = {}
): Promise<SecretScanResult> {
  const maxFiles = options.maxFiles ?? 3000;
  const maxFileBytes = options.maxFileBytes ?? 1024 * 1024;
  const result: SecretScanResult = { root, scannedFiles: 0, skippedLarge: 0, truncated: false, findings: [] };

  const walk = async (dir: string): Promise<void> => {
    let entries: Array<import('fs').Dirent>;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (result.truncated) return;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) await walk(full);
        continue;
      }
      if (SANCTIONED_SECRET_FILE.test(entry.name) || BINARY_EXT.test(entry.name)) continue;

      if (result.scannedFiles >= maxFiles) {
        result.truncated = true;
        return;
      }

      const stats = await fs.stat(full);
      if (stats.size > maxFileBytes) {
        result.skippedLarge++;
        continue;
      }

      result.scannedFiles++;
      const lines = (await fs.readFile(full, 'utf-8')).split(/\r?\n/);
      lines.forEach((text, i) => {
        for (const { kind, regex } of KINDS) {
          if (regex.test(text)) {
            result.findings.push({ file: path.relative(root, full).split(path.sep).join('/'), line: i + 1, kind });
          }
        }
      });
    }
  };

  await walk(root);
  return result;
}
