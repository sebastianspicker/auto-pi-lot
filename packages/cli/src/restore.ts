import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { lstat, readdir, unlink } from "node:fs/promises";
import { join, relative } from "node:path";

import { encodeRunId } from "@auto-pi-lot/host";

import { git } from "./git.js";
import { RUNTIME_DIR } from "./paths.js";

/** A snapshot of the repository's working tree taken before a Pi run edits it. */
export interface RestorePoint {
  /** Where the snapshot commit is kept, so `git gc` keeps it. */
  readonly ref: string;
  readonly commit: string;
  /** The repository's top-level directory: restore commands run there. */
  readonly root: string;
  /** Whether the tree differed from HEAD (uncommitted changes or untracked files). */
  readonly dirty: boolean;
  /** Nested repositories inside the workspace: only their commit is recorded, not their files. */
  readonly unsaved: readonly string[];
}

/**
 * The ref of a run's restore point; dots are escaped so a run ID can never form `..` or `.lock`.
 * Escaping can push the name past the 255-byte limit of one ref component; such a name is
 * shortened the way `encodeRunId` shortens a long file name.
 */
export function restoreRefFor(runId: string): string {
  const name = encodeRunId(runId).replaceAll(".", "%2e");
  const fitted =
    name.length <= 255
      ? name
      : `${name.slice(0, 200)}%%${createHash("sha256").update(runId).digest("hex").slice(0, 16)}`;
  return `refs/auto-pi-lot/restore/${fitted}`;
}

