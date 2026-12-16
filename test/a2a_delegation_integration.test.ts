import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { setWorkspaceRoot, setRepoPath } from '../src/core/index.js';
import { A2AAuditLog, A2ADispatcher, CapabilityRegistry, RegistryEntrySchema, createContext, createTask, type RegistryEntry } from '../src/core/a2a/index.js';
import { godlion, serafort } from './support/apps.js';
import { replyFor } from './support/replies.js';

// The dispatcher against real profile applications (their workflows, gates and agents), with a stand-in model.
// What it proves that the fakes cannot: the initiative the dispatcher builds is one a profile accepts, and a task for a
// sensitive profile really stops at that profile's own approval gate.

let workspace: string;
const asked: Array<{ agent: string; prompt: string }> = [];

const runAgent = async (agent: { name: string }, prompt: string) => {
  asked.push({ agent: agent.name, prompt });
  return replyFor(agent.name, `[${agent.name}] did the delegated task`);
};

type EntryInput = Omit<Partial<RegistryEntry>, 'access'> & { access?: Partial<RegistryEntry['access']> };
const entry = (id: string, extra: EntryInput = {}): RegistryEntry =>
  RegistryEntrySchema.parse({ id, summary: id, capabilities: [`${id}-work`], sla: { typical_seconds: 1, max_seconds: 120 }, ...extra });

const owner = { id: 'owner-1', roles: ['owner'], attributes: {} };

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'a2a-integration-'));
  setWorkspaceRoot(workspace);
  setRepoPath(workspace);
  asked.length = 0;
});
afterEach(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

const dispatcherFor = (entries: RegistryEntry[], audit = new A2AAuditLog()) => {
  const services = {
    serafort: serafort.createInitiativeService({ runAgent: runAgent as any }),
    godlion: godlion.createInitiativeService({ runAgent: runAgent as any }),
  };
  const dispatcher = new A2ADispatcher({
    directory: { get: (name) => ({ service: services[name as keyof typeof services] }) },
    registry: () => new CapabilityRegistry(entries),
    audit,
  });
  return { dispatcher, audit, services };
};

describe('SERAPH delegation to real profiles', () => {
  it('reaches one agent directly, and that agent is told what the owner already said', async () => {
    const { dispatcher, audit } = dispatcherFor([entry('serafort', { agents: [{ name: 'ciso', capabilities: ['security-governance'] }] })]);
    const context = createContext({ principal: owner, variables: { system: 'billing', environment: 'production' } });
    const task = createTask({
      sender: 'assistant',
      recipient: 'serafort',
      instruction: 'Assess the security posture of the billing service',
      context,
      target: { mode: 'agent', agent: 'ciso' },
    });
    const reply = await dispatcher.send(task);

    expect(reply).toMatchObject({ kind: 'result', status: 'success', sender: 'serafort' });
    expect(asked.map((a) => a.agent)).toEqual(['CisoAgent']);
    expect(asked[0].prompt).toContain('Assess the security posture of the billing service');
    expect(asked[0].prompt).toContain('- system: billing');
    expect(asked[0].prompt).toContain('- environment: production');
    expect(audit.trace(task.trace_id).map((r) => r.kind)).toEqual(['handoff', 'handoff_result']);
  });

  it('stops sensitive work at the profile\'s own approval gate and reports it as waiting', async () => {
    const sensitive = entry('serafort', {
      agents: [{ name: 'ciso', capabilities: ['security-governance'] }],
      access: { classification: 'confidential', sensitive: true },
    });
    const { dispatcher, services } = dispatcherFor([sensitive]);
    const task = createTask({
      sender: 'assistant',
      recipient: 'serafort',
      instruction: 'Rotate the production signing keys',
      context: createContext({ principal: owner }),
      target: { mode: 'agent', agent: 'ciso' },
    });
    const reply = await dispatcher.send(task);

    expect(reply).toMatchObject({ kind: 'clarification', status: 'pending_input' });
    const awaiting = (reply as any).payload.awaiting;
    expect(awaiting).toMatchObject({ type: 'approval', profile: 'serafort' });
    // The gate came first: nothing ran ahead of the sign-off, and the run is held in the profile for its approver
    expect(asked).toEqual([]);
    expect(services.serafort.has(awaiting.initiative_id)).toBe(true);
  });

  it('refuses sensitive work for a profile that works without a checkpoint', async () => {
    const sensitive = entry('godlion', { access: { sensitive: true } });
    const { dispatcher } = dispatcherFor([sensitive]);
    const reply = await dispatcher.send(createTask({ sender: 'assistant', recipient: 'godlion', instruction: 'Change the build', context: createContext({ principal: owner }) }));
    expect(reply).toMatchObject({ kind: 'error', payload: { code: 'denied' } });
    expect(asked).toEqual([]);
  });

  it('rejects an agent the profile does not have, before anything runs', async () => {
    // "ghost" is in the registry's allowlist but not in the profile: the profile's own validation says no
    const { dispatcher } = dispatcherFor([entry('godlion', { agents: [{ name: 'ghost', capabilities: ['haunting'] }] })]);
    const reply = await dispatcher.send(
      createTask({ sender: 'assistant', recipient: 'godlion', instruction: 'Boo', context: createContext({ principal: owner }), target: { mode: 'agent', agent: 'ghost' } }),
    );
    expect(reply).toMatchObject({ kind: 'error', payload: { code: 'invalid_message' } });
    expect(asked).toEqual([]);
  });
});
