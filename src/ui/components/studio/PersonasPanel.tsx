import React from 'react';
import { Alert, Box, Button, List, ListItemButton, ListItemText, Paper, TextField, Typography } from '@mui/material';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import {
  PERSONA_ID_RULE,
  contentOf,
  dirtyPaths,
  isNewFile,
  newPersonaTemplate,
  personaPath,
  useProfileEditorStore,
  visibleFiles,
} from '../../hooks/useProfileEditorStore.js';
import { ProfileEditor } from '../../services/profileEditor.js';
import { FileActions, FileBadges } from './FileParts.js';

const nameOf = (path: string) => path.replace(/^personas\//, '').replace(/\.yaml$/, '');

/** One persona file as text: the role a team member takes and the service levels that go with it. */
const PersonaEditor: React.FC<{ path: string }> = ({ path }) => {
  const builtin = useProfileEditorStore((s) => s.builtin);
  const text = useProfileEditorStore((s) => contentOf(s, path));
  const entry = useProfileEditorStore((s) => s.files.find((f) => f.path === path));

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <Typography variant='h6'>{nameOf(path)}</Typography>
      {!builtin && entry && !entry.own && (
        <Alert severity='info'>This persona comes from {entry.source}. Change it and save to make a copy of your own; {entry.source} is not changed.</Alert>
      )}
      <TextField
        label='Persona file'
        value={text}
        onChange={(e) => ProfileEditor.edit(path, e.target.value)}
        multiline
        minRows={18}
        disabled={builtin}
        helperText='YAML. The id must match the file name (CISO is ciso.yaml). Check the profile to see whether it is valid.'
        slotProps={{ input: { sx: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '0.85rem' } } }}
      />
      <FileActions path={path} />
    </Box>
  );
};

/**
 * The personas of the open profile: the roles its agents may take (`persona:` in an agent) and its workflows' SLA steps
 * check. Optional: a profile with none just has an empty list here.
 */
export const PersonasPanel: React.FC = () => {
  const state = useProfileEditorStore();
  const [naming, setNaming] = React.useState(false);
  const [id, setId] = React.useState('');

  const personas = visibleFiles(state).filter((f) => f.kind === 'persona');
  const open = state.openPath && state.openPath.startsWith('personas/') ? state.openPath : null;
  const dirty = new Set(dirtyPaths(state));
  const taken = personas.some((p) => p.path === personaPath(id));
  const idProblem = id && !PERSONA_ID_RULE.test(id) ? 'UPPER_SNAKE_CASE: capital letters, digits and underscores, starting with a letter' : taken ? 'There is a persona with this id already' : '';

  const create = () => {
    if (!id || idProblem) return;
    ProfileEditor.startFile(personaPath(id), newPersonaTemplate(id));
    setId('');
    setNaming(false);
  };

  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '280px 1fr' }, gap: 2 }}>
      <Paper elevation={0} sx={{ p: 1, borderRadius: '16px', alignSelf: 'start' }}>
        <List dense aria-label='Personas'>
          {personas.length === 0 && (
            <Typography variant='body2' color='text.secondary' sx={{ p: 1.5 }}>
              This profile has no personas. They are optional.
            </Typography>
          )}
          {personas.map((entry) => (
            <ListItemButton key={entry.path} selected={entry.path === open} onClick={() => void ProfileEditor.openFile(entry.path)} sx={{ borderRadius: 2, alignItems: 'flex-start' }}>
              <ListItemText primary={nameOf(entry.path)} secondary={<FileBadges entry={entry} dirty={dirty.has(entry.path)} isNew={isNewFile(state, entry.path)} />} slotProps={{ secondary: { component: 'div' } }} />
            </ListItemButton>
          ))}
        </List>
        {!state.builtin &&
          (naming ? (
            <Box sx={{ p: 1, display: 'flex', flexDirection: 'column', gap: 1 }}>
              <TextField autoFocus size='small' label='New persona id' value={id} onChange={(e) => setId(e.target.value.trim())} error={!!idProblem} helperText={idProblem || 'For example: SECURITY_REVIEWER'} onKeyDown={(e) => e.key === 'Enter' && create()} />
              <Box sx={{ display: 'flex', gap: 1 }}>
                <Button size='small' variant='contained' disabled={!id || !!idProblem} onClick={create}>Add</Button>
                <Button size='small' onClick={() => { setNaming(false); setId(''); }}>Cancel</Button>
              </Box>
            </Box>
          ) : (
            <Button startIcon={<AddRoundedIcon />} size='small' onClick={() => setNaming(true)} sx={{ m: 1 }}>
              New persona
            </Button>
          ))}
      </Paper>

      <Paper elevation={0} sx={{ p: 2.5, borderRadius: '16px', minWidth: 0 }}>
        {open ? <PersonaEditor key={open} path={open} /> : <Typography color='text.secondary'>Pick a persona to read or change it.</Typography>}
      </Paper>
    </Box>
  );
};
