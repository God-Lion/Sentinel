import React, { useCallback, useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Divider from '@mui/material/Divider';
import Typography from '@mui/material/Typography';
import BackupRoundedIcon from '@mui/icons-material/BackupRounded';
import RestoreRoundedIcon from '@mui/icons-material/RestoreRounded';
import VerifiedUserRoundedIcon from '@mui/icons-material/VerifiedUserRounded';
import type { BackupManifest, RestoreResult } from '../../core/utils/sqlite_backup.js';
import { apiJson, errorMessage } from '../services/apiClient.js';

interface BackupListResponse {
  snapshots: BackupManifest[];
  backupDir: string;
  encryptedByDefault: boolean;
  s3Configured: boolean;
}

/** Operators can trigger online SQLite snapshots, verify checksums, and restore databases with explicit confirmation. */
export const BackupSnapshotCard: React.FC = () => {
  const [data, setData] = useState<BackupListResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<BackupManifest | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await apiJson<BackupListResponse>('/backups', undefined, 'GET');
      setData(res);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const createSnapshot = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiJson<{ manifest: BackupManifest }>('/backups', {});
      setNotice(`Snapshot ${res.manifest.id} created (${res.manifest.files.length} database(s)).`);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const verifySnapshot = async (id: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiJson<{ result: RestoreResult }>(`/backups/${encodeURIComponent(id)}/verify`, {});
      setNotice(`Verified ${res.result.verifiedFiles} database file(s) in ${id} (SHA-256 OK).`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const runRestore = async () => {
    const target = confirmRestore;
    setConfirmRestore(null);
    if (!target) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiJson<{ result: RestoreResult }>(`/backups/${encodeURIComponent(target.id)}/restore`, { confirm: true });
      setNotice(`Restored ${res.result.restoredDatabases.length} database(s) from ${target.id}. Restart server if active connections hold old pages.`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Box sx={{ pt: 2 }}>
      <Divider sx={{ mb: 2 }} />
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1, mb: 1.5 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <BackupRoundedIcon color='primary' fontSize='small' />
          <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
            SQLite Snapshots &amp; Recovery
          </Typography>
          {data?.encryptedByDefault && <Chip size='small' color='success' variant='outlined' label='AES-256-GCM' />}
          {data?.s3Configured && <Chip size='small' color='info' variant='outlined' label='S3 sync ready' />}
        </Box>
        <Button size='small' variant='outlined' startIcon={<BackupRoundedIcon />} disabled={busy} onClick={() => void createSnapshot()}>
          Create Snapshot
        </Button>
      </Box>

      {notice && <Alert severity='success' sx={{ mb: 1.5 }} onClose={() => setNotice(null)}>{notice}</Alert>}
      {error && <Alert severity='error' sx={{ mb: 1.5 }} onClose={() => setError(null)}>{error}</Alert>}

      {!data || data.snapshots.length === 0 ? (
        <Typography variant='caption' color='text.secondary'>
          No snapshots recorded yet. Click Create Snapshot to back up all local SQLite databases online.
        </Typography>
      ) : (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          {data.snapshots.slice(0, 5).map((snap) => (
            <Box key={snap.id} sx={{ display: 'flex', alignItems: 'center', gap: 1, p: 1, borderRadius: 1.5, border: '1px solid', borderColor: 'divider', flexWrap: 'wrap' }}>
              <Typography variant='caption' sx={{ fontFamily: 'monospace', fontWeight: 700 }}>
                {snap.id}
              </Typography>
              <Chip size='small' label={`${snap.files.length} DB(s)`} sx={{ height: 20, fontSize: '0.68rem' }} />
              {snap.encrypted && <Chip size='small' color='success' variant='outlined' label='Encrypted' sx={{ height: 20, fontSize: '0.68rem' }} />}
              <Box sx={{ flexGrow: 1 }} />
              <Button size='small' startIcon={<VerifiedUserRoundedIcon />} disabled={busy} onClick={() => void verifySnapshot(snap.id)}>
                Verify
              </Button>
              <Button size='small' color='warning' startIcon={<RestoreRoundedIcon />} disabled={busy} onClick={() => setConfirmRestore(snap)}>
                Restore
              </Button>
            </Box>
          ))}
        </Box>
      )}

      <Dialog open={Boolean(confirmRestore)} onClose={() => setConfirmRestore(null)} maxWidth='xs' fullWidth>
        <DialogTitle>Confirm Database Restore</DialogTitle>
        <DialogContent>
          <Typography variant='body2'>
            Restore snapshot <strong>{confirmRestore?.id}</strong>? This overwrites {confirmRestore?.files.length ?? 0} SQLite database file(s) in place.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmRestore(null)} color='inherit'>Cancel</Button>
          <Button onClick={() => void runRestore()} color='warning' variant='contained'>Restore</Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
};
