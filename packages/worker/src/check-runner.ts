import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { glob, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import {
  type ArtifactStore,
  type CheckOutcome,
  type CheckProfile,
  type CheckReceipt,
  CheckReceiptSchema,
  DEFAULT_CHECK_TIMEOUT_MS,
  digest,
  identifyEvidence,
  type PinnedCheckProfile,
  parseDto,
  type TestCount,
} from "@auto-pi-lot/core";

/** The only environment variables a check inherits; see {@link CHECK_ENV_ALLOWLIST}. */
export const CHECK_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "USER",
  "LOGNAME",
  "SHELL",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
  "APPDATA",
  "LOCALAPPDATA",
];

const FIXED_CHECK_ENV: Readonly<Record<string, string>> = { CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" };

const DEFAULT_MAX_LOG_BYTES = 262_144;

/** How long after an exit or a kill the runner waits for the output streams to close. */
const CLOSE_GRACE_MS = 1000;

interface StreamLike {
  destroy?(): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

/** The part of a child process the runner uses. `ChildProcess` satisfies it. */
export interface ChildLike {
  readonly pid?: number | undefined;
  readonly stdout: StreamLike | null;
  readonly stderr: StreamLike | null;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit" | "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export interface SpawnOptionsLike {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly shell: false;
  readonly detached: boolean;
  readonly windowsHide: boolean;
  readonly stdio: ["ignore", "pipe", "pipe"];
}

/** A structural subset of `child_process.spawn`. */
export type SpawnLike = (command: string, args: readonly string[], options: SpawnOptionsLike) => ChildLike;

const defaultSpawn: SpawnLike = (command, args, options) => spawn(command, [...args], options);

export interface RunCheckInput {
  readonly workspace: string;
  readonly runId: string;
  readonly attemptId: string;
  /** The fingerprint of the tree the check runs against. */
  readonly sourceDigest: string;
  readonly artifacts: ArtifactStore;
  readonly spawn?: SpawnLike;
  /** Signals a process group (negative pid) or a process. Default: `process.kill`. */
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  readonly clock?: () => Date;
  readonly maxLogBytes?: number;
  /** The environment the allowlist is applied to. Default: `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Aborting kills the process group; the receipt then has outcome `error` and a cancelled note. */
  readonly signal?: AbortSignal;
}

/**
 * The environment a check runs with: the allowlisted keys of `source` plus fixed CI settings.
 * Provider credentials and every other variable of the harness process never reach a repository
 * command.
 */
export function buildCheckEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHECK_ENV_ALLOWLIST) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...FIXED_CHECK_ENV };
}

const CANCELLED_NOTE = "[auto-pi-lot: check cancelled]";

/**
 * The lexical check again over resolved paths, so a symbolic link inside the workspace cannot
 * point a check elsewhere. A path that does not exist cannot be resolved; it passes here and the
 * spawn fails on its own.
 */
async function reallyInside(workspace: string, candidate: string): Promise<boolean> {
  let realWorkspace: string;
  let realCandidate: string;
  try {
    realWorkspace = await realpath(workspace);
    realCandidate = await realpath(candidate);
  } catch {
    return true;
  }
  return isInsideRoot(realWorkspace, realCandidate, true);
}

