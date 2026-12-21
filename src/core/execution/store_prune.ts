export function pruneExpiredMapEntries<T extends { createdAt: number }>(
  map: Map<string, T>,
  running: ReadonlySet<string>,
  cutoff: number,
  onEvict: (id: string) => void
): void {
  for (const [id, store] of map) {
    if (running.has(id)) continue;
    if (store.createdAt < cutoff) {
      map.delete(id);
      onEvict(id);
    }
  }
}