/** `value` as one word of a POSIX shell. */
export function shellWord(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The message printed after a restore point is taken; the command is limited to the workspace's own
 * path. `--overlay` matters: without it git deletes every file that was staged after the snapshot.
 * So does `--no-recurse-submodules`: with `submodule.recurse` set, git would reset their files.
 */
export function restoreHint(point: RestorePoint, workspace: string): string {
  const pathspec = relative(point.root, workspace) || ".";
  return `Restore point ${point.ref} (${point.commit.slice(0, 12)}). To bring ${pathspec === "." ? "the repository" : pathspec} back to it, run: git --literal-pathspecs -C ${shellWord(point.root)} restore --source=${point.ref} --overlay --no-recurse-submodules --worktree -- ${shellWord(pathspec)}  (gitignored files are not included in the restore point; files the run creates stay, unless one is in the way of a restored file; edits made in that path after the run started are overwritten too)`;
}

let activeIndex: string | null = null;

/** Deletes the temporary index of a restore point still being built; synchronous, for the forced-exit path. */
export function removeActiveRestoreIndex(): void {
  if (activeIndex === null) return;
  try {
    unlinkSync(activeIndex);
  } catch {
    // Already gone.
  }
}

const IDENTITY = {
  GIT_AUTHOR_NAME: "auto-pi-lot",
  GIT_AUTHOR_EMAIL: "auto-pi-lot@localhost",
  GIT_COMMITTER_NAME: "auto-pi-lot",
  GIT_COMMITTER_EMAIL: "auto-pi-lot@localhost",
};

/** Runtime state (locks, journals, evidence, transcripts) at any depth is never part of a snapshot. */
const RUNTIME_FILES = `**/${RUNTIME_DIR}/**`;

async function required(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = {},
  input = "",
): Promise<string> {
  const result = await git(cwd, args, env, input);
  if (!result.ok) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

/**
 * Removes a restore point whose run never started, so the plan can run again under the same id.
 * Git deletes the ref only while it still points at `point.commit`.
 */
export async function discardRestorePoint(point: RestorePoint): Promise<void> {
  await required(point.root, ["update-ref", "-d", point.ref, point.commit]);
}

/** Why `runId` cannot get a new restore point: it has one already. Null when it is free. */
export async function usedRestorePoint(workspace: string, runId: string): Promise<string | null> {
  const ref = restoreRefFor(runId);
  const existing = await git(workspace, ["rev-parse", "--verify", "--quiet", ref]);
  if (!existing.ok) return null;
  return `Run ${runId} already has a restore point at ${ref} (${existing.stdout.trim().slice(0, 12)}). Start a new run with --run-id <new id>; delete the old point with "git update-ref -d ${ref}" only if you no longer need it.`;
}

const INDEX_PREFIX = "auto-pi-lot-restore-index-";

/** Removes temporary indexes this tool left behind (and git's `.lock` beside them) whose process is gone. */
async function removeStaleIndexes(gitDir: string): Promise<void> {
  for (const name of await readdir(gitDir)) {
    const pid = /^auto-pi-lot-restore-index-(\d+)(?:\.lock)?$/.exec(name)?.[1];
    if (pid === undefined) continue;
    try {
      process.kill(Number(pid), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") await unlink(join(gitDir, name)).catch(() => undefined);
    }
  }
}

/** What `git ls-files` prints for `args`, one entry per file. */
async function listFiles(root: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<string[]> {
  const listed = await git(root, ["ls-files", "-z", ...args], env);
  if (!listed.ok) throw new Error(`git ls-files failed: ${listed.stderr.trim()}`);
  return listed.stdout.split("\0").filter((path) => path !== "");
}

const typeOnDisk = (path: string) => lstat(path).catch(() => null);

/** Whether `path` is a file or link of its own below `root`, not something seen through a linked directory. */
async function isFileOnDisk(root: string, path: string): Promise<boolean> {
  let current = root;
  for (const directory of path.split("/").slice(0, -1)) {
    current = join(current, directory);
    if (!(await typeOnDisk(current))?.isDirectory()) return false;
  }
  const entry = await typeOnDisk(join(root, path));
  return entry !== null && (entry.isFile() || entry.isSymbolicLink());
}

/**
 * Fills the index named by `env` with the files on disk; returns the tree of HEAD it started from,
 * without runtime state, or null without a HEAD. `git add --all` does most of it. It needs help with
 * ignored files that are in the real index (added with `--force`) and with files that are absent on
 * purpose (sparse checkout). What else is staged does not matter, only what is on disk.
 */
async function recordFiles(root: string, head: string | null, env: NodeJS.ProcessEnv): Promise<string | null> {
  const updateIndex = async (option: readonly string[], paths: readonly string[]) => {
    if (paths.length === 0) return;
    await required(root, ["update-index", ...option, "-z", "--stdin"], env, `${paths.join("\0")}\0`);
  };
  // Start from HEAD so tracked files that also match an ignore pattern stay in the snapshot.
  if (head !== null) await required(root, ["read-tree", head], env);
  await updateIndex(["--force-remove"], await listFiles(root, ["--", `:(glob)${RUNTIME_FILES}`], env));
  const base = head === null ? null : await required(root, ["write-tree"], env);

  // Staged with `--force` although ignored. Before `git add --all`, which then sees the directories they are in.
  const forced = new Set<string>();
  for (const entry of await listFiles(root, ["--cached", "--ignored", "--exclude-standard", "--stage"])) {
    const separator = entry.indexOf("\t");
    const [mode, path] = [entry.slice(0, 6), entry.slice(separator + 1)];
    if (path.split("/").includes(RUNTIME_DIR)) continue;
    const repository = mode === "160000" && (await typeOnDisk(join(root, path, ".git"))) !== null;
    if (repository || (await isFileOnDisk(root, path))) forced.add(path);
  }
  await updateIndex(["--add", "--replace"], [...forced]);

  const known = new Set(await listFiles(root, [], env));
  const absent: string[] = [];
  for (const entry of await listFiles(root, ["-t"])) {
    const path = entry.slice(2);
    if (entry.startsWith("S ") && known.has(path) && (await typeOnDisk(join(root, path))) === null) absent.push(path);
  }
  await updateIndex(["--skip-worktree"], absent);
  const sparse = (await git(root, ["config", "--type=bool", "core.sparseCheckout"])).stdout.trim() === "true";
  const added = await git(
    root,
    ["add", "--all", ...(sparse ? ["--sparse"] : []), "--", ".", `:(exclude,glob)${RUNTIME_FILES}`],
    { ...env, LC_ALL: "C" }, // The message is compared below.
  );
  if (!added.ok) {
    const hint = added.stderr.includes("does not have a commit checked out")
      ? "The repository contains a nested repository without a commit, which git cannot record. Commit in it, or add it to .gitignore. "
      : "";
    throw new Error(`${hint}git add failed: ${added.stderr.trim()}`);
  }
  return base;
}

/** Gitlinks of `commit` inside `workspace`, relative to the repository root. */
async function nestedRepositories(root: string, commit: string, workspace: string): Promise<string[]> {
  const inside = relative(root, workspace);
  const listed = await git(root, ["ls-tree", "-r", "-z", commit, ...(inside === "" ? [] : ["--", inside])]);
  return listed.stdout
    .split("\0")
    .flatMap((entry) => (entry.startsWith("160000 ") ? [entry.split("\t")[1] ?? ""] : []));
}

/**
 * Records the files of the repository containing `workspace` (tracked files as they are now,
 * plus untracked files that are not ignored, but not `.auto-pi-lot/`) as a commit whose parent is
 * HEAD, under `restoreRefFor(runId)`. Nested repositories and submodules are recorded as their
 * commit, not their files; `unsaved` names them.
 * It goes through a temporary index inside the git directory, so HEAD, the real index and the
 * working tree are left alone and no hook runs. It never restores anything itself.
 */
export async function createRestorePoint(workspace: string, runId: string): Promise<RestorePoint> {
  const root = await required(workspace, ["rev-parse", "--show-toplevel"]);
  const gitDir = await required(root, ["rev-parse", "--absolute-git-dir"]);
  const headResult = await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const head = headResult.ok ? headResult.stdout.trim() : null;
  const ref = restoreRefFor(runId);
  // A run id reused after its journal was removed must not replace the snapshot taken before that run's edits.
  const used = await usedRestorePoint(root, runId);
  if (used !== null) throw new Error(used);
  await removeStaleIndexes(gitDir);
  const index = join(gitDir, `${INDEX_PREFIX}${process.pid}`);
  activeIndex = index;
  try {
    const env = { GIT_INDEX_FILE: index };
    const base = await recordFiles(root, head, env);
    const tree = await required(root, ["write-tree"], env);
    const commit = await required(
      root,
      ["commit-tree", tree, ...(head === null ? [] : ["-p", head]), "-m", `auto-pi-lot restore point for run ${runId}`],
      IDENTITY,
    );
    // The empty old value makes git refuse if the ref appeared since the check above.
    await required(root, ["update-ref", ref, commit, ""]);
    return { ref, commit, root, dirty: tree !== base, unsaved: await nestedRepositories(root, commit, workspace) };
  } finally {
    activeIndex = null;
    await unlink(index).catch(() => undefined); // Absent when git failed before writing it.
  }
}
