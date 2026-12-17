// Runs install.ts against made-up archives in a temporary folder, never the installed app.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

const HERE = import.meta.dirname;
const ENTRY = "apps/desktop/dist-electron/compileCache.cjs";
const STOCK: Record<string, string> = {
  "package.json": "{}",
  "apps/desktop/dist-electron/boot.cjs": 'require("./main.cjs");',
  [ENTRY]: 'const cache = require("./server-compile-cache-abc.cjs");\n//# sourceMappingURL=compileCache.cjs.map',
  "apps/desktop/dist-electron/preload.cjs": "preload",
};

interface Node {
  files?: Record<string, Node>;
  size?: number;
  offset?: string;
}
type Folder = Node & { files: Record<string, Node> };

function pack(files: Record<string, string>) {
  const header: Folder = { files: {} };
  const parts: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const bytes = Buffer.from(content);
    const steps = name.split("/");
    const folder = steps.slice(0, -1).reduce<Folder>((node, step) => (node.files[step] ??= { files: {} }) as Folder, header);
    folder.files[steps.at(-1)!] = { size: bytes.length, offset: String(offset) };
    offset += bytes.length;
    parts.push(bytes);
  }
  return assemble(header, parts);
}
function assemble(header: Node, parts: ReadonlyArray<Buffer>) {
  const json = Buffer.from(JSON.stringify(header));
  const padding = (4 - (json.length % 4)) % 4;
  const head = Buffer.alloc(16 + json.length + padding);
  [4, 8 + json.length + padding, 4 + json.length + padding, json.length].forEach((n, i) => head.writeUInt32LE(n, i * 4));
  json.copy(head, 16);
  return Buffer.concat([head, ...parts]);
}
function unpack(file: string) {
  const bytes = fs.readFileSync(file);
  const header = JSON.parse(bytes.toString("utf8", 16, 16 + bytes.readUInt32LE(12))) as Node;
  const data = bytes.subarray(8 + bytes.readUInt32LE(4));
  const entryOf = (name: string) => name.split("/").reduce((node, step) => node.files![step]!, header);
  return {
    header,
    data,
    entryOf,
    read: (name: string) => {
      const entry = entryOf(name);
      return data.subarray(Number(entry.offset), Number(entry.offset) + entry.size!).toString("utf8");
    },
  };
}
/** What another mod's tool does: append new content for a file and point the header at it. */
function rewrite(file: string, name: string, change: (source: string) => string) {
  const { header, data, read, entryOf } = unpack(file);
  const bytes = Buffer.from(change(read(name)));
  Object.assign(entryOf(name), { size: bytes.length, offset: String(data.length) });
  fs.writeFileSync(file, assemble(header, [data, bytes]));
}

function setup(t: TestContext, { files = STOCK, exe }: { files?: Record<string, string>; exe?: Buffer } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "clickup mod 'ü "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const asar = path.join(root, "resources", "app.asar");
  fs.mkdirSync(path.dirname(asar));
  fs.writeFileSync(asar, pack(files));
  if (exe) fs.writeFileSync(path.join(root, process.platform === "win32" ? "T3 Code (Nightly).exe" : "t3code"), exe);
  const run = (args: string[], from = HERE, env: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, [path.join(from, "install.ts"), ...args], {
      encoding: "utf8",
      env: { ...process.env, ...env },
    });
    return { code: result.status, out: result.stdout + result.stderr };
  };
  const on = (command: string, from?: string) => run([command, "--asar", asar], from);
  return { root, asar, run, on, bytes: () => fs.readFileSync(asar) };
}
const hasBlock = (asar: string) => unpack(asar).read(ENTRY).includes("clickup-issues");

test("install adds one guarded line, and uninstall puts the archive back byte for byte", (t) => {
  const { root, asar, on, bytes } = setup(t);
  const before = bytes();
  assert.equal(on("status").code, 1);
  assert.equal(on("install").code, 0);
  assert.equal(on("status").code, 0);
  assert.ok(unpack(asar).read(ENTRY).startsWith(STOCK[ENTRY]));
  for (const name of Object.keys(STOCK)) if (name !== ENTRY) assert.equal(unpack(asar).read(name), STOCK[name]);
  const installed = bytes();
  assert.match(on("install").out, /already installed/);
  assert.deepEqual(bytes(), installed);
  assert.equal(on("uninstall").code, 0);
  assert.deepEqual(bytes(), before);
  assert.deepEqual(fs.readdirSync(path.join(root, "resources")), ["app.asar"]);
});

