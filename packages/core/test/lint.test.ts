import assert from "node:assert/strict";
import test from "node:test";

import { type GraphSpec, lintGraph, parseGraphSpec, type Role, validateGraph } from "../src/index.js";

function node(id: string, role: Role, checks?: string[]) {
  return {
    id,
    role,
    objective: `Do ${id}`,
    acceptanceCriteria: ["Done"],
    ...(checks === undefined ? {} : { checks }),
    limits: { maxTokens: 1000, maxToolCalls: 10 },
  };
}

function build(nodes: GraphSpec["nodes"], edges: GraphSpec["edges"]) {
  return parseGraphSpec({ schemaVersion: 1, id: "graph-1", runId: "run-1", depth: 0, revision: 1, nodes, edges });
}

test("a node connected to nothing in a larger graph is isolated", () => {
  const warnings = lintGraph(
    build(
      [node("a", "planner", ["lint"]), node("b", "explorer", ["lint"]), node("c", "explorer", ["lint"])],
      [{ from: "a", to: "b", condition: "accepted" }],
    ),
  );
  assert.deepEqual(
    warnings.map((warning) => [warning.code, warning.path]),
    [["isolated_node", ["nodes", 2]]],
  );
  assert.equal(warnings[0]?.message, "Node c is connected to nothing");
});

test("a checker without an incoming edge has nothing to check", () => {
  const warnings = lintGraph(
    build([node("a", "planner", ["lint"]), node("v", "verifier")], [{ from: "v", to: "a", condition: "accepted" }]),
  );
  assert.deepEqual(
    warnings.map((warning) => warning.code),
    ["checker_without_input"],
  );
  assert.equal(warnings[0]?.message, "verifier v has no producer to check");
});

test("a producer without an outgoing result_ready edge is unverified", () => {
  const warnings = lintGraph(
    build([node("a", "integrator"), node("r", "reviewer")], [{ from: "a", to: "r", condition: "accepted" }]),
  );
  assert.deepEqual(
    warnings.map((warning) => warning.code),
    ["unverified_producer", "checker_without_candidate"],
  );
  assert.match(warnings[0]?.message ?? "", /^integrator a declares no checks and has no verifying node/);
});

test("a producer with declared checks needs no verifying node", () => {
  const warnings = lintGraph(
    build(
      [node("a", "integrator", ["tests"]), node("b", "explorer", ["tests"])],
      [{ from: "a", to: "b", condition: "accepted" }],
    ),
  );
  assert.deepEqual(warnings, []);
});

test("every non-checker role is unverified without checks or a verifying node", () => {
  const warnings = lintGraph(
    build([node("p", "planner"), node("e", "explorer")], [{ from: "p", to: "e", condition: "accepted" }]),
  );
  assert.deepEqual(
    warnings.map((warning) => [warning.code, warning.path[1]]),
    [
      ["unverified_producer", 0],
      ["unverified_producer", 1],
    ],
  );
});

test("a checker that declares checks is warned: its result is its review", () => {
  const warnings = lintGraph(
    build(
      [node("a", "implementer"), node("v", "verifier", ["tests"])],
      [{ from: "a", to: "v", condition: "result_ready" }],
    ),
  );
  assert.deepEqual(
    warnings.map((warning) => [warning.code, warning.path[1]]),
    [["checker_with_checks", 1]],
  );
});

test("two checkers in a row both need the producer as their candidate", () => {
  const nodes = [node("implement", "implementer"), node("verify", "verifier"), node("review", "reviewer")];
  const edges: GraphSpec["edges"] = [
    { from: "implement", to: "verify", condition: "result_ready" },
    { from: "verify", to: "review", condition: "accepted" },
  ];
  const warnings = lintGraph(build(nodes, edges));
  assert.deepEqual(
    warnings.map((warning) => [warning.code, warning.path[1]]),
    [["checker_without_candidate", 2]],
  );
  assert.match(warnings[0]?.message ?? "", /reviewer review has no result to review: .*result_ready/);
  edges.push({ from: "implement", to: "review", condition: "result_ready" });
  assert.deepEqual(lintGraph(build(nodes, edges)), []);
});

test("only a checker counts as verification", () => {
  const warnings = lintGraph(
    build(
      [node("a", "implementer"), node("b", "implementer", ["tests"])],
      [{ from: "a", to: "b", condition: "result_ready" }],
    ),
  );
  assert.deepEqual(
    warnings.map((warning) => [warning.code, warning.path[1]]),
    [["unverified_producer", 0]],
  );
});

