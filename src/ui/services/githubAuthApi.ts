/**
 * HTTP client for `/api/auth/github/*`.
 * Tokens are persisted exclusively on the backend (`gh` CLI / Drive backup) and never stored in browser storage.
 */
import { apiJson, apiUrl } from './apiClient.js';
import type {
  GitHubAuthStatusResponse,
  GitHubDevicePollResponse,
  GitHubDeviceStartResponse,
} from '../types.js';

export interface GitHubTokenAuthResponse {
  ok: boolean;
  auth: GitHubAuthStatusResponse;
}

export interface GitHubLogoutResponse {
  ok: boolean;
  auth: GitHubAuthStatusResponse;
}

export const GithubAuthApi = {
  /** Relative URL for the same-origin backend helper iframe (Colab / Cloudflare tunnel safe). */
  frameUrl(nonce: string, params?: { userCode?: string; verificationUri?: string }): string {
    const query = new URLSearchParams({ nonce });
    if (params?.userCode) query.set('user_code', params.userCode);
    if (params?.verificationUri) query.set('verification_uri', params.verificationUri);
    return `${apiUrl('/auth/github/frame')}?${query.toString()}`;
  },

  status(): Promise<GitHubAuthStatusResponse> {
    return apiJson<GitHubAuthStatusResponse>('/auth/github/status', undefined, 'GET');
  },

  startDeviceFlow(): Promise<GitHubDeviceStartResponse> {
    return apiJson<GitHubDeviceStartResponse>('/auth/github/device/start', {}, 'POST');
  },

  pollDeviceFlow(sessionId?: string): Promise<GitHubDevicePollResponse> {
    return apiJson<GitHubDevicePollResponse>('/auth/github/device/poll', sessionId ? { sessionId } : {}, 'POST');
  },

  authenticateWithToken(token: string): Promise<GitHubTokenAuthResponse> {
    return apiJson<GitHubTokenAuthResponse>('/auth/github/token', { token }, 'POST');
  },

  logout(): Promise<GitHubLogoutResponse> {
    return apiJson<GitHubLogoutResponse>('/auth/github/logout', {}, 'POST');
  },
};
