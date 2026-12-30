import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { OWN_CALL_INPUT_MAX, OWN_CALL_OUTPUT_MAX, type ImageData, type ToolResultMessage } from "../protocol";
import { agentEnvironment, boundedValue, locateExecutable, storableText, textWithImageNote } from "../util";
import { type AgentFactory, endedTurn, mcpContent, programExit, UNANSWERED } from "./agent";
import { antigravityTools } from "./gemini-schema";
import type { ANTIGRAVITY } from "../versions";
import { agentCommand, pinnedProgram, type Program, TERMINAL } from "./pinned";
import { WINDOWS } from "../windows";

/**
 * Google Antigravity's CLI as `agy acp`, the Agent Client Protocol server
 * Zed, JetBrains IDEs and t3code drive (JSON-RPC 2.0 on stdio). The client's
 * tools reach it as an MCP server, `octomerge`, served over HTTP on the
 * loopback interface behind a token only this process and the CLI know
 * (`mcp_octomerge_*` to the CLI). The conversation's files are not on this
 * machine: a PreToolUse hook in the CLI's empty working folder denies its own
 * file and terminal tools (`denyOwnTools`). The `agy` is Octomerge Connect's
 * pinned install in the agents folder (src/install.ts); OTTI_CONNECT_AGY
 * names another, for development and tests.
 */

/** Variables that would replace the person's own Google sign-in. */
export const AGY_REMOVED_ENV = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_BASE_URL", "AGY_ADC_AUTH"];
/** Octomerge Connect's copy of agy stays at the version Octomerge tested: agy otherwise replaces itself with the newest one
 * in the background, as when it lists its models. agy 1.5.16 takes only `true` for that, not `1`. */
export const AGY_ADDED_ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
/** The version whose hooks were tried (`denyOwnTools`). A new pin fails the typecheck here until they were tried with it too,
 * on macOS, Linux and Windows: the hook as it is, missing, broken and too slow, each with a call that runs a command and one
 * that writes a file. */
export const HOOKS_TRIED_WITH: typeof ANTIGRAVITY.version = "1.5.16";
/** agy's own file and terminal tools (1.5.16), denied by the workspace's hook, and its tools that start other agents. */
const OWN_FILE_TOOLS = "^(run_command|read_file|edit_file|write_file|manage_task|run_workflow|view_file|write_to_file|replace_file_content|multi_replace_file_content|list_dir|find_by_name|grep_search|invoke_subagent|swarm)$";
/** On Windows, the variable that tells the hook which Node.js to run on. */
const HOOK_NODE = "OTTI_CONNECT_NODE";
/** What the hook's script exits with to allow a call, and to deny an agent a workspace of its own. It denies with anything
 * else, whatever that comes from. */
const ALLOWED = 42, NO_COPY = 43;

type Input = { text: string; images: readonly ImageData[] };
type Request = { kind: "initialize" | "session" | "resume" | "prompt" } | { kind: "config"; configId: string; value: string; next: string[] };

/** A call of the client's tools as the CLI announces it: the CLI's own calls are reported, not these. */
const isClientCall = (update: Record<string, any>) => /\bmcp_octomerge_/.test(String(update.title ?? ""));

/** One of the agent's own tool calls: its tool name and arguments, with the command, file or query it acts on. */
function callOf(update: Record<string, any>) {
  const name = typeof update.name === "string" && update.name ? update.name : String(update.kind ?? "tool");
  const raw = update.args ?? update.rawInput;
  const args: Record<string, unknown> = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value : undefined);
  const command = text(args.CommandLine), path = text(args.Path ?? args.AbsolutePath ?? args.TargetFile), query = text(args.query ?? args.Query);
  return {
    name,
    input: boundedValue({
      ...(command ? { command } : {}),
      ...(path ? { path } : {}),
      ...(query ? { query } : {}),
      ...(!command && !path && !query && text(update.title) ? { description: update.title } : {}),
      args,
    }, OWN_CALL_INPUT_MAX),
  };
}

function outputOf(update: Record<string, any>) {
  const parts: string[] = [];
  for (const entry of Array.isArray(update.content) ? update.content : []) {
    if (entry?.type === "content" && entry.content?.type === "text") parts.push(String(entry.content.text ?? ""));
    else if (entry?.type === "diff") parts.push(`${entry.path ?? ""}\n${entry.newText ?? ""}`);
    else if (entry?.type === "terminal") parts.push(`(terminal ${String(entry.terminalId ?? "")})`);
  }
  return {
    text: String(boundedValue(parts.join("\n"), OWN_CALL_OUTPUT_MAX) ?? ""),
    ...(update.status === "failed" ? { isError: true } : {}),
    ...(update.rawOutput !== undefined ? { details: boundedValue(update.rawOutput, OWN_CALL_OUTPUT_MAX) } : {}),
  };
}

