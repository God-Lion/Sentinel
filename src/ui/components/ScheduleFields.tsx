import React, { useMemo } from 'react';
import Autocomplete from '@mui/material/Autocomplete';
import Box from '@mui/material/Box';
import MenuItem from '@mui/material/MenuItem';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import {
  FREQUENCIES,
  WEEKDAYS,
  knownTimeZones,
  specFromForm,
  whenText,
  type ScheduleForm,
} from '../data/schedules.js';

interface Props {
  value: ScheduleForm;
  onChange: (patch: Partial<ScheduleForm>) => void;
  /** The time zone of the machine the server runs on, shown as what "server time" means. */
  serverZone?: string;
}

/** When a schedule fires and how it behaves around downtime and overlap. Shared by the schedule dialog and the task editor. */
export const ScheduleFields: React.FC<Props> = ({ value, onChange, serverZone }) => {
  const zones = useMemo(() => knownTimeZones(), []);
  const timed = value.frequency === 'daily' || value.frequency === 'weekdays' || value.frequency === 'weekly' || value.frequency === 'cron';
  const preview = specFromForm(value);

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
      <Box sx={{ display: 'flex', gap: 1.5, flexWrap: 'wrap' }}>
        <TextField
          select
          size='small'
          label='Repeat'
          value={value.frequency}
          onChange={(e) => onChange({ frequency: e.target.value as ScheduleForm['frequency'] })}
          sx={{ minWidth: 170 }}
        >
          {FREQUENCIES.map((f) => (
            <MenuItem key={f.value} value={f.value}>
              {f.label}
            </MenuItem>
          ))}
        </TextField>

        {value.frequency === 'once' && (
          <TextField
            size='small'
            type='datetime-local'
            label='Run at'
            value={value.at}
            onChange={(e) => onChange({ at: e.target.value })}
            slotProps={{ inputLabel: { shrink: true } }}
          />
        )}

        {value.frequency === 'interval' && (
          <>
            <TextField
              size='small'
              type='number'
              label='Every'
              value={value.every}
              onChange={(e) => onChange({ every: e.target.value })}
              slotProps={{ htmlInput: { min: 1, step: 1 } }}
              sx={{ width: 100 }}
            />
            <TextField select size='small' label='Unit' value={value.unit} onChange={(e) => onChange({ unit: e.target.value as ScheduleForm['unit'] })} sx={{ width: 120 }}>
              <MenuItem value='m'>minutes</MenuItem>
              <MenuItem value='h'>hours</MenuItem>
              <MenuItem value='d'>days</MenuItem>
            </TextField>
          </>
        )}

        {value.frequency === 'weekly' && (
          <TextField select size='small' label='On' value={value.weekday} onChange={(e) => onChange({ weekday: Number(e.target.value) })} sx={{ minWidth: 140 }}>
            {WEEKDAYS.map((day, i) => (
              <MenuItem key={day} value={i}>
                {day}
              </MenuItem>
            ))}
          </TextField>
        )}

        {(value.frequency === 'daily' || value.frequency === 'weekdays' || value.frequency === 'weekly') && (
          <TextField
            size='small'
            type='time'
            label='At'
            value={value.time}
            onChange={(e) => onChange({ time: e.target.value })}
            slotProps={{ inputLabel: { shrink: true } }}
          />
        )}

        {value.frequency === 'cron' && (
          <TextField
            size='small'
            label='Cron expression'
            placeholder='0 9 * * mon-fri'
            value={value.cron}
            onChange={(e) => onChange({ cron: e.target.value })}
            helperText='minute hour day-of-month month day-of-week'
            sx={{ minWidth: 260, '& input': { fontFamily: 'monospace' } }}
          />
        )}
      </Box>

      {timed && (
        <Autocomplete
          freeSolo
          size='small'
          options={zones}
          value={value.timezone || null}
          inputValue={value.timezone}
          onInputChange={(_e, text) => onChange({ timezone: text })}
          renderInput={(params) => (
            <TextField
              {...params}
              label='Time zone'
              placeholder='Server time'
              helperText={`Empty uses the time of the machine the server runs on${serverZone ? ` (${serverZone})` : ''}`}
            />
          )}
        />
      )}

      <Box sx={{ display: 'flex', gap: 1.5, flexWrap: 'wrap' }}>
        <TextField select size='small' label='If the last run is not finished' value={value.overlap} onChange={(e) => onChange({ overlap: e.target.value as ScheduleForm['overlap'] })} sx={{ minWidth: 250 }}>
          <MenuItem value='skip'>Skip this time (recommended)</MenuItem>
          <MenuItem value='allow'>Start another run anyway</MenuItem>
        </TextField>
        <TextField select size='small' label='If the server was off at the time' value={value.catchUp} onChange={(e) => onChange({ catchUp: e.target.value as ScheduleForm['catchUp'] })} sx={{ minWidth: 250 }}>
          <MenuItem value='default'>Automatic (one-off runs late, repeating skips)</MenuItem>
          <MenuItem value='skip'>Skip it</MenuItem>
          <MenuItem value='run-once'>Run once, late</MenuItem>
        </TextField>
        <TextField
          size='small'
          type='number'
          label='Stop after (runs)'
          placeholder='No limit'
          value={value.maxRuns}
          onChange={(e) => onChange({ maxRuns: e.target.value })}
          slotProps={{ htmlInput: { min: 1, step: 1 } }}
          sx={{ width: 150 }}
        />
      </Box>

      <Typography variant='caption' color={preview.ok ? 'text.secondary' : 'error.main'}>
        {preview.ok ? `Runs ${whenText(preview.value, serverZone)}` : preview.error}
      </Typography>
    </Box>
  );
};
