import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { ConfigError } from "./config";
import type { ConnectorUpdateRelease } from "./host-api";
import { CONNECTOR } from "./util";
import { IN_WINDOW_ENV, makePrivateFolder, print, renameFile, renameFolder, STOP_SIGNALS, WINDOWS } from "./windows";

/**
 * Automatic updates for Octomerge Connect (matching otti-worker / otti-browser):
 *
 * - Default-on for published releases; off for development builds
 *   (`0.0.0-development`), off in Docker (`OTTI_CONNECT_NO_AUTO_UPDATE=1`),
 *   and toggled via `--auto-update` / `--no-auto-update` (saved in
 *   `<configDir>/updates/settings.json`).
 * - `otti-connect start` runs a thin launcher when updates are enabled: it
 *   spawns either the verified staged release (`updates/current.json`) or this
 *   bootstrap bundle with `OTTI_CONNECT_UPDATE_CHILD=1`.
 * - When a poll advertises a newer `connectorRelease`, the child downloads the
 *   tarball (same origin as `registry`, no redirects, <= 10 MiB), verifies its
 *   SHA-512 integrity, extracts `package/package.json` and
 *   `package/dist/otti-connect.mjs` in pure Node, checks package metadata and
 *   runs `--version` preflight, then atomically activates `current.json`.
 * - Once no turns are running (`turns.size === 0`), the child cleanly closes
 *   its host poll and exits with code 75 (`UPDATE_RESTART_EXIT_CODE`). The
 *   launcher immediately launches the newly staged release, which refreshes
 *   pinned agent CLIs on startup if their versions changed.
 */

export const UPDATE_RESTART_EXIT_CODE = 75;
export const UPDATE_CHILD_ENV = "OTTI_CONNECT_UPDATE_CHILD";
export const NO_AUTO_UPDATE_ENV = "OTTI_CONNECT_NO_AUTO_UPDATE";
export const UPDATE_RETRY_BACKOFF_MS = 5 * 60_000;

const PACKAGE_NAME = "@octomerge/otti-connect";
const UPDATES_SUBDIR = "updates";
const RELEASES_SUBDIR = "releases";
const SETTINGS_FILE = "settings.json";
const BOOTSTRAP_FILE = "bootstrap.json";
const CURRENT_FILE = "current.json";
const PREVIOUS_FILE = "previous.json";
const RELEASE_META_FILE = "release.json";
const BUNDLE_FILE = "otti-connect.mjs";
const PACKAGE_FILE = "package.json";

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const RELEASE_IDENTITY = /^(\d+\.\d+\.\d+)-(?:rev|prod\.\d+)\.g([a-f0-9]{40})$/;
const SHA512_INTEGRITY = /^sha512-([A-Za-z0-9+/]{86}==)$/;
const CONTENT_DIGEST = /^[a-f0-9]{64}$/;
const MAX_TARBALL_BYTES = 10 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const PREFLIGHT_TIMEOUT_MS = 10_000;
const RAPID_RESTART_WINDOW_MS = 10_000;
const LAST_WORDS_MS = 1_000;
const FORBIDDEN_MANIFEST_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies", "bundleDependencies", "bundledDependencies", "scripts"] as const;

const execFileAsync = promisify(execFile);

export type UpdatePolicySource = "env" | "explicit" | "saved" | "default";
export type UpdatePolicy = { enabled: boolean; source: UpdatePolicySource };

export type InstalledReleaseRecord = {
  version: string;
  integrity: string;
  contentDigest: string | null;
  key: string;
  installedAt: string;
};

export function isUpdateChild(): boolean {
  return process.env[UPDATE_CHILD_ENV] === "1";
}

export function isDevelopmentVersion(version: string): boolean {
  return version === "0.0.0-development" || !VERSION_PATTERN.test(version);
}

