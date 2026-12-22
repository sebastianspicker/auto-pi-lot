import type { EvidenceRecord, ResultProposal } from "./evidence.js";
import type { EvidenceStore } from "./ports.js";

/** What a run's evidence store holds, and which of its proposals the host journaled. */
export interface RunEvidence {
  readonly records: readonly EvidenceRecord[];
  /** Attempt id -> its journaled proposal record. */
  readonly anchored: ReadonlyMap<string, ResultProposal>;
}

/**
 * Reads a run's evidence for a decision. The store sits in the workspace, where a session could
 * plant or damage a file, so only what a journaled proposal digest leads to is evidence (decision
 * 0010). An unreadable file that no journaled proposal names decides nothing: it is reported and
 * skipped. A named record that is damaged or missing throws, or a failing review could vanish.
 */
export async function readRunEvidence(
  store: EvidenceStore,
  runId: string,
  proposalsByAttempt: Readonly<Record<string, string>>,
  log?: (line: string) => void,
): Promise<RunEvidence> {
  const unreadable = new Map<string, Error>();
  const records = await store.listForRun(runId, (id, error) => unreadable.set(id, error));
  const byId = new Map(records.map((record) => [record.id, record]));
  const anchored = new Map<string, ResultProposal>();
  const named = new Set<string>();
  const missing: string[] = [];
  for (const [attemptId, proposalId] of Object.entries(proposalsByAttempt)) {
    const record = byId.get(proposalId);
    const stored = record?.kind === "proposal" && record.attemptId === attemptId ? record : undefined;
    if (stored === undefined) missing.push(`${proposalId} of attempt ${attemptId}`);
    else anchored.set(attemptId, stored);
    // The output of a checker is its review receipt.
    named.add(proposalId);
    for (const id of [...(stored?.checkReceiptIds ?? []), ...(stored?.outputArtifactIds ?? [])]) {
      named.add(id);
      if (!byId.has(id)) missing.push(`${id} of attempt ${attemptId}`);
    }
  }
  for (const [id, error] of unreadable) {
    if (named.has(id)) throw error;
    log?.(`ignored a damaged evidence file that no recorded result refers to: ${error.message}`);
  }
  if (missing.length > 0) throw new Error(`Recorded evidence is missing from the store: ${missing.join(", ")}`);
  return { records, anchored };
}
