#!/usr/bin/env node
import { ARTIFACT_USAGE, runArtifact } from "./artifact.js";
import { CHECK_USAGE, runChecks } from "./check.js";
import { runDemo } from "./demo.js";
import { INIT_USAGE, runInit } from "./init.js";
import { INSPECT_USAGE, runInspect } from "./inspect.js";
import { RUN_USAGE, runRun } from "./run.js";
import { runStatus, STATUS_USAGE } from "./status.js";
import { guardConsole } from "./terminal.js";
import { runTrace } from "./trace.js";
import { runValidate, VALIDATE_USAGE } from "./validate.js";

const USAGE = "Usage: auto-pi-lot <demo|trace|validate|run|init|check|inspect|status|artifact> [options]";

// A closed stdout or stderr (the parent process exited, or output piped into `head`) must not
// kill a run halfway: it would skip cleanup and leave its ownership locks behind. Any other write
// error (ENOSPC, EIO) would throw uncaught and do the same, so no stream error ends the process.
// The other commands exist for their output: if it could not be written, they did not succeed.
const command = process.argv[2];
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE" || command === "run") return;
    process.on("exit", () => {
      if (!process.exitCode) process.exitCode = 1;
    });
  });
}
guardConsole();

const handlers: Record<string, (args: readonly string[]) => Promise<number>> = {
  validate: runValidate,
  run: runRun,
  init: runInit,
  inspect: runInspect,
  status: runStatus,
  artifact: runArtifact,
  check: runChecks,
};

const usage: Record<string, string> = {
  artifact: ARTIFACT_USAGE,
  check: CHECK_USAGE,
  init: INIT_USAGE,
  inspect: INSPECT_USAGE,
  run: RUN_USAGE,
  status: STATUS_USAGE,
  validate: VALIDATE_USAGE,
};

if (
  command !== undefined &&
  Object.hasOwn(usage, command) &&
  process.argv.length === 4 &&
  ["--help", "-h"].includes(process.argv[3] ?? "")
) {
  console.log(usage[command]);
} else if (command === "--help" || command === "-h" || command === "help") {
  console.log(USAGE);
} else if ((command === "demo" || command === "trace") && process.argv.length > 3) {
  const help = process.argv.length === 4 && ["--help", "-h"].includes(process.argv[3] ?? "");
  if (help) console.log(`Usage: auto-pi-lot ${command}`);
  else {
    console.error(`Usage: auto-pi-lot ${command} (it takes no arguments)`);
    process.exitCode = 1;
  }
} else if (command === "demo") {
  runDemo();
} else if (command === "trace") {
  runTrace();
} else if (command !== undefined && Object.hasOwn(handlers, command)) {
  const handler = handlers[command];
  handler?.(process.argv.slice(3)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
} else {
  console.error(USAGE);
  process.exitCode = 1;
}
