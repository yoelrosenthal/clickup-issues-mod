// The mod's command line. clickup-mod.cmd (Windows) and clickup-mod.sh (macOS, Linux) run it with
// T3 Code's own runtime, so Node need not be installed. Every command can be repeated safely.
//
//   install      add the mod to T3 Code; nothing to do if it is there (again after T3 Code updates)
//   update       get the latest mod with git, then install (on Windows with --wait --notify)
//   status       say whether it is installed and fits this build; exit 1 if not
//   uninstall    take it out again
//   schedule     run "update" every --every <minutes> (default 60); also at login on macOS and at
//                start-up on Linux, where it runs "install" only (see schedule.ts)
//   unschedule   stop that
//
//   --wait       if T3 Code must change but is open or updating, wait until it is quit and any
//                update has finished (otherwise exit 4)
//   --notify     if it must wait for T3 Code to be quit, say so in a system notification
//   --start      start T3 Code afterwards, unless it is open
//   --log <file> append what happened to a .log file, with times
//   --asar <p>   another app.asar (default: the installed app)
//   --mod <dir>  the mod folder T3 Code should load (default: this one)
//
// Exit codes: 0 done or nothing to do, 1 not installed (status), 2 error, 3 needs sudo,
// 4 T3 Code is open or updating and nothing was changed (try again later).
//
// T3 Code's updater replaces the app's files after the app quits, so "quit" alone is not safe:
// nothing is changed while the updater runs, only one run of this installer changes T3 Code at a
// time, and the new archive replaces the old in one rename, re-checked just before it.
//
// T3 Code already loads compileCache.cjs into its server first. A copy of that file with one guarded
// line at the end is added to app.asar and the header points at it, so the desktop process, agents
// and worker threads never load the mod, and a missing or broken mod is logged and skipped.
// The method follows MajesteitBart/t3mods (MIT, see NOTICE.md).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { defaultAsar, layoutOf, notify, processes } from "./platform.ts";
import { isScheduled, schedule, unschedule } from "./schedule.ts";
import { isTrackerSource, patchSource } from "./server-hook.ts";

const HERE = import.meta.dirname;
/** The folder T3 Code loads the mod from: this one, unless --mod names another (a Linux schedule). */
let MOD = fs.realpathSync(HERE);
const FOLDER = ["apps", "desktop", "dist-electron"];
const FILE = "compileCache.cjs";
const BLOCK = /\n?\/\*clickup-issues:([A-Za-z0-9+/=]+)\*\/[^]*?\/\*clickup-issues:end\*\/\n?/;
const FUSES = "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// ---- asar: [4][header size][4 + padded length][length][json][padding][file data] ------------

interface Entry {
  size: number;
  offset?: string;
  unpacked?: boolean;
  integrity?: { algorithm: string; hash: string; blockSize: number; blocks: string[] };
  files?: Record<string, Entry>;
}
type Header = Entry;
/** What the line keeps of the file it replaced, so uninstall can put it back. */
interface Saved {
  entry: Entry;
  length: number;
  hash: string;
}

function parse(bytes: Buffer) {
  const header = JSON.parse(bytes.toString("utf8", 16, 16 + bytes.readUInt32LE(12))) as Header;
  return { header, data: bytes.subarray(8 + bytes.readUInt32LE(4)) };
}

function build(header: Header, parts: ReadonlyArray<Uint8Array>) {
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const padding = (4 - (json.length % 4)) % 4;
  const head = Buffer.alloc(16 + json.length + padding);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(8 + json.length + padding, 4);
  head.writeUInt32LE(4 + json.length + padding, 8);
  head.writeUInt32LE(json.length, 12);
  json.copy(head, 16);
  return Buffer.concat([head, ...parts]);
}

const folder = (header: Header) => FOLDER.reduce<Entry | undefined>((node, part) => node?.files?.[part], header)?.files;
const slice = (data: Buffer, entry: Entry) => data.subarray(Number(entry.offset), Number(entry.offset) + entry.size);

function entryFor(bytes: Buffer, offset: number): Entry {
  const blockSize = 4 * 1024 * 1024;
  const blocks = [];
  for (let i = 0; i < bytes.length; i += blockSize) blocks.push(sha256(bytes.subarray(i, i + blockSize)));
  return {
    size: bytes.length,
    integrity: { algorithm: "SHA256", hash: sha256(bytes), blockSize, blocks },
    offset: String(offset),
  };
}

