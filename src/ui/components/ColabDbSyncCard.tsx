import React, { useCallback, useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import Collapse from '@mui/material/Collapse';
import Divider from '@mui/material/Divider';
import FormControlLabel from '@mui/material/FormControlLabel';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';
import CloudDownloadRoundedIcon from '@mui/icons-material/CloudDownloadRounded';
import DataObjectRoundedIcon from '@mui/icons-material/DataObjectRounded';
import ExpandLessRoundedIcon from '@mui/icons-material/ExpandLessRounded';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import SyncRoundedIcon from '@mui/icons-material/SyncRounded';
import {
  ColabDbApi,
  type ColabDbExportFormat,
  type ColabDbJob,
  type ColabDbParsedReport,
  type ColabDbPullRequest,
  type ColabDbSourceMode,
  type ColabDbStatusResponse,
} from '../services/colabDbApi.js';
import { errorMessage } from '../services/apiClient.js';

function jobStatusColor(status: ColabDbJob['status']): 'info' | 'success' | 'error' {
  if (status === 'succeeded') return 'success';
  if (status === 'failed') return 'error';
  return 'info';
}

interface SourceFieldsProps {
  mode: ColabDbSourceMode;
  disabled: boolean;
  session: string;
  remoteDbDir: string;
  force: boolean;
  sourceDir: string;
  sourceArchive: string;
  onSessionChange: (v: string) => void;
  onRemoteDbDirChange: (v: string) => void;
  onForceChange: (v: boolean) => void;
  onSourceDirChange: (v: string) => void;
  onSourceArchiveChange: (v: string) => void;
}

const SourceFields: React.FC<SourceFieldsProps> = (props) => {
  if (props.mode === 'ssh') {
    return (
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1.5, alignItems: 'center', mb: 1.5 }}>
        <TextField
          size='small'
          label='Colab Session'
          value={props.session}
          disabled={props.disabled}
          onChange={(e) => props.onSessionChange(e.target.value)}
          sx={{ minWidth: 180 }}
        />
        <TextField
          size='small'
          label='Remote DB Dir'
          value={props.remoteDbDir}
          disabled={props.disabled}
          onChange={(e) => props.onRemoteDbDirChange(e.target.value)}
          sx={{ minWidth: 260, flexGrow: 1 }}
        />
        <FormControlLabel
          control={<Checkbox size='small' checked={props.force} disabled={props.disabled} onChange={(e) => props.onForceChange(e.target.checked)} />}
          label={<Typography variant='caption'>Force SSH</Typography>}
        />
      </Box>
    );
  }
  if (props.mode === 'drive') {
    return (
      <Box sx={{ mb: 1.5 }}>
        <TextField
          fullWidth
          size='small'
          label='Local / Google Drive Folder Path'
          placeholder='e.g. G:\My Drive\agent_pipline\db'
          value={props.sourceDir}
          disabled={props.disabled}
          onChange={(e) => props.onSourceDirChange(e.target.value)}
        />
      </Box>
    );
  }
  return (
    <Box sx={{ mb: 1.5 }}>
      <TextField
        fullWidth
        size='small'
        label='Local Archive Path (.tar.gz / .tgz)'
        placeholder='e.g. C:\path\to\db_snap.tar.gz'
        value={props.sourceArchive}
        disabled={props.disabled}
        onChange={(e) => props.onSourceArchiveChange(e.target.value)}
      />
    </Box>
  );
};

const ReportSummary: React.FC<{ report: ColabDbParsedReport }> = ({ report }) => (
  <Box sx={{ p: 1.25, borderRadius: 1.5, border: '1px solid', borderColor: 'divider', mb: 1.5 }}>
    <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, mb: 0.75 }}>
      <Typography variant='caption' sx={{ fontWeight: 700 }}>
        Last Pull: {new Date(report.pulled_at).toLocaleString()}
      </Typography>
      <Chip size='small' label={`${report.totals.exported}/${report.totals.databases_found} DBs`} sx={{ height: 20, fontSize: '0.68rem' }} />
      <Chip
        size='small'
        color={report.totals.with_errors === 0 ? 'success' : 'warning'}
        variant='outlined'
        label={`${report.totals.integrity_ok} Integrity OK`}
        sx={{ height: 20, fontSize: '0.68rem' }}
      />
      <Chip size='small' variant='outlined' label={`${report.totals.total_rows.toLocaleString()} rows`} sx={{ height: 20, fontSize: '0.68rem' }} />
    </Box>
    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
      {report.databases.map((db) => (
        <Chip
          key={db.database}
          size='small'
          variant='outlined'
          color={db.error ? 'error' : 'default'}
          label={`${db.database} (${db.total_rows})`}
          sx={{ height: 20, fontSize: '0.68rem', fontFamily: 'monospace' }}
        />
      ))}
    </Box>
  </Box>
);

