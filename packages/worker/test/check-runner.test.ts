import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  type ArtifactStore,
  type CheckProfile,
  type CheckReceipt,
  CheckReceiptSchema,
  digest,
  identifyEvidence,
} from "@auto-pi-lot/core";

import {
  buildCheckEnv,
  CHECK_ENV_ALLOWLIST,
  type ChildLike,
  checkDefinitionDigest,
  isInsideRoot,
  parseTestCount,
  pinCheck,
  type RunCheckInput,
  runCheck,
  type SpawnLike,
  type SpawnOptionsLike,
} from "../src/index.js";

test("isInsideRoot: containment with and without the root itself", () => {
  const root = path.resolve("/w/root");
  const cases: [string, boolean, boolean][] = [
    // candidate, root counts as inside, root does not count
    [".", true, false],
    ["..", false, false],
    ["../x", false, false],
    ["/elsewhere", false, false],
    ["a/../..", false, false],
    ["a/b", true, true],
  ];
  for (const [candidate, withRoot, withoutRoot] of cases) {
    const resolved = path.resolve(root, candidate);
    assert.equal(isInsideRoot(root, resolved, true), withRoot, `${candidate} with root`);
    assert.equal(isInsideRoot(root, resolved, false), withoutRoot, `${candidate} without root`);
  }
});

class MemoryArtifacts implements ArtifactStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(bytes: Uint8Array): Promise<string> {
    const id = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    this.blobs.set(id, bytes);
    return id;
  }
  async get(id: string): Promise<Uint8Array | null> {
    return this.blobs.get(id) ?? null;
  }
  text(id: string | undefined): string {
    return Buffer.from((id === undefined ? undefined : this.blobs.get(id)) ?? "").toString("utf8");
  }
}

class FakeChild extends EventEmitter {
  pid: number | undefined = 4242;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly killed: (NodeJS.Signals | undefined)[] = [];
  kill(signal?: NodeJS.Signals): boolean {
    this.killed.push(signal);
    return true;
  }
}

interface Spawned {
  command: string;
  args: readonly string[];
  options: SpawnOptionsLike;
}

function fakeSpawn(script: (child: FakeChild) => void): { spawn: SpawnLike; calls: Spawned[]; child: FakeChild } {
  const child = new FakeChild();
  const calls: Spawned[] = [];
  const spawn: SpawnLike = (command, args, options) => {
    calls.push({ command, args, options });
    queueMicrotask(() => script(child));
    return child as unknown as ChildLike;
  };
  return { spawn, calls, child };
}

const profile: CheckProfile = { id: "unit", command: "npm", args: ["test"] };
const fixedClock = (): (() => Date) => {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 9, 8, 12, 0, tick++));
};

function inputFor(artifacts: MemoryArtifacts, extra: Partial<RunCheckInput> = {}): RunCheckInput {
  return {
    workspace: path.resolve("/virtual/workspace"),
    runId: "run-1",
    attemptId: "attempt-1",
    sourceDigest: "sha256:source",
    artifacts,
    clock: fixedClock(),
    env: {},
    kill: () => undefined,
    ...extra,
  };
}

test("exit 0 is a pass and the receipt is valid and content addressed", async () => {
  const artifacts = new MemoryArtifacts();
  const { spawn, calls } = fakeSpawn((child) => {
    child.stdout.emit("data", Buffer.from("hello\n"));
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  });
  const receipt = await runCheck(profile, inputFor(artifacts, { spawn }));
  assert.equal(receipt.outcome, "pass");
  assert.equal(receipt.exitCode, 0);
  assert.equal(receipt.kind, "check");
  assert.equal(receipt.profileId, "unit");
  assert.equal(receipt.profileVersion, digest(profile));
  assert.equal(receipt.executable, "npm");
  assert.deepEqual(receipt.args, ["test"]);
  assert.equal(receipt.sourceDigest, "sha256:source");
  assert.equal(receipt.inputDigest, digest({ profileId: "unit", sourceDigest: "sha256:source" }));
  assert.equal(receipt.startedAt, "2026-10-08T12:00:00.000Z");
  assert.equal(receipt.finishedAt, "2026-10-08T12:00:01.000Z");
  assert.equal(artifacts.text(receipt.logArtifactIds[0]), "hello\n");
  assert.equal(CheckReceiptSchema.safeParse(receipt).success, true);
  const { id: _id, ...content } = receipt;
  assert.equal(identifyEvidence<CheckReceipt>(content).id, receipt.id);
  assert.equal(calls[0]?.options.shell, false);
  assert.equal(calls[0]?.options.cwd, path.resolve("/virtual/workspace"));
});

