/**
 * Runs the system starts on itself to look after itself (self-reflection, auto-heal), as opposed to work someone asked for.
 *
 * They are kept in the run history (self-improvement reads it), but they must not be judged as the workspace's health, taught
 * back as lessons, or used as the evidence for the next reflection: a reflection that fails would otherwise count as trauma,
 * hold the workspace, produce a lesson about itself, and be reflected on again.
 */

/** The profile the self-maintenance workflows run under. */
export const SELF_MAINTENANCE_PROFILE = 'improver';
export const SELF_MAINTENANCE_ARCHETYPES = ['REFLECT_PROMPT'] as const;
/** Initiative id prefixes the entity and auto-heal give the runs they start. */
export const SELF_MAINTENANCE_ID_PREFIXES = ['reflect-', 'auto-heal-'] as const;

export interface SelfMaintenanceCandidate {
  profile: string;
  archetype: string;
  initiativeId: string;
}

export function isSelfMaintenanceRun(run: SelfMaintenanceCandidate): boolean {
  return (
    run.profile === SELF_MAINTENANCE_PROFILE ||
    (SELF_MAINTENANCE_ARCHETYPES as readonly string[]).includes(run.archetype) ||
    SELF_MAINTENANCE_ID_PREFIXES.some((p) => run.initiativeId.startsWith(p))
  );
}

/** The same test as `isSelfMaintenanceRun`, as a SQL condition over `run_stats` (true for the rows to leave out). */
export const SELF_MAINTENANCE_SQL =
  `(profile = '${SELF_MAINTENANCE_PROFILE}'` +
  ` OR archetype IN (${SELF_MAINTENANCE_ARCHETYPES.map((a) => `'${a}'`).join(', ')})` +
  ` OR ${SELF_MAINTENANCE_ID_PREFIXES.map((p) => `initiative_id LIKE '${p}%'`).join(' OR ')})`;
