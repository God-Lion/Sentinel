import React, { useEffect } from 'react';
import Autocomplete from '@mui/material/Autocomplete';
import Box from '@mui/material/Box';
import Chip from '@mui/material/Chip';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import AttachFileRoundedIcon from '@mui/icons-material/AttachFileRounded';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { resolveAgent } from '../data/agentDirectory.js';

/** Most artifacts one task may carry; the backend enforces the same limit. */
export const MAX_REFERENCE_ARTIFACTS = 8;

interface Props {
  value: string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
}

/**
 * Chooses the artifacts (PRDs, blueprints, designs...) the agents get as reference material for a task. What is
 * attached is only the id: the server reads the artifact when the run starts, so the team always sees its latest version.
 */
export const ArtifactReferencePicker: React.FC<Props> = ({ value, onChange, disabled }) => {
  const artifacts = useAgentPipelineStore((s) => s.artifacts);
  const refreshArtifacts = useAgentPipelineStore((s) => s.refreshArtifacts);
  const catalog = useAgentPipelineStore((s) => s.catalog);

  useEffect(() => {
    if (artifacts.length === 0) void refreshArtifacts();
    // Once on mount: the Hub refreshes the list itself after that
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const byId = new Map(artifacts.map((a) => [a.artifactId, a]));
  const agentOf = (id: string) => resolveAgent(catalog, byId.get(id)?.createdBy ?? byId.get(id)?.agentId).label;
  // An id the store no longer has stays selectable-to-remove, so a deleted artifact can be taken off the task.
  // Sorted by group: MUI's groupBy only groups adjacent options, and warns of "duplicated headers" otherwise.
  const options = [...new Set([...artifacts.map((a) => a.artifactId), ...value])].sort((a, b) => agentOf(a).localeCompare(agentOf(b)));

  return (
    <Box>
      <Autocomplete
        multiple
        size='small'
        disabled={disabled}
        options={options}
        value={value}
        limitTags={3}
        disableCloseOnSelect
        getOptionDisabled={(id) => value.length >= MAX_REFERENCE_ARTIFACTS && !value.includes(id)}
        onChange={(_e, ids) => onChange(ids.slice(0, MAX_REFERENCE_ARTIFACTS))}
        groupBy={agentOf}
        getOptionLabel={(id) => byId.get(id)?.title ?? id}
        // Without this, MUI keys each option by getOptionLabel (the title) instead of the id - two artifacts sharing a
        // title then get the same React key, which warns and can make one of them unselectable.
        getOptionKey={(id) => id}
        filterOptions={(ids, { inputValue }) => {
          const q = inputValue.trim().toLowerCase();
          if (!q) return ids;
          return ids.filter((id) => {
            const a = byId.get(id);
            return id.toLowerCase().includes(q) || a?.title.toLowerCase().includes(q) || a?.tags?.some((t) => t.toLowerCase().includes(q));
          });
        }}
        renderOption={(props, id) => {
          const a = byId.get(id);
          const { key, ...rest } = props as React.HTMLAttributes<HTMLLIElement> & { key: string };
          return (
            <li key={key} {...rest}>
              <Box sx={{ minWidth: 0 }}>
                <Typography variant='body2' sx={{ fontWeight: 600 }} noWrap>
                  {a?.title ?? id}
                </Typography>
                <Typography variant='caption' color='text.secondary' sx={{ fontFamily: 'monospace' }}>
                  {a ? `${id} · v${a.version ?? 1}` : `${id} · no longer in the store`}
                </Typography>
              </Box>
            </li>
          );
        }}
        renderTags={(ids, getTagProps) =>
          ids.map((id, index) => {
            const { key, ...tagProps } = getTagProps({ index });
            const gone = artifacts.length > 0 && !byId.has(id);
            return (
              <Chip
                key={key}
                {...tagProps}
                size='small'
                icon={<AttachFileRoundedIcon />}
                label={byId.get(id)?.title ?? id}
                color={gone ? 'warning' : 'primary'}
                variant='outlined'
                title={gone ? 'This artifact is no longer in the store; the run goes on without it' : id}
                sx={{ maxWidth: 240 }}
              />
            );
          })
        }
        renderInput={(params) => (
          <TextField
            {...params}
            label='Reference artifacts'
            placeholder={value.length ? '' : 'Attach earlier PRDs, blueprints or designs'}
            helperText='The team reads these before it starts and builds on them. Optional.'
          />
        )}
        noOptionsText='No artifacts yet: they appear here after a run saves a PRD, blueprint or design'
      />
    </Box>
  );
};