/** Two versions are the same release when equal or when both carry the same base version and commit across -rev / -prod channels. */
export function sameConnectorReleaseVersion(running: string, target: string): boolean {
  if (running === target) return true;
  const current = RELEASE_IDENTITY.exec(running);
  const next = RELEASE_IDENTITY.exec(target);
  return !!current && !!next && current[1] === next[1] && current[2] === next[2];
}

/** A release is current when its version matches or its stamped client content digest matches the target's. */
export function sameConnectorRelease(
  running: { version: string; contentDigest?: string | null },
  target: { version: string; contentDigest?: string | null },
): boolean {
  return (
    sameConnectorReleaseVersion(running.version, target.version) ||
    (!!running.contentDigest && CONTENT_DIGEST.test(running.contentDigest) && running.contentDigest === target.contentDigest)
  );
}

function isLocalhost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** Parses and validates a `connectorRelease` payload from a server poll; null if invalid or unsafe. */
export function parseConnectorUpdateRelease(value: unknown): ConnectorUpdateRelease | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const version = typeof record.version === "string" ? record.version.trim() : "";
  const registry = typeof record.registry === "string" ? record.registry.trim() : "";
  const tarball = typeof record.tarball === "string" ? record.tarball.trim() : "";
  const integrity = typeof record.integrity === "string" ? record.integrity.trim() : "";
  const digest = typeof record.contentDigest === "string" && CONTENT_DIGEST.test(record.contentDigest) ? record.contentDigest : null;
  if (!VERSION_PATTERN.test(version) || !SHA512_INTEGRITY.test(integrity)) return null;
  let registryUrl: URL;
  let tarballUrl: URL;
  try {
    registryUrl = new URL(registry);
    tarballUrl = new URL(tarball);
  } catch {
    return null;
  }
  const allowedProtocol = (url: URL) => url.protocol === "https:" || (url.protocol === "http:" && isLocalhost(url.hostname));
  if (!allowedProtocol(registryUrl) || !allowedProtocol(tarballUrl)) return null;
  if (registryUrl.username || registryUrl.password || tarballUrl.username || tarballUrl.password) return null;
  if (tarballUrl.origin !== registryUrl.origin) return null;
  return { version, registry: registryUrl.origin, tarball: tarballUrl.href, integrity, contentDigest: digest };
}

function updatesDir(configDir: string): string {
  return join(configDir, UPDATES_SUBDIR);
}

function releasesDir(configDir: string): string {
  return join(updatesDir(configDir), RELEASES_SUBDIR);
}

export function releaseKey(version: string, integrity: string): string {
  const safeVersion = version.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  const hash = createHash("sha256").update(integrity).digest("hex").slice(0, 12);
  return `${safeVersion}-${hash}`;
}

function ensurePrivateDir(dir: string): void {
  try {
    makePrivateFolder(dir);
  } catch (error) {
    throw new ConfigError(`Octomerge Connect can't create ${dir}: ${(error as Error).message}. Name another folder with --config-dir.`);
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on filesystems that don't change permissions.
  }
}

