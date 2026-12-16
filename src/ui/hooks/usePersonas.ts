import type { EnterprisePersona } from '../../profiles/shared/personas/types.js';
import { useAgentPipelineStore } from './useAgentPipelineStore.js';

/** One shared empty list: a selector that answers `?? []` would hand React a new array on every render. */
const NO_PERSONAS: readonly EnterprisePersona[] = Object.freeze([]);

/** The personas of the profile on screen (`personas/*.yaml`, carried by the catalog). Empty for a profile that has none. */
export const usePersonas = (): readonly EnterprisePersona[] => useAgentPipelineStore((state) => state.catalog?.personas ?? NO_PERSONAS);
