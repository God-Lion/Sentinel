import { describe, it, expect } from 'vitest';
import { godlion } from './support/apps.js';
import { mkdtempSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseAgentDefinition, discoverAgentNames, toAgentName } from '../src/core/index.js';
import { AGENTS_DIR } from './support/apps.js';

const { getAgent } = godlion;

describe('markdown agent loader', () => {
  it('parses frontmatter and body', () => {
    const def = parseAgentDefinition('---\nname: a\ndescription: d\ntools: x, y\n---\n\nBody', 'a.md');
    expect(def).toMatchObject({ name: 'a', description: 'd', tools: ['x', 'y'], model: 'inherit', instruction: 'Body' });
  });

  it('rejects a definition without frontmatter or required keys', () => {
    expect(() => parseAgentDefinition('no frontmatter', 'a.md')).toThrow(/frontmatter/);
    expect(() => parseAgentDefinition('---\nname: a\n---\nBody', 'a.md')).toThrow(/description/);
  });

  it('fails loudly on an unknown tool name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agents-'));
    writeFileSync(join(dir, 'bad.md'), '---\nname: bad\ndescription: d\ntools: no_such_tool\n---\nBody');
    expect(() => godlion.library.load('bad', dir)).toThrow(/unknown tool "no_such_tool"/);
  });

  it('keeps the runtime agent name and the definition body as the instruction', () => {
    expect(getAgent('software-engineer').name).toBe('SoftwareEngineerAgent');
    expect(String(getAgent('dev-ops').instruction)).toContain('You are the DevOps Lead');
  });

  it('derives runtime agent names from definition names', () => {
    expect(toAgentName('dev-ops')).toBe('DevOpsAgent');
    expect(toAgentName('ux-ui-designer')).toBe('UxUiDesignerAgent');
  });

  it('registers every .md in the agents directory automatically', () => {
    const onDisk = readdirSync(AGENTS_DIR).filter((f) => f.endsWith('.md')).length;
    expect(godlion.agents.size).toBe(onDisk);
    expect(getAgent('system-architect').name).toBe('SystemArchitectAgent');
    expect(() => getAgent('nope')).toThrow(/Available:/);
  });

  it('picks up a newly added definition without any code change, ignoring README and _ files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agents-'));
    const def = (n: string) => `---
name: ${n}
description: d
tools: read_workspace_file
---
Body`;
    writeFileSync(join(dir, 'one.md'), def('one'));
    writeFileSync(join(dir, 'README.md'), '# not an agent');
    writeFileSync(join(dir, '_draft.md'), 'not an agent');
    expect(discoverAgentNames(dir)).toEqual(['one']);

    writeFileSync(join(dir, 'brand-new.md'), def('brand-new'));
    const agents = godlion.library.loadAll(dir);
    expect([...agents.keys()]).toEqual(['brand-new', 'one']);
    expect(agents.get('brand-new')!.name).toBe('BrandNewAgent');
  });
});
