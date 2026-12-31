<p align="center"><img src="assets/otti-connect-mark.svg" width="132" alt="Octomerge Connect"></p>

# Octomerge Connect

**Bring your own agents to Octomerge.** Octomerge Connect is an open-source
connector, built by Octomerge and the community. It runs the coding agents you
already use, Claude Code, Codex and Google Antigravity's CLI, on your own
computer, signed in as you, and brings them into your
[Octomerge](https://octomerge.dev) chats, next to every other model, while
their commands and file edits run on the chat's worker.

Octomerge talks to connectors through an open protocol, the
[Octomerge connector protocol](PROTOCOL.md). Octomerge Connect is one connector;
anyone can build another, for these agents or any other
([Build your own connector](#build-your-own-connector)).

## Run it

You need [Node.js](https://nodejs.org) 18 or later, with npm, on macOS, Linux
or Windows 10 or later.

```sh
npx --registry https://npm.octomerge.dev @octomerge/otti-connect@latest
```

On Windows, in PowerShell or the Command Prompt, type `npx.cmd` instead of
`npx`:

```powershell
npx.cmd --registry https://npm.octomerge.dev @octomerge/otti-connect@latest
```

That is the whole setup:

1. **It signs the computer in to Octomerge**: it shows a code and an address,
   and you approve the code in your browser, where you're signed in to
   Octomerge. The computer is then one of your **agent hosts**, under
   Settings → Your agents. The sign-in is saved in
   `~/.otti-connect/connect.json` (`~` is your home folder, on Windows too),
   readable only by you, and Octomerge Connect never prints it.
2. **Meanwhile, the first time, it installs the agents you use** on that
   computer, at the versions Octomerge tests with it
   ([The agents](#the-agents)): 100 to 240 MB to download for each. Later
   starts use them.
3. **It runs.** It asks each agent's own status command whether it is signed
   in, tells Octomerge, and waits for turns: your chats run their agent here
   while it runs. It prints a line when a turn starts and ends, never what the
   turn was asked. Stop it with Ctrl+C. While turns run, the computer doesn't
   go to sleep by itself ([Staying awake](#staying-awake)).

Then [sign in to each agent](#sign-in-to-the-agents) you want to use, once.
Octomerge Connect checks the agents again every three minutes, and at once when
you open Settings → Your agents or come back to it, or press **Check again**
there: a sign-in you just made shows within seconds.

## How it works

```text
  Octomerge ◀── agent host API (HTTPS) ── otti-connect ──▶ Claude Code  (Claude Agent SDK)
  (your chat)   the connector protocol,    on your computer ─▶ Codex        (codex app-server)
      │         one process per turn                         ─▶ Antigravity  (agy acp)
      │  Octomerge's tool calls: shell, read, write, edit, grep, find, ls …
      ▼
  the chat's worker, where the files are and the commands run
```

- Octomerge Connect connects your computer to Octomerge over HTTPS, through the
  [agent host API](PROTOCOL.md#the-agent-host-api), and runs one
  `otti-connect turn` process per turn, which speaks the
  [connector protocol](PROTOCOL.md) with Octomerge as JSON lines. Octomerge
  Connect speaks each agent's own protocol: the Claude Agent SDK for Claude
  Code, `codex app-server` (JSON-RPC) for Codex, and the Agent Client
  Protocol (`agy acp`) for Antigravity's CLI. Nothing an agent speaks reaches
  Octomerge, and Octomerge's server knows nothing about how an agent is
  driven.
- The chat's files are never on your computer. The agent works in an empty
  folder of its own, with its own file and shell tools off, and does that work
  with Octomerge's tools: an in-process MCP server for Claude Code, dynamic
  tools for Codex, and an MCP server on the loopback interface for
  Antigravity. Each call goes back to Octomerge, which runs it on the chat's
  worker and returns the result. The agent's own web search stays on.
- Messages you send while the agent works reach it mid-turn, images
  included; Stop ends the turn, and the agent's session carries on into the
  next one.

## The agents

Octomerge Connect runs its own copy of each agent, at the version Octomerge has
tested with that version of Octomerge Connect, unmodified, as its maker publishes
it:

| Agent | Version | From | Driven through | Octomerge's tools as | Download, on disk |
| --- | --- | --- | --- | --- | --- |
| Claude Code | 2.1.354 | the Claude Agent SDK 0.3.354, which brings it, from npm | the Agent SDK's `query()`, streaming input | an in-process MCP server, `octomerge` | 190 MB, 450 MB |
| Codex | 0.177.3 | `@openai/codex` from npm | `codex app-server` (JSON-RPC 2.0) | dynamic tools | 180 MB, 450 MB |
| Antigravity's CLI | 1.5.16 | Google's release, checked against its SHA-512 | `agy acp` (Agent Client Protocol) | an MCP server on the loopback interface | 100 MB, 280 MB (Windows: 240 MB, 240 MB) |

- **Only the ones you use.** Octomerge Connect installs an agent that is used on
  the computer: its own folder is in your home folder (`~/.claude`, `~/.codex`,
  `~/.gemini/antigravity-cli`), or its program is installed. It only looks
  whether they are there, and reads nothing in them. When it finds none of the
  three, it installs all of them. To get another one, press **Download** beside
  it in Settings → Your agents, or run `otti-connect install codex` (or
  `claude-code`, `antigravity`). One that you begin to use later comes by itself
  within a few minutes.
- **Where they live.** In `~/.otti-connect/agents/`, a folder per agent and
  version: `claude-code/2.1.354/`, `codex/0.177.3/`, `antigravity/1.5.16/`.
  Octomerge Connect installs them with npm (from npm's public registry,
  registry.npmjs.org) and from Google's release bucket, into a temporary
  folder that it renames into place once the install is complete and
  checked, so a half install is never used.
- **What npm installs is fixed.** Claude Code and Codex come with other
  packages, about 100 for Claude Code. Each release of Octomerge Connect names
  every one of them with its version and SHA-512 ([`src/agents/locks/`](src/agents/locks)),
  so every computer gets the packages it was tested with, never a newer one,
  and one that was changed on the way isn't installed.
- **Updates.** Published releases of Octomerge Connect update themselves
  automatically when idle (waiting for any running turns to finish before
  restarting), and refresh any newly pinned agent versions on startup.
  Pass `--no-auto-update` to turn automatic updates off (`--auto-update` turns
  them back on; the choice is saved in `~/.otti-connect/updates/settings.json`).
  In Docker, self-updates are off (`OTTI_CONNECT_NO_AUTO_UPDATE=1`): pull the
  newer image instead. The agents don't update themselves inside
  `~/.otti-connect/agents/`: Octomerge Connect turns their own updates off for its
  copies, and puts back a copy that changed anyway at its next start
  (Antigravity's within minutes).
- **Your own installs stay as they are.** Octomerge Connect never runs, changes or
  updates the `claude`, `codex` or `agy` you installed yourself. Both use the
  same sign-ins, which live in your home folder, not in the program.
- `otti-connect install` installs them without connecting, all of them or the
  ones you name, and
  `otti-connect status` shows them with their sign-ins.

## Sign in to the agents

Sign in to each agent you want to use, once, with the agent's own command and
its maker's own sign-in flow, in a terminal on the computer:

```sh
claude auth login
codex login                 # on a computer without a browser: codex login --device-auth
agy acp --login
```

These are the agents' own programs: yours, if you installed them, or
Octomerge Connect's copies, which use the same sign-ins. If you haven't installed
an agent yourself, run Octomerge Connect's copy by its path; `otti-connect status`
prints the exact command, such as:

```sh
~/.otti-connect/agents/codex/0.177.3/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex login
~/.otti-connect/agents/antigravity/1.5.16/agy acp --login
~/.otti-connect/agents/claude-code/2.1.354/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude auth login
```

(Claude Code's and Codex's programs sit in a package for your platform:
`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`,
`win32-arm64`. On Windows the programs end in `.exe`, and `otti-connect
status` prints each command as PowerShell takes it.)

Octomerge Connect has no sign-in command of its own for any agent, and nothing
relays a sign-in code: you run each agent's own sign-in yourself.

## Codex's Fast mode and Daybreak

Octomerge's model menu offers them for the Codex models that OpenAI offers
them for on the ChatGPT account you signed in to:

- **Fast** is Codex's Fast mode: the same model answers faster and uses more
  of your plan.
- **Daybreak** refuses less in authorized security work, for accounts that
  OpenAI approved for it. For such an account the menu also lists GPT-6 Sol.

What a chat chooses there is what its turns run with, whatever Codex's own
settings on the computer say. Octomerge Connect asks Codex what the account is
offered whenever it checks its agents, with `codex debug models`.

## Your sign-ins

- Each agent uses the sign-in it has on the computer: in `~/.claude`,
  `~/.codex`, `~/.gemini` or the system keychain. Octomerge Connect never reads,
  copies or sends a sign-in, and Octomerge never stores a token.
- It removes the variables that would replace a sign-in (API keys, other
  endpoints) from each agent's environment, so a chat never runs on an API
  key by accident.
- One person's agents serve that person's chats only: Octomerge Connect has no way
  to share or pool accounts.

[HOW-IT-RUNS.md](HOW-IT-RUNS.md) has these facts on one page, agent by agent.

## Staying awake

While turns run, Octomerge Connect keeps the computer from going to sleep by itself,
on battery too: a computer that sleeps loses the turns that run there. The
screen may turn off. Closing a laptop's lid, or choosing Sleep, still puts it to
sleep. A turn whose chat only waits, for you, another agent or a time, doesn't
keep it awake. Half a minute after the last turn the computer may sleep again,
and at once when Octomerge Connect stops.

It is on by default. Turn it off with **Keep awake while agents work** in
Settings → Your agents, or with `--no-keep-awake`. It is one setting of the
computer, saved in `~/.local/share/otti-computer/settings.json`: Octomerge's
other programs there follow it too.

It works on macOS, on Windows, in WSL, where it keeps Windows awake, and on a
Linux desktop with GNOME, KDE Plasma, Xfce, Cinnamon, MATE or Budgie. A server or a container
doesn't go to sleep by itself: there it does nothing.

## Commands

| Command | |
| --- | --- |
| `otti-connect`, `otti-connect start` | Signs the computer in if it isn't, installs the agents you use that it lacks, connects it and runs its turns |
| `otti-connect status` | The agents, their versions and sign-ins, and this computer's sign-in to Octomerge, without connecting |
| `otti-connect install` | Installs the agents without connecting |
| `otti-connect logout` | Forgets this computer's sign-in and revokes it in Octomerge |
| `otti-connect --version` | Octomerge Connect's version and the protocol version it speaks |

With `npx`, put the command after the package:
`npx --registry https://npm.octomerge.dev @octomerge/otti-connect@latest status`.
(`@latest` makes npx check for a newer release instead of running the copy it
cached.)

| Option | |
| --- | --- |
| `--base-url <url>` | The Octomerge to connect to. Default: `$OTTI_CONNECT_BASE_URL`, else the one the computer signed in to, else https://octomerge.dev |
| `--label <name>` | The computer's name in Octomerge when it first connects: letters, digits, dots, hyphens and underscores. Default: `$OTTI_CONNECT_LABEL`, else its host name. Once it is connected, rename it in Octomerge's Settings → Your agents |
| `--config-dir <dir>` | Where the sign-in is kept. Default: `~/.otti-connect` |
| `--agents-dir <dir>` | Where the agents are installed. Default: `$OTTI_CONNECT_AGENTS_DIR`, else `agents` in the config folder |
| `--no-open` | Doesn't open the approval page in the browser |
| `--auto-update` | Enables automatic updates when idle (default for published releases; saved in `<config-dir>/updates/settings.json`) |
| `--no-auto-update` | Turns automatic updates off (saved for later starts) |
| `--no-keep-awake` | Lets the computer go to sleep by itself while agents work on it (saved for the computer, [Staying awake](#staying-awake)) |
| `--keep-awake` | Keeps it awake while they do, which is the default |

`install` also takes `--platform <os/arch>` (such as `linux/arm64`), which
installs the agents for another platform without running them, and
`--bin-dir <dir>`, which puts links to the agents' own programs (`claude`,
`codex`, `agy`) into a folder (not on Windows); the
[container image](container/README.md) is built with both.

One Octomerge Connect runs per sign-in: a second one with the same `--config-dir`
refuses to start. To connect the computer to another Octomerge, run
`otti-connect logout` first, or give that one a `--config-dir` of its own.

## In Docker, on an always-on computer

The [container image](container/README.md) runs Octomerge Connect with the same
agents at the same versions. You approve its sign-in once and sign in to each
agent inside it, once; the sign-ins stay in its volume.

## Troubleshooting

- **An agent shows as not installed, or not found on the computer.**
  `otti-connect status` says why: it isn't used there
  ([The agents](#the-agents)), or there was no network, no npm, a download that
  didn't match its checksum, no build for this platform. Octomerge Connect goes on
  with the other agents and tries again at its next start; **Download** in
  Settings → Your agents or `otti-connect install` tries at once.
- **npm isn't found.** Octomerge Connect installs Claude Code and Codex with npm:
  install Node.js with npm (the installers from nodejs.org and most package
  managers include it).
- **Behind a proxy.** npm's own settings (`~/.npmrc`: `proxy`,
  `https-proxy`, `cafile`) apply to the agents' installs from npm. Octomerge
  Connect's own requests, to Octomerge and for Antigravity's release, use
  `HTTPS_PROXY` when `NODE_USE_ENV_PROXY=1` is set (Node.js 22.21, or 24
  and later).
- **Disk space.** The three agents take about 1.2 GB. During an update, the
  new version is installed before the old one is removed.
- **"Another Octomerge Connect … is installing agents".** Two Octomerge Connects share
  the agents folder and only one installs at a time; the other waits.
- **"Octomerge Connect already runs with the sign-in".** Another Octomerge Connect with
  the same config folder runs on this computer: stop it first, or give this
  one a `--config-dir` of its own.
- **"Another computer of yours is connected … as <label>".** Start Octomerge
  Connect with `--label <name>` to give this computer a name of its own.
- **Antigravity's sign-in shows as unknown.** Octomerge Connect runs `agy models` to
  check Antigravity's sign-in and discover its Carbon and Neon models. If the
  request times out or can't reach Google, sign-in shows as unknown; if a turn
  says it isn't signed in, run `agy acp --login`.
- **Starting over.** `otti-connect logout` signs the computer out of
  Octomerge; removing `~/.otti-connect` removes the sign-in and the agents,
  and the next start installs them again. The agents' own sign-ins (in
  `~/.claude`, `~/.codex`, `~/.gemini`) stay.
- **PowerShell says that running scripts is disabled.** That is Windows' own
  setting for `npx.ps1`: type `npx.cmd` instead of `npx`.
- **"Octomerge Connect can't run agents on this computer", on Windows.** It uses
  Windows PowerShell to end an agent with everything the agent started, and
  runs no agents where an administrator doesn't allow that.
- **Windows and WSL on one computer.** Octomerge Connect can run in each. They
  are two agent hosts, each with its own agents and sign-ins, and the second
  one's name gets `-windows` or `-linux` when the first has the name already.
- **Still stuck?** Ask in Octomerge's
  [community on Discord](https://octomerge.dev/discord).

## Build your own connector

A connector is any program that runs where an agent is installed and signed
in, and speaks the [Octomerge connector protocol](PROTOCOL.md) for each turn:
one process per turn, JSON lines in both directions.
[`src/protocol.ts`](src/protocol.ts) has the protocol's types in one file
without imports, and `src/agents/` shows how Octomerge Connect adapts three agents
to it. To connect a computer to Octomerge by itself, a connector also speaks
the [agent host API](PROTOCOL.md#the-agent-host-api):
[`src/host-api.ts`](src/host-api.ts) has its types, and `src/host.ts` is Octomerge
Connect's side of it.

## The protocol

[PROTOCOL.md](PROTOCOL.md) describes version 1 of the Octomerge connector
protocol, and [`src/protocol.ts`](src/protocol.ts), a file without imports,
has its types.
In short: the client writes `start`, then `tool_result` and `message` lines;
the connector writes `hello`, `session`, `text`, `thinking`, `tool_started`,
`tool_completed`, `tool_call`, `usage`, `waiting`, `working`, `received`,
`turn_end` and `error`, each numbered with `seq`. Its
[agent host API](PROTOCOL.md#the-agent-host-api) section describes how a
connector connects a computer to Octomerge and carries those lines over
HTTPS: a device sign-in, `register`, a long `poll` for the commands that
start, feed and stop turns (and ask for a check of the agents now), and
`output` at byte offsets.

## Layout

| Path | |
| --- | --- |
| `PROTOCOL.md`, `src/protocol.ts` | The Octomerge connector protocol, version 1 |
| `src/host-api.ts` | The agent host API's types, version 1 |
| `src/versions.ts` | The agents' pinned versions, and Antigravity's releases with their SHA-512 (a file without imports) |
| `HOW-IT-RUNS.md` | How Octomerge Connect runs each agent: unmodified, on your own sign-in |
| `src/main.ts` | The commands: `start`, `status`, `install`, `logout`, `turn`, `--version` |
| `src/install.ts` | The installer: the pinned agents into the agents folder |
| `src/agents/locks/`, `src/agents/locks.ts` | Every package of the agents from npm, with its version and SHA-512; `bun scripts/lock-agents.ts` makes them from `src/versions.ts` |
| `src/host.ts` | The agent host: registers, polls, runs each turn as an `otti-connect turn` process and uploads its output; checks the agents every three minutes and when Octomerge asks |
| `src/updater.ts` | Automatic updates: thin launcher, SHA-512 tarball verification, private release store and idle restart |
| `src/signin.ts`, `src/config.ts`, `src/lock.ts` | The device sign-in and logout; `connect.json`; one process per sign-in, one installer at a time |
| `src/http.ts` | JSON over HTTPS to Octomerge |
| `src/windows.ts` | What Windows needs beside Node.js: a job object per turn, which ends the turn with everything it started, and keeping the computer awake, through Windows PowerShell; folders only the person can open; printing while something in the window is selected |
| `src/turn.ts` | One turn: reads the client's lines, starts the agent, writes the events |
| `src/agents/pinned.ts` | Where the installed agents and their programs are |
| `src/agents/report.ts` | What Octomerge Connect reports about each agent: installed, version, signed in |
| `src/agents/claude.ts` | Claude Code through the Agent SDK's `query()`; the client's tools as an in-process MCP server |
| `src/agents/codex.ts` | Codex's app-server; the client's tools as dynamic tools |
| `src/agents/antigravity.ts`, `gemini-schema.ts` | Antigravity's ACP server; the client's tools as an MCP server on the loopback interface, their schemas as its CLI takes them |
| `container/` | The container image: Octomerge Connect and the agents |

## Environment

| Variable | |
| --- | --- |
| `OTTI_CONNECT_BASE_URL` | The Octomerge to connect to, when `--base-url` doesn't name one |
| `OTTI_CONNECT_LABEL` | The computer's label, when `--label` doesn't name one |
| `OTTI_CONNECT_AGENTS_DIR` | Where the agents are installed, when `--agents-dir` doesn't name it |
| `OTTI_CONNECT_NO_AUTO_UPDATE` | Set to `1` to disable automatic updates without changing saved settings (set in the Docker image) |

For developing and testing Octomerge Connect, these name other copies of the
agents; Octomerge Connect then doesn't install or run its own copy of that agent:

| Variable | |
| --- | --- |
| `OTTI_CONNECT_HOME` | A folder whose `node_modules` hold the Claude Agent SDK, `@modelcontextprotocol/sdk` and `zod` |
| `OTTI_CONNECT_CLAUDE` | A `claude` for the Agent SDK to drive instead of the build it brings |
| `OTTI_CONNECT_CODEX`, `OTTI_CONNECT_AGY` | A `codex` or `agy` to run |

## Development

You need Node.js 18 or later and [Bun](https://bun.sh) to build.

```sh
bun install
bun run build          # dist/otti-connect.mjs: one Node.js file, no dependencies
node dist/otti-connect.mjs status
node dist/otti-connect.mjs --base-url https://octomerge.example.com   # another Octomerge
echo '{"type":"start","protocol":1,"turn":{"id":"t","messageId":"m"},"agent":{"kind":"codex"},"workspace":{"folder":"f"},"instructions":"","tools":[],"message":{"text":"hi"}}' \
  | node dist/otti-connect.mjs turn
```

A build from source calls itself version `0.0.0-development`; a release
stamps its version in.

## Community

Get help, see what others build with their agents, and share yours, a
connector of your own too, in Octomerge's community on Discord:
[octomerge.dev/discord](https://octomerge.dev/discord).

## License

MIT License: [LICENSE](LICENSE). The license grants no rights to the Octomerge
and Otti names or logos, which are trademarks. Octomerge Connect doesn't include
Claude Code, the Claude Agent SDK, Codex or Antigravity's CLI: it installs each
from its maker's own release, under its maker's license. Claude Code, Codex and
Antigravity are trademarks of Anthropic, OpenAI and Google, which aren't
affiliated with Octomerge.
