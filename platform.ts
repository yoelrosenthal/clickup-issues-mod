// Where T3 Code's desktop app is installed on each system, and how to find it running or start it.
// The layouts follow T3 Code's electron-builder output: one folder with app.asar under resources/
// on Windows and Linux, and an .app bundle on macOS.
import { execFileSync } from "node:child_process";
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
  /** How to start it as a normal app; null when that is not known. */
  launch: { command: string; args: string[] } | null;
  /** The binaries that carry Electron's fuses. */
  fuseFiles: string[];
}

export function layoutOf(asar: string, platform: NodeJS.Platform = process.platform): Layout {
  const p = platform === "win32" ? path.win32 : path.posix;
  const resources = p.dirname(asar);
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
