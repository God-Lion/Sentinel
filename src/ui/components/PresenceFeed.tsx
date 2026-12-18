import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Box, Button, Chip, Collapse, Typography } from '@mui/material';
import { followNotices, getPresence, markNoticesRead, noticeKey, type Notice } from '../services/presenceApi.js';

/** How many unread notices show before the rest fold away. */
const SHOWN = 3;

const ago = (at: number): string => {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
};

/**
 * What Seraph raised without being asked: tasks waiting for approval, failures, alerts. Unread notices sit above the chat until
 * dismissed; nothing shows when there are none, or when the server has the presence layer off.
 */
export const PresenceFeed: React.FC = () => {
  const [notices, setNotices] = useState<Notice[]>([]);
  const [expanded, setExpanded] = useState(false);

  const add = useCallback((incoming: Notice[]) => {
    setNotices((shown) => {
      const known = new Set(shown.map(noticeKey));
      const fresh = incoming.filter((n) => !n.read && !known.has(noticeKey(n)));
      return fresh.length ? [...shown, ...fresh] : shown;
    });
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    void getPresence()
      .then((state) => state.enabled && add(state.notices))
      .catch(() => undefined);
    void followNotices((notice) => add([notice]), abort.signal);
    return () => abort.abort();
  }, [add]);

  const dismiss = (ids?: number[]) => {
    setNotices((shown) => (ids ? shown.filter((n) => !ids.includes(n.id)) : []));
    void markNoticesRead(ids).catch(() => undefined);
  };

  if (notices.length === 0) return null;
  const newestFirst = [...notices].reverse();
  const head = newestFirst.slice(0, SHOWN);
  const rest = newestFirst.slice(SHOWN);

  const riskBadgeFor = (notice: Notice): { label: string; color: 'error' | 'warning' | 'info' } | undefined => {
    const match = notice.items.find((i) => i.kind === 'codebase.updated') as
      | { kind: 'codebase.updated'; riskTier?: 'low' | 'medium' | 'high' | 'critical'; riskDomains?: string[] }
      | undefined;
    if (!match?.riskTier || match.riskTier === 'low') return undefined;
    const domains = match.riskDomains?.length ? ` · ${match.riskDomains.slice(0, 3).join(', ')}` : '';
    const color = match.riskTier === 'critical' ? 'error' : match.riskTier === 'high' ? 'warning' : 'info';
    return { label: `Blast radius: ${match.riskTier.toUpperCase()}${domains}`, color };
  };

  const row = (notice: Notice) => {
    const riskBadge = riskBadgeFor(notice);
    return (
      <Alert
        key={noticeKey(notice)}
        severity={notice.severity === 'critical' ? 'error' : notice.severity}
        variant='outlined'
        onClose={() => dismiss([notice.id])}
        sx={{ borderRadius: 2, '& .MuiAlert-message': { minWidth: 0, flexGrow: 1 } }}
      >
        {riskBadge && (
          <Box sx={{ mb: 0.5 }}>
            <Chip size='small' label={riskBadge.label} color={riskBadge.color} variant='outlined' />
          </Box>
        )}
        <Typography variant='body2' sx={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          {notice.text}
        </Typography>
        <Typography variant='caption' color='text.secondary'>
          {ago(notice.at)}
        </Typography>
      </Alert>
    );
  };

  return (
    <Box component='section' aria-label='Seraph notices' sx={{ display: 'flex', flexDirection: 'column', gap: 1, flexShrink: 0, maxHeight: '40%', overflowY: 'auto' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <Typography variant='subtitle2' color='text.secondary'>
          Seraph noticed {notices.length === 1 ? 'something' : `${notices.length} things`}
        </Typography>
        <Box sx={{ display: 'flex', gap: 1 }}>
          {rest.length > 0 && (
            <Button size='small' onClick={() => setExpanded((v) => !v)} sx={{ textTransform: 'none' }}>
              {expanded ? 'Show fewer' : `Show ${rest.length} more`}
            </Button>
          )}
          <Button size='small' onClick={() => dismiss()} sx={{ textTransform: 'none' }}>
            Dismiss all
          </Button>
        </Box>
      </Box>
      {head.map(row)}
      <Collapse in={expanded} unmountOnExit>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>{rest.map(row)}</Box>
      </Collapse>
    </Box>
  );
};
