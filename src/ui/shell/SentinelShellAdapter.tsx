import React from 'react';
import { Box, Chip, type SxProps, type Theme } from '@mui/material';
import { AgentPipelinePath } from '../routes/path.js';

export interface NavItemConfig {
  id: string;
  label: string;
  path?: string;
  order?: number;
}

export interface SearchItemConfig {
  id: string;
  name: string;
  url: string;
  section?: string;
}

export interface ShellAdapter {
  auth: {
    user?: { fullName?: string } | null;
    isAuthenticated?: boolean;
    isAdmin?: boolean;
  };
  guest: Record<string, unknown>;
  tenant: Record<string, unknown>;
  getNavItems: (layout?: string) => NavItemConfig[];
  getSearchItems: () => SearchItemConfig[];
}

export const DEFAULT_SHELL_ADAPTER: ShellAdapter = {
  auth: { user: null, isAuthenticated: false, isAdmin: false },
  guest: {},
  tenant: {},
  getNavItems: () => [],
  getSearchItems: () => [],
};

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

export interface PolicyStatusChipProps {
  status?: 'NORMAL' | 'PENDING' | 'KILL_SWITCH_ACTIVE' | (string & {});
  label?: React.ReactNode;
  sx?: SxProps<Theme>;
}

/** Compact policy status indicator used in the Sentinel top bar. */
export const PolicyStatusChip: React.FC<PolicyStatusChipProps> = ({
  status = 'NORMAL',
  label,
  sx,
}) => {
  const tone =
    status === 'NORMAL'
      ? { color: '#34D399', background: 'rgba(16, 185, 129, 0.12)', border: 'rgba(16, 185, 129, 0.35)' }
      : status === 'PENDING'
        ? { color: '#FBBF24', background: 'rgba(245, 158, 11, 0.12)', border: 'rgba(245, 158, 11, 0.35)' }
        : { color: '#FB7185', background: 'rgba(244, 63, 94, 0.12)', border: 'rgba(244, 63, 94, 0.35)' };
  const mergedSx: SxProps<Theme> = [
    {
      backgroundColor: tone.background,
      border: `1px solid ${tone.border}`,
      color: tone.color,
      fontWeight: 700,
      fontSize: '0.72rem',
    },
    ...(Array.isArray(sx) ? sx : sx ? [sx] : []),
  ];
  return <Chip size='small' label={label ?? status} sx={mergedSx} />;
};

export interface SentinelShellProps {
  adapter: ShellAdapter;
  navbar?: React.ReactNode;
  fullBleed?: boolean;
  children: React.ReactNode;
}

export const SentinelShell: React.FC<SentinelShellProps> = ({
  navbar,
  fullBleed = false,
  children,
}) => {
  if (fullBleed) {
    return <>{children}</>;
  }
  return (
    <Box sx={{ minHeight: '100vh', display: 'flex', flexDirection: 'column' }}>
      {navbar ? <Box component='header'>{navbar}</Box> : null}
      <Box component='main' sx={{ flexGrow: 1, minWidth: 0 }}>
        {children}
      </Box>
    </Box>
  );
};