/** Lexical containment of `candidate` under `root`; `allowRoot` says whether `root` itself counts as inside. */
export function isInsideRoot(root: string, candidate: string, allowRoot: boolean): boolean {
  const relative = path.relative(root, candidate);
  if (relative === "") return allowRoot;
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function lastCount(text: string, pattern: RegExp): number | null {
  let found: number | null = null;
  for (const match of text.matchAll(pattern)) found = Number(match[1]);
  return found;
}

/** Reads a node:test (`ℹ pass 3`) or TAP (`# pass 3`) summary from a log, or null when there is no usable one. */
export function parseTestCount(log: string): TestCount | null {
  const count = (name: string): number | null => lastCount(log, new RegExp(`^(?:ℹ|#)\\s+${name}\\s+(\\d+)\\s*$`, "gm"));
  const passed = count("pass");
  const failed = count("fail");
  const skipped = count("skipped") ?? count("skip");
  if (passed === null && failed === null) return null;
  const counted = { passed: passed ?? 0, failed: failed ?? 0, skipped: skipped ?? 0 };
  return Object.values(counted).every(Number.isSafeInteger) ? counted : null;
}

/** Keeps the last bytes of the combined output. */
class TailBuffer {
  readonly #limit: number;
  #chunks: Buffer[] = [];
  #size = 0;
  #dropped = 0;

  constructor(limit: number) {
    this.#limit = limit;
  }

  push(chunk: Buffer | string): void {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.#chunks.push(bytes);
    this.#size += bytes.length;
    for (;;) {
      const first = this.#chunks[0];
      if (first === undefined || this.#size - first.length < this.#limit) break;
      this.#chunks.shift();
      this.#size -= first.length;
      this.#dropped += first.length;
    }
    const first = this.#chunks[0];
    if (first !== undefined && this.#size > this.#limit) {
      const excess = this.#size - this.#limit;
      this.#chunks[0] = Buffer.from(first.subarray(excess));
      this.#size -= excess;
      this.#dropped += excess;
    }
  }

  toBytes(): Buffer {
    const bytes = Buffer.concat(this.#chunks);
    if (this.#dropped === 0) return bytes;
    return Buffer.concat([
      Buffer.from(`[auto-pi-lot: log truncated, first ${this.#dropped} bytes dropped]\n`, "utf8"),
      bytes,
    ]);
  }
}

interface Finished {
  readonly outcome: CheckOutcome;
  readonly exitCode: number | null;
}

async function readOptional(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Whether `file` is a directory, also behind a link. */
const isDirectory = async (file: string) => (await stat(file).catch(() => null))?.isDirectory() === true;

/** `file` with every symbolic link resolved; the part that does not exist yet is kept as it is. */
export async function resolveLinks(file: string): Promise<string> {
  try {
    return await realpath(file);
  } catch {
    const parent = path.dirname(file);
    return parent === file ? file : path.join(await resolveLinks(parent), path.basename(file));
  }
}

type JsonObject = Readonly<Record<string, unknown>>;

function parseObject(json: string): JsonObject | null {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : null;
  } catch {
    return null;
  }
}

const field = (object: JsonObject | null, key: string): unknown =>
  object !== null && Object.hasOwn(object, key) ? object[key] : null;

interface NpmInputs {
  /** Directory of the nearest package.json; null when there is none up to the root. */
  readonly packageRoot: string | null;
  readonly packageDir: string | null;
  readonly packageJson: string | null;
  readonly npmrc: readonly (readonly [string, string])[];
  /** The nearest package.json at or above it that lists workspaces: npm finds them from inside a package too. */
  readonly host: { readonly dir: string; readonly patterns: readonly string[] } | null;
}

/**
 * What npm reads when it runs a script for `profile`: the nearest package.json at or above its
 * directory (npm walks up to it) and every .npmrc from there up to the workspace root. npm starts
 * in the real directory, so links are resolved first: a directory swapped for a link elsewhere
 * would otherwise keep its old definition. Directories are relative to the root, so the result
 * does not depend on where the workspace lives.
 */
async function npmInputs(workspace: string, profile: CheckProfile): Promise<NpmInputs> {
  const root = await resolveLinks(path.resolve(workspace));
  let packageRoot: string | null = null;
  let packageJson: string | null = null;
  const npmrc: [string, string][] = [];
  let host: NpmInputs["host"] = null;
  for (let dir = await resolveLinks(path.resolve(workspace, profile.cwd ?? ".")); ; dir = path.dirname(dir)) {
    const json = await readOptional(path.join(dir, "package.json"));
    if (json !== null && packageJson === null) {
      packageJson = json;
      packageRoot = dir;
    }
    const patterns = workspacePatterns(parseObject(json ?? ""));
    if (host === null && patterns.length > 0) host = { dir, patterns };
    const rc = await readOptional(path.join(dir, ".npmrc"));
    if (rc !== null) npmrc.push([path.relative(root, dir), rc]);
    if (dir === root || !isInsideRoot(root, dir, true) || path.dirname(dir) === dir) break;
  }
  const packageDir = packageRoot === null ? null : path.relative(root, packageRoot);
  return { packageRoot, packageDir, packageJson, npmrc, host };
}

/** npm's long option (or any abbreviation it accepts) or its environment form. */
const WORKSPACES_OPTION = /--works|npm_config_works/i;
/** The short form counts only in the same command as npm: `prettier -w` and `tsc -w` mean something else. */
const SHORT_OPTION = /\bnpm\b(?:[^;&|"'\n]|"(?!\s)[^"]*"|'(?!\s)[^']*')*(?<![\w-])-ws?(?![\w-])/;
const WORKSPACES_SETTING = /^\s*workspaces?(\[\])?\s*=/m;

const usesWorkspaces = (command: string): boolean => WORKSPACES_OPTION.test(command) || SHORT_OPTION.test(command);

/** The `workspaces` patterns of a manifest; npm also accepts `{ "packages": [...] }`. */
function workspacePatterns(manifest: JsonObject | null): string[] {
  const listed = field(manifest, "workspaces");
  const patterns = Array.isArray(listed) ? listed : field(listed as JsonObject | null, "packages");
  return Array.isArray(patterns) ? patterns.filter((pattern) => typeof pattern === "string") : [];
}

/**
 * Directories `patterns` select below `hostDir`. Negations are ignored: pinning a package npm
 * would skip costs nothing, missing one would leave its scripts open.
 */
async function workspacePackages(hostDir: string, patterns: readonly string[]): Promise<string[]> {
  const found = new Set<string>();
  for (const pattern of patterns) {
    const [negations = ""] = /^!*/.exec(pattern) ?? [];
    if (negations.length % 2 === 1) continue;
    const directory = pattern.slice(negations.length).replace(/^\.?\/+/, "");
    // The directories, not `<pattern>/package.json`: `glob` lists a link but does not look behind it.
    for await (const entry of glob(directory.replace(/\/+$/, ""), {
      cwd: hostDir,
      withFileTypes: true,
      exclude: (entry) => entry.name === "node_modules",
    })) {
      const full = path.resolve(entry.parentPath, entry.name);
      if (!entry.isDirectory() && !(entry.isSymbolicLink() && (await isDirectory(full)))) continue;
      if ((await readOptional(path.join(full, "package.json"))) === null) continue;
      found.add(path.relative(hostDir, full).split(path.sep).join("/") || ".");
    }
  }
  return [...found].sort();
}

/**
 * Fingerprints what an `npm` check can run: every script and the `config` block of the nearest
 * package.json (a script may call other scripts or read `$npm_package_config_*`), every .npmrc
 * from the check's directory up to the workspace root and, with `profile.workspaces`, where the
 * workspaces are listed, the pinned patterns and each pinned package's name, scripts and config. Dependencies and other fields are
 * left out, so a task may still add a dependency, or a package with its own pattern. Null for any
 * command other than `npm` (decisions 0016 and 0017).
 */
export async function checkDefinitionDigest(workspace: string, profile: PinnedCheckProfile): Promise<string | null> {
  if (profile.command !== "npm") return null;
  const { packageRoot, packageDir, packageJson, npmrc, host } = await npmInputs(workspace, profile);
  if (packageRoot === null || packageJson === null) return digest({ packageDir, scripts: null, config: null, npmrc });
  const manifest = parseObject(packageJson);
  if (manifest === null) {
    // Unparsable: any byte change must still be detected.
    return digest({ packageDir, rawPackageJson: createHash("sha256").update(packageJson).digest("hex"), npmrc });
  }
  const own = { packageDir, scripts: field(manifest, "scripts"), config: field(manifest, "config"), npmrc };
  if (profile.workspaces === undefined) return digest(own);
  const pinned = profile.workspaces;
  // A new positive pattern only adds packages. Anything else (a negation, a removal, another order)
  // can take one away from the check.
  const patterns = (host?.patterns ?? []).filter(
    (pattern) => pinned.patterns.includes(pattern) || pattern.startsWith("!"),
  );
  const hostDir = host?.dir ?? packageRoot;
  const packages = [];
  for (const name of pinned.packages) {
    const member = parseObject((await readOptional(path.join(hostDir, name, "package.json"))) ?? "");
    // The name too: `npm test -w a` must not find another package that took over the name.
    packages.push([name, field(member, "name"), field(member, "scripts"), field(member, "config")]);
  }
  return digest({ ...own, listedIn: path.relative(packageRoot, hostDir), patterns, packages });
}

/** `profile` as a new run records it: an `npm` check is tied to what it runs now (decision 0016). */
export async function pinCheck(workspace: string, profile: CheckProfile): Promise<PinnedCheckProfile> {
  if (profile.command !== "npm") return profile;
  const { packageRoot, packageJson, npmrc, host } = await npmInputs(workspace, profile);
  const manifest = parseObject(packageJson ?? "");
  const scripts = Object.values((field(manifest, "scripts") ?? {}) as JsonObject);
  const reachesPackages =
    [`npm ${profile.args.join(" ")}`, ...scripts].some((text) => typeof text === "string" && usesWorkspaces(text)) ||
    npmrc.some(([, settings]) => WORKSPACES_SETTING.test(settings));
  let pinned: PinnedCheckProfile = profile;
  if (reachesPackages && host !== null) {
    const packages = new Set(await workspacePackages(host.dir, host.patterns));
    // From inside a package npm can also run the scripts of the package.json that lists the workspaces.
    if (host.dir !== packageRoot) packages.add(".");
    pinned = { ...profile, workspaces: { patterns: [...host.patterns], packages: [...packages].sort() } };
  }
  const definitionDigest = await checkDefinitionDigest(workspace, pinned);
  return definitionDigest === null ? pinned : { ...pinned, definitionDigest };
}

/** Null when the pinned definition still matches; otherwise a (possibly empty) detail for the log. */
async function definitionChanged(profile: PinnedCheckProfile, workspace: string): Promise<string | null> {
  try {
    return (await checkDefinitionDigest(workspace, profile)) === profile.definitionDigest ? null : "";
  } catch (error) {
    return `: ${(error as Error).message}`;
  }
}

/**
 * Runs one check profile in the workspace and returns its receipt. The command is one executable
 * and an argument list (no shell), run with an allowlisted environment under a timeout that kills
 * the whole process group. The outcome comes from the real exit status, never from a model.
 */
export async function runCheck(profile: PinnedCheckProfile, input: RunCheckInput): Promise<CheckReceipt> {
  const clock = input.clock ?? (() => new Date());
  const spawnChild = input.spawn ?? defaultSpawn;
  const signal = input.kill ?? ((pid: number, name: NodeJS.Signals) => process.kill(pid, name));
  const maxLogBytes = input.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  const workspace = path.resolve(input.workspace);
  const cwd = path.resolve(workspace, profile.cwd ?? ".");
  const log = new TailBuffer(maxLogBytes);
  const startedAt = clock();

  let finished: Finished;
  // Lexically inside, and really inside once symbolic links are resolved; a missing cwd is an error.
  const confined = isInsideRoot(workspace, cwd, true) && (await reallyInside(workspace, cwd));
  const changed =
    confined && profile.definitionDigest !== undefined ? await definitionChanged(profile, workspace) : null;
  if (!confined) {
    log.push(`[auto-pi-lot: check not run: cwd ${JSON.stringify(profile.cwd)} is outside the workspace]\n`);
    finished = { outcome: "error", exitCode: null };
  } else if (changed !== null) {
    log.push(
      `[auto-pi-lot: check not run: the scripts, config, name or workspaces of a pinned package.json, or an .npmrc, changed since the run started${changed}]\n`,
    );
    finished = { outcome: "error", exitCode: null };
  } else if (input.signal?.aborted === true) {
    log.push(`${CANCELLED_NOTE}\n`);
    finished = { outcome: "error", exitCode: null };
  } else {
    finished = await execute(profile, {
      cwd,
      env: buildCheckEnv(input.env ?? process.env),
      spawnChild,
      signal,
      log,
      ...(input.signal === undefined ? {} : { abort: input.signal }),
    });
  }

  const finishedAt = clock();
  const logBytes = log.toBytes();
  const logArtifactId = await input.artifacts.put(logBytes);
  const testCount = parseTestCount(logBytes.toString("utf8"));
  const receipt = identifyEvidence<CheckReceipt>({
    kind: "check",
    schemaVersion: 1,
    runId: input.runId,
    attemptId: input.attemptId,
    profileId: profile.id,
    profileVersion: digest(profile),
    executable: profile.command,
    args: profile.args,
    environmentDigest: digest({ platform: process.platform, arch: process.arch, node: process.version }),
    inputDigest: digest({ profileId: profile.id, sourceDigest: input.sourceDigest }),
    sourceDigest: input.sourceDigest,
    exitCode: finished.exitCode,
    outcome: finished.outcome,
    ...(testCount === null ? {} : { testCount }),
    logArtifactIds: [logArtifactId],
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
  });
  const parsed = parseDto(CheckReceiptSchema, receipt);
  if (!parsed.ok) {
    throw new Error(`check receipt for ${profile.id} is invalid: ${JSON.stringify(parsed.issues)}`);
  }
  return parsed.value;
}

interface ExecuteContext {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly spawnChild: SpawnLike;
  readonly signal: (pid: number, name: NodeJS.Signals) => void;
  readonly log: TailBuffer;
  readonly abort?: AbortSignal;
}

function execute(profile: CheckProfile, context: ExecuteContext): Promise<Finished> {
  const { log } = context;
  const detached = process.platform !== "win32";
  const timeoutMs = profile.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;

  return new Promise<Finished>((resolve) => {
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let exit: Finished | null = null;
    let timer: NodeJS.Timeout | undefined;
    let grace: NodeJS.Timeout | undefined;
    let groupKilled = false;

    const settle = (result: Finished): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      context.abort?.removeEventListener("abort", onAbort);
      killGroup();
      // A descendant that left the process group may hold the pipes; it must not keep this process alive.
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
      resolve(result);
    };
    const settleAfterGrace = (result: Finished): void => {
      clearTimeout(grace);
      grace = setTimeout(() => settle(result), CLOSE_GRACE_MS);
    };

    let child: ChildLike;
    try {
      child = context.spawnChild(profile.command, profile.args, {
        cwd: context.cwd,
        env: context.env,
        shell: false,
        detached,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      log.push(`[auto-pi-lot: spawn failed: ${(error as Error).message}]\n`);
      resolve({ outcome: "error", exitCode: null });
      return;
    }

    child.stdout?.on("data", (chunk) => log.push(chunk));
    child.stderr?.on("data", (chunk) => log.push(chunk));
    child.on("error", (error) => {
      // Node reports a missing directory as if the command were missing.
      const where = existsSync(context.cwd) ? "" : `; the working directory ${context.cwd} does not exist`;
      log.push(`[auto-pi-lot: spawn failed: ${error.message}${where}]\n`);
      settle({ outcome: "error", exitCode: null });
    });
    const result = (code: number | null): Finished => {
      if (cancelled) return { outcome: "error", exitCode: code };
      return timedOut
        ? { outcome: "timeout", exitCode: code }
        : { outcome: code === 0 ? "pass" : "fail", exitCode: code };
    };
    child.on("exit", (code) => {
      exit = result(code);
      clearTimeout(timer); // It finished in time, however long its output stays open.
      // A successful parent can leave background writers behind. End their lifetime with the check.
      killGroup();
      settleAfterGrace(exit);
    });
    child.on("close", (code) => {
      settle(timedOut || cancelled ? result(code) : (exit ?? result(code)));
    });

    const killGroup = (): void => {
      if (groupKilled) return;
      groupKilled = true;
      try {
        if (detached && child.pid !== undefined) context.signal(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process is already gone.
        }
      }
    };

    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      log.push(`[auto-pi-lot: check timed out after ${timeoutMs} ms; process group killed]\n`);
      killGroup();
      settleAfterGrace({ outcome: "timeout", exitCode: null });
    }, timeoutMs);

    function onAbort(): void {
      if (settled) return;
      cancelled = true;
      log.push(`${CANCELLED_NOTE}\n`);
      killGroup();
      settleAfterGrace({ outcome: "error", exitCode: null });
    }
    context.abort?.addEventListener("abort", onAbort, { once: true });
    if (context.abort?.aborted) onAbort();
  });
}
