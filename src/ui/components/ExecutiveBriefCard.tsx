import React, { useState } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Tabs from '@mui/material/Tabs';
import Tab from '@mui/material/Tab';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import TextField from '@mui/material/TextField';
import Paper from '@mui/material/Paper';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import ToggleButton from '@mui/material/ToggleButton';
import Accordion from '@mui/material/Accordion';
import AccordionSummary from '@mui/material/AccordionSummary';
import AccordionDetails from '@mui/material/AccordionDetails';
import ExpandMoreRoundedIcon from '@mui/icons-material/ExpandMoreRounded';
import VerifiedUserRoundedIcon from '@mui/icons-material/VerifiedUserRounded';
import SecurityRoundedIcon from '@mui/icons-material/SecurityRounded';
import MonetizationOnRoundedIcon from '@mui/icons-material/MonetizationOnRounded';
import MemoryRoundedIcon from '@mui/icons-material/MemoryRounded';
import BusinessCenterRoundedIcon from '@mui/icons-material/BusinessCenterRounded';
import WarningAmberRoundedIcon from '@mui/icons-material/WarningAmberRounded';
import ThumbUpAltRoundedIcon from '@mui/icons-material/ThumbUpAltRounded';
import ThumbDownAltRoundedIcon from '@mui/icons-material/ThumbDownAltRounded';
import { useAgentPipelineStore } from '../hooks/useAgentPipelineStore.js';
import { AgentPipelineBridge } from '../services/agentPipelineBridge.js';

export type UIRoleViewMode = 'business' | 'developer';

