import React, { useMemo, useState } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Paper from '@mui/material/Paper';
import Chip from '@mui/material/Chip';
import Alert from '@mui/material/Alert';
import AlertTitle from '@mui/material/AlertTitle';
import Button from '@mui/material/Button';
import Grid from '@mui/material/Grid';
import LinearProgress from '@mui/material/LinearProgress';
import PolicyRoundedIcon from '@mui/icons-material/PolicyRounded';
import VerifiedUserRoundedIcon from '@mui/icons-material/VerifiedUserRounded';
import HubRoundedIcon from '@mui/icons-material/HubRounded';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { SlaGuardrailTable } from '../components/SlaGuardrailTable.js';
import { SlaMeter, type SlaTone } from '../components/SlaMeter.js';
import { SanitizedLogViewer } from '../components/SanitizedLogViewer.js';
import { ServerSubsystemsCard } from '../components/ServerSubsystemsCard.js';
import { usePersonas } from '../hooks/usePersonas.js';
import { formatSlaTarget, formatSlaValue, readSla, summarizeGovernance, type SlaFilter } from '../data/slaHealth.js';

const BILLING_VARIANCE_KEY = 'billing_variance_pct';

/** One tile of the KPI deck: a label and status chip, a headline value, a sentence, and a footer for the meter. */
const KpiCard: React.FC<{ label: string; chip: React.ReactNode; value: React.ReactNode; valueColor: string; text: string; footer: React.ReactNode }> = ({
  label,
  chip,
  value,
  valueColor,
  text,
  footer,
}) => (
  <Paper
    elevation={0}
    sx={{
      p: 3,
      borderRadius: '16px',
      border: '1px solid',
      borderColor: 'divider',
      backgroundColor: 'background.paper',
      height: '100%',
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'space-between',
    }}
  >
    <Box>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1.5 }}>
        <Typography variant='caption' sx={{ fontWeight: 700, textTransform: 'uppercase', color: 'text.secondary' }}>
          {label}
        </Typography>
        {chip}
      </Box>
      <Typography variant='h4' sx={{ fontWeight: 800, color: valueColor, mb: 0.5 }}>
        {value}
      </Typography>
      <Typography variant='body2' color='text.secondary' sx={{ mb: 2 }}>
        {text}
      </Typography>
    </Box>
    <Box>{footer}</Box>
  </Paper>
);

const FooterRow: React.FC<{ left: string; right: string }> = ({ left, right }) => (
  <Box sx={{ display: 'flex', justifyContent: 'space-between', mb: 0.75, gap: 1 }}>
    <Typography variant='caption' color='text.secondary'>
      {left}
    </Typography>
    <Typography variant='caption' sx={{ fontWeight: 700 }}>
      {right}
    </Typography>
  </Box>
);

const statusChip = (label: string, color: 'success' | 'warning' | 'error') => (
  <Chip label={label} size='small' color={color} sx={{ fontWeight: 700, fontSize: '0.65rem', height: 20 }} />
);

