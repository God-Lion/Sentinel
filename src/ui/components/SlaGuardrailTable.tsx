import React, { useEffect, useMemo, useState } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import Paper from '@mui/material/Paper';
import Chip from '@mui/material/Chip';
import Tooltip from '@mui/material/Tooltip';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import CheckCircleRoundedIcon from '@mui/icons-material/CheckCircleRounded';
import WarningAmberRoundedIcon from '@mui/icons-material/WarningAmberRounded';
import PolicyRoundedIcon from '@mui/icons-material/PolicyRounded';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { AgentPipelineBridge } from '../services/agentPipelineBridge.js';
import { usePersonas } from '../hooks/usePersonas.js';
import { GATE_EFFECT, filterHealth, formatSlaTarget, formatSlaValue, personaHealth, readSla, summarizeGovernance, type SlaFilter } from '../data/slaHealth.js';
import { SlaMeter } from './SlaMeter.js';

interface Props {
  /** The filter can be driven from outside, such as by the attention banner. Without it the table keeps its own. */
  filter?: SlaFilter;
  onFilterChange?: (filter: SlaFilter) => void;
}

export const SlaGuardrailTable: React.FC<Props> = ({ filter: controlled, onFilterChange }) => {
  const personaComplianceReports = useAgentPipelineStore((state) => state.personaComplianceReports);
  const observedMetrics = useAgentPipelineStore((state) => state.observedMetrics);
  const personas = usePersonas();
  const [own, setOwn] = useState<SlaFilter>('all');
  const filter = controlled ?? own;
  const setFilter = (next: SlaFilter) => (onFilterChange ? onFilterChange(next) : setOwn(next));

  useEffect(() => {
    AgentPipelineBridge.evaluateAllPersonaSlas();
  }, [observedMetrics]);

  const health = useMemo(() => personas.map((p) => personaHealth(p, personaComplianceReports[p.id])), [personas, personaComplianceReports]);
  const { hardGateBreaches } = useMemo(() => summarizeGovernance(personas, personaComplianceReports), [personas, personaComplianceReports]);
  const breachedCount = health.filter((h) => h.breached).length;
  const rows = filterHealth(health, filter);

  return (
    <Paper
      id='sla-matrix'
      elevation={0}
      sx={{
        borderRadius: '16px',
        border: '1px solid',
        borderColor: 'divider',
        backgroundColor: 'background.paper',
        overflow: 'hidden',
      }}
    >
      <Box sx={{ p: 3, borderBottom: '1px solid', borderColor: 'divider' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1 }}>
          <Box>
            <Typography variant='h6' sx={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 1 }}>
              <PolicyRoundedIcon sx={{ color: 'primary.main' }} />
              Enterprise Persona Catalog & SLA Guardrails Matrix
            </Typography>
            <Typography variant='body2' color='text.secondary'>
              Live enforcement across {personas.length} executive, security, identity, and operations personas
            </Typography>
          </Box>
          <Chip
            label={hardGateBreaches === 0 ? 'Zero Hard Gate Breaches' : `${hardGateBreaches} Hard Gate ${hardGateBreaches === 1 ? 'Breach' : 'Breaches'}`}
            color={hardGateBreaches === 0 ? 'success' : 'error'}
            size='small'
            sx={{ fontWeight: 700 }}
          />
        </Box>
        <ToggleButtonGroup
          exclusive
          size='small'
          value={filter}
          onChange={(_e, next: SlaFilter | null) => next && setFilter(next)}
          aria-label='Filter personas by SLA status'
          sx={{ mt: 2 }}
        >
          <ToggleButton value='all'>All ({health.length})</ToggleButton>
          <ToggleButton value='breached'>Breached ({breachedCount})</ToggleButton>
          <ToggleButton value='healthy'>Healthy ({health.length - breachedCount})</ToggleButton>
        </ToggleButtonGroup>
      </Box>

      <TableContainer sx={{ maxHeight: 460 }}>
        <Table stickyHeader size='small'>
          <TableHead>
            <TableRow>
              <TableCell sx={{ fontWeight: 700 }}>Persona</TableCell>
              <TableCell sx={{ fontWeight: 700, minWidth: 260 }}>Primary SLA: observed vs target</TableCell>
              <TableCell sx={{ fontWeight: 700 }}>On breach</TableCell>
              <TableCell sx={{ fontWeight: 700 }}>Status</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.length === 0 && (
              <TableRow>
                <TableCell colSpan={4} sx={{ textAlign: 'center', py: 4, color: 'text.secondary' }}>
                  {personas.length === 0
                    ? 'This team defines no personas (personas/*.yaml), so there are no SLA targets to enforce.'
                    : filter === 'breached'
                      ? 'No persona is outside its SLAs.'
                      : 'No persona matches this filter.'}
                </TableCell>
              </TableRow>
            )}
            {rows.map(({ persona, breached, failing, hardGate }) => {
              const primarySla = persona.slaTargets[0];
              const observed = primarySla ? observedMetrics[primarySla.metricKey] : undefined;
              const reading = primarySla && observed !== undefined ? readSla(primarySla, observed) : null;
              const level = primarySla?.enforcementLevel;
              const tone = !reading || reading.compliant ? 'success' : level === 'HARD_GATE' ? 'error' : 'warning';

              return (
                <TableRow key={persona.id} hover>
                  <TableCell>
                    <Typography variant='subtitle2' sx={{ fontWeight: 600 }}>
                      {persona.name}
                    </Typography>
                    <Typography variant='caption' color='text.secondary'>
                      {persona.title} · {persona.category.replace(/_/g, ' ').toLowerCase()}
                    </Typography>
                  </TableCell>
                  <TableCell>
                    {primarySla ? (
                      <Box>
                        <Typography variant='body2' sx={{ fontWeight: 600 }}>
                          {primarySla.metricName}
                        </Typography>
                        {reading ? (
                          <>
                            <SlaMeter reading={reading} tone={tone} label={`${primarySla.metricName}: ${formatSlaValue(observed!, primarySla.unit)}, target ${formatSlaTarget(primarySla)}`} />
                            <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1, flexWrap: 'wrap' }}>
                              <Typography variant='caption' sx={{ fontWeight: 700, fontFamily: 'monospace' }}>
                                {formatSlaValue(observed!, primarySla.unit)} <Typography component='span' variant='caption' color='text.secondary'>target {formatSlaTarget(primarySla)}</Typography>
                              </Typography>
                              <Typography variant='caption' sx={{ fontWeight: 700, color: `${tone}.light` }}>
                                {reading.delta}
                              </Typography>
                            </Box>
                          </>
                        ) : (
                          <Typography variant='caption' color='text.secondary'>
                            Target {formatSlaTarget(primarySla)}, no observed value yet
                          </Typography>
                        )}
                      </Box>
                    ) : (
                      <Typography variant='caption' color='text.secondary'>No SLA defined</Typography>
                    )}
                  </TableCell>
                  <TableCell>
                    {level ? (
                      <Tooltip title={`${GATE_EFFECT[level].effect}. Remedy: ${primarySla.remedialAction}`}>
                        <Chip
                          label={GATE_EFFECT[level].label}
                          size='small'
                          color={level === 'HARD_GATE' ? 'error' : level === 'WARNING' ? 'warning' : 'default'}
                          variant='outlined'
                          sx={{ fontSize: '0.7rem', height: 22, fontWeight: 700 }}
                        />
                      </Tooltip>
                    ) : (
                      <Typography variant='caption' color='text.secondary'>None</Typography>
                    )}
                  </TableCell>
                  <TableCell>
                    <Tooltip title={breached ? failing.map((e) => e.message).join(' ') : ''}>
                      <Chip
                        icon={breached ? <WarningAmberRoundedIcon /> : <CheckCircleRoundedIcon />}
                        label={breached ? 'BREACH' : 'COMPLIANT'}
                        size='small'
                        color={breached ? (hardGate ? 'error' : 'warning') : 'success'}
                        sx={{ fontWeight: 700, fontSize: '0.7rem' }}
                      />
                    </Tooltip>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </TableContainer>
    </Paper>
  );
};