/** The `agy` a turn runs: OTTI_CONNECT_AGY (a path, or a name on the PATH), else Octomerge Connect's pinned install. */
export function locateAgy(): Program | null {
  const custom = process.env.OTTI_CONNECT_AGY;
  if (custom) {
    const file = locateExecutable([custom]);
    return file ? { file, args: [], path: file } : null;
  }
  return pinnedProgram("antigravity");
}

/** Quotes one argv token for `sh -c`, which runs a hook's `command` on macOS and Linux. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * A PreToolUse hook in the agent's own working folder that denies agy's own
 * file and terminal tools, except read_file / view_file on files Antigravity
 * itself spilled into this conversation's `<artifactDirectoryPath>/.system_generated/steps/`
 * folder (such as truncated MCP tool outputs or saved media). Hooks are the
 * workspace's own configuration: nothing of the person's is changed.
 *
 * Every string argument of the call that names or looks like a path must be
 * such a file (agy's tools take `Path` or `AbsolutePath`, and a call can carry
 * both): an absolute path without `..`, whose real path (symbolic links
 * resolved, in the file system's own case) is a regular file strictly inside
 * the real path of that folder. Anything else, a malformed input included, is
 * denied.
 *
 * A subagent has the hooks of the workspace it works in: it may use this one,
 * not a copy, which would have none.
 *
 * So is a call whose hook fails. The shell that runs the hook gives the answer
 * and allows only on the script's own exit code for it, whatever becomes of
 * the script: an upgrade of Node.js may take the one this runs on from disk
 * during a turn. And agy itself denies the call when a hook exits with an
 * error, prints something else or runs out of time, up to 1.5.24: Octomerge
 * Connect stays below 1.5.25 for that (HOOKS_TRIED_WITH).
 *
 * agy runs the hook's `command` with `sh -c`, and on Windows with `cmd /c` in
 * the folder of its hooks.json. There the command is only the name of a batch
 * file beside it, so that nothing in a path (a space, `&`, `%`) can be read as
 * cmd's own: the file gets the path of Node.js from a variable and its own
 * from cmd.
 */
