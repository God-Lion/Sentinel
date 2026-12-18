import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  Link,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ContentCopyRoundedIcon from '@mui/icons-material/ContentCopyRounded';
import CheckRoundedIcon from '@mui/icons-material/CheckRounded';
import OpenInNewRoundedIcon from '@mui/icons-material/OpenInNewRounded';
import RefreshRoundedIcon from '@mui/icons-material/RefreshRounded';
import LogoutRoundedIcon from '@mui/icons-material/LogoutRounded';
import KeyRoundedIcon from '@mui/icons-material/KeyRounded';
import DevicesRoundedIcon from '@mui/icons-material/DevicesRounded';
import VerifiedUserRoundedIcon from '@mui/icons-material/VerifiedUserRounded';
import { GithubAuthApi } from '../services/githubAuthApi.js';
import type { UseGithubAuthResult } from '../hooks/useGithubAuth.js';
import { copyToClipboard } from '../utils/clipboard.js';

export interface GithubAuthModalProps {
  open: boolean;
  onClose: () => void;
  auth: UseGithubAuthResult;
}

function createSessionNonce(): string {
  const bytes = new Uint8Array(12);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * In-UI GitHub CLI authentication modal.
 *
 * Uses a sandboxed same-origin `<iframe>` (`/api/auth/github/frame`) solely for the backend-hosted
 * auth helper view (never embeds `github.com/login` directly, which sends `X-Frame-Options: DENY`),
 * while delegating GitHub's own device authorization step to a top-level popup/tab and offering a
 * server-side PAT fallback for headless/Colab environments.
 */
export const GithubAuthModal: React.FC<GithubAuthModalProps> = ({ open, onClose, auth }) => {
  const [pat, setPat] = useState('');
  const [copied, setCopied] = useState(false);
  const [frameReady, setFrameReady] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const nonce = useMemo(() => createSessionNonce(), [open]);

  // Refresh status whenever the modal opens
  useEffect(() => {
    if (open) {
      setCopied(false);
      void auth.refresh();
    }
  }, [open, auth.refresh]);

  const frameSrc = useMemo(() => GithubAuthApi.frameUrl(nonce), [nonce]);

  const statusText = useMemo(() => {
    if (!auth.status) return 'Checking GitHub CLI status...';
    if (!auth.status.installed) return 'GitHub CLI (gh) not installed on server';
    if (auth.status.authenticated) {
      return auth.status.login ? `Connected as @${auth.status.login}` : 'Connected to github.com';
    }
    if (auth.device) return 'Waiting for GitHub device approval';
    return 'Not connected to GitHub CLI';
  }, [auth.status, auth.device]);

  const syncFrameState = useCallback(() => {
    const targetWindow = iframeRef.current?.contentWindow;
    if (!targetWindow || typeof window === 'undefined') return;
    targetWindow.postMessage(
      {
        type: 'github-auth-frame-state',
        nonce,
        authenticated: Boolean(auth.status?.authenticated),
        statusText,
        userCode: auth.device?.user_code ?? '',
        verificationUri: auth.device?.verification_uri ?? 'https://github.com/login/device',
      },
      window.location.origin
    );
  }, [nonce, auth.status?.authenticated, statusText, auth.device?.user_code, auth.device?.verification_uri]);

  useEffect(() => {
    if (open && frameReady) {
      syncFrameState();
    }
  }, [open, frameReady, syncFrameState]);

  // Strict origin + per-session nonce verification for iframe messages
  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || data.type !== 'github-auth-frame-action') return;
      if (data.nonce !== nonce) return;

      if (data.action === 'ready') {
        setFrameReady(true);
        syncFrameState();
      } else if (data.action === 'refresh-status') {
        void auth.refresh();
      } else if (data.action === 'copy-code' && typeof data.userCode === 'string' && data.userCode) {
        void copyToClipboard(data.userCode).then((ok) => {
          if (ok) {
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          }
        });
      } else if (data.action === 'open-github') {
        const uri = typeof data.verificationUri === 'string' ? data.verificationUri : undefined;
        auth.openVerificationWindow(uri);
      }
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [open, nonce, auth, syncFrameState]);

  const handleCopyCode = async () => {
    if (!auth.device?.user_code) return;
    const ok = await copyToClipboard(auth.device.user_code);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handlePatSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const ok = await auth.submitToken(pat);
    if (ok) {
      setPat('');
    }
  };

  const statusChipColor =
    auth.state === 'authenticated'
      ? 'success'
      : auth.state === 'pending_device'
        ? 'warning'
        : auth.state === 'error'
          ? 'error'
          : 'default';

  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth='sm'
      fullWidth
      aria-labelledby='github-auth-dialog-title'
      slotProps={{
        paper: {
          sx: {
            backgroundColor: '#0b1220',
            backgroundImage: 'none',
            border: '1px solid rgba(255, 255, 255, 0.12)',
            borderRadius: 3,
          },
        },
      }}
    >
      <DialogTitle
        id='github-auth-dialog-title'
        sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, pb: 1 }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25 }}>
          <VerifiedUserRoundedIcon color={auth.state === 'authenticated' ? 'success' : 'primary'} fontSize='small' />
          <Typography variant='h6' component='span'>
            GitHub CLI Authentication
          </Typography>
          <Chip
            size='small'
            color={statusChipColor}
            label={
              auth.state === 'authenticated'
                ? auth.status?.login
                  ? `@${auth.status.login}`
                  : 'Connected'
                : auth.state === 'pending_device'
                  ? 'Pending'
                  : 'Disconnected'
            }
          />
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
          <Tooltip title='Refresh GitHub auth status'>
            <span>
              <IconButton size='small' aria-label='Refresh GitHub auth status' onClick={() => void auth.refresh()} disabled={auth.loading}>
                {auth.loading ? <CircularProgress size={16} /> : <RefreshRoundedIcon fontSize='small' />}
              </IconButton>
            </span>
          </Tooltip>
          <IconButton size='small' aria-label='Close GitHub auth modal' onClick={onClose}>
            <CloseRoundedIcon fontSize='small' />
          </IconButton>
        </Box>
      </DialogTitle>

      <DialogContent dividers sx={{ borderColor: 'rgba(255, 255, 255, 0.08)' }}>
        <Stack spacing={2}>
          {auth.error && (
            <Alert severity='error' variant='outlined'>
              {auth.error}
            </Alert>
          )}

          {auth.popupBlocked && (
            <Alert severity='warning' variant='outlined'>
              Your browser blocked the popup window. Open{' '}
              <Link
                href={auth.device?.verification_uri || 'https://github.com/login/device'}
                target='_blank'
                rel='noopener noreferrer'
              >
                {auth.device?.verification_uri || 'https://github.com/login/device'}
              </Link>{' '}
              manually in a new tab and enter your one-time code.
            </Alert>
          )}

          {/* Same-origin backend-hosted auth helper iframe */}
          <Box
            sx={{
              borderRadius: 2,
              overflow: 'hidden',
              border: '1px solid rgba(148, 163, 184, 0.2)',
              backgroundColor: '#0b1220',
            }}
          >
            <Box
              component='iframe'
              ref={iframeRef}
              title='GitHub Auth Helper'
              data-testid='github-auth-helper-iframe'
              src={frameSrc}
              sandbox='allow-scripts allow-forms allow-same-origin'
              sx={{
                display: 'block',
                width: '100%',
                height: auth.device ? 230 : 165,
                border: 0,
                backgroundColor: '#0b1220',
              }}
            />
          </Box>

          {/* Device Code OAuth flow */}
          {!auth.status?.authenticated && (
            <Box
              sx={{
                p: 2,
                borderRadius: 2,
                border: '1px solid rgba(129, 140, 248, 0.25)',
                backgroundColor: 'rgba(15, 23, 42, 0.6)',
              }}
            >
              <Stack spacing={1.5}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <DevicesRoundedIcon fontSize='small' color='primary' />
                  <Typography variant='subtitle2' fontWeight={700}>
                    Option 1: GitHub Device Login (Recommended)
                  </Typography>
                </Box>

                {!auth.device ? (
                  <Box>
                    <Typography variant='body2' color='text.secondary' sx={{ mb: 1.5 }}>
                      Generate a one-time GitHub device code and complete authorization in a top-level browser tab.
                      Credentials are persisted server-side for <code>gh</code> and git operations.
                    </Typography>
                    <Button
                      variant='contained'
                      size='small'
                      onClick={() => void auth.startDeviceFlow()}
                      disabled={auth.submitting || auth.status?.installed === false}
                      startIcon={auth.submitting ? <CircularProgress size={14} color='inherit' /> : <DevicesRoundedIcon />}
                    >
                      Start GitHub Device Login
                    </Button>
                  </Box>
                ) : (
                  <Stack spacing={1.5}>
                    <Box
                      sx={{
                        p: 1.5,
                        borderRadius: 1.5,
                        backgroundColor: '#020617',
                        border: '1px dashed rgba(129, 140, 248, 0.5)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 1,
                      }}
                    >
                      <Typography
                        data-testid='github-device-user-code'
                        sx={{
                          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                          fontSize: '1.25rem',
                          fontWeight: 800,
                          letterSpacing: '0.14em',
                          color: '#a5b4fc',
                        }}
                      >
                        {auth.device.user_code}
                      </Typography>
                      <Button
                        size='small'
                        variant='outlined'
                        onClick={() => void handleCopyCode()}
                        startIcon={copied ? <CheckRoundedIcon /> : <ContentCopyRoundedIcon />}
                      >
                        {copied ? 'Copied' : 'Copy code'}
                      </Button>
                    </Box>

                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                      <Button
                        variant='contained'
                        size='small'
                        onClick={() => auth.openVerificationWindow(auth.device?.verification_uri)}
                        endIcon={<OpenInNewRoundedIcon fontSize='small' />}
                      >
                        Open GitHub in Popup / Tab
                      </Button>
                      <Button size='small' variant='text' color='inherit' onClick={auth.cancelDeviceFlow}>
                        Cancel
                      </Button>
                      {auth.polling && (
                        <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75, ml: 'auto' }}>
                          <CircularProgress size={14} />
                          <Typography variant='caption' color='text.secondary'>
                            Waiting for approval...
                          </Typography>
                        </Box>
                      )}
                    </Box>
                  </Stack>
                )}
              </Stack>
            </Box>
          )}

          {/* Headless / Colab PAT fallback */}
          {!auth.status?.authenticated && (
            <>
              <Divider sx={{ borderColor: 'rgba(255, 255, 255, 0.08)' }} />
              <Box component='form' onSubmit={(e) => void handlePatSubmit(e)}>
                <Stack spacing={1.25}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <KeyRoundedIcon fontSize='small' color='secondary' />
                    <Typography variant='subtitle2' fontWeight={700}>
                      Option 2: Personal Access Token (Headless / Colab Fallback)
                    </Typography>
                  </Box>
                  <Typography variant='caption' color='text.secondary'>
                    Sent directly to the local server and stored via <code>gh auth login --with-token</code> (and Google Drive backup when mounted). Never saved in browser storage.
                  </Typography>
                  <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1}>
                    <TextField
                      size='small'
                      fullWidth
                      type='password'
                      autoComplete='off'
                      placeholder='ghp_... or github_pat_...'
                      value={pat}
                      onChange={(e) => setPat(e.target.value)}
                      disabled={auth.submitting || auth.status?.installed === false}
                      inputProps={{ 'aria-label': 'GitHub Personal Access Token' }}
                    />
                    <Button
                      type='submit'
                      variant='outlined'
                      size='small'
                      disabled={auth.submitting || !pat.trim() || auth.status?.installed === false}
                      sx={{ flexShrink: 0 }}
                    >
                      Save Token
                    </Button>
                  </Stack>
                </Stack>
              </Box>
            </>
          )}

          {auth.status?.authenticated && (
            <Alert severity='success' variant='outlined'>
              GitHub CLI is authenticated{auth.status.login ? ` as @${auth.status.login}` : ''} (source: {auth.status.source}). Automated PR creation and git operations are ready.
            </Alert>
          )}
        </Stack>
      </DialogContent>

      <DialogActions sx={{ px: 2.5, py: 1.5, justifyContent: 'space-between' }}>
        {auth.status?.authenticated ? (
          <Button
            size='small'
            color='error'
            variant='outlined'
            startIcon={<LogoutRoundedIcon fontSize='small' />}
            onClick={() => void auth.logout()}
            disabled={auth.submitting}
          >
            Sign Out
          </Button>
        ) : (
          <Box />
        )}
        <Button size='small' onClick={onClose}>
          Close
        </Button>
      </DialogActions>
    </Dialog>
  );
};
