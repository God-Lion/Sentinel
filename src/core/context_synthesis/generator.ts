import * as fs from 'node:fs';
import * as path from 'node:path';

export interface ContextSynthesisOptions {
  maxDepth?: number;
  maxFiles?: number;
}

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.pipeline', 'graphify-out', 'coverage']);

/**
 * Generates a bounded Markdown overview of a project's file layout and package dependencies.
 */
export class ContextSynthesisGenerator {
  async generateReport(projectRoot: string, options: ContextSynthesisOptions = {}): Promise<string> {
    const resolvedRoot = path.resolve(projectRoot);
    if (!fs.existsSync(resolvedRoot)) {
      throw new Error(`Project root does not exist: ${resolvedRoot}`);
    }

    const maxDepth = options.maxDepth ?? 4;
    const maxFiles = options.maxFiles ?? 500;
    const files = this.walkDirectory(resolvedRoot, 0, maxDepth, maxFiles, []);
    const relFiles = files.map((f) => path.relative(resolvedRoot, f).replace(/\\/g, '/')).sort();

    const sections: string[] = [
      `# Project Overview: ${path.basename(resolvedRoot)}`,
      '',
      `- **Root:** \`${resolvedRoot}\``,
      `- **Scanned files:** ${relFiles.length}${relFiles.length >= maxFiles ? ` (capped at ${maxFiles})` : ''}`,
    ];

    const pkgPath = path.join(resolvedRoot, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
          name?: string;
          version?: string;
          dependencies?: Record<string, string>;
          devDependencies?: Record<string, string>;
        };
        const deps = Object.keys(pkg.dependencies ?? {});
        const devDeps = Object.keys(pkg.devDependencies ?? {});
        sections.push('', '## Package Metadata');
        if (pkg.name) sections.push(`- **Package:** \`${pkg.name}${pkg.version ? `@${pkg.version}` : ''}\``);
        sections.push(`- **Dependencies (${deps.length}):** ${deps.length ? deps.slice(0, 30).join(', ') : 'none'}`);
        sections.push(`- **Dev Dependencies (${devDeps.length}):** ${devDeps.length ? devDeps.slice(0, 30).join(', ') : 'none'}`);
      } catch {
        // Ignore unreadable package.json
      }
    }

    const extCounts = new Map<string, number>();
    for (const f of relFiles) {
      const ext = path.extname(f) || '(no ext)';
      extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1);
    }
    const topExts = [...extCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
    if (topExts.length > 0) {
      sections.push('', '## File Distribution');
      for (const [ext, count] of topExts) {
        sections.push(`- \`${ext}\`: ${count}`);
      }
    }

    return sections.join('\n');
  }

  private walkDirectory(
    dir: string,
    depth: number,
    maxDepth: number,
    maxFiles: number,
    acc: string[]
  ): string[] {
    if (depth > maxDepth || acc.length >= maxFiles) return acc;
    const items = fs.readdirSync(dir, { withFileTypes: true });
    for (const item of items) {
      if (acc.length >= maxFiles) break;
      if (item.isDirectory()) {
        if (IGNORED_DIRS.has(item.name)) continue;
        this.walkDirectory(path.join(dir, item.name), depth + 1, maxDepth, maxFiles, acc);
      } else {
        acc.push(path.join(dir, item.name));
      }
    }
    return acc;
  }
}