// ---- the installed app ----------------------------------------------------------------------

function inspect(asar: string) {
  const stat = fs.statSync(asar);
  const { header, data } = parse(fs.readFileSync(asar));
  const entry = folder(header)?.[FILE];
  if (!entry || entry.unpacked || entry.offset === undefined) {
    throw new Error(`${FILE} is not where this mod expects it; nothing was changed.`);
  }
  const source = slice(data, entry).toString("utf8");
  const block = BLOCK.exec(source);
  return {
    asar,
    stat,
    header,
    data,
    entry,
    source,
    stock: source.replace(BLOCK, ""),
    installed: block !== null,
    current: block !== null && block[0].includes(hookLine()),
    saved: block === null ? null : (JSON.parse(Buffer.from(block[1]!, "base64").toString("utf8")) as Saved),
  };
}
type State = ReturnType<typeof inspect>;

/**
 * On macOS and Linux T3 Code loads whatever is at the mod's path, so that folder, its files and
 * every folder above it must be ones no other account can change (root aside).
 */
function requireOwnFolder(dir: string) {
  if (process.platform === "win32") return;
  const owner = fs.statSync(dir).uid;
  const mine = [dir, ...fs.readdirSync(dir).filter((name) => /\.ts$|^package\.json$/.test(name)).map((name) => path.join(dir, name))];
  const above = [];
  for (let up = dir; up !== path.dirname(up); ) above.push((up = path.dirname(up)));
  for (const file of [...mine, ...above]) {
    // dir is a real path, so only a file in it could be a link, and a link could lead anywhere.
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error(`${file} is a link; copy the real file into the mod folder. Nothing was changed.`);
    // Above the mod, a shared folder like /tmp is fine when sticky: others can't move what's yours.
    const sticky = above.includes(file) && (stat.mode & 0o1000) !== 0;
    const groupWrite = (stat.mode & 0o020) !== 0 && !onlyMember(stat.gid, stat.uid);
    if ((stat.uid !== owner && stat.uid !== 0) || (((stat.mode & 0o002) !== 0 || groupWrite) && !sticky)) {
      throw new Error(`Other accounts can change ${file}, so T3 Code shouldn't load the mod from there. Nothing was changed.`);
    }
  }
}

/**
 * Whether group gid is uid's own per-user group on Linux: named as the user, with no other member.
 * Asks the system (getent), which also sees network accounts. Anything unsure counts as shared.
 */
function onlyMember(gid: number, uid: number) {
  if (process.platform !== "linux") return false;
  const lookup = (database: string, key: number) => {
    const result = spawnSync("getent", [database, String(key)], { encoding: "utf8" });
    return result.status === 0 ? result.stdout.trim().split(":") : null;
  };
  const user = lookup("passwd", uid);
  const group = lookup("group", gid);
  if (user === null || group === null || group[0] !== user[0]) return false;
  const members = (group[3] ?? "").split(",").filter((member) => member !== "");
  if (members.some((member) => member !== user[0])) return false;
  // Nobody else may have it as their main group either (checked for local accounts).
  try {
    return fs
      .readFileSync("/etc/passwd", "utf8")
      .split("\n")
      .every((line) => line.split(":")[3] !== String(gid) || line.split(":")[2] === String(uid));
  } catch {
    return false;
  }
}

/** On macOS and Linux the app is shared by every account; the mod loads only for its owner's. */
const ownerOnly = () => (process.platform === "win32" ? "" : ` && process.getuid() === ${fs.statSync(MOD).uid}`);

const hookLine = () =>
  `if (process.env.ELECTRON_RUN_AS_NODE === "1" && require("node:worker_threads").isMainThread${ownerOnly()}) ` +
  `try { require(${JSON.stringify(path.join(MOD, "server-hook.ts"))}); } ` +
  `catch (error) { console.error("[clickup-issues] not loaded:", error && error.message); }`;

