// ClickUp's rich comments, to and from the Markdown T3 Code shows and edits, as its Jira tracker
// does with Jira's rich text.
//
// ClickUp keeps a comment as pieces of text, each with its own formatting, and items such as
// mentions, images and link cards. A line's formatting (a list, a code block, a quote) sits on the
// "\n" piece that ends the line. Reading keeps what Markdown can say and links what it cannot;
// writing uses only formatting ClickUp documents or writes in its own comments (strike, quotes,
// code languages), so ClickUp shows it as written.
// The escaping follows T3 Code's Jira converter (issue-tracker-jira adf.ts, MIT, see NOTICE.md).

/** A piece's formatting, such as `{ bold: true }` or `{ list: { list: "bullet" } }`. */
type Attributes = Readonly<Record<string, unknown>>;

/** One piece of a ClickUp comment, as ClickUp sends it. */
interface Segment {
  readonly text?: unknown;
  readonly type?: unknown;
  readonly attributes?: Attributes | null;
  readonly user?: { readonly id?: unknown; readonly username?: unknown } | null;
  readonly user_mention?: { readonly id?: unknown } | null;
  readonly task_mention?: { readonly task_id?: unknown } | null;
  readonly link_mention?: { readonly url?: unknown } | null;
  readonly bookmark?: { readonly url?: unknown } | null;
  readonly link_preview?: { readonly url?: unknown } | null;
  readonly image?: { readonly url?: unknown; readonly title?: unknown; readonly name?: unknown } | null;
  readonly attachment?: { readonly url?: unknown; readonly title?: unknown } | null;
  readonly emoticon?: { readonly code?: unknown } | null;
}

/** What a piece written to ClickUp carries. */
export interface Written {
  readonly text: string;
  readonly attributes: Attributes;
}

const str = (value: unknown) => (typeof value === "string" ? value : "");
/** Only web and mail links are kept: anything else would be clickable in T3 Code. */
const webUrl = (value: unknown) => {
  const url = str(value).trim();
  return /^(?:https?:\/\/|mailto:)[^\s<>]+$/i.test(url) ? url : null;
};

/**
 * A bare link's end, as GitHub finds it: punctuation after it is the sentence's, and so is a
 * `)` it doesn't open, so `(see https://x.test/a_(b))` keeps `a_(b)`.
 */
function trimUrl(url: string): string {
  let opens = 0;
  let closes = 0;
  for (const char of url) {
    if (char === "(") opens += 1;
    else if (char === ")") closes += 1;
  }
  let end = url.length;
  while (end > 0) {
    const char = url[end - 1]!;
    if (`?!.,:;*_~'"]`.includes(char)) end -= 1;
    else if (char === ")" && closes > opens) {
      end -= 1;
      closes -= 1;
    } else break;
  }
  return url.slice(0, end);
}

/** Bare web links in text, which Markdown would otherwise read with escapes inside them. */
const BARE_URLS = /(?<![\p{L}\p{N}])https?:\/\/[^\s<>]+/gu;
const BARE_URL_AT = new RegExp(BARE_URLS.source, "uy");

/** The bare link that starts at `at`, without the sentence's punctuation after it; null if none. */
function bareUrlAt(text: string, at: number): string | null {
  BARE_URL_AT.lastIndex = at;
  const match = BARE_URL_AT.exec(text);
  const url = match === null ? "" : trimUrl(match[0]);
  return url.length > "https://".length ? url : null;
}

/** ClickUp's address for a task. */
export const taskUrl = (id: string) => `https://app.clickup.com/t/${id}`;

// ---- reading -------------------------------------------------------------------------------

/**
 * Characters Markdown would read as syntax; `_` inside a word is inert. `$` too, so prices on a
 * line don't show as math where T3 Code renders it.
 */
const escape = (text: string) => text.replace(/[\\`*~[\]<&$]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\$&");

/**
 * A line made inert at its edges: spaces there go (four in front would make code, two behind a
 * break), and openers that would make it a heading, quote, list or setext underline are escaped.
 */
const escapeLineStarts = (text: string) =>
  text.trim().replace(/^([#>+=|-])/, "\\$1").replace(/^(\d+)([.)])/, "$1\\$2");

/** A backtick run longer than any inside `code`, so the code cannot close its own fence. */
const fence = (code: string, least: number) =>
  "`".repeat(Math.max(least, ...(code.match(/`+/g) ?? []).map((run) => run.length + 1)));

/** Markdown strips one space from each end of code that has a space at both and more inside. */
const spacedCode = (code: string) => code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim() !== "";

function codeSpan(code: string): string {
  // A space keeps an edge backtick off the fence, and keeps spaced code as it is.
  const pad = code.startsWith("`") || code.endsWith("`") || spacedCode(code) ? " " : "";
  const ticks = fence(code, 1);
  return `${ticks}${pad}${code}${pad}${ticks}`;
}

/** A link Markdown reads back whole: parentheses escaped, spaces in angle brackets. */
const linkTo = (text: string, href: string | null) =>
  href === null ? text : `[${text}](${href.replace(/[\\()]/g, "\\$&")})`;

/** A bare link on its own; angle brackets keep its punctuation part of it. */
const autolink = (href: string) => `<${href}>`;

/** Text as Markdown, its bare links in angle brackets so nothing inside them is escaped. */
function escapeText(text: string): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(BARE_URLS)) {
    const url = bareUrlAt(text, match.index);
    if (url === null) continue;
    out += escape(text.slice(last, match.index)) + autolink(url);
    last = match.index + url.length;
  }
  return out + escape(text.slice(last));
}

