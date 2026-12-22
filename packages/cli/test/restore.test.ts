import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  createRestorePoint,
  discardRestorePoint,
  removeActiveRestoreIndex,
  restoreHint,
  restoreRefFor,
} from "../src/restore.js";

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

async function repository(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "apl-restore-")));
  git(root, "init", "-q");
  git(root, "config", "user.email", "t@example.invalid");
  git(root, "config", "user.name", "t");
  await writeFile(join(root, ".gitignore"), "ignored.txt\n.auto-pi-lot/\n");
  await writeFile(join(root, "tracked.txt"), "committed\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  return root;
}

test("a restore point snapshots tracked changes and untracked files without touching HEAD, index or tree", async (t) => {
  const root = await repository();
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "tracked.txt"), "edited, not committed\n");
  await writeFile(join(root, "new.txt"), "untracked\n");
  await writeFile(join(root, "ignored.txt"), "ignored\n");
  await mkdir(join(root, ".auto-pi-lot"));
  const head = git(root, "rev-parse", "HEAD");
  const status = git(root, "status", "--porcelain");

  const point = await createRestorePoint(root, "run 1..x");
  assert.equal(point.ref, restoreRefFor("run 1..x"));
  assert.match(point.ref, /^refs\/auto-pi-lot\/restore\/run%201%2e%2ex$/);
  assert.equal(point.dirty, true);
  assert.equal(git(root, "rev-parse", point.ref), point.commit);
  assert.equal(git(root, "rev-parse", `${point.commit}^`), head);
  assert.equal(git(root, "show", `${point.commit}:tracked.txt`), "edited, not committed");
  assert.equal(git(root, "show", `${point.commit}:new.txt`), "untracked");
  assert.equal(spawnSync("git", ["cat-file", "-e", `${point.commit}:ignored.txt`], { cwd: root }).status, 128);

  assert.equal(git(root, "rev-parse", "HEAD"), head, "HEAD unchanged");
  assert.equal(git(root, "status", "--porcelain"), status, "index and working tree unchanged");
  assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "edited, not committed\n");
});

test("a clean tree gives a restore point that is not dirty, and a subdirectory workspace snapshots the repository", async (t) => {
  const root = await repository();
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "sub"));
  await writeFile(join(root, "sub", "a.txt"), "a\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "sub");
  const point = await createRestorePoint(join(root, "sub"), "clean");
  assert.equal(point.dirty, false);
  assert.equal(point.root, root);
  assert.equal(git(root, "show", `${point.commit}:tracked.txt`), "committed");
});

test("a repository without commits still gets a restore point", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "apl-restore-unborn-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, "init", "-q");
  await writeFile(join(root, "first.txt"), "first\n");
  const point = await createRestorePoint(root, "unborn");
  assert.equal(point.dirty, true);
  assert.equal(git(root, "show", `${point.commit}:first.txt`), "first");
});

test("the runtime directory never enters a restore point, even when .gitignore does not list it", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "apl-restore-runtime-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  git(root, "init", "-q");
  git(root, "config", "user.email", "t@example.invalid");
  git(root, "config", "user.name", "t");
  await writeFile(join(root, "a.txt"), "a\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  for (const dir of [join(root, ".auto-pi-lot"), join(root, "sub", ".auto-pi-lot")]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "run.lock"), "owner\n");
  }
  const point = await createRestorePoint(root, "runtime");
  assert.equal(point.dirty, false, "only runtime state differs from HEAD");
  assert.equal(git(root, "ls-tree", "-r", "--name-only", point.commit), "a.txt");
});

test("long run ids get a restore point whose ref name fits", async (t) => {
  const root = await repository();
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const runId of [`Übungsblätter-${"Ä".repeat(40)}`, `run${".".repeat(120)}`]) {
    const point = await createRestorePoint(root, runId);
    assert.equal(git(root, "rev-parse", point.ref), point.commit);
    assert.ok(point.ref.slice("refs/auto-pi-lot/restore/".length).length <= 255);
  }
});

