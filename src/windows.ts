import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { Worker } from "node:worker_threads";
import { sleep } from "./http";
import type { SystemHold } from "./keep-awake";

/**
 * What Octomerge Connect needs on Windows beside what Node.js gives.
 *
 * Ending a turn with everything it started: macOS and Linux do that by its
 * process group, which Windows doesn't have. It has job objects: every
 * process that one in a job starts is in the job too, from its first
 * instruction, however deep and detached, and ending the job ends them all.
 * Node.js can't make one, so Windows' own PowerShell does (`WindowsHelper`),
 * in one hidden process that runs as long as Octomerge Connect does. It
 * holds the jobs' only handles, and Windows ends a job with its last handle:
 * however Octomerge Connect ends, the helper's input closes, the helper
 * ends, and nothing of a turn is left.
 */

export const WINDOWS = process.platform === "win32";

/** The signals that stop Octomerge Connect. A console on Windows sends Ctrl+C as SIGINT, Ctrl+Break as SIGBREAK, and its
 * window closing, or the person signing out, as SIGHUP: about five seconds later Windows ends every program in it. */
export const STOP_SIGNALS: readonly NodeJS.Signals[] = WINDOWS ? ["SIGINT", "SIGBREAK", "SIGHUP"] : ["SIGINT", "SIGTERM"];

/** One of Windows' own programs, by its path under System32: never one that the PATH or the working folder offers. */
export const systemProgram = (...path: string[]): string => join(process.env.SystemRoot || "C:\\Windows", "System32", ...path);

// ---------------------------------------------------------------------------
// The window
// ---------------------------------------------------------------------------

/** Tells a process that another one shows in a window what it prints (`runUpdaterLauncher`). */
export const IN_WINDOW_ENV = "OTTI_CONNECT_IN_WINDOW";
/** How long the end waits for what isn't in the window yet. */
const PRINT_MS = 1_000;
/** The thread that prints: it answers each text once that is in the window. */
const PRINTER = `
const { parentPort } = require("node:worker_threads");
const out = new (require("node:tty").WriteStream)(1);
parentPort.on("message", (text) => out.write(text, () => parentPort.postMessage(null)));
`;

let printer: Worker | "none" | null = null;
let unprinted = 0;
let allPrinted: (() => void) | null = null;

/** Whether the person sees what is printed, in a terminal. */
export const inTerminal = (): boolean => !!process.stdout.isTTY || process.env[IN_WINDOW_ENV] === "1";

/**
 * Prints for the person. Windows' own console lets no program write while something in its window is selected, and a
 * click into the window selects. Node.js waits for that with all else that it does: the agents' turns, and the word to
 * Octomerge, which soon takes the computer for gone. So a thread of its own prints there, and only the text waits until
 * the selection ends.
 */
export function print(text: string): void {
  if (!WINDOWS || !process.stdout.isTTY || printer === "none") {
    process.stdout.write(text);
    return;
  }
  if (!printer) {
    printer = new Worker(PRINTER, { eval: true });
    printer.on("message", () => {
      if (!--unprinted) allPrinted?.();
    });
    // Without the thread the rest is printed from here.
    printer.on("error", () => {
      printer = "none";
      unprinted = 0;
      allPrinted?.();
    });
    printer.unref();
  }
  unprinted++;
  printer.postMessage(text);
}

/** Resolves once all of it is printed, or after a second while a selection holds it back. This process then still ends
 * only with its thread, once the selection does; one whose output another process prints ends at once. */
export function printed(): Promise<void> {
  if (!unprinted) return new Promise((resolve) => void process.stdout.write("", () => resolve()));
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, PRINT_MS);
    allPrinted = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

// ---------------------------------------------------------------------------
// The helper: job objects, and keeping the computer awake
// ---------------------------------------------------------------------------

/**
 * The helper's program, which PowerShell compiles. Each line of its input is `<number> <request> <value>`, and its
 * answer `<number>` with nothing else once it did it, or with what went wrong. It writes `ready` first.
 *
 * - `hold <process>`: puts a process into a new job, which the request's number names from then on.
 * - `end <job>`: ends every process of the job, and answers once they are gone.
 * - `awake <why>`: the computer doesn't go to sleep by itself. Asked again, it asks Windows again.
 * - `rest <seconds>`: it may again, or that many seconds after the input closed.
 */
const PROGRAM = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

