import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveActiveAgent } from '../src/ui/data/activeAgent.js';
import { readPersistedActiveRun, writePersistedActiveRun } from '../src/ui/hooks/useActiveRunIndicator.js';
import { resolveStepVisualStatus } from '../src/ui/components/PipelineStepper.js';
import { dagFromCatalog } from '../src/ui/hooks/useAgentPipelineStore.js';
import type { Catalog } from '../src/core/server/catalog.js';

const readUi = (rel: string) => readFileSync(join(process.cwd(), 'src', 'ui', rel), 'utf8');

const makeCatalog = (): Catalog => ({
  profile: 'test-studio',
  workspaceRoot: '/workspace',
  workflow: 'default',
  agents: [
    { id: 'TriageAgent', definition: 'triage', description: 'Triages work', tools: [], model: 'gemini-2.5-flash', instruction: '' },
    { id: 'CtoAgent', definition: 'cto', description: 'Tech lead', tools: [], model: 'inherit', instruction: '' },
    { id: 'CisoAgent', definition: 'ciso', description: 'Security lead', tools: [], model: 'inherit', instruction: '' },
    { id: 'ProductManagerAgent', definition: 'product-manager', description: 'PM', tools: [], model: 'inherit', instruction: '' },
  ],
  personas: [],
  workflows: [
    {
      id: 'default',
      stages: [
        { id: 'triage', label: 'Triage', node: 'TriageNode', agent: 'TriageAgent' },
        { id: 'technical_planning', label: 'Technical Planning', node: 'CtoNode', agent: 'CtoAgent' },
        { id: 'security_audit', label: 'Security Audit', node: 'CisoNode', agent: 'CisoAgent' },
        { id: 'product_management', label: 'Product Management', node: 'ProductManagerNode', agent: 'ProductManagerAgent' },
      ],
      approvals: [],
      lanes: [
        { kind: 'stage', stages: ['triage'], nodes: ['TriageNode'], agents: ['TriageAgent'] },
        { kind: 'stage', stages: ['technical_planning', 'security_audit'], nodes: ['CtoNode', 'CisoNode'], agents: ['CtoAgent', 'CisoAgent'] },
        { kind: 'stage', stages: ['product_management'], nodes: ['ProductManagerNode'], agents: ['ProductManagerAgent'] },
      ],
    },
  ],
  presets: [],
  verificationPolicy: '',
} as unknown as Catalog);

describe('resolveActiveAgent', () => {
  const catalog = makeCatalog();

  it('prefers live running agent events and includes parallel workers', () => {
    const dagNodes = dagFromCatalog(catalog);
    dagNodes[1] = { ...dagNodes[1], status: 'running', startedAt: 1000 };

    const info = resolveActiveAgent({
      dagNodes,
      catalog,
      agentRuns: {
        CtoAgent: { name: 'CtoAgent', kind: 'agent', dagId: dagNodes[1].id, status: 'running', startedAt: 1100, attempts: 1, toolCalls: [] },
        CisoAgent: { name: 'CisoAgent', kind: 'agent', dagId: dagNodes[1].id, status: 'running', startedAt: 1200, attempts: 1, toolCalls: [] },
      },
      task: { status: 'running', startedAt: new Date(1000).toISOString(), assignee: { kind: 'team' } },
    });

    expect(info?.source).toBe('live-agent');
    expect(info?.name).toBe('CisoAgent');
    expect(info?.names).toEqual(['CisoAgent', 'CtoAgent']);
  });

  it('maps a live running workflow node to its bound catalog agent and surfaces model override', () => {
    const dagNodes = dagFromCatalog(catalog);
    const first = dagNodes[0];
    dagNodes[0] = { ...first, status: 'running', startedAt: 2000 };

    const info = resolveActiveAgent({
      dagNodes,
      catalog,
      agentRuns: {
        TriageNode: { name: 'TriageNode', kind: 'node', dagId: first.id, status: 'running', startedAt: 2050, attempts: 1, toolCalls: [] },
      },
      task: { status: 'running', startedAt: new Date(2000).toISOString(), assignee: { kind: 'team' } },
    });

    expect(info?.source).toBe('live-node');
    expect(info?.name).toBe('TriageAgent');
    expect(info?.model).toBe('gemini-2.5-flash');
  });

  it('falls back to the latest non-system run log entry when no live agent event arrived yet', () => {
    const dagNodes = dagFromCatalog(catalog);
    const startedAt = new Date(5000).toISOString();

    const info = resolveActiveAgent({
      dagNodes,
      catalog,
      agentRuns: {},
      logs: [
        { id: '2', timestamp: '12:00:02', level: 'info', component: 'Orchestrator', message: 'tick', at: 5200 },
        { id: '1', timestamp: '12:00:01', level: 'info', component: 'ProductManagerAgent', message: 'drafting', at: 5100 },
      ],
      task: { status: 'running', startedAt, assignee: { kind: 'team' } },
    });

    expect(info?.source).toBe('log-fallback');
    expect(info?.name).toBe('ProductManagerAgent');
  });

  it('falls back to the catalog workflow stage mapping when neither events nor logs exist yet', () => {
    const dagNodes = dagFromCatalog(catalog);
    const info = resolveActiveAgent({
      dagNodes,
      catalog,
      agentRuns: {},
      logs: [],
      task: { status: 'running', startedAt: new Date(6000).toISOString(), assignee: { kind: 'team' } },
    });

    expect(info?.source).toBe('stage-mapping');
    expect(info?.name).toBeTruthy();
  });

  it('falls back to an explicit single-agent assignee when no catalog is loaded yet', () => {
    const info = resolveActiveAgent({
      dagNodes: [],
      catalog: null,
      agentRuns: {},
      logs: [],
      task: { status: 'running', startedAt: new Date(7000).toISOString(), assignee: { kind: 'agent', agentId: 'code-reviewer' } },
    });

    expect(info?.source).toBe('assignee');
    expect(info?.name).toBe('code-reviewer');
  });

  it('returns null once the task is no longer running', () => {
    const dagNodes = dagFromCatalog(catalog);
    const info = resolveActiveAgent({
      dagNodes,
      catalog,
      agentRuns: {
        TriageAgent: { name: 'TriageAgent', kind: 'agent', dagId: '1', status: 'running', startedAt: 1000, attempts: 1, toolCalls: [] },
      },
      task: { status: 'done', startedAt: new Date(1000).toISOString(), assignee: { kind: 'team' } },
    });

    expect(info).toBeNull();
  });
});