function writeJsonAtomic(dir: string, filename: string, value: unknown): void {
  ensurePrivateDir(dir);
  const target = join(dir, filename);
  const temp = join(dir, `.${filename}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const body = `${JSON.stringify(value, null, 2)}\n`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameFile(temp, target);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Nothing to clean up.
    }
    throw error;
  }
}

function readJsonOptional(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function parseInstalledRecord(value: unknown): InstalledReleaseRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const rec = value as Record<string, unknown>;
  if (
    typeof rec.version !== "string" ||
    !VERSION_PATTERN.test(rec.version) ||
    typeof rec.integrity !== "string" ||
    !SHA512_INTEGRITY.test(rec.integrity) ||
    typeof rec.key !== "string" ||
    rec.key !== releaseKey(rec.version, rec.integrity) ||
    typeof rec.installedAt !== "string"
  ) {
    return null;
  }
  const contentDigest = typeof rec.contentDigest === "string" && CONTENT_DIGEST.test(rec.contentDigest) ? rec.contentDigest : null;
  return { version: rec.version, integrity: rec.integrity, contentDigest, key: rec.key, installedAt: rec.installedAt };
}

/**
 * Resolves whether automatic updates are enabled:
 * 1. `OTTI_CONNECT_NO_AUTO_UPDATE=1|true` -> off (container / operator override, never saved).
 * 2. Explicit `--auto-update` / `--no-auto-update` flag -> saved in `<configDir>/updates/settings.json`.
 * 3. Saved choice in `settings.json`.
 * 4. Default: on for published releases, off for development builds.
 */
export function resolveUpdatePolicy(configDir: string, flag: boolean | undefined, runningVersion = CONNECTOR.version): UpdatePolicy {
  const disabledEnv = process.env[NO_AUTO_UPDATE_ENV]?.trim().toLowerCase();
  if (disabledEnv === "1" || disabledEnv === "true") return { enabled: false, source: "env" };
  const dir = updatesDir(configDir);
  if (flag !== undefined) {
    try {
      writeJsonAtomic(dir, SETTINGS_FILE, { enabled: flag });
    } catch {
      // Unwritable config dir fails later when taking lock/saving sign-in.
    }
    return { enabled: flag, source: "explicit" };
  }
  const saved = readJsonOptional(join(dir, SETTINGS_FILE)) as { enabled?: unknown } | undefined;
  if (saved && typeof saved === "object" && typeof saved.enabled === "boolean") {
    return { enabled: saved.enabled, source: "saved" };
  }
  return { enabled: !isDevelopmentVersion(runningVersion), source: "default" };
}

/**
 * Records the bootstrap CLI version. When the person explicitly installs or
 * runs a different package version (e.g. a new `npx @octomerge/otti-connect@<ver>`
 * or global install), any older staged pointer is moved to `previous.json` so
 * the explicit upgrade takes effect immediately.
 */
export function selectBootstrapVersion(configDir: string, bootstrapVersion: string): void {
  const dir = updatesDir(configDir);
  const previous = readJsonOptional(join(dir, BOOTSTRAP_FILE)) as { version?: unknown } | undefined;
  if (previous && typeof previous.version === "string" && previous.version !== bootstrapVersion) {
    const currentPath = join(dir, CURRENT_FILE);
    if (existsSync(currentPath)) {
      try {
        renameFile(currentPath, join(dir, PREVIOUS_FILE));
      } catch {
        // Best-effort.
      }
    }
  }
  try {
    writeJsonAtomic(dir, BOOTSTRAP_FILE, { version: bootstrapVersion });
  } catch {
    // Unwritable dir will fail when the child starts.
  }
}

function validatePackageManifest(raw: unknown, expectedVersion: string): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const manifest = raw as Record<string, unknown>;
  if (manifest.name !== PACKAGE_NAME || manifest.version !== expectedVersion) return false;
  for (const field of FORBIDDEN_MANIFEST_FIELDS) {
    if (manifest[field] !== undefined) return false;
  }
  const bin = manifest.bin && typeof manifest.bin === "object" && !Array.isArray(manifest.bin) ? (manifest.bin as Record<string, unknown>) : null;
  if (!bin || Object.keys(bin).length !== 1 || String(bin[CONNECTOR.name] ?? "").replace(/^\.\//, "") !== "dist/otti-connect.mjs") return false;
  return true;
}

/** Returns the verified bundle entrypoint for an installed release record, or null if missing/corrupt. */
export function verifyInstalledRelease(configDir: string, record: InstalledReleaseRecord): string | null {
  const dir = join(releasesDir(configDir), record.key);
  const saved = parseInstalledRecord(readJsonOptional(join(dir, RELEASE_META_FILE)));
  if (!saved || saved.key !== record.key || saved.version !== record.version || saved.integrity !== record.integrity) return null;
  const manifest = readJsonOptional(join(dir, PACKAGE_FILE));
  if (!validatePackageManifest(manifest, record.version)) return null;
  const entry = join(dir, BUNDLE_FILE);
  if (!existsSync(entry)) return null;
  return entry;
}

/** Reads and verifies the currently active staged release, if any. */
export function currentStagedEntry(configDir: string): { record: InstalledReleaseRecord; entrypoint: string } | null {
  const record = parseInstalledRecord(readJsonOptional(join(updatesDir(configDir), CURRENT_FILE)));
  if (!record) return null;
  const entrypoint = verifyInstalledRelease(configDir, record);
  return entrypoint ? { record, entrypoint } : null;
}

/** Extracts specific regular files from an in-memory POSIX tar buffer (zero external binaries, no path traversal). */
export function extractTarMembers(tar: Buffer, wanted: ReadonlySet<string>): Map<string, Buffer> {
  const BLOCK = 512;
  const files = new Map<string, Buffer>();
  let offset = 0;
  let nextName: string | null = null;
  const text = (start: number, length: number) => {
    const slice = tar.subarray(start, start + length);
    const nul = slice.indexOf(0);
    return slice.subarray(0, nul < 0 ? length : nul).toString("utf8");
  };
  const sizeOf = (headerStart: number) => {
    const first = tar[headerStart + 124]!;
    if (first & 0x80) {
      let size = 0;
      for (let index = 125; index < 136; index++) size = size * 256 + tar[headerStart + index]!;
      return size;
    }
    return parseInt(text(headerStart + 124, 12).trim() || "0", 8) || 0;
  };
  while (offset + BLOCK <= tar.length) {
    let allZero = true;
    for (let index = 0; index < BLOCK; index++) {
      if (tar[offset + index] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;
    const prefix = text(offset + 257, 5) === "ustar" ? text(offset + 345, 155) : "";
    const rawName = nextName ?? (prefix ? `${prefix}/${text(offset, 100)}` : text(offset, 100));
    const name = rawName.replace(/^\.\//, "");
    nextName = null;
    const size = sizeOf(offset);
    const type = String.fromCharCode(tar[offset + 156]!);
    offset += BLOCK;
    const dataEnd = offset + size;
    if (dataEnd > tar.length) throw new Error("Truncated tar archive");
    if (type === "L") {
      nextName = tar.subarray(offset, dataEnd).toString("utf8").replace(/\0+$/, "");
    } else if (type === "x") {
      const pax = tar.subarray(offset, dataEnd).toString("utf8");
      const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(pax);
      if (match) nextName = match[1]!;
    } else if ((type === "0" || type === "\0" || type === "7") && wanted.has(name)) {
      files.set(name, Buffer.from(tar.subarray(offset, dataEnd)));
      if (files.size === wanted.size) break;
    }
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;
    offset = dataEnd + padding;
  }
  return files;
}

function verifyIntegrity(bytes: Buffer, expected: string): boolean {
  const actual = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const left = Buffer.from(actual, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

async function downloadTarball(url: string, signal?: AbortSignal): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`download timed out after ${DOWNLOAD_TIMEOUT_MS / 1000} s`)), DOWNLOAD_TIMEOUT_MS);
  const stop = () => controller.abort(signal?.reason ?? new Error("stopped"));
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop, { once: true });
  try {
    const response = await fetch(url, { redirect: "error", signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status} downloading ${url}`);
    const contentLength = Number(response.headers.get("content-length") ?? 0);
    if (contentLength > MAX_TARBALL_BYTES) throw new Error(`tarball exceeds ${MAX_TARBALL_BYTES} byte limit`);
    const reader = response.body?.getReader();
    if (!reader) return Buffer.from(await response.arrayBuffer());
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_TARBALL_BYTES) throw new Error(`tarball exceeds ${MAX_TARBALL_BYTES} byte limit`);
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

