import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));

function run(args: readonly string[], options: { nodeArgs?: readonly string[]; stdout?: number } = {}) {
  return spawnSync(process.execPath, [...(options.nodeArgs ?? []), entry, ...args], {
    encoding: "utf8",
    stdio: ["ignore", options.stdout ?? "pipe", "pipe"],
  });
}

async function workspaceWithJournal(name: string, content: string): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), "apl-entry-"));
  const journal = join(workspace, ".auto-pi-lot", "journal");
  await mkdir(journal, { recursive: true });
  await writeFile(join(journal, name), content);
  return workspace;
}

test("a command that opens no Pi session does not load the Pi SDK", () => {
  const hook = `import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) { if (url.includes("pi-coding-agent")) console.error("LOADED " + url); return next(url, context); } });`;
  const result = run(["demo"], { nodeArgs: ["--import", `data:text/javascript,${encodeURIComponent(hook)}`] });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
});

test("an error that quotes a stored file reaches the terminal with its control characters escaped", async () => {
  const workspace = await workspaceWithJournal(
    "run-evil.jsonl",
    `${JSON.stringify({ seq: "\u001b]0;TITLE\u0007", digest: "x", event: {} })}\n`,
  );
  const result = run(["inspect", "evil", "--workspace", workspace]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /\\x1b\]0;TITLE\\x07/);
  assert.ok(!result.stderr.includes("\u001b"));
});

test("a JSON report escapes C1 control characters and stays the same JSON", async () => {
  const workspace = await workspaceWithJournal("run-a\u009bb.jsonl", "not a journal\n");
  await writeFile(join(workspace, ".auto-pi-lot", "journal", "run-plain\\x41.jsonl"), "not a journal\n");
  const result = run(["status", "--workspace", workspace]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes("\u009b"));
  const ids = JSON.parse(result.stdout).runs.map((entry: { runId: string }) => entry.runId);
  assert.ok(ids.some((id: string) => id.includes("a\u009bb")));
  assert.ok(
    ids.some((id: string) => id.includes("plain\\x41")),
    "text that only looks like an escape is left alone",
  );
});

test("a report that could not be written is not a success", { skip: process.platform === "win32" }, () => {
  const readOnly = openSync("/dev/null", "r");
  try {
    assert.equal(run(["trace"], { stdout: readOnly }).status, 1);
  } finally {
    closeSync(readOnly);
  }
});

