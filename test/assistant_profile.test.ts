import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join, resolve } from 'node:path';
import { readdirSync, readFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';
import { discoverProfiles, loadProfile, createProfileApplication, checkProfilePolicy, WRITE_TOOL_NAMES } from '../src/core/app/profile.js';
import { runInScope } from '../src/core/runtime/run_scope.js';
import { McpBridge, parseMcpConfig, useMcpBridge, type McpConnection } from '../src/core/tools/mcp/bridge.js';
import { mcpActTool } from '../src/core/tools/mcp/bridge_tools.js';
import { NoteStore, useNoteStore } from '../src/core/assistant/notes.js';

const PROFILES_DIR = resolve(__dirname, '..', 'src', 'profiles');
const catalog = discoverProfiles([{ dir: PROFILES_DIR, builtin: true }]);
const assistant = createProfileApplication(loadProfile('assistant', catalog.profiles));

/** A request the way the board and the UI send one. */
const request = (id: string, extra: Record<string, unknown> = {}) => ({
  initiativeId: id,
  title: 'Reschedule my dentist appointment',
  description: 'Move it to next week and tell the clinic.',
  requestedBy: 'owner',
  ...extra,
});

interface Script {
  /** What each stage's agent says, found by the text of the prompt it was given. */
  intake?: object;
  research?: string;
  draft?: object;
  deliver?: (ask: (tool: string, args: unknown) => Promise<unknown>) => Promise<string>;
  report?: string;
}

/** A context that plays the agents from a script and remembers who was asked, and in which phase. */
function createContext(script: Script, initialState: Record<string, unknown> = {}) {
  const stateMap = new Map<string, unknown>(Object.entries(initialState));
  const called: string[] = [];
  const act = (tool: string, args: unknown) => (mcpActTool as any).execute({ server: 'mail', tool, arguments: JSON.stringify(args) } as never);
  const ctx: any = {
    runId: 'assistant-test',
    state: { get: (key: string) => stateMap.get(key), set: (key: string, val: unknown) => void stateMap.set(key, val) },
    runNode: async (node: any, input: unknown) => {
      if (node.handler) {
        const nested = createNested(node);
        return { output: await node.handler(nested, input) };
      }
      return { output: await play(node.name, String(input)) };
    },
  };
  const createNested = (node: any) => ({ ...ctx, runNode: ctx.runNode, state: ctx.state, name: node.name });
  const play = async (agent: string, text: string): Promise<string> => {
    const phase = text.includes('DELIVERY phase') ? 'deliver' : text.includes('DRAFTING phase') ? 'draft' : text.includes('Write the report for the owner') ? 'report' : text.includes('Decide what this request needs') ? 'intake' : 'research';
    called.push(`${agent}:${phase}`);
    switch (phase) {
      case 'intake':
        return JSON.stringify(script.intake);
      case 'draft':
        return JSON.stringify(script.draft);
      case 'deliver':
        return script.deliver ? script.deliver(act) : 'delivered';
      case 'report':
        return script.report ?? 'final report';
      default:
        return script.research ?? 'research findings';
    }
  };
  return { ctx, called, stateMap };
}

const plan = (extra: Record<string, unknown> = {}) => ({ summary: 'Move the dentist visit', answer: '', needsResearch: false, needsDrafting: false, steps: [], questions: [], ...extra });

const OUTBOUND = { server: 'mail', tool: 'send_message', arguments: '{"to":"clinic@example.com","body":"Please move it to Tuesday."}', summary: 'Send the reschedule email to clinic@example.com' };

/** An in-memory mail server whose calls are recorded. */
function fakeMail() {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const connection: McpConnection = {
    listTools: async () => [{ name: 'search_threads' }, { name: 'create_draft' }, { name: 'send_message' }, { name: 'trash_message' }],
    callTool: async (tool, args) => {
      calls.push({ tool, args });
      return { content: [{ type: 'text', text: `ok ${tool}` }] };
    },
    close: async () => {},
  };
  const { servers } = parseMcpConfig({ mcpServers: { mail: { command: 'fake', read: ['search_threads'], write: ['create_draft'], act: ['send_message'] } } });
  return { calls, bridge: new McpBridge(new Map(servers.map((s) => [s.id, s])), [], async () => connection) };
}

beforeEach(() => useNoteStore(new NoteStore(':memory:')));
afterEach(() => useMcpBridge(undefined));

describe('the assistant profile', () => {
  it('loads as a user profile with no problems, and complies with the profile policy', () => {
    expect(catalog.problems).toEqual([]);
    expect(assistant.id).toBe('assistant');
    expect(assistant.profile).toMatchObject({ builtin: true, humanApproval: 'required' });
    expect(checkProfilePolicy(assistant)).toEqual([]);
    expect([...assistant.agents.keys()].sort()).toEqual(['communications', 'coordinator', 'researcher']);
    expect(assistant.presets().length).toBeGreaterThanOrEqual(4);
  });

  it('is data only: no TypeScript in the profile folder', () => {
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [e.name]));
    expect(files(join(PROFILES_DIR, 'assistant')).filter((f) => /\.(ts|tsx|js|mjs)$/.test(f))).toEqual([]);
  });

  it('gives no agent a tool that changes files or runs code', () => {
    for (const agent of assistant.listAgents()) {
      const tools = ((agent as any).tools as Array<{ name: string }>).map((t) => t.name);
      expect(tools.filter((t) => (WRITE_TOOL_NAMES.has(t) && t !== 'mcp_act') || t === 'run_bash' || t === 'run_test_or_build'), agent.name).toEqual([]);
    }
  });

  it('gives only the communications agent a tool that can act, and the researcher none that writes', () => {
    const toolsOf = (name: string) => ((assistant.getAgent(name) as any).tools as Array<{ name: string }>).map((t) => t.name);
    expect(toolsOf('communications')).toContain('mcp_act');
    expect(toolsOf('researcher')).not.toContain('mcp_act');
    expect(toolsOf('coordinator')).not.toContain('mcp_act');
    expect(toolsOf('researcher')).toEqual(expect.arrayContaining(['web_search', 'web_fetch', 'mcp_query']));
  });

  it('cannot lose its owner approval by editing the workflow: an agent that holds mcp_act needs the gate', () => {
    const source = readFileSync(join(PROFILES_DIR, 'assistant', 'workflows', 'assist', 'pipeline.yaml'), 'utf8');
    const doc = parse(source) as { flow: Array<Record<string, unknown>> };
    doc.flow = doc.flow.filter((step) => !('approval' in step));
    // The node pack names the gate too, so it is edited with the workflow: this isolates the profile policy
    const pack = parse(readFileSync(join(PROFILES_DIR, 'assistant', 'nodes', 'app.yaml'), 'utf8')) as { nodes: Array<{ name: string }> };
    pack.nodes = pack.nodes.filter((node) => node.name !== 'ownerApprovalGate');
    const edited = createProfileApplication(
      loadProfile('assistant', catalog.profiles, { 'workflows/assist/pipeline.yaml': stringify(doc), 'nodes/app.yaml': stringify(pack) })
    );
    expect(checkProfilePolicy(edited).join(' ')).toMatch(/no human approval step/);
  });

  it('shows the owner approval as a step of the pipeline', () => {
    const workflow = assistant.catalog().workflows.find((w) => w.id === 'assist')!;
    expect(workflow.lanes?.find((l) => l.kind === 'approval')?.approval).toEqual({ name: 'Owner', label: 'action plan' });
    expect(workflow.stages.map((s) => s.id)).toEqual(['intake', 'research', 'draft', 'deliver', 'report']);
  });

  it('reads the prompt files it ships (every stage has one)', () => {
    for (const name of ['intake', 'research', 'draft', 'deliver', 'report']) {
      expect(readFileSync(join(PROFILES_DIR, 'assistant', 'workflows', 'assist', 'prompts', `${name}.md`), 'utf8').length).toBeGreaterThan(50);
    }
  });
});

