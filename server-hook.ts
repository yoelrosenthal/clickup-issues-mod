// Loaded into T3 Code's server before its bundle. Adds ClickUp to the server's list of issue
// trackers by rewriting one line of the bundle in memory. Any surprise leaves T3 Code as it shipped.
import module from "node:module";

const ANCHOR = /const STANDALONE_TRACKERS = \[([\w$]+(?:, ?[\w$]+)*)\];/g;
/** What makes the names the rewritten line uses mean what the tracker expects. */
const EXPECTED = [
  /\bvar IssueTrackerHost = class extends Service\w*\(\)\("@t3tools\/source-control-core\/server\/IssueTrackerHost"\)/,
  /= gen\(function\* \(\) \{\s*const drivers = yield\* SourceControlDrivers;\s*const standalone = yield\* all\(STANDALONE_TRACKERS\);/,
  /\bnew IssueTrackerError\(\{/,
  /\binterruptible\(callback\(/,
];

/** The same source with ClickUp registered, or null when the bundle is not the one expected. */
export function patchSource(source: string): string | null {
  const found = [...source.matchAll(ANCHOR)];
  if (found.length !== 1 || !EXPECTED.every((pattern) => pattern.test(source))) return null;
  const [line, trackers] = found[0]!;
  return source.replace(
    line,
    () =>
      `const STANDALONE_TRACKERS = [${trackers}, ...(() => { try { ` +
      `return [globalThis.__t3ClickUpMod({ gen, callback, IssueTrackerHost, IssueTrackerError })]; ` +
      `} catch (error) { console.error("[clickup-issues] not loaded:", error?.message); return []; } })()];`,
  );
}

// Windows ships the server in server.asar; macOS and Linux inside app.asar.
const SERVER_DIST = /\/(?:server|app)\.asar\/apps\/server\/dist\//;

export const isServerEntry = (entry: string | undefined) => {
  const file = (entry ?? "").replace(/\\/g, "/");
  return SERVER_DIST.test(file) && file.endsWith("/dist/bin.mjs");
};

const messageOf = (error: unknown) => (error as { message?: unknown } | null)?.message;

function install() {
  const { registerHooks } = module;
  if (typeof registerHooks !== "function") return;
  // Loaded only here, so the installer never runs the tracker.
  const tracker = module.createRequire(import.meta.url)("./clickup.ts") as typeof import("./clickup.ts");
  (globalThis as { __t3ClickUpMod?: unknown }).__t3ClickUpMod = tracker.createTracker;
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      try {
        if (!SERVER_DIST.test(url) || !url.endsWith(".mjs")) return result;
        if (result.source == null) return result;
        const source =
          typeof result.source === "string" ? result.source : Buffer.from(result.source as Uint8Array).toString("utf8");
        if (!source.includes("const STANDALONE_TRACKERS = [")) return result;
        setImmediate(() => hooks.deregister());
        const patched = patchSource(source);
        if (patched !== null) return { ...result, source: patched };
        console.error("[clickup-issues] this T3 Code build changed; ClickUp is off until the mod is updated.");
      } catch (error) {
        console.error("[clickup-issues] skipped:", messageOf(error));
      }
      return result;
    },
  });
}

if (isServerEntry(process.argv[1])) install();