test("nothing but a known command changes anything", (t) => {
  const { root, run, bytes } = setup(t);
  // The default path is pointed at this archive, so a stray flag that installed would show.
  const target = path.join(root, "local", "Programs", "t3code", "resources", "app.asar");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes());
  for (const args of [["--uninstall"], ["--status"], ["--help"], ["--asar"], ["frob"], ["install", "extra"], ["constructor"]]) {
    assert.equal(run(args, HERE, { LOCALAPPDATA: path.join(root, "local") }).code, 2, args.join(" "));
    assert.deepEqual(fs.readFileSync(target), bytes());
  }
});

test("uninstall keeps what another tool added after it", (t) => {
  const { asar, on } = setup(t);
  on("install");
  rewrite(asar, "apps/desktop/dist-electron/preload.cjs", (source) => `${source} changed`);
  assert.equal(on("uninstall").code, 0);
  assert.equal(unpack(asar).read("apps/desktop/dist-electron/preload.cjs"), "preload changed");
  assert.equal(unpack(asar).read(ENTRY), STOCK[ENTRY]);
});

test("uninstall finds its line in a file another tool changed or repacked", (t) => {
  const { asar, on } = setup(t);
  on("install");
  rewrite(asar, ENTRY, (source) => `other();\n${source}`);
  assert.equal(on("status").code, 0);
  assert.equal(on("uninstall").code, 0);
  assert.equal(unpack(asar).read(ENTRY), `other();\n${STOCK[ENTRY]}`);

  on("install");
  const archive = unpack(asar);
  fs.writeFileSync(asar, pack(Object.fromEntries(Object.keys(STOCK).map((name) => [name, archive.read(name)]))));
  assert.equal(on("uninstall").code, 0);
  assert.equal(unpack(asar).read(ENTRY), `other();\n${STOCK[ENTRY]}`);
  for (const name of Object.keys(STOCK)) if (name !== ENTRY) assert.equal(unpack(asar).read(name), STOCK[name]);
});

test("installing from a moved folder replaces the old line", (t) => {
  const { root, asar, on, bytes } = setup(t);
  const before = bytes();
  const moved = path.join(root, "moved");
  fs.mkdirSync(moved);
  const sources = fs.readdirSync(HERE).filter((name) => (name.endsWith(".ts") && !name.endsWith(".test.ts")) || name === "package.json");
  for (const name of sources) fs.copyFileSync(path.join(HERE, name), path.join(moved, name));
  on("install", moved);
  assert.match(on("status").out, /another folder/);
  assert.equal(on("install").code, 0);
  assert.equal(unpack(asar).read(ENTRY).split("clickup-issues:end").length, 2);
  assert.equal(on("status").code, 0);
  on("uninstall");
  assert.deepEqual(bytes(), before);
});

test("refuses a build it does not know", (t) => {
  const changed = setup(t, { files: { ...STOCK, [ENTRY]: "something else" } });
  assert.match(changed.on("install").out, /starts differently/);
  const missing = setup(t, { files: { "package.json": "{}" } });
  assert.match(missing.on("install").out, /not where this mod expects/);
  // On macOS the fuses are in the .app's Electron Framework, which these folders don't have.
  if (process.platform !== "darwin") {
    const fuses = (check: string) => Buffer.from(`xx${"dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX"}\x01\x091010${check}0011xx`, "latin1");
    const checked = setup(t, { exe: fuses("1") });
    assert.match(checked.on("install").out, /refuses a changed app\.asar/);
    assert.equal(hasBlock(checked.asar), false);
    const unchecked = setup(t, { exe: fuses("0") });
    assert.equal(unchecked.on("install").code, 0);
  }
  const server = setup(t);
  fs.writeFileSync(path.join(path.dirname(server.asar), "server.asar"), pack({ "apps/server/dist/a.mjs": "var IssueTrackerRegistry=class extends E()(`t3/issue/IssueTrackerRegistry`){};" }));
  assert.match(server.on("install").out, /does not fit/);
  // On macOS and Linux the server is inside app.asar itself.
  const inside = setup(t, { files: { ...STOCK, "apps/server/dist/a.mjs": "var IssueTrackerRegistry=class extends E()(`t3/issue/IssueTrackerRegistry`){};" } });
  assert.match(inside.on("install").out, /does not fit/);
  assert.equal(hasBlock(inside.asar), false);
});

test("won't load the mod from a folder other accounts can change", { skip: process.platform === "win32" }, (t) => {
  const { root, asar, run, bytes } = setup(t);
  const before = bytes();
  const shared = path.join(root, "shared");
  fs.mkdirSync(shared);
  for (const name of ["server-hook.ts", "clickup.ts", "contract.ts"]) fs.copyFileSync(path.join(HERE, name), path.join(shared, name));
  fs.chmodSync(shared, 0o777);
  const result = run(["install", "--asar", asar, "--mod", shared]);
  assert.equal(result.code, 2, result.out);
  assert.match(result.out, /Other accounts can change/);
  // A file in a safe folder that links elsewhere is refused too.
  fs.chmodSync(shared, 0o755);
  fs.rmSync(path.join(shared, "clickup.ts"));
  fs.symlinkSync(path.join(HERE, "clickup.ts"), path.join(shared, "clickup.ts"));
  const linked = run(["install", "--asar", asar, "--mod", shared]);
  assert.equal(linked.code, 2, linked.out);
  assert.match(linked.out, /is a link/);
  assert.deepEqual(bytes(), before);
});

