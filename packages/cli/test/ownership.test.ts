import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { isIgnoredByGit } from "../src/git.js";
import { acquireLock } from "../src/lock.js";
import { createRestorePoint } from "../src/restore.js";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const cli = (cwd: string, ...args: string[]) =>
  spawnSync(process.execPath, [entry, ...args], { cwd, encoding: "utf8" });
const posix = { skip: process.platform === "win32" };
const trueCheck = { schemaVersion: 1, checks: [{ id: "unit", command: process.execPath, args: ["-e", ""] }] };

function git(cwd: string, ...args: string[]): void {
  const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
  const result = spawnSync("git", [...identity, ...args], { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}

/** A repository whose check runs `script` with node. */
async function repository(script = ""): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "apl-own-")));
  git(root, "init", "-q");
  await writeFile(join(root, ".gitignore"), ".auto-pi-lot/\nwork/\n");
  const checks = [{ id: "unit", command: process.execPath, args: ["-e", script] }];
  await writeFile(join(root, "auto-pi-lot.json"), JSON.stringify({ schemaVersion: 1, checks }));
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  return root;
}

/** Writes a one-task plan and returns the arguments of a Pi dry run of it. */
async function planned(root: string, runId: string): Promise<string[]> {
  const limits = { maxTokens: 1000, maxToolCalls: 10 };
  const nodes = [{ id: "a", role: "implementer", objective: "a", acceptanceCriteria: ["A"], checks: ["unit"], limits }];
  const plan = { schemaVersion: 1, id: "g", runId, depth: 0, revision: 1, nodes, edges: [] };
  await writeFile(join(root, "plan.json"), JSON.stringify(plan));
  return ["run", "--worker", "pi", "--dry-run", "--graph", join(root, "plan.json")];
}

test("a check holds the workspace lock and the lock of the whole checkout", async () => {
  const locks = [".auto-pi-lot/run.lock", ".git/auto-pi-lot.lock"];
  const root = await repository(
    `for (const f of ${JSON.stringify(locks)}) if (!require("fs").existsSync(f)) process.exit(1);`,
  );
  const result = cli(root, "check");
  assert.equal(result.status, 0, result.stderr);
  for (const file of locks) assert.equal(existsSync(join(root, file)), false, `${file} is released`);
});

test("a workspace inside a checkout that another process owns is refused", async () => {
  const root = await repository();
  await mkdir(join(root, "sub"));
  await writeFile(join(root, "sub", "auto-pi-lot.json"), JSON.stringify(trueCheck));
  const unlock = await acquireLock(join(root, ".git", "auto-pi-lot.lock"), root);
  const result = cli(join(root, "sub"), "check");
  await unlock();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Run lock exists at .*auto-pi-lot\.lock/);
});

test("Ctrl-C right after a lock was taken leaves no lock behind", posix, async () => {
  const root = await repository("setTimeout(() => {}, 5000)");
  const lock = join(root, ".auto-pi-lot", "run.lock");
  const child = spawn(process.execPath, [entry, "check"], { cwd: root, stdio: "ignore" });
  const ended = new Promise((resolve) => child.on("exit", (code, signal) => resolve(signal ?? code)));
  while (!existsSync(lock) && child.exitCode === null) await new Promise((resolve) => setTimeout(resolve, 1));
  child.kill("SIGINT");
  assert.equal(await ended, 1);
  assert.equal(existsSync(lock), false);
});

test("a lock creates its directory for the owner only", posix, async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "apl-own-")), "journal");
  await (await acquireLock(join(dir, ".writer.lock"), dir))();
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
});

test("a Pi run is refused in a workspace git ignores: no change there would ever be seen", async () => {
  const root = await repository();
  const workspace = join(root, "work", "app");
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, "auto-pi-lot.json"), JSON.stringify(trueCheck));
  const result = cli(workspace, ...(await planned(root, "ignored")));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ignored by git/);
});

test("a journal inside the workspace is refused, also when the path goes through a link", posix, async () => {
  const root = await repository();
  const args = await planned(root, "journal");
  const link = `${root}-link`;
  await symlink(root, link);
  assert.equal(cli(root, ...args).status, 0);
  for (const base of [root, link]) {
    const result = cli(root, ...args, "--journal", join(base, "not", "there", "yet"));
    assert.equal(result.status, 1, base);
    assert.match(result.stderr, /must be under \.auto-pi-lot/);
  }
});

test("a dry run refuses a run ID that already has a restore point, like the run would", async () => {
  const root = await repository();
  const args = await planned(root, "used");
  assert.equal(cli(root, ...args).status, 0);
  await createRestorePoint(root, "used");
  const result = cli(root, ...args);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /already has a restore point/);
});