/** Text with its formatting, or Markdown already made for an item such as a mention. */
type Run = { readonly text: string; readonly attributes: Attributes } | { readonly markdown: string };

const MARKS = { bold: "**", italic: "*", strike: "~~" } as const;
type Mark = keyof typeof MARKS;

const sourceOf = (run: Run) => ("text" in run ? run.text : run.markdown);

const marksOf = (run: Run): Mark[] =>
  "text" in run ? (Object.keys(MARKS) as Mark[]).filter((mark) => run.attributes[mark] === true) : [];

const sameStyle = (a: Attributes, b: Attributes) =>
  [...Object.keys(MARKS), "code"].every((key) => (a[key] === true) === (b[key] === true)) &&
  webUrl(a["link"]) === webUrl(b["link"]);

/** One run's words, linked or as code, without the marks around them. */
function words(text: string, attributes: Attributes): string {
  const href = webUrl(attributes["link"]);
  if (attributes["code"] === true) return linkTo(codeSpan(text), href);
  if (href !== null && text === href) return autolink(href);
  return href === null ? escapeText(text) : linkTo(escape(text), href);
}

const PUNCTUATION = /[\p{P}\p{S}]/u;
const wordy = (char: string | undefined) => char !== undefined && char.trim() !== "" && !PUNCTUATION.test(char);
const unmarked = (attributes: Attributes): Attributes => ({ ...attributes, bold: false, italic: false, strike: false });

/**
 * Markdown reads no mark between a letter and punctuation (`a**(b)**`, `**b:**c`), so such
 * punctuation is left outside the marks, and code or a link there goes unmarked.
 */
function markable(runs: ReadonlyArray<Run>): Run[] {
  const source = (run: Run | undefined) => (run === undefined ? "" : sourceOf(run));
  const stars = (run: Run | undefined) => (run === undefined ? "" : marksOf(run).filter((mark) => mark !== "strike").join());
  const struck = (run: Run | undefined) => run !== undefined && marksOf(run).includes("strike");
  return runs.flatMap((original, index) => {
    if (!("text" in original) || marksOf(original).length === 0) return [original];
    const before = wordy(source(runs[index - 1]).at(-1));
    const after = wordy(source(runs[index + 1])[0]);
    // Inside a word, `~~` and `*`s can't change at the same place (`a**~~b~~**`): strike goes.
    const clash = (neighbour: Run | undefined) => stars(neighbour) !== stars(original) && struck(neighbour) !== struck(original);
    const run =
      (before && !/^\s/.test(original.text) && clash(runs[index - 1])) || (after && !/\s$/.test(original.text) && clash(runs[index + 1]))
        ? { text: original.text, attributes: { ...original.attributes, strike: false } }
        : original;
    if (marksOf(run).length === 0) return [run];
    if (run.attributes["code"] === true || webUrl(run.attributes["link"]) !== null) {
      return before || after ? [{ text: run.text, attributes: unmarked(run.attributes) }] : [run];
    }
    const head = before ? (/^[\p{P}\p{S}]+/u.exec(run.text)?.[0] ?? "") : "";
    const rest = run.text.slice(head.length);
    const tail = after ? (/[\p{P}\p{S}]+$/u.exec(rest)?.[0] ?? "") : "";
    const core = rest.slice(0, rest.length - tail.length);
    return [
      ...(head === "" ? [] : [{ text: head, attributes: unmarked(run.attributes) }]),
      ...(core === "" ? [] : [{ text: core, attributes: run.attributes }]),
      ...(tail === "" ? [] : [{ text: tail, attributes: unmarked(run.attributes) }]),
    ];
  });
}

/** Neighbours with the same formatting as one run, so no `****` appears between them. */
function merge(runs: ReadonlyArray<Run>): Run[] {
  const merged: Run[] = [];
  for (const run of runs) {
    const last = merged.at(-1);
    if (last !== undefined && "text" in last && "text" in run && sameStyle(last.attributes, run.attributes)) {
      merged[merged.length - 1] = { text: last.text + run.text, attributes: last.attributes };
    } else merged.push(run);
  }
  return merged;
}

