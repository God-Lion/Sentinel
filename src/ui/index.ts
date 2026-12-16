/**
 * Agent Pipeline UI Module
 * Implements the CAPModule contract compatible with AppAssembly.tsx
 *
 * Exposes:
 * - Option A: Executive Mission Control & ADK Graph Studio
 * - Option B: Generative UI & Theme Studio
 * - Option C: Identity Governance & PAM Cockpit
 */

import { useMemo } from 'react';
import type { Catalog } from '../core/server/catalog.js';
import type { CAPModule, ModuleRouteConfig, NavItemConfig, SearchItemConfig } from './types.js';
import { agentPipelineRouteConfig } from './routes/routes.js';
import { AgentPipelinePath } from './routes/path.js';
import { useAgentPipelineStore } from './hooks/useAgentPipelineStore.js';
import { prettyName } from './data/pipelineMap.js';

// Screens
export { default as MissionControlScreen, MissionControlScreen as MissionControlScreenComponent } from './screens/MissionControlScreen.js';
export { default as AiTeamRosterScreen, AiTeamRosterScreen as AiTeamRosterScreenComponent } from './screens/AiTeamRosterScreen.js';
export { default as CorporateGovernanceScreen, CorporateGovernanceScreen as CorporateGovernanceScreenComponent } from './screens/CorporateGovernanceScreen.js';
export { default as BoardScreen, BoardScreen as BoardScreenComponent } from './screens/BoardScreen.js';
export { default as ProfileStudioScreen, ProfileStudioScreen as ProfileStudioScreenComponent } from './screens/ProfileStudioScreen.js';
export { default as SchedulesScreen, SchedulesScreen as SchedulesScreenComponent } from './screens/SchedulesScreen.js';
export { default as ImprovementsScreen, ImprovementsScreen as ImprovementsScreenComponent } from './screens/ImprovementsScreen.js';
export { default as IdentityPamCockpitScreen, IdentityPamCockpitScreen as IdentityPamCockpitScreenComponent } from './screens/IdentityPamCockpitScreen.js';

// Components
export * from './components/AdkPipelineTracker.js';
export * from './components/ExecutiveBriefCard.js';
export * from './components/TaskDetailDrawer.js';
export * from './components/TaskOverlays.js';
export * from './components/ProfilePicker.js';
export * from './components/TaskEditorDialog.js';
export * from './components/ScheduleDialog.js';
export * from './components/ScheduleFields.js';
export * from './components/InspectorDrawer.js';
export * from './components/PipelineStepper.js';
export * from './components/SlaGuardrailTable.js';
export * from './components/SanitizedLogViewer.js';
export * from './components/MnemoryHubCard.js';
export * from './components/ArtifactsHubCard.js';
export * from './components/GraphifyExplorerCard.js';

// State, Types & Bridge
export * from './types.js';
export * from './hooks/useAgentPipelineStore.js';
export * from './hooks/useTaskBoardStore.js';
export * from './hooks/useScheduleStore.js';
export * from './hooks/useImprovementStore.js';
export * from './services/improvementApi.js';
export * from './services/scheduleApi.js';
export * from './services/agentPipelineBridge.js';
export * from './routes/path.js';
export * from './routes/routes.js';

export const agentPipelineNavItems: NavItemConfig[] = [
  {
    id: 'agent-pipeline-menu',
    label: 'Studio AI Team Orchestrator',
    icon: 'tabler-cpu',
    section: 'Agent Framework',
    variant: ['vertical', 'horizontal', 'admin'],
    order: 15,
    children: [
      {
        id: 'nav-agent-board',
        label: 'Task Board',
        path: AgentPipelinePath.board,
        icon: 'tabler-layout-kanban',
        order: 0,
      },
      {
        id: 'nav-agent-mission-control',
        label: 'AI Team Studio',
        path: AgentPipelinePath.missionControl,
        icon: 'tabler-rocket',
        order: 1,
      },
      {
        id: 'nav-agent-team-roster',
        label: 'AI Team Roster',
        path: AgentPipelinePath.teamRoster,
        icon: 'tabler-users',
        order: 2,
      },
      {
        id: 'nav-agent-schedules',
        label: 'Schedules',
        path: AgentPipelinePath.schedules,
        icon: 'tabler-calendar-repeat',
        order: 3,
      },
      {
        id: 'nav-agent-improvements',
        label: 'Improvements',
        path: AgentPipelinePath.improvements,
        icon: 'tabler-wand',
        order: 3.5,
      },
      {
        id: 'nav-agent-corporate-governance',
        label: 'Corporate Governance',
        path: AgentPipelinePath.corporateGovernance,
        icon: 'tabler-shield-check',
        order: 4,
      },
    ],
  },
];

