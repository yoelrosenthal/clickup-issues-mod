import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, test } from "node:test";
import { clickUpFile, restoreFileLinks, showFileImages } from "./images.ts";
import { commentToMarkdown } from "./richtext.ts";

const BASE = "https://t9000001.p.clickup-attachments.com/t9000001/a1b2c3d4/";
const FILE = `${BASE}image.png`;
const TOKEN = "pk_1_token";
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Replaces fetch with ClickUp's stand-in; returns the requests it saw. */
function clickUp(answer: () => Response = () => new Response(new Uint8Array([137, 80]), { headers: { "content-type": "image/png" } })) {
  const seen: Array<{ url: string; authorization: string | null; redirect: string | undefined }> = [];
  globalThis.fetch = (async (input: URL | string, init?: RequestInit) => {
    seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
    return answer();
  }) as typeof fetch;
  return seen;
}

/** A request with node:http, since fetch is ClickUp's stand-in. */
function get(url: string, options: { method?: string; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve) => {
    const request = http.request(url, { ...options, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
      response.on("error", () => resolve({ status: -1, headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.on("error", () => resolve({ status: -1, headers: {}, body: Buffer.alloc(0) }));
    request.end();
  });
}

const localOf = (markdown: string) => /http:\/\/127\.0\.0\.1:[^)>\s]+/.exec(markdown)![0];

test("knows ClickUp's file addresses and nothing else", () => {
  assert.ok(clickUpFile(FILE));
  for (const other of [
    "http://t9000001.p.clickup-attachments.com/x.png",
    "https://t9000001.p.clickup-attachments.com:8443/x.png",
    "https://evil.test/?t9000001.p.clickup-attachments.com",
    "https://t9000001.p.clickup-attachments.com.evil.test/x.png",
    "https://user@t9000001.p.clickup-attachments.com/x.png",
    "https://attachments.clickup.com/x.png",
  ]) {
    assert.equal(clickUpFile(other), null, other);
  }
});

test("serves ClickUp images and puts back exactly what was written", async () => {
  const cases = [
    [`![](${FILE})`, FILE],
    [`![shot](<${FILE}>) and ![other](https://example.test/a.png)`, FILE],
    [`![a](${BASE}Screenshot%20(12).png)`, `${BASE}Screenshot%20(12).png`],
    [`![a](${BASE}Screenshot%20\\(12\\).png)`, `${BASE}Screenshot%20(12).png`],
    [`![a](<${BASE}Screenshot (12).png>)`, `${BASE}Screenshot%20(12).png`],
    [`![a](${BASE}image.png?view=open&filename=a%3Ab.png "title")`, `${BASE}image.png?view=open&filename=a%3Ab.png`],
  ] as const;
  const seen = clickUp();
  for (const [markdown, address] of cases) {
    const shown = await showFileImages(markdown, TOKEN);
    assert.equal(shown.split("http://127.0.0.1:").length - 1, 1, markdown);
    assert.ok(!shown.includes(TOKEN));
    assert.equal(restoreFileLinks(shown, TOKEN), markdown);
    assert.equal((await get(localOf(shown))).status, 200, markdown);
    assert.deepEqual(seen.at(-1), { url: address, authorization: TOKEN, redirect: "manual" }, markdown);
  }
  // What richtext.ts writes for an image is read the same way.
  const comment = commentToMarkdown([{ type: "image", text: "x", image: { title: "Screenshot (12).png", url: `${BASE}Screenshot%20(12).png` } }], "");
  const shown = await showFileImages(comment, TOKEN);
  assert.match(shown, /127\.0\.0\.1/);
  assert.equal(restoreFileLinks(shown, TOKEN), comment);
});

test("leaves code, links, escaped and unfinished images alone", async () => {
  for (const markdown of [
    `[image.png](${FILE}) is a link`,
    `\\![not an image](${FILE})`,
    `![a](<${FILE})`,
    `\`![a](${FILE})\``,
    `\`\`\`md\n![a](${FILE})\n\`\`\``,
    `Look at ![unfinished\nDownload [spec.pdf](${BASE}spec.pdf)`,
    `- item\n    \`\`\`md\n    ![a](${FILE})\n    \`\`\``,
  ]) {
    assert.equal(await showFileImages(markdown, TOKEN), markdown, markdown);
  }
  // …but an image after code, after an escaped backslash, or past a stray backtick in an
  // earlier paragraph is still served.
  for (const markdown of [`\`code\` ![a](${FILE})`, `a\\\\![a](${FILE})`, `it\`s\n\n![a](${FILE})\n\nand\` more`]) {
    assert.match(await showFileImages(markdown, TOKEN), /127\.0\.0\.1/, markdown);
  }
});

test("puts back only addresses this token's images were shown with", async () => {
  const shown = await showFileImages(`![](${FILE})`, TOKEN);
  const local = localOf(shown);
  assert.equal(restoreFileLinks(`See ${local}.`, TOKEN), `See ${FILE}.`);
  assert.equal(restoreFileLinks(shown, "pk_other"), shown);
  const forged = local.replace(/\/[0-9a-f]{32}\//, `/${"0".repeat(32)}/`);
  assert.equal(restoreFileLinks(forged, TOKEN), forged);
});

test("finds images in one pass, however the text is made", async () => {
  const started = performance.now();
  await showFileImages(`${"![".repeat(50_000)} clickup-attachments.com ${"`".repeat(5000)}`, TOKEN);
  assert.ok(performance.now() - started < 1000, `${Math.round(performance.now() - started)} ms`);
});

test("passes on pictures only, for addresses it handed out, to T3 Code's window", async () => {
  let answer = () => new Response(new Uint8Array([137, 80]), { headers: { "content-type": "image/png" } });
  const seen = clickUp(() => answer());
  const local = localOf(await showFileImages(`![](${FILE})`, TOKEN));
  const ok = await get(local, { headers: { origin: "t3code://app" } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers["content-type"], "image/png");
  assert.equal(ok.headers["access-control-allow-origin"], "t3code://app");
  assert.equal((await get(local, { headers: { origin: "https://evil.test" } })).headers["access-control-allow-origin"], undefined);

  // A sign-in redirect, an SVG and a web page are refused.
  for (const refused of [
    () => new Response(null, { status: 302, headers: { location: "https://id.app.clickup.com/" } }),
    () => new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }),
    () => new Response("<html>", { headers: { "content-type": "text/html" } }),
  ]) {
    answer = refused;
    assert.equal((await get(local)).status, 502);
  }
  // A file larger than the cap stops, even with no stated size.
  answer = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
      }),
      { headers: { "content-type": "image/png" } },
    );
  const big = await get(local);
  assert.ok(big.body.length <= 26 * 1024 * 1024);

  // Another file under the same token, a forged signature, another name, or HEAD: nothing is fetched.
  const before = seen.length;
  const other = Buffer.from(`${BASE}other.png`).toString("base64url");
  assert.equal((await get(local.replace(/\/[A-Za-z0-9_-]+\/image\.png$/, `/${other}/other.png`))).status, 404);
  assert.equal((await get(local.replace(/\/[0-9a-f]{32}\//, `/${"0".repeat(32)}/`))).status, 404);
  assert.equal((await get(local, { headers: { host: "evil.test" } })).status, 403);
  assert.equal((await get(local, { method: "HEAD" })).status, 405);
  assert.equal(seen.length, before);
});