/** Whether the server file that defines the tracker registry can be patched; null if this archive has no server. */
function fitsBundle(file: string) {
  const fd = fs.openSync(file, "r");
  try {
    const read = (length: number, position: number) => {
      const bytes = Buffer.alloc(length);
      fs.readSync(fd, bytes, 0, length, position);
      return bytes;
    };
    const sizes = read(16, 0);
    const header = JSON.parse(read(sizes.readUInt32LE(12), 16).toString("utf8")) as Header;
    const files = ["apps", "server", "dist"].reduce<Entry | undefined>((node, part) => node?.files?.[part], header)?.files;
    if (files === undefined) return null;
    for (const [name, entry] of Object.entries(files)) {
      if (!name.endsWith(".mjs") || entry.offset === undefined) continue;
      const source = read(entry.size, 8 + sizes.readUInt32LE(4) + Number(entry.offset)).toString("utf8");
      if (isTrackerSource(source)) return patchSource(source) !== null;
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether T3 Code's server fits the mod; null if it was not found. */
function fitsServer(asar: string) {
  // Windows ships the server in server.asar beside app.asar; macOS and Linux inside app.asar.
  const beside = path.join(path.dirname(asar), "server.asar");
  for (const file of [beside, asar]) {
    if (!fs.existsSync(file)) continue;
    const fits = fitsBundle(file);
    if (fits !== null) return fits;
  }
  return null;
}

/** The app's Electron build checks app.asar against a fixed hash, so a patched one would not start. */
function checksArchive(asar: string) {
  return layoutOf(asar)
    .fuseFiles.filter((file) => fs.existsSync(file))
    .some((file) => {
      const binary = fs.readFileSync(file);
      const at = binary.indexOf(FUSES);
      // After the marker: version, count, then one character per fuse; the fifth is this check.
      return at !== -1 && binary[at + FUSES.length + 2 + 4] === "1".charCodeAt(0);
    });
}

/**
 * This installer's own processes, which run on T3 Code's executable (clickup-mod.cmd and
 * clickup-mod.sh use it as Node) and must not count as T3 Code: itself, and the "update" run
 * that started it.
 */
const SELF = [process.pid, Number(process.env.CLICKUP_MOD_PARENT) || process.pid];

/**
 * What stops the installer changing T3 Code now: its updater rewriting the app's files, the app
 * running, or nothing (null). The updater runs after the app quits, so a closed app is not enough.
 */
function blocker(asar: string): "updating" | "open" | null {
  const layout = layoutOf(asar);
  const others = processes().filter(({ pid }) => !SELF.includes(pid));
  if (others.some(({ executable }) => layout.updates(executable))) return "updating";
  if (others.some(({ executable }) => layout.owns(executable))) return "open";
  return null;
}

/** Exit code for "T3 Code is open or updating, nothing was changed": a scheduled run tries again later. */
const BUSY = 4;

const REFUSED = {
  open: "T3 Code is open, so nothing was changed. Quit it and run this again.",
  updating: "T3 Code is updating, so nothing was changed. Run this again when it has finished.",
};
const WAITING = {
  open: "T3 Code is open. Quit it, including the tray icon, and this will carry on.",
  updating: "T3 Code is updating. This will carry on when it has finished.",
};

function requireReady(asar: string) {
  const why = blocker(asar);
  if (why !== null) throw Object.assign(new Error(REFUSED[why]), { exitCode: BUSY });
}

/** Checks in a row with nothing in the way, a second apart, before the installer goes on. */
const SETTLE = 3;

/** Waits, without closing anything, until T3 Code is quit and any update of it has finished. */
function waitReady(asar: string) {
  if (blocker(asar) === null) return;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  let said: string | null = null;
  // Several clear checks, so an updater that starts as T3 Code quits is seen before any change.
  for (let clear = 0; clear < SETTLE; ) {
    Atomics.wait(pause, 0, 0, 1000);
    const why = blocker(asar);
    clear = why === null ? clear + 1 : 0;
    if (why !== null && why !== said) console.log(WAITING[(said = why)]);
  }
}

/**
 * Lets one run change T3 Code at a time, so a scheduled run, a waiting one and one you start
 * never overlap. False when another live run holds it; a stopped run's file is taken over.
 */
function lock(asar: string): boolean {
  const dir = process.platform === "linux" && process.getuid?.() === 0 ? "/run" : os.tmpdir();
  const file = path.join(dir, `t3-clickup-mod-${sha256(Buffer.from(asar)).slice(0, 12)}.lock`);
  const runtime = path.basename(process.execPath).toLowerCase();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      process.on("exit", () => {
        try {
          if (fs.readFileSync(file, "utf8") === String(process.pid)) fs.rmSync(file);
        } catch {}
      });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    let holder = NaN;
    try {
      holder = Number(fs.readFileSync(file, "utf8"));
    } catch {}
    // Process ids are reused, so the holder must also be running a runtime this installer runs on.
    // An id reused by T3 Code itself only holds things up until that process ends.
    const layout = layoutOf(asar);
    const live = processes().some(
      ({ pid, executable }) =>
        pid === holder && (layout.owns(executable) || [runtime, "node", "node.exe"].includes(path.basename(executable).toLowerCase())),
    );
    if (live) return false;
    fs.rmSync(file, { force: true });
  }
  return false;
}

/** Starts T3 Code as a normal app, not as the runtime this installer may be running in. */
function start(asar: string) {
  if (blocker(asar) !== null) return;
  const { launch } = layoutOf(asar);
  // Under sudo, the app would start as root and without your desktop session.
  if (launch === null || process.getuid?.() === 0) return console.log("Start T3 Code as usual.");
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ASAR;
  delete env.CLICKUP_MOD_PARENT;
  spawn(launch.command, launch.args, { env, detached: true, stdio: "ignore" }).unref();
  console.log("Starting T3 Code.");
}

/** Exit code that tells clickup-mod.sh to try again with sudo. */
const NEEDS_SUDO = 3;

/** Turns a refused write into what to do about it. */
function writeRefused(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "EROFS") {
    throw new Error("T3 Code's files are read-only (an AppImage?). Install the .deb instead; nothing was changed.");
  }
  if (code === "EACCES" || code === "EPERM") {
    if (process.platform === "darwin") {
      throw new Error(
        "macOS blocked the change. Allow your terminal app in System Settings > Privacy & Security > " +
          "App Management, then run this again. Nothing was changed.",
      );
    }
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      throw Object.assign(new Error("T3 Code's files belong to the system; this needs sudo. Nothing was changed."), {
        exitCode: NEEDS_SUDO,
      });
    }
  }
  throw error;
}