test("a second restore point for the same run id is refused and the first snapshot is kept", async (t) => {
  const root = await repository();
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "tracked.txt"), "before the run\n");
  const first = await createRestorePoint(root, "same-run");
  await writeFile(join(root, "tracked.txt"), "edited by the run\n");
  await assert.rejects(createRestorePoint(root, "same-run"), /already has a restore point.*--run-id/);
  assert.equal(git(root, "rev-parse", first.ref), first.commit, "the first snapshot is still referenced");
  assert.equal(git(root, "show", `${first.ref}:tracked.txt`), "before the run");
  const leftovers = (await readdir(git(root, "rev-parse", "--absolute-git-dir"))).filter((name) =>
    name.startsWith("auto-pi-lot-restore-index-"),
  );
  assert.deepEqual(leftovers, [], "no temporary restore index is left behind");
});

test("discarding a restore point removes only its own ref, so the run id can be used again", async (t) => {
  const root = await repository();
  t.after(() => rm(root, { recursive: true, force: true }));
  const unused = await createRestorePoint(root, "never-started");
  await discardRestorePoint(unused);
  assert.equal(spawnSync("git", ["rev-parse", "--verify", "--quiet", unused.ref], { cwd: root }).status, 1);
  const again = await createRestorePoint(root, "never-started");
  assert.equal(git(root, "rev-parse", again.ref), again.commit);

  await writeFile(join(root, "tracked.txt"), "changed\n");
  const other = await createRestorePoint(root, "other-run");
  // A ref that no longer points at the snapshot this process made is left alone.
  await assert.rejects(discardRestorePoint({ ...other, commit: again.commit }));
  assert.equal(git(root, "rev-parse", other.ref), other.commit);
});

test("removing the active restore index is a no-op once the restore point is finished", async (t) => {
  const root = await repository();
  t.after(() => rm(root, { recursive: true, force: true }));
  removeActiveRestoreIndex();
  const point = await createRestorePoint(root, "finished");
  removeActiveRestoreIndex();
  assert.equal(git(root, "rev-parse", point.ref), point.commit);
});

test("the restore hint limits the pathspec to the workspace inside the repository", () => {
  const point = { ref: "refs/auto-pi-lot/restore/r", commit: "a".repeat(40), root: "/repo", dirty: false, unsaved: [] };
  const sub = restoreHint(point, "/repo/sub");
  assert.match(
    sub,
    /git --literal-pathspecs -C \/repo restore --source=refs\/auto-pi-lot\/restore\/r --overlay --no-recurse-submodules --worktree -- sub /,
  );
  assert.match(sub, /files the run creates stay, unless one is in the way of a restored file/);
  assert.match(sub, /edits made in that path after the run started are overwritten too/);
  assert.match(restoreHint(point, "/repo"), /--worktree -- \. /);
  assert.match(sub, /gitignored files are not included/);
});

/** Runs the command the hint prints the way an operator does: pasted into a shell. */
function pasteHint(hint: string) {
  const command = / run: (.*?) {2}\(/.exec(hint)?.[1];
  assert.ok(command !== undefined, hint);
  return spawnSync("/bin/sh", ["-c", command], { encoding: "utf8" });
}
const posix = { skip: process.platform === "win32" };

test("the printed command restores edits and keeps files created and staged since", posix, async () => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "apl-restore-paste-")));
  const root = join(parent, "it's my $(echo proj)");
  await mkdir(root);
  git(root, "init", "-q");
  git(root, "config", "user.email", "t@example.invalid");
  git(root, "config", "user.name", "t");
  await writeFile(join(root, "tracked.txt"), "before\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  const point = await createRestorePoint(root, "paste");
  await writeFile(join(root, "tracked.txt"), "edited\n");
  await writeFile(join(root, "created.txt"), "new work\n");
  await mkdir(join(root, ".auto-pi-lot"));
  await writeFile(join(root, ".auto-pi-lot", "journal"), "events\n");
  git(root, "add", "-A");
  const result = pasteHint(restoreHint(point, root));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(join(root, "tracked.txt"), "utf8"), "before\n");
  assert.equal(await readFile(join(root, "created.txt"), "utf8"), "new work\n");
  assert.equal(await readFile(join(root, ".auto-pi-lot", "journal"), "utf8"), "events\n");
});