/**
 * Markdown for a line's runs. A mark opens where it starts and closes where it ends, so pieces
 * that share it are one span (`**a*b***`, not `**a*****b***`). Marks stay off edge spaces,
 * since a delimiter beside a space neither opens nor closes.
 */
function inline(runs: ReadonlyArray<Run>): string {
  const merged = merge(markable(merge(runs)));
  const blank = (run: Run | undefined) => run !== undefined && "text" in run && run.text.trim() === "";
  /** How many runs from `from` on carry `mark`, spaces carrying every mark. */
  const reach = (mark: Mark, from: number) => {
    let at = from;
    while (at < merged.length && (blank(merged[at]) || marksOf(merged[at]!).includes(mark))) at += 1;
    return at - from;
  };
  /** Open marks, innermost last, with the delimiter each opened with. */
  const open: Array<{ readonly mark: Mark; readonly delimiter: string }> = [];
  let out = "";
  let pending = "";
  const closeFrom = (at: number) => {
    for (const { delimiter } of open.splice(at).reverse()) out += delimiter;
  };
  /** Marks given up until a run, where they could only show as stray `_`s. */
  const dropped = new Map<Mark, number>();
  /** Whether a mark carried from `index` on ends just before a letter, where `_` can't close. */
  const endsInWord = (mark: Mark, index: number) => {
    const after = index + reach(mark, index);
    const last = merged[after - 1]!;
    if ("text" in last && last.text.trimEnd() !== last.text) return false;
    const next = merged[after];
    return next !== undefined && wordy(sourceOf(next)[0]);
  };
  merged.forEach((run, index) => {
    if (blank(run)) {
      pending += (run as { text: string }).text;
      return;
    }
    const code = "text" in run && run.attributes["code"] === true;
    const text = "text" in run && !code ? run.text : "";
    const core = text.trim();
    const lead = text.slice(0, text.length - text.trimStart().length);
    const trail = text.slice(text.trimEnd().length);
    const want = marksOf(run).filter((mark) => (dropped.get(mark) ?? -1) < index);
    const stale = open.findIndex(({ mark }) => !want.includes(mark));
    if (stale !== -1) closeFrom(stale);
    const reopening = stale !== -1 && pending + lead === "";
    out += pending + lead;
    pending = trail;
    // The mark that lasts longer opens first, so it closes last.
    for (const mark of want.filter((each) => !open.some((entry) => entry.mark === each)).sort((a, b) => reach(b, index) - reach(a, index))) {
      // A mark that reopens right where `*`s closed takes `_`s, which Markdown can't run together
      // with them: `**a*b***_c_`, not `**a*b****c*`.
      const underscores = reopening && out.endsWith("*") && mark !== "strike";
      if (underscores && endsInWord(mark, index)) {
        dropped.set(mark, index + reach(mark, index) - 1);
        continue;
      }
      const delimiter = underscores ? MARKS[mark].replaceAll("*", "_") : MARKS[mark];
      out += delimiter;
      open.push({ mark, delimiter });
    }
    const markdown = !("text" in run) ? run.markdown : code ? words(run.text, run.attributes) : words(core, run.attributes);
    // `wow!` right before a link would make it an image (a `!` after `\\` is still live).
    if (markdown.startsWith("[") && /(?<!\\)(?:\\\\)*!$/.test(out)) out = `${out.slice(0, -1)}\\!`;
    out += markdown;
  });
  closeFrom(0);
  return out + pending;
}

/** Names people for mentions that carry only an id. */
type NameOf = (id: string) => string | undefined;