public static class OttiConnect {
  [StructLayout(LayoutKind.Sequential)] struct Limits {
    public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinimumSet, MaximumSet; public uint Processes; public UIntPtr Affinity; public uint Priority, Scheduling;
    public ulong Reads, Writes, Others, BytesRead, BytesWritten, BytesOther; public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
  }
  [StructLayout(LayoutKind.Sequential)] struct Counts { public long User, Kernel, PeriodUser, PeriodKernel; public uint PageFaults, Total, Active, Terminated; }
  [StructLayout(LayoutKind.Sequential)] struct Reason { public uint Version, Flags; [MarshalAs(UnmanagedType.LPWStr)] public string Text; public IntPtr Unused1, Unused2; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits limits, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Counts counts, int size, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr PowerCreateRequest(ref Reason reason);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool PowerSetRequest(IntPtr request, int kind);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  const int BasicAccounting = 1, ExtendedLimits = 9, SystemRequired = 1;
  const uint KillOnClose = 0x2000, TerminateAndSetQuota = 0x101, SimpleText = 1;
  static readonly Dictionary<string, IntPtr> jobs = new Dictionary<string, IntPtr>();
  static IntPtr power = IntPtr.Zero;
  static int restAfter = 0;

  static Exception Failed(string call) { return new Exception(call + " failed (Windows error " + Marshal.GetLastWin32Error() + ")"); }

  static void Hold(string name, uint id) {
    IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero), process = IntPtr.Zero;
    if (job == IntPtr.Zero) throw Failed("CreateJobObject");
    try {
      Limits limits = new Limits(); limits.Flags = KillOnClose;
      if (!SetInformationJobObject(job, ExtendedLimits, ref limits, Marshal.SizeOf(typeof(Limits)))) throw Failed("SetInformationJobObject");
      process = OpenProcess(TerminateAndSetQuota, false, id);
      if (process == IntPtr.Zero) throw Failed("OpenProcess");
      if (!AssignProcessToJobObject(job, process)) throw Failed("AssignProcessToJobObject");
    } catch { CloseHandle(job); throw; } finally { if (process != IntPtr.Zero) CloseHandle(process); }
    jobs[name] = job;
  }

  static uint Active(IntPtr job) {
    Counts counts;
    if (!QueryInformationJobObject(job, BasicAccounting, out counts, Marshal.SizeOf(typeof(Counts)), IntPtr.Zero)) throw Failed("QueryInformationJobObject");
    return counts.Active;
  }

  static void End(string name) {
    IntPtr job;
    if (!jobs.TryGetValue(name, out job)) return;
    jobs.Remove(name);
    try {
      if (!TerminateJobObject(job, 1)) throw Failed("TerminateJobObject");
      // It answers before all of them are gone.
      for (int waited = 0; waited < 2000 && Active(job) > 0; waited += 10) Thread.Sleep(10);
      if (Active(job) > 0) throw new Exception(Active(job) + " of its programs didn't end");
    } finally { CloseHandle(job); }
  }

  static void Awake(string why) {
    Reason reason = new Reason(); reason.Flags = SimpleText; reason.Text = why;
    IntPtr request = PowerCreateRequest(ref reason);
    if (!PowerSetRequest(request, SystemRequired)) throw Failed("PowerSetRequest");
    Rest(); power = request; restAfter = 0;
  }

  static void Rest() { if (power != IntPtr.Zero) CloseHandle(power); power = IntPtr.Zero; }

