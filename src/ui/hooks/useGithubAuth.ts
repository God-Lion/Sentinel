import { useCallback, useEffect, useRef, useState } from 'react';
import { errorMessage } from '../services/apiClient.js';
import { GithubAuthApi } from '../services/githubAuthApi.js';
import type { GitHubAuthStatusResponse, GitHubDeviceStartResponse } from '../types.js';

export type GithubAuthState = 'disconnected' | 'pending_device' | 'authenticated' | 'error';

export interface UseGithubAuthOptions {
  /** When true, fetches initial status on mount. Defaults to true. */
  autoLoad?: boolean;
}

export interface UseGithubAuthResult {
  state: GithubAuthState;
  status: GitHubAuthStatusResponse | null;
  device: GitHubDeviceStartResponse | null;
  loading: boolean;
  submitting: boolean;
  polling: boolean;
  popupBlocked: boolean;
  error: string | null;
  refresh: () => Promise<GitHubAuthStatusResponse | null>;
  startDeviceFlow: () => Promise<GitHubDeviceStartResponse | null>;
  cancelDeviceFlow: () => void;
  submitToken: (token: string) => Promise<boolean>;
  logout: () => Promise<boolean>;
  openVerificationWindow: (uri?: string) => boolean;
}

/**
 * Manages GitHub CLI authentication state, OAuth device-flow polling with backoff,
 * popup-blocker detection, and PAT fallback. Never stores credentials in browser storage.
 */
export function useGithubAuth(options: UseGithubAuthOptions = {}): UseGithubAuthResult {
  const { autoLoad = true } = options;
  const [status, setStatus] = useState<GitHubAuthStatusResponse | null>(null);
  const [device, setDevice] = useState<GitHubDeviceStartResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [polling, setPolling] = useState(false);
  const [popupBlocked, setPopupBlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSessionRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    setPolling(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  const schedulePoll = useCallback(
    (sessionId: string, delaySeconds: number, consecutiveErrors = 0) => {
      clearPollTimer();
      if (!mountedRef.current || activeSessionRef.current !== sessionId) return;
      setPolling(true);

      const safeDelayMs = Math.max(2, Math.min(60, delaySeconds)) * 1000;
      pollTimerRef.current = setTimeout(async () => {
        if (!mountedRef.current || activeSessionRef.current !== sessionId) return;
        try {
          const result = await GithubAuthApi.pollDeviceFlow(sessionId);
          if (!mountedRef.current || activeSessionRef.current !== sessionId) return;

          if (result.status === 'authenticated') {
            activeSessionRef.current = null;
            clearPollTimer();
            setDevice(null);
            setError(null);
            if (result.auth) {
              setStatus(result.auth);
            } else {
              const latest = await GithubAuthApi.status().catch(() => null);
              if (mountedRef.current && latest) setStatus(latest);
            }
            return;
          }

          if (result.status === 'pending') {
            const nextInterval = typeof result.interval === 'number' && result.interval > 0 ? result.interval : delaySeconds;
            schedulePoll(sessionId, nextInterval, 0);
            return;
          }

          // expired, denied, or terminal error
          activeSessionRef.current = null;
          clearPollTimer();
          setDevice(null);
          setError(result.error || 'GitHub device authorization did not complete.');
        } catch (err) {
          if (!mountedRef.current || activeSessionRef.current !== sessionId) return;
          const nextErrors = consecutiveErrors + 1;
          if (nextErrors >= 4) {
            activeSessionRef.current = null;
            clearPollTimer();
            setError(errorMessage(err));
            return;
          }
          const backoffSeconds = Math.min(30, Math.max(delaySeconds, 5) * Math.pow(2, nextErrors - 1));
          schedulePoll(sessionId, backoffSeconds, nextErrors);
        }
      }, safeDelayMs);
    },
    [clearPollTimer]
  );

  const refresh = useCallback(async (): Promise<GitHubAuthStatusResponse | null> => {
    setLoading(true);
    try {
      const next = await GithubAuthApi.status();
      if (!mountedRef.current) return next;
      setStatus(next);
      setError(next.authenticated ? null : next.error && !next.installed ? next.error : null);
      if (next.authenticated) {
        activeSessionRef.current = null;
        clearPollTimer();
        setDevice(null);
      } else if (next.pendingDevice && !activeSessionRef.current) {
        setDevice(next.pendingDevice);
        activeSessionRef.current = next.pendingDevice.sessionId;
        schedulePoll(next.pendingDevice.sessionId, next.pendingDevice.interval);
      }
      return next;
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
      return null;
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [clearPollTimer, schedulePoll]);

  useEffect(() => {
    if (autoLoad) {
      void refresh();
    }
  }, [autoLoad, refresh]);

  const startDeviceFlow = useCallback(async (): Promise<GitHubDeviceStartResponse | null> => {
    setSubmitting(true);
    setError(null);
    setPopupBlocked(false);
    try {
      const started = await GithubAuthApi.startDeviceFlow();
      if (!mountedRef.current) return started;
      setDevice(started);
      activeSessionRef.current = started.sessionId;
      schedulePoll(started.sessionId, started.interval);
      return started;
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
      return null;
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  }, [schedulePoll]);

  const cancelDeviceFlow = useCallback(() => {
    activeSessionRef.current = null;
    clearPollTimer();
    setDevice(null);
  }, [clearPollTimer]);

  const submitToken = useCallback(
    async (rawToken: string): Promise<boolean> => {
      const trimmed = rawToken.trim();
      if (!trimmed) {
        setError('Enter a GitHub Personal Access Token.');
        return false;
      }
      setSubmitting(true);
      setError(null);
      try {
        const res = await GithubAuthApi.authenticateWithToken(trimmed);
        if (!mountedRef.current) return true;
        activeSessionRef.current = null;
        clearPollTimer();
        setDevice(null);
        setStatus(res.auth);
        return Boolean(res.auth?.authenticated);
      } catch (err) {
        if (mountedRef.current) setError(errorMessage(err));
        return false;
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    },
    [clearPollTimer]
  );

  const logout = useCallback(async (): Promise<boolean> => {
    setSubmitting(true);
    setError(null);
    try {
      const res = await GithubAuthApi.logout();
      if (!mountedRef.current) return true;
      activeSessionRef.current = null;
      clearPollTimer();
      setDevice(null);
      setStatus(res.auth);
      return true;
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
      return false;
    } finally {
      if (mountedRef.current) setSubmitting(false);
    }
  }, [clearPollTimer]);

  const openVerificationWindow = useCallback(
    (uri?: string): boolean => {
      const target = uri || device?.verification_uri || 'https://github.com/login/device';
      if (!target.startsWith('https://github.com')) return false;
      const win = window.open(target, '_blank', 'noopener,noreferrer');
      if (!win) {
        setPopupBlocked(true);
        return false;
      }
      setPopupBlocked(false);
      return true;
    },
    [device?.verification_uri]
  );

  const state: GithubAuthState = status?.authenticated
    ? 'authenticated'
    : device
      ? 'pending_device'
      : error
        ? 'error'
        : 'disconnected';

  return {
    state,
    status,
    device,
    loading,
    submitting,
    polling,
    popupBlocked,
    error,
    refresh,
    startDeviceFlow,
    cancelDeviceFlow,
    submitToken,
    logout,
    openVerificationWindow,
  };
}
