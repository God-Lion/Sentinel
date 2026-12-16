/**
 * Canonical route paths for the Agent Pipeline UI Module.
 * Follows the platform route conventions.
 */
export const AgentPipelinePath = {
  root: '/agent-pipeline',
  board: '/agent-pipeline/board',
  missionControl: '/agent-pipeline/mission-control',
  teamRoster: '/agent-pipeline/team-roster',
  profiles: '/agent-pipeline/profiles',
  schedules: '/agent-pipeline/schedules',
  improvements: '/agent-pipeline/improvements',
  corporateGovernance: '/agent-pipeline/corporate-governance',
  identityPam: '/agent-pipeline/corporate-governance',
  teach: '/agent-pipeline/teach',
  chat: '/agent-pipeline/chat',
} as const;

export default AgentPipelinePath;
