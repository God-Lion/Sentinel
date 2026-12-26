import React from 'react';
import {
  ShellAdapterProvider,
  DEFAULT_SHELL_ADAPTER,
  HorizontalLayout,
  type ShellAdapter,
} from '@serafort/ui-shell';
import type { NavItemConfig, SearchItemConfig } from '@serafort/shared-types';
import { AgentPipelinePath } from '../routes/path.js';

export const SENTINEL_NAV_ITEMS: NavItemConfig[] = [
  { id: 'board', label: 'Board', path: AgentPipelinePath.board, order: 0 },
  { id: 'mission-control', label: 'Studio', path: AgentPipelinePath.missionControl, order: 1 },
  { id: 'team-roster', label: 'Roster', path: AgentPipelinePath.teamRoster, order: 2 },
  { id: 'profiles', label: 'Profiles', path: AgentPipelinePath.profiles, order: 3 },
  { id: 'teach', label: 'Teach', path: AgentPipelinePath.teach, order: 4 },
  { id: 'schedules', label: 'Schedules', path: AgentPipelinePath.schedules, order: 5 },
  { id: 'improvements', label: 'Improvements', path: AgentPipelinePath.improvements, order: 6 },
  { id: 'corporate-governance', label: 'Governance', path: AgentPipelinePath.corporateGovernance, order: 7 },
  { id: 'chat', label: 'Chat', path: AgentPipelinePath.chat, order: 8 },
];

export const SENTINEL_SEARCH_ITEMS: SearchItemConfig[] = SENTINEL_NAV_ITEMS.map((item) => ({
  id: item.id,
  name: item.label,
  url: item.path ?? '/',
  section: 'Sentinel Cockpit',
}));

export function createSentinelShellAdapter(
  overrides: Partial<ShellAdapter> = {},
): ShellAdapter {
  return {
    ...DEFAULT_SHELL_ADAPTER,
    ...overrides,
    auth: {
      ...DEFAULT_SHELL_ADAPTER.auth,
      ...overrides.auth,
    },
    guest: {
      ...DEFAULT_SHELL_ADAPTER.guest,
      ...overrides.guest,
    },
    tenant: {
      ...DEFAULT_SHELL_ADAPTER.tenant,
      ...overrides.tenant,
    },
    getNavItems: overrides.getNavItems ?? (() => SENTINEL_NAV_ITEMS),
    getSearchItems: overrides.getSearchItems ?? (() => SENTINEL_SEARCH_ITEMS),
  };
}

export interface SentinelShellProps {
  adapter: ShellAdapter;
  navbar?: React.ReactNode;
  fullBleed?: boolean;
  children: React.ReactNode;
}

export const SentinelShell: React.FC<SentinelShellProps> = ({
  adapter,
  navbar,
  fullBleed = false,
  children,
}) => (
  <ShellAdapterProvider adapter={adapter}>
    {fullBleed ? (
      <>{children}</>
    ) : (
      <HorizontalLayout header={navbar}>{children}</HorizontalLayout>
    )}
  </ShellAdapterProvider>
);
