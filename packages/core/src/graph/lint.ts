import { isCheckerRole } from "./spec.js";
import type { ValidatedGraph } from "./validate.js";
import { waitGraph } from "./waits.js";

type GraphWarningCode =
  | "isolated_node"
  | "checker_without_input"
  | "checker_without_candidate"
  | "unverified_producer"
  | "checker_with_checks"
  | "checker_with_many_candidates"
  | "checker_under_review"
  | "losable_review";

interface GraphWarning {
  readonly code: GraphWarningCode;
  readonly path: (string | number)[];
  readonly message: string;
}

/** A review of `producer` by `verifier` that a rejection of `cause` can undo after `producer` was accepted. */
interface LosableReview {
  readonly producer: string;
  readonly verifier: string;
  readonly cause: string;
  /** Whether an `accepted` edge from `cause` to `verifier` is possible: it removes the case. */
  readonly edgeHelps: boolean;
}

/** `start` and everything reachable from it. */
function reachable<T>(start: T, next: (vertex: T) => readonly T[]): Set<T> {
  const seen = new Set([start]);
  for (const vertex of seen) for (const successor of next(vertex)) seen.add(successor);
  return seen;
}

/**
 * Acceptance is decided once (decision 0007): a producer stays accepted when a verifying node loses
 * its input later and has to run again, and a failing second review then changes nothing. This finds
 * the `result_ready` edges on which that can happen. Work is undone only by rejecting a result it was
 * built on, and only a result with a `result_ready` consumer can be built on while it can still be
 * rejected. So the cause is the start of such an edge at or above the verifying node, unless the
 * producer was itself built on the cause (it is undone too) or needs the cause accepted first.
 * `concerns` limits the search to some verifying nodes.
 */
export function losableReviews(
  graph: ValidatedGraph,
  concerns: (verifier: string) => boolean = () => true,
): LosableReview[] {
  const producers = new Map<string, string[]>();
  const provisional = new Map<string, string[]>();
  for (const node of graph.nodes) {
    producers.set(node.id, []);
    provisional.set(node.id, []);
  }
  for (const edge of graph.edges) {
    producers.get(edge.to)?.push(edge.from);
    if (edge.condition === "result_ready") provisional.get(edge.to)?.push(edge.from);
  }
  const { position, requires } = waitGraph(graph);
  const above = new Map<string, ReadonlySet<string>>();
  const builtOn = (nodeId: string): ReadonlySet<string> => {
    const known = above.get(nodeId) ?? reachable(nodeId, (id) => producers.get(id) ?? []);
    above.set(nodeId, known);
    return known;
  };
  const decidedFirst = new Map<string, ReadonlySet<number>>();
  const waitsFor = (nodeId: string): ReadonlySet<number> => {
    const known = decidedFirst.get(nodeId) ?? reachable((position.get(nodeId) as number) * 2, (v) => requires[v] ?? []);
    decidedFirst.set(nodeId, known);
    return known;
  };

  return graph.edges.flatMap(({ from: producer, to: verifier, condition }) => {
    if (condition !== "result_ready" || !concerns(verifier)) return [];
    for (const nodeId of builtOn(verifier)) {
      for (const cause of provisional.get(nodeId) ?? []) {
        if (builtOn(producer).has(cause) || waitsFor(producer).has((position.get(cause) as number) * 2)) continue;
        const edgeHelps = !waitsFor(cause).has((position.get(verifier) as number) * 2 + 1);
        return [{ producer, verifier, cause, edgeHelps }];
      }
    }
    return [];
  });
}

/**
 * Advisory only: a warning never makes a graph invalid. Pure, never throws, deterministic
 * (in node order; the warnings of one node always come in the same order).
 */
export function lintGraph(graph: ValidatedGraph): GraphWarning[] {
  const incoming = new Set<string>();
  const outgoing = new Set<string>();
  const verified = new Set<string>();
  const candidates = new Map<string, number>();
  const checkers = new Set(graph.nodes.filter((node) => isCheckerRole(node.role)).map((node) => node.id));
  for (const edge of graph.edges) {
    outgoing.add(edge.from);
    incoming.add(edge.to);
    if (edge.condition === "result_ready") {
      if (checkers.has(edge.to)) verified.add(edge.from);
      candidates.set(edge.to, (candidates.get(edge.to) ?? 0) + 1);
    }
  }

  const reviewsOne = (id: string) => checkers.has(id) && candidates.get(id) === 1;
  const losable = new Map(losableReviews(graph, reviewsOne).map((review) => [review.verifier, review]));

  const warnings: GraphWarning[] = [];
  graph.nodes.forEach((node, index) => {
    const path = ["nodes", index];
    if (graph.nodes.length > 1 && !incoming.has(node.id) && !outgoing.has(node.id)) {
      warnings.push({ code: "isolated_node", path, message: `Node ${node.id} is connected to nothing` });
    }
    const checker = checkers.has(node.id);
    if (checker && !incoming.has(node.id)) {
      warnings.push({
        code: "checker_without_input",
        path,
        message: `${node.role} ${node.id} has no producer to check`,
      });
    }
    if (checker && incoming.has(node.id) && !candidates.has(node.id)) {
      warnings.push({
        code: "checker_without_candidate",
        path,
        message: `${node.role} ${node.id} has no result to review: a checker needs a result_ready edge from the node it checks`,
      });
    }
    // The session worker reviews exactly one candidate per checker attempt (decision 0010).
    if (checker && (candidates.get(node.id) ?? 0) > 1) {
      warnings.push({
        code: "checker_with_many_candidates",
        path,
        message: `${node.role} ${node.id} verifies ${candidates.get(node.id)} producers; the session worker reviews one candidate per checker`,
      });
    }
    if (checker && (node.checks?.length ?? 0) > 0) {
      warnings.push({
        code: "checker_with_checks",
        path,
        message: `${node.role} ${node.id} declares checks, but a checker's own result is its review; the checks belong on the producer it checks`,
      });
    }
    if (checker && verified.has(node.id)) {
      warnings.push({
        code: "checker_under_review",
        path,
        message: `${node.role} ${node.id} is itself reviewed, but a failing review of a review changes nothing; let the second checker review the same producer`,
      });
    }
    const lost = losable.get(node.id);
    if (lost !== undefined) {
      const edge = `an "accepted" edge from ${lost.cause} to ${node.id}`;
      const advice = lost.edgeHelps ? `add ${edge}` : `${edge} would close a circle here, so split the plan`;
      warnings.push({
        code: "losable_review",
        path,
        message: `${node.role} ${node.id} may have to review ${lost.producer} again after it was accepted, when ${lost.cause} is rejected, and a failing second review would change nothing; ${advice}`,
      });
    }
    // A checker's result is its own review receipt. Every other node needs deterministic checks or
    // a verifying node, or the evidence gate has nothing to accept it on (decision 0010).
    if (!checker && !verified.has(node.id) && (node.checks?.length ?? 0) === 0) {
      warnings.push({
        code: "unverified_producer",
        path,
        message: `${node.role} ${node.id} declares no checks and has no verifying node; the evidence gate cannot accept its result`,
      });
    }
  });
  return warnings;
}
