import React from 'react';
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  List,
  ListItemButton,
  ListItemText,
  MenuItem,
  Paper,
  Switch,
  FormControlLabel,
  TextField,
  Typography,
} from '@mui/material';
import AddRoundedIcon from '@mui/icons-material/AddRounded';
import WarningAmberRoundedIcon from '@mui/icons-material/WarningAmberRounded';
import {
  AGENT_NAME_RULE,
  agentPath,
  contentOf,
  dirtyPaths,
  isNewFile,
  newAgentTemplate,
  useProfileEditorStore,
  visibleFiles,
} from '../../hooks/useProfileEditorStore.js';
import { ProfileEditor, formatAgentDefinition, readAgentForm } from '../../services/profileEditor.js';
import { FileActions, FileBadges } from './FileParts.js';

const nameOf = (path: string) => path.replace(/^agents\//, '').replace(/\.md$/, '');

/** The form for one agent definition, or its raw text when the text is not a valid definition or the person prefers it. */
const AgentEditor: React.FC<{ path: string }> = ({ path }) => {
  const meta = useProfileEditorStore((s) => s.meta);
  const builtin = useProfileEditorStore((s) => s.builtin);
  const text = useProfileEditorStore((s) => contentOf(s, path));
  const entry = useProfileEditorStore((s) => s.files.find((f) => f.path === path));
  const [raw, setRaw] = React.useState(false);

  const form = readAgentForm(text);
  const showRaw = raw || !form;
  const writeTools = new Set((meta?.tools ?? []).filter((t) => t.writes).map((t) => t.name));
  const canWrite = !!form?.tools.some((t) => writeTools.has(t));
  const toolNames = meta?.tools.map((t) => t.name) ?? [];
  const change = (update: Partial<NonNullable<typeof form>>) => form && ProfileEditor.edit(path, formatAgentDefinition({ ...form, ...update }));

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap' }}>
        <Typography variant='h6'>{nameOf(path)}</Typography>
        <FormControlLabel control={<Switch size='small' checked={showRaw} disabled={!form} onChange={(e) => setRaw(e.target.checked)} />} label='Edit as text' />
      </Box>

      {!builtin && entry && !entry.own && (
        <Alert severity='info'>This agent comes from {entry.source}. Change it and save to make a copy of your own; {entry.source} is not changed.</Alert>
      )}
      {!form && <Alert severity='warning'>This text is not a valid agent definition yet, so it is shown as text. Fix it there.</Alert>}

      {showRaw ? (
        <TextField
          label='Agent file'
          value={text}
          onChange={(e) => ProfileEditor.edit(path, e.target.value)}
          multiline
          minRows={18}
          disabled={builtin}
          slotProps={{ input: { sx: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '0.85rem' } } }}
        />
      ) : (
        form && (
          <>
            <TextField label='Name' value={form.name} disabled helperText='The file name; it cannot change here.' size='small' />
            <TextField label='What it is for' value={form.description} onChange={(e) => change({ description: e.target.value })} multiline minRows={2} disabled={builtin} size='small' helperText='One paragraph. The team and the routing read it.' />
            <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
              <TextField label='Model' value={form.model} onChange={(e) => change({ model: e.target.value || 'inherit' })} disabled={builtin} size='small' sx={{ minWidth: 220, flex: 1 }} helperText='"inherit" uses the model the server is set to.' />
              <TextField select label='Persona' value={form.persona ?? ''} onChange={(e) => change({ persona: e.target.value || undefined })} disabled={builtin} size='small' sx={{ minWidth: 260, flex: 1 }} helperText='Adds that persona’s goals and service levels to the instruction.'>
                <MenuItem value=''>None</MenuItem>
                {(meta?.personas ?? []).map((p) => (
                  <MenuItem key={p.id} value={p.id}>
                    {p.name} <Typography component='span' variant='caption' color='text.secondary' sx={{ ml: 1 }}>{p.id}</Typography>
                  </MenuItem>
                ))}
              </TextField>
            </Box>
            <Autocomplete
              multiple
              freeSolo={toolNames.length === 0}
              options={toolNames}
              value={form.tools}
              disabled={builtin}
              onChange={(_e, value) => change({ tools: value })}
              renderTags={(value, getTagProps) =>
                value.map((tool, index) => {
                  const { key, ...props } = getTagProps({ index });
                  return (
                    <Chip
                      key={key}
                      {...props}
                      size='small'
                      label={tool}
                      color={writeTools.has(tool) ? 'warning' : 'default'}
                      icon={writeTools.has(tool) ? <WarningAmberRoundedIcon /> : undefined}
                    />
                  );
                })
              }
              renderOption={(props, option) => {
                const { key, ...rest } = props as React.HTMLAttributes<HTMLLIElement> & { key: string };
                const tool = meta?.tools.find((t) => t.name === option);
                return (
                  <li key={key} {...rest}>
                    <Box>
                      <Typography variant='body2'>
                        {option} {tool?.writes && <Chip size='small' color='warning' label='can change files' sx={{ ml: 1, height: 18, fontSize: '0.65rem' }} />}
                      </Typography>
                      {tool?.description && <Typography variant='caption' color='text.secondary'>{tool.description}</Typography>}
                    </Box>
                  </li>
                );
              }}
              renderInput={(params) => <TextField {...params} label='Tools' size='small' helperText='Only what this agent needs. A tool that is not listed here is refused when the profile loads.' />}
            />
            {canWrite && (
              <Alert severity='warning' icon={<WarningAmberRoundedIcon />}>
                This agent can change files. A workflow that uses it must contain a human approval step; it is checked when you check or save.
              </Alert>
            )}
            <TextField label='Instruction' value={form.instruction} onChange={(e) => change({ instruction: e.target.value })} multiline minRows={12} disabled={builtin} slotProps={{ input: { sx: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '0.85rem' } } }} helperText='Markdown. What the agent does, and what it must never do.' />
          </>
        )
      )}
      <FileActions path={path} />
    </Box>
  );
};

