import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { AgentReport } from "../host-api";
import type { AgentKind } from "../protocol";
import { agentEnvironment } from "../util";
import { CLAUDE_CODE, PINNED_AGENTS } from "../versions";
import { endTree, WINDOWS } from "../windows";
import { AGENT_LABELS } from "./agent";
import { AGY_ADDED_ENV, AGY_REMOVED_ENV, locateAgy } from "./antigravity";
import { CLAUDE_ADDED_ENV, CLAUDE_REMOVED_ENV, claudeExecutable, locateSdk } from "./claude";
import { CODEX_REMOVED_ENV, codexModelOptions, locateCodex } from "./codex";
import { AGENT_NAMES, agentCommand, agentsDir, installedDir, installSize, overrideOf, type Program, targetLabel, currentTarget, unsupportedReason, versionDir, TERMINAL } from "./pinned";
import { agentsToInstall, leftOutText } from "./used";

/**
 * What Octomerge Connect tells Octomerge about the agents on this computer: for
 * each, whether it can run it, its version, and whether it is signed in, as
 * the agent's own status command says. The agents are Octomerge Connect's pinned
 * copies (src/install.ts), and it runs only their own commands (`--version`,
 * `claude auth status`, `codex login status`, `codex debug models`,
 * `agy models`), with the environment a turn gives them (no API keys), and
 * reads none of their files. One that isn't used on this computer isn't
 * installed, and the report says that it can be (`download`). Their output is read for a version, models and
 * what those offer, or a yes or no, and never kept: an account's identity
 * never reaches the report.
 */

/** How long one of an agent's own commands may take. Windows' virus scanner reads the whole program, some 300 MB, before it
 * starts for the first time. */
export const CHECK_TIMEOUT_MS = WINDOWS ? 20_000 : 5_000;
/** `agy models` queries Google for the account's available models, and `codex debug models` OpenAI. */
export const MODELS_TIMEOUT_MS = WINDOWS ? 20_000 : 10_000;
/** The most of a command's standard output that is kept: `codex debug models` prints each model's instructions too, about 1 MB. */
const OUTPUT_MAX = 65_536;
const CODEX_CATALOG_MAX = 16 * 1024 * 1024;
/** Claude Code's model aliases, which Octomerge offers for it. */
const CLAUDE_MODELS = Object.keys(CLAUDE_CODE.models);
/** Codex models Octomerge Connect offers for it. */
const CODEX_MODELS = ["gpt-6.2-sol", "gpt-6.3-astra"];
/** Codex models it offers to an account that has OpenAI's Daybreak for them: most approved accounts don't have it for the newer CODEX_MODELS. */
const CODEX_DAYBREAK_MODELS = ["gpt-6-sol"];
/** Effort suffix on `agy models` IDs (e.g. `gemini-4-neon-high` → `gemini-4-neon`). */
const ANTIGRAVITY_MODEL_EFFORT = /-(?:low|medium|high|xhigh|max)$/;
/** Antigravity models Octomerge Connect offers: Carbon and Neon only (`agy models` lists many more). */
const ANTIGRAVITY_ALLOWED_MODEL = /^gemini-\d+(?:\.\d+)*-(?:carbon|neon)$/;

/** What the installer found: why an agent it couldn't install isn't there, and which are on their way. */
export type ReportContext = { failures?: ReadonlyMap<AgentKind, string>; installing?: ReadonlySet<AgentKind>; previous?: readonly AgentReport[] };

type CommandResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean; failed?: string };

/**
 * Runs one of an agent's commands with no input, in its own process group
 * where there are such (so a timeout ends whatever it started), and keeps the start of its
 * standard output (`maxOutput` characters) and 16 KiB of its standard error
 * (for local status checks only, never forwarded).
 */