test("a second Ctrl-C exits at once with 130 and keeps the locks for an explicit recovery", posix, async () => {
  const root = await repository();
  const limits = { maxTokens: 1000, maxToolCalls: 10 };
  const nodes = Array.from({ length: 150 }, (_, index) => ({
    id: `t${index}`,
    role: "implementer",
    objective: "x",
    acceptanceCriteria: ["Done"],
    limits,
  }));
  await writeFile(
    join(root, "plan.json"),
    JSON.stringify({ schemaVersion: 1, id: "p", runId: "twice", depth: 0, revision: 1, nodes, edges: [] }),
  );
  const child = spawn(process.execPath, [entry, "run", "--worker", "fake", "--graph", "plan.json"], {
    cwd: root,
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  let sent = 0;
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += String(chunk);
    if ((sent === 0 && stderr.includes("attempt_dispatched")) || (sent === 1 && stderr.includes("cancelling"))) {
      sent += 1;
      child.kill("SIGINT");
    }
  });
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 130, stderr.slice(-400));
  assert.ok(existsSync(join(root, ".auto-pi-lot", "journal", ".writer.lock")), "the lock stays");
  const again = cli(root, "run", "--worker", "fake", "--resume", "twice");
  assert.equal(again.status, 1);
  assert.match(again.stderr, /lock/);
});

test("a workspace git ignores is refused even when a file in it was added with --force", async () => {
  const root = await mkdtemp(join(tmpdir(), "apl-forced-"));
  await mkdir(join(root, "gen"));
  await writeFile(join(root, ".gitignore"), "gen/\n");
  await writeFile(join(root, "gen", "kept.txt"), "x\n");
  git(root, "init", "-q");
  assert.equal(await isIgnoredByGit(join(root, "gen")), true);
  git(root, "add", "-f", "gen/kept.txt");
  assert.equal(await isIgnoredByGit(join(root, "gen")), true, "new files in it are still ignored");
  assert.equal(await isIgnoredByGit(root), false);
  await mkdir(join(root, ":odd*"));
  await writeFile(join(root, ":odd*", "kept.txt"), "x\n");
  await writeFile(join(root, ".gitignore"), "gen/\n:odd*/\n");
  git(root, "add", "-f", "./:odd*/kept.txt");
  assert.equal(await isIgnoredByGit(join(root, ":odd*")), true);
  // Ignore everything, then allow some: a common style that must keep working.
  await writeFile(join(root, ".gitignore"), "/*\n!/gen/\n");
  assert.equal(await isIgnoredByGit(join(root, "gen")), false);
  assert.equal(await isIgnoredByGit(root), false);
  // The same with `*`, in the root and in the workspace's own .gitignore.
  await writeFile(join(root, ".gitignore"), "*\n!*/\n!*.txt\n");
  await writeFile(join(root, "gen", ".gitignore"), "*\n!*.txt\n");
  assert.equal(await isIgnoredByGit(join(root, "gen")), false);
  assert.equal(await isIgnoredByGit(root), false);
  // A directory that ignores everything in itself is ignored.
  await mkdir(join(root, "cache*"));
  await writeFile(join(root, "cache*", ".gitignore"), "*\n");
  assert.equal(await isIgnoredByGit(join(root, "cache*")), true);
});

// Mode 0500 does not stop root.
const unprivileged = { skip: process.platform === "win32" || process.getuid?.() === 0 };

test("a lock that cannot be created says what it is for", unprivileged, async () => {
  const directory = await mkdtemp(join(tmpdir(), "apl-readonly-"));
  await chmod(directory, 0o500);
  const file = join(directory, "auto-pi-lot.lock");
  await assert.rejects(
    acquireLock(file, directory),
    /Cannot create the lock file .*auto-pi-lot\.lock.*EACCES.*write access/s,
  );
});

test("the guarded console accepts whatever the console does", () => {
  const script = `import { guardConsole } from ${JSON.stringify(new URL("../src/terminal.ts", import.meta.url).href)};
    guardConsole();
    console.error("msg: %s", "a", new Error("kept"));
    console.error(new Error("alone"));
    console.log();
    console.log({ a: 1 });
    console.log("100%", 5);`;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /msg: a Error: kept/);
  assert.match(result.stderr, /Error: alone/);
  assert.equal(result.stdout, "\n{ a: 1 }\n100% 5\n");
});

test("a workspace whose new files git would ignore is named before the run", async () => {
  const root = await repository();
  const workspace = join(root, "scratch");
  await mkdir(workspace);
  await writeFile(join(workspace, "auto-pi-lot.json"), JSON.stringify(trueCheck));
  const args = await planned(root, "hidden");
  assert.doesNotMatch(cli(workspace, ...args).stderr, /new files/);
  // The usual way to keep an empty directory: everything in it is ignored but the file that says so.
  await writeFile(join(workspace, ".gitignore"), "*\n!.gitignore\n");
  git(root, "add", "scratch/.gitignore");
  const result = cli(workspace, ...args);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /warning: git ignores new files in .*scratch/);
});