/** The agents of the open profile: the list, a way to add one, and the form for the one that is open. */
export const AgentsPanel: React.FC = () => {
  const state = useProfileEditorStore();
  const [naming, setNaming] = React.useState(false);
  const [name, setName] = React.useState('');

  const agents = visibleFiles(state).filter((f) => f.kind === 'agent');
  const open = state.openPath && state.openPath.startsWith('agents/') ? state.openPath : null;
  const dirty = new Set(dirtyPaths(state));
  const taken = agents.some((a) => a.path === agentPath(name));
  const nameProblem = name && !AGENT_NAME_RULE.test(name) ? 'Lowercase letters, digits and dashes, starting with a letter' : taken ? 'There is an agent with this name already' : '';

  React.useEffect(() => {
    if (!open && agents.length > 0 && state.profileId) void ProfileEditor.openFile(agents[0].path);
    // Open the first agent once per profile
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.profileId, agents.length > 0]);

  const create = () => {
    if (!name || nameProblem) return;
    ProfileEditor.startFile(agentPath(name), newAgentTemplate(name));
    setName('');
    setNaming(false);
  };

  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '280px 1fr' }, gap: 2 }}>
      <Paper elevation={0} sx={{ p: 1, borderRadius: '16px', alignSelf: 'start' }}>
        <List dense aria-label='Agents'>
          {agents.map((entry) => (
            <ListItemButton key={entry.path} selected={entry.path === open} onClick={() => void ProfileEditor.openFile(entry.path)} sx={{ borderRadius: 2, alignItems: 'flex-start' }}>
              <ListItemText primary={nameOf(entry.path)} secondary={<FileBadges entry={entry} dirty={dirty.has(entry.path)} isNew={isNewFile(state, entry.path)} />} slotProps={{ secondary: { component: 'div' } }} />
            </ListItemButton>
          ))}
        </List>
        {!state.builtin &&
          (naming ? (
            <Box sx={{ p: 1, display: 'flex', flexDirection: 'column', gap: 1 }}>
              <TextField autoFocus size='small' label='New agent name' value={name} onChange={(e) => setName(e.target.value.trim())} error={!!nameProblem} helperText={nameProblem || 'For example: security-reviewer'} onKeyDown={(e) => e.key === 'Enter' && create()} />
              <Box sx={{ display: 'flex', gap: 1 }}>
                <Button size='small' variant='contained' disabled={!name || !!nameProblem} onClick={create}>Add</Button>
                <Button size='small' onClick={() => { setNaming(false); setName(''); }}>Cancel</Button>
              </Box>
            </Box>
          ) : (
            <Button startIcon={<AddRoundedIcon />} size='small' onClick={() => setNaming(true)} sx={{ m: 1 }}>
              New agent
            </Button>
          ))}
      </Paper>

      <Paper elevation={0} sx={{ p: 2.5, borderRadius: '16px', minWidth: 0 }}>
        {open ? <AgentEditor key={open} path={open} /> : <Typography color='text.secondary'>Pick an agent to read or change it.</Typography>}
      </Paper>
    </Box>
  );
};
