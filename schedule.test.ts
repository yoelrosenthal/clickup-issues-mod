// What each system's scheduler is given. Nothing here registers a real job.
import assert from "node:assert/strict";
import test from "node:test";
import { cronEntry, jobArgs, launchdPlist, LABEL, systemdUnits, windowsCommand } from "./schedule.ts";

test("Windows and macOS: the job runs this folder's wrapper as you, with update and a log beside it", () => {
  assert.deepEqual(jobArgs("win32", [], "C:\\Users\\x y\\mod"), [
    "C:\\Users\\x y\\mod\\clickup-mod.cmd",
    "update",
    "--log",
    "C:\\Users\\x y\\mod\\clickup-mod.log",
  ]);
  assert.deepEqual(jobArgs("darwin", [], "/Users/x/mod"), ["/bin/sh", "/Users/x/mod/clickup-mod.sh", "update", "--log", "/Users/x/mod/clickup-mod.log"]);
});

test("Linux: the root job runs only a root-owned copy, re-applies, and never pulls", () => {
  assert.deepEqual(jobArgs("linux", ["--asar", "/a"], "/home/x/mod"), [
    "/bin/sh",
    "/usr/local/lib/t3-clickup-mod/clickup-mod.sh",
    "install",
    "--mod",
    "/home/x/mod",
    "--log",
    "/var/log/t3-clickup-mod.log",
    "--asar",
    "/a",
  ]);
});

test("Windows: no window, and paths with spaces stay whole", () => {
  assert.equal(
    windowsCommand(jobArgs("win32", [], "C:\\Users\\x y\\mod")),
    'conhost.exe --headless "C:\\Users\\x y\\mod\\clickup-mod.cmd" update --log "C:\\Users\\x y\\mod\\clickup-mod.log"',
  );
});

test("macOS: a launchd agent that runs at login and every interval", () => {
  const plist = launchdPlist(["/bin/sh", "/Users/a&b/mod/clickup-mod.sh", "update"], 30);
  assert.match(plist, new RegExp(`<key>Label</key><string>${LABEL}</string>`));
  assert.match(plist, /<string>\/Users\/a&amp;b\/mod\/clickup-mod\.sh<\/string>/);
  assert.match(plist, /<key>StartInterval<\/key><integer>1800<\/integer>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
});

test("Linux: a systemd timer, or cron without it, with arguments quoted", () => {
  const args = ["/bin/sh", "/home/x/my mod/clickup-mod.sh", "update", "--log", "/home/x/it's.log"];
  const units = systemdUnits(args, 45);
  assert.match(units.service, /^ExecStart="\/bin\/sh" "\/home\/x\/my mod\/clickup-mod\.sh" "update" "--log" "\/home\/x\/it's\.log"$/m);
  assert.match(units.timer, /^OnBootSec=2min$/m);
  assert.match(units.timer, /^OnUnitActiveSec=45min$/m);
  const cron = cronEntry(args, 45);
  assert.match(cron, /^\*\/45 \* \* \* \* root '\/bin\/sh' '\/home\/x\/my mod\/clickup-mod\.sh' 'update' '--log' '\/home\/x\/it'\\''s\.log'$/m);
  assert.match(cron, /^@reboot root /m);
  assert.match(cronEntry(args, 120), /^0 \*\/2 \* \* \* root /m);
  assert.match(cronEntry(args, 1440), /^0 0 \* \* \* root /m);
});
