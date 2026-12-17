// Where T3 Code's desktop app is installed on each system, and how to find it running or start it.
// The layouts follow T3 Code's electron-builder output: one folder with app.asar under resources/
// on Windows and Linux, and an .app bundle on macOS.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Nightly first: it is the build the mod is made for. */
const NAMES = ["T3 Code (Nightly)", "T3 Code (Beta)", "T3 Code"];

/** The installed app's app.asar on this system. */
export function defaultAsar(platform: NodeJS.Platform = process.platform, env = process.env, home = os.homedir()): string {
  if (platform === "win32") {
    if (!env.LOCALAPPDATA) throw new Error("Pass --asar <path to app.asar>.");
    return path.win32.join(env.LOCALAPPDATA, "Programs", "t3code", "resources", "app.asar");
  }
  const candidates =
    platform === "darwin"
      ? ["/Applications", path.posix.join(home, "Applications")].flatMap((dir) =>
          NAMES.map((name) => path.posix.join(dir, `${name}.app`, "Contents", "Resources", "app.asar")),
        )
      : NAMES.map((name) => path.posix.join("/opt", name, "resources", "app.asar"));
  const found = candidates.find((file) => fs.existsSync(file));
  if (found !== undefined) return found;
  throw new Error(
    platform === "darwin"
      ? "T3 Code wasn't found in Applications. Pass --asar <path to app.asar>."
      : "T3 Code wasn't found in /opt. The AppImage can't be changed; install the .deb, or pass --asar <path to app.asar>.",
  );
}

export interface Layout {
  /** Whether a running program belongs to this copy of T3 Code. */
  owns(executable: string): boolean;
  /** Whether a running program is T3 Code's updater at work, which rewrites the app's files. */
  updates(executable: string): boolean;
  /** How to start it as a normal app; null when that is not known. */
  launch: { command: string; args: string[] } | null;
  /** The binaries that carry Electron's fuses. */
  fuseFiles: string[];
}

/**
 * The folder T3 Code's updater (electron-updater) downloads its installer to and runs it from,
 * named in app-update.yml beside app.asar; null when that is not known.
 */
