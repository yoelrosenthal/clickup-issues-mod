// ClickUp keeps a workspace's files private when its admins turn that on: an image's address then
// sends whoever opens it to ClickUp's sign-in, so T3 Code shows a broken image. With the API token
// in the request ClickUp sends the image itself. So the mod serves each image from a small web
// server on this computer, at 127.0.0.1 only, and issues show that address in place of ClickUp's.
//
// - Only ClickUp's file addresses are fetched, and a redirect is refused, so the token never goes
//   anywhere else. Only pictures are passed on: not SVG, which can carry scripts, nor other files.
// - Each address carries a signature made with the token, so one that leaks (an agent reads issues
//   too) opens that image only, and nothing can be asked for that the mod didn't hand out.
// - Text sent to ClickUp has ClickUp's own addresses put back, so nothing of this is saved there.
// - A window on another device (a paired browser or the phone app) can't reach 127.0.0.1.
import { createHash, createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DESTINATION, unescapeDestination } from "./richtext.ts";

const PICTURES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp"]);
const MAX_BYTES = 25 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

/** A ClickUp file address, such as https://t9000001.p.clickup-attachments.com/…, or null. */
export function clickUpFile(href: string): URL | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const plain = url.protocol === "https:" && url.port === "" && url.username === "" && url.password === "";
  return plain && /^t\d{1,12}\.p\.clickup-attachments\.com$/.test(url.hostname) ? url : null;
}

// ---- addresses ------------------------------------------------------------------------------

/**
 * `/clickup-file/<token id>/<signature>/<the address as written, encoded>/<name>`. Keeping the
 * address as written puts it back unchanged; the name, which starts and ends with a letter or
 * digit, lets T3 Code tell an image by its ending and keeps a sentence's `.` out of the address.
 */
const PATH = String.raw`/clickup-file/([0-9a-f]{16})/([0-9a-f]{32})/([A-Za-z0-9_-]+)/(?:[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)`;
const LOCAL = new RegExp(String.raw`http://127\.0\.0\.1:\d{1,5}${PATH}`, "g");
const SERVED = new RegExp(`^${PATH}$`);

const idOf = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 16);
const sign = (token: string, written: string) => createHmac("sha256", token).update(written).digest("hex").slice(0, 32);
const decode = (encoded: string) => Buffer.from(encoded, "base64url").toString("utf8");

/** Puts back, as they were written, the ClickUp addresses this token's images were shown with. */
export function restoreFileLinks(markdown: string, token: string): string {
  const own = idOf(token);
  return markdown.replace(LOCAL, (whole, id: string, signature: string, encoded: string) => {
    const written = decode(encoded);
    return id === own && signature === sign(token, written) ? written : whole;
  });
}

/**
 * In order: an escaped character, code (a fence, at any indent as under a list item, or a code
 * span within its paragraph), both left as they are; or an image with its address. Its label
 * holds no brackets, which keeps the search one pass long.
 */
const SCAN = new RegExp(
  String.raw`(?<kept>\\[\s\S]` +
    String.raw`|^ *(?<fence>\`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n *\k<fence>[\`~]*[ \t]*(?=\n|$)|$(?![\s\S]))` +
    String.raw`|(?<!\`)(?<ticks>\`+)(?!\`)(?:[^\n]|\n(?![ \t]*\n))*?(?<!\`)\k<ticks>(?!\`))` +
    String.raw`|(?<opening>!\[(?:\\.|[^\\[\]])*\]\(\s*)(?<target>${DESTINATION.source})`,
  "gm",
);

/** The same Markdown with each ClickUp image served from this computer; unchanged if that can't be. */
export async function showFileImages(markdown: string, token: string): Promise<string> {
  if (!/clickup-attachments\.com/i.test(markdown)) return markdown;
  const port = await start();
  if (port === null) return markdown;
  const id = idOf(token);
  tokens.set(id, token);
  return markdown.replace(SCAN, (whole, ...rest) => {
    const { kept, opening, target } = rest.at(-1) as Record<string, string | undefined>;
    const file = kept === undefined ? clickUpFile(unescapeDestination(target!)) : null;
    if (file === null) return whole;
    const angled = target!.startsWith("<");
    const written = angled ? target!.slice(1, -1) : target!;
    const name = (file.pathname.split("/").at(-1) ?? "").replace(/[^A-Za-z0-9._-]/g, "").replace(/^[._-]+|[._-]+$/g, "") || "image";
    const local = `http://127.0.0.1:${port}/clickup-file/${id}/${sign(token, written)}/${Buffer.from(written).toString("base64url")}/${name}`;
    return `${opening}${angled ? `<${local}>` : local}`;
  });
}

// ---- the server -----------------------------------------------------------------------------

/** Tokens by id; an address names its token by id, never by the token itself. */
const tokens = new Map<string, string>();
let server: Promise<number | null> | null = null;

/** Starts the server once; resolves to its port, or null when it can't run (tried again later). */
function start(): Promise<number | null> {
  server ??= new Promise<number | null>((resolve) => {
    let port = 0;
    const created = http.createServer((request, response) => void answer(request, response, port));
    created.on("error", () => resolve(null));
    created.listen(0, "127.0.0.1", () => {
      created.unref();
      port = (created.address() as AddressInfo).port;
      resolve(port);
    });
  }).then((port) => {
    if (port === null) server = null;
    return port;
  });
  return server;
}

/** Passes bytes on until there are too many. */
const limit = (max: number) => {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      done(total > max ? new Error("too large") : null, chunk);
    },
  });
};

async function answer(request: http.IncomingMessage, response: http.ServerResponse, port: number) {
  const refuse = (status: number) => {
    response.writeHead(status, { "content-type": "text/plain", "cache-control": "no-store" });
    response.end();
  };
  // Only T3 Code's window, by this server's own name: a web page that renamed itself to
  // 127.0.0.1 (DNS rebinding) sends its own name.
  if (request.headers.host !== `127.0.0.1:${port}`) return refuse(403);
  if (request.method !== "GET") return refuse(405);
  const match = SERVED.exec((request.url ?? "").split("?")[0]!);
  if (match === null) return refuse(404);
  const [, id = "", signature, encoded = ""] = match;
  const token = tokens.get(id);
  const written = decode(encoded);
  const file = clickUpFile(unescapeDestination(written));
  if (token === undefined || file === null || signature !== sign(token, written)) return refuse(404);
  const abort = new AbortController();
  response.on("close", () => abort.abort());
  try {
    const upstream = await fetch(file, {
      headers: { authorization: token },
      redirect: "manual",
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    const type = (upstream.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!upstream.ok || upstream.body === null || !PICTURES.has(type) || Number(upstream.headers.get("content-length")) > MAX_BYTES) {
      await upstream.body?.cancel();
      return refuse(502);
    }
    const origin = request.headers.origin;
    response.writeHead(200, {
      "content-type": type,
      // ClickUp never changes a file at an address, so the window may keep it a while.
      "cache-control": "private, max-age=86400, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'",
      "cross-origin-resource-policy": "cross-origin",
      // T3 Code's window may read it to copy it; no web page may.
      ...(origin !== undefined && /^t3code(-dev)?:\/\//.test(origin) ? { "access-control-allow-origin": origin, vary: "origin" } : {}),
    });
    // Streamed with a cap, so a file without a stated size can't fill memory.
    await pipeline(Readable.fromWeb(upstream.body as import("node:stream/web").ReadableStream), limit(MAX_BYTES), response);
  } catch {
    if (!response.headersSent) refuse(502);
    else response.destroy();
  }
}