export const CorporateGovernanceScreen: React.FC = () => {
  const personaComplianceReports = useAgentPipelineStore((state) => state.personaComplianceReports);
  const observedMetrics = useAgentPipelineStore((state) => state.observedMetrics);
  const [filter, setFilter] = useState<SlaFilter>('all');

  const personas = usePersonas();
  const summary = useMemo(() => summarizeGovernance(personas, personaComplianceReports), [personas, personaComplianceReports]);
  const { total, breached, hardGateBreaches, gatesByLevel } = summary;
  const compliantCount = total - breached.length;
  const compliancePct = total === 0 ? 0 : Math.round((compliantCount / total) * 1000) / 10;

  // The FinOps tile follows the one SLA that tracks spend; nothing else in the store is a cost figure
  const billingSla = useMemo(() => personas.flatMap((p) => p.slaTargets).find((s) => s.metricKey === BILLING_VARIANCE_KEY), [personas]);
  const billingObserved = observedMetrics[BILLING_VARIANCE_KEY];
  const billing = billingSla && billingObserved !== undefined ? readSla(billingSla, billingObserved) : null;
  const billingTone: SlaTone = !billing || billing.compliant ? 'success' : billingSla?.enforcementLevel === 'HARD_GATE' ? 'error' : 'warning';

  const showBreached = () => {
    setFilter('breached');
    document.getElementById('sla-matrix')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  };

  return (
    <Box sx={{ p: { xs: 2, md: 4 }, display: 'flex', flexDirection: 'column', gap: 3 }}>
      {/* Page Header */}
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 2 }}>
        <Box>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
            <PolicyRoundedIcon sx={{ fontSize: 34, color: 'primary.main' }} />
            <Typography variant='h4' sx={{ fontWeight: 800, letterSpacing: '-0.02em' }}>
              Corporate Matrix Governance & SLA Cockpit
            </Typography>
            <Chip
              label='Corporate Matrix Active'
              color='success'
              size='small'
              sx={{ fontWeight: 700, borderRadius: '6px' }}
            />
          </Box>
          <Typography variant='body1' color='text.secondary' sx={{ mt: 0.5 }}>
            Real-time corporate governance across the enterprise matrix: {total}-persona SLA guardrails, FinOps budget velocity, and continuous Zero-Trust verification.
          </Typography>
        </Box>

        <Box sx={{ display: 'flex', gap: 1 }}>
          <Chip
            icon={<HubRoundedIcon sx={{ fontSize: 16 }} />}
            label='12 Studio Agents'
            variant='outlined'
            sx={{ fontWeight: 600, borderColor: 'divider' }}
          />
          <Chip
            icon={<VerifiedUserRoundedIcon sx={{ fontSize: 16 }} />}
            label='SOC 2 Type II Audit-Ready'
            color='primary'
            sx={{ fontWeight: 700 }}
          />
        </Box>
      </Box>

      {/* Attention banner: only when a persona is outside its SLAs */}
      {breached.length > 0 && (
        <Alert
          severity={hardGateBreaches > 0 ? 'error' : 'warning'}
          action={
            <Button color='inherit' size='small' onClick={showBreached}>
              Review {breached.length === 1 ? 'it' : `all ${breached.length}`}
            </Button>
          }
        >
          <AlertTitle>
            Attention required: {breached.length} of {total} {breached.length === 1 ? 'persona is' : 'personas are'} outside {breached.length === 1 ? 'its' : 'their'} SLAs
          </AlertTitle>
          {breached.map(({ persona, failing }) => (
            <Typography key={persona.id} variant='body2'>
              <b>{persona.name}</b>: {failing.map((e) => e.message).join(' ')}
            </Typography>
          ))}
        </Alert>
      )}

      {/* Corporate Matrix KPI Deck */}
      <Grid container spacing={3}>
        <Grid size={{ xs: 12, md: 4 }}>
          <KpiCard
            label='Matrix SLA Compliance'
            chip={statusChip(breached.length === 0 ? 'OPTIMAL' : hardGateBreaches > 0 ? 'BREACH' : 'WARNING', breached.length === 0 ? 'success' : hardGateBreaches > 0 ? 'error' : 'warning')}
            value={`${compliancePct}%`}
            valueColor={breached.length === 0 ? 'success.main' : hardGateBreaches > 0 ? 'error.main' : 'warning.main'}
            text={
              total === 0
                ? 'This team defines no personas, so there are no SLA targets to enforce.'
                : breached.length === 0
                ? `All ${total} corporate personas are within their SLA targets.`
                : `${breached.length} of ${total} personas are outside at least one SLA target.`
            }
            footer={
              <>
                <FooterRow left='Enforced Personas' right={`${compliantCount} / ${total} Compliant`} />
                <LinearProgress variant='determinate' value={compliancePct} color={breached.length === 0 ? 'success' : hardGateBreaches > 0 ? 'error' : 'warning'} sx={{ borderRadius: '4px', height: 6 }} />
              </>
            }
          />
        </Grid>

        <Grid size={{ xs: 12, md: 4 }}>
          <KpiCard
            label='Billing Variance'
            chip={statusChip(!billing ? 'NO DATA' : billing.compliant ? 'ON BUDGET' : 'OVER LIMIT', !billing || billing.compliant ? 'success' : billingTone === 'error' ? 'error' : 'warning')}
            value={billing && billingSla ? formatSlaValue(billingObserved!, billingSla.unit) : '—'}
            valueColor={`${billingTone}.main`}
            text={
              billing && billingSla
                ? `${billingSla.metricName} is ${billing.delta}, measured against the ${formatSlaTarget(billingSla)} threshold.`
                : 'No billing variance has been observed yet.'
            }
            footer={
              billing && billingSla ? (
                <>
                  <FooterRow left='Threshold' right={formatSlaTarget(billingSla)} />
                  <SlaMeter reading={billing} tone={billingTone} label={`${billingSla.metricName}: ${formatSlaValue(billingObserved!, billingSla.unit)}, threshold ${formatSlaTarget(billingSla)}`} />
                </>
              ) : undefined
            }
          />
        </Grid>

        <Grid size={{ xs: 12, md: 4 }}>
          <KpiCard
            label='Enforcement Gates'
            chip={statusChip(hardGateBreaches === 0 ? 'ALL CLEAR' : 'BLOCKING', hardGateBreaches === 0 ? 'success' : 'error')}
            value={
              <>
                {gatesByLevel.HARD_GATE - hardGateBreaches}
                <Typography component='span' variant='subtitle2' color='text.secondary'> / {gatesByLevel.HARD_GATE} hard gates passing</Typography>
              </>
            }
            valueColor={hardGateBreaches === 0 ? 'success.main' : 'error.main'}
            text='A hard gate stops a run when its SLA is breached. Warning and monitoring gates report only.'
            footer={
              <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
                <Chip label={`${gatesByLevel.HARD_GATE} hard`} size='small' variant='outlined' color='error' sx={{ fontSize: '0.7rem' }} />
                <Chip label={`${gatesByLevel.WARNING} warning`} size='small' variant='outlined' color='warning' sx={{ fontSize: '0.7rem' }} />
                <Chip label={`${gatesByLevel.MONITORING} monitoring`} size='small' variant='outlined' sx={{ fontSize: '0.7rem' }} />
              </Box>
            }
          />
        </Grid>
      </Grid>

      {/* Departmental Persona & SLA Table */}
      <SlaGuardrailTable filter={filter} onFilterChange={setFilter} />

      {/* Autonomous Subsystems & Infrastructure Cockpit */}
      <ServerSubsystemsCard />

      {/* Real-time Sanitized Log Stream */}
      <SanitizedLogViewer />
    </Box>
  );
};

export default CorporateGovernanceScreen;