export function denyOwnTools(cwd: string): void {
  const reason = "On this machine your own file and terminal tools are turned off: the files and commands of this conversation are on its worker. Use the tools of the MCP server octomerge instead (mcp_octomerge_shell, mcp_octomerge_read, mcp_octomerge_write, mcp_octomerge_edit, mcp_octomerge_grep, mcp_octomerge_find, mcp_octomerge_ls). Local read_file is allowed only for Antigravity's own .system_generated/steps/ spill files of this conversation.";
  const allow = JSON.stringify({ decision: "allow" });
  const deny = JSON.stringify({ decision: "deny", reason });
  const denyCopy = JSON.stringify({ decision: "deny", reason: 'On this machine another agent works in your own workspace: call it again without a workspace of its own ("inherit").' });
  const agentsDir = join(cwd, ".agents");
  const hookScript = join(agentsDir, "octomerge-hook.mjs");
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(hookScript, [
    'import { readFileSync, realpathSync, statSync } from "node:fs";',
    'import { isAbsolute, relative, resolve, sep } from "node:path";',
    `const ALLOWED = ${ALLOWED}, NO_COPY = ${NO_COPY}, DENIED = 1;`,
    "function spillFile(requested, spillRoot) {",
    '  if (!requested || !isAbsolute(requested) || requested.split(/[\\\\/]+/).includes("..")) return false;',
    "  // Looking up a network path signs in to the computer it names: only a path on a drive is looked up.",
    '  if (process.platform === "win32" && !/^[a-z]:[\\\\/]/i.test(requested)) return false;',
    "  const target = realpathSync.native(requested);",
    "  if (!statSync(target).isFile()) return false;",
    "  const rel = relative(spillRoot, target);",
    '  return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);',
    "}",
    "function allowSpillRead(name, args, artifactDir) {",
    '  if (name !== "read_file" && name !== "view_file") return false;',
    '  if (typeof artifactDir !== "string" || !artifactDir || !isAbsolute(artifactDir)) return false;',
    "  const paths = [];",
    "  for (const [key, value] of Object.entries(args)) {",
    '    if (value !== null && typeof value === "object") return false;',
    '    if (typeof value === "string" && (/path|file|uri|dir/i.test(key) || /[\\\\/~]/.test(value))) paths.push(value);',
    "  }",
    "  if (!paths.length) return false;",
    "  try {",
    '    const spillRoot = realpathSync.native(resolve(artifactDir, ".system_generated", "steps"));',
    "    return paths.every((requested) => spillFile(requested, spillRoot));",
    "  } catch {",
    "    return false;",
    "  }",
    "}",
    "function decide(input) {",
    "  const name = input?.toolCall?.name, args = input?.toolCall?.args ?? {};",
    '  if (typeof args !== "object" || Array.isArray(args)) return DENIED;',
    '  if (name !== "invoke_subagent" && name !== "swarm") return allowSpillRead(name, args, input?.artifactDirectoryPath) ? ALLOWED : DENIED;',
    '  const own = (value) => !!value && typeof value === "object" && Object.entries(value).some(([key, inner]) => (/workspace/i.test(key) && inner !== "inherit" && inner !== "" && inner !== null) || own(inner));',
    "  return own(args) ? NO_COPY : ALLOWED;",
    "}",
    "process.exitCode = DENIED;",
    "try {",
    '  const raw = readFileSync(0, "utf8");',
    "  if (raw.trim()) process.exitCode = decide(JSON.parse(raw));",
    "} catch {",
    "  // Denied.",
    "}",
    "",
  ].join("\n"));
  if (WINDOWS)
    writeFileSync(join(agentsDir, "octomerge-hook.cmd"), [
      "@echo off",
      "setlocal DisableDelayedExpansion",
      `"%${HOOK_NODE}%" "%~dp0octomerge-hook.mjs" >nul`,
      `if errorlevel ${NO_COPY + 1} goto deny`,
      `if errorlevel ${NO_COPY} goto copy`,
      `if errorlevel ${ALLOWED} goto allow`,
      ":deny",
      `echo ${deny}`,
      "exit /b 0",
      ":copy",
      `echo ${denyCopy}`,
      "exit /b 0",
      ":allow",
      `echo ${allow}`,
      "exit /b 0",
      "",
    ].join("\r\n"));
  const answer = (text: string) => `printf '%s\\n' ${shellQuote(text)}`;
  const command = WINDOWS
    ? ".\\octomerge-hook.cmd"
    : `${shellQuote(process.execPath)} ${shellQuote(hookScript)} >/dev/null; case $? in ${ALLOWED}) ${answer(allow)};; ${NO_COPY}) ${answer(denyCopy)};; *) ${answer(deny)};; esac`;
  writeFileSync(join(agentsDir, "hooks.json"), `${JSON.stringify({
    "octomerge-own-tools-off": {
      PreToolUse: [{ matcher: OWN_FILE_TOOLS, hooks: [{ type: "command", command, timeout: 10 }] }],
    },
  }, null, 2)}\n`);
}

/** agy's environment in a turn, without what the hook's shell would take from it: a function that the person's shell exports
 * could answer in place of the shell's own `printf`, and options could keep it from answering at all. */
function turnEnvironment(): Record<string, string> {
  const shells = ["ENV", "BASH_ENV", "SHELLOPTS", "BASHOPTS"];
  const added = { ...AGY_ADDED_ENV, ...(WINDOWS ? { [HOOK_NODE]: process.execPath } : {}) };
  // Bash hands a function on as a variable whose value starts with `() {`.
  return Object.fromEntries(Object.entries(agentEnvironment(AGY_REMOVED_ENV, added)).filter(([name, value]) => !shells.includes(name) && !value.startsWith("() {")));
}