test("a file added with --force although it is ignored is in the snapshot as it is on disk", async () => {
  const root = await repository();
  await writeFile(join(root, "ignored.txt"), "staged\n");
  git(root, "add", "-f", "ignored.txt");
  await writeFile(join(root, "ignored.txt"), "newer than the index\n");
  // In the index but not on disk, as after staging a file and deleting it.
  git(root, "update-index", "--add", "--cacheinfo", `100644,${git(root, "rev-parse", "HEAD:tracked.txt")},gone.txt`);
  const status = git(root, "status", "--porcelain");
  const point = await createRestorePoint(root, "forced");
  assert.equal(point.dirty, true);
  assert.equal(git(root, "show", `${point.commit}:ignored.txt`), "newer than the index");
  assert.equal(git(root, "ls-tree", "--name-only", point.commit), ".gitignore\nignored.txt\ntracked.txt");
  assert.equal(git(root, "status", "--porcelain"), status, "the real index is unchanged");
});

test("nested repositories are named as not saved, and one without a commit is explained", async () => {
  const root = await repository();
  assert.deepEqual((await createRestorePoint(root, "none")).unsaved, []);
  const nested = join(root, "vendor", "lib");
  await mkdir(nested, { recursive: true });
  git(nested, "init", "-q");
  await writeFile(join(nested, "a.txt"), "a\n");
  await assert.rejects(createRestorePoint(root, "blocked"), /nested repository without a commit.*vendor\/lib/s);
  git(nested, "add", "-A");
  git(nested, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "nested");
  assert.deepEqual((await createRestorePoint(root, "nested")).unsaved, ["vendor/lib"]);
  await mkdir(join(root, "sub"));
  assert.deepEqual((await createRestorePoint(join(root, "sub"), "elsewhere")).unsaved, []);
});

test("no hook of the repository runs while a restore point is made", posix, async () => {
  const root = await repository();
  const marker = join(root, ".git", "hook-ran");
  await mkdir(join(root, ".git", "hooks"), { recursive: true });
  for (const hook of ["reference-transaction", "post-index-change"]) {
    const file = join(root, ".git", "hooks", hook);
    await writeFile(file, `#!/bin/sh\necho ${hook} >> '${marker}'\n`);
    await chmod(file, 0o755);
  }
  await createRestorePoint(root, "hooks");
  await assert.rejects(readFile(marker), { code: "ENOENT" });
});

test("a temporary index of a dead process is removed, one of a live process is not", async () => {
  const root = await repository();
  const stale = `auto-pi-lot-restore-index-${spawnSync(process.execPath, ["-e", ""]).pid}`;
  const live = `auto-pi-lot-restore-index-${process.ppid}`;
  for (const name of [stale, `${stale}.lock`, live]) await writeFile(join(root, ".git", name), "");
  await createRestorePoint(root, "cleanup");
  const left = (await readdir(join(root, ".git"))).filter((name) => name.startsWith("auto-pi-lot-restore-index-"));
  assert.deepEqual(left, [live]);
});

test("a forced exit removes the temporary index of a restore point still being built", {
  ...posix,
  timeout: 20_000,
}, async () => {
  const root = await repository();
  // A stand-in git that takes its time over `add`, so the index exists while the point is unfinished.
  const real = spawnSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const bin = await mkdtemp(join(tmpdir(), "apl-slow-git-"));
  const script = `#!/bin/sh\ncase " $* " in *" add "*) sleep 1;; esac\nexec ${real} "$@"\n`;
  await writeFile(join(bin, "git"), script, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  try {
    const building = createRestorePoint(root, "interrupted");
    const index = join(root, ".git", `auto-pi-lot-restore-index-${process.pid}`);
    while (!existsSync(index)) await new Promise((resolve) => setTimeout(resolve, 5));
    removeActiveRestoreIndex();
    assert.equal(existsSync(index), false);
    await building.catch(() => undefined);
  } finally {
    process.env.PATH = before;
  }
});

/** Writes `files` below `root`, creating directories. */
async function put(root: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content);
  }
}
function commitAll(root: string): void {
  git(root, "add", "-A");
  git(root, "commit", "-qm", "more");
}
const contentOf = (root: string, name: string) => readFile(join(root, name), "utf8");

