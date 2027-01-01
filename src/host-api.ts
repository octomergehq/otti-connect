/**
 * The Octomerge agent host API, version 1 (PROTOCOL.md, "The agent host
 * API"): how a connector on a person's computer connects to Octomerge itself
 * and takes turns from it, with no other Octomerge program on that computer.
 *
 * A connector signs in once with Octomerge's device sign-in, as the client
 * `otti-connect`: it shows the person a code, and the person approves it in
 * the browser, where Octomerge grants the sign-in an agent host needs. With
 * the token it registers as an agent host, then polls for commands: a turn to
 * start, a line of input for a running turn, a turn to stop, and, for a
 * connector that takes them, a check of its agents now, an agent to install
 * and its computer's setting for staying awake while they work. Each turn is the
 * connector protocol (protocol.ts) carried over HTTPS: the server's lines
 * arrive as `input` commands, in order; the connector uploads what the turn
 * writes to its standard output as `output` chunks at byte offsets, and the
 * turn's exit with the last one. Offsets make a dropped connection harmless:
 * the server says how many bytes of each turn it holds, and the connector
 * sends the rest again.
 *
 * Every request carries `Authorization: Bearer <token>`. Errors are JSON
 * `{ error, code }`: 401 the sign-in no longer works (sign in again); 403 it
 * doesn't allow an agent host; 404 `agent_host_not_found` the host was removed
 * (register again); 404 `turn_not_found` or `turn_lost` the server doesn't
 * have the turn or gave it up (stop it and forget it); 409 `label_taken`
 * another connected computer of the account has the label (a computer that
 * has been away for HOST_OFFLINE_AFTER_MS, or whose sign-in was revoked,
 * hands its label, place and settings to the one that registers with it);
 * 409 `output_gap` an output chunk starts after the bytes the server holds
 * (`outputBytes` in the answer says where to resume). Output is idempotent: a
 * chunk that starts below the bytes held adds only the rest, and an exit sent
 * again is answered like the first.
 *
 * The only import is protocol.ts's agent kinds, so a client can use both
 * files as they are.
 */
import type { AgentKind } from "./protocol";

export const HOST_API_VERSION = 1;
/** The device sign-in's client name for a connector: the server grants it what an agent host needs. */
export const HOST_API_CLIENT = "otti-connect";

export const HOST_API_PATHS = {
  /** Octomerge's device sign-in (shared with its other programs). */
  deviceStart: "/api/auth/device/start",
  devicePoll: (requestId: string) => `/api/auth/device/poll/${encodeURIComponent(requestId)}`,
  register: "/api/agent-hosts/connector/register",
  poll: "/api/agent-hosts/connector/poll",
  output: "/api/agent-hosts/connector/output",
} as const;

/** The server answers a poll within this, sooner when it has commands. */
export const POLL_WAIT_MS = 25_000;
/** The longest output chunk the server takes, before base64. */
export const MAX_OUTPUT_CHUNK_BYTES = 256 * 1024;
/** A host the server hasn't heard from for this long is offline: no new turn goes to it. */
export const HOST_OFFLINE_AFTER_MS = 60_000;

/**
 * What one of an agent's models offers beside its efforts, as the agent says
 * for the account it is signed in to: it depends on that account's plan, and
 * Daybreak on OpenAI's approval of the account. A turn's start asks for them
 * (protocol.ts, `StartMessage.agent`).
 */
export type ModelOptions = {
  /** The speeds beside the standard one: `fast`, with the agent's own words for it ("2x speed, increased usage"). */
  speeds?: Array<{ speed: "fast"; description?: string }>;
  /** OpenAI's Daybreak: `choice`, each turn chooses it or not; `always`, OpenAI keeps it on for this account. */
  daybreak?: "choice" | "always";
};

