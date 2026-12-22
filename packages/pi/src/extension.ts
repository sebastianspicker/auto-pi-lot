import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

export const GRAPH_USAGE = [
  "auto-pi-lot graph mode, driven through the auto-pi-lot command-line tool:",
  "  /graph run <plan file> [--run-id <id>]  start a run with real Pi sessions (spends model credit)",
  "  /graph resume <runId>                   resume an interrupted run",
  "  /graph cancel                           cancel the run started from this Pi session",
  "  /graph status                           list runs in this repository",
  "  /graph inspect <runId>                  summarise one run",
  "  /graph on|off|pause                     not available yet (needs the background supervisor)",
  "Plan files and run IDs may not contain spaces. Set up a plan first with `auto-pi-lot init`.",
].join("\n");

const SUPERVISOR_MESSAGE =
  "/graph on, off and pause need the background supervisor, which is not part of this alpha. Use /graph run, /graph cancel and /graph resume instead.";
const WIDGET_KEY = "auto-pi-lot";
const WIDGET_LINES = 8;
/** Longest stderr tail kept for an error notice, in characters. */
const STDERR_TAIL_CHARS = 2000;
/** Longest a read-only `status` or `inspect` child may run before it is terminated. */
const READ_TIMEOUT_MS = 30_000;

/** The part of a child process the extension uses. */
export interface GraphChild {
  /** Set once the process has started; an `error` without it means the spawn failed. */
  readonly pid?: number | undefined;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export interface GraphSpawnOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

type GraphSpawn = (command: string, args: readonly string[], options: GraphSpawnOptions) => GraphChild;

interface GraphCommandDeps {
  /** Starts a child process. Defaults to `node:child_process` `spawn` without a shell. */
  readonly spawn?: GraphSpawn;
  /** Returns the path of the CLI entry point. Defaults to `AUTO_PI_LOT_CLI`, else the sibling package build. */
  readonly cliPath?: () => string;
  readonly env?: NodeJS.ProcessEnv;
  /** The executable Pi runs under. Defaults to `process.execPath`. */
  readonly execPath?: string;
  /** Time limit for `status` and `inspect` children, in milliseconds. Defaults to 30 s. */
  readonly readTimeoutMs?: number;
}

interface GraphCommand {
  handler(args: string, ctx: ExtensionCommandContext): Promise<void>;
  /** Sends SIGINT to the active run, if any. */
  shutdown(): void;
}

const defaultSpawn: GraphSpawn = (command, args, options) =>
  spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    // Closing the terminal signals Pi's whole process group. The CLI would count that and the SIGINT
    // Pi then sends as two interrupts, exit at once and keep its locks.
    detached: process.platform !== "win32",
  });

/** The compiled Pi binary is its own executable: started with a script path it would open another Pi. */
function nodeFor(execPath: string): string {
  const name = (execPath.includes("\\") ? win32 : posix).basename(execPath);
  return /^(node(js)?|bun)(\.exe)?$/i.test(name) ? execPath : "node";
}

/** Text from files and child processes, safe to show: every control character except newline and tab is spelled out. */
function printable(value: string): string {
  return Array.from(value, (char) => {
    const code = char.charCodeAt(0);
    const control = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    return control && char !== "\n" && char !== "\t" ? `\\x${code.toString(16).padStart(2, "0")}` : char;
  }).join("");
}

type SafeUi = Pick<ExtensionCommandContext["ui"], "notify" | "setStatus"> & {
  setWidget(key: string, lines: string[] | undefined): void;
};

/** Pi's UI, reached only through `printable`. Captured once: Pi's `ctx.ui` getter throws after a session is replaced. */
function safeUi(ctx: ExtensionCommandContext): SafeUi {
  const { ui } = ctx;
  return {
    notify: (message, level) => ui.notify(printable(message), level),
    setStatus: (key, status) => ui.setStatus(key, status === undefined ? undefined : printable(status)),
    setWidget: (key, lines) => ui.setWidget(key, lines?.map(printable)),
  };
}

