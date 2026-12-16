import React, { useEffect, useState } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Collapse from '@mui/material/Collapse';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import CircularProgress from '@mui/material/CircularProgress';
import FingerprintRoundedIcon from '@mui/icons-material/FingerprintRounded';
import ContentCopyRoundedIcon from '@mui/icons-material/ContentCopyRounded';
import VerifiedUserRoundedIcon from '@mui/icons-material/VerifiedUserRounded';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import type { ChainBlock, ChainKind, ChainVerification } from '../../core/workspace/types.js';
import { WorkspaceApi } from '../services/workspaceApi.js';
import { useWorkspace } from '../hooks/useWorkspaceStore.js';
import { copyToClipboard } from '../utils/clipboard.js';

const KIND_LABELS: Record<ChainKind, string> = {
  'workspace.created': 'Identity created',
  'workspace.connected': 'Connected',
  'task.created': 'Task created',
  'task.settled': 'Run finished',
  'prompt.used': 'Quick Prompt used',
  'mission.used': 'Quick Mission used',
  'suggestion.dismissed': 'Suggestion dismissed',
};

const short = (hash: string): string => `${hash.slice(0, 8)}…${hash.slice(-6)}`;

/** One line about a block: what it was about, in the words the block itself carries. */
function describe(block: ChainBlock): string {
  const data = block.data as Record<string, any>;
  switch (block.kind) {
    case 'task.created':
      return String(data.title ?? block.ref);
    case 'task.settled':
      return `${data.title ?? block.ref}: ${data.outcome ?? 'ended'}${data.files?.count ? `, ${data.files.count} file${data.files.count === 1 ? '' : 's'} changed` : ''}`;
    case 'prompt.used':
    case 'mission.used':
    case 'suggestion.dismissed':
      return String(data.title ?? block.ref);
    case 'workspace.connected':
      return String(data.name ?? block.ref);
    default:
      return String(data.name ?? '');
  }
}

/**
 * The identity a connected folder was given and the ledger behind it: an id derived from the first block, the newest block's
 * hash (which commits to all the others), and a check that every block still matches the next one. A tamper-evident record of
 * what was done in the workspace, not a signature.
 */
export const WorkspaceIdentityCard: React.FC = () => {
  const workspace = useWorkspace();
  const [open, setOpen] = useState(false);
  const [blocks, setBlocks] = useState<ChainBlock[]>([]);
  const [verification, setVerification] = useState<ChainVerification | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [copied, setCopied] = useState(false);

  // Whatever was checked belongs to the ledger as it was: any new block makes it stale
  useEffect(() => setVerification(null), [workspace?.headHash]);
  useEffect(() => {
    if (!open || !workspace) return;
    let live = true;
    WorkspaceApi.chain(workspace.id, 8)
      .then((found) => live && setBlocks(found))
      .catch(() => live && setBlocks([]));
    return () => {
      live = false;
    };
  }, [open, workspace?.id, workspace?.headHash]);

  if (!workspace) return null;

  const verify = async () => {
    setVerifying(true);
    try {
      setVerification(await WorkspaceApi.verify(workspace.id));
    } catch {
      setVerification({ ok: false, blocks: workspace.blocks, head: workspace.headHash, reason: 'the ledger could not be read' });
    } finally {
      setVerifying(false);
    }
  };

  return (
    <Box sx={{ borderTop: '1px solid rgba(255, 255, 255, 0.06)', pt: 1.5, display: 'flex', flexDirection: 'column', gap: 1 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
        <FingerprintRoundedIcon sx={{ fontSize: 18, color: 'primary.light' }} />
        <Typography variant='caption' sx={{ fontWeight: 700, color: 'text.secondary' }}>
          Workspace identity
        </Typography>
        <Chip label={workspace.id} size='small' variant='outlined' sx={{ fontFamily: 'monospace', fontSize: '0.72rem', height: 22 }} />
        <Tooltip title={copied ? 'Copied' : 'Copy the id'}>
          <IconButton
            size='small'
            aria-label='Copy workspace id'
            onClick={async () => {
              setCopied(await copyToClipboard(workspace.id));
              window.setTimeout(() => setCopied(false), 1500);
            }}
            sx={{ p: 0.25 }}
          >
            <ContentCopyRoundedIcon sx={{ fontSize: 15 }} />
          </IconButton>
        </Tooltip>
        <Typography variant='caption' color='text.secondary'>
          {workspace.blocks} block{workspace.blocks === 1 ? '' : 's'} · connected {workspace.connections}×
        </Typography>
        <Box sx={{ flexGrow: 1 }} />
        <Button size='small' color='inherit' startIcon={verifying ? <CircularProgress size={14} color='inherit' /> : <VerifiedUserRoundedIcon />} onClick={() => void verify()} disabled={verifying}>
          Verify ledger
        </Button>
        <Button size='small' color='inherit' endIcon={<ExpandMoreRoundedIcon sx={{ transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 0.2s' }} />} onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          Activity
        </Button>
      </Box>

      <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace', wordBreak: 'break-all' }}>
        head {short(workspace.headHash)} · created {new Date(workspace.createdAt).toLocaleString()}
      </Typography>

      {verification && (
        <Typography variant='caption' role='status' sx={{ color: verification.ok ? 'success.light' : 'error.light' }}>
          {verification.ok
            ? `Verified: all ${verification.blocks} blocks match, ending at ${short(verification.head)}.`
            : `Not verified: block ${verification.brokenAt ?? '?'} ${verification.reason ?? 'does not check out'}.`}
        </Typography>
      )}

      <Collapse in={open} unmountOnExit>
        <Box component='ol' sx={{ m: 0, p: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 0.5 }} aria-label='Recent ledger activity'>
          {blocks.map((b) => (
            <Box component='li' key={b.seq} sx={{ display: 'flex', gap: 1, alignItems: 'baseline', flexWrap: 'wrap' }}>
              <Typography variant='caption' color='text.disabled' sx={{ fontFamily: 'monospace', minWidth: 28 }}>
                #{b.seq}
              </Typography>
              <Typography variant='caption' sx={{ fontWeight: 600 }}>
                {KIND_LABELS[b.kind] ?? b.kind}
              </Typography>
              <Typography variant='caption' color='text.secondary' sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                {describe(b)}
              </Typography>
              <Typography variant='caption' color='text.disabled'>
                {new Date(b.at).toLocaleString()}
              </Typography>
            </Box>
          ))}
        </Box>
      </Collapse>
    </Box>
  );
};
