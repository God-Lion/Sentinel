/**
 * Progressive Content-Hashed `SKILL.md` Loader.
 *
 * Solves per-call prompt token bloat:
 * - `indexSkills()` parses ONLY YAML frontmatter and caches `{ id, name, description, triggers, tokenEstimate, contentHash }`.
 * - `renderCompactIndex()` emits a deterministic, KV-cache-friendly static prefix summary.
 * - `hydrateSkill()` lazily loads the full markdown body ONLY when a skill is matched/invoked,
 *   automatically refreshing if the file's SHA-256 content hash changed.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';

export interface SkillIndexEntry {
  id: string;
  name: string;
  description: string;
  triggers: string[];
  version?: string;
  filePath: string;
  contentHash: string;
  tokenEstimate: number;
}

export interface HydratedSkill extends SkillIndexEntry {
  body: string;
}

const MAX_SCAN_DEPTH = 4;
const MAX_SKILL_FILES = 500;

function extractFrontmatter(raw: string): { frontmatter: Record<string, unknown>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { frontmatter: {}, body: raw.trim() };
  try {
    const parsed = parseYaml(match[1]);
    return {
      frontmatter: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {},
      body: match[2].trim(),
    };
  } catch {
    return { frontmatter: {}, body: match[2].trim() };
  }
}

async function discoverSkillFiles(
  dir: string,
  depth: number,
  acc: string[]
): Promise<void> {
  if (depth > MAX_SCAN_DEPTH || acc.length >= MAX_SKILL_FILES) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (acc.length >= MAX_SKILL_FILES) break;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
      await discoverSkillFiles(full, depth + 1, acc);
    } else if (entry.name === 'SKILL.md') {
      acc.push(full);
    }
  }
}

export class ProgressiveSkillLoader {
  private readonly index = new Map<string, SkillIndexEntry>();
  private readonly bodyCache = new Map<string, { contentHash: string; body: string }>();

  /** Scans `roots` for `SKILL.md` files and indexes frontmatter metadata without retaining full bodies. */
  async indexSkills(roots: readonly string[]): Promise<SkillIndexEntry[]> {
    const files: string[] = [];
    for (const root of roots) {
      await discoverSkillFiles(path.resolve(root), 0, files);
    }
    files.sort();

    for (const filePath of files) {
      let raw: string;
      try {
        raw = await fs.readFile(filePath, 'utf8');
      } catch {
        continue;
      }
      const contentHash = createHash('sha256').update(raw, 'utf8').digest('hex');
      const { frontmatter, body } = extractFrontmatter(raw);
      const fallbackName = path.basename(path.dirname(filePath));
      const name = typeof frontmatter.name === 'string' && frontmatter.name.trim()
        ? frontmatter.name.trim()
        : fallbackName;
      const id = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
      const description = typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '';
      const triggers = Array.isArray(frontmatter.triggers)
        ? frontmatter.triggers.map((t) => String(t).toLowerCase().trim()).filter(Boolean)
        : [];
      const version = typeof frontmatter.version === 'string' ? frontmatter.version.trim() : undefined;

      this.index.set(id, {
        id,
        name,
        description,
        triggers,
        ...(version ? { version } : {}),
        filePath,
        contentHash,
        tokenEstimate: Math.max(1, Math.ceil(body.length / 4)),
      });
    }

    return this.listIndex();
  }

  listIndex(): SkillIndexEntry[] {
    return [...this.index.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  getEntry(id: string): SkillIndexEntry | undefined {
    return this.index.get(id.toLowerCase());
  }

  /** Renders a deterministic, KV-cache-friendly compact skill index for the static prompt prefix. */
  renderCompactIndex(): string {
    const items = this.listIndex();
    if (items.length === 0) return '';
    return items
      .map((s) => `- **${s.id}**: ${s.description || s.name} (~${s.tokenEstimate} tokens)`)
      .join('\n');
  }

  /** Fast O(k) trigger & description keyword matching returning top-K skill entries. */
  matchSkills(query: string, limit = 3): SkillIndexEntry[] {
    const tokens = query
      .toLowerCase()
      .split(/[^a-z0-9_-]+/)
      .filter((t) => t.length >= 2);
    if (tokens.length === 0) return [];
    const tokenSet = new Set(tokens);
    const queryLower = query.toLowerCase();

    const scored: Array<{ entry: SkillIndexEntry; score: number }> = [];
    for (const entry of this.index.values()) {
      let score = 0;
      if (queryLower.includes(entry.id) || queryLower.includes(entry.name.toLowerCase())) score += 5;
      for (const trig of entry.triggers) {
        if (queryLower.includes(trig)) score += 4;
      }
      const descWords = entry.description.toLowerCase().split(/[^a-z0-9_-]+/);
      for (const w of descWords) {
        if (tokenSet.has(w)) score += 1;
      }
      if (score > 0) scored.push({ entry, score });
    }

    return scored
      .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
      .slice(0, Math.max(1, limit))
      .map((s) => s.entry);
  }

  /** Lazily loads and caches the full markdown body for a single skill ID, refreshing if file hash changed. */
  async hydrateSkill(id: string): Promise<HydratedSkill | null> {
    const entry = this.index.get(id.toLowerCase());
    if (!entry) return null;

    const raw = await fs.readFile(entry.filePath, 'utf8');
    const actualHash = createHash('sha256').update(raw, 'utf8').digest('hex');
    const cached = this.bodyCache.get(entry.id);
    if (cached && cached.contentHash === actualHash) {
      return { ...entry, contentHash: actualHash, body: cached.body };
    }

    const { body } = extractFrontmatter(raw);
    const updated: SkillIndexEntry = {
      ...entry,
      contentHash: actualHash,
      tokenEstimate: Math.max(1, Math.ceil(body.length / 4)),
    };
    this.index.set(entry.id, updated);
    this.bodyCache.set(entry.id, { contentHash: actualHash, body });
    return { ...updated, body };
  }
}
