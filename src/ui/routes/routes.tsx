import React from 'react';
import type { ModuleRouteConfig } from '../types.js';
import { AgentPipelinePath } from './path.js';
import BoardScreen from '../screens/BoardScreen.js';
import MissionControlScreen from '../screens/MissionControlScreen.js';
import AiTeamRosterScreen from '../screens/AiTeamRosterScreen.js';
import CorporateGovernanceScreen from '../screens/CorporateGovernanceScreen.js';
import ProfileStudioScreen from '../screens/ProfileStudioScreen.js';
import SchedulesScreen from '../screens/SchedulesScreen.js';
import ImprovementsScreen from '../screens/ImprovementsScreen.js';

export const agentPipelineRouteConfig: ModuleRouteConfig[] = [
  {
    path: AgentPipelinePath.board,
    element: React.createElement(BoardScreen),
    layout: 'vertical',
    label: 'Task Board',
    id: 'agent-board',
    icon: 'tabler-layout-kanban',
    section: 'Agent Pipeline',
    description: 'Kanban workflow, interactive task dispatch & approval gate',
    order: 19,
  },
  {
    path: AgentPipelinePath.missionControl,
    element: React.createElement(MissionControlScreen),
    layout: 'vertical',
    label: 'AI Team Studio',
    id: 'agent-mission-control',
    icon: 'tabler-rocket',
    section: 'Agent Pipeline',
    description: 'Governance gates, deliverables & workflow execution',
    order: 20,
  },
  {
    path: AgentPipelinePath.teamRoster,
    element: React.createElement(AiTeamRosterScreen),
    layout: 'vertical',
    label: 'AI Team Roster',
    id: 'agent-team-roster',
    icon: 'tabler-users',
    section: 'Agent Pipeline',
    description: 'Live agent roster with SLA guardrails, populated from the backend catalog',
    order: 20.5,
  },
  {
    path: AgentPipelinePath.profiles,
    element: React.createElement(ProfileStudioScreen),
    layout: 'vertical',
    label: 'Profiles',
    id: 'agent-profiles',
    icon: 'tabler-adjustments',
    section: 'Agent Pipeline',
    description: 'Switch, create and edit the teams and workflows the Studio runs',
    order: 21,
  },
  {
    path: AgentPipelinePath.schedules,
    element: React.createElement(SchedulesScreen),
    layout: 'vertical',
    label: 'Schedules',
    id: 'agent-schedules',
    icon: 'tabler-calendar-repeat',
    section: 'Agent Pipeline',
    description: 'Tasks that run once at a set time, or on a repeating schedule',
    order: 21.5,
  },
  {
    path: AgentPipelinePath.improvements,
    element: React.createElement(ImprovementsScreen),
    layout: 'vertical',
    label: 'Improvements',
    id: 'agent-improvements',
    icon: 'tabler-wand',
    section: 'Agent Pipeline',
    description: 'Changes the agents propose to their own prompts, for you to approve or roll back',
    order: 21.6,
  },
  {
    path: AgentPipelinePath.corporateGovernance,
    element: React.createElement(CorporateGovernanceScreen),
    layout: 'vertical',
    label: 'Corporate Governance',
    id: 'agent-corporate-governance',
    icon: 'tabler-shield-check',
    section: 'Agent Pipeline',
    description: 'Corporate SLA matrix, FinOps budget velocity, and SOC 2 audit readiness',
    order: 22,
  },
];

export default agentPipelineRouteConfig;