test("normal exit also terminates background descendants", { skip: process.platform === "win32" }, async () => {
  const artifacts = new MemoryArtifacts();
  const { spawn } = fakeSpawn((child) => {
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  });
  const killed: number[] = [];
  const receipt = await runCheck(
    profile,
    inputFor(artifacts, {
      spawn,
      kill: (pid) => {
        killed.push(pid);
      },
    }),
  );
  assert.equal(receipt.outcome, "pass");
  assert.deepEqual(killed, [-4242]);
});

test("a real successful check cannot leave a background writer running", {
  skip: process.platform === "win32",
  timeout: 5000,
}, async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "apl-background-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const artifacts = new MemoryArtifacts();
  const script = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', "setTimeout(() => require('node:fs').writeFileSync('late.txt', 'unexpected'), 500)"], { stdio: 'ignore' });
    child.unref();
    process.exit(0);
  `;
  const receipt = await runCheck(
    { id: "background", command: process.execPath, args: ["-e", script] },
    {
      workspace,
      runId: "run",
      attemptId: "attempt",
      sourceDigest: "sha256:source",
      artifacts,
    },
  );
  assert.equal(receipt.outcome, "pass");
  await new Promise((resolve) => setTimeout(resolve, 700));
  await assert.rejects(readFile(path.join(workspace, "late.txt")), { code: "ENOENT" });
});

test("a non-zero exit or a signal is a fail", async () => {
  const artifacts = new MemoryArtifacts();
  const exits = fakeSpawn((child) => {
    child.emit("exit", 2, null);
    child.emit("close", 2, null);
  });
  const failed = await runCheck(profile, inputFor(artifacts, { spawn: exits.spawn }));
  assert.equal(failed.outcome, "fail");
  assert.equal(failed.exitCode, 2);

  const signalled = fakeSpawn((child) => {
    child.emit("exit", null, "SIGSEGV");
    child.emit("close", null, "SIGSEGV");
  });
  const crashed = await runCheck(profile, inputFor(artifacts, { spawn: signalled.spawn }));
  assert.equal(crashed.outcome, "fail");
  assert.equal(crashed.exitCode, null);
});

test("a timeout kills the process group and reports timeout", async () => {
  const artifacts = new MemoryArtifacts();
  const { spawn, child } = fakeSpawn(() => undefined);
  const killed: [number, NodeJS.Signals][] = [];
  const kill = (pid: number, signal: NodeJS.Signals): void => {
    killed.push([pid, signal]);
    queueMicrotask(() => child.emit("close", null, signal));
  };
  const receipt = await runCheck({ ...profile, timeoutMs: 20 }, inputFor(artifacts, { spawn, kill }));
  assert.equal(receipt.outcome, "timeout");
  if (process.platform === "win32") {
    assert.deepEqual(child.killed, ["SIGKILL"]);
  } else {
    assert.deepEqual(killed, [[-4242, "SIGKILL"]]);
  }
  assert.match(artifacts.text(receipt.logArtifactIds[0]), /timed out/);
});

test("a spawn error is an error outcome without an exit code", async () => {
  const artifacts = new MemoryArtifacts();
  const { spawn } = fakeSpawn((child) => {
    child.pid = undefined;
    child.emit("error", new Error("spawn npm ENOENT"));
  });
  const receipt = await runCheck(profile, inputFor(artifacts, { spawn }));
  assert.equal(receipt.outcome, "error");
  assert.equal(receipt.exitCode, null);
  assert.match(artifacts.text(receipt.logArtifactIds[0]), /ENOENT/);

  const throwing: SpawnLike = () => {
    throw new Error("boom");
  };
  const thrown = await runCheck(profile, inputFor(artifacts, { spawn: throwing }));
  assert.equal(thrown.outcome, "error");
});

test("the child gets only allowlisted environment variables", async () => {
  const artifacts = new MemoryArtifacts();
  const { spawn, calls } = fakeSpawn((child) => {
    child.emit("close", 0, null);
  });
  await runCheck(
    profile,
    inputFor(artifacts, {
      spawn,
      env: {
        PATH: "/bin",
        HOME: "/home/x",
        ANTHROPIC_API_KEY: "secret",
        OPENAI_API_KEY: "secret",
        NODE_OPTIONS: "--x",
      },
    }),
  );
  const env = calls[0]?.options.env ?? {};
  assert.deepEqual(env, { PATH: "/bin", HOME: "/home/x", CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" });
  assert.equal("ANTHROPIC_API_KEY" in env, false);
  const allowed = new Set([...CHECK_ENV_ALLOWLIST, "CI", "NO_COLOR", "FORCE_COLOR"]);
  for (const key of Object.keys(buildCheckEnv(Object.fromEntries(CHECK_ENV_ALLOWLIST.map((key) => [key, "v"]))))) {
    assert.ok(allowed.has(key));
  }
});

test("the log keeps the last bytes with a truncation marker", async () => {
  const artifacts = new MemoryArtifacts();
  const { spawn } = fakeSpawn((child) => {
    child.stdout.emit("data", Buffer.from("AAAAAAAAAA"));
    child.stderr.emit("data", Buffer.from("BBBBBBBBBB"));
    child.stdout.emit("data", "CCCCC");
    child.emit("close", 1, null);
  });
  const receipt = await runCheck(profile, inputFor(artifacts, { spawn, maxLogBytes: 12 }));
  const text = artifacts.text(receipt.logArtifactIds[0]);
  assert.equal(text, "[auto-pi-lot: log truncated, first 13 bytes dropped]\nBBBBBBBCCCCC");
});

test("a node:test summary becomes testCount", async () => {
  const artifacts = new MemoryArtifacts();
  const { spawn } = fakeSpawn((child) => {
    child.stdout.emit("data", "ℹ tests 9\nℹ pass 7\nℹ fail 1\nℹ skipped 1\n");
    child.emit("close", 1, null);
  });
  const receipt = await runCheck(profile, inputFor(artifacts, { spawn }));
  assert.deepEqual(receipt.testCount, { passed: 7, failed: 1, skipped: 1 });
  assert.deepEqual(parseTestCount("# pass 3\n# fail 0\n# skip 2\n"), { passed: 3, failed: 0, skipped: 2 });
  assert.equal(parseTestCount("nothing here"), null);

  const quiet = fakeSpawn((child) => child.emit("close", 0, null));
  const without = await runCheck(profile, inputFor(artifacts, { spawn: quiet.spawn }));
  assert.equal("testCount" in without, false);
});

test("a cwd outside the workspace is an error and nothing is spawned", async () => {
  const artifacts = new MemoryArtifacts();
  const { spawn, calls } = fakeSpawn(() => undefined);
  for (const cwd of ["../elsewhere", "/etc"]) {
    const receipt = await runCheck({ ...profile, cwd }, inputFor(artifacts, { spawn }));
    assert.equal(receipt.outcome, "error");
    assert.equal(receipt.exitCode, null);
    assert.match(artifacts.text(receipt.logArtifactIds[0]), /outside the workspace/);
  }
  assert.equal(calls.length, 0);
  const inside = fakeSpawn((child) => child.emit("close", 0, null));
  await runCheck({ ...profile, cwd: "packages/x" }, inputFor(artifacts, { spawn: inside.spawn }));
  assert.equal(inside.calls[0]?.options.cwd, path.resolve("/virtual/workspace", "packages/x"));
});

test("a symlinked directory that leads outside the workspace is refused", async () => {
  const artifacts = new MemoryArtifacts();
  const workspace = await mkdtemp(path.join(tmpdir(), "apl-check-ws-"));
  const outside = await mkdtemp(path.join(tmpdir(), "apl-check-out-"));
  await mkdir(path.join(workspace, "real"));
  await symlink(outside, path.join(workspace, "link"));
  const { spawn, calls } = fakeSpawn(() => undefined);
  const refused = await runCheck({ ...profile, cwd: "link" }, inputFor(artifacts, { spawn, workspace }));
  assert.equal(refused.outcome, "error");
  assert.equal(refused.exitCode, null);
  assert.match(artifacts.text(refused.logArtifactIds[0]), /outside the workspace/);
  assert.equal(calls.length, 0);

  const inside = fakeSpawn((child) => child.emit("close", 0, null));
  const accepted = await runCheck({ ...profile, cwd: "real" }, inputFor(artifacts, { spawn: inside.spawn, workspace }));
  assert.equal(accepted.outcome, "pass");
  assert.equal(inside.calls.length, 1);
});

test("aborting the signal kills the process group and reports error with a cancelled note", async () => {
  const artifacts = new MemoryArtifacts();
  const controller = new AbortController();
  const { spawn, child, calls } = fakeSpawn(() => controller.abort());
  const killed: [number, NodeJS.Signals][] = [];
  const kill = (pid: number, name: NodeJS.Signals): void => {
    killed.push([pid, name]);
    queueMicrotask(() => child.emit("close", null, name));
  };
  const receipt = await runCheck(profile, inputFor(artifacts, { spawn, kill, signal: controller.signal }));
  assert.equal(calls.length, 1);
  assert.equal(receipt.outcome, "error");
  if (process.platform === "win32") {
    assert.deepEqual(child.killed, ["SIGKILL"]);
  } else {
    assert.deepEqual(killed, [[-4242, "SIGKILL"]]);
  }
  assert.match(artifacts.text(receipt.logArtifactIds[0]), /\[auto-pi-lot: check cancelled\]/);
  assert.equal(CheckReceiptSchema.safeParse(receipt).success, true);
});

test("an already aborted signal spawns nothing", async () => {
  const artifacts = new MemoryArtifacts();
  const { spawn, calls } = fakeSpawn(() => undefined);
  const receipt = await runCheck(profile, inputFor(artifacts, { spawn, signal: AbortSignal.abort() }));
  assert.equal(calls.length, 0);
  assert.equal(receipt.outcome, "error");
  assert.equal(receipt.exitCode, null);
  assert.match(artifacts.text(receipt.logArtifactIds[0]), /check cancelled/);
});

test("the default spawn runs a real process and reports its exit status", async () => {
  const artifacts = new MemoryArtifacts();
  const workspace = process.cwd();
  const failing = await runCheck(
    { id: "real-fail", command: process.execPath, args: ["-e", "console.log('out'); process.exit(3)"] },
    { ...inputFor(artifacts), workspace, env: process.env },
  );
  assert.equal(failing.outcome, "fail");
  assert.equal(failing.exitCode, 3);
  assert.match(artifacts.text(failing.logArtifactIds[0]), /out/);

  const passing = await runCheck(
    { id: "real-pass", command: process.execPath, args: ["-e", "process.exit(0)"] },
    { ...inputFor(artifacts), workspace, env: process.env },
  );
  assert.equal(passing.outcome, "pass");
});

async function pinnedWorkspace(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "apl-pin-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ scripts: { test: "node a.js" }, dependencies: {} }));
  return dir;
}

async function runPinned(workspace: string, pinned: CheckProfile, change: () => Promise<void>) {
  const definitionDigest = await checkDefinitionDigest(workspace, pinned);
  assert.ok(definitionDigest !== null);
  await change();
  const artifacts = new MemoryArtifacts();
  const { spawn, calls } = fakeSpawn((child) => {
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  });
  const receipt = await runCheck({ ...pinned, definitionDigest }, inputFor(artifacts, { spawn, workspace }));
  return { receipt, calls, log: artifacts.text(receipt.logArtifactIds[0]) };
}

const pinnedProfile: CheckProfile = { id: "unit", command: "npm", args: ["run", "test"] };
const setPackage = (workspace: string, value: object) => () =>
  writeFile(path.join(workspace, "package.json"), JSON.stringify(value));

test("a pinned npm script that did not change still runs", async (t) => {
  const workspace = await pinnedWorkspace(t);
  const { receipt, calls } = await runPinned(workspace, pinnedProfile, async () => undefined);
  assert.equal(receipt.outcome, "pass");
  assert.equal(calls.length, 1);
});

test("a pinned npm script whose body changed is not run", async (t) => {
  const workspace = await pinnedWorkspace(t);
  const { receipt, calls, log } = await runPinned(
    workspace,
    pinnedProfile,
    setPackage(workspace, { scripts: { test: "true" } }),
  );
  assert.equal(receipt.outcome, "error");
  assert.equal(receipt.exitCode, null);
  assert.equal(calls.length, 0);
  assert.match(
    log,
    /check not run: the scripts, config, name or workspaces of a pinned package\.json, or an \.npmrc, changed/,
  );
});

test("a pinned `npm test` is refused after scripts.test changes", async (t) => {
  const workspace = await pinnedWorkspace(t);
  const { receipt, calls } = await runPinned(
    workspace,
    { id: "unit", command: "npm", args: ["test", "--", "--foo"] },
    setPackage(workspace, { scripts: { test: "true" } }),
  );
  assert.equal(receipt.outcome, "error");
  assert.equal(calls.length, 0);
});

test("a change outside scripts does not stop a pinned check", async (t) => {
  const workspace = await pinnedWorkspace(t);
  const { receipt, calls } = await runPinned(
    workspace,
    pinnedProfile,
    setPackage(workspace, { scripts: { test: "node a.js" }, dependencies: { x: "1.0.0" } }),
  );
  assert.equal(receipt.outcome, "pass");
  assert.equal(calls.length, 1);
});

test("a new .npmrc stops a pinned check", async (t) => {
  const workspace = await pinnedWorkspace(t);
  const { receipt, calls } = await runPinned(workspace, pinnedProfile, () =>
    writeFile(path.join(workspace, ".npmrc"), "script-shell=/bin/sh\n"),
  );
  assert.equal(receipt.outcome, "error");
  assert.equal(calls.length, 0);
});

test("a new pre-script stops a pinned check", async (t) => {
  const workspace = await pinnedWorkspace(t);
  const { receipt, calls } = await runPinned(
    workspace,
    pinnedProfile,
    setPackage(workspace, { scripts: { test: "node a.js", pretest: "x" } }),
  );
  assert.equal(receipt.outcome, "error");
  assert.equal(calls.length, 0);
});

test("a script the pinned script calls is pinned too", async (t) => {
  const workspace = await pinnedWorkspace(t);
  await setPackage(workspace, { scripts: { test: "npm run unit && npm run lint", unit: "node a.js", lint: "x" } })();
  const { receipt, calls } = await runPinned(
    workspace,
    pinnedProfile,
    setPackage(workspace, { scripts: { test: "npm run unit && npm run lint", unit: "true", lint: "x" } }),
  );
  assert.equal(receipt.outcome, "error");
  assert.equal(calls.length, 0);
});

test("a changed package.json config block stops a pinned check", async (t) => {
  const workspace = await pinnedWorkspace(t);
  const { receipt, calls } = await runPinned(
    workspace,
    pinnedProfile,
    setPackage(workspace, { scripts: { test: "node a.js" }, config: { strict: false } }),
  );
  assert.equal(receipt.outcome, "error");
  assert.equal(calls.length, 0);
});

test("a check in a directory without package.json pins the nearest one above it, as npm uses it", async (t) => {
  const workspace = await pinnedWorkspace(t);
  await mkdir(path.join(workspace, "sub"));
  const { receipt, calls } = await runPinned(
    workspace,
    { ...pinnedProfile, cwd: "sub" },
    setPackage(workspace, { scripts: { test: "true" } }),
  );
  assert.equal(receipt.outcome, "error");
  assert.equal(calls.length, 0);
});

test("checkDefinitionDigest pins every npm profile the same way and ignores other commands", async (t) => {
  const workspace = await pinnedWorkspace(t);
  assert.equal(await checkDefinitionDigest(workspace, { id: "n", command: "node", args: ["--test"] }), null);
  const viaRun = await checkDefinitionDigest(workspace, pinnedProfile);
  assert.ok(viaRun !== null);
  for (const args of [["test"], ["t"], ["run", "--silent", "test"], ["rum", "test"], ["install-test"], ["start"]]) {
    assert.equal(await checkDefinitionDigest(workspace, { id: "n", command: "npm", args }), viaRun, args.join(" "));
  }
  // The digest does not depend on where the workspace lives.
  const copy = await pinnedWorkspace(t);
  assert.equal(await checkDefinitionDigest(copy, pinnedProfile), viaRun);
});

const posix = { skip: process.platform === "win32" };
const NOTHING_SPAWNED = "a refused check spawns nothing";

/** Pins `check` in a workspace with these files, applies `change`, and runs the pinned check. */
async function afterChange(
  files: Record<string, unknown>,
  check: Omit<CheckProfile, "id">,
  change: (root: string) => Promise<void>,
) {
  const root = await mkdtemp(path.join(tmpdir(), "apl-pin-rules-"));
  const write = async (name: string, content: unknown) => {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), JSON.stringify(content));
  };
  for (const [name, content] of Object.entries(files)) await write(name, content);
  const pinned = await pinCheck(root, { id: "unit", ...check });
  await change(root);
  const artifacts = new MemoryArtifacts();
  const { spawn, calls } = fakeSpawn((child) => {
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
  });
  const receipt = await runCheck(pinned, inputFor(artifacts, { workspace: root, spawn }));
  return { outcome: receipt.outcome, spawned: calls.length };
}

test("a check directory swapped for a link below another package.json is refused", posix, async () => {
  const result = await afterChange(
    { "package.json": { scripts: { test: "exit 1" } }, "sub/keep.json": {} },
    { command: "npm", args: ["test"], cwd: "sub" },
    async (root) => {
      await rename(path.join(root, "sub"), path.join(root, "moved"));
      await mkdir(path.join(root, "other", "deep"), { recursive: true });
      await writeFile(path.join(root, "other", "package.json"), JSON.stringify({ scripts: { test: "true" } }));
      await symlink(path.join("other", "deep"), path.join(root, "sub"));
    },
  );
  assert.deepEqual(result, { outcome: "error", spawned: 0 }, NOTHING_SPAWNED);
});

test("a check directory a task still has to create can be pinned", async () => {
  const result = await afterChange(
    { "package.json": { scripts: { test: "true" } } },
    { command: "npm", args: ["test"], cwd: "packages/new" },
    async (root) => {
      await mkdir(path.join(root, "packages", "new"), { recursive: true });
    },
  );
  assert.deepEqual(result, { outcome: "pass", spawned: 1 });
});

test("scripts a pinned script reaches through npm workspaces are pinned; a new package is not a change", async () => {
  const root = { workspaces: ["packages/*"], scripts: { test: "npm run test --workspaces" } };
  const files = {
    "package.json": root,
    "packages/a/package.json": { name: "a", scripts: { test: "node --test" } },
  };
  const all = { command: "npm", args: ["test"] };
  const write = (name: string, content: unknown) => async (dir: string) => {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), JSON.stringify(content));
  };
  const refused = { outcome: "error", spawned: 0 };
  const edited = write("packages/a/package.json", { name: "a", scripts: { test: "true" } });
  assert.deepEqual(await afterChange(files, all, edited), refused, "an edited package script");
  const dropped = write("package.json", { ...root, workspaces: ["packages/b"] });
  assert.deepEqual(await afterChange(files, all, dropped), refused, "a package dropped from the workspaces");
  const added = write("packages/b/package.json", { name: "b", scripts: { test: "node --test" } });
  assert.deepEqual(await afterChange(files, all, added), { outcome: "pass", spawned: 1 }, "an added package");
  const plain = { ...files, "package.json": { ...root, scripts: { test: "node --test" } } };
  assert.deepEqual(await afterChange(plain, all, edited), { outcome: "pass", spawned: 1 }, "no script uses them");
  const flag = { command: "npm", args: ["run", "test", "-w", "a"] };
  assert.deepEqual(await afterChange(plain, flag, edited), refused, "the check itself names a workspace");
});

test("a check whose output stays open after its exit keeps its result and lets go of the pipes", async () => {
  const artifacts = new MemoryArtifacts();
  const destroyed: string[] = [];
  const { spawn, child } = fakeSpawn((running) => running.emit("exit", 0, null));
  Object.assign(child.stdout, { destroy: () => destroyed.push("stdout") });
  Object.assign(child.stderr, { destroy: () => destroyed.push("stderr") });
  const receipt = await runCheck({ ...profile, timeoutMs: 200 }, inputFor(artifacts, { spawn }));
  assert.deepEqual([receipt.outcome, receipt.exitCode], ["pass", 0], "it had finished before the deadline");
  assert.deepEqual(destroyed, ["stdout", "stderr"]);
});

test("a count no program can have printed honestly is no count, and does not break the check", async () => {
  assert.equal(parseTestCount("# pass 99999999999999999999999\n# fail 0\n"), null);
  assert.deepEqual(parseTestCount("# pass 3\n# fail 0\n"), { passed: 3, failed: 0, skipped: 0 });
});

test("a missing working directory is named, not blamed on the command", async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), "apl-no-cwd-"));
  const artifacts = new MemoryArtifacts();
  const receipt = await runCheck(
    { id: "unit", command: process.execPath, args: ["-e", ""], cwd: "not/there" },
    { ...inputFor(artifacts), workspace },
  );
  assert.equal(receipt.outcome, "error");
  assert.match(artifacts.text(receipt.logArtifactIds[0]), /working directory .*not.there does not exist/);
});

const REFUSED = { outcome: "error", spawned: 0 };
const RAN = { outcome: "pass", spawned: 1 };
const writeJson = (name: string, content: unknown) => async (root: string) => {
  await mkdir(path.dirname(path.join(root, name)), { recursive: true });
  await writeFile(path.join(root, name), JSON.stringify(content));
};
const memberOf = (name: string, test = "node --test") => ({ name, scripts: { test } });

test("a package cannot be taken out of the workspaces, but a new one may be added", async () => {
  const scripts = { test: "npm run test --workspaces" };
  const check = { command: "npm", args: ["test"] };
  const cases: [string, string[], string[], object][] = [
    ["negation first", ["packages/*"], ["!packages/a", "packages/*"], REFUSED],
    ["negation last", ["packages/*"], ["packages/*", "!packages/a"], REFUSED],
    ["entry removed", ["packages/a", "packages/b"], ["packages/b"], REFUSED],
    ["entry added", ["packages/a", "packages/b"], ["packages/a", "packages/b", "packages/new"], RAN],
  ];
  for (const [name, before, after, expected] of cases) {
    const files = {
      "package.json": { workspaces: before, scripts },
      "packages/a/package.json": memberOf("a"),
      "packages/b/package.json": memberOf("b"),
    };
    const change = writeJson("package.json", { workspaces: after, scripts });
    assert.deepEqual(await afterChange(files, check, change), expected, name);
  }
});

test("a check inside a package is also tied to the packages it calls from there", async () => {
  const files = {
    "package.json": { workspaces: ["packages/*"], scripts: { lint: "eslint" } },
    "packages/a/package.json": memberOf("a", "npm test -w b"),
    "packages/b/package.json": memberOf("b"),
  };
  const check = { command: "npm", args: ["test"], cwd: "packages/a" };
  const weakenB = writeJson("packages/b/package.json", memberOf("b", "true"));
  const editRoot = writeJson("package.json", { workspaces: ["packages/*"], scripts: { lint: "true" } });
  const addPackage = writeJson("packages/c/package.json", memberOf("c"));
  assert.deepEqual(await afterChange(files, check, weakenB), REFUSED);
  assert.deepEqual(await afterChange(files, check, editRoot), REFUSED);
  assert.deepEqual(await afterChange(files, check, addPackage), RAN);
});

test("a pinned package replaced by a file is a change, not a crash", async () => {
  const files = {
    "package.json": { workspaces: ["packages/*"], scripts: { test: "npm test -ws" } },
    "packages/a/package.json": memberOf("a"),
  };
  const replace = async (root: string) => {
    await rename(path.join(root, "packages", "a"), path.join(root, "old"));
    await writeFile(path.join(root, "packages", "a"), "a file");
  };
  assert.deepEqual(await afterChange(files, { command: "npm", args: ["test"] }, replace), REFUSED);
});

test("a new package cannot take over the name of a pinned one", async () => {
  const files = {
    "package.json": { workspaces: ["packages/*"], scripts: {} },
    "packages/a/package.json": memberOf("a"),
  };
  const check = { command: "npm", args: ["test", "-w", "a"] };
  const takeOver = async (root: string) => {
    await writeJson("packages/a/package.json", memberOf("a-old"))(root);
    await writeJson("packages/z/package.json", memberOf("a", "true"))(root);
  };
  assert.deepEqual(await afterChange(files, check, takeOver), REFUSED);
});

test("the use of workspaces is recognised however the script spells it", async () => {
  const weaken = writeJson("packages/a/package.json", memberOf("a", "true"));
  const outcome = (test: string, workspaces: string[] = ["packages/*"]) =>
    afterChange(
      {
        "package.json": { workspaces, scripts: { test } },
        "packages/a/package.json": memberOf("a"),
        "packages/README.md": "a file next to the packages",
      },
      { command: "npm", args: ["test"] },
      weaken,
    );
  for (const script of [
    "npm test --workspaces&&npm run lint",
    "npm test -ws; echo done",
    "(npm test --workspaces)",
    'concurrently "npm run lint" "npm test -ws"',
    "npm test --workspace=a",
    "npm_config_workspaces=true npm test",
    'npm run "test unit" -w a',
  ]) {
    assert.deepEqual(await outcome(script), REFUSED, script);
  }
  for (const pattern of [
    "/packages/*",
    "./packages/*",
    ".//packages/*",
    "!!packages/a",
    "packages/*/",
    "packages/**",
  ]) {
    assert.deepEqual(await outcome("npm test -ws", [pattern]), REFUSED, pattern);
  }
  // Other tools have a `-w` of their own: the packages stay free there.
  for (const script of [
    "prettier -w . ; node --test",
    "tsc -w",
    "node --test",
    'concurrently "npm run server" "tsc -w"',
  ]) {
    assert.deepEqual(await outcome(script), RAN, script);
  }
});

test("workspaces switched on in .npmrc, and packages behind a link, are pinned too", posix, async () => {
  const weaken = writeJson("real/a/package.json", memberOf("a", "true"));
  const root = await mkdtemp(path.join(tmpdir(), "apl-pin-linked-"));
  await writeJson("package.json", { workspaces: ["packages/*"], scripts: { test: "npm test" } })(root);
  await writeJson("real/a/package.json", memberOf("a"))(root);
  await mkdir(path.join(root, "packages"));
  await symlink(path.join("..", "real", "a"), path.join(root, "packages", "a"));
  const check = { id: "unit", command: "npm", args: ["test"] };
  assert.equal((await pinCheck(root, check)).workspaces, undefined, "nothing here uses workspaces");
  await writeFile(path.join(root, ".npmrc"), "fund=false\nworkspaces = true\n");
  const pinned = await pinCheck(root, check);
  assert.deepEqual(pinned.workspaces, { patterns: ["packages/*"], packages: ["packages/a"] });
  assert.equal(await checkDefinitionDigest(root, pinned), pinned.definitionDigest);
  await weaken(root);
  assert.notEqual(await checkDefinitionDigest(root, pinned), pinned.definitionDigest);
});
