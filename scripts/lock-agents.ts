#!/usr/bin/env bun
/**
 * Makes the npm locks of the agents that come from npm (src/agents/locks/),
 * from the pins in src/versions.ts: every package of an agent's install with
 * its version and SHA-512, those that the pinned packages depend on
 * included. Run it after changing a pin, then try the install.
 *
 *   bun scripts/lock-agents.ts                    # makes the locks
 *   bun scripts/lock-agents.ts --before <time>    # as npm had the packages at an earlier time
 *   bun scripts/lock-agents.ts --check            # says whether they hold what src/versions.ts pins
 *
 * The packages the pinned ones depend on get their newest versions that are
 * at least three days old: a version that somebody else published in its
 * maker's name is usually found and removed within that time. A pin that is
 * younger is refused for the same reason.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NpmAgent, NpmLock } from "../src/agents/locks";
import { CLAUDE_CODE, CODEX, NPM_REGISTRY } from "../src/versions";

const MINIMUM_AGE_DAYS = 3;
const LOCKS = join(import.meta.dirname, "..", "src", "agents", "locks");
const PLATFORMS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win32-x64", "win32-arm64"];

/** What each lock is made from, and the packages that hold the agent's builds for the platforms Octomerge Connect runs on. */
const AGENTS: Record<NpmAgent, { packages: Record<string, string>; builds: string[] }> = {
  "claude-code": {
    packages: CLAUDE_CODE.packages,
    builds: [...PLATFORMS, "linux-x64-musl", "linux-arm64-musl"].map((platform) => `@anthropic-ai/claude-agent-sdk-${platform}`),
  },
  codex: { packages: CODEX.packages, builds: PLATFORMS.map((platform) => `@openai/codex-${platform}`) },
};

const fileOf = (kind: NpmAgent) => join(LOCKS, `${kind}.json`);

/** What keeps a lock from being the one that src/versions.ts asks for. */
function problems(kind: NpmAgent): string[] {
  let lock: NpmLock;
  try {
    lock = JSON.parse(readFileSync(fileOf(kind), "utf8")) as NpmLock;
  } catch (error) {
    return [`it can't be read: ${(error as Error).message}`];
  }
  const found: string[] = [];
  const { packages, builds } = AGENTS[kind];
  if (lock.lockfileVersion !== 3) found.push(`its lockfileVersion is ${lock.lockfileVersion}, not 3`);
  const asked = lock.packages[""]?.dependencies ?? {};
  for (const name of new Set([...Object.keys(packages), ...Object.keys(asked)]))
    if (asked[name] !== packages[name] || lock.packages[`node_modules/${name}`]?.version !== packages[name])
      found.push(`it has ${name} ${lock.packages[`node_modules/${name}`]?.version ?? "nowhere"}, and src/versions.ts pins ${packages[name] ?? "none"}`);
  for (const name of builds) if (!lock.packages[`node_modules/${name}`]) found.push(`it has no ${name}`);
  for (const [place, { version, resolved, integrity }] of Object.entries(lock.packages))
    if (place && (!version || !resolved?.startsWith(`${NPM_REGISTRY}/`) || !integrity?.startsWith("sha512-"))) found.push(`${place} has no version, no SHA-512 or another registry (${resolved})`);
  return found;
}

/** Runs npm in `folder` without the settings of whoever runs this. */
function npm(folder: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_/i.test(name)));
  // Two files that don't exist: npm then has no settings of its own.
  const settings = ["--userconfig", join(folder, "no-user-settings"), "--globalconfig", join(folder, "no-global-settings")];
  return spawnSync("npm", [...args, "--registry", NPM_REGISTRY, ...settings], { cwd: folder, env, encoding: "utf8" });
}

/** The time npm resolves the packages at: three days ago, or an earlier one that `--before` names. */
function asOf(): string {
  const latest = Date.now() - MINIMUM_AGE_DAYS * 86_400_000;
  const at = process.argv.indexOf("--before");
  const time = at < 0 ? latest : Date.parse(process.argv[at + 1] ?? "");
  if (!(time <= latest)) throw new Error(`--before takes a time that is at least ${MINIMUM_AGE_DAYS} days ago, such as ${new Date(latest).toISOString()}.`);
  return new Date(time).toISOString();
}

function make(kind: NpmAgent, before: string): void {
  const folder = mkdtempSync(join(tmpdir(), "otti-connect-lock-"));
  try {
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: `otti-connect-${kind}`, private: true, dependencies: AGENTS[kind].packages }));
    const made = npm(folder, ["install", "--package-lock-only", "--lockfile-version", "3", "--ignore-scripts", "--no-audit", "--no-fund", "--before", before]);
    if (made.status !== 0) throw new Error(`npm couldn't resolve ${kind}'s packages as of ${before}:\n${made.stderr}`);
    const lock = readFileSync(join(folder, "package-lock.json"), "utf8");
    writeFileSync(fileOf(kind), `${JSON.stringify(JSON.parse(lock), null, 2)}\n`);
    console.log(`${kind}: ${Object.keys((JSON.parse(lock) as NpmLock).packages).length - 1} packages, as npm had them on ${before}`);
    console.log(npm(folder, ["audit"]).stdout.trim().replace(/^/gm, "  "));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const kinds = Object.keys(AGENTS) as NpmAgent[];
if (!process.argv.includes("--check"))
  try {
    const before = asOf();
    for (const kind of kinds) make(kind, before);
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
const wrong = kinds.flatMap((kind) => problems(kind).map((problem) => `src/agents/locks/${kind}.json: ${problem}`));
if (wrong.length) {
  console.error(`${wrong.join("\n")}\nMake the locks with \`bun scripts/lock-agents.ts\` in Octomerge Connect's folder.`);
  process.exit(1);
}
