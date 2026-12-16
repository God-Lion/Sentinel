import React from 'react';
import {
  Alert,
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  FormControlLabel,
  FormLabel,
  MenuItem,
  Radio,
  RadioGroup,
  TextField,
  Typography,
} from '@mui/material';
import { PROFILE_ID_RULE, useProfileEditorStore } from '../../hooks/useProfileEditorStore.js';
import type { ProfileListing } from '../../../core/server/app_directory.js';
import { useProfileStore } from '../../hooks/useProfileStore.js';
import { ProfileEditor } from '../../services/profileEditor.js';

/** A selector must return the same value while nothing changed, or React re-renders forever: never `?? []` inline. */
const NO_PROFILES: ProfileListing[] = [];

/** "Night shift team" -> "night-shift-team": a starting point for the id, which the person may change. */
export const slugOf = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^[^a-z]+/, '')
    .slice(0, 40)
    .replace(/-+$/, '');

/** Makes a profile from another one: by extending it (it follows the original) or by copying it (it stands alone). */
export const NewProfileDialog: React.FC<{ open: boolean; from?: string; onClose: () => void }> = ({ open, from, onClose }) => {
  const profiles = useProfileStore((s) => s.overview?.profiles ?? NO_PROFILES);
  const folder = useProfileEditorStore((s) => s.meta?.profilesFolder);
  const busy = useProfileEditorStore((s) => s.status !== 'idle');
  const error = useProfileEditorStore((s) => s.error);

  const [name, setName] = React.useState('');
  const [id, setId] = React.useState('');
  const [idTouched, setIdTouched] = React.useState(false);
  const [description, setDescription] = React.useState('');
  const [source, setSource] = React.useState(from ?? profiles[0]?.id ?? '');
  const [mode, setMode] = React.useState<'extend' | 'copy'>('extend');

  React.useEffect(() => {
    if (open) {
      setSource(from ?? profiles[0]?.id ?? '');
      setName('');
      setId('');
      setIdTouched(false);
      setDescription('');
      setMode('extend');
      useProfileEditorStore.getState().patch({ error: null });
    }
    // Start empty each time the dialog opens
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, from]);

  const taken = profiles.some((p) => p.id === id);
  const idProblem = id && !PROFILE_ID_RULE.test(id) ? 'Lowercase letters, digits and dashes, 2-40 characters, starting with a letter' : taken ? 'A profile with this id exists already' : '';
  const ready = !!name.trim() && !!id && !idProblem && !!source;

  const submit = async () => {
    if (!ready || busy) return;
    if (await ProfileEditor.create({ id, name: name.trim(), description: description.trim() || undefined, from: source, mode })) onClose();
  };

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} fullWidth maxWidth='sm' aria-labelledby='new-profile-title'>
      <DialogTitle id='new-profile-title'>New profile</DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '8px !important' }}>
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
          <Typography variant='caption' color='text.secondary'>Starter Templates:</Typography>
          <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
            {[
              { id: 'software-engineering', label: 'Software' },
              { id: 'corporate-governance', label: 'Governance' },
              { id: 'research-and-writing', label: 'Research' },
              { id: 'media-production', label: 'Media' },
              { id: 'assistant', label: 'Assistant' },
            ].map((tmpl) => (
              <Button
                key={tmpl.id}
                size='small'
                variant={source === tmpl.id ? 'contained' : 'outlined'}
                onClick={() => {
                  setSource(tmpl.id);
                  if (!name) {
                    setName(`My ${tmpl.label} Team`);
                    setId(slugOf(`My ${tmpl.label} Team`));
                  }
                }}
                sx={{ textTransform: 'none', py: 0.25, px: 1, fontSize: '0.75rem' }}
              >
                {tmpl.label}
              </Button>
            ))}
          </Box>
        </Box>

        <TextField select label='Start from' size='small' value={source} onChange={(e) => setSource(e.target.value)}>
          {profiles.map((p) => (
            <MenuItem key={p.id} value={p.id}>
              {p.name} <Typography component='span' variant='caption' color='text.secondary' sx={{ ml: 1 }}>{p.builtin ? 'built-in' : p.id}</Typography>
            </MenuItem>
          ))}
        </TextField>
        <FormControl>
          <FormLabel id='new-profile-mode'>How</FormLabel>
          <RadioGroup aria-labelledby='new-profile-mode' value={mode} onChange={(e) => setMode(e.target.value as 'extend' | 'copy')}>
            <FormControlLabel value='extend' control={<Radio size='small' />} label={<><b>Extend</b> it: hold only what you change, and keep following the original for the rest</>} />
            <FormControlLabel value='copy' control={<Radio size='small' />} label={<><b>Copy</b> it: get all of its files, and stand on your own</>} />
          </RadioGroup>
        </FormControl>
        <TextField
          autoFocus
          label='Name'
          size='small'
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            if (!idTouched) setId(slugOf(e.target.value));
          }}
        />
        <TextField label='Id' size='small' value={id} onChange={(e) => { setId(e.target.value.trim()); setIdTouched(true); }} error={!!idProblem} helperText={idProblem || 'Its folder name, and how a request names it. It cannot change later.'} />
        <TextField label='Description' size='small' value={description} onChange={(e) => setDescription(e.target.value)} multiline minRows={2} />
        {folder && <Typography variant='caption' color='text.secondary'>Saved in {folder}</Typography>}
        {error && <Alert severity='error'>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant='contained' onClick={() => void submit()} disabled={!ready || busy}>Create</Button>
      </DialogActions>
    </Dialog>
  );
};
