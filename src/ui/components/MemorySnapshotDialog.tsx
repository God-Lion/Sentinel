import React, { useRef, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControlLabel from '@mui/material/FormControlLabel';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';
import RestoreRoundedIcon from '@mui/icons-material/RestoreRounded';
import UploadFileRoundedIcon from '@mui/icons-material/UploadFileRounded';
import {
  MemorySnapshotApi,
  type MemoryImportMode,
  type MemoryImportPreview,
  type MemoryImportResult,
} from '../services/memorySnapshotApi.js';
import { errorMessage } from '../services/apiClient.js';

export interface MemorySnapshotDialogProps {
  open: boolean;
  onClose: () => void;
  onImported: () => Promise<void> | void;
}

const PreviewSummary: React.FC<{ preview: MemoryImportPreview }> = ({ preview }) => (
  <Box sx={{ p: 1.5, borderRadius: 2, border: '1px solid', borderColor: 'divider', display: 'flex', flexDirection: 'column', gap: 1 }}>
    <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75 }}>
      <Typography variant='caption' sx={{ fontWeight: 700 }}>
        Schema v{preview.schemaVersion} &bull; Exported {new Date(preview.exportedAt).toLocaleString()}
      </Typography>
      <Chip size='small' variant='outlined' label={`Scope: ${preview.scope.profile}/${preview.scope.agentId}`} />
    </Box>
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
      <Chip size='small' color='primary' label={`${preview.counts.snapshotMemories} memories in file`} />
      <Chip size='small' color='success' variant='outlined' label={`${preview.counts.newMemories} new`} />
      <Chip size='small' variant='outlined' label={`${preview.counts.duplicateMemories} duplicates`} />
      {preview.counts.conflictingMemories > 0 && (
        <Chip size='small' color='warning' variant='outlined' label={`${preview.counts.conflictingMemories} ID conflicts`} />
      )}
      {preview.counts.snapshotArtifacts > 0 && (
        <Chip size='small' variant='outlined' label={`${preview.counts.snapshotArtifacts} artifacts`} />
      )}
    </Box>
    {preview.warnings.map((w) => (
      <Alert key={w} severity={preview.isEmpty ? 'info' : 'warning'} sx={{ py: 0.25 }}>
        {w}
      </Alert>
    ))}
  </Box>
);