/** Operators can pull Colab SQLite snapshots into staged `colab-db/` and export bundles/manifests without touching live `db/*.db`. */
export const ColabDbSyncCard: React.FC = () => {
  const [status, setStatus] = useState<ColabDbStatusResponse | null>(null);
  const [job, setJob] = useState<ColabDbJob | null>(null);
  const [mode, setMode] = useState<ColabDbSourceMode>('ssh');
  const [session, setSession] = useState('agent-pipline');
  const [remoteDbDir, setRemoteDbDir] = useState('/content/agent_pipline/db');
  const [force, setForce] = useState(true);
  const [sourceDir, setSourceDir] = useState('');
  const [sourceArchive, setSourceArchive] = useState('');
  const [exporting, setExporting] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const next = await ColabDbApi.getStatus();
      setStatus(next);
      if (next.activeJob) setJob(next.activeJob);
      else if (next.lastJob) setJob(next.lastJob);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (!job || job.status !== 'running') return;
    const timer = window.setInterval(() => {
      void ColabDbApi.getJob(job.id)
        .then(({ job: updated }) => {
          setJob(updated);
          if (updated.status !== 'running') {
            if (updated.status === 'succeeded') {
              setNotice(`Colab DB pull succeeded (${updated.report?.totals.exported ?? 0} database(s) staged in colab-db/).`);
            } else if (updated.error) {
              setError(updated.error);
            }
            void loadStatus();
          }
        })
        .catch((err) => setError(errorMessage(err)));
    }, 1500);
    return () => window.clearInterval(timer);
  }, [job, loadStatus]);

  const handlePull = async () => {
    setError(null);
    setNotice(null);
    const payload: ColabDbPullRequest =
      mode === 'ssh'
        ? { mode, session, remoteDbDir, force }
        : mode === 'drive'
          ? { mode, sourceDir }
          : { mode, sourceArchive };
    try {
      const { job: started } = await ColabDbApi.startPull(payload);
      setJob(started);
      setShowLogs(true);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handleExport = async (format: ColabDbExportFormat) => {
    setExporting(true);
    setError(null);
    try {
      const { fileName } = await ColabDbApi.downloadExport(format);
      setNotice(`Downloaded ${fileName}.`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setExporting(false);
    }
  };

  const isRunning = job?.status === 'running';
  const pullDisabled = isRunning || status?.enabled === false || status?.pythonAvailable === false;
  const exportDisabled = exporting || isRunning || !status?.exportable;

  return (
    <Box sx={{ pt: 2 }}>
      <Divider sx={{ mb: 2 }} />
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1, mb: 1.5 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          <SyncRoundedIcon color='primary' fontSize='small' />
          <Typography variant='subtitle2' sx={{ fontWeight: 700 }}>
            Colab DB Sync &amp; Export
          </Typography>
          {status && (
            <Chip
              size='small'
              variant='outlined'
              color={status.pythonAvailable ? 'success' : 'error'}
              label={status.pythonAvailable ? `Python (${status.pythonCommand})` : 'Python missing'}
            />
          )}
          {job && <Chip size='small' color={jobStatusColor(job.status)} label={`Job: ${job.status}`} />}
        </Box>
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
          <Button size='small' variant='contained' startIcon={<SyncRoundedIcon />} disabled={pullDisabled} onClick={() => void handlePull()}>
            {isRunning ? 'Pulling…' : 'Pull Colab DB'}
          </Button>
          <Button size='small' variant='outlined' startIcon={<CloudDownloadRoundedIcon />} disabled={exportDisabled} onClick={() => void handleExport('bundle')}>
            Export Bundle
          </Button>
          <Button size='small' variant='outlined' startIcon={<DataObjectRoundedIcon />} disabled={exportDisabled || !status?.report} onClick={() => void handleExport('json')}>
            Export JSON
          </Button>
        </Box>
      </Box>

      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1, mb: 1.5 }}>
        <ToggleButtonGroup
          size='small'
          exclusive
          value={mode}
          disabled={isRunning}
          onChange={(_e, next: ColabDbSourceMode | null) => next && setMode(next)}
        >
          <ToggleButton value='ssh'>Colab SSH</ToggleButton>
          <ToggleButton value='drive'>Drive / Folder</ToggleButton>
          <ToggleButton value='archive'>.tar.gz Archive</ToggleButton>
        </ToggleButtonGroup>
        <Typography variant='caption' color='text.secondary'>
          Staged into <code>colab-db/</code> only — never overwrites live <code>db/*.db</code>.
        </Typography>
      </Box>

      <SourceFields
        mode={mode}
        disabled={isRunning}
        session={session}
        remoteDbDir={remoteDbDir}
        force={force}
        sourceDir={sourceDir}
        sourceArchive={sourceArchive}
        onSessionChange={setSession}
        onRemoteDbDirChange={setRemoteDbDir}
        onForceChange={setForce}
        onSourceDirChange={setSourceDir}
        onSourceArchiveChange={setSourceArchive}
      />

      {status?.enabled === false && (
        <Alert severity='warning' sx={{ mb: 1.5 }}>
          Colab DB pulls are disabled by <code>PIPELINE_COLAB_DB_ENABLED=false</code>.
        </Alert>
      )}
      {notice && <Alert severity='success' sx={{ mb: 1.5 }} onClose={() => setNotice(null)}>{notice}</Alert>}
      {error && <Alert severity='error' sx={{ mb: 1.5 }} onClose={() => setError(null)}>{error}</Alert>}

      {status?.report ? (
        <ReportSummary report={status.report} />
      ) : (
        <Typography variant='caption' color='text.secondary' sx={{ display: 'block', mb: 1 }}>
          No Colab DB snapshot pulled yet. Choose a source above and click Pull Colab DB.
        </Typography>
      )}

      {job && job.logs.length > 0 && (
        <Box>
          <Button
            size='small'
            color='inherit'
            endIcon={showLogs ? <ExpandLessRoundedIcon /> : <ExpandMoreRoundedIcon />}
            onClick={() => setShowLogs((prev) => !prev)}
          >
            {showLogs ? 'Hide' : 'Show'} Pull Logs ({job.logs.length})
          </Button>
          <Collapse in={showLogs}>
            <Box
              component='pre'
              sx={{
                mt: 1,
                p: 1.25,
                borderRadius: 1.5,
                bgcolor: 'action.hover',
                fontSize: '0.72rem',
                fontFamily: 'monospace',
                maxHeight: 180,
                overflow: 'auto',
                m: 0,
              }}
            >
              {job.logs.join('\n')}
            </Box>
          </Collapse>
        </Box>
      )}
    </Box>
  );
};
