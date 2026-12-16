import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Only the engine folder is imported here: an agent library works with no application built
import { AgentLibrary } from '../src/core/pipelines/agents.js';

const define = (dir: string, name: string, fields: string) =>
  writeFileSync(join(dir, `${name}.md`), `---\nname: ${name}\ndescription: d\n${fields}\n---\nBody of ${name}`);

const newDir = () => mkdtempSync(join(tmpdir(), 'agents-'));

/** A library with one tool the definitions below can list. */
const libraryWithT0 = () => {
  const library = new AgentLibrary();
  library.registerTool('t0', { name: 't0' });
  return library;
};

describe('an agent library that has not been configured', () => {
  it('names the fix when a definition lists a tool nobody registered', () => {
    const dir = newDir();
    define(dir, 'a', 'tools: nope');
    expect(() => new AgentLibrary().load('a', dir)).toThrow(/unknown tool "nope".*register tools with registerTool/);
  });

  it('refuses a persona when no resolver is configured', () => {
    const dir = newDir();
    define(dir, 'a', 'tools: t0\npersona: CISO');
    expect(() => libraryWithT0().load('a', dir)).toThrow(/persona "CISO".*no persona resolver is configured/);
  });

  it('refuses an inherited model when no default model is configured, but accepts an explicit one', () => {
    const library = libraryWithT0();
    const dir = newDir();
    define(dir, 'inherits', 'tools: t0');
    define(dir, 'explicit', 'tools: t0\nmodel: some-model');
    expect(() => library.load('inherits', dir)).toThrow(/inherits its model.*no default model is configured/);
    expect(library.load('explicit', dir).name).toBe('ExplicitAgent');
  });
});

describe('registering tools and defaults', () => {
  it('resolves listed tools from the library and rejects a duplicate registration', () => {
    const library = libraryWithT0();
    const tool = { name: 'echo' };
    library.registerTool('echo', tool);
    expect(library.toolNames()).toEqual(['t0', 'echo']);
    expect(() => library.registerTool('echo', tool)).toThrow(/already registered/);

    const dir = newDir();
    define(dir, 'a', 'tools: echo, t0\nmodel: some-model');
    expect((library.load('a', dir).tools as unknown[]).length).toBe(2);
  });

  it('builds agents with the configured model, persona block and model callback', () => {
    let modelCalls = 0;
    const seen: unknown[] = [];
    const callback = (params: { response: unknown }) => {
      seen.push(params.response);
      return undefined;
    };
    const library = libraryWithT0();
    library.configure({
      model: () => {
        modelCalls++;
        return 'configured-model';
      },
      afterModel: callback,
      persona: (id) => `[persona:${id}]`,
    });

    const dir = newDir();
    define(dir, 'plain', 'tools: t0');
    define(dir, 'with-persona', 'tools: t0\npersona: CISO');
    define(dir, 'own-model', 'tools: t0\nmodel: other-model');

    const agents = library.loadAll(dir);
    expect([...agents.keys()]).toEqual(['own-model', 'plain', 'with-persona']);
    expect(modelCalls).toBe(2); // 'own-model' names its model, so the default is not asked for it
    expect(String(agents.get('with-persona')!.instruction)).toBe('[persona:CISO]\n\nBody of with-persona');
    expect(String(agents.get('plain')!.instruction)).toBe('Body of plain');
    expect((agents.get('plain') as any).model).toBe('configured-model');
    expect((agents.get('own-model') as any).model).toBe('other-model');
    expect((agents.get('plain') as any).afterModelCallback).toBeDefined();
  });

  it('later configure calls override only the fields they name', () => {
    const library = libraryWithT0();
    library.configure({ model: () => 'first', persona: (id) => `[${id}]` });
    library.configure({ model: () => 'second' });

    const dir = newDir();
    define(dir, 'a', 'tools: t0\npersona: X');
    const agent = library.load('a', dir);
    expect((agent as any).model).toBe('second');
    expect(String(agent.instruction)).toBe('[X]\n\nBody of a');
  });

  it('keeps each library to itself, so two applications never share tools or defaults', () => {
    const one = libraryWithT0();
    one.configure({ model: () => 'model-one' });
    const two = new AgentLibrary();
    two.registerTool('other', { name: 'other' });
    two.configure({ model: () => 'model-two' });

    const dir = newDir();
    define(dir, 'a', 'tools: t0');
    expect((one.load('a', dir) as any).model).toBe('model-one');
    expect(() => two.load('a', dir)).toThrow(/unknown tool "t0"/);
    expect(two.toolNames()).toEqual(['other']);
  });
});