/** Replaces the archive in one step, after reading the new one back. */
function replace(state: State, header: Header, parts: ReadonlyArray<Uint8Array>, expected: string) {
  const bytes = build(header, parts);
  const check = parse(bytes);
  if (slice(check.data, folder(check.header)![FILE]!).toString("utf8") !== expected) {
    throw new Error("The new archive did not read back correctly; nothing was changed.");
  }
  const temporary = `${state.asar}.${process.pid}.clickup-tmp`;
  // A run stopped while writing leaves its copy behind; only one run holds the lock, so none is in use.
  const dir = path.dirname(state.asar);
  for (const name of fs.readdirSync(dir)) {
    if (name.startsWith(`${path.basename(state.asar)}.`) && name.endsWith(".clickup-tmp")) fs.rmSync(path.join(dir, name), { force: true });
  }
  let fd: number;
  try {
    fd = fs.openSync(temporary, "wx", state.stat.mode & 0o777);
  } catch (error) {
    writeRefused(error);
  }
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Checked last, just before the swap: T3 Code may have started, or been updated, meanwhile.
    requireReady(state.asar);
    const now = fs.statSync(state.asar);
    if (now.size !== state.stat.size || now.mtimeMs !== state.stat.mtimeMs || now.ino !== state.stat.ino) {
      throw Object.assign(new Error("T3 Code changed while this ran, so nothing was changed. Run it again."), { exitCode: BUSY });
    }
    fs.renameSync(temporary, state.asar);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// ---- commands -------------------------------------------------------------------------------

function status(asar: string) {
  const state = inspect(asar);
  const fits = fitsServer(asar);
  const loads = /require\(("[^"]*server-hook\.ts")\)/.exec(BLOCK.exec(state.source)?.[0] ?? "")?.[1];
  console.log(
    !state.installed
      ? "The ClickUp mod is not installed."
      : state.current
        ? "The ClickUp mod is installed."
        : "The ClickUp mod is installed from another folder. Run install to use this one.",
  );
  if (fits === false) console.log("It does not fit this T3 Code build, so ClickUp would be left out.");
  console.log(`  T3 Code:  ${asar}`);
  if (loads !== undefined) console.log(`  Mod:      ${path.dirname(JSON.parse(loads) as string)}`);
  console.log(`  Schedule: ${isScheduled() ? "on" : "off"}`);
  process.exitCode = state.current && fits !== false ? 0 : 1;
}

/** The archive without the mod, as header and data, written nowhere yet. */
function withoutMod(state: State): { header: Header; data: Buffer } {
  const { saved, header, data } = state;
  if (saved === null) return { header, data };
  const original = slice(data, saved.entry);
  if (original.toString("utf8") === state.stock && sha256(original) === saved.hash) {
    folder(header)![FILE] = saved.entry;
    // Our copy is dropped only when it is exactly the end of the archive, as it was written.
    const last = Number(state.entry.offset) === saved.length && saved.length + state.entry.size === data.length;
    return { header, data: last ? data.subarray(0, saved.length) : data };
  }
  // Something else rewrote the archive since: keep its work and only take our line out.
  const stock = Buffer.from(state.stock);
  folder(header)![FILE] = entryFor(stock, data.length);
  return { header, data: Buffer.concat([data, stock]) };
}

function uninstall(asar: string) {
  const state = inspect(asar);
  if (!state.installed) return console.log("The ClickUp mod is not installed; nothing to do.");
  const base = withoutMod(state);
  replace(state, base.header, [base.data], state.stock);
  console.log("Removed the ClickUp mod.");
}

function install(asar: string) {
  const state = inspect(asar);
  if (state.current) return console.log("The ClickUp mod is already installed.");
  requireOwnFolder(MOD);
  if (!state.stock.includes("server-compile-cache")) {
    throw new Error("This T3 Code build starts differently; nothing was changed.");
  }
  if (fitsServer(asar) === false) {
    throw new Error("This mod does not fit this T3 Code build yet; nothing was changed.");
  }
  if (checksArchive(asar)) {
    throw new Error("This T3 Code build refuses a changed app.asar; nothing was changed.");
  }
  // Installed from another folder: one write moves it, so T3 Code is never left without the mod.
  const base = withoutMod(state);
  const entry = folder(base.header)![FILE]!;
  const saved: Saved = { entry, length: base.data.length, hash: sha256(slice(base.data, entry)) };
  const source =
    `${state.stock}\n/*clickup-issues:${Buffer.from(JSON.stringify(saved)).toString("base64")}*/` +
    `${hookLine()}/*clickup-issues:end*/\n`;
  const bytes = Buffer.from(source);
  folder(base.header)![FILE] = entryFor(bytes, base.data.length);
  replace(state, base.header, [base.data, bytes], source);
  console.log("Installed the ClickUp mod.");
}

/** Gets the latest mod with git, as the folder's owner. False if that failed. */
function pull(): boolean {
  if (!fs.existsSync(path.join(HERE, ".git"))) {
    console.log("This folder isn't a git checkout, so the mod stays as it is.");
    return true;
  }
  const owner = fs.statSync(HERE);
  // Under sudo (Linux), git still acts as the folder's owner, with their settings and credentials.
  const asRoot = process.getuid?.() === 0 && owner.uid !== 0;
  const git = (...args: string[]) =>
    spawnSync("git", ["-C", HERE, ...args], {
      encoding: "utf8",
      timeout: 120_000,
      // Never stop to ask for anything, in a terminal or a window: a scheduler can't answer.
      env: {
        GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
        ...(asRoot ? { HOME: homeOf(owner.uid) } : {}),
      },
      ...(asRoot ? { uid: owner.uid, gid: owner.gid } : {}),
    });
  const before = git("rev-parse", "HEAD");
  if (before.error) {
    console.error("git isn't available, so the mod stays as it is.");
    return false;
  }
  const result = git("pull", "--ff-only", "--quiet");
  if (result.status !== 0) {
    const why = result.error ? "git took too long" : (result.stderr || result.stdout).trim();
    console.error(`Couldn't get the latest mod: ${why}`);
    return false;
  }
  console.log(git("rev-parse", "HEAD").stdout === before.stdout ? "The mod is up to date." : "Got the latest mod.");
  return true;
}

function homeOf(uid: number) {
  const line = fs.readFileSync("/etc/passwd", "utf8").split("\n").find((entry) => entry.split(":")[2] === String(uid));
  return line?.split(":")[5] ?? process.env.HOME;
}

/** Sends what is printed to a file too, with times. Past 256 KB the old lines move to <file>.old. */
function logTo(file: string) {
  // Only a .log file, so a mistyped --log can never replace something else.
  if (path.extname(file) !== ".log") throw new Error("--log takes a file whose name ends in .log.");
  try {
    if (fs.statSync(file).size > 256 * 1024) fs.renameSync(file, `${file}.old`);
  } catch {}
  for (const name of ["log", "error"] as const) {
    const print = console[name].bind(console);
    console[name] = (...parts: unknown[]) => {
      print(...parts);
      try {
        fs.appendFileSync(file, `${new Date().toISOString()} ${parts.join(" ")}\n`);
      } catch {
        // A log that can't be written never stops the run.
      }
    };
  }
}

try {
  // Under T3 Code's own runtime, fs would open app.asar as a folder; read it as the file it is.
  if (process.versions.electron) Object.assign(process, { noAsar: true });
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      asar: { type: "string" },
      wait: { type: "boolean" },
      notify: { type: "boolean" },
      start: { type: "boolean" },
      log: { type: "string" },
      every: { type: "string" },
      mod: { type: "string" },
    },
  });
  const [command = "install", ...rest] = positionals;
  const known = ["install", "update", "status", "uninstall", "schedule", "unschedule"];
  if (!known.includes(command) || rest.length > 0 || (values.every !== undefined && command !== "schedule")) {
    throw new Error(
      "Usage: clickup-mod [install | update | status | uninstall | schedule [--every <minutes>] | unschedule]\n" +
        "                   [--wait] [--notify] [--start] [--log <file>] [--asar <path>] [--mod <dir>]",
    );
  }
  if (values.log !== undefined) logTo(path.resolve(values.log));
  if (values.mod !== undefined) {
    MOD = fs.realpathSync(path.resolve(values.mod));
    if (!fs.existsSync(path.join(MOD, "server-hook.ts"))) throw new Error(`${MOD} isn't a ClickUp mod folder.`);
  }
  if (command === "schedule") {
    const every = Number(values.every ?? 60);
    if (!Number.isInteger(every) || every < 5 || every > 1440) throw new Error("--every takes whole minutes, 5 to 1440.");
    schedule(every, values.asar === undefined ? [] : ["--asar", path.resolve(values.asar)]);
  } else if (command === "unschedule") {
    unschedule();
  } else if (command === "update") {
    const pulled = pull();
    // The pull may have changed this installer, so the installing is done by a fresh copy of it.
    const forward = Object.entries(values).flatMap(([name, value]) =>
      value === true ? [`--${name}`] : typeof value === "string" ? [`--${name}`, value] : [],
    );
    // On Windows, as a scheduled job, it waits for T3 Code to be quit and tells you so, rather than
    // retrying hourly. If an update comes first, the updater stops it, and the next run starts over.
    if (process.platform === "win32") for (const flag of ["--wait", "--notify"]) if (!forward.includes(flag)) forward.push(flag);
    const result = spawnSync(process.execPath, [...process.execArgv, path.join(HERE, "install.ts"), "install", ...forward], {
      stdio: "inherit",
      env: { ...process.env, CLICKUP_MOD_PARENT: String(process.pid) },
    });
    process.exitCode = result.status === 0 && !pulled ? 2 : (result.status ?? 2);
  } else {
    const asar = path.resolve(values.asar ?? defaultAsar());
    if (command === "status") status(asar);
    else {
      const state = inspect(asar);
      const change = command === "uninstall" ? state.installed : !state.current;
      const run = () => (command === "uninstall" ? uninstall(asar) : install(asar));
      if (!change) run();
      else if (!lock(asar)) console.log("Another run of this installer is already waiting for T3 Code; it will do this.");
      else if (!values.wait) {
        requireReady(asar);
        run();
      } else {
        if (values.notify && command === "install" && blocker(asar) === "open") {
          notify("ClickUp for T3 Code", "A T3 Code update took the ClickUp mod out. Quit T3 Code, including the tray icon, and it goes back in; then open T3 Code again.");
        }
        // Wait, then try; if T3 Code started or updated meanwhile, nothing changed, so wait again.
        for (;;) {
          waitReady(asar);
          try {
            run();
            break;
          } catch (error) {
            if ((error as { exitCode?: number }).exitCode !== BUSY) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
          }
        }
      }
      if (values.start) start(asar);
      // Only someone watching needs telling; a scheduled run's log stays to what happened.
      else if (change && command !== "uninstall" && process.stdout.isTTY && blocker(asar) === null) console.log("Start T3 Code as usual.");
    }
  }
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = (error as { exitCode?: number }).exitCode ?? 2;
}