test("demo and trace refuse arguments they do not know", () => {
  for (const command of ["demo", "trace"]) {
    const result = run([command, "--bogus"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Usage: /);
    assert.equal(result.stdout, "");
  }
});

test("status reports a journal that is a named pipe instead of waiting for it", {
  skip: process.platform === "win32",
}, async () => {
  const workspace = await workspaceWithJournal("run-bad.jsonl", "not a journal\n");
  assert.equal(spawnSync("mkfifo", [join(workspace, ".auto-pi-lot", "journal", "run-pipe.jsonl")]).status, 0);
  const result = spawnSync(process.execPath, [entry, "status", "--workspace", workspace], {
    encoding: "utf8",
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
  assert.equal(result.status, 0, "status returned");
  assert.equal(JSON.parse(result.stdout).runs.length, 2);
});

/** A workspace in which the example plan ran with fake workers, and the run's id. */
async function finishedRun(): Promise<{ workspace: string; runId: string; journal: string }> {
  const workspace = await mkdtemp(join(tmpdir(), "apl-entry-run-"));
  const result = run(["run", "--workspace", workspace, "--quiet"]);
  assert.equal(result.status, 0, result.stderr);
  const { runId } = JSON.parse(result.stdout) as { runId: string };
  return { workspace, runId, journal: join(workspace, ".auto-pi-lot", "journal", `run-${runId}.jsonl`) };
}

test("a plan file is read only when it is a regular file of sensible size, and its text is never echoed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "apl-entry-plan-"));
  await writeFile(join(directory, "secret.json"), "API_KEY=do-not-print-me");
  await writeFile(join(directory, "huge.json"), " ".repeat(1_048_577));
  for (const [file, reason] of [
    [directory, /not a regular file/],
    [join(directory, "huge.json"), /larger than 1048576 bytes/],
    [join(directory, "secret.json"), /is not valid JSON/],
  ] as const) {
    const result = run(["validate", file]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, reason);
    // Node's own message would quote the first characters.
    assert.doesNotMatch(result.stdout + result.stderr, /API_/);
  }
});

test("damaged records end a read command with exit code 2", async () => {
  const { workspace, runId, journal } = await finishedRun();
  const evidence = join(workspace, ".auto-pi-lot", "evidence", `run-${runId}`);
  await mkdir(evidence, { recursive: true });
  await writeFile(join(evidence, `check-${"a".repeat(64)}.json`), "{");
  const badEvidence = run(["inspect", runId, "--workspace", workspace]);
  assert.equal(badEvidence.status, 2);
  assert.match(badEvidence.stderr, /is corrupt/);

  const artifacts = join(workspace, ".auto-pi-lot", "artifacts");
  await mkdir(artifacts, { recursive: true });
  await writeFile(join(artifacts, "b".repeat(64)), "not what the name says");
  assert.equal(run(["artifact", `sha256:${"b".repeat(64)}`, "--workspace", workspace]).status, 2);

  const lines = (await readFile(journal, "utf8")).split("\n");
  await writeFile(journal, ["{}", ...lines.slice(1)].join("\n"));
  assert.equal(run(["inspect", runId, "--workspace", workspace]).status, 2);
  assert.equal(run(["run", "--worker", "fake", "--resume", runId, "--workspace", workspace]).status, 2);
});

test("status lists the newest run first and names a journal stored under another run's name", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "apl-entry-status-"));
  const limits = { maxTokens: 1000, maxToolCalls: 10 };
  const nodes = [{ id: "a", role: "implementer", objective: "x", acceptanceCriteria: ["Done"], limits }];
  const plan = join(workspace, "plan.json");
  await writeFile(
    plan,
    JSON.stringify({ schemaVersion: 1, id: "p", runId: "r", depth: 0, revision: 1, nodes, edges: [] }),
  );
  // In an order that no sorting by name produces.
  for (const id of ["b", "a", "c"]) {
    const result = run([
      "run",
      "--worker",
      "fake",
      "--graph",
      plan,
      "--run-id",
      id,
      "--workspace",
      workspace,
      "--quiet",
    ]);
    assert.equal(result.status, 0, result.stderr);
  }
  const journals = join(workspace, ".auto-pi-lot", "journal");
  await copyFile(join(journals, "run-b.jsonl"), join(journals, "run-renamed.jsonl"));
  const { runs } = JSON.parse(run(["status", "--workspace", workspace]).stdout);
  assert.deepEqual(
    runs.map((entry: { runId: string }) => entry.runId),
    ["c", "a", "b", "run-renamed.jsonl"],
  );
  assert.match(runs[3].error, /does not match its run id b/);
});

test("an artifact is shown escaped on a terminal and written byte for byte into a pipe", async () => {
  const workspace = await mkdtemp(join(tmpdir(), "apl-entry-artifact-"));
  const content = "ok \u001b]0;TITLE\u0007 \u009b31m\n";
  const id = createHash("sha256").update(content).digest("hex");
  await mkdir(join(workspace, ".auto-pi-lot", "artifacts"), { recursive: true });
  await writeFile(join(workspace, ".auto-pi-lot", "artifacts", id), content);
  const args = ["artifact", `sha256:${id}`, "--workspace", workspace];
  assert.equal(run(args).stdout, content);
  const terminal = run(args, { nodeArgs: ["--import", "data:text/javascript,process.stdout.isTTY=true"] });
  assert.equal(terminal.stdout, "ok \\x1b]0;TITLE\\x07 \\x9b31m\n");
});