async function preflightBundle(bundlePath: string, expectedVersion: string): Promise<void> {
  const { stdout } = await execFileAsync(process.execPath, [bundlePath, "--version"], {
    timeout: PREFLIGHT_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
    windowsHide: true,
    env: { ...process.env, [UPDATE_CHILD_ENV]: "1" },
  });
  const line = stdout.trim();
  if (!line.startsWith(`${CONNECTOR.name} ${expectedVersion} (`)) {
    throw new Error(`preflight reported "${line}", expected "${CONNECTOR.name} ${expectedVersion} (…)"`);
  }
}

/** Removes a folder, or leaves it where that fails, as on Windows while another program has a file in it open. */
function removeQuietly(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // It is in nobody's way.
  }
}

function pruneOldReleases(configDir: string, keepKeys: ReadonlySet<string>): void {
  const dir = releasesDir(configDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(".") || keepKeys.has(name)) continue;
    removeQuietly(join(dir, name));
  }
}

/**
 * Downloads, verifies, extracts, preflights and activates `release` in
 * `<configDir>/updates/`, leaving any running process untouched until it
 * chooses to restart.
 */
export async function stageAndActivateRelease(
  configDir: string,
  release: ConnectorUpdateRelease,
  signal?: AbortSignal,
): Promise<InstalledReleaseRecord> {
  const root = updatesDir(configDir);
  const store = releasesDir(configDir);
  ensurePrivateDir(root);
  ensurePrivateDir(store);

  const key = releaseKey(release.version, release.integrity);
  const record: InstalledReleaseRecord = {
    version: release.version,
    integrity: release.integrity,
    contentDigest: release.contentDigest ?? null,
    key,
    installedAt: new Date().toISOString(),
  };

  let entrypoint = verifyInstalledRelease(configDir, record);
  if (!entrypoint) {
    const tgz = await downloadTarball(release.tarball, signal);
    if (!verifyIntegrity(tgz, release.integrity)) {
      throw new Error(`SHA-512 integrity mismatch for ${PACKAGE_NAME}@${release.version}`);
    }
    const tar = gunzipSync(tgz);
    const wanted = new Set(["package/package.json", "package/dist/otti-connect.mjs"]);
    const extracted = extractTarMembers(tar, wanted);
    const pkgBytes = extracted.get("package/package.json");
    const bundleBytes = extracted.get("package/dist/otti-connect.mjs");
    if (!pkgBytes || !bundleBytes) throw new Error(`tarball is missing package.json or dist/otti-connect.mjs`);

    let manifest: unknown;
    try {
      manifest = JSON.parse(pkgBytes.toString("utf8"));
    } catch {
      throw new Error("package.json inside tarball is not valid JSON");
    }
    if (!validatePackageManifest(manifest, release.version)) {
      throw new Error(`package.json inside tarball failed validation for ${PACKAGE_NAME}@${release.version}`);
    }
    if (!bundleBytes.subarray(0, 32).toString("utf8").startsWith("#!/usr/bin/env node")) {
      throw new Error("dist/otti-connect.mjs is missing #!/usr/bin/env node shebang");
    }

    const staging = join(store, `.staging-${process.pid}-${randomBytes(4).toString("hex")}`);
    const finalDir = join(store, key);
    try {
      ensurePrivateDir(staging);
      const stagedBundle = join(staging, BUNDLE_FILE);
      writeFileSync(stagedBundle, bundleBytes, { mode: 0o700 });
      chmodSync(stagedBundle, 0o700);
      writeFileSync(join(staging, PACKAGE_FILE), pkgBytes, { mode: 0o600 });
      await preflightBundle(stagedBundle, release.version);
      writeJsonAtomic(staging, RELEASE_META_FILE, record);

      if (existsSync(finalDir)) {
        const aside = join(store, `.old-${process.pid}-${randomBytes(4).toString("hex")}`);
        await renameFolder(finalDir, aside);
        await renameFolder(staging, finalDir);
        removeQuietly(aside);
      } else {
        await renameFolder(staging, finalDir);
      }
    } catch (error) {
      removeQuietly(staging);
      throw error;
    }
    entrypoint = verifyInstalledRelease(configDir, record);
    if (!entrypoint) throw new Error("staged release failed post-install verification");
  } else {
    await preflightBundle(entrypoint, release.version);
  }

  const previous = parseInstalledRecord(readJsonOptional(join(root, CURRENT_FILE)));
  if (previous && previous.key !== record.key) {
    writeJsonAtomic(root, PREVIOUS_FILE, previous);
  }
  writeJsonAtomic(root, CURRENT_FILE, record);

  const keep = new Set<string>([record.key]);
  if (previous) keep.add(previous.key);
  // Keep whichever release directory this running process itself came from.
  const runningEntry = process.argv[1] ?? "";
  if (runningEntry.startsWith(store)) {
    const rel = runningEntry.slice(store.length + 1).split(/[\\/]/)[0];
    if (rel) keep.add(rel);
  }
  pruneOldReleases(configDir, keep);
  return record;
}