test(
  "in a sparse checkout, files outside the selected directories are saved when they are on disk",
  posix,
  async () => {
    const root = await repository();
    await put(root, { "in/x.txt": "x\n", "out/y.txt": "y\n", "out/absent.txt": "z\n" });
    commitAll(root);
    git(root, "sparse-checkout", "set", "--cone", "in");
    await put(root, { "out/y.txt": "my edit\n", "out/new.txt": "my file\n" });
    const status = git(root, "status", "--porcelain");
    const point = await createRestorePoint(root, "sparse");
    assert.equal(point.dirty, true);
    assert.equal(git(root, "show", `${point.commit}:out/y.txt`), "my edit");
    assert.equal(git(root, "show", `${point.commit}:out/new.txt`), "my file");
    assert.equal(
      git(root, "show", `${point.commit}:out/absent.txt`),
      "z",
      "a file that is not checked out is no deletion",
    );
    assert.equal(git(root, "status", "--porcelain"), status);
    await put(root, { "out/y.txt": "edited by the run\n" });
    const result = pasteHint(restoreHint(point, root));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await contentOf(root, "out/y.txt"), "my edit\n");
  },
);

test("the printed command leaves work inside submodules alone", posix, async () => {
  const library = await repository();
  const root = await repository();
  git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib");
  commitAll(root);
  git(root, "config", "submodule.recurse", "true");
  await put(root, { "lib/tracked.txt": "my uncommitted work\n" });
  const point = await createRestorePoint(root, "submodule");
  const result = pasteHint(restoreHint(point, root));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await contentOf(root, "lib/tracked.txt"), "my uncommitted work\n");
});

test("the printed command takes the workspace path literally", posix, async () => {
  for (const name of ["s*", ":x"]) {
    const root = await repository();
    await put(root, { [`${name}/a.txt`]: "before\n", "s1/b.txt": "before\n" });
    git(root, "--literal-pathspecs", "add", "--", name, "s1");
    git(root, "commit", "-qm", "names");
    const point = await createRestorePoint(join(root, name), "literal");
    await put(root, { [`${name}/a.txt`]: "after\n", "s1/b.txt": "after\n" });
    const result = pasteHint(restoreHint(point, join(root, name)));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await contentOf(root, `${name}/a.txt`), "before\n");
    assert.equal(await contentOf(root, "s1/b.txt"), "after\n", "a directory next to the workspace is not touched");
  }
});