const hasControlCharacter = (value: string): boolean => {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

/** A plan path or run ID that is safe to hand to the CLI as one argument. */
function checkArgument(label: string, value: string): string | null {
  if (hasControlCharacter(value)) return `${label} contains control characters`;
  if (value.startsWith("-")) return `${label} must not start with "-"`;
  return null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseJson(source: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(source);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

const text = (value: unknown): string => (typeof value === "string" ? value : "?");

interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

type Notify = ExtensionCommandContext["ui"]["notify"];

/** Builds the `/graph` handler. Dependencies are injectable so tests never start a real process. */
export function createGraphCommand(deps: GraphCommandDeps = {}): GraphCommand {
  const startChild = deps.spawn ?? defaultSpawn;
  const env = deps.env ?? process.env;
  const cliPath =
    deps.cliPath ?? (() => env.AUTO_PI_LOT_CLI ?? fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url)));
  const readTimeoutMs = deps.readTimeoutMs ?? READ_TIMEOUT_MS;
  const node = nodeFor(deps.execPath ?? process.execPath);
  let active: {
    readonly child: GraphChild;
    readonly label: string;
    interrupted: boolean;
    terminated: boolean;
  } | null = null;

  /**
   * One SIGINT per run: the CLI treats a second one as a forced exit that keeps its lock files.
   * An explicit second cancel sends one SIGTERM for a run stuck in its abort; never SIGKILL, which
   * would orphan the check process groups.
   */
  function interrupt(escalate = false): boolean {
    if (active === null) return false;
    if (!active.interrupted) {
      active.interrupted = true;
      active.child.kill("SIGINT");
      return true;
    }
    if (!escalate || active.terminated) return false;
    active.terminated = true;
    active.child.kill("SIGTERM");
    return true;
  }

  /** Resolves the CLI path or tells the user why it is missing. */
  function resolveCli(notify: Notify): string | null {
    const path = cliPath();
    if (existsSync(path)) return path;
    notify(`auto-pi-lot CLI not found at ${path}. Run npm run build, or set AUTO_PI_LOT_CLI to its index.js.`, "error");
    return null;
  }

  /** Runs a short read-only CLI command to completion. */
  function runToCompletion(cli: string, args: readonly string[], cwd: string): Promise<CliResult> {
    return new Promise((resolve) => {
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (result: CliResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const child = startChild(node, [cli, ...args], { cwd, env });
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        finish({ code: null, stdout, stderr: `${stderr}timed out after ${readTimeoutMs / 1000} s` });
      }, readTimeoutMs);
      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdout += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderr += chunk.toString();
      });
      child.on("error", (error) => finish({ code: null, stdout, stderr: `${stderr}${error.message}` }));
      child.on("close", (code) => finish({ code, stdout, stderr }));
    });
  }

  function start(ctx: ExtensionCommandContext, cliArgs: readonly string[], label: string): void {
    // `pi -p` quits when the command returns, and quitting cancels the run. Pi prints this error.
    if (!ctx.hasUI)
      throw new Error("/graph run and /graph resume need an interactive Pi; use the auto-pi-lot CLI here");
    // Pi's `ctx.ui` getter throws once the session is replaced or shut down, and the child's
    // events arrive later: capture the UI now, and never let a UI call throw from a listener.
    const ui = safeUi(ctx);
    const { notify } = ui;
    const show = (call: () => void): void => {
      try {
        call();
      } catch {
        // The Pi session that started the run is gone; the run itself carries on.
      }
    };
    if (active !== null) {
      notify(`A graph run is already active (${active.label}). Use /graph cancel first.`, "warning");
      return;
    }
    const cli = resolveCli(notify);
    if (cli === null) return;
    const child = startChild(node, [cli, ...cliArgs], { cwd: ctx.cwd, env });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    active = { child, label, interrupted: false, terminated: false };
    ui.setStatus(WIDGET_KEY, `graph: running ${label}`);

    let stdout = "";
    let stderr = "";
    let pending = "";
    const recent: string[] = [];
    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const data = chunk.toString();
      stderr = (stderr + data).slice(-STDERR_TAIL_CHARS);
      const lines = (pending + data).split(/\r?\n/);
      pending = lines.pop() ?? "";
      const complete = lines.filter((line) => line.length > 0);
      if (complete.length === 0) return;
      recent.push(...complete);
      recent.splice(0, Math.max(0, recent.length - WIDGET_LINES));
      show(() => ui.setWidget(WIDGET_KEY, [...recent]));
    });

    let finished = false;
    const finish = (code: number | null, failure: string | null) => {
      if (finished) return;
      finished = true;
      if (active?.child === child) active = null;
      show(() => ui.setWidget(WIDGET_KEY, undefined));
      show(() => ui.setStatus(WIDGET_KEY, undefined));
      if (failure !== null) {
        show(() => notify(`graph run ${label} could not run: ${failure}`, "error"));
        return;
      }
      const report = parseJson(stdout);
      const level = code === 0 ? "info" : "error";
      if (report === null) {
        const tail = stderr.trim();
        show(() => notify(`graph run ${label} exited with code ${code ?? "none"}${tail ? `:\n${tail}` : ""}`, level));
        return;
      }
      const sessions = typeof report.sessions === "string" ? `, sessions: ${report.sessions}` : "";
      show(() =>
        notify(
          `graph run ${text(report.runId)}: ${text(report.finalStatus)} (exit ${code ?? "none"})${sessions}`,
          level,
        ),
      );
    };
    child.on("error", (error) => {
      // Before the process started, an error means it never will; afterwards (a failed signal,
      // say) the process may still be running, and its `close` event ends the run.
      if (child.pid === undefined) finish(null, error.message);
      else show(() => notify(`graph run ${label}: ${error.message}`, "warning"));
    });
    child.on("close", (code) => finish(code, null));
  }

  async function status(ctx: ExtensionCommandContext): Promise<void> {
    const { notify } = safeUi(ctx);
    const cli = resolveCli(notify);
    if (cli === null) return;
    const result = await runToCompletion(cli, ["status"], ctx.cwd);
    const report = parseJson(result.stdout);
    const runs = report !== null && Array.isArray(report.runs) ? report.runs : null;
    if (result.code !== 0 || runs === null) {
      notify(
        `graph status failed (exit ${result.code ?? "none"}): ${result.stderr.trim() || result.stdout.trim()}`,
        "error",
      );
      return;
    }
    const lines = runs.map((run) =>
      isRecord(run)
        ? `${text(run.runId)}: ${"error" in run ? `unreadable (${text(run.error)})` : text(run.status)}`
        : "?",
    );
    const own = active === null ? "no run active in this Pi session" : `run active in this Pi session: ${active.label}`;
    notify([...(lines.length > 0 ? lines : ["no runs found"]), own].join("\n"), "info");
  }

  async function inspect(ctx: ExtensionCommandContext, runId: string): Promise<void> {
    const { notify } = safeUi(ctx);
    const cli = resolveCli(notify);
    if (cli === null) return;
    const result = await runToCompletion(cli, ["inspect", runId], ctx.cwd);
    const report = parseJson(result.stdout);
    if (result.code !== 0 || report === null) {
      notify(
        `graph inspect failed (exit ${result.code ?? "none"}): ${result.stderr.trim() || result.stdout.trim()}`,
        "error",
      );
      return;
    }
    const lines = [`run ${text(report.runId)}: ${text(report.status)}`];
    if (isRecord(report.nodes)) {
      for (const [nodeId, node] of Object.entries(report.nodes)) {
        // A pending or running node has no disposition yet; its execution state says where it is.
        lines.push(`  ${nodeId}: ${isRecord(node) ? text(node.disposition ?? node.execution) : "?"}`);
      }
    }
    if (typeof report.sessions === "string") lines.push(`sessions: ${report.sessions}`);
    if (isRecord(report.verification)) lines.push(`verification: ${text(report.verification.outcome)}`);
    notify(lines.join("\n"), "info");
  }

  async function handler(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const { notify } = safeUi(ctx);
    const [subcommand, ...rest] = args
      .trim()
      .split(/\s+/)
      .filter((part) => part.length > 0);
    const reject = (reason: string) => notify(`${reason}\n${GRAPH_USAGE}`, "warning");
    switch (subcommand) {
      case undefined:
      case "help":
        notify(GRAPH_USAGE, "info");
        return;
      case "on":
      case "off":
      case "pause":
        notify(SUPERVISOR_MESSAGE, "warning");
        return;
      case "run": {
        const [plan, ...options] = rest;
        if (plan === undefined) return reject("/graph run needs a plan file.");
        const planError = checkArgument("plan file", plan);
        if (planError !== null) return reject(planError);
        const cliArgs = ["run", "--worker", "pi", "--graph", plan];
        let runId: string | undefined;
        if (options.length > 0) {
          const [flag, value, ...extra] = options;
          if (flag !== "--run-id" || value === undefined || extra.length > 0) {
            return reject("/graph run takes only <plan file> [--run-id <id>].");
          }
          const idError = checkArgument("run ID", value);
          if (idError !== null) return reject(idError);
          runId = value;
          cliArgs.push("--run-id", value);
        }
        start(ctx, cliArgs, runId ?? plan);
        return;
      }
      case "resume": {
        const [runId, ...extra] = rest;
        if (runId === undefined || extra.length > 0) return reject("/graph resume needs exactly one run ID.");
        const idError = checkArgument("run ID", runId);
        if (idError !== null) return reject(idError);
        start(ctx, ["run", "--worker", "pi", "--resume", runId], runId);
        return;
      }
      case "cancel":
        if (active === null) {
          notify("No graph run is active in this Pi session.", "info");
          return;
        }
        if (!interrupt(true)) {
          notify(`Already cancelling graph run ${active.label}; waiting for it to stop.`, "info");
          return;
        }
        notify(
          active.terminated
            ? `Graph run ${active.label} did not stop; sent SIGTERM.`
            : `Cancelling graph run ${active.label}; waiting for it to stop.`,
          "info",
        );
        return;
      case "status":
        await status(ctx);
        return;
      case "inspect": {
        const [runId, ...extra] = rest;
        if (runId === undefined || extra.length > 0) return reject("/graph inspect needs exactly one run ID.");
        const idError = checkArgument("run ID", runId);
        if (idError !== null) return reject(idError);
        await inspect(ctx, runId);
        return;
      }
      default:
        return reject(`Unknown /graph subcommand: ${subcommand}.`);
    }
  }

  return {
    handler,
    shutdown: () => {
      interrupt();
    },
  };
}

/** Entry point. `/graph` starts, follows, cancels and inspects runs by driving the auto-pi-lot CLI as a child process. */
export default function autoPiLot(pi: ExtensionAPI, graph = createGraphCommand()): void {
  pi.registerCommand("graph", {
    description: "Start, follow, cancel and inspect auto-pi-lot graph runs",
    handler: graph.handler,
  });
  // Only quitting Pi cancels a run. `new`, `resume`, `fork` and `reload` replace the session; the run continues.
  pi.on("session_shutdown", (event) => {
    if (event.reason === "quit") graph.shutdown();
  });
}
