// ClickUp's rich comments to and from Markdown. The shapes are the ones ClickUp sends.
import assert from "node:assert/strict";
import test from "node:test";
import { commentToMarkdown, inlineToPieces, markdownToComment, plainToMarkdown, pullRequestLinks } from "./richtext.ts";

const nl = (attributes: object = {}) => ({ text: "\n", attributes });

test("reads marks, links and escapes what Markdown would take as syntax", () => {
  const markdown = commentToMarkdown(
    [
      { text: "Need:", attributes: { bold: true } },
      { text: " fix " },
      { text: "a_b", attributes: { code: true } },
      { text: " in " },
      { text: "*stars* and [brackets]" },
      { text: " " },
      { text: "old", attributes: { strike: true } },
      { text: " " },
      { text: "the docs", attributes: { link: "https://x.test/a(1)" } },
      { text: " " },
      { text: "bad", attributes: { link: "javascript:alert(1)" } },
      nl(),
      { text: "# not a heading" },
      nl(),
    ],
    "",
  );
  assert.equal(
    markdown,
    "**Need:** fix `a_b` in \\*stars\\* and \\[brackets\\] ~~old~~ [the docs](https://x.test/a\\(1\\)) bad\\\n\\# not a heading",
  );
});

test("reads neighbouring pieces' marks as one span, and drops leading spaces", () => {
  assert.equal(
    commentToMarkdown(
      [
        { text: "Done ", attributes: { bold: true } },
        { text: "now", attributes: { bold: true } },
        { text: " ok " },
        { text: "x", attributes: { italic: true } },
        { text: " ", attributes: { italic: true } },
        { text: "y", attributes: { italic: true, bold: true } },
        nl(),
        { text: "    four spaces would be code" },
        nl(),
      ],
      "",
    ),
    "**Done now** ok *x **y***\\\nfour spaces would be code",
  );
});

test("reads lists with their numbering and nesting, check boxes, quotes and code", () => {
  const markdown = commentToMarkdown(
    [
      { text: "one" },
      nl({ list: { list: "ordered" } }),
      { text: "inner" },
      nl({ list: { list: "bullet" }, indent: 1 }),
      { text: "two" },
      nl({ list: { list: "ordered" } }),
      { text: "done" },
      nl({ list: { list: "checked" } }),
      { text: "said" },
      nl({ blockquote: {} }),
      { text: "SELECT 1;" },
      nl({ "code-block": { "code-block": "sql" } }),
      { text: "  -- `x`" },
      nl({ "code-block": { "code-block": "sql" } }),
    ],
    "",
  );
  assert.equal(markdown, "1. one\n   - inner\n2. two\n- [x] done\n\n> said\n\n```sql\nSELECT 1;\n  -- `x`\n```");
});

test("reads mentions, task links, images, files, cards and emoji", () => {
  const names = (id: string) => (id === "5" ? "Ben" : undefined);
  const markdown = commentToMarkdown(
    [
      { type: "tag", text: "@Ana", user: { id: 1, username: "Ana" } },
      { text: " and " },
      { type: "user_mention", attributes: {}, user_mention: { id: "5" } },
      { text: " see " },
      { type: "task_mention", text: "abc123xyz", task_mention: { task_id: "abc123xyz" } },
      { type: "emoticon", text: "U0001F44D", emoticon: { code: "1f44d" } },
      nl(),
      { type: "image", text: "image.png", image: { title: "image.png", url: "https://files.test/i.png" } },
      { type: "attachment", attachment: { title: "app.apk" } },
      { type: "bookmark", bookmark: { url: "https://github.com/acme/web/pull/6" } },
      { type: "something_new", text: "kept" },
      nl(),
    ],
    "",
    names,
  );
  assert.equal(
    markdown,
    "@Ana and @Ben see [#abc123xyz](https://app.clickup.com/t/abc123xyz)👍\\\n" +
      "![image.png](https://files.test/i.png)_(app.apk, open in ClickUp to view)_\\\n" +
      "<https://github.com/acme/web/pull/6>\\\nkept",
  );
});