  public static void Run() {
    Console.Out.WriteLine("ready");
    for (string line = Console.In.ReadLine(); line != null; line = Console.In.ReadLine()) {
      string[] words = line.Split(new char[] { ' ' }, 3);
      string problem = "";
      try {
        if (words[1] == "hold") Hold(words[0], uint.Parse(words[2]));
        else if (words[1] == "end") End(words[2]);
        else if (words[1] == "awake") Awake(words[2]);
        else if (words[1] == "rest") { restAfter = int.Parse(words[2]); if (restAfter == 0) Rest(); }
        else problem = "unknown request";
      } catch (Exception error) { problem = error.Message; }
      Console.Out.WriteLine((words[0] + " " + problem).TrimEnd());
    }
    foreach (IntPtr job in jobs.Values) CloseHandle(job);
    if (power != IntPtr.Zero) Thread.Sleep(restAfter * 1000);
  }
}`;
const SCRIPT = ["$ErrorActionPreference = 'Stop'", "try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch {}", `Add-Type -TypeDefinition @'${PROGRAM}\n'@`, "[OttiConnect]::Run()"].join("\n");
const POWERSHELL = systemProgram("WindowsPowerShell", "v1.0", "powershell.exe");
const POWERSHELL_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", SCRIPT];

/** Compiling the program takes a second or two, and longer on a busy computer whose virus scanner looks at it. */
const START_MS = 60_000;
/** The longest an answer may take. The helper itself waits two seconds for a job's programs to end. */
const ANSWER_MS = 15_000;
/** The longest a restart waits for the hold that lasts over it. */
const APART_MS = 15_000;

/** Windows' PowerShell can't do what the helper needs here, as where an administrator allows no scripts of one's own. */
export class WindowsHelperError extends Error {}

type Running = {
  /** Resolves once the helper did it; rejects with what went wrong, or when the helper ended. */
  ask(request: string): Promise<number>;
  /** Closes its input, on which it ends. */
  close(): void;
  readonly gone: boolean;
};

/** The helper's environment: not the folder of modules that a newer PowerShell, in which Octomerge Connect was started, set
 * for itself. */
function helperEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^PSModulePath$/i.test(name)));
}

async function startHelper(): Promise<Running> {
  // `windowsHide` gives it a console of its own without a window: Ctrl+C in the person's terminal doesn't reach it, and
  // what it starts itself, the compiler, opens no window. Without any console, PowerShell doesn't run.
  const child = spawn(POWERSHELL, POWERSHELL_ARGS, { env: helperEnvironment(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const waiting = new Map<number, { resolve(number: number): void; reject(error: Error): void }>();
  let ready: () => void, failed: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => ((ready = resolve), (failed = reject)));
  let gone = false;
  let numbers = 0;
  let text = "";
  let said = "";
  // Only a request that waits for its answer keeps this process running.
  const handles = [child, child.stdin, child.stdout, child.stderr] as unknown as Array<{ ref?(): void; unref?(): void }>;
  const keepRunning = (wanted: boolean) => handles.forEach((handle) => (wanted ? handle.ref?.() : handle.unref?.()));
  const end = (why: string) => {
    gone = true;
    const error = new WindowsHelperError(why);
    failed(error);
    for (const request of waiting.values()) request.reject(error);
    waiting.clear();
  };
  child.stdin.on("error", () => {
    // It ended: its exit says so.
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => void (said = (said + chunk).slice(0, 4_000)));
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (text + chunk).split(/\r?\n/);
    text = lines.pop()!;
    for (const line of lines) {
      if (line === "ready") ready();
      const [, number, problem] = /^(\d+)(?: (.*))?$/.exec(line) ?? [];
      const request = waiting.get(Number(number));
      waiting.delete(Number(number));
      if (!waiting.size) keepRunning(false);
      if (problem) request?.reject(new WindowsHelperError(problem));
      else request?.resolve(Number(number));
    }
  });
  child.on("error", (error) => end(`Windows PowerShell couldn't start: ${(error as NodeJS.ErrnoException).code ?? error.message}`));
  child.on("exit", () => end(`Windows PowerShell ended${said.trim() ? `: ${said.trim().split(/\r?\n/)[0]!.slice(0, 300)}` : ""}`));
  const timer = setTimeout(() => {
    end(`Windows PowerShell didn't answer within ${START_MS / 1000} s`);
    child.kill();
  }, START_MS);
  try {
    await started;
  } finally {
    clearTimeout(timer);
    keepRunning(false);
  }
  return {
    ask: (request) =>
      new Promise((resolve, reject) => {
        if (gone) return reject(new WindowsHelperError("Windows PowerShell ended"));
        const number = ++numbers;
        // A helper that stopped answering is ended, and its jobs with it: nothing of a turn may stay because of it.
        const late = setTimeout(() => {
          end(`Windows PowerShell stopped answering`);
          child.kill();
        }, ANSWER_MS);
        waiting.set(number, {
          resolve: (answer) => (clearTimeout(late), resolve(answer)),
          reject: (error) => (clearTimeout(late), reject(error)),
        });
        keepRunning(true);
        child.stdin.write(`${number} ${request}\n`);
      }),
    close: () => void child.stdin.end(),
    get gone() {
      return gone;
    },
  };
}

