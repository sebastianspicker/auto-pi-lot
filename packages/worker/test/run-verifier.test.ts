import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  type ArtifactStore,
  digest,
  type EvidenceRecord,
  type EvidenceStore,
  identifyEvidence,
  type ResultProposal,
} from "@auto-pi-lot/core";
import { WorkspaceVerifier } from "../src/index.js";

function stores() {
  const records = new Map<string, EvidenceRecord>();
  const blobs = new Map<string, Uint8Array>();
  const evidence: EvidenceStore = {
    async put(record) {
      records.set(record.id, record);
      return record.id;
    },
    async get(id) {
      return records.get(id) ?? null;
    },
    async listForRun(runId) {
      return [...records.values()].filter((record) => record.runId === runId);
    },
  };
  const artifacts: ArtifactStore = {
    async put(bytes) {
      const id = digest([...bytes]);
      blobs.set(id, bytes);
      return id;
    },
    async get(id) {
      return blobs.get(id) ?? null;
    },
  };
  return { evidence, artifacts };
}

test("final verification stops after source drift and preserves its check receipt and logs", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "apl-final-drift-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await writeFile(join(workspace, "source.txt"), "before");
  const { evidence, artifacts } = stores();
  const verifier = new WorkspaceVerifier({
    workspace,
    evidence,
    artifacts,
    checks: [
      {
        id: "mutator",
        command: process.execPath,
        args: ["-e", "require('node:fs').writeFileSync('source.txt','after'); console.log('changed source')"],
      },
      { id: "later", command: process.execPath, args: ["-e", "throw new Error('must not run')"] },
    ],
  });
  const result = await verifier.verify("final-drift");
  assert.equal(result.outcome, "failed");
  assert.match(result.reasons.join(" "), /Source changed/);
  assert.equal(result.checkReceiptIds.length, 1);
  const record = await evidence.get(result.checkReceiptIds[0] ?? "");
  assert.equal(record?.kind, "check");
  if (record?.kind === "check") {
    assert.equal(record.sourceDigest, result.sourceDigest);
    assert.equal(record.outcome, "pass");
    assert.ok(await artifacts.get(record.logArtifactIds[0] ?? ""));
  }
  assert.deepEqual(await verifier.verify("final-drift"), result);
});

test("a cancelled verifier never runs a check or fingerprints source", async () => {
  const verifier = new WorkspaceVerifier({
    workspace: "/unused",
    ...stores(),
    checks: [],
    async fingerprint() {
      throw new Error("must not fingerprint");
    },
  });
  verifier.cancel();
  const result = await verifier.verify("cancelled");
  assert.equal(result.outcome, "cancelled");
  assert.equal(result.sourceDigest, undefined);
  assert.deepEqual(result.checkReceiptIds, []);
});

test("source capture failure becomes a failed verification rather than success", async () => {
  const verifier = new WorkspaceVerifier({
    workspace: "/unused",
    ...stores(),
    checks: [],
    async fingerprint() {
      throw new Error("capture unavailable");
    },
  });
  const result = await verifier.verify("capture-failure");
  assert.equal(result.outcome, "failed");
  assert.match(result.reasons.join(" "), /capture unavailable/);
});

const accepted = (resultRevision: string): ResultProposal =>
  identifyEvidence<ResultProposal>({
    kind: "proposal",
    schemaVersion: 1,
    runId: "r",
    graphId: "g",
    graphRevision: 1,
    nodeId: "n",
    attemptId: "a",
    summary: "s",
    outputArtifactIds: [],
    claims: [],
    limitations: [],
    requestedChecks: [],
    checkReceiptIds: [],
    inputFingerprint: "in",
    resultRevision,
  });
const node = (id: string, script: string, timeoutMs?: number) => ({
  id,
  command: process.execPath,
  args: ["-e", script],
  ...(timeoutMs === undefined ? {} : { timeoutMs }),
});

test("the tree must be the one the last accepted result left", async () => {
  for (const [revision, outcome] of [
    ["sha256:now", "passed"],
    ["sha256:before-the-edit", "failed"],
  ] as const) {
    const { evidence, artifacts } = stores();
    const proposal = accepted(revision);
    await evidence.put(proposal);
    const verifier = new WorkspaceVerifier({
      workspace: tmpdir(),
      evidence,
      artifacts,
      checks: outcome === "failed" ? [node("never", "process.exit(1)")] : [],
      fingerprint: async () => "sha256:now",
    });
    const result = await verifier.verify("r", proposal.id);
    assert.equal(result.outcome, outcome);
    assert.deepEqual(result.checkReceiptIds, [], "no check runs on a tree nobody accepted");
    if (outcome === "failed") assert.match(result.reasons.join(" "), /changed after the last accepted result/);
  }
  const missing = new WorkspaceVerifier({
    workspace: tmpdir(),
    ...stores(),
    checks: [],
    fingerprint: async () => "sha256:now",
  });
  assert.equal((await missing.verify("r", "sha256:gone")).outcome, "failed");
});

test("without checks, a tree that does not hold still is not verified", async () => {
  const digests = ["sha256:one", "sha256:two"];
  const verifier = new WorkspaceVerifier({
    workspace: "/unused",
    ...stores(),
    checks: [],
    fingerprint: async () => digests.shift() ?? "sha256:two",
  });
  const result = await verifier.verify("r");
  assert.equal(result.outcome, "failed");
  assert.match(result.reasons.join(" "), /Source changed/);
});

test("a failing and a timed-out final check fail the run and are named", async () => {
  const verifier = new WorkspaceVerifier({
    workspace: tmpdir(),
    ...stores(),
    checks: [node("fails", "process.exit(3)"), node("hangs", "setInterval(() => {}, 1000)", 300)],
    fingerprint: async () => "sha256:same",
  });
  const result = await verifier.verify("r");
  assert.equal(result.outcome, "failed");
  assert.deepEqual(result.reasons, ["fails: fail", "hangs: timeout"]);
});

test("a cancel stops the running final check and starts no other", async () => {
  const lines: string[] = [];
  const verifier = new WorkspaceVerifier({
    workspace: tmpdir(),
    ...stores(),
    checks: [node("long", "setInterval(() => {}, 1000)"), node("later", "")],
    fingerprint: async () => "sha256:same",
    log: (line) => {
      lines.push(line);
      setTimeout(() => verifier.cancel(), 50);
    },
  });
  const started = Date.now();
  const result = await verifier.verify("r");
  assert.equal(result.outcome, "cancelled");
  assert.deepEqual(lines, ["final check long"]);
  assert.ok(Date.now() - started < 8000, "the check was killed, not waited for");
  assert.throws(() => verifier.verify("another-run"), /belongs to one run/);
});
