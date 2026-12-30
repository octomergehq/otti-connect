import type { ChildProcess } from "node:child_process";
import type { StartMessage, ToolContent, ToolResultMessage, UserMessage } from "../protocol";
import type { Emit } from "../util";

/**
 * What an agent's turn gets: the start message, the way to the client, and
 * where it works. The conversation's files are never on this machine: the
 * agent's own file and shell tools are off, and the client's tools do that
 * work.
 */
export type AgentContext = {
  start: StartMessage;
  emit: Emit;
  /** The empty folder of its own the agent works in. */
  cwd: string;
};

/** One turn of an agent CLI, as the connector drives it. */
export interface AgentTurn {
  toolResult(message: ToolResultMessage): void;
  message(message: UserMessage): void;
  /** The client closed the input: the agent finishes, answers what still waits with an error, and exits. */
  close(): void;
  /** The connector's exit status, once the agent has exited. */
  readonly exited: Promise<number>;
}

export type AgentFactory = (context: AgentContext) => Promise<AgentTurn>;

export const AGENT_LABELS = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity" } as const;

/** A turn that already ended (the agent could not start): it only waits for the client to close the input. */
export function endedTurn(status: number): AgentTurn {
  return { toolResult() {}, message() {}, close() {}, exited: Promise.resolve(status) };
}

/** How long an agent's output is still read once its program has exited. */
const OUTPUT_END_MS = 2_000;

/**
 * The exit status of an agent's program, once its output has ended too. A program it started in the background, as Codex
 * does Git, can hold that output open longer, on Windows, where it inherits it: the turn doesn't wait for that one.
 */
export function programExit(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const done = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      resolve(code ?? (signal ? 1 : 0));
    };
    child.on("close", done);
    child.on("exit", (code, signal) => {
      timer = setTimeout(() => done(code, signal), OUTPUT_END_MS);
    });
  });
}

/** The answer a tool call gets when the turn ends before the client answered it. */
export const UNANSWERED: ToolResultMessage = {
  type: "tool_result",
  id: "",
  content: [{ type: "text", text: "Octomerge's run ended before this tool returned." }],
  isError: true,
};

/** A tool result's content as MCP content blocks. */
export function mcpContent(content: readonly ToolContent[]): Array<Record<string, unknown>> {
  const blocks = content.map((part) => (part.type === "image" ? { type: "image", data: part.data, mimeType: part.mediaType } : { type: "text", text: part.text }));
  return blocks.length ? blocks : [{ type: "text", text: "(no output)" }];
}