/** Markdown for an item that is not plain text; null for plain text. */
function item(segment: Segment, nameOf: NameOf): string | null {
  const type = str(segment.type);
  if (type === "" || type === "text") return null;
  const file = (title: unknown, href: unknown, what: string) => {
    const url = webUrl(href);
    const name = str(title).trim() || what;
    return url === null ? `_(${escape(name)}, open in ClickUp to view)_` : linkTo(escape(name), url);
  };
  switch (type) {
    case "tag":
      return `@${escape(str(segment.user?.username).trim() || nameOf(String(segment.user?.id ?? "")) || "someone")}`;
    case "user_mention":
      return `@${escape(nameOf(String(segment.user_mention?.id ?? "")) ?? "someone")}`;
    case "task_mention": {
      const id = str(segment.task_mention?.task_id).trim() || str(segment.text).trim();
      return /^[a-z0-9]+$/i.test(id) ? `[#${id}](${taskUrl(id)})` : escape(str(segment.text));
    }
    case "link_mention":
    case "bookmark":
    case "link_preview": {
      const url = webUrl(segment[type]?.url);
      return url === null ? escape(str(segment.text)) : autolink(url);
    }
    case "image": {
      // Shown as a picture; a private one is served by images.ts, as clickup.ts arranges.
      const url = webUrl(segment.image?.url);
      const name = str(segment.image?.title ?? segment.image?.name ?? segment.text).trim() || "image";
      return url === null ? file(name, null, "image") : `!${linkTo(escape(name), url)}`;
    }
    case "attachment":
      return file(segment.attachment?.title, segment.attachment?.url, "attachment");
    case "emoticon": {
      const points = str(segment.emoticon?.code)
        .split("-")
        .map((part) => Number.parseInt(part, 16))
        .filter((point) => Number.isInteger(point) && point > 0 && point <= 0x10ffff);
      // Escaped like any text: a code such as "5b" would otherwise write Markdown's `[`.
      return escape(points.length > 0 ? String.fromCodePoint(...points) : str(segment.text));
    }
    default:
      // Something newer than this mod: its words still show.
      return escape(str(segment.text));
  }
}

type Block =
  | { readonly kind: "plain" }
  | { readonly kind: "code"; readonly language: string }
  | { readonly kind: "list"; readonly style: "bullet" | "ordered" | "checked" | "unchecked"; readonly level: number }
  | { readonly kind: "quote" }
  | { readonly kind: "heading"; readonly level: number };