/**
 * Thin launcher loop for `otti-connect start` when automatic updates are
 * enabled: spawns the selected release (or bootstrap) as a child with
 * `OTTI_CONNECT_UPDATE_CHILD=1`, forwards signals, and restarts immediately
 * whenever the child exits with code 75 after staging an update. On Windows
 * the console tells the child itself of Ctrl+C and of its window closing, and
 * a signal from here would end it at once: the launcher only waits for it. It
 * also prints there what the child writes, so that a selection in the window,
 * which holds back who prints, keeps no child from ending (`print`).
 */
export async function runUpdaterLauncher(configDir: string, argv: readonly string[]): Promise<number> {
  selectBootstrapVersion(configDir, CONNECTOR.version);
  let lastRestart: { key: string; at: number } | null = null;
  let args = argv;
  for (;;) {
    const staged = currentStagedEntry(configDir);
    const entrypoint = staged ? staged.entrypoint : process.argv[1]!;
    const activeKey = staged ? staged.record.key : `bootstrap:${CONNECTOR.version}`;
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      const inWindow = WINDOWS && !!process.stdout.isTTY;
      const child = spawn(process.execPath, [entrypoint, ...args], {
        stdio: ["inherit", inWindow ? "pipe" : "inherit", inWindow && process.stderr.isTTY ? "pipe" : "inherit"],
        env: { ...process.env, [UPDATE_CHILD_ENV]: "1", ...(inWindow ? { [IN_WINDOW_ENV]: "1" } : {}) },
        windowsHide: true,
      });
      for (const output of [child.stdout, child.stderr]) output?.setEncoding("utf8").on("data", print);
      const forward = (signal: NodeJS.Signals) => {
        if (WINDOWS) return;
        try {
          child.kill(signal);
        } catch {
          // Already exited.
        }
      };
      for (const signal of STOP_SIGNALS) process.on(signal, forward);
      const done = () => {
        for (const signal of STOP_SIGNALS) process.off(signal, forward);
      };
      child.on("error", (error) => {
        done();
        reject(error);
      });
      child.on("exit", (code, signal) => {
        done();
        // Its last words may still be on their way.
        if (inWindow) setTimeout(() => resolve({ code, signal }), LAST_WORDS_MS);
        else resolve({ code, signal });
      });
      child.on("close", (code, signal) => resolve({ code, signal }));
    });

    if (result.signal) {
      return result.signal === "SIGINT" ? 130 : result.signal === "SIGTERM" ? 143 : 1;
    }
    if (result.code === UPDATE_RESTART_EXIT_CODE) {
      const next = currentStagedEntry(configDir);
      const nextKey = next ? next.record.key : activeKey;
      const now = performance.now();
      if (lastRestart && lastRestart.key === nextKey && now - lastRestart.at < RAPID_RESTART_WINDOW_MS) {
        process.stderr.write(`${CONNECTOR.name}: update restart loop detected for ${next?.record.version ?? activeKey}; stopping.\n`);
        return 1;
      }
      lastRestart = { key: nextKey, at: now };
      // They set the computer's setting once, at the person's start: someone may have changed it since.
      args = argv.filter((arg) => arg !== "--keep-awake" && arg !== "--no-keep-awake");
      continue;
    }
    return result.code ?? 1;
  }
}
