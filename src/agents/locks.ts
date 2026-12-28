import { createHash } from "node:crypto";
import claudeCode from "./locks/claude-code.json";
import codex from "./locks/codex.json";

/**
 * The npm lock of each agent that comes from npm: every package of its
 * install with its version and its SHA-512, those that the pinned packages
 * depend on included. npm installs exactly these (src/install.ts), so every
 * computer gets the packages this release was tested with, and a version
 * published later never gets in. `scripts/lock-agents.ts` makes them from
 * the pins in src/versions.ts.
 */

/** The agents whose packages come from npm. */
export type NpmAgent = "claude-code" | "codex";
export type LockedPackage = { version?: string; resolved?: string; integrity?: string; dependencies?: Record<string, string> };
/** A package-lock.json (lockfileVersion 3): `packages` by their place in the install, `""` for what the install asks for. */
export type NpmLock = { name: string; lockfileVersion: number; packages: Record<string, LockedPackage> };

export const AGENT_LOCKS: Record<NpmAgent, NpmLock> = { "claude-code": claudeCode, codex };

const digests = new Map<NpmAgent, string>();
/** One value for what a lock holds: every package's place, version and SHA-512. */
export function lockDigest(kind: NpmAgent): string {
  let digest = digests.get(kind);
  if (!digest) {
    const packages = Object.entries(AGENT_LOCKS[kind].packages).filter(([place]) => place);
    digest = createHash("sha256").update(packages.map(([place, { version, integrity }]) => `${place} ${version} ${integrity}\n`).sort().join("")).digest("hex");
    digests.set(kind, digest);
  }
  return digest;
}