test("falls back to the plain text when there are no pieces", () => {
  assert.equal(commentToMarkdown(undefined, "a *b*\n\nc"), "a \\*b\\*\n\nc");
  assert.equal(plainToMarkdown("- x"), "\\- x");
});

test("finds each pull request a comment links, once", () => {
  assert.deepEqual(
    pullRequestLinks(
      [
        { type: "link_mention", link_mention: { url: "https://github.com/acme/api/pull/42" } },
        { text: "again", attributes: { link: "https://github.com/acme/api/pull/42/files" } },
      ],
      "and https://gitlab.com/g/sub/p/-/merge_requests/4, not https://github.com/a/b/issues/1.",
    ),
    [
      { repository: "acme/api", number: 42, url: "https://github.com/acme/api/pull/42" },
      { repository: "g/sub/p", number: 4, url: "https://gitlab.com/g/sub/p/-/merge_requests/4" },
    ],
  );
});

test("writes Markdown with only the formatting ClickUp documents", () => {
  const written = markdownToComment(
    [
      "## Plan",
      "Use **bold**, *it*, ~~old~~, `co*de`, snake_case and [a link](https://x.test/a\\(1\\)).",
      "",
      "Next: <https://y.test> or https://z.test/p.",
      "- one",
      "  - [ ] two",
      "1. three",
      "> quoted",
      "```ts",
      "const a = 1;",
      "```",
      "[evil](javascript:alert(1)) and **unclosed",
    ].join("\n"),
  );
  const line = (attributes: object = {}) => ({ text: "\n", attributes });
  assert.deepEqual(written, [
    { text: "Plan", attributes: { bold: true } },
    line(),
    { text: "Use ", attributes: {} },
    { text: "bold", attributes: { bold: true } },
    { text: ", ", attributes: {} },
    { text: "it", attributes: { italic: true } },
    { text: ", ", attributes: {} },
    { text: "old", attributes: { strike: true } },
    { text: ", ", attributes: {} },
    { text: "co*de", attributes: { code: true } },
    { text: ", snake_case and ", attributes: {} },
    { text: "a link", attributes: { link: "https://x.test/a(1)" } },
    { text: ".", attributes: {} },
    line(),
    line(),
    { text: "Next: ", attributes: {} },
    { text: "https://y.test", attributes: { link: "https://y.test" } },
    { text: " or ", attributes: {} },
    { text: "https://z.test/p", attributes: { link: "https://z.test/p" } },
    { text: ".", attributes: {} },
    line(),
    { text: "one", attributes: {} },
    line({ list: { list: "bullet" } }),
    { text: "two", attributes: {} },
    line({ list: { list: "unchecked" }, indent: 1 }),
    { text: "three", attributes: {} },
    line({ list: { list: "ordered" } }),
    { text: "quoted", attributes: {} },
    line({ blockquote: {} }),
    { text: "const a = 1;", attributes: {} },
    line({ "code-block": { "code-block": "ts" } }),
    { text: "[evil](javascript:alert(1)) and **unclosed", attributes: {} },
    line(),
  ]);
});

test("writes marks inside marks", () => {
  const marks = (markdown: string) =>
    inlineToPieces(markdown).map((piece) => [piece.text, Object.keys(piece.attributes).sort().join("+")]);
  assert.deepEqual(marks("*a **b** c*"), [["a ", "italic"], ["b", "bold+italic"], [" c", "italic"]]);
  assert.deepEqual(marks("***both***"), [["both", "bold+italic"]]);
});

test("pairs marks as Markdown does, outside code", () => {
  const marks = (markdown: string) =>
    inlineToPieces(markdown).map((piece) => [piece.text, Object.keys(piece.attributes).sort().join("+")]);
  assert.deepEqual(marks("*a **b***"), [["a ", "italic"], ["b", "bold+italic"]]);
  assert.deepEqual(marks("snake_case and __init__"), [["snake_case and ", ""], ["init", "bold"]]);
  assert.deepEqual(marks("**`**`**"), [["**", "bold+code"]]);
  assert.deepEqual(marks("``a```b``"), [["a```b", "code"]]);
  assert.deepEqual(marks("~one~ ~~two~~"), [["~one~ ", ""], ["two", "strike"]]);
});

