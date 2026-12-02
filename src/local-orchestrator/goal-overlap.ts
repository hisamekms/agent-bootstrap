import { allowsPath } from "./model.ts";

export function pathsOverlap(a: string, b: string): boolean {
  return allowsPath([a], b) || allowsPath([b], a);
}

// Walk iteratively so dependency chains are limited only by the stored graph.
export function reachableGoals(
  graph: ReadonlyMap<string, readonly string[]>,
  start: string,
): Set<string> {
  const reachable = new Set<string>();
  const pending = [...(graph.get(start) ?? [])];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (reachable.has(id)) continue;
    reachable.add(id);
    pending.push(...(graph.get(id) ?? []));
  }
  return reachable;
}

export function goalDependencyCycle(
  graph: ReadonlyMap<string, readonly string[]>,
  start: string,
): boolean {
  return reachableGoals(graph, start).has(start);
}