/** Keeps the computer awake for some seconds more, also once this process has ended: Windows ends what a Node.js process
 * started with it, but not a detached one. That one has no console, so another Node.js starts the helper there. Resolves
 * once the computer is held that way, or can't be. */
function awakeApart(why: string, seconds: number): Promise<void> {
  const input = `1 awake ${why}\n2 rest ${seconds}\n`;
  const program = `const helper = require("node:child_process").spawn(${JSON.stringify(POWERSHELL)}, ${JSON.stringify(POWERSHELL_ARGS)}, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }); process.stdout.on("error", () => {}); helper.stdout.on("data", (text) => process.stdout.write(text)); helper.stdin.end(${JSON.stringify(input)});`;
  const child = spawn(process.execPath, ["-e", program], { env: helperEnvironment(), stdio: ["ignore", "pipe", "ignore"], detached: true, windowsHide: true });
  child.unref();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, APART_MS);
    const done = () => {
      clearTimeout(timer);
      child.stdout.destroy();
      resolve();
    };
    let said = "";
    // Its answer to the first request.
    child.stdout.setEncoding("utf8").on("data", (text: string) => void (/^1$/m.test((said += text.replace(/\r/g, ""))) && done()));
    child.on("error", done);
    child.on("exit", done);
  });
}

/** A process in a job of its own, with everything it starts from then on. */
export type HeldProcess = {
  /** Ends all of them, and resolves once they are gone: with false when the helper had ended before, and they with it. */
  end(): Promise<boolean>;
};

export class WindowsHelper {
  private running: Promise<Running> | null = null;
  /** The hold that lasts longer than this process, under way. */
  private apart: Promise<void> | null = null;

  /** The helper, started when it isn't running. Throws WindowsHelperError where this computer doesn't let it run. */
  private async helper(): Promise<Running> {
    const running = (this.running ??= startHelper());
    try {
      const helper = await running;
      if (!helper.gone) return helper;
    } catch (error) {
      if (this.running === running) this.running = null;
      throw error;
    }
    // It ended meanwhile: another one takes its place.
    if (this.running === running) this.running = null;
    return this.helper();
  }

  /** Starts it ahead of the first turn, which then doesn't wait for it. */
  async start(): Promise<void> {
    await this.helper();
  }

  /** Puts a process into a job of its own. What it started before that isn't in it. */
  async hold(pid: number): Promise<HeldProcess> {
    const helper = await this.helper();
    const job = await helper.ask(`hold ${pid}`);
    return {
      end: () =>
        helper.ask(`end ${job}`).then(
          () => true,
          (error: unknown) => {
            if (helper.gone) return false;
            throw error;
          },
        ),
    };
  }

  /** Keeps the computer from going to sleep by itself (keep-awake.ts). */
  async awake(why: string): Promise<SystemHold> {
    const helper = await this.helper();
    await helper.ask(`awake ${why}`);
    let released = false;
    return {
      held: () => !released && !helper.gone,
      renew: () => void helper.ask(`awake ${why}`).catch(() => {}),
      release: (seconds = 0) => {
        released = true;
        if (seconds) this.apart = awakeApart(why, seconds);
        else helper.ask("rest 0").catch(() => {});
      },
    };
  }

  /** Ends the helper, and with it every job and the hold on the computer: once the one that lasts longer is there, since
   * Windows may go to sleep seconds after the last one ends. */
  async stop(): Promise<void> {
    const { running, apart } = this;
    this.running = null;
    await apart;
    await running?.then((helper) => helper.close(), () => {});
  }
}

// ---------------------------------------------------------------------------
// Programs, files and folders
// ---------------------------------------------------------------------------