test("a checker that is itself reviewed is warned: a failing review of it changes nothing", () => {
  const warnings = lintGraph(
    build(
      [node("p", "implementer"), node("r", "reviewer"), node("f", "falsifier")],
      [
        { from: "p", to: "r", condition: "result_ready" },
        { from: "r", to: "f", condition: "result_ready" },
      ],
    ),
  );
  assert.deepEqual(
    warnings.map((warning) => [warning.code, warning.path[1]]),
    [["checker_under_review", 1]],
  );
});

test("a review that can be lost after its candidate was accepted is warned, and the advice helps", () => {
  // v reviews p and also builds on b, which was made from q's provisional result. When q is
  // rejected after p was accepted, v runs again, but p is never judged again.
  const nodes = [
    node("p", "implementer"),
    node("q", "implementer", ["tests"]),
    node("b", "explorer", ["tests"]),
    node("v", "reviewer"),
  ];
  const edges: GraphSpec["edges"] = [
    { from: "p", to: "v", condition: "result_ready" },
    { from: "q", to: "b", condition: "result_ready" },
    { from: "b", to: "v", condition: "accepted" },
  ];
  const warnings = lintGraph(build(nodes, edges));
  assert.deepEqual(
    warnings.map((warning) => [warning.code, warning.path[1]]),
    [["losable_review", 3]],
  );
  assert.match(warnings[0]?.message ?? "", /reviewer v .* p .* q .*"accepted" edge from q to v/);
  edges.push({ from: "q", to: "v", condition: "accepted" });
  assert.deepEqual(lintGraph(build(nodes, edges)), []);
});

test("a single implementer is unverified but not isolated", () => {
  const warnings = lintGraph(build([node("only", "implementer")], []));
  assert.deepEqual(
    warnings.map((warning) => warning.code),
    ["unverified_producer"],
  );
});

test("warnings come in node order", () => {
  const warnings = lintGraph(build([node("i", "implementer"), node("p", "planner"), node("v", "verifier")], []));
  assert.deepEqual(
    warnings.map((warning) => [warning.code, warning.path[1]]),
    [
      ["isolated_node", 0],
      ["unverified_producer", 0],
      ["isolated_node", 1],
      ["unverified_producer", 1],
      ["isolated_node", 2],
      ["checker_without_input", 2],
    ],
  );
});

test("a checker with two candidates is warned: the worker reviews one per checker", () => {
  const warnings = lintGraph(
    build(
      [node("a", "implementer", ["tests"]), node("b", "implementer", ["tests"]), node("v", "verifier")],
      [
        { from: "a", to: "v", condition: "result_ready" },
        { from: "b", to: "v", condition: "result_ready" },
      ],
    ),
  );
  assert.deepEqual(
    warnings.map((warning) => [warning.code, warning.path[1]]),
    [["checker_with_many_candidates", 2]],
  );
});

test("losable_review only suggests an edge the plan can take", () => {
  const nodes = [...["n0", "n1", "n2", "n3"].map((id) => node(id, "implementer", ["tests"])), node("n4", "reviewer")];
  const edges: GraphSpec["edges"] = [
    { from: "n0", to: "n2", condition: "accepted" },
    { from: "n1", to: "n2", condition: "result_ready" },
    { from: "n1", to: "n3", condition: "result_ready" },
    { from: "n0", to: "n4", condition: "result_ready" },
    { from: "n3", to: "n4", condition: "accepted" },
  ];
  const suggested: GraphSpec["edges"][number] = { from: "n1", to: "n4", condition: "accepted" };
  const graph = { schemaVersion: 1, id: "g", runId: "r", depth: 0, revision: 1, nodes };
  assert.equal(validateGraph({ ...graph, edges: [...edges, suggested] }).ok, false, "that edge would close a circle");
  const message = lintGraph(build(nodes, edges)).find((warning) => warning.code === "losable_review")?.message ?? "";
  assert.match(message, /n1 is rejected/);
  assert.doesNotMatch(message, /add an "accepted" edge/);
  assert.match(message, /split the plan/);
});

test("a dense plan is linted in reasonable time", () => {
  const nodes = Array.from({ length: 200 }, (_, index) => node(`n${index}`, "implementer", ["tests"]));
  const edges = nodes.flatMap((to, index) =>
    nodes.slice(0, index).map((from) => ({ from: from.id, to: to.id, condition: "result_ready" as const })),
  );
  const graph = build(nodes, edges);
  const start = performance.now();
  assert.deepEqual(lintGraph(graph), []);
  assert.ok(performance.now() - start < 3000, "this took 15 seconds when every edge was examined");
});
