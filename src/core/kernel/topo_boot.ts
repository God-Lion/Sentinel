/**
 * Topological Boot Planner — O(V + E) Kahn's algorithm with parallel boot waves.
 *
 * Resolves `requires` (hard) and `optionalRequires` (soft, only if registered) into
 * ordered boot waves so independent bricks boot in parallel and cycles fail fast.
 */

export interface TopoNode {
  id: string;
  requires?: string[];
  optionalRequires?: string[];
}

export interface TopoBootPlan {
  /** Ordered waves; bricks within the same wave have no dependencies on each other and may boot in parallel. */
  waves: string[][];
  /** Flat topological boot order. */
  order: string[];
}

export function computeBootPlan(nodes: readonly TopoNode[]): TopoBootPlan {
  const byId = new Map<string, TopoNode>();
  for (const n of nodes) {
    if (byId.has(n.id)) throw new Error(`Duplicate brick id in boot graph: "${n.id}"`);
    byId.set(n.id, n);
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    dependents.set(n.id, []);
  }

  for (const n of nodes) {
    for (const dep of n.requires ?? []) {
      if (!byId.has(dep)) {
        throw new Error(`Brick "${n.id}" requires missing brick "${dep}"`);
      }
      dependents.get(dep)!.push(n.id);
      inDegree.set(n.id, (inDegree.get(n.id) ?? 0) + 1);
    }
    for (const optDep of n.optionalRequires ?? []) {
      if (!byId.has(optDep)) continue;
      dependents.get(optDep)!.push(n.id);
      inDegree.set(n.id, (inDegree.get(n.id) ?? 0) + 1);
    }
  }

  const waves: string[][] = [];
  const order: string[] = [];
  let ready = [...inDegree.entries()].filter(([, deg]) => deg === 0).map(([id]) => id).sort();

  while (ready.length > 0) {
    waves.push(ready);
    const nextReady: string[] = [];
    for (const id of ready) {
      order.push(id);
      for (const child of dependents.get(id) ?? []) {
        const nextDeg = (inDegree.get(child) ?? 1) - 1;
        inDegree.set(child, nextDeg);
        if (nextDeg === 0) nextReady.push(child);
      }
    }
    ready = nextReady.sort();
  }

  if (order.length !== nodes.length) {
    const remaining = [...inDegree.entries()].filter(([, deg]) => deg > 0).map(([id]) => id);
    throw new Error(`Circular dependency detected among bricks: ${remaining.join(', ')}`);
  }

  return { waves, order };
}
