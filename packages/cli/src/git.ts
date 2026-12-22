import { execFile } from "node:child_process";

import { buildCheckEnv } from "@auto-pi-lot/worker";

interface GitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs git in `cwd` without a shell, under the check environment allowlist (no provider
 * credentials) plus `extraEnv`, with `core.fsmonitor` and hooks off so a repository cannot start a
 * program. `input` goes to its stdin. Never rejects: a missing git or a failing command is `ok: false`.
 */
export function git(
  cwd: string,
  args: readonly string[],
  extraEnv: NodeJS.ProcessEnv = {},
  input = "",
): Promise<GitResult> {
  return new Promise((resolve) => {
    const options = {
      cwd,
      encoding: "utf8" as const,
      maxBuffer: 256 * 1024 * 1024, // A file list of a very large repository.
      env: { ...buildCheckEnv(process.env), ...extraEnv },
    };
    const config = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
    const child = execFile("git", [...config, ...args], options, (error, stdout, stderr) => {
      // Without a message of its own (git is missing, too much output) the error says why.
      resolve({ ok: error === null, stdout, stderr: error !== null && stderr.trim() === "" ? error.message : stderr });
    });
    child.stdin?.on("error", () => undefined); // git may exit without reading; its status says why
    child.stdin?.end(input);
  });
}

/** Whether `dir` is inside a git working tree. */
export async function isGitWorkTree(dir: string): Promise<boolean> {
  const result = await git(dir, ["rev-parse", "--is-inside-work-tree"]);
  return result.ok && result.stdout.trim() === "true";
}

/** Whether git ignores `dir` itself: new files in it are then invisible to `git ls-files`. */
export async function isIgnoredByGit(dir: string): Promise<boolean> {
  if ((await git(dir, ["check-ignore", "--quiet", "."])).ok) return true;
  // One file in it added with `--force` makes git answer no, although every new file is ignored. So ask
  // again without the index and from the root. Without a slash at the end only the patterns above `dir`
  // count: a `.gitignore` in `dir` that allows some files does not make it ignored.
  const place = await git(dir, ["rev-parse", "--show-toplevel", "--show-prefix"]);
  const [root = "", prefix = ""] = place.stdout.split("\n");
  if (prefix === "") return false;
  return (await git(root, ["check-ignore", "--no-index", "--quiet", "--", `./${prefix.replace(/\/$/, "")}`])).ok;
}

/** Whether git would ignore an ordinary new file in `dir`, whatever is tracked there already. */
export async function ignoresNewFiles(dir: string): Promise<boolean> {
  return (await git(dir, ["check-ignore", "--no-index", "--quiet", "--", "./auto-pi-lot-new-file"])).ok;
}
