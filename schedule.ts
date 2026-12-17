// Puts the mod back by itself after T3 Code updates, on a timer.
// Windows: a Task Scheduler task, and macOS: a launchd agent, run "update" as you. On Windows a
// run that finds the mod gone and T3 Code open waits for it to be quit; the task starts no other
// run meanwhile.
// Linux: T3 Code's files in /opt need root, so a root systemd timer (or cron entry) runs "install"
// from a root-owned copy of the installer. Nothing in your folder, which you can change, ever runs
// as root, and the root job doesn't git pull. T3 Code itself, running as you, still loads the mod
// from your folder, so a pull you make takes effect when T3 Code next starts.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HERE = import.meta.dirname;
export const TASK = "T3 Code ClickUp mod";
export const LABEL = "com.t3code.clickup-mod";
export const UNIT = "t3-clickup-mod";

/** Where a Linux schedule keeps its root-owned copy of the installer, and its log. */
export const LIB = `/usr/local/lib/${UNIT}`;
const LINUX_LOG = `/var/log/${UNIT}.log`;
/** What the root job needs to install; the tracker itself is never run by it. */
const INSTALLER = ["clickup-mod.sh", "install.ts", "platform.ts", "schedule.ts", "server-hook.ts", "package.json"];

/** What the job runs: the wrapper for this system, its command, and where to write what happened. */
export function jobArgs(platform: NodeJS.Platform, extra: string[] = [], here = HERE): string[] {
  if (platform === "linux") {
    return ["/bin/sh", `${LIB}/clickup-mod.sh`, "install", "--mod", here, "--log", LINUX_LOG, ...extra];
  }
  const p = platform === "win32" ? path.win32 : path.posix;
  const wrapper = platform === "win32" ? [p.join(here, "clickup-mod.cmd")] : ["/bin/sh", p.join(here, "clickup-mod.sh")];
  return [...wrapper, "update", "--log", p.join(here, "clickup-mod.log"), ...extra];
}

/** Copies the installer to a folder only root can change. */
function copyInstaller() {
  fs.rmSync(LIB, { recursive: true, force: true });
  fs.mkdirSync(LIB, { recursive: true, mode: 0o755 });
  fs.chownSync(LIB, 0, 0);
  fs.chmodSync(LIB, 0o755);
  for (const name of INSTALLER) {
    const to = path.join(LIB, name);
    fs.copyFileSync(path.join(HERE, name), to);
    fs.chownSync(to, 0, 0);
    fs.chmodSync(to, 0o644);
  }
}

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const shellQuote = (arg: string) => `'${arg.replace(/'/g, `'\\''`)}'`;
const winQuote = (arg: string) => (/[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg);

/** Windows: the task's command. conhost --headless runs it without a window popping up. */
export function windowsCommand(args: string[]) {
  return ["conhost.exe", "--headless", ...args].map(winQuote).join(" ");
}

export function launchdPlist(args: string[], every: number) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xml(arg)}</string>`).join("\n")}
  </array>
  <key>StartInterval</key><integer>${every * 60}</integer>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
`;
}

export function systemdUnits(args: string[], every: number) {
  const exec = args.map((arg) => `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`).join(" ");
  return {
    service: `[Unit]\nDescription=${TASK}: keep the mod installed\n\n[Service]\nType=oneshot\nExecStart=${exec}\n`,
    timer: `[Unit]\nDescription=${TASK}: every ${every} minutes\n\n[Timer]\nOnBootSec=2min\nOnUnitActiveSec=${every}min\n\n[Install]\nWantedBy=timers.target\n`,
  };
}

export function cronEntry(args: string[], every: number) {
  // cron counts in whole hours above an hour.
  const when = every < 60 ? `*/${every} * * * *` : every < 1440 ? `0 */${Math.round(every / 60)} * * *` : "0 0 * * *";
  return `# ${TASK}\n${when} root ${args.map(shellQuote).join(" ")}\n@reboot root ${args.map(shellQuote).join(" ")}\n`;
}

function needsRoot() {
  if (process.getuid?.() !== 0) {
    throw Object.assign(new Error("A Linux schedule runs as root, since T3 Code's files are in /opt; this needs sudo."), {
      exitCode: 3,
    });
  }
}

