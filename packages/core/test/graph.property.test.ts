import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";

import { canonicalJson, type GraphSpec, topologicalOrder, validateGraph } from "../src/index.js";

function buildGraphNodes(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `n${i}`,
    role: "explorer" as const,
    objective: `Node ${i}`,
    acceptanceCriteria: ["done"],
    limits: { maxTokens: 100, maxToolCalls: 5 },
  }));
}

/** A generator of forward-only edge sets (i < j) over `n` nodes: always acyclic. */
const dagArbitrary = fc.integer({ min: 1, max: 8 }).chain((n) => {
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) pairs.push([i, j]);
  }
  return fc
    .array(fc.tuple(fc.boolean(), fc.constantFrom("result_ready" as const, "accepted" as const)), {
      minLength: pairs.length,
      maxLength: pairs.length,
    })
    .map((flags) => {
      const edges = pairs
        .map(([i, j], index) => {
          const flag = flags[index];
          assert.ok(flag !== undefined);
          return { i, j, ...flag };
        })
        .filter((edge) => edge[0])
        .map((edge) => ({ from: `n${edge.i}`, to: `n${edge.j}`, condition: edge[1] }));
      return {
        schemaVersion: 1 as const,
        id: "graph",
        runId: "run",
        depth: 0 as const,
        revision: 1,
        nodes: buildGraphNodes(n),
        edges,
      };
    });
});

/** The same DAGs with every edge `accepted`: no verifying nodes, so always valid. */
const acceptedDagArbitrary = dagArbitrary.map((graph) => ({
  ...graph,
  edges: graph.edges.map((edge) => ({ ...edge, condition: "accepted" as const })),
}));

/**
 * An independent model of a run in which everything passes: repeat until nothing changes, letting
 * a node have a result, or its acceptance, once what that needs has happened. True when every node
 * ends up accepted.
 */
function canFinish(graph: Pick<GraphSpec, "nodes" | "edges">): boolean {
  const happened = new Set<string>();
  for (let before = -1; before !== happened.size; ) {
    before = happened.size;
    for (const { id } of graph.nodes) {
      const inputs = graph.edges.filter((edge) => edge.to === id);
      if (inputs.every((edge) => happened.has(`${edge.condition} ${edge.from}`))) happened.add(`result_ready ${id}`);
      const verifiers = graph.edges.filter((edge) => edge.from === id && edge.condition === "result_ready");
      if (happened.has(`result_ready ${id}`) && verifiers.every((edge) => happened.has(`accepted ${edge.to}`))) {
        happened.add(`accepted ${id}`);
      }
    }
  }
  return graph.nodes.every(({ id }) => happened.has(`accepted ${id}`));
}

test("a random DAG is valid exactly when a run of it can finish", () => {
  let refused = 0;
  fc.assert(
    fc.property(dagArbitrary, (graph) => {
      const result = validateGraph(graph);
      assert.equal(result.ok, canFinish(graph));
      if (result.ok) return;
      refused += 1;
      assert.ok(result.issues.every((issue) => issue.code === "verifier_waits_for_acceptance"));
    }),
    { numRuns: 500 },
  );
  assert.ok(refused > 0, "the generator also produces plans that would deadlock");
});

test("one defect planted anywhere in a valid graph is found and named", () => {
  const defects: Record<string, (graph: GraphSpec, at: number) => GraphSpec> = {
    duplicate_node: (graph, at) => ({
      ...graph,
      nodes: [...graph.nodes, graph.nodes[at % graph.nodes.length] as GraphSpec["nodes"][number]],
    }),
    unknown_edge_endpoint: (graph, at) => ({
      ...graph,
      edges: [...graph.edges, { from: `n${at % graph.nodes.length}`, to: "nowhere", condition: "accepted" }],
    }),
    self_edge: (graph, at) => {
      const id = `n${at % graph.nodes.length}`;
      return { ...graph, edges: [...graph.edges, { from: id, to: id, condition: "accepted" }] };
    },
    duplicate_edge: (graph) => {
      const edge = graph.edges[0] ?? { from: "n0", to: "n1", condition: "accepted" as const };
      const nodes = graph.nodes.length > 1 ? graph.nodes : buildGraphNodes(2);
      return { ...graph, nodes, edges: [...graph.edges, edge, ...(graph.edges.length === 0 ? [edge] : [])] };
    },
    root_has_owner: (graph) => ({ ...graph, ownerNodeId: "n0" }),
    child_missing_owner: (graph) => ({ ...graph, depth: 1 }),
    delegation_beyond_depth: (graph, at) => ({
      ...graph,
      depth: 2,
      ownerNodeId: "owner",
      nodes: graph.nodes.map((node, index) =>
        index === at % graph.nodes.length ? { ...node, limits: { ...node.limits, maxChildGraphs: 1 } } : node,
      ),
    }),
  };
  fc.assert(
    fc.property(acceptedDagArbitrary, fc.constantFrom(...Object.keys(defects)), fc.nat(), (graph, code, at) => {
      const result = validateGraph(defects[code]?.(graph, at));
      assert.ok(!result.ok, code);
      assert.deepEqual([...new Set(result.issues.map((issue) => issue.code))], [code]);
    }),
    { numRuns: 500 },
  );
});

test("random forward-only DAGs without result_ready edges always validate", () => {
  fc.assert(
    fc.property(acceptedDagArbitrary, (graph) => {
      const result = validateGraph(graph);
      assert.equal(result.ok, true);
    }),
  );
});

test("adding a back edge along an existing forward path yields a cycle issue", () => {
  fc.assert(
    fc.property(fc.integer({ min: 2, max: 8 }), (n) => {
      const nodes = buildGraphNodes(n);
      const forwardEdges = Array.from({ length: n - 1 }, (_, i) => ({
        from: `n${i}`,
        to: `n${i + 1}`,
        condition: "result_ready" as const,
      }));
      const graph = {
        schemaVersion: 1 as const,
        id: "graph",
        runId: "run",
        depth: 0 as const,
        revision: 1,
        nodes,
        edges: [...forwardEdges, { from: `n${n - 1}`, to: "n0", condition: "accepted" as const }],
      };
      const result = validateGraph(graph);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.ok(result.issues.some((issue) => issue.code === "cycle"));
      }
    }),
  );
});

test("canonicalJson is invariant to object key insertion order", () => {
  fc.assert(
    fc.property(
      fc.dictionary(
        fc.string().filter((s) => s !== "__proto__"),
        fc.jsonValue(),
      ),
      (record) => {
        const shuffled: Record<string, unknown> = {};
        for (const key of [...Object.keys(record)].reverse()) shuffled[key] = record[key];
        assert.equal(canonicalJson(record), canonicalJson(shuffled));
      },
    ),
  );
});

test("validateGraph never throws on arbitrary input", () => {
  fc.assert(
    fc.property(fc.anything(), (input) => {
      assert.doesNotThrow(() => validateGraph(input));
    }),
  );
});

test("topologicalOrder respects every edge", () => {
  fc.assert(
    fc.property(acceptedDagArbitrary, (graph) => {
      const result = validateGraph(graph);
      assert.equal(result.ok, true);
      if (result.ok) {
        const order = topologicalOrder(result.graph);
        const position = new Map(order.map((id, index) => [id, index]));
        for (const edge of result.graph.edges) {
          assert.ok((position.get(edge.from) ?? -1) < (position.get(edge.to) ?? -1));
        }
      }
    }),
  );
});