/** What a connector says about one agent on its computer. */
export type AgentReport = {
  kind: AgentKind;
  /** The agent's program is there and the connector can run it. */
  installed: boolean;
  /** The agent's own version, as its program reports it. */
  version?: string;
  /** Whether the agent is signed in, as its own status command says; null when it has none the connector can ask. */
  signedIn?: boolean | null;
  /** The models the connector offers for it, by the agent's own names (Claude Code's aliases, Antigravity's models). */
  models?: string[];
  /** What some of `models` offer beside their efforts, by the model's name; a model that offers nothing more is left out. */
  modelOptions?: Record<string, ModelOptions>;
  /** A short note for the person: why it isn't usable, what to run. Never a credential or an account's identity. */
  detail?: string;
  /**
   * The connector can download it when the person asks (`install_agent`): it
   * isn't installed, since it wasn't found on this computer, or its last
   * download failed (`failed`, and `detail` says why). `megabytes`: about how
   * much; `running` while it does.
   */
  download?: { megabytes: number; running?: boolean; failed?: boolean };
};

/**
 * The connector program. `contentDigest` is the digest of the client release
 * it was built from (Octomerge's releases stamp it in; a development build has
 * none): a production build of the same content counts as the version an
 * Octomerge environment targets, as its other programs do. `commands` names
 * the optional commands it takes (CHECK_AGENTS_COMMAND, INSTALL_AGENT_COMMAND,
 * KEEP_AWAKE_COMMAND), beyond a turn's `start`, `input` and `cancel`, which
 * every connector takes: the server sends none it doesn't list.
 */
export type ConnectorInfo = { name: string; version: string; protocol: number; contentDigest?: string | null; commands?: string[] };

/**
 * Whether the connector keeps its computer from going to sleep by itself
 * while turns run there: `on`, the computer's setting; `awakeSince`, since
 * when it is kept awake now (ISO 8601), null while it isn't; `askedAt`, the
 * `at` of the last `keep_awake` the computer took, null when it took none.
 */
export type KeepAwakeReport = { on: boolean; awakeSince: string | null; askedAt: string | null };

/** `POST register`: the computer, as it calls itself, its connector and its agents. */
export type RegisterRequest = {
  hostApi: number;
  /** A label for the computer, as Octomerge's worker labels: letters, digits, dots, hyphens, underscores. */
  label: string;
  /** `darwin arm64`, `linux x64`, …; in WSL with the distribution: `linux x64 WSL Ubuntu`. */
  platform: string;
  connector: ConnectorInfo;
  agents: AgentReport[];
};
export type RegisterResponse = { hostId: string; label: string; hostApi: number };

/**
 * Where a turn stands on the connector. A connector reports a turn in every
 * poll from the moment it accepts its `start` until the server acknowledged
 * its exit: a running turn a poll leaves out, the server takes for lost.
 */
export type TurnProgress = {
  runId: string;
  /** Bytes of standard output the turn wrote so far. */
  outputBytes: number;
  /** The highest input `seq` handed to the turn's standard input. */
  appliedInputSeq: number;
  /**
   * `running` (the default), `stopping` once the connector has the turn's
   * `cancel`, `exited` once its process exited and until the server
   * acknowledged the exit. The server sends `input` and `cancel` only for a
   * running turn, so a poll doesn't come back at once with a command the
   * connector already has.
   */
  state?: "running" | "stopping" | "exited";
};

/**
 * `POST poll`: the host's turns, and its agents when they changed or it just
 * checked them. One poll at a time per host, each built after the previous
 * answer's commands were handled.
 */
export type PollRequest = {
  hostId: string;
  /**
   * The agents, when they changed since the server last took them, and after
   * each check of them (a connector that takes `check_agents` sends them after
   * every check, the ones it makes by itself too): the server shows when the
   * host last checked them.
   */
  agents?: AgentReport[];
  /**
   * With `agents`: the `id` of the last `check_agents` the connector had taken
   * when the check they come from began. The server counts the check it asked
   * for as done.
   */
  agentsChecked?: string;
  /** The `id` of the last `check_agents` the connector took: the server doesn't send it again. */
  agentsCheck?: string;
  /**
   * From a connector that takes `keep_awake`, in every poll: null while its
   * computer needs nothing, as one that doesn't go to sleep by itself.
   */
  keepAwake?: KeepAwakeReport | null;
  turns: TurnProgress[];
  /**
   * The connector is stopping, after its turns ended: the server sends no new
   * turn to the host until it polls again, moves the turns waiting to start
   * there to another host, and answers at once.
   */
  closing?: boolean;
};

