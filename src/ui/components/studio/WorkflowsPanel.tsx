import React from 'react';
import { Alert, Box, Button, List, ListItemButton, ListItemText, ListSubheader, MenuItem, Paper, TextField, Typography } from '@mui/material';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import {
  PROMPT_NAME_RULE,
  contentOf,
  dirtyPaths,
  isNewFile,
  promptPath,
  useProfileEditorStore,
  visibleFiles,
  workflowIdOf,
} from '../../hooks/useProfileEditorStore.js';
import { ProfileEditor } from '../../services/profileEditor.js';
import { FileActions, FileBadges } from './FileParts.js';

const labelOf = (path: string): string => {
  if (path.endsWith('/pipeline.yaml')) return 'pipeline.yaml';
  if (path.includes('/prompts/')) return path.split('/').pop()!;
  return path;
};

/** Text editor for one definition file. The workflow is YAML, a prompt is Markdown with {{placeholders}}. */
const FileEditor: React.FC<{ path: string }> = ({ path }) => {
  const builtin = useProfileEditorStore((s) => s.builtin);
  const text = useProfileEditorStore((s) => contentOf(s, path));
  const entry = useProfileEditorStore((s) => s.files.find((f) => f.path === path));
  const hint = path.endsWith('pipeline.yaml')
    ? 'The whole workflow: stages, routing rules, the flow and its results. Check it before you save; a mistake is named with the line it is on.'
    : path.startsWith('nodes/')
      ? 'The nodes this profile exposes. Every node names a workflow or stage that must exist.'
      : path === 'presets.json'
        ? 'One-click tasks, as a JSON list.'
        : 'The prompt a stage gives its agent. {{name}} is replaced with what the stage provides.';
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <Typography variant='h6' sx={{ wordBreak: 'break-all' }}>{path}</Typography>
      {!builtin && entry && !entry.own && <Alert severity='info'>This file comes from {entry.source}. Change it and save to make a copy of your own; {entry.source} is not changed.</Alert>}
      <TextField
        value={text}
        onChange={(e) => ProfileEditor.edit(path, e.target.value)}
        multiline
        minRows={22}
        disabled={builtin}
        spellCheck={false}
        helperText={hint}
        slotProps={{ input: { sx: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '0.82rem', whiteSpace: 'pre' } }, htmlInput: { 'aria-label': `Contents of ${path}` } }}
      />
      <FileActions path={path} />
    </Box>
  );
};

/** The workflows, node packs and presets of the open profile, grouped by workflow, with a text editor for the open file. */
export const WorkflowsPanel: React.FC = () => {
  const state = useProfileEditorStore();
  const [adding, setAdding] = React.useState(false);
  const [workflow, setWorkflow] = React.useState('');
  const [name, setName] = React.useState('');

  const files = visibleFiles(state).filter((f) => f.kind !== 'agent');
  const workflows = [...new Set(files.filter((f) => f.kind === 'workflow' || f.kind === 'prompt').map((f) => workflowIdOf(f.path)!))].sort();
  const others = files.filter((f) => f.kind === 'nodes' || f.kind === 'presets');
  const open = state.openPath && !state.openPath.startsWith('agents/') ? state.openPath : null;
  const dirty = new Set(dirtyPaths(state));
  const target = workflow || workflows[0] || '';
  const exists = files.some((f) => f.path === promptPath(target, name));
  const nameProblem = name && !PROMPT_NAME_RULE.test(name) ? 'Lowercase letters, digits, dashes and underscores' : exists ? 'There is a prompt with this name already' : '';

  const row = (path: string) => {
    const entry = files.find((f) => f.path === path)!;
    return (
      <ListItemButton key={path} selected={path === open} onClick={() => void ProfileEditor.openFile(path)} sx={{ borderRadius: 2, alignItems: 'flex-start', pl: 3 }}>
        <ListItemText primary={labelOf(path)} secondary={<FileBadges entry={entry} dirty={dirty.has(path)} isNew={isNewFile(state, path)} />} slotProps={{ secondary: { component: 'div' } }} />
      </ListItemButton>
    );
  };

  const add = () => {
    if (!name || nameProblem || !target) return;
    ProfileEditor.startFile(promptPath(target, name), 'Write what this stage asks its agent, for example:\nTitle: {{title}}\n');
    setName('');
    setAdding(false);
  };

  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '300px 1fr' }, gap: 2 }}>
      <Paper elevation={0} sx={{ p: 1, borderRadius: '16px', alignSelf: 'start' }}>
        <List dense aria-label='Workflow files' subheader={<li />}>
          {workflows.map((id) => (
            <React.Fragment key={id}>
              <ListSubheader disableSticky sx={{ background: 'transparent', lineHeight: '28px' }}>{`workflow: ${id}`}</ListSubheader>
              {files.filter((f) => workflowIdOf(f.path) === id).map((f) => row(f.path))}
            </React.Fragment>
          ))}
          {others.length > 0 && <ListSubheader disableSticky sx={{ background: 'transparent', lineHeight: '28px' }}>other files</ListSubheader>}
          {others.map((f) => row(f.path))}
        </List>
        {!state.builtin && workflows.length > 0 &&
          (adding ? (
            <Box sx={{ p: 1, display: 'flex', flexDirection: 'column', gap: 1 }}>
              <TextField select size='small' label='For workflow' value={target} onChange={(e) => setWorkflow(e.target.value)}>
                {workflows.map((id) => (
                  <MenuItem key={id} value={id}>{id}</MenuItem>
                ))}
              </TextField>
              <TextField autoFocus size='small' label='Prompt name' value={name} onChange={(e) => setName(e.target.value.trim())} error={!!nameProblem} helperText={nameProblem || 'For example: security-review'} onKeyDown={(e) => e.key === 'Enter' && add()} />
              <Box sx={{ display: 'flex', gap: 1 }}>
                <Button size='small' variant='contained' disabled={!name || !!nameProblem} onClick={add}>Add</Button>
                <Button size='small' onClick={() => { setAdding(false); setName(''); }}>Cancel</Button>
              </Box>
            </Box>
          ) : (
            <Button startIcon={<AddRoundedIcon />} size='small' onClick={() => setAdding(true)} sx={{ m: 1 }}>
              New prompt
            </Button>
          ))}
      </Paper>

      <Paper elevation={0} sx={{ p: 2.5, borderRadius: '16px', minWidth: 0 }}>
        {open ? <FileEditor key={open} path={open} /> : <Typography color='text.secondary'>Pick a file to read or change it.</Typography>}
      </Paper>
    </Box>
  );
};