describe('the assist workflow', () => {
  it('plans only the coordinator for a request it can answer itself', () => {
    const planned = assistant.resolveExecutionPlan(request('p-1') as any);
    expect(planned.archetype).toBe('ASSIST');
    expect(planned.stages).toMatchObject({ intake: true, research: false, draft: false, deliver: false, report: false });
  });

  it('answers a simple request with the coordinator alone', async () => {
    const { ctx, called } = createContext({ intake: plan({ answer: 'Your dentist is closed on Mondays.' }) });
    const result = await assistant.executeInitiative(ctx, request('a-1') as any);

    expect(called).toEqual(['CoordinatorAgent:intake']);
    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(result.summary).toBe('Your dentist is closed on Mondays.');
    expect(result.auditRecord).toMatchObject({ ownerDecision: 'NOT_REQUIRED' });
    expect(result.mutatedFiles).toEqual([]);
  });

  it('brings in the researcher when the plan needs facts, and returns its findings', async () => {
    const { ctx, called } = createContext({ intake: plan({ needsResearch: true }), research: 'Clinic hours: Tue-Fri 9-17 (clinic.example.com).' });
    const result = await assistant.executeInitiative(ctx, request('a-2') as any);

    expect(called).toEqual(['CoordinatorAgent:intake', 'ResearcherAgent:research']);
    expect(result.summary).toBe('Clinic hours: Tue-Fri 9-17 (clinic.example.com).');
  });

  it('asks the owner when the plan has questions and nothing else to do', async () => {
    const { ctx } = createContext({ intake: plan({ questions: ['Which clinic: the one on Main Street or the one downtown?'] }) });
    const result = await assistant.executeInitiative(ctx, request('a-3') as any);
    expect(result.summary).toContain('Which clinic');
  });

  it('runs drafting without a gate when nothing reaches other people', async () => {
    const { ctx, called } = createContext({ intake: plan({ needsDrafting: true }), draft: { summary: 'Draft saved: "Moving my appointment".', outbound: [] } });
    const result = await assistant.executeInitiative(ctx, request('a-4') as any);

    expect(called).toEqual(['CoordinatorAgent:intake', 'CommunicationsAgent:draft']);
    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(result.summary).toBe('Draft saved: "Moving my appointment".');
    expect(result.executiveBrief.requiresHumanCoCeoApproval).toBe(false);
  });

  it('stops at the owner approval when drafting proposes an outbound action, and sends nothing', async () => {
    const mail = fakeMail();
    useMcpBridge(mail.bridge);
    const { ctx, called } = createContext({ intake: plan({ needsDrafting: true }), draft: { summary: 'Email to the clinic, ready.', outbound: [OUTBOUND] } });
    const result = await runInScope({}, () => assistant.executeInitiative(ctx, request('g-1') as any));

    expect(['SUSPENDED_AWAITING_APPROVAL', 'SUSPENDED_AWAITING_CO_CEO_DECISION']).toContain(result.status);
    expect(called).toEqual(['CoordinatorAgent:intake', 'CommunicationsAgent:draft']);
    expect(result.executiveBrief).toMatchObject({ requiresHumanCoCeoApproval: true });
    expect(result.executiveBrief.actionRequired).toContain('Send the reschedule email to clinic@example.com');
    expect(result.brief?.proposedActions).toEqual([OUTBOUND.summary]);
    expect(result.auditRecord).toMatchObject({ ownerDecision: 'PENDING_OWNER_APPROVAL' });
    expect(mail.calls).toEqual([]);
  });

  it('runs exactly the approved calls after the owner approves, and refuses any other', async () => {
    const mail = fakeMail();
    useMcpBridge(mail.bridge);
    const outcomes: unknown[] = [];
    const { ctx, called } = createContext(
      {
        intake: plan({ needsDrafting: true }),
        draft: { summary: 'Email to the clinic, ready.', outbound: [OUTBOUND] },
        deliver: async (act) => {
          // The approved call, as listed
          outcomes.push(await act('send_message', JSON.parse(OUTBOUND.arguments)));
          // The same tool with a different recipient: not what the owner saw
          outcomes.push(await act('send_message', { to: 'someone-else@example.com', body: 'Please move it to Tuesday.' }));
          // A tool that was never proposed
          outcomes.push(await act('trash_message', { id: '1' }));
          return 'Sent the email to the clinic.';
        },
        report: 'Done: the clinic has been emailed.',
      },
      { 'user:co_ceo_approval:g-2': 'APPROVED' }
    );
    const result = await runInScope({}, () => assistant.executeInitiative(ctx, request('g-2') as any));

    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(called).toEqual(['CoordinatorAgent:intake', 'CommunicationsAgent:draft', 'CommunicationsAgent:deliver', 'CoordinatorAgent:report']);
    expect(result.summary).toBe('Done: the clinic has been emailed.');
    expect(result.auditRecord).toMatchObject({ ownerDecision: 'APPROVED' });
    expect(outcomes[0]).toMatchObject({ status: 'SUCCESS', tool: 'send_message' });
    expect(outcomes[1]).toMatchObject({ status: 'NOT_APPROVED' });
    expect(outcomes[2]).toMatchObject({ status: 'REFUSED' });
    expect(mail.calls).toEqual([{ tool: 'send_message', args: JSON.parse(OUTBOUND.arguments) }]);
  });

  it('sends nothing when the owner rejects, and says so', async () => {
    const mail = fakeMail();
    useMcpBridge(mail.bridge);
    const { ctx, called } = createContext(
      { intake: plan({ needsDrafting: true }), draft: { summary: 'Email ready.', outbound: [OUTBOUND] } },
      { 'user:co_ceo_approval:g-3': 'REJECTED', 'user:co_ceo_rejection_reason:g-3': 'wrong clinic' }
    );
    const result = await runInScope({}, () => assistant.executeInitiative(ctx, request('g-3') as any));

    expect(result.status).toBe('REJECTED');
    expect(result.summary).toContain('wrong clinic');
    expect(called).not.toContain('CommunicationsAgent:deliver');
    expect(mail.calls).toEqual([]);
  });

  it('runs the outbound calls without a gate only when the owner waives it for the run', async () => {
    const mail = fakeMail();
    useMcpBridge(mail.bridge);
    const { ctx, called } = createContext({
      intake: plan({ needsDrafting: true }),
      draft: { summary: 'Email ready.', outbound: [OUTBOUND] },
      deliver: async (act) => JSON.stringify(await act('send_message', JSON.parse(OUTBOUND.arguments))),
    });
    const result = await runInScope({}, () => assistant.executeInitiative(ctx, request('g-4', { autonomousDelegation: true }) as any));

    expect(result.status).toBe('EXECUTED_SUCCESSFULLY');
    expect(called).toContain('CommunicationsAgent:deliver');
    expect(result.auditRecord).toMatchObject({ ownerDecision: 'WAIVED_BY_OWNER' });
    expect(mail.calls.map((c) => c.tool)).toEqual(['send_message']);
  });

  it('puts the owner\'s saved preferences in front of the coordinator', async () => {
    useNoteStore(new NoteStore(':memory:'));
    const { getNoteStore } = await import('../src/core/assistant/notes.js');
    getNoteStore().save({ title: 'Sign-off', body: 'Sign emails as Alex.', tags: ['preference'] });
    const seen: string[] = [];
    const { ctx } = createContext({ intake: plan({ answer: 'ok' }) });
    const original = ctx.runNode;
    ctx.runNode = async (node: any, input: unknown) => {
      if (!node.handler) seen.push(String(input));
      return original(node, input);
    };
    await assistant.executeInitiative(ctx, request('n-1') as any);
    expect(seen[0]).toContain('Sign emails as Alex.');
  });
});