export const antigravityAgent: AgentFactory = async ({ start, emit, cwd }) => {
  const agy = locateAgy();
  if (!agy) {
    emit({ type: "error", code: "cli_missing", message: "Antigravity's CLI isn't installed for Octomerge Connect on this computer. Octomerge Connect installs it when it starts (`otti-connect install` installs it now); then send the message again." });
    return endedTurn(127);
  }
  denyOwnTools(cwd);

  const { offered, left } = antigravityTools(start.tools);
  // The client's tool calls the CLI waits for, by the id of their `tool_call`.
  const waiting = new Map<string, (result: ToolResultMessage) => void>();
  let calls = 0;
  let ended = false;
  const token = randomBytes(24).toString("hex");

  // The client's tools as a minimal MCP server (streamable HTTP, JSON responses, no sessions).
  const server = createServer((request, response: ServerResponse) => {
    if (request.headers.authorization !== `Bearer ${token}`) return void response.writeHead(401).end();
    if (request.method !== "POST") return void response.writeHead(405, { Allow: "POST" }).end();
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      let message: Record<string, any>;
      try {
        message = JSON.parse(raw);
      } catch {
        return void response.writeHead(400).end();
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) return void response.writeHead(400).end();
      // Notifications and responses: accepted.
      if (message.id === undefined || message.method === undefined) return void response.writeHead(202).end();
      const reply = (body: Record<string, unknown>) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }));
      };
      const params = message.params ?? {};
      switch (message.method) {
        case "initialize":
          return reply({ result: { protocolVersion: params.protocolVersion || "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "octomerge", version: "1" } } });
        case "ping":
          return reply({ result: {} });
        case "tools/list":
          return reply({ result: { tools: offered } });
        case "tools/call": {
          const id = `call-${++calls}`;
          const answer = (result: ToolResultMessage) => reply({ result: { content: mcpContent(result.content), isError: result.isError === true } });
          if (ended) return answer(UNANSWERED);
          waiting.set(id, answer);
          response.on("close", () => waiting.delete(id));
          emit({ type: "tool_call", id, name: String(params.name ?? ""), input: params.arguments ?? {} });
          return;
        }
        default:
          return reply({ error: { code: -32601, message: "Method not found" } });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const mcpServer = { type: "http", name: "octomerge", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, headers: [{ name: "Authorization", value: `Bearer ${token}` }] };

  const child = spawn(agy.file, [...agy.args, "acp", "--dangerously-skip-permissions", "--disable-telemetry"], { cwd, env: turnEnvironment(), stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  child.stdin.on("error", () => {});
  const send = (message: unknown) => {
    if (!child.stdin.destroyed && child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  let rpc = 1;
  const requests = new Map<number, Request>();
  const request = (method: string, params: unknown, kind: Request) => {
    const id = rpc++;
    requests.set(id, kind);
    send({ jsonrpc: "2.0", id, method, params });
  };

  let session: string | undefined;
  /** Prompts sent and not answered. */
  let turns = 0;
  const queued: Input[] = [{ text: start.message.text, images: start.message.images ?? [] }];
  let promptImages = false;
  let failed = false;
  /** The session is set up (its model and thinking level too): messages go to it as prompts. */
  let ready = false;
  const open = new Map<string, { name: string; input: unknown }>();
  /** Latest context window occupancy from `usage_update.used`, distinct from cumulative `session/prompt` totals. */
  let lastContextTokens: number | undefined;

  const end = (event: Parameters<typeof emit>[0]) => {
    if (failed) return;
    if (event.type === "error") failed = true;
    emit(event);
  };
  const instructions = [
    start.instructions,
    "How Octomerge's tools reach you here: they are the tools of the MCP server `octomerge` (named mcp_octomerge_*). When mcp_octomerge_read, mcp_octomerge_grep, mcp_octomerge_find, mcp_octomerge_ls, mcp_octomerge_shell or mcp_octomerge_shell_poll returns a partial page, follow its continuation or nextOffset cursor to read the rest before editing or concluding. If Antigravity truncates a large MCP tool output or saves media into this conversation's .system_generated/steps/ directory, you may use read_file on that exact .system_generated/steps/ path; all other local file and terminal tools remain disabled.",
    "Your own search_web works here too.",
    ...(left.length ? [`Antigravity's CLI takes only part of a large MCP server's tools, so these of Octomerge's tools are not offered to you here: ${left.join(", ")}.`] : []),
  ].join("\n\n");
  const sessionParams = () => ({ cwd, mcpServers: [mcpServer], _meta: { antigravity: { systemPrompt: { append: instructions } } } });
  const prompt = () => {
    const next = queued.splice(0);
    if (!next.length || !session) return;
    const images = next.flatMap((input) => input.images);
    const text = next.map((input) => input.text).join("\n\n");
    turns++;
    request("session/prompt", {
      sessionId: session,
      prompt: [
        { type: "text", text: promptImages ? text : textWithImageNote(text, images.length, "Antigravity's CLI does not take images in a message") },
        ...(promptImages ? images.map((image) => ({ type: "image", data: image.data, mimeType: image.mediaType })) : []),
      ],
    }, { kind: "prompt" });
  };
  /** After the session: its model and thinking level, then the turn's prompt. */
  const configure = (options: string[]) => {
    const [first, ...rest] = options;
    if (!first) {
      ready = true;
      return prompt();
    }
    const [configId, value] = first.split("=", 2) as [string, string];
    request("session/set_config_option", { sessionId: session, configId, value }, { kind: "config", configId, value, next: rest });
  };
  const configOptions = () => [...(start.agent.model ? [`model=${start.agent.model}`] : []), ...(start.agent.effort ? [`thought_level=${start.agent.effort}`] : [])];

  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined);

  /**
   * `agy acp`'s `usage_update` notifications carry live context-window occupancy
   * (`used` / `size`), not per-step billed token counts or prompt-cache reads.
   * Report them as context-only updates (`inputTokens: 0, outputTokens: 0,
   * contextTokens: used`) so the chat context meter updates on every step
   * without writing intermediate uncached rows that would double-count against
   * the cumulative `session/prompt` total emitted at prompt completion.
   */
  const emitContextUsage = (usedValue: unknown) => {
    const used = num(usedValue);
    if (!used) return;
    lastContextTokens = used;
    emit({ type: "usage", inputTokens: 0, outputTokens: 0, contextTokens: used });
  };

  const emitPromptUsage = (usage: Record<string, any> | undefined) => {
    const rawInput = num(usage?.inputTokens);
    const rawOutput = num(usage?.outputTokens) ?? 0;
    const thoughtTokens = num(usage?.thoughtTokens) ?? 0;
    const outputTokens = rawOutput + thoughtTokens;
    const cacheReadTokens = num(usage?.cachedReadTokens);
    const cacheWriteTokens = num(usage?.cachedWriteTokens);
    const totalTokens = num(usage?.totalTokens);
    // agy's session/prompt usage reports uncached inputTokens separately from cachedReadTokens/cachedWriteTokens
    // (inputTokens + cachedReadTokens + outputTokens === totalTokens), while UsageEvent.inputTokens is total input
    // tokens (including cache reads and writes, matching claude.ts). Check totalTokens so an inclusive future agy
    // payload is not double-counted.
    const cacheTokens = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
    const inputIncludesCache =
      rawInput !== undefined && cacheTokens > 0 && rawInput >= cacheTokens && totalTokens !== undefined && rawInput + cacheTokens + rawOutput > totalTokens;
    const inputTokens = rawInput !== undefined ? (inputIncludesCache ? rawInput : rawInput + cacheTokens) : 0;
    if (!inputTokens && !outputTokens && cacheReadTokens === undefined && cacheWriteTokens === undefined) return;
    emit({
      type: "usage",
      inputTokens,
      outputTokens,
      ...(lastContextTokens !== undefined ? { contextTokens: lastContextTokens } : {}),
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    });
  };

  function response(message: Record<string, any>) {
    const kind = requests.get(Number(message.id));
    if (!kind) return;
    requests.delete(Number(message.id));
    const error = message.error ? storableText(String(message.error.message ?? JSON.stringify(message.error))) : null;
    switch (kind.kind) {
      case "initialize":
        if (error) return end({ type: "error", code: "agent_failed", message: `Antigravity refused Octomerge's setup: ${error}` });
        promptImages = message.result?.agentCapabilities?.promptCapabilities?.image === true;
        if (start.session) request("session/resume", { sessionId: start.session, ...sessionParams() }, { kind: "resume" });
        else request("session/new", sessionParams(), { kind: "session" });
        return;
      case "resume":
        if (error) {
          // The session is gone from this machine: a new one.
          request("session/new", sessionParams(), { kind: "session" });
          return;
        }
        session = start.session;
        emit({ type: "session", id: session!, resumed: true });
        return configure(configOptions());
      case "session": {
        if (error) return end({ type: "error", code: /auth/i.test(error) ? "not_signed_in" : "agent_failed", message: /auth/i.test(error)
          ? `Antigravity is not signed in on the computer Octomerge Connect runs on (${error}). Sign in there with \`${agentCommand("antigravity", "acp --login", agy)}\` in ${TERMINAL}, then send the message again.`
          : `Antigravity could not start its session: ${error}` });
        const id = message.result?.sessionId;
        if (typeof id !== "string") return end({ type: "error", code: "agent_failed", message: "Antigravity started no session" });
        session = id;
        emit({ type: "session", id, resumed: false });
        return configure(configOptions());
      }
      case "config":
        if (error && kind.configId === "model") {
          return end({ type: "error", code: "agent_failed", message: `Antigravity could not use model ${kind.value}: ${error}` });
        }
        return configure(kind.next);
      case "prompt": {
        turns = Math.max(0, turns - 1);
        emitPromptUsage(message.result?.usage);
        if (error) return end({ type: "turn_end", stopReason: "error", error: `Antigravity's turn failed: ${error}` });
        if (turns > 0) return;
        // Messages that waited for the turn start the next one.
        if (queued.length && session) return prompt();
        const reason = String(message.result?.stopReason ?? "end_turn");
        return end(reason === "end_turn" ? { type: "turn_end", stopReason: reason }
          : reason === "cancelled" ? { type: "turn_end", stopReason: reason, error: "Antigravity's turn was cancelled." }
          : reason === "refusal" ? { type: "turn_end", stopReason: reason, error: "Antigravity refused to continue.", refusal: {} }
          : { type: "turn_end", stopReason: reason, error: `Antigravity ended the turn early (${reason}).` });
      }
    }
  }

  function update(params: Record<string, any>) {
    const change = params.update ?? {};
    switch (change.sessionUpdate) {
      case "agent_message_chunk":
        if (change.content?.type === "text" && change.content.text) emit({ type: "text", text: storableText(String(change.content.text)), block: String(change.messageId ?? "") });
        return;
      case "agent_thought_chunk":
        if (change.content?.type === "text" && change.content.text) emit({ type: "thinking", text: storableText(String(change.content.text)) });
        return;
      case "tool_call":
      case "tool_call_update": {
        const id = typeof change.toolCallId === "string" ? change.toolCallId : null;
        if (!id) return;
        let call = open.get(id);
        if (!call && change.sessionUpdate === "tool_call" && !isClientCall(change)) {
          call = callOf(change);
          open.set(id, call);
          emit({ type: "tool_started", id, name: call.name, input: call.input });
        }
        if (call && (change.status === "completed" || change.status === "failed")) {
          open.delete(id);
          emit({ type: "tool_completed", id, name: call.name, input: call.input, output: outputOf(change) });
        }
        return;
      }
      case "usage_update": {
        emitContextUsage(change.used);
        return;
      }
      default:
        return;
    }
  }

  /** A request of the agent's, answered at once: no client methods are served, and permissions are skipped at launch. */
  function agentRequest(message: Record<string, any>) {
    const id = message.id, params = message.params ?? {};
    if (message.method === "session/request_permission") {
      // One that still comes is allowed as asked.
      const options = Array.isArray(params.options) ? params.options : [];
      const allow = options.find((option: any) => String(option?.kind ?? "").startsWith("allow")) ?? options[0];
      return send({ jsonrpc: "2.0", id, result: allow ? { outcome: { outcome: "selected", optionId: allow.optionId } } : { outcome: { outcome: "cancelled" } } });
    }
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Octomerge does not handle ${String(message.method)}` } });
  }

  createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    let message: Record<string, any>;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    if (message.id !== undefined && message.method === undefined) response(message);
    else if (typeof message.method === "string" && message.id !== undefined) agentRequest(message);
    else if (message.method === "session/update") update(message.params ?? {});
  });

  const exited = new Promise<number>((resolve) => {
    child.on("error", (error) => {
      end({ type: "error", code: "agent_failed", message: `Antigravity's CLI could not start: ${storableText(error.message)}` });
      server.close();
      resolve(1);
    });
    void programExit(child).then((status) => {
      server.close();
      resolve(status);
    });
  });

  request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: "octomerge", title: "Octomerge", version: "1" },
  }, { kind: "initialize" });

  return {
    toolResult(message) {
      const answer = waiting.get(message.id);
      if (!answer) return;
      waiting.delete(message.id);
      answer(message);
    },
    message(message) {
      queued.push({ text: message.text, images: message.images ?? [] });
      // agy steers a running turn with the next prompt (1.5 and newer); an
      // idle session takes it as its next prompt at once. Before the session
      // is set up it waits.
      if (ready && !failed) prompt();
    },
    close() {
      ended = true;
      for (const answer of waiting.values()) answer(UNANSWERED);
      waiting.clear();
      child.stdin.end();
    },
    exited,
  };
};