/** Ends a command that took too long, and what it started. */
export function endTree(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;
  spawn(systemProgram("taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill("SIGKILL"));
}

/** Windows renames and removes nothing that another program has open, as a virus scanner has a new file for a moment. */
const openElsewhere = (error: unknown) => WINDOWS && ["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "");
const OPEN_ELSEWHERE_MS = 20_000;

/** Renames a folder, once no other program has a file in it open. */
export async function renameFolder(from: string, to: string): Promise<void> {
  for (const until = performance.now() + OPEN_ELSEWHERE_MS; ; await sleep(200))
    try {
      return renameSync(from, to);
    } catch (error) {
      if (!openElsewhere(error) || performance.now() >= until) throw error;
    }
}

/** Renames a small file into place, at once: a program that reads the old one has it open for a moment only. */
export function renameFile(from: string, to: string): void {
  for (let attempt = 1; ; attempt++)
    try {
      return renameSync(from, to);
    } catch (error) {
      if (!openElsewhere(error) || attempt >= 40) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
}

/** What Node.js's `rm` and `rmSync` take to try again while another program has a file open. */
export const REMOVE_RETRIES = WINDOWS ? { maxRetries: 10, retryDelay: 100 } : {};

/** Whether a path is in the home folder, which the person alone can open there (with the system and administrators). */
function inHome(path: string): boolean {
  const fromHome = relative(homedir(), path);
  return !isAbsolute(fromHome) && !fromHome.startsWith("..");
}

/**
 * Gives a new and empty file, or a folder and what will be made in it, an access list with the person, the system and
 * administrators alone, and throws where it didn't get that. Windows reports success as well on a drive that keeps no such
 * lists, or lists of accounts of its own, so the list it saves afterwards decides: SDDL, the same in every language.
 */
function onlyForThePerson(path: string, rights: string): void {
  const run = (program: string, ...args: string[]) => {
    const { status, stdout } = spawnSync(systemProgram(program), args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    if (status !== 0) throw new Error(`Windows didn't make ${path} one that only you can open`);
    return stdout;
  };
  const person = /"(S-1-[\d-]+)"/.exec(run("whoami.exe", "/user", "/fo", "csv", "/nh"))?.[1] ?? "";
  // In a folder that passes nothing on, a new file has entries of its own, one for this sign-in to Windows among them.
  run("icacls.exe", path, "/reset");
  run("icacls.exe", path, "/inheritance:r", "/grant:r", ...[person, "S-1-5-18", "S-1-5-32-544"].map((who) => `*${who}:${rights}`));
  const saved = join(tmpdir(), `otti-connect-${randomBytes(8).toString("hex")}`);
  try {
    run("icacls.exe", path, "/save", saved, "/q");
    const list = /^D:[A-Z]*((?:\([^()]*\))+)(?:S:.*)?$/m.exec(readFileSync(saved, "utf16le"))?.[1];
    if (!list) throw new Error("its drive keeps no access rights, as with FAT or exFAT, so every account of this computer could open it");
    // The account ends an entry. SY and BA are the system and administrators, LA is the computer's own Administrator.
    const ours = [person, "SY", "BA", ...(person.endsWith("-500") ? ["LA"] : [])];
    if ([...list.matchAll(/([^;()]*)\)/g)].some(([, who]) => !ours.includes(who!)))
      throw new Error("its drive keeps files under accounts of its own, as a network drive does, so nobody can tell who else could open it");
  } finally {
    rmSync(saved, { force: true });
  }
}

/**
 * Makes a folder that only the person can open. Windows has no modes for that: a folder can be opened by those who can
 * open the one it is made in, which in the home folder is the person alone, and elsewhere, as on another drive,
 * everybody. So one made elsewhere gets an access list of its own. One that is there already keeps what it has, as on
 * macOS and Linux.
 */
export function makePrivateFolder(dir: string): void {
  const made = mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!WINDOWS || !made || inHome(made)) return;
  try {
    onlyForThePerson(made, "(OI)(CI)F");
  } catch (error) {
    try {
      rmSync(made, { recursive: true, force: true, ...REMOVE_RETRIES });
    } catch {
      // A virus scanner or the Explorer still has it open. What the person needs to know is why it isn't used.
    }
    throw error;
  }
}

/**
 * Where a file for the person alone is made before it is renamed into `dir`: there, where its mode or the home folder
 * keeps it private. In a folder on Windows that others can open too, it is made in a new private one, so that nobody can
 * have it open from before it got its own access list. `keep` gives it that list, once it is there and before anything
 * is written to it, and `done` removes what is left.
 */
export function privatePlace(dir: string): { folder: string; keep(file: string): void; done(): void } {
  if (!WINDOWS || inHome(dir)) return { folder: dir, keep() {}, done() {} };
  const folder = join(dir, `.${randomBytes(8).toString("hex")}`);
  makePrivateFolder(folder);
  return { folder, keep: (file) => onlyForThePerson(file, "F"), done: () => rmSync(folder, { recursive: true, force: true, ...REMOVE_RETRIES }) };
}