describe('BoardScreen horizontal Kanban rail & active-agent layout contracts', () => {
  const board = readUi('screens/BoardScreen.tsx');

  it('renders columns in a single non-wrapping horizontal rail with horizontal overflow', () => {
    expect(board).toContain("data-testid='kanban-rail'");
    expect(board).toContain("flexDirection: 'row'");
    expect(board).toContain("flexWrap: 'nowrap'");
    expect(board).toContain("overflowX: 'auto'");
    expect(board).toContain("overscrollBehaviorX: 'contain'");
  });

  it('gives each column a clamped desktop width, sticky header, and internal vertical scroll', () => {
    expect(board).toContain('minWidth: 300');
    expect(board).toContain('maxWidth: 360');
    expect(board).toContain('flexShrink: 0');
    expect(board).toContain("maxHeight: 'calc(100vh - 260px)'");
    expect(board).toContain("position: 'sticky'");
    expect(board).toContain("overflowY: 'auto'");
  });

  it('provides a compact column-jump strip next to the filter pills', () => {
    expect(board).toContain("data-testid='kanban-jump-strip'");
    expect(board).toContain('jumpToColumn(col.status)');
  });

  it('surfaces dedicated Active Agent badges via shared ActiveAgentBadge and keeps stepper on its own row', () => {
    const badge = readUi('components/ActiveAgentBadge.tsx');
    expect(badge).toContain("data-testid='topbar-active-agent'");
    expect(badge).toContain("data-testid='banner-active-agent'");
    expect(badge).toContain("data-testid='banner-elapsed-timer'");
    expect(badge).toContain("data-testid='card-active-agent'");
    expect(badge).toContain("textOverflow: 'ellipsis'");
    expect(board).toContain('<ActiveAgentBadge');
    expect(board).toContain("data-testid='banner-stepper-row'");
    expect(board).toContain("data-testid='card-metadata-footer'");
  });

  it('persists active-run state in sessionStorage and re-syncs on focus/visibility/online', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
    try {
      writePersistedActiveRun(
        {
          taskId: 'TASK-123',
          taskTitle: 'Ideation proposals',
          agentName: 'TriageAgent',
          agentNames: ['TriageAgent'],
          stageName: 'Triage',
          step: 1,
          totalSteps: 9,
          startedAt: 1000,
          updatedAt: 2000,
        },
        'godlion'
      );
      const restored = readPersistedActiveRun('godlion');
      expect(restored).toMatchObject({ taskId: 'TASK-123', agentName: 'TriageAgent', step: 1, totalSteps: 9 });

      writePersistedActiveRun(null, 'godlion');
      expect(readPersistedActiveRun('godlion')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }

    const boardStoreSrc = readUi('hooks/useTaskBoardStore.ts');
    expect(boardStoreSrc).toContain("addEventListener('visibilitychange'");
    expect(boardStoreSrc).toContain("addEventListener('focus'");
    expect(boardStoreSrc).toContain("addEventListener('online'");
  });

  it('uses a full-width App shell container without duplicate topbar run pill (active dot on Board tab instead)', () => {
    const app = readUi('App.tsx');
    expect(app).not.toContain("maxWidth='xl'");
    expect(app).not.toContain("maxWidth={isChatRoute ? false : 'xl'}");
    expect(app).toContain('px: { xs: 2, sm: 3, md: 4, xl: 6 }');
    expect(app).toContain("data-testid='board-tab-active-dot'");
    expect(app).not.toContain('<ActiveAgentBadge');
    expect(app).toContain("data-testid='topbar-status-strip'");
  });

  it('defaults Working on banner to a 1-line collapsible strip and provides a persisted Compact mode toggle', () => {
    expect(board).toContain("data-testid='banner-details-toggle'");
    expect(board).toContain('useState(false)');
    expect(board).toContain("data-testid='board-compact-toggle'");
    expect(board).toContain("COMPACT_MODE_STORAGE_KEY = 'studio-board-compact-mode'");
  });

  it('lights up and softly breathes the active step even before an explicit node started event arrives', () => {
    // When all DAG nodes are still idle on a running task at step 1/9, step 1 must show as running
    expect(resolveStepVisualStatus({ status: 'idle' }, 1, { isRunning: true, activeStep: 1, hasExplicitRunning: false })).toBe('running');
    expect(resolveStepVisualStatus({ status: 'idle' }, 2, { isRunning: true, activeStep: 1, hasExplicitRunning: false })).toBe('idle');

    // At step 3/9 fallback, steps 1-2 show as completed, step 3 as running, step 4 as idle
    expect(resolveStepVisualStatus({ status: 'idle' }, 1, { isRunning: true, activeStep: 3, hasExplicitRunning: false })).toBe('completed');
    expect(resolveStepVisualStatus({ status: 'idle' }, 3, { isRunning: true, activeStep: 3, hasExplicitRunning: false })).toBe('running');
    expect(resolveStepVisualStatus({ status: 'idle' }, 4, { isRunning: true, activeStep: 3, hasExplicitRunning: false })).toBe('idle');

    // Explicit failed / completed / paused states always win
    expect(resolveStepVisualStatus({ status: 'failed' }, 2, { isRunning: true, activeStep: 2, hasExplicitRunning: true })).toBe('failed');
    expect(resolveStepVisualStatus({ status: 'completed' }, 1, { isRunning: true, activeStep: 2, hasExplicitRunning: true })).toBe('completed');

    const stepper = readUi('components/PipelineStepper.tsx');
    expect(stepper).toContain("running: '#8b5cf6'");
    expect(stepper).toContain("completed: '#10b981'");
    expect(stepper).toContain("failed: '#ef4444'");
    expect(stepper).toContain('stepBreathe 1.8s ease-in-out infinite');
    expect(stepper).toContain("aria-current={isActive ? 'step' : undefined}");
    expect(stepper).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('defaults Mission Control to Calm Dispatch with persisted density and progressive disclosure across all panels', () => {
    const mc = readUi('screens/MissionControlScreen.tsx');
    const vitals = readUi('components/EntityVitalsPanel.tsx');
    const tracker = readUi('components/AdkPipelineTracker.tsx');

    expect(mc).toContain("MISSION_CONTROL_DENSITY_KEY = 'studio-mission-control-density'");
    expect(mc).toContain("data-testid='mission-density-toggle'");
    expect(mc).toContain("data-testid='mission-telemetry-ribbon'");
    expect(mc).toContain("data-testid='executive-brief-accordion'");
    expect(mc).toContain("data-testid='codebase-picker-toggle'");
    expect(mc).toContain("data-testid='composer-advanced-accordion'");
    expect(mc).toContain("data-testid='workspace-tools-toggle'");
    expect(mc).toContain('<EntityVitalsPanel density={density} />');
    expect(mc).toContain('<AdkPipelineTracker defaultCollapsed={isCalm} />');

    expect(vitals).toContain("data-testid='vitals-details-toggle'");
    expect(vitals).toContain("data-testid='monologue-toggle'");
    expect(vitals).toContain("data-testid='monologue-ticker'");
    expect(vitals).toContain('onMouseEnter={() => setMonologueHovered(true)}');

    expect(tracker).toContain("data-testid='pipeline-stages-toggle'");
    expect(tracker).toContain('defaultCollapsed');

    const artifacts = readUi('components/ArtifactsHubCard.tsx');
    expect(artifacts).toContain('DEFAULT_VISIBLE_ARTIFACTS = 6');
    expect(artifacts).toContain("data-testid='artifacts-show-all-toggle'");
    expect(artifacts).toContain('stripMarkdown(art.content)');

    const app = readUi('App.tsx');
    expect(app).toContain('top: 0');
    expect(app).toContain("aria-label='Open live logs'");
  });

  it('renders a clean smudge-free voice orb with an isolated face plane above the outer halo', () => {
    const orb = readUi('components/smoothui/smoothui/components/orb.tsx');
    const face = readUi('components/smoothui/components/ai-orb-face.tsx');

    expect(orb).not.toContain('BLOBS');
    expect(orb).not.toContain('filter: `blur(');
    expect(orb).toContain("pointerEvents: 'none'");
    expect(orb).toContain('useReducedMotion');

    expect(face).toContain('STATE_PALETTE');
    expect(face).toContain("data-testid='voice-orb-face-plane'");
    expect(face).toContain('zIndex: 2');
  });
});
