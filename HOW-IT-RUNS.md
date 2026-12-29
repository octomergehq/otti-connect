# How Octomerge Connect runs your agents

Octomerge Connect runs the coding agents you already use on your own computer,
signed in as you, and brings them into your Octomerge chats.

- **Each agent's own program, unmodified.** Octomerge Connect runs the agent as its
  maker publishes it, on your computer, at the version Octomerge tested with
  that version of Octomerge Connect ([The agents](README.md#the-agents)).
- **Your own sign-in, through the agent's own flow.** You sign in to each
  agent once, with the agent's own command and its maker's own sign-in flow,
  in a terminal on your computer
  ([Sign in to the agents](README.md#sign-in-to-the-agents)).
- **No sign-in passes through Octomerge Connect.** It has no sign-in of its own for
  any agent, and never reads, stores or relays a sign-in, a code or a token.
  Each agent uses the sign-in it keeps on your computer.
- **Your sign-in only.** It removes the variables that would make an agent
  use something else (API keys, other endpoints) from the agent's environment.
- **Nothing is shared or pooled.** Your agents serve your own chats only.
- **The chat's files stay on the chat's worker.** Each agent works in an
  empty folder of its own with its own file and shell tools off, and uses
  Octomerge's tools instead, which run on the chat's worker.
- **Each agent searches the web itself.** Its own web search stays on, on your
  plan.

## Each agent

| Agent | Sign in with | How Octomerge Connect runs it |
| --- | --- | --- |
| Claude Code | `claude auth login` | Through the Claude Agent SDK, which runs Anthropic's unmodified Claude Code. Octomerge's tools are an in-process MCP server. |
| Codex | `codex login` | Codex's own `codex app-server`, the JSON-RPC interface Codex offers for integrations. Octomerge's tools are dynamic tools. Fast mode and Daybreak are there only where OpenAI offers them to your account. |
| Antigravity's CLI | `agy acp --login` | `agy acp`, the Agent Client Protocol server of Google's unmodified program. Its own file and terminal tools are turned off with a hook (allowing `read_file` only on Antigravity's own `.system_generated/steps/` spill files for that conversation), and Octomerge's tools are an MCP server on the loopback interface; hooks and MCP servers are Antigravity's own settings. |