export function updaterDir(asar: string, platform: NodeJS.Platform = process.platform, env = process.env, home = os.homedir()) {
  const p = platform === "win32" ? path.win32 : path.posix;
  let name: string | undefined;
  try {
    name = /^updaterCacheDirName:\s*["']?([^"'\s]+)/m.exec(fs.readFileSync(p.join(p.dirname(asar), "app-update.yml"), "utf8"))?.[1];
  } catch {
    return null;
  }
  const base =
    platform === "win32" ? env.LOCALAPPDATA : platform === "darwin" ? p.join(home, "Library", "Caches") : env.XDG_CACHE_HOME || p.join(home, ".cache");
  return name === undefined || !base ? null : p.join(base, name);
}

export function layoutOf(asar: string, platform: NodeJS.Platform = process.platform, env = process.env, home = os.homedir()): Layout {
  const p = platform === "win32" ? path.win32 : path.posix;
  const resources = p.dirname(asar);
  const fold = platform === "win32" ? (text: string) => text.toLowerCase() : (text: string) => text;
  const within = (dir: string | null, file: string) => dir !== null && fold(file).startsWith(fold(dir.endsWith(p.sep) ? dir : dir + p.sep));
  const updater = updaterDir(asar, platform, env, home);
  // Windows: the downloaded installer, or resources/elevate.exe running it (other programs in
  // resources, such as T3 Code's resource monitor, are part of the open app). Linux: the .deb going
  // in. macOS: Squirrel's ShipIt is inside the bundle, so it counts as the app itself.
  const elevate = p.join(resources, "elevate.exe");
  const updates = (executable: string) =>
    within(updater, executable) || fold(executable) === fold(elevate) || (platform === "linux" && /\/(dpkg|apt|apt-get)$/.test(executable));
  if (platform === "darwin") {
    // ps reports real paths, so a bundle reached through a link is compared as its real path.
    const bundle = (() => {
      const named = p.dirname(p.dirname(resources));
      try {
        return fs.realpathSync(named);
      } catch {
        return named;
      }
    })();
    return {
      owns: (executable) => executable.startsWith(`${bundle}/`),
      updates,
      launch: bundle.endsWith(".app") ? { command: "open", args: [bundle] } : null,
      fuseFiles: [p.join(bundle, "Contents", "Frameworks", "Electron Framework.framework", "Electron Framework")],
    };
  }
  const root = p.dirname(resources);
  const names = (() => {
    try {
      return fs.readdirSync(root);
    } catch {
      return [];
    }
  })();
  const main = names.filter((name) => (platform === "win32" ? /^T3 Code.*\.exe$/i.test(name) : name === "t3code"));
  const same = platform === "win32" ? (a: string, b: string) => a.toLowerCase() === b.toLowerCase() : (a: string, b: string) => a === b;
  return {
    owns: (executable) => same(p.dirname(executable), root),
    updates,
    launch: main[0] === undefined ? null : { command: p.join(root, main[0]), args: [] },
    fuseFiles: main.map((name) => p.join(root, name)),
  };
}

/** Every running program this user can see, by process id and executable path. */
export function processes(): Array<{ pid: number; executable: string }> {
  if (process.platform === "win32") {
    const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const out = execFileSync(
      powershell,
      [
        "-NoProfile",
        "-Command",
        // UTF-8, so a folder name such as "José" comes back as it is.
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8; " +
          "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)|$($_.ExecutablePath)\" }",
      ],
      { encoding: "utf8" },
    );
    return out.split(/\r?\n/).flatMap((line) => {
      const [pid, executable = ""] = line.trim().split("|");
      return executable === "" ? [] : [{ pid: Number(pid), executable }];
    });
  }
  if (process.platform === "linux") {
    return fs.readdirSync("/proc").flatMap((pid) => {
      if (!/^\d+$/.test(pid)) return [];
      try {
        // A program whose file was replaced by an update reads as "<path> (deleted)".
        return [{ pid: Number(pid), executable: fs.readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, "") }];
      } catch {
        return [];
      }
    });
  }
  if (process.platform === "darwin") {
    // On macOS, comm is the executable's full path.
    const out = execFileSync("ps", ["-axww", "-o", "pid=,comm="], { encoding: "utf8" });
    return out.split("\n").flatMap((line) => {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      return match === null ? [] : [{ pid: Number(match[1]), executable: match[2]! }];
    });
  }
  return [];
}

/**
 * Windows: a toast, shown under Windows PowerShell's name; the text and icon come in through the environment.
 * An ordinary toast is gone after 5 seconds. A reminder stays until it is dismissed, but only if it has a button.
 */
const TOAST =
  "$ErrorActionPreference = 'Stop'; " +
  "$m = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]; " +
  "$x = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]::new(); " +
  "$x.LoadXml('<toast scenario=''reminder''><visual><binding template=''ToastGeneric''><text/><text/><image placement=''appLogoOverride''/></binding></visual>" +
  "<actions><action activationType=''system'' arguments=''dismiss'' content=''''/></actions></toast>'); " +
  "$t = $x.GetElementsByTagName('text'); " +
  "[void]$t.Item(0).AppendChild($x.CreateTextNode($env:CLICKUP_TITLE)); " +
  "[void]$t.Item(1).AppendChild($x.CreateTextNode($env:CLICKUP_BODY)); " +
  "$x.GetElementsByTagName('image').Item(0).SetAttribute('src', $env:CLICKUP_ICON); " +
  "$m::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe')" +
  ".Show([Windows.UI.Notifications.ToastNotification]::new($x))";

/** Shows a system notification. Where that can't be done, as for a Linux root job, nothing happens. */
export function notify(title: string, body: string) {
  const quiet = { stdio: "ignore", timeout: 15_000 } as const;
  if (process.platform === "win32") {
    const powershell = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", TOAST], {
      ...quiet,
      env: { ...process.env, CLICKUP_TITLE: title, CLICKUP_BODY: body, CLICKUP_ICON: path.join(import.meta.dirname, "icon.png") },
    });
  } else if (process.platform === "darwin") {
    const script = ["on run argv", "display notification (item 2 of argv) with title (item 1 of argv)", "end run"];
    spawnSync("osascript", [...script.flatMap((line) => ["-e", line]), title, body], quiet);
  } else if (process.getuid?.() !== 0) {
    spawnSync("notify-send", [title, body], quiet);
  }
}