test("writes links whose addresses hold parentheses, and keeps a sentence's punctuation out", () => {
  const links = (markdown: string) =>
    inlineToPieces(markdown).map((piece) => [piece.text, (piece.attributes as { link?: string }).link ?? null]);
  assert.deepEqual(links("[Foo](https://w.test/Foo_(bar))"), [["Foo", "https://w.test/Foo_(bar)"]]);
  assert.deepEqual(links("(see https://w.test/Foo_(bar))."), [
    ["(see ", null],
    ["https://w.test/Foo_(bar)", "https://w.test/Foo_(bar)"],
    [").", null],
  ]);
  assert.deepEqual(links("[`]`](https://w.test)"), [["]", "https://w.test"]]);
});

test("reads marks Markdown can show beside punctuation and across pieces", () => {
  const read = (...pieces: Array<{ text: string; attributes?: object }>) => commentToMarkdown([...pieces, nl()], "");
  // Marks that cross close and reopen with `_`, so the stars don't run together.
  assert.equal(read({ text: "a", attributes: { bold: true } }, { text: "b", attributes: { bold: true, italic: true } }, { text: "c", attributes: { italic: true } }), "**a*b***_c_");
  // Where `_` couldn't close (before a letter), the reopened mark goes instead.
  assert.equal(read({ text: "a", attributes: { bold: true } }, { text: "b", attributes: { bold: true, italic: true } }, { text: "c", attributes: { italic: true } }, { text: "d" }), "**a*b***cd");
  // Punctuation between a mark and a letter stays outside the mark.
  assert.equal(read({ text: "Note:", attributes: { bold: true } }, { text: "done" }), "**Note**:done");
  assert.equal(read({ text: "foo" }, { text: "(bar)", attributes: { bold: true } }), "foo(**bar)**");
  // A bare link keeps what is inside it.
  assert.equal(read({ text: "see https://x.test/_a_/b now" }), "see <https://x.test/_a_/b> now");
  // A toggle's children are its sub-items.
  assert.equal(
    commentToMarkdown([{ text: "T" }, nl({ list: { list: "toggled" } }), { text: "c" }, nl({ list: { list: "none" }, indent: 1 })], ""),
    "- T\n  - c",
  );
});

test("a quote's line breaks write back without their backslashes", () => {
  const pieces = [{ text: "a" }, nl({ blockquote: {} }), { text: "b" }, nl({ blockquote: {} })];
  const markdown = commentToMarkdown(pieces, "");
  assert.equal(markdown, "> a\\\n> b");
  assert.deepEqual(markdownToComment(markdown), pieces.map((each) => ({ attributes: {}, ...each })));
});

test("long comments with marks left open read in good time", () => {
  const started = performance.now();
  markdownToComment("**a _b `c [d ".repeat(5000));
  commentToMarkdown([{ text: `a${" ".repeat(100_000)}b`, attributes: { bold: true } }, nl()], "");
  pullRequestLinks([], `https://${".".repeat(100_000)}`);
  // Each took seconds to minutes when searches ran back over the line; now milliseconds.
  assert.ok(performance.now() - started < 10_000);
});

test("nests list items under the item whose text they reach", () => {
  const levels = (markdown: string) =>
    markdownToComment(markdown)
      .filter((piece) => piece.text === "\n")
      .map((piece) => (piece.attributes as { indent?: number }).indent ?? 0);
  assert.deepEqual(levels("- a\n    - b\n        - c\n- d"), [0, 1, 2, 0]);
  assert.deepEqual(levels("1. a\n   - b\n2. c"), [0, 1, 0]);
  assert.deepEqual(levels("- a\n - b"), [0, 0]);
  assert.deepEqual(levels("-   a\n    - b\n  - c"), [0, 1, 0]);
});

