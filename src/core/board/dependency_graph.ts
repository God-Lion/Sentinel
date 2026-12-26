/**
 * Master Execution Engine (P2): pure dependency-DAG helpers.
 * Edges point from a task to the prerequisite it depends on (`taskId` depends on `dependsOnTaskId`).
 * Prerequisites must be complete before a dependent task is scheduled.
 */
import type { TopologicalOrderResult } from './planning_types.js';

export interface DependencyEdge {
  taskId: string;
  dependsOnTaskId: string;
}

/** Every prerequisite id of `taskId`, in edge order. */
export function directPrerequisites(edges: readonly DependencyEdge[], taskId: string): string[] {
  return edges.filter((e) => e.taskId === taskId).map((e) => e.dependsOnTaskId);
}

/** Every task that directly depends on `taskId`. */
export function directDependents(edges: readonly DependencyEdge[], taskId: string): string[] {
  return edges.filter((e) => e.dependsOnTaskId === taskId).map((e) => e.taskId);
}

/** Adjacency map: task -> the prerequisites it depends on. */
export function dependsOnMap(edges: readonly DependencyEdge[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const edge of edges) {
    const list = map.get(edge.taskId);
    if (list) list.push(edge.dependsOnTaskId);
    else map.set(edge.taskId, [edge.dependsOnTaskId]);
  }
  return map;
}

/** Adjacency map: prerequisite -> the tasks that depend on it. */
export function dependentsMap(edges: readonly DependencyEdge[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const edge of edges) {
    const list = map.get(edge.dependsOnTaskId);
    if (list) list.push(edge.taskId);
    else map.set(edge.dependsOnTaskId, [edge.taskId]);
  }
  return map;
}

/** Finds a dependency path from `from` to `to` (following "depends on" edges), or null. */
export function findDependencyPath(edges: readonly DependencyEdge[], from: string, to: string): string[] | null {
  const adjacency = dependsOnMap(edges);
  const visited = new Set<string>();
  const stack: Array<{ id: string; path: string[] }> = [{ id: from, path: [from] }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.id === to) return current.path;
    if (visited.has(current.id)) continue;
    visited.add(current.id);
    for (const next of adjacency.get(current.id) ?? []) {
      if (!visited.has(next)) stack.push({ id: next, path: [...current.path, next] });
    }
  }
  return null;
}

/**
 * Returns the cycle that adding `taskId depends on dependsOnTaskId` would create, or null when it is safe.
 * A self-dependency is a one-edge cycle.
 */
export function cycleFromNewEdge(edges: readonly DependencyEdge[], taskId: string, dependsOnTaskId: string): string[] | null {
  if (taskId === dependsOnTaskId) return [taskId, taskId];
  if (edges.some((e) => e.taskId === taskId && e.dependsOnTaskId === dependsOnTaskId)) return null;
  const path = findDependencyPath(edges, dependsOnTaskId, taskId);
  return path ? [taskId, ...path] : null;
}

/**
 * Kahn topological order with prerequisites before dependents. The input order is used as the tie-breaker so results
 * are deterministic. Any tasks left over are in, or downstream of, a cycle and returned in `cyclic`.
 */
export function topologicalOrder(taskIds: readonly string[], edges: readonly DependencyEdge[]): TopologicalOrderResult {
  const known = new Set(taskIds);
  const unique = [...known];
  const inbound = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const id of unique) inbound.set(id, 0);
  for (const edge of edges) {
    if (!known.has(edge.taskId) || !known.has(edge.dependsOnTaskId)) continue;
    inbound.set(edge.taskId, (inbound.get(edge.taskId) ?? 0) + 1);
    const list = outgoing.get(edge.dependsOnTaskId);
    if (list) list.push(edge.taskId);
    else outgoing.set(edge.dependsOnTaskId, [edge.taskId]);
  }
  const order: string[] = [];
  const ready = unique.filter((id) => (inbound.get(id) ?? 0) === 0);
  while (ready.length > 0) {
    const id = ready.shift()!;
    order.push(id);
    for (const dependent of outgoing.get(id) ?? []) {
      const remaining = (inbound.get(dependent) ?? 0) - 1;
      inbound.set(dependent, remaining);
      if (remaining === 0) ready.push(dependent);
    }
  }
  return { order, cyclic: unique.filter((id) => !order.includes(id)) };
}