test("asks for sudo when T3 Code's folder isn't writable", { skip: process.platform === "win32" || process.getuid?.() === 0 }, (t) => {
  const { asar, on, bytes } = setup(t);
  const before = bytes();
  fs.chmodSync(path.dirname(asar), 0o555);
  const result = on("install");
  fs.chmodSync(path.dirname(asar), 0o755);
  assert.equal(result.code, 3, result.out);
  assert.match(result.out, /needs sudo/);
  assert.deepEqual(bytes(), before);
});

test("waits for T3 Code to be quit and its update to finish, then installs and starts it", { skip: process.platform === "darwin" }, async (t) => {
  const { root, asar, on, run } = setup(t);
  // T3 Code's updater runs its installer from the folder app-update.yml names, after the app quits.
  fs.writeFileSync(path.join(path.dirname(asar), "app-update.yml"), "provider: github\nupdaterCacheDirName: t3code-updater\n");
  const cache = path.join(root, "cache");
  const updaterDir = path.join(cache, "t3code-updater");
  fs.mkdirSync(updaterDir, { recursive: true });
  const local = { LOCALAPPDATA: cache, XDG_CACHE_HOME: cache };
  // A copy of Node stands in for T3 Code's exe: as the open app, as the runtime clickup-mod.cmd uses,
  // and as the app started at the end.
  const exe = path.join(root, process.platform === "win32" ? "T3 Code (Nightly).exe" : "t3code");
  try {
    fs.linkSync(process.execPath, exe);
  } catch {
    fs.copyFileSync(process.execPath, exe);
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  // Stays open until the test quits it.
  fs.writeFileSync(path.join(root, "app.js"), "setTimeout(() => {}, 120000);");
  const started = path.join(root, "started.json");
  fs.writeFileSync(
    path.join(root, "mark.cjs"),
    `if (!process.argv[1]) { require("fs").writeFileSync(${JSON.stringify(started)}, JSON.stringify({ runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null })); process.exit(0); }`,
  );
  const app = spawn(exe, [path.join(root, "app.js")], { stdio: "ignore" });
  t.after(() => app.kill());
  await new Promise((resolve) => app.once("spawn", resolve));

  // Without --wait, as from a scheduler: nothing changes, and exit code 4 says to try again later.
  const busy = on("install");
  assert.equal(busy.code, 4, busy.out);
  assert.match(busy.out, /T3 Code is open/);
  assert.equal(hasBlock(asar), false);

  const updaterExe = path.join(updaterDir, path.basename(exe));
  fs.copyFileSync(exe, updaterExe);
  fs.writeFileSync(path.join(root, "update.js"), "setTimeout(() => {}, 4000);");
  let updater: ReturnType<typeof spawn> | undefined;
  const installer = spawn(exe, [path.join(HERE, "install.ts"), "install", "--wait", "--start", "--asar", asar], {
    env: { ...process.env, ...local, ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: `--require ${JSON.stringify(path.join(root, "mark.cjs"))}` },
  });
  let out = "";
  let updated = false;
  installer.stdout.on("data", (chunk) => {
    out += chunk;
    // Once the installer waits: a second run leaves it to this one; then the app quits for an update.
    if (/Quit it/.test(out) && updater === undefined) {
      const second = run(["install", "--wait", "--asar", asar], HERE, local);
      assert.equal(second.code, 0, second.out);
      assert.match(second.out, /already waiting/);
      updater = spawn(updaterExe, [path.join(root, "update.js")], { stdio: "ignore" });
      t.after(() => updater!.kill());
      updater.once("spawn", () => app.kill());
    }
    // Nothing is changed while the update runs.
    if (/Installed/.test(out)) updated = updater?.exitCode !== null;
  });
  installer.stderr.on("data", (chunk) => (out += chunk));
  const code = await new Promise((resolve) => installer.once("exit", resolve));
  assert.equal(code, 0, out);
  assert.match(out, /Quit it[^]*is updating[^]*Installed[^]*Starting T3 Code/);
  assert.ok(updated, "installed only after the update finished");
  assert.equal(hasBlock(asar), true);
  for (let i = 0; i < 50 && !fs.existsSync(started); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(JSON.parse(fs.readFileSync(started, "utf8")), { runAsNode: null });
  await new Promise((resolve) => setTimeout(resolve, 500)); // let the started copy exit before cleanup

  // Once installed, an open T3 Code is no reason to wait, and is not started twice.
  const again = spawn(exe, [path.join(root, "app.js")], { stdio: "ignore" });
  t.after(() => again.kill());
  await new Promise((resolve) => again.once("spawn", resolve));
  const nothing = run(["install", "--wait", "--start", "--asar", asar]);
  assert.equal(nothing.code, 0, nothing.out);
  assert.match(nothing.out, /already installed/);
  assert.doesNotMatch(nothing.out, /Quit it|Starting/);
  // "update" runs the installer from a process on T3 Code's executable, which is not T3 Code.
  assert.equal(run(["uninstall", "--asar", asar]).code, 4);
  const asParent = run(["uninstall", "--asar", asar], HERE, { CLICKUP_MOD_PARENT: String(again.pid) });
  assert.equal(asParent.code, 0, asParent.out);
  again.kill();
  await new Promise((resolve) => again.once("exit", resolve));
});

test("update gets the latest mod with git, then installs", { skip: spawnSync("git", ["--version"]).error !== undefined }, (t) => {
  const { root, asar, bytes } = setup(t);
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  // A made-up origin with this mod's files, and a checkout of it to run from.
  const origin = path.join(root, "origin");
  fs.mkdirSync(origin);
  for (const name of fs.readdirSync(HERE).filter((name) => name.endsWith(".ts") || name === "package.json")) {
    fs.copyFileSync(path.join(HERE, name), path.join(origin, name));
  }
  git(origin, "init", "-q");
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "first");
  const checkout = path.join(root, "checkout");
  git(root, "clone", "-q", origin, checkout);
  fs.writeFileSync(path.join(origin, "NEW.md"), "new");
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "second");

  const update = () => spawnSync(process.execPath, [path.join(checkout, "install.ts"), "update", "--asar", asar], { encoding: "utf8" });
  const first = update();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /Got the latest mod[^]*Installed/);
  assert.ok(fs.existsSync(path.join(checkout, "NEW.md")));
  const installed = bytes();
  const second = update();
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /up to date[^]*already installed/);
  assert.deepEqual(bytes(), installed);

  // A pull that can't fast-forward still leaves the mod installed, and says so with exit code 2.
  fs.writeFileSync(path.join(checkout, "NEW.md"), "mine");
  git(checkout, "commit", "-qam", "local");
  fs.writeFileSync(path.join(origin, "NEW.md"), "theirs");
  git(origin, "commit", "-qam", "third");
  const third = update();
  assert.equal(third.status, 2, third.stdout + third.stderr);
  assert.match(third.stderr, /Couldn't get the latest mod/);
  assert.equal(hasBlock(asar), true);
});

