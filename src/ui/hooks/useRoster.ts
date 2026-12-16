import { useMemo } from 'react';
import { buildRoster, type StudioAgentProfile } from '../data/studioRoster.js';
import { useAgentPipelineStore } from './useAgentPipelineStore.js';

/** The AI team as the backend defines it. Empty until the catalog has loaded. */
export function useRoster(): StudioAgentProfile[] {
  const catalog = useAgentPipelineStore((s) => s.catalog);
  const stepIndex = useAgentPipelineStore((s) => s.stepIndex);
  return useMemo(() => buildRoster(catalog, stepIndex), [catalog, stepIndex]);
}