test("what is read writes back the same", () => {
  const pieces = [
    { text: "Done", attributes: { bold: true } },
    { text: " in " },
    { text: "x(1).pdf", attributes: { link: "https://files.test/x%20(1).pdf" } },
    nl(),
    { text: "a" },
    nl({ list: { list: "ordered" } }),
    { text: "b" },
    nl({ list: { list: "bullet" }, indent: 1 }),
    { text: "if (a) {" },
    nl({ "code-block": { "code-block": "plain" } }),
  ];
  const markdown = commentToMarkdown(pieces, "");
  assert.equal(commentToMarkdown(markdownToComment(markdown), ""), markdown);
});

test("keeps what the reviewers found apart, whole and in its own kind", () => {
  // A `!` before a link stays text.
  assert.equal(commentToMarkdown([{ text: "Done!" }, { text: "docs", attributes: { link: "https://x.test/a" } }, nl()], ""), "Done\\![docs](https://x.test/a)");
  // Headings keep their own level, and code blocks their own language.
  assert.equal(commentToMarkdown([{ text: "Title" }, nl({ header: 1 }), { text: "Sub" }, nl({ header: 2 })], ""), "# Title\n\n## Sub");
  assert.equal(
    commentToMarkdown([{ text: "a" }, nl({ "code-block": { "code-block": "ts" } }), { text: "b" }, nl({ "code-block": { "code-block": "sql" } })], ""),
    "```ts\na\n```\n\n```sql\nb\n```",
  );
  // A quote starting or ending with an empty line has no stray `\`.
  assert.equal(commentToMarkdown([{ text: "a" }, nl({ blockquote: {} }), nl({ blockquote: {} })], ""), "> a");
  assert.equal(commentToMarkdown([nl({ blockquote: {} }), { text: "a" }, nl({ blockquote: {} })], ""), "> a");
  // An escaped backslash doesn't escape the `!`.
  assert.equal(commentToMarkdown([{ text: "a\\!" }, { text: "docs", attributes: { link: "https://x.test/a" } }, nl()], ""), "a\\\\\\![docs](https://x.test/a)");
});

test("writes links, fences and blank lines as Markdown means them", () => {
  const text = (pieces: ReturnType<typeof markdownToComment>) => pieces.map((each) => each.text).join("");
  // An unclosed `<` is not an address; an empty label shows the address as it is.
  assert.deepEqual(markdownToComment("[a](<https://x.test/abc)")[0]?.attributes, {});
  assert.deepEqual(inlineToPieces("![](https://x.test/a*b*c.png)"), [{ text: "https://x.test/a*b*c.png", attributes: { link: "https://x.test/a*b*c.png" } }]);
  assert.deepEqual(inlineToPieces("![shot](<https://x.test/a b.png>)"), [{ text: "shot", attributes: { link: "https://x.test/a%20b.png" } }]);
  // An indented fence inside a code block is code; a fence under a list item loses the indent.
  assert.equal(text(markdownToComment("```md\n    ```\nstill code\n```")), "    ```\nstill code\n");
  const listed = markdownToComment("1. step\n   ```bash\n   npm i\n   ```");
  assert.deepEqual(listed.slice(-2), [{ text: "npm i", attributes: {} }, { text: "\n", attributes: { "code-block": { "code-block": "bash" } } }]);
  // A blank line keeps two code blocks or two quotes apart.
  const blocks = markdownToComment("```ts\na\n```\n\n```sql\nb\n```");
  assert.equal(blocks.filter((each) => each.text === "\n" && Object.keys(each.attributes).length === 0).length, 1);
  assert.equal(commentToMarkdown(markdownToComment("> q1\n\n> q2"), ""), "> q1\n\n> q2");
});

test("writes an emoji's code as text, never as Markdown", () => {
  const emoji = (code: string) => commentToMarkdown([{ type: "emoticon", text: "x", emoticon: { code } }, nl()], "");
  assert.equal(emoji("1f44d"), "👍");
  assert.equal(emoji("21-5b-61-5d-28-68-29"), "!\\[a\\](h)");
});

test("tells a GitHub pull request from a GitLab merge request with the same number", () => {
  const links = pullRequestLinks([], "https://github.com/acme/web/pull/12 and https://gitlab.com/acme/web/-/merge_requests/12");
  assert.equal(links.length, 2);
});