test("--log keeps a timed record of each run", (t) => {
  const { root, run, asar } = setup(t);
  const log = path.join(root, "mod.log");
  run(["install", "--asar", asar, "--log", log]);
  run(["status", "--asar", asar, "--log", log]);
  const lines = fs.readFileSync(log, "utf8").trim().split("\n");
  // A run nobody watches logs only what happened, not "Start T3 Code as usual."
  assert.match(lines[0]!, /^\d{4}-\d\d-\d\dT[\d:.]+Z Installed the ClickUp mod\.$/);
  assert.match(lines[1]!, /Z The ClickUp mod is installed\.$/);
  assert.ok(lines.some((line) => line.endsWith(`T3 Code:  ${asar}`)));
  assert.ok(lines.some((line) => line.endsWith(`Mod:      ${HERE}`)));
  assert.ok(lines.some((line) => /Schedule: (on|off)$/.test(line)));
  // Anything but a .log file is refused, so it can't be overwritten by mistake.
  const other = path.join(root, "notes.txt");
  fs.writeFileSync(other, "keep");
  const refused = run(["status", "--asar", asar, "--log", other]);
  assert.equal(refused.code, 2);
  assert.equal(fs.readFileSync(other, "utf8"), "keep");
});

test("the line it adds cannot break the process that loads it", (t) => {
  const { root, asar, on } = setup(t);
  on("install");
  const line = unpack(asar).read(ENTRY).split("*/").slice(1).join("*/");
  const run = (hook?: string) => {
    const file = path.join(root, "entry.cjs");
    const source = hook === undefined ? line : line.replace(/require\("[^"]*server-hook\.ts"\)/, () => `require(${JSON.stringify(hook)})`);
    fs.writeFileSync(file, `${source}\nconsole.log("alive");`);
    return spawnSync(process.execPath, [file], { encoding: "utf8", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  };
  fs.writeFileSync(path.join(root, "broken.ts"), "const x: = <<<<<<< nope");
  for (const hook of [undefined, path.join(root, "missing.ts"), path.join(root, "broken.ts")]) {
    const result = run(hook);
    assert.equal(result.stdout.trim(), "alive");
    assert.equal(/not loaded/.test(result.stderr), hook !== undefined);
  }
});