export type HostCommand =
  /** Start a turn: run `otti-connect turn` (or the connector's equivalent) and wait for its input. */
  | { type: "start"; runId: string }
  /** A line (or the end) of the turn's standard input. `seq` counts from 1 in each turn; write each once, in order. */
  | { type: "input"; runId: string; seq: number; data: string; eof: boolean }
  /** Stop the turn: close its input, and end its process if it doesn't exit soon. */
  | { type: "cancel"; runId: string }
  /**
   * Check the agents again now, with their own status commands, as at the
   * start: the person signed one in, or opened their agents in Octomerge.
   * Only to a connector whose `commands` list it. `id` is opaque: the polls
   * from then on report it as `agentsCheck`, so the server doesn't send it
   * again, and the poll after the check sends the agents with it as
   * `agentsChecked`. One that comes while a check runs gets another check
   * after it.
   */
  | { type: "check_agents"; id: string }
  /**
   * Install an agent that isn't there (`AgentReport.download`): the person
   * asked for it in Octomerge. Only to a connector whose `commands` list it,
   * which decides the version. The next poll brings the agents, with the
   * download `running`; an agent that is installed, or on its way, stays as it
   * is. The server sends it until then, a minute at most.
   */
  | { type: "install_agent"; kind: AgentKind }
  /**
   * Turn on or off that the computer is kept awake while turns run there: the
   * person changed it in Octomerge at `at`. Only to a connector whose
   * `commands` list it, and only until its polls report that it was taken
   * (`keepAwake.askedAt`). Take each once, and none asked for before the last
   * one taken.
   */
  | { type: "keep_awake"; on: boolean; at: string };

/** The optional command that asks a connector to check its agents now (`ConnectorInfo.commands`). */
export const CHECK_AGENTS_COMMAND = "check_agents" satisfies HostCommand["type"];
/** The optional command that asks a connector to install one of its agents (`AgentReport.download`). */
export const INSTALL_AGENT_COMMAND = "install_agent" satisfies HostCommand["type"];
/** The optional command that changes whether its computer is kept awake while turns run there. */
export const KEEP_AWAKE_COMMAND = "keep_awake" satisfies HostCommand["type"];

/**
 * A release of Octomerge Connect the server targets for automatic updates. The
 * connector downloads `tarball` (on `registry`'s origin), checks its SHA-512
 * `integrity`, stages it privately, and restarts into it once no turns run.
 */
export type ConnectorUpdateRelease = {
  version: string;
  registry: string;
  tarball: string;
  integrity: string;
  contentDigest?: string | null;
};

/**
 * The commands come in order (a turn's `start` before its `input`s). The
 * server sends `start` again while polls don't report the turn, `input`s
 * after `appliedInputSeq` again while it reports the turn running,
 * `check_agents` again while polls don't report its `id` in `agentsCheck`,
 * and `keep_awake` again while polls don't report its `at` in
 * `keepAwake.askedAt`, or a later one.
 */
export type PollResponse = {
  commands: HostCommand[];
  /**
   * For each turn the request named that the server still has: the output
   * bytes it holds; send what follows them. A turn missing here is unknown
   * or lost: stop it and forget it.
   */
  outputBytes: Record<string, number>;
  /**
   * The named turns whose conversation only waits now, for a person, another
   * agent or a time: they don't keep the computer awake. Only to a connector
   * that takes `keep_awake`; none without it.
   */
  waitingTurns?: string[];
  /** The Octomerge Connect release this Octomerge targets, when one is configured. */
  connectorRelease?: ConnectorUpdateRelease;
};

/** `POST output`: a chunk of a turn's standard output, base64, at its byte offset; the exit with the last one. Its
 * `stopped` says that the connector itself was stopped, and ended the turn with it. */
export type OutputRequest = {
  hostId: string;
  runId: string;
  offset: number;
  data: string;
  exit?: { code: number | null; signal?: string | null; stderrTail?: string; stopped?: boolean };
};
export type OutputResponse = { outputBytes: number };