test("a restore point records the files on disk, whatever is staged", posix, async () => {
  const cases: Record<string, { act: (root: string) => Promise<unknown>; expected: string[] }> = {
    "a file replaced by a directory, staged": {
      act: async (root) => {
        await rename(join(root, "conf"), join(root, "conf.old"));
        await put(root, { "conf/a.txt": "a\n" });
        git(root, "add", "-A");
      },
      expected: ["conf.old", "conf/a.txt", "dir/x.txt"],
    },
    "a directory replaced by a file, staged": {
      act: async (root) => {
        await rename(join(root, "dir"), join(root, "moved"));
        await put(root, { dir: "now a file\n" });
        git(root, "add", "-A");
      },
      expected: ["conf", "dir", "moved/x.txt"],
    },
    "a staged directory replaced by a link": {
      act: async (root) => {
        await put(root, { "new/a.txt": "a\n" });
        git(root, "add", "-A");
        await rename(join(root, "new"), join(root, "real"));
        await symlink("real", join(root, "new"));
      },
      expected: ["conf", "dir/x.txt", "new", "real/a.txt"],
    },
    "a staged file replaced by a directory": {
      act: async (root) => {
        await put(root, { fresh: "file\n" });
        git(root, "add", "-A");
        await rename(join(root, "fresh"), join(root, "fresh.old"));
        await put(root, { "fresh/a.txt": "a\n" });
      },
      expected: ["conf", "dir/x.txt", "fresh.old", "fresh/a.txt"],
    },
    "an ignored file staged with --force, then replaced by a directory": {
      act: async (root) => {
        await put(root, { "ignored.txt": "file\n" });
        git(root, "add", "-f", "ignored.txt");
        await rename(join(root, "ignored.txt"), join(root, "kept.txt"));
        await put(root, { "ignored.txt/a.txt": "a\n" });
      },
      expected: ["conf", "dir/x.txt", "kept.txt"],
    },
    "an ignored file announced with --intent-to-add": {
      act: async (root) => {
        await put(root, { "ignored.txt": "file\n" });
        git(root, "add", "-N", "-f", "ignored.txt");
      },
      expected: ["conf", "dir/x.txt", "ignored.txt"],
    },
  };
  for (const [name, { act, expected }] of Object.entries(cases)) {
    const root = await repository();
    await put(root, { conf: "c\n", "dir/x.txt": "x\n" });
    commitAll(root);
    await act(root);
    const status = git(root, "status", "--porcelain");
    const point = await createRestorePoint(root, "staged");
    const recorded = git(root, "ls-tree", "-r", "--name-only", point.commit).split("\n");
    assert.deepEqual(
      recorded.filter((file) => file !== ".gitignore" && file !== "tracked.txt"),
      expected,
      name,
    );
    assert.equal(git(root, "status", "--porcelain"), status, `${name}: the real index is unchanged`);
  }
});

test("runtime state somebody committed is neither recorded nor reported as a change", async () => {
  const root = await repository();
  await put(root, { ".auto-pi-lot/journal/run-a.jsonl": "one\n" });
  git(root, "add", "-f", ".auto-pi-lot");
  git(root, "commit", "-qm", "journal by mistake");
  const point = await createRestorePoint(root, "committed-journal");
  assert.equal(point.dirty, false);
  assert.equal(git(root, "ls-tree", "-r", "--name-only", point.commit), ".gitignore\ntracked.txt");
});

test("a nested repository without a commit is explained in any language git speaks", posix, async () => {
  const root = await repository();
  // A stand-in git whose message for a failed `add` is translated unless it is asked for the plain one.
  const real = spawnSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const bin = await mkdtemp(join(tmpdir(), "apl-german-git-"));
  const message = `if [ "$LC_ALL" = C ]; then echo "error: 'n/' does not have a commit checked out"; else echo "Fehler: 'n/' hat keinen Commit"; fi >&2; exit 128`;
  const script = `#!/bin/sh\ncase " $* " in *" add "*) ${message};; esac\nexec ${real} "$@"\n`;
  await writeFile(join(bin, "git"), script, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  try {
    await assert.rejects(createRestorePoint(root, "german"), /nested repository without a commit/);
  } finally {
    process.env.PATH = before;
  }
});

test("a directory that became a repository of its own is recorded or named", posix, async () => {
  const root = await repository();
  await put(root, { "v/ignored.txt": "k\n" });
  git(root, "add", "-f", "v/ignored.txt");
  await put(root, { "v/main.ts": "mine\n" });
  git(join(root, "v"), "init", "-q");
  git(
    join(root, "v"),
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.invalid",
    "commit",
    "-qm",
    "n",
    "--allow-empty",
  );
  const point = await createRestorePoint(root, "own-repository");
  const recorded = git(root, "ls-tree", "-r", "--name-only", point.commit).split("\n");
  assert.ok(recorded.includes("v/main.ts") || point.unsaved.includes("v"), recorded.join(", "));
  assert.ok(recorded.includes("v/ignored.txt") || point.unsaved.includes("v"), recorded.join(", "));
});

test("a submodule added in an ignored directory is recorded and named", async () => {
  const library = await repository();
  const root = await repository();
  await writeFile(join(root, ".gitignore"), "vendor/\n");
  git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "-f", library, "vendor/lib");
  assert.deepEqual((await createRestorePoint(root, "ignored-submodule")).unsaved, ["vendor/lib"]);
});
