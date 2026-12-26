/** Views converting epoch-millisecond planning records to API ISO-string shapes. */
import type { DependencyRecord, MilestoneRecord, ProjectRecord } from './planning_store.js';
import type { BoardMilestone, BoardProject, BoardTaskDependency } from './planning_types.js';

const isoOrNull = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

export const planningStoreView = {
  project(record: ProjectRecord): BoardProject {
    return {
      id: record.id,
      app: record.app,
      goalId: record.goalId,
      title: record.title,
      objective: record.objective,
      status: record.status,
      priority: record.priority,
      dueAt: isoOrNull(record.dueAt),
      createdAt: new Date(record.createdAt).toISOString(),
      updatedAt: new Date(record.updatedAt).toISOString(),
    };
  },
  milestone(record: MilestoneRecord): BoardMilestone {
    return {
      id: record.id,
      projectId: record.projectId,
      title: record.title,
      description: record.description,
      status: record.status,
      dueAt: isoOrNull(record.dueAt),
      createdAt: new Date(record.createdAt).toISOString(),
      updatedAt: new Date(record.updatedAt).toISOString(),
    };
  },
  dependency(record: DependencyRecord): BoardTaskDependency {
    return {
      taskId: record.taskId,
      dependsOnTaskId: record.dependsOnTaskId,
      kind: record.kind,
      createdAt: new Date(record.createdAt).toISOString(),
    };
  },
};
