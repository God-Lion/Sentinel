import { apiJson } from './apiClient.js';
import type { GrantView, Pending } from '../../core/trust/service.js';
import type { DeviceGrantView } from '../../core/trust/devices.js';
import type { TrustProposal } from '../../core/trust/proposals.js';
import type { TrustEvent } from '../../core/trust/store.js';

export type { GrantView, Pending, TrustProposal, TrustEvent, DeviceGrantView };

export interface TrustState {
  enabled: boolean;
  limits?: { maxDailyUsd: number; maxDays: number; maxExtensionUsd: number };
  grants: GrantView[];
  deviceGrants: DeviceGrantView[];
  home: { connected: boolean; policyProblem?: string };
  pending: Pending;
  proposals: TrustProposal[];
  audit: TrustEvent[];
}

export interface NewGrant {
  profile: string;
  keywords: string[];
  maxRisk: 'low' | 'medium';
  dailyBudgetUsd: number;
  maxRunUsd: number;
  maxRunsPerDay: number;
  days: number;
  note?: string;
}

export interface NewDeviceGrant {
  patterns: string[];
  maxActionsPerDay: number;
  days: number;
}

export const TrustApi = {
  deviceGrant: (grant: NewDeviceGrant): Promise<DeviceGrantView> => apiJson<DeviceGrantView>('/trust/device-grants', grant, 'POST'),
  revokeDevice: (id: string): Promise<DeviceGrantView> => apiJson<DeviceGrantView>(`/trust/device-grants/${encodeURIComponent(id)}/revoke`, {}, 'POST'),
  state: (): Promise<TrustState> => apiJson<TrustState>('/trust', undefined, 'GET'),
  grant: (grant: NewGrant): Promise<GrantView> => apiJson<GrantView>('/trust/grants', grant, 'POST'),
  revoke: (id: string): Promise<GrantView> => apiJson<GrantView>(`/trust/grants/${encodeURIComponent(id)}/revoke`, {}, 'POST'),
  decide: (decision: 'APPROVED' | 'REJECTED', id?: string): Promise<{ handled: boolean; message: string }> => apiJson('/trust/decide', { decision, id }, 'POST'),
  extend: (amountUsd?: number): Promise<{ ok: boolean; message: string }> => apiJson('/trust/budget', { amountUsd }, 'POST'),
  declineBudget: (): Promise<{ ok: boolean; message: string }> => apiJson('/trust/budget', { decline: true }, 'POST'),
};