export function runCommand(program: Program, args: string[], env: Record<string, string>, timeoutMs = CHECK_TIMEOUT_MS, maxOutput = OUTPUT_MAX): Promise<CommandResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const group = process.platform !== "win32";
    const child = spawn(program.file, [...program.args, ...args], { cwd: homedir(), env, stdio: ["ignore", "pipe", "pipe"], detached: group, windowsHide: true });
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        if (group && child.pid) process.kill(-child.pid, "SIGKILL");
        else endTree(child);
      } catch {
        // It ended meanwhile.
      }
      finish({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < maxOutput) stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 16_384) stderr += chunk;
    });
    child.on("error", (error: NodeJS.ErrnoException) => finish({ code: null, stdout, stderr, timedOut: false, failed: error.code ?? error.message }));
    child.on("close", (code) => finish({ code, stdout, stderr, timedOut: false }));
  });
}

/** The first version number in a program's `--version` line: `2.1.354 (Claude Code)`, `codex-cli 0.177.3`. */
export function versionOf(text: string): string | undefined {
  return /\b(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(text)?.[1]?.slice(0, 80);
}

/** `claude auth status` prints JSON whose `loggedIn` says it; anything else (an older Claude Code, a timeout) says nothing. */
function claudeLoggedIn(result: CommandResult): boolean | null {
  if (result.timedOut || result.failed) return null;
  const start = result.stdout.indexOf("{");
  if (start < 0) return null;
  try {
    const status = JSON.parse(result.stdout.slice(start)) as { loggedIn?: unknown };
    return typeof status.loggedIn === "boolean" ? status.loggedIn : null;
  } catch {
    return null;
  }
}

const unanswered = (command: string, result: CommandResult, timeoutMs = CHECK_TIMEOUT_MS) =>
  result.timedOut ? `\`${command}\` didn't answer within ${timeoutMs / 1000} s.` : `\`${command}\` couldn't run${result.failed ? `: ${result.failed}` : ""}.`;

function antigravityModelRank(name: string): number {
  if (/(?:^|-)neon$/i.test(name)) return 0;
  if (/(?:^|-)carbon$/i.test(name)) return 1;
  return 2;
}

/**
 * Antigravity models parsed from `agy models` (`<id>\t<label>` per line): base
 * ACP model IDs (without their effort suffix), limited to Carbon and Neon,
 * ordered Neon before Carbon.
 */
export function antigravityModelsOf(stdout: string): string[] {
  const models: string[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const id = line.trim().split(/\s+/)[0]?.toLowerCase();
    if (!id) continue;
    const base = id.replace(ANTIGRAVITY_MODEL_EFFORT, "");
    if (!ANTIGRAVITY_ALLOWED_MODEL.test(base) || seen.has(base)) continue;
    seen.add(base);
    models.push(base);
  }
  return models.sort((left, right) => antigravityModelRank(left) - antigravityModelRank(right) || left.localeCompare(right));
}

/** `agy models` exits 0 with available models when signed in, and exits non-zero asking to sign in when signed out. */
function antigravitySignedIn(result: CommandResult): boolean | null {
  if (result.timedOut || result.failed) return null;
  if (result.code === 0) return result.stdout.trim() ? true : null;
  if (/please sign in|not signed in|sign in to|unauthenticated|authentication required/i.test(`${result.stderr}\n${result.stdout}`)) {
    return false;
  }
  return null;
}

/** A Linux without a display (a server, a container): a sign-in there can't open a browser. */
const headless = () => process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;

/** An agent Octomerge Connect can't run: why, and what to do. */
function notInstalled(kind: AgentKind, context: ReportContext): AgentReport {
  const { version } = PINNED_AGENTS[kind], { downloadMB } = installSize(kind);
  const variable = overrideOf(kind);
  const unsupported = unsupportedReason(kind);
  const failure = context.failures?.get(kind);
  const running = context.installing?.has(kind) ?? false;
  const leftOut = !unsupported && !variable && !failure && !agentsToInstall(agentsDir()).includes(kind);
  // Its program isn't the one installed any more: Octomerge Connect installs it again by itself.
  const changed = kind === "antigravity" && !unsupported && !variable && !failure && installedDir(kind) !== null;
  // What the person can have installed: an agent left out, one that changed, and one whose install failed.
  const download = !unsupported && !variable && (leftOut || changed || failure || running) ? { download: { megabytes: downloadMB, ...(running ? { running } : failure ? { failed: true } : {}) } } : {};
  if (running) return { kind, installed: false, ...download };
  const detail =
    unsupported ??
    failure ??
    (leftOut ? `${AGENT_NAMES[kind]} ${version}: ${leftOutText(kind)}` : undefined) ??
    (changed ? `The program in ${versionDir(kind)} isn't ${AGENT_NAMES[kind]} ${version} any more: Octomerge Connect installs it again.` : undefined) ??
    (variable === "OTTI_CONNECT_HOME"
      ? `OTTI_CONNECT_HOME names ${process.env.OTTI_CONNECT_HOME}, which doesn't hold the Claude Agent SDK with @modelcontextprotocol/sdk and zod beside it.`
      : variable === "OTTI_CONNECT_CLAUDE"
        ? "OTTI_CONNECT_CLAUDE is set, so Octomerge Connect doesn't install Claude Code, and the Claude Agent SDK that runs it isn't installed: name a folder that holds it with OTTI_CONNECT_HOME."
        : variable
          ? `${variable} names ${process.env[variable]}, which isn't a program Octomerge Connect can run.`
          : `\`otti-connect start\` installs ${AGENT_NAMES[kind]} ${version} (a ${downloadMB} MB download), and so does \`otti-connect install\`.`);
  return { kind, installed: false, detail, ...download };
}

async function claudeReport(context: ReportContext): Promise<AgentReport> {
  const kind: AgentKind = "claude-code";
  const sdk = locateSdk();
  if (!sdk) return notInstalled(kind, context);
  const claude = claudeExecutable(sdk);
  if (!claude)
    return {
      kind,
      installed: false,
      detail: `The Claude Code build that the Claude Agent SDK brings for ${targetLabel(currentTarget())} is missing from ${sdk.home}: \`otti-connect install\` installs it again.`,
    };
  const program: Program = { file: claude, args: [], path: claude };
  const env = agentEnvironment(CLAUDE_REMOVED_ENV, CLAUDE_ADDED_ENV);
  // Another `claude` (OTTI_CONNECT_CLAUDE) says its own version; the SDK's build is the one its package names.
  const custom = !!process.env.OTTI_CONNECT_CLAUDE;
  const [version, status] = await Promise.all([
    !custom && sdk.claudeCodeVersion ? Promise.resolve(sdk.claudeCodeVersion) : runCommand(program, ["--version"], env).then((result) => versionOf(result.stdout)),
    runCommand(program, ["auth", "status"], env),
  ]);
  const signedIn = claudeLoggedIn(status);
  return {
    kind,
    installed: true,
    ...(version ? { version } : {}),
    signedIn,
    models: CLAUDE_MODELS,
    ...(signedIn === false
      ? { detail: `Not signed in: run \`${agentCommand(kind, "auth login", program)}\` in ${TERMINAL} on this agent host, Claude Code's own sign-in.` }
      : signedIn === null
        ? { detail: unanswered("claude auth status", status) }
        : {}),
  };
}

async function codexReport(context: ReportContext): Promise<AgentReport> {
  const kind: AgentKind = "codex";
  const codex = locateCodex();
  if (!codex) return notInstalled(kind, context);
  const env = agentEnvironment(CODEX_REMOVED_ENV);
  const [version, status, catalog] = await Promise.all([
    runCommand(codex, ["--version"], env),
    runCommand(codex, ["login", "status"], env),
    runCommand(codex, ["debug", "models"], env, MODELS_TIMEOUT_MS, CODEX_CATALOG_MAX),
  ]);
  if (version.failed) return { kind, installed: false, detail: `Codex is installed in ${codex.path}, but it doesn't run (${version.failed}).` };
  // `codex login status` exits 0 only when Codex is signed in.
  const signedIn = status.timedOut || status.failed ? null : status.code === 0;
  // The catalog is the signed-in account's: signed out, Codex prints the one it ships. On a transient failure (a
  // timeout, offline), what was reported before stays, so active chats don't lose it.
  const previous = context.previous?.find((agent) => agent.kind === kind && agent.installed)?.modelOptions;
  const listed = signedIn && catalog.code === 0 ? codexModelOptions(catalog.stdout, [...CODEX_MODELS, ...CODEX_DAYBREAK_MODELS], previous) : null;
  const offered = signedIn === false ? {} : (listed ?? previous ?? {});
  const models = [...CODEX_MODELS, ...CODEX_DAYBREAK_MODELS.filter((model) => offered[model]?.daybreak)];
  const modelOptions = Object.fromEntries(Object.entries(offered).filter(([model]) => models.includes(model)));
  return {
    kind,
    installed: true,
    ...(versionOf(version.stdout) ? { version: versionOf(version.stdout) } : {}),
    signedIn,
    models,
    ...(Object.keys(modelOptions).length ? { modelOptions } : {}),
    ...(signedIn === false
      ? { detail: `Not signed in: run \`${agentCommand(kind, headless() ? "login --device-auth" : "login", codex)}\` in ${TERMINAL} on this agent host, Codex's own sign-in.` }
      : signedIn === null
        ? { detail: unanswered("codex login status", status) }
        : {}),
  };
}

async function antigravityReport(context: ReportContext): Promise<AgentReport> {
  const kind: AgentKind = "antigravity";
  const agy = locateAgy();
  if (!agy) return notInstalled(kind, context);
  const env = agentEnvironment(AGY_REMOVED_ENV, AGY_ADDED_ENV);
  const [version, modelsResult] = await Promise.all([
    runCommand(agy, ["--version"], env),
    runCommand(agy, ["models"], env, MODELS_TIMEOUT_MS),
  ]);
  if (version.failed) return { kind, installed: false, detail: `Antigravity's CLI is installed in ${agy.path}, but it doesn't run (${version.failed}).` };
  const signedIn = antigravitySignedIn(modelsResult);
  const previousModels = context.previous?.find((agent) => agent.kind === kind && agent.installed)?.models;
  // On a transient failure (timeout, offline), keep previously reported models so active chats don't lose them.
  const models = signedIn === true ? antigravityModelsOf(modelsResult.stdout) : signedIn === null ? previousModels : undefined;
  return {
    kind,
    installed: true,
    ...(versionOf(version.stdout) ? { version: versionOf(version.stdout) } : {}),
    signedIn,
    ...(models?.length ? { models } : {}),
    ...(signedIn === false
      ? { detail: `Not signed in: run \`${agentCommand(kind, "acp --login", agy)}\` in ${TERMINAL} on this agent host, Antigravity's own sign-in.` }
      : signedIn === null
        ? {
            detail:
              modelsResult.timedOut || modelsResult.failed
                ? unanswered("agy models", modelsResult, MODELS_TIMEOUT_MS)
                : `\`agy models\` didn't return Antigravity's models: if it isn't signed in, run \`${agentCommand(kind, "acp --login", agy)}\` in ${TERMINAL} on this agent host, its own sign-in.`,
          }
        : {}),
  };
}

/** The three agents, checked at once: at most MODELS_TIMEOUT_MS. */
export async function detectAgents(context: ReportContext = {}): Promise<AgentReport[]> {
  const safe = (kind: AgentKind, check: (context: ReportContext) => Promise<AgentReport>) =>
    check(context).catch((error): AgentReport => ({ kind, installed: false, detail: `Octomerge Connect couldn't check ${AGENT_LABELS[kind]}: ${String((error as Error)?.message ?? error).slice(0, 300)}` }));
  return Promise.all([safe("claude-code", claudeReport), safe("codex", codexReport), safe("antigravity", antigravityReport)]);
}

/** The agents for the person, a line each, with what to do under one that can't run: `Claude Code   2.1.354    signed in`. */
export function describeAgents(agents: readonly AgentReport[]): string[] {
  return agents.flatMap((agent) => {
    const name = AGENT_LABELS[agent.kind].padEnd(12);
    const state = !agent.installed ? "not installed" : agent.signedIn === true ? "signed in" : agent.signedIn === false ? "not signed in" : "sign-in unknown";
    const line = `${name}  ${(agent.installed ? agent.version ?? "" : "").padEnd(9)}  ${state}`.trimEnd();
    return agent.detail && !(agent.installed && agent.signedIn === true) ? [line, `${" ".repeat(14)}${agent.detail}`] : [line];
  });
}