export const ExecutiveBriefCard: React.FC = () => {
  const brief = useAgentPipelineStore((state) => state.brief);
  const activeInitiative = useAgentPipelineStore((state) => state.activeInitiative);
  const executionState = useAgentPipelineStore((state) => state.executionState);
  const [activeTab, setActiveTab] = useState(0);
  const [openModal, setOpenModal] = useState(false);
  const [justification, setJustification] = useState('Approved following executive risk review.');
  const [roleMode, setRoleMode] = useState<UIRoleViewMode>('business');

  // Dynamically resolve assessment tabs from generic brief.assessments, specific keys, or single assessment
  const tabItems = React.useMemo(() => {
    if (!brief) return [];
    if (brief.assessments && Object.keys(brief.assessments).length > 0) {
      const colors = ['primary.main', 'info.main', 'warning.main', 'success.main', 'secondary.main'];
      return Object.entries(brief.assessments).map(([role, text], idx) => ({
        label: `${role}`,
        title: roleMode === 'business' ? `${role} Strategic Findings` : `${role} Assessment`,
        text: String(text),
        color: colors[idx % colors.length],
        icon: <BusinessCenterRoundedIcon fontSize='small' />,
      }));
    }
    const genericItems = [
      {
        label: roleMode === 'business' ? 'Executive Summary' : 'Executive Assessment',
        title: roleMode === 'business' ? 'Executive & Strategic Summary' : 'Executive Assessment (Strategic Vision & Alignment)',
        text: (brief as any).executiveAssessment,
        color: 'primary.main',
        icon: <BusinessCenterRoundedIcon fontSize='small' />,
      },
      {
        label: roleMode === 'business' ? 'Operational Feasibility' : 'Technical Assessment',
        title: roleMode === 'business' ? 'Operational & Technical Feasibility' : 'Technical Assessment (Architecture & Scalability)',
        text: (brief as any).technicalAssessment,
        color: 'info.main',
        icon: <MemoryRoundedIcon fontSize='small' />,
      },
      {
        label: roleMode === 'business' ? 'Risk & Compliance' : 'Security & Compliance',
        title: roleMode === 'business' ? 'Regulatory Compliance & Risk Assessment' : 'Security & Compliance Assessment',
        text: (brief as any).securityAssessment,
        color: 'error.main',
        icon: <SecurityRoundedIcon fontSize='small' />,
      },
      {
        label: roleMode === 'business' ? 'Financial & Resource Impact' : 'Resource & Allocation',
        title: roleMode === 'business' ? 'Budget Allocation & FinOps Impact' : 'Resource Allocation & FinOps Assessment',
        text: (brief as any).resourceAssessment,
        color: 'success.main',
        icon: <MonetizationOnRoundedIcon fontSize='small' />,
      },
    ].filter((item) => Boolean(item.text));

    if (genericItems.length > 0) return genericItems;

    if (brief.assessment) {
      return [{
        label: roleMode === 'business' ? 'Consensus Brief' : 'Assessment',
        title: roleMode === 'business' ? 'Consensus Recommendation' : 'Review Consensus & Strategic Assessment',
        text: brief.assessment,
        color: 'primary.main',
        icon: <BusinessCenterRoundedIcon fontSize='small' />,
      }];
    }
    return [];
  }, [brief, roleMode]);

  if (!brief) {
    return (
      <Paper
        elevation={0}
        sx={{
          p: 4,
          borderRadius: '16px',
          border: '1px dashed',
          borderColor: 'divider',
          textAlign: 'center',
          backgroundColor: 'background.paper',
        }}
      >
        <BusinessCenterRoundedIcon sx={{ fontSize: 48, color: 'text.disabled', mb: 1.5 }} />
        <Typography variant='h6' sx={{ fontWeight: 600, color: 'text.primary' }}>
          No Active Executive Briefing
        </Typography>
        <Typography variant='body2' color='text.secondary' sx={{ maxWidth: 460, mx: 'auto', mt: 0.5 }}>
          Launch an initiative above to orchestrate the advisory and deliberation briefs.
        </Typography>
      </Paper>
    );
  }

  const approverRole = activeInitiative?.approverRole || (brief as any).approverRole || 'Human Reviewer';
  const approvalLabel = activeInitiative?.approvalLabel || (brief as any).approvalLabel || `${approverRole} Sign-Off`;
  const requiresApproval = Boolean(brief.requiresApproval || (brief as any).requiresHumanApproval);

  // Projected budget estimation: calculate USD representation from tokens
  const estimatedTokens = brief.estimatedTokenCost ?? 0;
  const estimatedCostUsd = ((estimatedTokens / 1000) * 0.003).toFixed(3);
  const budgetImpactText = estimatedTokens > 0
    ? `Projected Budget Impact: ~$${estimatedCostUsd} USD`
    : 'Projected Budget Impact: Nominal (<$0.01)';

  // Extract risks or proposed actions
  const risks = Array.isArray((brief as any).risks) ? ((brief as any).risks as string[]) : [];
  const proposedActions = Array.isArray((brief as any).proposedActions) ? ((brief as any).proposedActions as string[]) : [];
  const rollbackPlan = typeof (brief as any).rollbackPlan === 'string' ? (brief as any).rollbackPlan : '';

  const handleApprove = async () => {
    setOpenModal(false);
    if (activeInitiative) {
      await AgentPipelineBridge.runEnterpriseInitiative(activeInitiative, {
        initiativeId: activeInitiative.initiativeId,
        decision: 'APPROVED',
        decidedBy: `${approverRole} (Verified)`,
        justification,
        timestamp: new Date().toISOString(),
      });
    }
  };

  const handleReject = async () => {
    setOpenModal(false);
    if (activeInitiative) {
      await AgentPipelineBridge.runEnterpriseInitiative(activeInitiative, {
        initiativeId: activeInitiative.initiativeId,
        decision: 'REJECTED',
        decidedBy: `${approverRole} (Verified)`,
        justification,
        timestamp: new Date().toISOString(),
      });
    }
  };

  return (
    <Paper
      elevation={0}
      sx={{
        borderRadius: '16px',
        border: '1px solid',
        borderColor: 'divider',
        backgroundColor: 'background.paper',
        overflow: 'hidden',
      }}
    >
      {/* Header with Mode Toggle */}
      <Box sx={{ p: 2.5, borderBottom: '1px solid', borderColor: 'divider' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1.5 }}>
          <Box>
            <Typography variant='h6' sx={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 1 }}>
              <VerifiedUserRoundedIcon sx={{ color: 'primary.main' }} />
              {roleMode === 'business' ? 'Executive & Governance Briefing' : 'Executive Consensus Briefing'}
            </Typography>
            <Typography variant='body2' color='text.secondary'>
              Initiative: <strong>{brief.title}</strong> {roleMode === 'developer' && `[${brief.initiativeId}]`}
            </Typography>
          </Box>

          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
            <ToggleButtonGroup
              value={roleMode}
              exclusive
              onChange={(_, next) => next && setRoleMode(next)}
              size='small'
              sx={{ height: 32 }}
            >
              <ToggleButton value='business' sx={{ px: 1.5, py: 0.5, textTransform: 'none', fontWeight: 600 }}>
                Business Mode
              </ToggleButton>
              <ToggleButton value='developer' sx={{ px: 1.5, py: 0.5, textTransform: 'none', fontWeight: 600 }}>
                Developer Mode
              </ToggleButton>
            </ToggleButtonGroup>

            <Chip
              label={roleMode === 'business' ? budgetImpactText : `~${estimatedTokens} tokens`}
              size='small'
              variant='outlined'
              color='primary'
              sx={{ fontWeight: 600 }}
            />
            {requiresApproval && (
              <Chip
                label={`Required Sign-Off: ${approverRole}`}
                size='small'
                color='warning'
                sx={{ fontWeight: 700 }}
              />
            )}
          </Box>
        </Box>
      </Box>

      {/* Tabs */}
      {tabItems.length > 0 && (
        <Tabs
          value={Math.min(activeTab, tabItems.length - 1)}
          onChange={(_, val) => setActiveTab(val)}
          variant={tabItems.length > 3 ? 'scrollable' : 'fullWidth'}
          sx={{
            borderBottom: '1px solid',
            borderColor: 'divider',
            '& .MuiTab-root': { fontWeight: 600, textTransform: 'none' },
          }}
        >
          {tabItems.map((tab, idx) => (
            <Tab key={idx} icon={tab.icon as any} iconPosition='start' label={tab.label} />
          ))}
        </Tabs>
      )}

      {/* Main Tab Content */}
      <Box sx={{ p: 3 }}>
        {tabItems.length > 0 && tabItems[Math.min(activeTab, tabItems.length - 1)] && (
          <Box>
            <Typography variant='subtitle1' sx={{ fontWeight: 700, mb: 1, color: tabItems[Math.min(activeTab, tabItems.length - 1)].color }}>
              {tabItems[Math.min(activeTab, tabItems.length - 1)].title}
            </Typography>
            <Typography variant='body1' sx={{ lineHeight: 1.7, color: 'text.primary', whiteSpace: 'pre-wrap' }}>
              {tabItems[Math.min(activeTab, tabItems.length - 1)].text}
            </Typography>
          </Box>
        )}

        {/* Risk & Rollback Summary in Business Mode */}
        {roleMode === 'business' && (risks.length > 0 || proposedActions.length > 0 || rollbackPlan) && (
          <Box sx={{ mt: 3, p: 2, borderRadius: '12px', border: '1px solid', borderColor: 'divider', backgroundColor: 'action.hover' }}>
            <Typography variant='subtitle2' sx={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
              <WarningAmberRoundedIcon sx={{ color: 'warning.main', fontSize: 20 }} />
              Risk Summary & Governance Checkpoints
            </Typography>
            {risks.length > 0 && (
              <Box sx={{ mb: 1.5 }}>
                <Typography variant='caption' sx={{ fontWeight: 700, color: 'text.secondary', textTransform: 'uppercase' }}>
                  Identified Business Risks:
                </Typography>
                <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                  {risks.map((r, i) => (
                    <li key={i}><Typography variant='body2'>{r}</Typography></li>
                  ))}
                </ul>
              </Box>
            )}
            {proposedActions.length > 0 && (
              <Box sx={{ mb: 1 }}>
                <Typography variant='caption' sx={{ fontWeight: 700, color: 'text.secondary', textTransform: 'uppercase' }}>
                  Proposed Actions to Authorize:
                </Typography>
                <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                  {proposedActions.map((a, i) => (
                    <li key={i}><Typography variant='body2'>{a}</Typography></li>
                  ))}
                </ul>
              </Box>
            )}
            {rollbackPlan && (
              <Typography variant='body2' sx={{ mt: 1, color: 'text.secondary' }}>
                <strong>Contingency / Rollback Plan:</strong> {rollbackPlan}
              </Typography>
            )}
          </Box>
        )}

        {/* Action Directive & Sign-Off Banner */}
        <Box
          sx={{
            mt: 3,
            p: 2,
            borderRadius: '12px',
            backgroundColor: requiresApproval ? 'warning.light' : 'action.hover',
            color: requiresApproval ? 'warning.contrastText' : 'text.primary',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 2,
          }}
        >
          <Box>
            <Typography variant='caption' sx={{ textTransform: 'uppercase', fontWeight: 700 }}>
              {roleMode === 'business' ? 'Required Sign-off Status' : 'Mandatory Action Directive'}
            </Typography>
            <Typography variant='body2' sx={{ fontWeight: 600 }}>
              {brief.actionRequired || `Decision required by ${approverRole}`}
            </Typography>
          </Box>

          {executionState === 'paused_approval' && (
            <Button
              variant='contained'
              color='warning'
              startIcon={<VerifiedUserRoundedIcon />}
              onClick={() => setOpenModal(true)}
              sx={{ fontWeight: 700, textTransform: 'none', borderRadius: '10px' }}
            >
              Sign {approvalLabel}
            </Button>
          )}
        </Box>

        {/* Collapsible Developer Diagnostics */}
        {roleMode === 'business' && (
          <Accordion sx={{ mt: 2, border: '1px solid', borderColor: 'divider', borderRadius: '10px !important', '&:before': { display: 'none' } }} elevation={0}>
            <AccordionSummary expandIcon={<ExpandMoreRoundedIcon />}>
              <Typography variant='body2' color='text.secondary' sx={{ fontWeight: 600 }}>
                Technical Diagnostics & Sandbox Details
              </Typography>
            </AccordionSummary>
            <AccordionDetails>
              <Typography variant='caption' component='div' sx={{ fontFamily: 'monospace', color: 'text.secondary' }}>
                Initiative ID: {brief.initiativeId}
                <br />
                Requested By: {brief.requestedBy}
                <br />
                Token Footprint: ~{estimatedTokens} tokens
                <br />
                Approver Role: {approverRole}
              </Typography>
            </AccordionDetails>
          </Accordion>
        )}
      </Box>

      {/* Human Approval Gate Modal */}
      <Dialog open={openModal} onClose={() => setOpenModal(false)} maxWidth='sm' fullWidth>
        <DialogTitle sx={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 1 }}>
          <VerifiedUserRoundedIcon sx={{ color: 'warning.main' }} />
          {approvalLabel}
        </DialogTitle>
        <DialogContent dividers>
          <Typography variant='body2' sx={{ mb: 2 }}>
            {roleMode === 'business'
              ? `You are reviewing a high-impact governance action. By signing below, you authorize the pipeline to proceed with execution on behalf of ${approverRole}.`
              : `This initiative is flagged as HIGH IMPACT. By signing below, you authorize the agent pipeline to execute automated changes and invoke downstream stages.`}
          </Typography>
          <TextField
            fullWidth
            label={roleMode === 'business' ? 'Executive Sign-Off Directive' : 'Executive Justification / Directive'}
            multiline
            rows={3}
            value={justification}
            onChange={(e) => setJustification(e.target.value)}
            sx={{ mt: 1 }}
          />
        </DialogContent>
        <DialogActions sx={{ p: 2 }}>
          <Button
            color='error'
            variant='outlined'
            startIcon={<ThumbDownAltRoundedIcon />}
            onClick={handleReject}
            sx={{ textTransform: 'none', fontWeight: 600 }}
          >
            Reject Request
          </Button>
          <Button
            color='success'
            variant='contained'
            startIcon={<ThumbUpAltRoundedIcon />}
            onClick={handleApprove}
            sx={{ textTransform: 'none', fontWeight: 700 }}
          >
            Authorize & Execute
          </Button>
        </DialogActions>
      </Dialog>
    </Paper>
  );
};

