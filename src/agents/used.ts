import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentKind } from "../protocol";
import { locateExecutable } from "../util";
import { PINNED_AGENTS } from "../versions";
import { AGENT_KINDS, COMMAND_NAMES, installedBefore } from "./pinned";

/**
 * Which agents the person uses on this computer: those are the ones Octomerge
 * Connect installs its copies of, so nobody downloads agents they never use.
 * An agent counts as used where it has made its own folder in the home folder,
 * or its program is installed. Octomerge Connect only looks whether they are
 * there, and reads nothing in them. A person who wants another agent asks for
 * it (`otti-connect install <agent>`, or Download in Octomerge), or begins to
 * use it here: the next check of the agents finds it.
 */

/** What each agent makes in the home folder the first time it runs. */
const OWN_FOLDERS: Record<AgentKind, () => string[]> = {
  "claude-code": () => [process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), join(homedir(), ".claude.json")],
  codex: () => [process.env.CODEX_HOME || join(homedir(), ".codex")],
  antigravity: () => [join(homedir(), ".gemini", "antigravity-cli")],
};

export function usedHere(kind: AgentKind): boolean {
  return OWN_FOLDERS[kind]().some((path) => existsSync(path)) || locateExecutable([COMMAND_NAMES[kind]]) !== null;
}

/** Why an agent isn't installed that wasn't found here, and what installs it. */
export const leftOutText = (kind: AgentKind): string =>
  `not found on this computer, so it isn't installed. \`otti-connect install ${kind}\` installs it (a ${PINNED_AGENTS[kind].downloadMB} MB download).`;

/** The agents a start installs: those used here, and those Octomerge Connect installed before, in any version. While
 * there is none of either, all of them: the person may want to sign in to any. */
export function agentsToInstall(dir: string): AgentKind[] {
  const wanted = AGENT_KINDS.filter((kind) => usedHere(kind) || installedBefore(kind, dir));
  return wanted.length ? wanted : [...AGENT_KINDS];
}
