// Loaded into T3 Code's server before its bundle. Adds ClickUp to the server's issue trackers by
// rewriting, in memory, the Map of lazy driver imports in the chunk that defines
// IssueTrackerRegistry. The server is minified, so each value the tracker needs is found by what
// the registry's own code does with it. Any surprise leaves T3 Code as it shipped.
import module from "node:module";
import type { Internals } from "./contract.ts";

const MARKER = "`t3/issue/IssueTrackerRegistry`";
const ID = String.raw`[\w$]+`;
const ENTRY = String.raw`\[${ID}\.make\(\`[a-z][a-z0-9-]*\`\),\(\)=>import\(\`\.\/[\w$.-]+\`\)\]`;
/** `const zs=new Map([[Ni.make(`linear`),()=>import(`./driver-x.mjs`)],...])` */
const DRIVERS = new RegExp(String.raw`const (${ID})=(?:\/\* @__PURE__ \*\/ )?new Map\(\[(${ENTRY}(?:,${ENTRY})*)\]\)`, "g");
/** Effect.gen, as the registry calls it: `B(function*(){let e=yield*ei,t=[...zs.keys()]` */
const genOf = (map: string) =>
  new RegExp(String.raw`(${ID})\(function\*\(\)\{let ${ID}=yield\*${ID},${ID}=\[\.\.\.${map.replace(/\$/g, "\\$")}\.keys\(\)\]`, "g");
/** The host service: `aa.of({credentials:{get:` */
const HOST = new RegExp(String.raw`(${ID})\.of\(\{credentials:\{get:`, "g");
/** The error class: `new ia({tracker:t,operation:`readCredential`` */
const ERROR = new RegExp(String.raw`new (${ID})\(\{tracker:${ID},operation:\`readCredential\``, "g");
const IMPORT = /import\{([^}]*)\}from"(\.\/[\w$.-]+\.mjs)"/g;
const NAMESPACE = "__t3ClickUpEffect";

/** The pattern's one match, or null if it has none or several. */
function only(source: string, pattern: RegExp) {
  const found = [...source.matchAll(pattern)];
  return found.length === 1 ? found[0]! : null;
}

/** The same source with ClickUp registered, or null when the file is not the one expected. */
export function patchSource(source: string): string | null {
  if (source.split(MARKER).length !== 2 || source.includes(NAMESPACE)) return null;
  const drivers = only(source, DRIVERS);
  const gen = drivers && only(source, genOf(drivers[1]!))?.[1];
  const host = only(source, HOST)?.[1];
  const error = only(source, ERROR)?.[1];
  if (!drivers || !gen || !host || !error) return null;
  // The chunk gen is imported from also exports Effect.callback; it is found there by name.
  const from = [...source.matchAll(IMPORT)].filter(([, names]) =>
    names!.split(",").some((name) => name.split(" as ").at(-1)!.trim() === gen),
  );
  if (from.length !== 1) return null;
  const [map, , entries] = drivers;
  const scope = `{ gen: ${gen}, effect: ${NAMESPACE}, IssueTrackerHost: ${host}, IssueTrackerError: ${error} }`;
  const patched = map.replace(`[${entries}]`, () => `[${entries},...(globalThis.__t3ClickUpDrivers?.(${scope}) ?? [])]`);
  return `${source.replace(map, () => patched)}\nimport * as ${NAMESPACE} from ${JSON.stringify(from[0]![2])};\n`;
}

/** What the patched registry hands over: the bundle's own values. */
export interface RegistryScope {
  readonly gen: unknown;
  readonly effect: Readonly<Record<string, unknown>>;
  readonly IssueTrackerHost: unknown;
  readonly IssueTrackerError: unknown;
}

/**
 * The Map entries that register ClickUp, or none. Built with the Map, so a failure only leaves
 * ClickUp out: a driver that failed later would take every tracker down with it.
 */
export function registryDrivers(scope: RegistryScope, createTracker: (internals: Internals) => unknown) {
  try {
    const callbacks = Object.values(scope.effect).filter((value) => typeof value === "function" && value.name === "callback");
    const named = (value: unknown, name: string) => typeof value === "function" && value.name === name;
    if (callbacks.length !== 1 || !named(scope.gen, "gen") || !named(scope.IssueTrackerError, "IssueTrackerError")) {
      throw new Error("this T3 Code build is not the one expected");
    }
    const make = createTracker({ ...scope, callback: callbacks[0] } as unknown as Internals);
    const driver = Promise.resolve({ make });
    return [["clickup", () => driver] as const];
  } catch (error) {
    console.error("[clickup-issues] not loaded:", messageOf(error));
    return [];
  }
}

export const isTrackerSource = (source: string) => source.includes(MARKER);

// Windows ships the server in server.asar; macOS and Linux inside app.asar.
const SERVER_DIST = /\/(?:server|app)\.asar\/apps\/server\/dist\//;

export const isServerEntry = (entry: string | undefined) => {
  const file = (entry ?? "").replace(/\\/g, "/");
  return SERVER_DIST.test(file) && file.endsWith("/dist/bin.mjs");
};

function messageOf(error: unknown) {
  return (error as { message?: unknown } | null)?.message;
}

function install() {
  const { registerHooks } = module;
  if (typeof registerHooks !== "function") return;
  // Loaded only here, so the installer never runs the tracker.
  const tracker = module.createRequire(import.meta.url)("./clickup.ts") as typeof import("./clickup.ts");
  Object.assign(globalThis, {
    __t3ClickUpDrivers: (scope: RegistryScope) => registryDrivers(scope, tracker.createTracker),
  });
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      try {
        if (!SERVER_DIST.test(url) || !url.endsWith(".mjs")) return result;
        if (result.source == null) return result;
        const source =
          typeof result.source === "string" ? result.source : Buffer.from(result.source as Uint8Array).toString("utf8");
        if (!isTrackerSource(source)) return result;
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