/** Page entries are derived from the route table, so a route added there shows up in search with no second edit. */
export function buildPageSearchItems(routes: readonly ModuleRouteConfig[]): SearchItemConfig[] {
  return routes
    .filter((route) => route.id && route.label)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((route) => ({
      id: `search-${route.id}`,
      name: route.label!,
      url: route.path,
      icon: route.icon,
      section: route.section,
      subtitle: route.description,
    }));
}

/** Features that live inside a page rather than being a page, so no route describes them. */
const FEATURE_SEARCH_ITEMS: SearchItemConfig[] = [
  {
    id: 'search-artifacts',
    name: 'Agent Artifacts Hub',
    url: AgentPipelinePath.missionControl,
    icon: 'tabler-file-text',
    section: 'Agent Pipeline',
    subtitle: 'Inspect specifications, deliverable artifacts, blueprints, and revision history',
  },
];

/** Always available, even before the catalog loads. */
const STATIC_SEARCH_ITEMS: SearchItemConfig[] = [...buildPageSearchItems(agentPipelineRouteConfig), ...FEATURE_SEARCH_ITEMS];

/** One entry per agent the backend reports; opens that agent in the roster. */
export function buildAgentSearchItems(catalog: Catalog): SearchItemConfig[] {
  return catalog.agents.map((agent) => ({
    id: `search-agent-${agent.id}`,
    name: prettyName(agent.id),
    url: `${AgentPipelinePath.teamRoster}?agent=${encodeURIComponent(agent.id)}`,
    icon: 'tabler-robot',
    section: 'AI Agents',
    subtitle: agent.description || `${agent.model} · ${agent.tools.length} tool(s)`,
  }));
}

/**
 * Returns search items for the Agent Pipeline module.
 * The page-level entries are always present; agent-level entries are added
 * once the backend catalog has loaded (via AgentPipelineBridge.loadCatalog()).
 * Use this hook in the host app's command-palette / search provider.
 */
export function useAgentPipelineSearchItems(): SearchItemConfig[] {
  const catalog = useAgentPipelineStore((s) => s.catalog);
  return useMemo(() => (catalog ? [...STATIC_SEARCH_ITEMS, ...buildAgentSearchItems(catalog)] : STATIC_SEARCH_ITEMS), [catalog]);
}

/**
 * Static fallback for hosts that read module.searchItems synchronously at boot
 * (before the catalog is available). Prefer useAgentPipelineSearchItems() where possible.
 */
export const agentPipelineSearchItems: SearchItemConfig[] = STATIC_SEARCH_ITEMS;

/**
 * Canonical CAPModule for Agent Pipeline - Auto-discovered or dynamic registered
 */
export const AgentPipelineModule: CAPModule = {
  id: 'agent-pipeline-module',
  version: '1.0.0',
  name: 'Studio AI Team Orchestrator',
  description:
    'Comprehensive Google ADK 2.0 multi-agent interface providing Task Board Kanban, ' +
    'Executive Mission Control, AI Team Roster, and Corporate Governance.',
  routes: agentPipelineRouteConfig,
  navItems: agentPipelineNavItems,
  searchItems: agentPipelineSearchItems,
  plugins: [],
};

export default AgentPipelineModule;
