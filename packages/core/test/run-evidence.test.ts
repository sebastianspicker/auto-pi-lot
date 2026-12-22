import assert from "node:assert/strict";
import test from "node:test";

import {
  type EvidenceRecord,
  type EvidenceStore,
  identifyEvidence,
  type ResultProposal,
  type ReviewReceipt,
  readRunEvidence,
} from "../src/index.js";

function proposal(attemptId: string, outputArtifactIds: string[] = []): ResultProposal {
  return identifyEvidence<ResultProposal>({
    kind: "proposal",
    schemaVersion: 1,
    runId: "r",
    graphId: "g",
    graphRevision: 1,
    nodeId: "n",
    attemptId,
    inputFingerprint: "in",
    summary: "s",
    requestedChecks: [],
    outputArtifactIds,
    changedPaths: [],
    checkReceiptIds: [],
    claims: [],
    limitations: [],
  });
}

const work = proposal("work");
const review = identifyEvidence<ReviewReceipt>({
  kind: "review",
  schemaVersion: 1,
  runId: "r",
  candidateDigest: work.id,
  candidateAttemptId: "work",
  reviewerAttemptId: "check",
  verdicts: [{ criterion: "c", verdict: "fail", evidenceIds: [], note: "broken" }],
  limitations: [],
});
const reviewing = proposal("check", [review.id]);
const planted = proposal("nobody");
const journaled = { work: work.id, check: reviewing.id };

/** A store with `readable` records and the ids of files it cannot read. */
function store(readable: readonly EvidenceRecord[], damaged: readonly string[] = []): EvidenceStore {
  return {
    put: async (record) => record.id,
    get: async (id) => readable.find((record) => record.id === id) ?? null,
    listForRun: async (_runId, onUnreadable) => {
      for (const id of damaged) onUnreadable?.(id, new Error(`${id} is damaged`));
      return readable;
    },
  };
}

test("only what a journaled result leads to is anchored, and an unrelated damaged file is reported", async () => {
  const lines: string[] = [];
  const records = [work, review, reviewing, planted];
  const read = await readRunEvidence(store(records, ["sha256:other"]), "r", journaled, (line) => lines.push(line));
  assert.deepEqual([...read.anchored.keys()], ["work", "check"]);
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? "", /sha256:other is damaged/);
});

test("a record a journaled result needs must be there and readable", async () => {
  const all = [work, review, reviewing];
  for (const needed of all) {
    const rest = all.filter((record) => record !== needed);
    await assert.rejects(readRunEvidence(store(rest), "r", journaled), new RegExp(`missing.*${needed.id}`));
    await assert.rejects(readRunEvidence(store(rest, [needed.id]), "r", journaled), /is damaged/);
  }
  const swapped = { work: reviewing.id, check: reviewing.id };
  await assert.rejects(readRunEvidence(store(all), "r", swapped), /missing.*of attempt work/);
});
