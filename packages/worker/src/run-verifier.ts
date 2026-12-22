import {
  type ArtifactStore,
  type CheckProfile,
  digest,
  type EvidenceStore,
  type RunVerificationResult,
  type RunVerifier,
} from "@auto-pi-lot/core";

import { runCheck } from "./check-runner.js";
import { createFingerprintCache, fingerprintWorkspace } from "./workspace.js";

interface WorkspaceVerifierOptions {
  workspace: string;
  checks: readonly CheckProfile[];
  evidence: EvidenceStore;
  artifacts: ArtifactStore;
  fingerprint?: typeof fingerprintWorkspace;
  runCheck?: typeof runCheck;
  log?: (message: string) => void;
}

/** One final verification per host lifetime; a recovered host reruns unfinished checks. */
export class WorkspaceVerifier implements RunVerifier {
  readonly #options: WorkspaceVerifierOptions;
  readonly #abort = new AbortController();
  #pending: Promise<RunVerificationResult> | undefined;
  #runId: string | undefined;
  readonly #fingerprintCache = createFingerprintCache();

  constructor(options: WorkspaceVerifierOptions) {
    this.#options = options;
  }

  verify(runId: string, lastProposal?: string): Promise<RunVerificationResult> {
    if (this.#runId !== undefined && this.#runId !== runId) throw new Error("A verifier belongs to one run");
    this.#runId = runId;
    this.#pending ??= this.#verify(runId, lastProposal);
    return this.#pending;
  }

  cancel(): void {
    this.#abort.abort();
  }

  async shutdown(): Promise<void> {
    this.cancel();
    await this.#pending;
  }

  /**
   * Why `sourceDigest` is not the tree the last accepted result recorded, or null when it is.
   * Reviews judged that tree and are not repeated here, so an edit made since (between a crash and
   * the resume, or by a process an attempt left behind) would end up in a success nobody reviewed.
   */
  async #staleTree(runId: string, lastProposal: string, sourceDigest: string): Promise<string | null> {
    const records = await this.#options.evidence.listForRun(runId, () => undefined);
    const last = records.find((record) => record.id === lastProposal);
    if (last?.kind !== "proposal") return `The record of the last accepted result ${lastProposal} cannot be read`;
    if (last.resultRevision === sourceDigest) return null;
    return "The source changed after the last accepted result (staging or committing a deletion counts too), so its checks and reviews no longer apply; start a new run";
  }

  async #verify(runId: string, lastProposal: string | undefined): Promise<RunVerificationResult> {
    const { checks, evidence, artifacts, workspace } = this.#options;
    const fingerprint =
      this.#options.fingerprint ?? ((root: string) => fingerprintWorkspace(root, { cache: this.#fingerprintCache }));
    const execute = this.#options.runCheck ?? runCheck;
    const checkReceiptIds: string[] = [];
    const reasons: string[] = [];
    let sourceDigest: string | undefined;
    try {
      if (!this.#abort.signal.aborted) {
        if (checks.length === 0)
          this.#options.log?.("final verification: no deterministic checks configured; checking source stability only");
        sourceDigest = await fingerprint(workspace);
        const stale = lastProposal === undefined ? null : await this.#staleTree(runId, lastProposal, sourceDigest);
        if (stale !== null) reasons.push(stale);
        for (const profile of stale === null ? checks : []) {
          if (this.#abort.signal.aborted) break;
          this.#options.log?.(`final check ${profile.id}`);
          const receipt = await execute(profile, {
            runId,
            attemptId: digest({ runId, phase: "final" }),
            workspace,
            sourceDigest,
            artifacts,
            signal: this.#abort.signal,
          });
          await evidence.put(receipt);
          checkReceiptIds.push(receipt.id);
          if (receipt.outcome !== "pass") reasons.push(`${profile.id}: ${receipt.outcome}`);
          if ((await fingerprint(workspace)) !== sourceDigest) {
            reasons.push("Source changed during final checks; the combined tree is not verified");
            break;
          }
        }
        if (reasons.length === 0 && (await fingerprint(workspace)) !== sourceDigest)
          reasons.push("Source changed during final verification");
      }
    } catch (error) {
      reasons.push(
        `Final verification could not complete: ${error instanceof Error ? error.message.slice(0, 1500) : "unknown error"}`,
      );
    }
    const cancelled = this.#abort.signal.aborted;
    if (cancelled) reasons.push("Final verification cancelled");
    return {
      outcome: cancelled ? "cancelled" : reasons.length === 0 ? "passed" : "failed",
      ...(sourceDigest === undefined ? {} : { sourceDigest }),
      checkProfileIds: checks.map((profile) => profile.id),
      checkReceiptIds,
      reasons,
    };
  }
}