const SYSTEMD = "/etc/systemd/system";
const CRON = `/etc/cron.d/${UNIT}`;
const agent = () => path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);

export function schedule(every: number, extra: string[]) {
  const args = jobArgs(process.platform, extra);
  if (process.platform === "win32") {
    execFileSync("schtasks", ["/Create", "/F", "/TN", TASK, "/SC", "MINUTE", "/MO", String(every), "/TR", windowsCommand(args)], {
      stdio: "pipe",
    });
  } else if (process.platform === "darwin") {
    const file = agent();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    spawnSync("launchctl", ["bootout", `gui/${process.getuid!()}/${LABEL}`], { stdio: "ignore" });
    fs.writeFileSync(file, launchdPlist(args, every));
    execFileSync("launchctl", ["bootstrap", `gui/${process.getuid!()}`, file], { stdio: "pipe" });
  } else if (process.platform === "linux") {
    needsRoot();
    // systemd and cron each give %, $ or \ a meaning of their own; refuse rather than guess.
    const odd = args.find((arg) => /[\x00-\x1f\x7f%$\\]/.test(arg));
    if (odd !== undefined) throw new Error(`Move the mod to a folder without %, $ or \\ in its path: ${odd}`);
    copyInstaller();
    if (fs.existsSync("/run/systemd/system")) {
      const units = systemdUnits(args, every);
      fs.writeFileSync(`${SYSTEMD}/${UNIT}.service`, units.service);
      fs.writeFileSync(`${SYSTEMD}/${UNIT}.timer`, units.timer);
      execFileSync("systemctl", ["daemon-reload"], { stdio: "pipe" });
      execFileSync("systemctl", ["enable", "--now", `${UNIT}.timer`], { stdio: "pipe" });
    } else if (fs.existsSync(path.dirname(CRON))) {
      fs.writeFileSync(CRON, cronEntry(args, every));
    } else {
      throw new Error("Neither systemd nor cron was found. Run this from your own scheduler: " + args.map(shellQuote).join(" "));
    }
  } else {
    throw new Error(`Scheduling isn't supported on ${process.platform}. Run this from your own scheduler: ${args.join(" ")}`);
  }
  const log = args[args.indexOf("--log") + 1];
  console.log(
    process.platform === "linux"
      ? `Scheduled: every ${every} minutes, and at start-up, the mod is put back if T3 Code updated. ` +
          `To get a newer mod, run "update" yourself. Log: ${log}`
      : `Scheduled: every ${every} minutes the mod is updated and put back if T3 Code updated. Log: ${log}`,
  );
}

export function isScheduled() {
  if (process.platform === "win32") return spawnSync("schtasks", ["/Query", "/TN", TASK], { stdio: "ignore" }).status === 0;
  if (process.platform === "darwin") return fs.existsSync(agent());
  return fs.existsSync(`${SYSTEMD}/${UNIT}.timer`) || fs.existsSync(CRON);
}

export function unschedule() {
  if (process.platform === "win32") {
    const result = spawnSync("schtasks", ["/Delete", "/F", "/TN", TASK], { encoding: "utf8" });
    if (result.status !== 0 && !/cannot find|does not exist/i.test(result.stderr)) throw new Error(result.stderr.trim());
  } else if (process.platform === "darwin") {
    spawnSync("launchctl", ["bootout", `gui/${process.getuid!()}/${LABEL}`], { stdio: "ignore" });
    fs.rmSync(agent(), { force: true });
  } else if (process.platform === "linux") {
    needsRoot();
    if (fs.existsSync(`${SYSTEMD}/${UNIT}.timer`)) {
      spawnSync("systemctl", ["disable", "--now", `${UNIT}.timer`], { stdio: "ignore" });
      fs.rmSync(`${SYSTEMD}/${UNIT}.timer`, { force: true });
      fs.rmSync(`${SYSTEMD}/${UNIT}.service`, { force: true });
      spawnSync("systemctl", ["daemon-reload"], { stdio: "ignore" });
    }
    fs.rmSync(CRON, { force: true });
    fs.rmSync(LIB, { recursive: true, force: true });
  }
  console.log("Not scheduled any more.");
}
