import { describe, it, expect } from 'vitest';
import { sentinelTheme } from '../src/ui/theme/sentinelTheme.js';
import {
  createSentinelShellAdapter,
  SENTINEL_NAV_ITEMS,
  SENTINEL_SEARCH_ITEMS,
} from '../src/ui/shell/SentinelShellAdapter.js';

describe('Phase 4: Sentinel UI Adoption (@serafort/ui-tokens & @serafort/ui-shell)', () => {
  it('composes sentinelTheme from @serafort/ui-tokens in dark mode', () => {
    expect(sentinelTheme.palette.mode).toBe('dark');
    expect(sentinelTheme.palette.background.default).toBe('#030712');
    expect(sentinelTheme.palette.primary.main).toBe('#818cf8');
    expect(sentinelTheme.shape.borderRadius).toBe(16);
  });

  it('builds a decoupled ShellAdapter with Sentinel nav and search items', () => {
    const adapter = createSentinelShellAdapter({
      auth: { user: { fullName: 'Operator' }, isAuthenticated: true, isAdmin: true },
    });
    expect(adapter.auth.isAuthenticated).toBe(true);
    expect(adapter.getNavItems('horizontal')).toEqual(SENTINEL_NAV_ITEMS);
    expect(adapter.getSearchItems()).toEqual(SENTINEL_SEARCH_ITEMS);
    expect(adapter.getNavItems('horizontal').some((i) => i.id === 'board')).toBe(true);
    expect(adapter.getNavItems('horizontal').some((i) => i.id === 'corporate-governance')).toBe(true);
  });
});
