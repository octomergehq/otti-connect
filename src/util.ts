import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, extname, join } from "node:path";
import type { ConnectorEventBody } from "./protocol";

// A release build replaces these (Bun.build's `define`): the published version, and the digest of what was published.
declare const __OTTI_CONNECT_VERSION__: string | undefined;
declare const __OTTI_CONNECT_CONTENT_DIGEST__: string | undefined;

/** The connector's own name and version, as `hello` and the registration report them. A build from source is `0.0.0-development`. */
export const CONNECTOR = {
  name: "otti-connect",
  version: typeof __OTTI_CONNECT_VERSION__ === "string" ? __OTTI_CONNECT_VERSION__ : "0.0.0-development",
  contentDigest: typeof __OTTI_CONNECT_CONTENT_DIGEST__ === "string" ? __OTTI_CONNECT_CONTENT_DIGEST__ : null,
} as const;

/** Writes one event line to the client, numbered. */
export type Emit = (event: ConnectorEventBody) => void;

export function createEmit(write: (line: string) => void): Emit {
  let seq = 0;
  return (event) => write(`${JSON.stringify({ ...event, seq: ++seq })}\n`);
}

/** Text that survives JSON and a database: no NUL and no lone surrogates. */
export function storableText(value: string): string {
  return value.replace(/\u0000/g, "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

/** How many levels of an object that is too long keep their fields. Each level writes all that is below it once more, so
 * there are few; below them an object is cut as one text. */
const FIELD_LEVELS = 4;
/** How much longer than its limit an object of many fields may become, since each field keeps at least 200 characters. */
const FIELDS_ROOM = 4;

/** A value made storable and bounded: what an own tool call's input and output are reported as. */
export function boundedValue(value: unknown, maxChars: number): unknown {
  return shortened(value, maxChars, FIELD_LEVELS, { left: maxChars * FIELDS_ROOM });
}

function shortened(value: unknown, maxChars: number, levels: number, room: { left: number }): unknown {
  if (typeof value === "string") {
    const text = storableText(value);
    room.left -= Math.min(text.length, maxChars);
    return text.length > maxChars ? `${text.slice(0, maxChars)}\n… (${text.length - maxChars} more characters)` : text;
  }
  let json: string;
  try {
    json = JSON.stringify(value ?? null);
  } catch {
    return null;
  }
  if (json.length <= maxChars) {
    room.left -= json.length;
    return JSON.parse(storableText(json));
  }
  // Too long whole: keep its fields, each cut short, as many as there is room for.
  if (levels > 0 && value && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    const share = Math.max(200, Math.floor(maxChars / Math.max(1, entries.length)));
    const kept: Array<[string, unknown]> = [];
    for (const [key, entry] of entries) {
      room.left -= key.length;
      if (room.left <= 0) {
        const more = entries.length - kept.length;
        kept.push(["…", `${more} more field${more === 1 ? "" : "s"}`]);
        break;
      }
      kept.push([key, shortened(entry, share, levels - 1, room)]);
    }
    return Object.fromEntries(kept);
  }
  room.left -= maxChars;
  return `${storableText(json).slice(0, maxChars)}… (cut)`;
}

export function boundedText(value: unknown, maxChars: number): string {
  const text = boundedValue(typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value), maxChars);
  return typeof text === "string" ? text : "";
}

/** This computer's system, for Octomerge. In WSL it names the distribution too: people sign an agent in in its terminal. */
export function thisPlatform(): string {
  const wsl = process.platform === "linux" && /^[A-Za-z0-9._-]{1,60}$/.exec(process.env.WSL_DISTRO_NAME ?? "")?.[0];
  return `${process.platform} ${process.arch}${wsl ? ` WSL ${wsl}` : ""}`;
}

/** A signal that follows another one sooner is the same one: a terminal sends its Ctrl+C to every process of a command, and
 * what started this one, npx or Octomerge Connect's own launcher, passes the one that it got on. */
const SAME_SIGNAL_MS = 500;

/** Tells a program of each signal that it gets whether it is one of its own, such as a person's second Ctrl+C. */
export function ownSignals(): () => boolean {
  let last = -Infinity;
  return () => {
    const now = performance.now(), own = now - last >= SAME_SIGNAL_MS;
    if (own) last = now;
    return own;
  };
}

/** Folders where agent CLIs are often installed but that an agent shell's PATH may lack. */
function extraDirs(): string[] {
  const home = homedir();
  if (process.platform === "win32") {
    const roaming = process.env.APPDATA || join(home, "AppData", "Roaming"), local = process.env.LOCALAPPDATA || join(home, "AppData", "Local");
    return [join(home, ".local", "bin"), join(roaming, "npm"), join(local, "agy", "bin"), join(home, ".bun", "bin"), join(local, "Microsoft", "WinGet", "Links")];
  }
  return [join(home, ".local", "bin"), join(home, ".claude", "local"), join(home, ".npm-global", "bin"), join(home, ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
}

/** The folders of the PATH. Windows' may stand in quotes. */
export const pathDirs = (path = process.env.PATH ?? ""): string[] =>
  path
    .split(delimiter)
    .map((dir) => (process.platform === "win32" ? dir.replace(/^"(.*)"$/, "$1") : dir))
    .filter(Boolean);

/** The program `name` in `dir`, as a shell finds it there: Windows tries PATHEXT's extensions. Undefined when there is none. */
export function programIn(dir: string, name: string): string | undefined {
  const path = join(dir, name);
  if (process.platform !== "win32") return executable(path) ? path : undefined;
  const extensions = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").toLowerCase().split(";").filter(Boolean);
  if (extensions.includes(extname(name).toLowerCase())) return executable(path) ? path : undefined;
  return extensions.map((extension) => `${path}${extension}`).find(executable);
}

/** The first of `names` found on PATH or in the usual install folders; null when none is. */
export function locateExecutable(names: readonly string[]): string | null {
  const dirs = [...pathDirs(), ...extraDirs()];
  for (const name of names) {
    if (basename(name) !== name) {
      if (executable(name)) return name;
      continue;
    }
    for (const dir of dirs) {
      const path = programIn(dir, name);
      if (path) return path;
    }
  }
  return null;
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** A variable's name as the system compares it: Windows' names have no case (`Path`, `openai_api_key`). */
const variable = (name: string) => (process.platform === "win32" ? name.toUpperCase() : name);

/** The environment an agent CLI starts with: this process's, without the variables that would replace the person's own sign-in. */
export function agentEnvironment(remove: readonly string[], add: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined && !remove.includes(variable(name)) && variable(name) !== "PATH") env[name] = value;
  // The agent CLIs find their helpers on a PATH that holds their usual install folders.
  env.PATH = [...pathDirs(), ...extraDirs()].join(delimiter);
  return { ...env, ...add };
}

/** The message's text with a note for each image the agent cannot be shown. */
export function textWithImageNote(text: string, images: number, reason: string): string {
  if (!images) return text;
  return `${text}\n\n(${images === 1 ? "An image was" : `${images} images were`} attached to this message, but ${reason}.)`;
}
