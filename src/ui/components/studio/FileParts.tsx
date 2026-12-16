import React from 'react';
import { Box, Button, Chip } from '@mui/material';
import type { ProfileFileEntry } from '../../../core/app/profile_editor.js';
import { useProfileEditorStore } from '../../hooks/useProfileEditorStore.js';
import { ProfileEditor } from '../../services/profileEditor.js';

/** How a file relates to the open profile: its own, inherited, an override, unsaved. */
export const FileBadges: React.FC<{ entry: ProfileFileEntry; dirty: boolean; isNew: boolean }> = ({ entry, dirty, isNew }) => {
  const builtin = useProfileEditorStore((s) => s.builtin);
  return (
  <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap' }}>
    {builtin ? (
      <Chip size='small' label='built-in' variant='outlined' sx={{ height: 18, fontSize: '0.65rem' }} />
    ) : isNew ? (
      <Chip size='small' label='new' color='info' sx={{ height: 18, fontSize: '0.65rem' }} />
    ) : entry.own ? (
      <Chip size='small' label={entry.overrides ? `replaces ${entry.overrides}` : 'yours'} color='primary' variant='outlined' sx={{ height: 18, fontSize: '0.65rem' }} />
    ) : (
      <Chip size='small' label={`from ${entry.source}`} variant='outlined' sx={{ height: 18, fontSize: '0.65rem' }} />
    )}
    {dirty && <Chip size='small' label='unsaved' color='warning' sx={{ height: 18, fontSize: '0.65rem' }} />}
  </Box>
  );
};

/** Save, discard, revert and delete for the open file. Nothing is offered for a built-in profile, which is read-only. */
export const FileActions: React.FC<{ path: string }> = ({ path }) => {
  const builtin = useProfileEditorStore((s) => s.builtin);
  const busy = useProfileEditorStore((s) => s.status !== 'idle');
  const dirty = useProfileEditorStore((s) => path in s.drafts);
  const entry = useProfileEditorStore((s) => s.files.find((f) => f.path === path));

  if (builtin) return null;
  const isNew = !entry;
  const replaces = entry?.own && entry.overrides;
  const ownOnly = entry?.own && !entry.overrides;

  return (
    <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
      <Button variant='contained' size='small' disabled={!dirty || busy} onClick={() => void ProfileEditor.save(path)}>
        {isNew ? 'Create file' : entry?.own ? 'Save' : 'Save as your own copy'}
      </Button>
      <Button size='small' disabled={!dirty || busy} onClick={() => ProfileEditor.discard(path)}>
        Discard changes
      </Button>
      {replaces && (
        <Button
          size='small'
          color='warning'
          disabled={busy}
          onClick={() => {
            if (window.confirm(`Go back to the file ${entry.overrides} provides? Your copy of ${path} is deleted.`)) void ProfileEditor.removeOwn(path);
          }}
        >
          Revert to inherited
        </Button>
      )}
      {ownOnly && (
        <Button
          size='small'
          color='error'
          disabled={busy}
          onClick={() => {
            if (window.confirm(`Delete ${path} from this profile?`)) void ProfileEditor.removeOwn(path);
          }}
        >
          Delete file
        </Button>
      )}
    </Box>
  );
};
