import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { CodingSession } from "@auto-pi-lot/core/session";
import {
  createAgentSession,
  createBashToolDefinition,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";

import { openPiSession, type PiSessionFactory } from "./session.js";

/** What a worker asks for when it opens a session for one attempt. Structurally the worker's `SessionOpenRequest`. */
interface PiSessionRequest {
  readonly role: string;
  /** Pi built-in tool names the attempt may use; nothing else is registered. */
  readonly tools: readonly string[];
  readonly cwd: string;
  /** Replaces Pi's default system prompt entirely. */
  readonly systemPrompt: string;
  /** Whether the repository's context files (AGENTS.md and the like) are loaded; false for checkers. */
  readonly loadContextFiles: boolean;
  /** The attempt the session serves; names its transcript file when the opener persists sessions. */
  readonly attemptId?: string;
}

type PiThinkingLevel = "off" | "low" | "medium" | "high";

interface PiOpenerOptions {
  /** Exact route: provider and model id as Pi's registry names them. Default: the first model with credentials. */
  readonly model?: { readonly provider: string; readonly id: string };
  readonly thinkingLevel?: PiThinkingLevel;
  /** Pi's global config directory (credentials, models.json). Default: Pi's own (`~/.pi/agent`). */
  readonly agentDir?: string;
  /**
   * Where each session writes Pi's JSONL transcript, as `<timestamp>_<attempt id with ":" as "-">.jsonl`
   * (`…_sha256-<hex>.jsonl`), so a failed
   * attempt can be diagnosed afterwards. Default: none; transcripts stay in memory.
   */
  readonly sessionDir?: string;
  /**
   * Filters the environment of every command the `bash` tool runs; Pi's own `bash` is replaced by
   * one that applies it. Default: none, so commands inherit the whole process environment,
   * including any provider API keys exported there.
   */
  readonly shellEnv?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
  /** The SDK factory; injectable so tests never create a real session. Default: `createAgentSession`. */
  readonly factory?: PiSessionFactory;
  /** Builds the model runtime; injectable for tests. Default: `ModelRuntime.create()` on `agentDir`. */
  readonly createRuntime?: (agentDir: string) => Promise<ModelRuntimeLike>;
}

/** The members of `ModelRuntime` the opener uses. */
export interface ModelRuntimeLike {
  getModel: ModelRuntime["getModel"];
  getAvailable: ModelRuntime["getAvailable"];
  checkAuth: ModelRuntime["checkAuth"];
  /** Why `models.json` could not be loaded, if it could not. */
  getError: ModelRuntime["getError"];
}

interface PiSessionOpener {
  (request: PiSessionRequest): Promise<CodingSession>;
  /** The route every session opened by this opener uses. */
  readonly route: { readonly provider: string; readonly id: string };
}

/** Pi session ids allow only letters, digits, `.`, `_` and `-`; attempt ids are `sha256:<hex>`. */
function sessionIdFor(attemptId: string): string {
  return attemptId.replace(/[^A-Za-z0-9._-]/g, "-");
}

async function defaultRuntime(agentDir: string): Promise<ModelRuntimeLike> {
  return ModelRuntime.create({ authPath: `${agentDir}/auth.json`, modelsPath: `${agentDir}/models.json` });
}

/** Whether `directory` is `path` itself or above it. */
function isAtOrAbove(directory: string, path: string): boolean {
  const below = relative(directory, path);
  return below !== ".." && !below.startsWith(`..${sep}`) && !isAbsolute(below);
}

/** The git repository `cwd` belongs to, else `cwd` itself. */
function repositoryRoot(cwd: string): string {
  for (let directory = resolve(cwd); ; directory = dirname(directory)) {
    if (existsSync(join(directory, ".git"))) return directory;
    if (dirname(directory) === directory) return resolve(cwd);
  }
}

/**
 * Whether a context file is the repository's own. The SDK also offers the user's global one and
 * those of every directory above the repository: they are written for the user's interactive
 * sessions, would change what a run does from machine to machine, and are in no evidence.
 */
function isRepositoryContext(file: string, cwd: string): boolean {
  const directory = dirname(file);
  return isAtOrAbove(repositoryRoot(cwd), directory) && isAtOrAbove(directory, resolve(cwd));
}

/**
 * Resolves the model route once, up front, and returns a function that opens one closed Pi
 * session per request: transcript in memory or in `sessionDir`, no extensions, skills or prompt templates, the
 * request's tool allowlist only, the request's system prompt instead of Pi's, SDK retries off
 * (an unaccounted retry is a hidden model call), and the context files inside the git repository
 * (AGENTS.md and the like, never the user's global ones) applied, as data, only when the request allows it. Credentials stay in Pi's store; the session
 * never sees them as text. Nothing is called until the returned opener is used.
 */
export async function createPiSessionOpener(options: PiOpenerOptions = {}): Promise<PiSessionOpener> {
  const agentDir = options.agentDir ?? getAgentDir();
  const runtime = await (options.createRuntime ?? defaultRuntime)(agentDir);
  const factory = options.factory ?? createAgentSession;
  const { shellEnv } = options;

  const loadError = runtime.getError();
  const reason = loadError === undefined ? "" : `; models.json could not be loaded: ${loadError}`;
  let model: ReturnType<ModelRuntimeLike["getModel"]>;
  if (options.model !== undefined) {
    model = runtime.getModel(options.model.provider, options.model.id);
    const name = `${options.model.provider}/${options.model.id}`;
    if (model === undefined) {
      throw new Error(`Model ${name} is not registered in ${agentDir}${reason}`);
    }
    // Without this every attempt would open, fail at its first request and be spent.
    if ((await runtime.checkAuth(options.model.provider)) === undefined) {
      throw new Error(`No credentials for ${name} in ${agentDir} or the environment; run pi once to log in`);
    }
  } else {
    model = (await runtime.getAvailable())[0];
    if (model === undefined) {
      throw new Error(
        `No model with credentials is available in ${agentDir}; run pi once to log in, or pass --model${reason}`,
      );
    }
  }
  const resolved = model;
  const route = { provider: resolved.provider, id: resolved.id };

  const opener = async (request: PiSessionRequest): Promise<CodingSession> => {
    // No SDK retries and no cache-warming requests: both would be model calls the budget never sees.
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, cacheWarming: "off" });
    const resourceLoader = new DefaultResourceLoader({
      cwd: request.cwd,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: !request.loadContextFiles,
      agentsFilesOverride: ({ agentsFiles }) => ({
        agentsFiles: agentsFiles.filter((file) => isRepositoryContext(file.path, request.cwd)),
      }),
      systemPromptOverride: () => request.systemPrompt,
      appendSystemPromptOverride: () => [],
    });
    await resourceLoader.reload();
    return openPiSession(factory, {
      cwd: request.cwd,
      agentDir,
      modelRuntime: runtime as ModelRuntime,
      model: resolved,
      ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
      tools: [...request.tools],
      noTools: "all",
      ...(shellEnv === undefined || !request.tools.includes("bash")
        ? {}
        : {
            // An SDK tool with a built-in's name replaces the built-in.
            customTools: [
              // The SDK's own definition, widened to the list type `customTools` declares.
              createBashToolDefinition(request.cwd, {
                spawnHook: (context) => ({ ...context, env: shellEnv(context.env) }),
              }) as unknown as ToolDefinition,
            ],
          }),
      resourceLoader,
      settingsManager,
      sessionManager:
        options.sessionDir === undefined
          ? SessionManager.inMemory(request.cwd)
          : SessionManager.create(
              request.cwd,
              options.sessionDir,
              request.attemptId === undefined ? undefined : { id: sessionIdFor(request.attemptId) },
            ),
    });
  };
  return Object.assign(opener, { route });
}
