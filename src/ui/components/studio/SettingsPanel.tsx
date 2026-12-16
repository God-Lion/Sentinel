import React from 'react';
import { Alert, Autocomplete, Box, Button, Chip, MenuItem, Paper, TextField, Typography } from '@mui/material';
import { useProfileEditorStore, workflowIdOf } from '../../hooks/useProfileEditorStore.js';
import { formFromManifest, manifestFromForm, type SettingsForm } from '../../data/profileManifestForm.js';
import { ProfileEditor } from '../../services/profileEditor.js';

const ICONS = ['', 'shield', 'rocket', 'groups', 'hub'];
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9]*$/;

/** The profile's manifest as a form: its name, which workflow runs a task, the design system and the audit fields. */
export const SettingsPanel: React.FC = () => {
  const manifest = useProfileEditorStore((s) => s.manifest);
  const builtin = useProfileEditorStore((s) => s.builtin);
  const busy = useProfileEditorStore((s) => s.status !== 'idle');
  const files = useProfileEditorStore((s) => s.files);
  const profileId = useProfileEditorStore((s) => s.profileId);

  const resolved = manifest?.resolved;
  const [form, setForm] = React.useState<SettingsForm | null>(resolved ? formFromManifest(resolved) : null);
  // Start over from what is saved whenever another profile is opened or the saved settings change
  React.useEffect(() => {
    setForm(resolved ? formFromManifest(resolved) : null);
  }, [profileId, resolved]);

  if (!manifest) return null;
  if (!resolved || !form) {
    return <Alert severity='error'>These settings cannot be read: {manifest.problem ?? 'the manifest does not resolve'}. The profile’s own settings file is {manifest.own.extends ? `based on "${manifest.own.extends}"` : 'incomplete'}.</Alert>;
  }

  const workflows = [...new Set(files.filter((f) => f.kind === 'workflow').map((f) => workflowIdOf(f.path)!))].sort();
  const badFields = form.auditFields.filter((f) => !IDENTIFIER.test(f));
  const saved = formFromManifest(resolved);
  const changed = JSON.stringify(form) !== JSON.stringify(saved);
  const set = (update: Partial<SettingsForm>) => setForm({ ...form, ...update });
  const invalid = !form.name.trim() || !form.workflow || !form.designSystemPreset.trim() || badFields.length > 0;

  return (
    <Paper elevation={0} sx={{ p: 2.5, borderRadius: '16px', maxWidth: 820 }}>
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <Box sx={{ display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap' }}>
          <Typography variant='h6' sx={{ flexGrow: 1 }}>Settings</Typography>
          <Chip size='small' label={`id: ${manifest.own.id}`} variant='outlined' />
          {manifest.own.extends && <Chip size='small' label={`based on ${manifest.own.extends}`} color='primary' variant='outlined' />}
        </Box>
        <TextField label='Name' size='small' value={form.name} onChange={(e) => set({ name: e.target.value })} disabled={builtin} error={!form.name.trim()} />
        <TextField label='Description' size='small' value={form.description} onChange={(e) => set({ description: e.target.value })} disabled={builtin} multiline minRows={2} helperText={manifest.own.extends ? 'Leave it empty to show the description of the profile this one is based on.' : undefined} />
        <Box sx={{ display: 'flex', gap: 2, flexWrap: 'wrap' }}>
          <TextField select label='Workflow that runs a task' size='small' value={form.workflow} onChange={(e) => set({ workflow: e.target.value })} disabled={builtin} sx={{ minWidth: 240, flex: 1 }} helperText='One of this profile’s workflows.'>
            {(workflows.includes(form.workflow) ? workflows : [form.workflow, ...workflows]).map((id) => (
              <MenuItem key={id} value={id}>{id}</MenuItem>
            ))}
          </TextField>
          <TextField select label='Icon' size='small' value={form.icon} onChange={(e) => set({ icon: e.target.value })} disabled={builtin} sx={{ minWidth: 160 }}>
            {ICONS.map((icon) => (
              <MenuItem key={icon} value={icon}>{icon || 'Default'}</MenuItem>
            ))}
          </TextField>
        </Box>
        <TextField
          select
          label='Human approval'
          size='small'
          value={form.humanApproval}
          onChange={(e) => set({ humanApproval: e.target.value as 'required' | 'none' })}
          disabled={builtin}
          helperText={
            form.humanApproval === 'none'
              ? 'This team works without a checkpoint: nothing waits for sign-off.'
              : 'The workflow must keep an approval step, so a human signs off before files are changed.'
          }
        >
          <MenuItem value='required'>Required before changes are made</MenuItem>
          <MenuItem value='none'>None: the team works on its own</MenuItem>
        </TextField>
        <TextField label='Default design system' size='small' value={form.designSystemPreset} onChange={(e) => set({ designSystemPreset: e.target.value })} disabled={builtin} error={!form.designSystemPreset.trim()} helperText='What a UX/UI deliverable names when the designer does not choose one.' />
        <Autocomplete
          multiple
          freeSolo
          options={[] as string[]}
          value={form.auditFields}
          disabled={builtin}
          onChange={(_e, value) => set({ auditFields: value.map((v) => v.trim()).filter(Boolean) })}
          renderValue={(value, getItemProps) =>
            value.map((field, index) => {
              const { key, ...props } = getItemProps({ index });
              return <Chip key={key} {...props} size='small' label={field} color={IDENTIFIER.test(field) ? 'default' : 'error'} />;
            })
          }
          renderInput={(params) => <TextField {...params} size='small' label='Audit record fields' error={badFields.length > 0} helperText={badFields.length > 0 ? `Not a usable field name: ${badFields.join(', ')}. Letters and digits, starting with a letter.` : 'Extra fields of a run’s audit record, for example the executives who signed off. Press Enter to add one.'} />}
        />
        {!builtin && (
          <Box sx={{ display: 'flex', gap: 1 }}>
            <Button variant='contained' size='small' disabled={!changed || invalid || busy} onClick={() => void ProfileEditor.saveManifest(manifestFromForm(manifest.own, resolved, form))}>
              Save settings
            </Button>
            <Button size='small' disabled={!changed || busy} onClick={() => setForm(saved)}>
              Discard changes
            </Button>
          </Box>
        )}
      </Box>
    </Paper>
  );
};