export const MemorySnapshotDialog: React.FC<MemorySnapshotDialogProps> = ({ open, onClose, onImported }) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);
  const [preview, setPreview] = useState<MemoryImportPreview | null>(null);
  const [result, setResult] = useState<MemoryImportResult | null>(null);
  const [mode, setMode] = useState<MemoryImportMode>('merge');
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restoreNotice, setRestoreNotice] = useState<string | null>(null);

  const resetState = () => {
    setFileName(null);
    setPreview(null);
    setResult(null);
    setMode('merge');
    setConfirmReplace(false);
    setError(null);
    setRestoreNotice(null);
  };

  const handleClose = () => {
    if (busy) return;
    resetState();
    onClose();
  };

  const loadFile = async (file: File) => {
    setBusy(true);
    setError(null);
    setResult(null);
    setRestoreNotice(null);
    setFileName(file.name);
    try {
      const text = await file.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error('Selected file is not valid JSON.');
      }
      const nextPreview = await MemorySnapshotApi.previewImport(parsed);
      setPreview(nextPreview);
      setConfirmReplace(false);
    } catch (err) {
      setPreview(null);
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCommit = async () => {
    if (!preview) return;
    setBusy(true);
    setError(null);
    try {
      const res = await MemorySnapshotApi.commitImport({
        dryRunToken: preview.dryRunToken,
        mode,
        confirmReplace: mode === 'replace' ? confirmReplace : undefined,
      });
      setResult(res);
      setPreview(null);
      await onImported();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreBackup = async () => {
    if (!result?.backupId) return;
    setBusy(true);
    setError(null);
    try {
      const res = await MemorySnapshotApi.restoreBackup(result.backupId);
      setRestoreNotice(`Restored pre-import backup ${result.backupId} (${res.result.restoredDatabases.length} DB file(s)).`);
      await onImported();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const canCommit = Boolean(preview && !busy && (mode === 'merge' || confirmReplace));

  return (
    <Dialog open={open} onClose={handleClose} maxWidth='sm' fullWidth>
      <DialogTitle sx={{ fontWeight: 800, display: 'flex', alignItems: 'center', gap: 1 }}>
        <UploadFileRoundedIcon color='primary' />
        Import Memory Snapshot
      </DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 1 }}>
        <Box
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            const file = e.dataTransfer.files?.[0];
            if (file) void loadFile(file);
          }}
          sx={{
            p: 2.5,
            textAlign: 'center',
            borderRadius: 2,
            border: '1px dashed',
            borderColor: 'divider',
            cursor: 'pointer',
          }}
          onClick={() => fileInputRef.current?.click()}
        >
          <input
            ref={fileInputRef}
            type='file'
            accept='.json,application/json'
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void loadFile(file);
              e.target.value = '';
            }}
          />
          <Typography variant='body2' sx={{ fontWeight: 600 }}>
            {fileName ? `Selected: ${fileName}` : 'Drop a memory snapshot (.json) here or click to browse'}
          </Typography>
          <Typography variant='caption' color='text.secondary'>
            Validates schema version, SHA-256 checksum, and duplicates before writing.
          </Typography>
        </Box>

        {busy && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <CircularProgress size={16} />
            <Typography variant='caption'>Processing snapshot…</Typography>
          </Box>
        )}

        {error && <Alert severity='error'>{error}</Alert>}
        {restoreNotice && <Alert severity='success'>{restoreNotice}</Alert>}

        {preview && (
          <>
            <PreviewSummary preview={preview} />
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1 }}>
              <ToggleButtonGroup
                size='small'
                exclusive
                value={mode}
                onChange={(_e, next: MemoryImportMode | null) => {
                  if (next) {
                    setMode(next);
                    setConfirmReplace(false);
                  }
                }}
              >
                <ToggleButton value='merge'>Merge (Keep Existing)</ToggleButton>
                <ToggleButton value='replace' color='warning'>Replace All</ToggleButton>
              </ToggleButtonGroup>
              <Typography variant='caption' color='text.secondary'>
                Pre-import SQLite backup is created automatically.
              </Typography>
            </Box>
            {mode === 'replace' && (
              <FormControlLabel
                control={<Checkbox checked={confirmReplace} onChange={(e) => setConfirmReplace(e.target.checked)} color='warning' />}
                label={
                  <Typography variant='caption' color='warning.main' sx={{ fontWeight: 600 }}>
                    Confirm replacing {preview.counts.existingMemories} existing memory record(s) with this snapshot
                  </Typography>
                }
              />
            )}
          </>
        )}

        {result && (
          <Alert
            severity='success'
            action={
              result.backupId ? (
                <Button
                  color='inherit'
                  size='small'
                  startIcon={<RestoreRoundedIcon />}
                  disabled={busy}
                  onClick={() => void handleRestoreBackup()}
                >
                  Restore Backup
                </Button>
              ) : undefined
            }
          >
            <Typography variant='body2' sx={{ fontWeight: 700 }}>
              Import complete ({result.mode})
            </Typography>
            <Typography variant='caption' component='div'>
              Memories: {result.importedMemories} imported, {result.overwrittenMemories} updated, {result.skippedMemories} skipped &bull;
              Artifacts: {result.importedArtifacts} imported, {result.overwrittenArtifacts} updated, {result.skippedArtifacts} skipped
              {result.backupId ? ` • Pre-import backup: ${result.backupId}` : ''}
            </Typography>
          </Alert>
        )}
      </DialogContent>
      <DialogActions sx={{ p: 2, pt: 0 }}>
        <Button onClick={handleClose} disabled={busy} color='inherit'>
          {result ? 'Done' : 'Cancel'}
        </Button>
        {preview && (
          <Button
            variant='contained'
            color={mode === 'replace' ? 'warning' : 'primary'}
            disabled={!canCommit}
            onClick={() => void handleCommit()}
          >
            {mode === 'replace' ? 'Replace Memories' : 'Merge Memories'}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
};
