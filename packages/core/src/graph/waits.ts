import type { GraphSpec } from "./spec.js";

/**
 * What must happen before what in a run of `graph`. Vertex `2i` is the acceptance of node `i`,
 * vertex `2i + 1` its result. An acceptance requires the node's own result and the acceptance of
 * each verifying node; a result requires the result of each `result_ready` producer and the
 * acceptance of each `accepted` producer (decision 0007).
 */
export interface WaitGraph {
  readonly position: ReadonlyMap<string, number>;
  readonly requires: readonly (readonly number[])[];
}

/** Edges with an unknown end, and self edges, are left out. */
export function waitGraph(graph: GraphSpec): WaitGraph {
  const position = new Map<string, number>();
  for (const node of graph.nodes) if (!position.has(node.id)) position.set(node.id, position.size);
  const requires = Array.from({ length: position.size * 2 }, (_, vertex) => (vertex % 2 === 0 ? [vertex + 1] : []));
  for (const edge of graph.edges) {
    const from = position.get(edge.from);
    const to = position.get(edge.to);
    if (from === undefined || to === undefined || from === to) continue;
    if (edge.condition === "accepted") {
      requires[to * 2 + 1]?.push(from * 2);
    } else {
      requires[to * 2 + 1]?.push(from * 2 + 1);
      requires[from * 2]?.push(to * 2);
    }
  }
  return { position, requires };
}
