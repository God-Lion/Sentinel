import type { MnemoryArtifact } from '../../profiles/shared/mnemory_types.js';

/** Board task ids look like `TASK-MUOTDVS8`; the pipeline's own artifact ids end with one (`art-prd-TASK-MUOTDVS8`). */
const TASK_ID = /TASK-[A-Z0-9]+/;

/**
 * The Board task an artifact came from: the id the backend recorded when the run saved it, or, for artifacts saved
 * before that was recorded, the id the pipeline put in the artifact's own id. Undefined for artifacts made by hand.
 */
export const taskIdOf = (artifact: Pick<MnemoryArtifact, 'taskId' | 'artifactId'>): string | undefined =>
  artifact.taskId ?? TASK_ID.exec(artifact.artifactId)?.[0];

/** The artifacts a task produced, newest first as the backend lists them. */
export const artifactsOfTask = (artifacts: readonly MnemoryArtifact[], taskId: string): MnemoryArtifact[] =>
  artifacts.filter((a) => taskIdOf(a) === taskId);