function blockOf(attributes: Attributes): Block {
  const code = attributes["code-block"];
  if (code !== undefined && code !== null && code !== false) {
    const language = typeof code === "string" ? code : str((code as Record<string, unknown>)["code-block"]);
    return { kind: "code", language: /^[\w+#.-]+$/.test(language) && language !== "plain" ? language : "" };
  }
  const list = str((attributes["list"] as Record<string, unknown> | undefined)?.["list"] ?? attributes["list"]);
  const level = Math.min(Math.max(Number(attributes["indent"]) || 0, 0), 8);
  // A toggle's children ("none", indented under it) show as its sub-items.
  if (list === "bullet" || list === "toggled" || list === "none") return { kind: "list", style: "bullet", level };
  if (list === "ordered" || list === "checked" || list === "unchecked") return { kind: "list", style: list, level };
  if (attributes["blockquote"] !== undefined && attributes["blockquote"] !== null && attributes["blockquote"] !== false) {
    return { kind: "quote" };
  }
  const heading = Number(attributes["header"]);
  if (Number.isInteger(heading) && heading >= 1 && heading <= 6) return { kind: "heading", level: heading };
  return { kind: "plain" };
}

interface Line {
  readonly markdown: string;
  readonly raw: string;
  readonly block: Block;
}

function linesOf(segments: ReadonlyArray<Segment>, nameOf: NameOf): Line[] {
  const lines: Line[] = [];
  let runs: Run[] = [];
  let raw = "";
  const close = (block: Block) => {
    lines.push({ markdown: inline(runs), raw, block });
    runs = [];
    raw = "";
  };
  for (const segment of segments) {
    if (segment === null || typeof segment !== "object") continue;
    const other = item(segment, nameOf);
    if (other !== null) {
      // ClickUp shows a link card or a video on a line of its own.
      const card = segment.type === "bookmark" || segment.type === "link_preview";
      if (card && runs.some((run) => !("text" in run) || run.text.trim() !== "")) close({ kind: "plain" });
      runs.push({ markdown: other });
      raw += str(segment.text);
      if (card) close({ kind: "plain" });
      continue;
    }
    const attributes = segment.attributes ?? {};
    const pieces = str(segment.text).split("\n");
    pieces.forEach((piece, index) => {
      if (piece.length > 0) {
        runs.push({ text: piece, attributes });
        raw += piece;
      }
      if (index < pieces.length - 1) close(blockOf(attributes));
    });
  }
  if (runs.length > 0 || raw.length > 0) close({ kind: "plain" });
  return lines;
}

/**
 * Paragraph lines join with a hard break, so each stays on its own line as in ClickUp. Empty
 * lines at its edges go, where a break would show as a stray `\`; "" if nothing is left.
 */
function paragraph(lines: ReadonlyArray<string>): string {
  const filled = lines.flatMap((line, index) => (line.trim() === "" ? [] : [index]));
  if (filled.length === 0) return "";
  return lines.slice(filled[0], filled.at(-1)! + 1).map(escapeLineStarts).join("\\\n");
}

function list(lines: ReadonlyArray<Line>): string {
  // Each level indents to where its parent item's text starts, as Markdown nests lists.
  const widths: number[] = [];
  const counters: number[] = [];
  return lines
    .map(({ markdown, block }) => {
      if (block.kind !== "list") return "";
      const level = Math.min(block.level, widths.length);
      widths.length = level + 1;
      counters.length = level + 1;
      const count = block.style === "ordered" ? (counters[level] ?? 0) + 1 : 0;
      counters[level] = count;
      const bullet = block.style === "checked" ? "- [x] " : block.style === "unchecked" ? "- [ ] " : "- ";
      const marker = block.style === "ordered" ? `${count}. ` : bullet;
      // A sub-item lines up with the text after `- `, not after a checkbox.
      widths[level] = block.style === "ordered" ? marker.length : 2;
      const lead = " ".repeat(widths.slice(0, level).reduce((sum, width) => sum + width, 0));
      return `${lead}${marker}${escapeLineStarts(markdown)}`;
    })
    .join("\n");
}

function render(lines: ReadonlyArray<Line>): string {
  const blocks: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const block = line.block;
    const empty = (each: Line) => each.markdown.trim() === "";
    let end = index + 1;
    // A paragraph ends at an empty line, a code block where its language changes; a heading is
    // one line. Lists and quotes run while they last.
    const continues = (next: Line) =>
      next.block.kind === block.kind &&
      block.kind !== "heading" &&
      (block.kind !== "plain" || !empty(next)) &&
      (block.kind !== "code" || (next.block as typeof block).language === block.language);
    if (!(block.kind === "plain" && empty(line))) {
      while (end < lines.length && continues(lines[end]!)) end += 1;
    }
    const group = lines.slice(index, end);
    index = end;
    const text = paragraph(group.map((each) => each.markdown));
    switch (block.kind) {
      case "plain":
        if (text !== "") blocks.push(text);
        break;
      case "code": {
        const code = group.map((each) => each.raw).join("\n");
        const ticks = fence(code, 3);
        blocks.push(`${ticks}${block.language}\n${code}\n${ticks}`);
        break;
      }
      case "list":
        blocks.push(list(group));
        break;
      case "quote":
        if (text !== "") blocks.push(`> ${text.replaceAll("\n", "\n> ")}`);
        break;
      case "heading":
        blocks.push(`${"#".repeat(block.level)} ${line.markdown.replace(/#+$/, "\\$&")}`);
        break;
    }
  }
  return blocks.join("\n\n");
}

/** Markdown for plain text, each line kept as it was. */
export function plainToMarkdown(text: string): string {
  return render(text.split("\n").map((line) => ({ markdown: escapeText(line), raw: line, block: { kind: "plain" } })));
}

/** Markdown for a ClickUp comment: its pieces where it has them, else its plain text. */
export function commentToMarkdown(segments: unknown, plain: string, nameOf: NameOf = () => undefined): string {
  if (!Array.isArray(segments) || segments.length === 0) return plainToMarkdown(plain);
  try {
    return render(linesOf(segments as ReadonlyArray<Segment>, nameOf));
  } catch {
    return plainToMarkdown(plain);
  }
}

// ---- links to change requests ---------------------------------------------------------------

/** The patterns T3 Code's Linear tracker reads pull requests by, and their tabs (`/files`). */
const PULL_REQUEST_URL =
  /^https:\/\/(?:github\.com\/([^/\s]+\/[^/\s]+)\/pull|gitlab\.com\/([^\s]+?)\/-\/merge_requests)\/(\d+)(?:\/[\w-]+)*\/?(?:[?#]\S*)?$/u;

interface PullRequestLink {
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

/** Pull and merge requests a comment links, in the order it names them, each once. */
export function pullRequestLinks(segments: unknown, plain: string): PullRequestLink[] {
  const urls: string[] = [];
  if (Array.isArray(segments)) {
    for (const segment of segments as ReadonlyArray<Segment>) {
      if (segment === null || typeof segment !== "object") continue;
      const type = str(segment.type);
      if (type === "link_mention" || type === "bookmark" || type === "link_preview") urls.push(str(segment[type]?.url));
      if (segment.attributes?.["link"] !== undefined) urls.push(str(segment.attributes["link"]));
    }
  }
  urls.push(...(plain.match(BARE_URLS) ?? []));
  const found = new Map<string, PullRequestLink>();
  for (const each of urls) {
    const url = trimUrl(each.trim());
    const match = url.length > 2000 ? null : PULL_REQUEST_URL.exec(url);
    if (match === null) continue;
    const repository = match[1] ?? match[2]!;
    const number = Number(match[3]);
    const home = match[1] !== undefined ? `https://github.com/${repository}/pull/${number}` : `https://gitlab.com/${repository}/-/merge_requests/${number}`;
    const key = home.toLowerCase();
    if (number > 0 && !found.has(key)) found.set(key, { repository, number, url: home });
  }
  return [...found.values()];
}

// ---- writing -------------------------------------------------------------------------------

const piece = (text: string, marks: Attributes = {}): Written => ({ text, attributes: { ...marks } });

/** Punctuation a backslash escapes. */
const ESCAPABLE = /[!-/:-@[-`{-~]/;
const ESCAPED = new RegExp(String.raw`\\(${ESCAPABLE.source})`, "g");

/**
 * A link's or image's address as Markdown writes it: in `<…>`, or bare with its parentheses
 * paired (one level deep) or escaped. images.ts reads image addresses by the same rule.
 */
export const DESTINATION = new RegExp(
  String.raw`<(?:\\.|[^<>\\\n])*>|(?!<)(?:\\${ESCAPABLE.source}|[^\s()\\]|\((?:\\${ESCAPABLE.source}|[^\s()\\])*\))+`,
);

/** The address a written destination means: brackets off, spaces encoded, escapes undone. */
export const unescapeDestination = (written: string) =>
  (written.startsWith("<") ? written.slice(1, -1).replaceAll(" ", "%20") : written).replace(ESCAPED, "$1");

/** `<address>`, a link Markdown shows as its address. */
const ANGLE_AT = /<([^\s<>]+)>/y;

/** `(address "title")` after a link's label. */
const LINK_TARGET = new RegExp(String.raw`^\(\s*(${DESTINATION.source})(?:\s+"[^"]*")?\s*\)`);

/** A run of `*`, `_` or `~~` in a line, and how many of its characters are still unpaired. */
interface Delimiters {
  readonly kind: "run";
  readonly char: string;
  readonly length: number;
  remaining: number;
  readonly opens: boolean;
  readonly closes: boolean;
}

type Item = { readonly kind: "text"; readonly text: string } | { readonly kind: "pieces"; readonly pieces: Written[] } | Delimiters;

/** ClickUp pieces for one line of Markdown text, with what Markdown marks in it. */
export function inlineToPieces(source: string, marks: Attributes = {}): Written[] {
  // Where a code search found no closer to the end, so it is never run again from there on.
  const noCode = new Map<number, number>();
  const runAt = (at: number, char: string) => {
    let end = at;
    while (source[end] === char) end += 1;
    return end - at;
  };
  /** Where code opened by `length` backticks at `at` closes, on a run just as long; -1 if none. */
  const codeEnd = (at: number, length: number) => {
    if ((noCode.get(length) ?? Infinity) <= at) return -1;
    for (let next = source.indexOf("`", at + length); next !== -1; ) {
      const run = runAt(next, "`");
      if (run === length) return next;
      next = source.indexOf("`", next + run);
    }
    noCode.set(length, at);
    return -1;
  };
  /** Each `[` with the `]` it pairs with, past escapes and code, found in one pass when first needed. */
  let brackets: Map<number, number> | undefined;
  const closingBracket = (from: number) => {
    if (brackets === undefined) {
      brackets = new Map();
      const opened: number[] = [];
      for (let at = 0; at < source.length; at += 1) {
        const char = source[at];
        if (char === "\\") at += 1;
        else if (char === "`") {
          const length = runAt(at, "`");
          const end = codeEnd(at, length);
          at = (end === -1 ? at : end) + length - 1;
        } else if (char === "[") opened.push(at + 1);
        else if (char === "]" && opened.length > 0) brackets.set(opened.pop()!, at);
      }
    }
    return brackets.get(from) ?? -1;
  };

  // The line as text, finished items (code, links) and runs of `*`, `_` or `~~`, which pair up
  // into marks below by Markdown's own rules.
  const items: Item[] = [];
  let buffer = "";
  const push = (item: Item) => {
    if (buffer.length > 0) items.push({ kind: "text", text: buffer });
    buffer = "";
    items.push(item);
  };
  let at = 0;
  while (at < source.length) {
    const char = source[at]!;
    if (char === "\\" && at + 1 < source.length && ESCAPABLE.test(source[at + 1]!)) {
      buffer += source[at + 1];
      at += 2;
      continue;
    }
    if (char === "`") {
      const length = runAt(at, "`");
      const end = codeEnd(at, length);
      if (end !== -1) {
        const code = source.slice(at + length, end);
        push({ kind: "pieces", pieces: [piece(spacedCode(code) ? code.slice(1, -1) : code, { code: true })] });
        at = end + length;
        continue;
      }
      buffer += "`".repeat(length);
      at += length;
      continue;
    }
    const bracket = char === "[" ? at : char === "!" && source[at + 1] === "[" ? at + 1 : -1;
    const labelEnd = bracket === -1 ? -1 : closingBracket(bracket + 1);
    const target = labelEnd === -1 ? null : LINK_TARGET.exec(source.slice(labelEnd + 1));
    const href = target === null ? null : webUrl(unescapeDestination(target[1]!));
    if (target !== null && href !== null) {
      const label = source.slice(bracket + 1, labelEnd);
      // An empty label shows the address, as it is: its `*`s are not emphasis.
      push({ kind: "pieces", pieces: label.length > 0 ? inlineToPieces(label, { link: href }) : [piece(href, { link: href })] });
      at = labelEnd + 1 + target[0].length;
      continue;
    }
    ANGLE_AT.lastIndex = at;
    const angle = char === "<" ? ANGLE_AT.exec(source) : null;
    if (angle !== null && webUrl(angle[1]) !== null) {
      push({ kind: "pieces", pieces: [piece(angle[1]!, { link: angle[1]! })] });
      at += angle[0].length;
      continue;
    }
    const url = char === "h" && marks["link"] === undefined ? bareUrlAt(source, at) : null;
    if (url !== null) {
      push({ kind: "pieces", pieces: [piece(url, { link: url })] });
      at += url.length;
      continue;
    }
    if (char === "*" || char === "_" || char === "~") {
      const length = runAt(at, char);
      // Strike is `~~` only: a lone `~` is a tilde, as T3 Code shows it.
      if (char !== "~" || length === 2) {
        const before = source[at - 1] ?? " ";
        const after = source[at + length] ?? " ";
        const space = (each: string) => each.trim() === "";
        const mark = (each: string) => PUNCTUATION.test(each);
        const left = !space(after) && (!mark(after) || space(before) || mark(before));
        const right = !space(before) && (!mark(before) || space(after) || mark(after));
        push({
          kind: "run",
          char,
          length,
          remaining: length,
          // `_` inside a word is a letter.
          opens: char === "_" ? left && (!right || mark(before)) : left,
          closes: char === "_" ? right && (!left || mark(after)) : right,
        });
        at += length;
        continue;
      }
      buffer += char.repeat(length);
      at += length;
      continue;
    }
    buffer += char;
    at += 1;
  }
  if (buffer.length > 0) items.push({ kind: "text", text: buffer });

  // Pair runs as CommonMark does: each closer takes the nearest opener of its kind, `**` before
  // `*`. Runs still able to pair are linked, so dropping one costs nothing.
  const runs = items.flatMap((item, index) => (item.kind === "run" ? [index] : []));
  const previous = runs.map((_, index) => index - 1);
  const next = runs.map((_, index) => index + 1);
  const drop = (run: number) => {
    if (previous[run]! >= 0) next[previous[run]!] = next[run]!;
    if (next[run]! < runs.length) previous[next[run]!] = previous[run]!;
  };
  const delimiters = (run: number) => items[runs[run]!] as Delimiters;
  const spans: Array<readonly [number, number, string]> = [];
  /** Per kind of closer, the run below which a search already found no opener. */
  const floor = new Map<string, number>();
  for (let closer = 0; closer < runs.length; closer = next[closer]!) {
    const close = delimiters(closer);
    if (!close.closes) continue;
    const kind = `${close.char}${close.opens}${close.length % 3}`;
    while (close.remaining > 0) {
      const bottom = floor.get(kind) ?? 0;
      let opener = previous[closer]!;
      for (; opener >= bottom; opener = previous[opener]!) {
        const open = delimiters(opener);
        if (!open.opens || open.char !== close.char) continue;
        // `~~` pairs only with `~~`; and the rule of three: `*a**` is no pair when either could do both.
        if (close.char === "~" ? open.remaining !== close.remaining : (open.closes || close.opens) && (open.length + close.length) % 3 === 0 && (open.length % 3 !== 0 || close.length % 3 !== 0)) continue;
        break;
      }
      if (opener < bottom) {
        floor.set(kind, closer);
        break;
      }
      const open = delimiters(opener);
      const use = close.char === "~" ? 2 : open.remaining >= 2 && close.remaining >= 2 ? 2 : 1;
      spans.push([runs[opener]!, runs[closer]!, close.char === "~" ? "strike" : use === 2 ? "bold" : "italic"]);
      open.remaining -= use;
      close.remaining -= use;
      // Runs between them can no longer pair.
      next[opener] = closer;
      previous[closer] = opener;
      if (open.remaining === 0) drop(opener);
    }
    if (close.remaining === 0 || !close.opens) drop(closer);
  }

  // Each item takes the marks of the spans around it.
  const depth = new Map<string, number[]>();
  for (const [from, to, mark] of spans) {
    const counts = depth.get(mark) ?? depth.set(mark, new Array<number>(items.length + 1).fill(0)).get(mark)!;
    counts[from + 1]! += 1;
    counts[to]! -= 1;
  }
  const running = new Map<string, number>();
  const out: Written[] = [];
  const add = (text: string, attributes: Attributes) => {
    const last = out.at(-1);
    if (last !== undefined && JSON.stringify(last.attributes) === JSON.stringify(attributes)) {
      out[out.length - 1] = { text: last.text + text, attributes };
    } else if (text.length > 0) out.push({ text, attributes });
  };
  items.forEach((item, index) => {
    for (const [mark, counts] of depth) running.set(mark, (running.get(mark) ?? 0) + counts[index]!);
    const around: Record<string, unknown> = { ...marks };
    for (const [mark, count] of running) if (count > 0) around[mark] = true;
    if (item.kind === "text") add(item.text, around);
    else if (item.kind === "run") add(item.char.repeat(item.remaining), around);
    else for (const each of item.pieces) add(each.text, { ...around, ...each.attributes });
  });
  return out;
}

const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(?:\[([ xX])\]\s+)?(.*)$/;
/** A fence, at any indent: under a list item it is indented to the item's text. */
const FENCE = /^( *)(`{3,}|~{3,})\s*([\w+#.-]*)[^`]*$/;

/** A line's text without a hard break's marker (a lone `\` or spaces at its end), which is Markdown's. */
function unbreak(line: string): string {
  const text = line.trimEnd();
  let slashes = 0;
  while (text[text.length - 1 - slashes] === "\\") slashes += 1;
  return slashes % 2 === 1 ? text.slice(0, -1) : text;
}

/** A heading's words, without the `#`s that may close it. */
function headingText(text: string): string {
  const trimmed = text.trimEnd();
  let end = trimmed.length;
  while (end > 0 && trimmed[end - 1] === "#") end -= 1;
  return end < trimmed.length && (end === 0 || /\s/.test(trimmed[end - 1]!)) ? trimmed.slice(0, end).trimEnd() : trimmed;
}

/** ClickUp's comment pieces for Markdown, using only formatting ClickUp itself writes. */
export function markdownToComment(markdown: string): Written[] {
  const out: Written[] = [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let last: "plain" | "list" | "quote" | "code" | null = null;
  let gap = false;
  /** Where the text of each open list item starts, outermost first. */
  const open: number[] = [];
  const end = (marks: Attributes = {}) => out.push(piece("\n", marks));
  /** A blank line between two paragraphs, quotes or code blocks stays an empty line, so they stay apart. */
  const begin = (kind: NonNullable<typeof last>) => {
    if (gap && last === kind && kind !== "list") end();
    gap = false;
    last = kind;
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const fence = FENCE.exec(line);
    if (fence !== null) {
      const [, indent = "", marker = "", language = ""] = fence;
      // It closes on a run of its own character at least as long, indented at most 3 more.
      const closing = new RegExp(`^ {0,${indent.length + 3}}${marker[0]}{${marker.length},}\\s*$`);
      const inside = new RegExp(`^ {0,${indent.length}}`);
      open.length = 0;
      begin("code");
      for (index += 1; index < lines.length && !closing.test(lines[index]!); index += 1) {
        const code = lines[index]!.replace(inside, "");
        if (code.length > 0) out.push(piece(code));
        end({ "code-block": { "code-block": language || "plain" } });
      }
      continue;
    }
    if (line.trim() === "") {
      gap = last !== null;
      continue;
    }
    const listItem = LIST_ITEM.exec(line);
    const quote = /^\s{0,3}>\s?(.*)$/.exec(line);
    const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line);
    if (listItem === null) open.length = 0;
    begin(listItem !== null ? "list" : quote !== null ? "quote" : "plain");
    if (listItem !== null) {
      const [, spaces = "", marker = "", after = "", box, content = ""] = listItem;
      // An item nests under the open item whose text it reaches, however many spaces that is.
      const column = spaces.replace(/\t/g, "    ").length;
      while (open.length > 0 && column < open.at(-1)!) open.pop();
      const level = Math.min(open.length, 8);
      // Its text starts after the spaces, or one space in when there are enough to be code.
      const width = after.replace(/\t/g, "    ").length;
      open.push(column + marker.length + (width <= 4 ? width : 1));
      const style = box !== undefined ? (box === " " ? "unchecked" : "checked") : /\d/.test(marker) ? "ordered" : "bullet";
      out.push(...inlineToPieces(unbreak(content)));
      end({ list: { list: style }, ...(level > 0 ? { indent: level } : {}) });
    } else if (quote !== null) {
      out.push(...inlineToPieces(unbreak(quote[1]!)));
      end({ blockquote: {} });
    } else if (heading !== null) {
      // ClickUp documents no headings for comments, so a heading is a bold line.
      out.push(...inlineToPieces(headingText(heading[1]!), { bold: true }));
      end();
    } else {
      out.push(...inlineToPieces(unbreak(line)));
      end();
    }
  }
  return out.length > 0 ? out : [piece(markdown)];
}
