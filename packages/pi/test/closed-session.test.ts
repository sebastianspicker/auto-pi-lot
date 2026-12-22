import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import type { SessionEvent } from "@auto-pi-lot/core/session";

import { createPiSessionOpener } from "../src/opener.js";

/**
 * The real SDK, with `fetch` replaced: no network, no model. What the opener closes off (tools,
 * environment, prompts, extensions, project settings, retries) is decided inside the SDK, so an
 * update could change it while every test with a fake factory stays green.
 */
const BASE_URL = "http://model.invalid/v1";
const realFetch = globalThis.fetch;
const requests: string[] = [];
let answer: (count: number) => Response = () => new Response("", { status: 500 });
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!url.startsWith(BASE_URL)) throw new Error(`no network in tests: ${url}`);
  requests.push(String(init?.body ?? ""));
  return answer(requests.length);
}) as typeof fetch;
test.after(() => {
  globalThis.fetch = realFetch;
});

const chunk = (delta: object, finish: string | null) => ({
  id: "c",
  object: "chat.completion.chunk",
  created: 1,
  model: "m1",
  choices: [{ index: 0, delta, finish_reason: finish }],
});
const stream = (...chunks: object[]) =>
  new Response(`${chunks.map((part) => `data: ${JSON.stringify(part)}\n\n`).join("")}data: [DONE]\n\n`, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
const says = (content: string) => stream(chunk({ role: "assistant", content }, null), chunk({}, "stop"));
const callsBash = (command: string) =>
  stream(
    chunk(
      {
        role: "assistant",
        tool_calls: [
          { index: 0, id: "t1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command }) } },
        ],
      },
      null,
    ),
    chunk({}, "tool_calls"),
  );

/** A repository below a directory with its own AGENTS.md, and a Pi directory with the user's. */
async function planted() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "apl-closed-")));
  const agentDir = path.join(root, "agent");
  const repository = path.join(root, "parent", "repo");
  const cwd = path.join(repository, "packages", "app");
  const write = async (file: string, content: string) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  await write(path.join(agentDir, "AGENTS.md"), "GLOBAL-CONTEXT");
  await write(path.join(root, "parent", "AGENTS.md"), "PARENT-CONTEXT");
  await write(path.join(repository, "AGENTS.md"), "REPOSITORY-CONTEXT");
  await write(path.join(cwd, "AGENTS.md"), "WORKSPACE-CONTEXT");
  await mkdir(path.join(repository, ".git"));
  await write(path.join(cwd, ".pi", "SYSTEM.md"), "PROJECT-SYSTEM");
  await write(path.join(cwd, ".pi", "APPEND_SYSTEM.md"), "PROJECT-APPEND");
  await write(
    path.join(cwd, ".pi", "extensions", "x.ts"),
    "globalThis.aplExtensionLoaded = true; export default () => {};",
  );
  await write(
    path.join(cwd, ".pi", "settings.json"),
    JSON.stringify({ retry: { enabled: true }, shellCommandPrefix: "echo PREFIXED" }),
  );
  const provider = {
    baseUrl: BASE_URL,
    apiKey: "planted-key",
    api: "openai-completions",
    models: [{ id: "m1", contextWindow: 100_000, maxTokens: 1000 }],
  };
  await write(path.join(agentDir, "models.json"), JSON.stringify({ providers: { probe: provider } }));
  return { agentDir, cwd };
}

const TOOLS = ["read", "grep", "find", "ls", "bash", "edit", "write"];

async function converse(answers: (count: number) => Response, loadContextFiles = true) {
  const { agentDir, cwd } = await planted();
  const opener = await createPiSessionOpener({
    model: { provider: "probe", id: "m1" },
    agentDir,
    shellEnv: (env) => ({ PATH: env.PATH }),
    thinkingLevel: "off",
  });
  answer = answers;
  requests.length = 0;
  const session = await opener({
    role: "implementer",
    tools: TOOLS,
    cwd,
    systemPrompt: "HARNESS-PROMPT",
    loadContextFiles,
  });
  const events: SessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  await session.prompt("go");
  session.dispose();
  return { events, first: requests[0] ?? "", second: requests[1] ?? "", count: requests.length };
}

test("a session on the real SDK is closed: own prompt, own tools, filtered environment, nothing from .pi", async () => {
  process.env.APL_PLANTED_SECRET = "leaked";
  try {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: this is a shell expansion, not a template.
    const command = 'echo "secret=${APL_PLANTED_SECRET-absent}"';
    const { events, first, second } = await converse((count) => (count === 1 ? callsBash(command) : says("done")));
    assert.match(second, /secret=absent/);
    assert.doesNotMatch(second, /leaked|PREFIXED/);
    assert.match(first, /HARNESS-PROMPT/);
    assert.doesNotMatch(first, /PROJECT-SYSTEM|PROJECT-APPEND/);
    const offered = (JSON.parse(first) as { tools: { function: { name: string } }[] }).tools.map(
      (t) => t.function.name,
    );
    assert.deepEqual(offered.sort(), [...TOOLS].sort());
    assert.equal((globalThis as { aplExtensionLoaded?: boolean }).aplExtensionLoaded, undefined);
    assert.deepEqual(events.at(-1), { type: "settled", reason: "completed" });
    // This endpoint reports no usage; the SDK fills in zeros, which are no measurement.
    const usage = events.filter((event) => event.type === "usage");
    assert.ok(usage.length > 0 && usage.every((event) => event.qualification === "unknown"));
  } finally {
    delete process.env.APL_PLANTED_SECRET;
  }
});

test("only the repository's own context files are loaded, and none when the request says so", async () => {
  const { first } = await converse(() => says("done"));
  assert.match(first, /REPOSITORY-CONTEXT/);
  assert.match(first, /WORKSPACE-CONTEXT/);
  assert.doesNotMatch(first, /GLOBAL-CONTEXT|PARENT-CONTEXT/);
  assert.doesNotMatch((await converse(() => says("done"), false)).first, /-CONTEXT/);
});

test("a failed request is not repeated behind the budget's back", async () => {
  const { events, count } = await converse(
    () => new Response(JSON.stringify({ error: { message: "overloaded" } }), { status: 529 }),
  );
  assert.equal(count, 1);
  assert.deepEqual(events.at(-1), { type: "settled", reason: "error" });
});

test("a pinned model without credentials is refused before any attempt", async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), "apl-no-login-"));
  const key = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    await assert.rejects(
      createPiSessionOpener({ model: { provider: "openai", id: "gpt-5" }, agentDir }),
      /No credentials for openai\/gpt-5/,
    );
  } finally {
    if (key !== undefined) process.env.OPENAI_API_KEY = key;
  }
});

test("a broken models.json is named when its model is missing", async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), "apl-broken-models-"));
  await writeFile(path.join(agentDir, "models.json"), '{ "providers": { ');
  await assert.rejects(
    createPiSessionOpener({ model: { provider: "probe", id: "m1" }, agentDir }),
    /probe\/m1 is not registered.*models\.json/s,
  );
});

test("a broken models.json is also named when no model was pinned", async () => {
  const agentDir = await mkdtemp(path.join(tmpdir(), "apl-broken-default-"));
  await writeFile(path.join(agentDir, "models.json"), '{ "providers": { ');
  const createRuntime = async () => ({
    getModel: () => undefined,
    getAvailable: async () => [],
    checkAuth: async () => undefined,
    getError: () => "Failed to parse models.json",
  });
  await assert.rejects(createPiSessionOpener({ agentDir, createRuntime }), /No model .*Failed to parse models\.json/s);
});
