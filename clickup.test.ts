// node --test   (no network: fetch is faked; no T3 Code data is touched)
// Many cases are adapted from svetch's pingdotgg/t3code#41482 (MIT, see NOTICE.md).
import assert from "node:assert/strict";
import test from "node:test";
import { createTracker } from "./clickup.ts";
import type { Effect, IssueTrackerErrorFields, StandaloneIssueTracker } from "./contract.ts";
import { isServerEntry, patchSource, registryDrivers } from "./server-hook.ts";

// A minimal stand-in for the parts of Effect the mod uses.
class Eff<A> implements Effect<A> {
  readonly run: () => Promise<A>;
  constructor(run: () => Promise<A>) {
    this.run = run;
  }
  *[Symbol.iterator](): Generator<unknown, A, unknown> {
    return (yield this) as A;
  }
}
class IssueTrackerError extends Error {
  constructor(fields: IssueTrackerErrorFields) {
    super(fields.detail);
    Object.assign(this, fields);
  }
  *[Symbol.iterator](): Generator<unknown, never, unknown> {
    return (yield new Eff(() => Promise.reject(this))) as never;
  }
}
const gen = <A>(fn: () => Generator<unknown, A, unknown>) =>
  new Eff<A>(async () => {
    const iterator = fn();
    let step = iterator.next();
    while (!step.done) {
      let value;
      try {
        value = await (step.value as Eff<unknown>).run();
      } catch (error) {
        step = iterator.throw(error);
        continue;
      }
      step = iterator.next(value);
    }
    return step.value;
  });
const callback = <A>(register: (resume: (effect: Effect<A>) => void, signal: AbortSignal) => void) =>
  new Eff<A>(
    () =>
      new Promise((resolve, reject) =>
        register((eff) => (eff as Eff<A>).run().then(resolve, reject), new AbortController().signal),
      ),
  );
/** The tracker as these fakes run it: each method's Effect is an `Eff`. */
type Ran<T> = { [K in keyof T]: T[K] extends (input: infer I) => Effect<infer A> ? (input: I) => Eff<A> : T[K] };
type Failure = IssueTrackerError & IssueTrackerErrorFields;
type Json = Record<string, any>;

const user = (id: number, username: string) => ({ id, username, email: `${username}@x.test` });
const ANA = user(1, "ana");
const BEN = user(2, "ben");
const TODO = { status: "to do", type: "open", orderindex: 0 };
const DONE = { status: "complete", type: "done", orderindex: 2 };
const LIST = { id: "900", name: "Sprint", space: { id: "77" }, statuses: [DONE, TODO] };
const task = (id: string, extra: Json = {}) => ({
  id,
  name: `Task ${id}`,
  url: `https://app.clickup.com/t/${id}`,
  status: TODO,
  date_created: "1782864000000",
  date_updated: "1782950400000",
  creator: ANA,
  assignees: [BEN],
  tags: [{ name: "bug" }],
  list: { id: "900" },
  ...extra,
});

interface Call {
  method: string;
  path: string;
  url: URL;
  body: Json;
  init: RequestInit & { headers: Record<string, string> };
}
type Routes = Record<string, (request: { url: URL; body: Json }) => unknown>;

let tokens = 0;
/** Each has a token of its own, so no test reads what another cached. */
async function tracker(routes: Routes, stored: string | null = `pk_test${++tokens}`) {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: URL, init: Call["init"]) => {
    const path = url.pathname.replace("/api/v2", "");
    const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ method: init.method!, path, url, body, init });
    const answer = routes[`${init.method} ${path}`]?.({ url, body });
    if (answer instanceof Response) return answer;
    return new Response(JSON.stringify(answer ?? { err: "no route" }), { status: answer === undefined ? 404 : 200 });
  }) as typeof fetch;
  const credentials = {
    get: () =>
      gen(function* () {
        return stored === null
          ? ({ _tag: "None" } as const)
          : ({ _tag: "Some", value: { token: stored, fields: {} } } as const);
      }),
  };
  const IssueTrackerHost = gen(function* () {
    return { credentials };
  });
  const made = createTracker({ gen, callback, IssueTrackerHost, IssueTrackerError }) as Eff<StandaloneIssueTracker>;
  const api = (await made.run()) as unknown as Ran<StandaloneIssueTracker>;
  return { api, calls, writes: () => calls.filter((call) => call.method !== "GET") };
}
const at = { cwd: "/w", host: "app.clickup.com", scope: "900" };
const listing = { ...at, state: "open", involvement: "all", sort: "updated", limit: 50 } as const;

// Trimmed from the minified server of nightly 2026-12-07: the chunk that defines the registry.
const REGISTRY = [
  'import{kc as B,Ps as Ze}from"./Schema-DAVDytEh.mjs";import{n as aa}from"./IssueTrackerHost-BDAGvd2J.mjs";',
  "const Ls=B(function*(){return aa.of({credentials:{get:t=>x(t).pipe(T(e=>new ia({tracker:t,operation:`readCredential`})))}})});",
  "var IssueTrackerRegistry=class extends E()(`t3/issue/IssueTrackerRegistry`){};",
  "const zs=/* @__PURE__ */ new Map([[Ni.make(`linear`),()=>import(`./driver-a.mjs`)],[Ni.make(`jira`),()=>import(`./driver-b.mjs`)]]),",
  "Bs=B(function*(){let e=yield*ei,t=[...zs.keys()]});",
].join("");

test("adds ClickUp to the registry's driver map, or leaves a build it doesn't know alone", () => {
  const patched = patchSource(REGISTRY)!;
  assert.ok(
    patched.includes(
      "import(`./driver-b.mjs`)],...(globalThis.__t3ClickUpDrivers?.({ gen: B, effect: __t3ClickUpEffect, IssueTrackerHost: aa, IssueTrackerError: ia }) ?? [])])",
    ),
  );
  assert.ok(patched.endsWith('\nimport * as __t3ClickUpEffect from "./Schema-DAVDytEh.mjs";\n'));
  assert.equal(patchSource(patched), null);
  assert.equal(patchSource(REGISTRY.replace("operation:`readCredential`", "operation:`read`")), null);
  assert.equal(patchSource(`${REGISTRY}const y=new Map([[Ni.make(\`x\`),()=>import(\`./x.mjs\`)]]);`), null);
});

test("registers ClickUp only with the values it expects, and never throws", () => {
  const gen = function gen() {};
  const callback = function callback() {};
  class IssueTrackerError {}
  const scope = { gen, effect: { gen, callback }, IssueTrackerHost: {}, IssueTrackerError };
  assert.deepEqual(registryDrivers(scope, () => "make").map(([kind]) => kind), ["clickup"]);
  const error = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(registryDrivers({ ...scope, effect: { gen } }, () => "make"), []);
    assert.deepEqual(registryDrivers(scope, () => { throw new Error("boom"); }), []);
  } finally {
    console.error = error;
  }
});

test("recognises only the packaged server", () => {
  assert.equal(isServerEntry("C:\\x\\resources\\server.asar\\apps\\server\\dist\\bin.mjs"), true);
  assert.equal(isServerEntry("/Applications/T3 Code (Nightly).app/Contents/Resources/app.asar/apps/server/dist/bin.mjs"), true);
  assert.equal(isServerEntry("/opt/T3 Code (Nightly)/resources/app.asar/apps/server/dist/bin.mjs"), true);
  assert.equal(isServerEntry("/home/x/.t3/runtime/versions/1/apps/server/dist/bin.mjs"), false);
  assert.equal(isServerEntry("/opt/x/resources/app.asar/apps/desktop/dist/bin.mjs"), false);
  assert.equal(isServerEntry("C:\\x\\cli.mjs"), false);
  assert.equal(isServerEntry(undefined), false);
});

test("probe names every list by where it sits, with the bare token and no redirects", async () => {
  const { api, calls } = await tracker({
    "GET /user": () => ({ user: ANA }),
    "GET /team": () => ({ teams: [{ id: "9", name: "Acme" }] }),
    "GET /team/9/space": () => ({ spaces: [{ id: "77", name: " Product " }] }),
    "GET /space/77/folder": () => ({
      folders: [
        {
          id: "5",
          name: "Web",
          lists: [
            { id: "900", name: "Sprint" },
            { id: "899", name: "Sprint 1" },
          ],
        },
      ],
    }),
    "GET /space/77/list": () => ({ lists: [{ id: "901", name: "Inbox" }] }),
  });
  const probe = await api.probeCredential({ token: "pk_probe", fields: {} }).run();
  // With only one space, its name tells nothing apart, so it is left out.
  assert.deepEqual(probe, {
    account: "ana",
    workspace: "Acme",
    scopes: [
      { key: "901", name: "Inbox" },
      { key: "900", name: "Web / Sprint" },
      { key: "899", name: "Web / Sprint 1" },
      { key: "task", name: "Any task opened by its link" },
    ],
  });
  for (const call of calls) {
    assert.equal(call.init.headers.authorization, "pk_probe");
    assert.equal(call.init.redirect, "error");
    assert.equal(call.url.host, "api.clickup.com");
  }
});

test("maps refusals to T3 Code's reasons without leaking ClickUp's text", async () => {
  const answer = (status: number, body: Json, headers?: Record<string, string>) => () => new Response(JSON.stringify(body), { status, headers });
  const reasonOf = async (response: () => Response): Promise<Failure> => {
    const { api } = await tracker({ "GET /user": response });
    return api.getViewer(at).run().then(() => assert.fail(), (error) => error);
  };
  assert.equal((await reasonOf(answer(401, { err: "secret", ECODE: "OAUTH_025" }))).reason, "unauthenticated");
  const hidden = await reasonOf(answer(401, { err: "secret", ECODE: "OAUTH_027" }));
  assert.equal(hidden.reason, "not-found");
  assert.doesNotMatch(hidden.detail, /secret/);
  const limited = await reasonOf(answer(429, {}, { "x-ratelimit-reset": "4102444800" }));
  assert.equal(limited.reason, "rate-limited");
  assert.equal(limited.retryAt, 4102444800000);
  const none = await tracker({}, null);
  assert.equal(((await none.api.getViewer(at).run().catch((error: unknown) => error)) as Failure).reason, "unauthenticated");
});

test("pages a list once each, even when an update reorders it", async () => {
  let reads = 0;
  const { api } = await tracker({
    "GET /list/900/task": () => {
      reads += 1;
      return {
        tasks: [
          task("a", { date_updated: "1782950400003" }),
          task("b", { date_updated: reads === 1 ? "1782950400002" : "1782950400009" }),
          task("c", { date_updated: "1782950400001" }),
          task("d", { status: DONE }),
        ],
        last_page: true,
      };
    },
  });
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.listIssues({ ...listing, limit: 1, cursor }).run();
    keys.push(...page.items.map((item) => item.key));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  assert.deepEqual(keys, ["a", "b", "c"]);
});

test("narrows assigned-to-me by id and asks for closed tasks by status", async () => {
  const { api, calls } = await tracker({
    "GET /user": () => ({ user: BEN }),
    "GET /list/900": () => LIST,
    "GET /list/900/task": () => ({ tasks: [task("a"), task("b", { assignees: [ANA] })], last_page: true }),
  });
  const mine = await api.listIssues({ ...listing, involvement: "assigned", viewer: "ben" }).run();
  assert.deepEqual(mine.items.map((item) => item.key), ["a"]);
  assert.deepEqual(calls.at(-1)!.url.searchParams.getAll("assignees[]"), ["2"]);
  await api.listIssues({ ...listing, state: "closed" }).run();
  assert.deepEqual(calls.at(-1)!.url.searchParams.getAll("statuses[]"), ["complete"]);
});

test("reads a task with its workflow and comments, oldest first", async () => {
  const comments = Array.from({ length: 25 }, (_, i) => ({
    id: `c${25 - i}`,
    comment_text: "hi",
    user: ANA,
    date: String(1782950400025 - i),
  }));
  const { api } = await tracker({
    "GET /task/abc": () => task("abc", { markdown_description: "**body**", permission_level: "comment" }),
    "GET /task/abc/comment": () => ({ comments }),
    "GET /list/900": () => LIST,
    "GET /user": () => ({ user: ANA }),
  });
  const issue = await api.getIssue({ ...at, key: "CU-abc" }).run();
  assert.equal(issue.body, "**body**");
  assert.deepEqual(issue.states.map((state) => state.name), ["to do", "complete"]);
  assert.equal(issue.comments[0].id, "c1");
  assert.equal(issue.commentsCursor, "1782950400001:c1");
  assert.deepEqual([issue.viewerPermissions.comment, issue.viewerPermissions.edit], [true, false]);
});

test("gives a link the same scope every time, and leaves other links alone", async () => {
  const { api } = await tracker({ "GET /task/lnk1": () => task("lnk1") });
  const parse = (url: string) => api.parseIssueUrl(new URL(url));
  const first = parse("https://app.clickup.com/t/lnk1");
  await api.getIssueLink({ ...at, scope: "task", key: "lnk1" }).run();
  assert.deepEqual(parse("https://app.clickup.com/123/t/lnk1"), first);
  assert.equal(first!.scope, "task");
  assert.equal(parse("https://app.clickup.com/t/9015/DEV-12"), null);
  assert.equal(parse("https://evil.test/t/lnk1"), null);
  assert.equal(parse("http://app.clickup.com/t/lnk1"), null);
});

test("a task opened by link can be read and changed, but not labelled or created", async () => {
  const link = { ...at, scope: "task" };
  const { api, writes } = await tracker({
    "GET /task/abc": () => task("abc", { list: { id: "901" } }),
    "GET /task/abc/comment": () => ({ comments: [] }),
    "GET /list/901": () => ({ ...LIST, id: "901" }),
    "GET /user": () => ({ user: ANA }),
    "GET /team": () => ({ teams: [{ id: "9", name: "Acme", members: [{ user: ANA }] }] }),
    "PUT /task/abc": () => ({}),
  });
  const { viewerPermissions } = await api.getIssue({ ...link, key: "abc" }).run();
  assert.deepEqual([viewerPermissions.setState, viewerPermissions.labels], [true, false]);
  await api.setState({ ...link, key: "abc", state: "complete" }).run();
  assert.equal(writes().length, 1);
  assert.deepEqual(await api.listIssues({ ...listing, scope: "task" }).run(), { items: [], nextCursor: null });
  const candidates = await api.listCandidates(link).run();
  assert.deepEqual([candidates.labels, candidates.assignees.map((person) => person.id)], [[], ["1"]]);
  await assert.rejects(api.create({ ...link, title: "x", body: "", labels: [], assignees: [] }).run(), /needs a ClickUp list/);
});

test("a task looked up in a list it is not in is read-only and cannot be linked there", async () => {
  const { api } = await tracker({
    "GET /task/abc": () => task("abc", { list: { id: "901" } }),
    "GET /task/abc/comment": () => ({ comments: [] }),
    "GET /user": () => ({ user: ANA }),
  });
  const { viewerPermissions } = await api.getIssue({ ...at, key: "abc" }).run();
  assert.ok(Object.values(viewerPermissions).every((granted) => !granted));
  await assert.rejects(api.getIssueLink({ ...at, key: "abc" }).run(), /Use the task's link/);
  await assert.rejects(api.getIssueLink({ ...at, key: "DEV-7" }).run(), /Custom task ids/);
});

test("people who share a name are never swapped or dropped", async () => {
  const alex = (id: number) => ({ id, username: "Alex", email: `alex${id}@x.test` });
  const routes: Routes = {
    "GET /task/abc": () => task("abc", { assignees: [alex(1), alex(2)] }),
    "GET /task/one": () => task("one", { assignees: [alex(1)] }),
    "GET /task/one/comment": () => ({ comments: [] }),
    "GET /task/abc/comment": () => ({ comments: [] }),
    "GET /list/900": () => LIST,
    "GET /list/900/member": () => ({ members: [alex(1), alex(2), alex(3)] }),
    "GET /team": () => ({ teams: [] }),
    "GET /user": () => ({ user: ANA }),
    "PUT /task/abc": () => ({}),
    "PUT /task/one": () => ({}),
  };
  const added = await tracker(routes);
  await added.api.update({ ...at, key: "abc", assignees: ["Alex", "Alex", "3"] }).run();
  assert.deepEqual(added.writes()[0].body.assignees, { add: [3], rem: [] });
  await added.api.update({ ...at, key: "one", assignees: ["Alex", "2"] }).run();
  assert.deepEqual(added.writes()[1].body.assignees, { add: [2], rem: [] });
  // Each has a login of their own, which the update understands again.
  const shown = await added.api.getIssue({ ...at, key: "abc" }).run();
  assert.deepEqual(shown.assignees.map((person) => person.login), ["alex1@x.test", "alex2@x.test"]);
  await added.api.update({ ...at, key: "abc", assignees: ["alex2@x.test"] }).run();
  assert.deepEqual(added.writes()[2].body.assignees, { add: [], rem: [1] });
  const create = added.api.create({ ...at, title: "x", body: "", labels: [], assignees: ["Alex"] });
  await assert.rejects(create.run(), /More than one person/);
  assert.equal(added.writes().length, 3);
});

test("reads on past pages the filters empty, a few at a time", async () => {
  const pages: number[] = [];
  const { api } = await tracker({
    "GET /list/900/task": ({ url }) => {
      const page = Number(url.searchParams.get("page"));
      pages.push(page);
      const full = Array.from({ length: 100 }, (_, i) => task(`p${page}x${i}`, { status: DONE }));
      return { tasks: page === 2 ? [task("hit")] : full, last_page: false };
    },
  });
  const found = await api.listIssues(listing).run();
  assert.deepEqual(found.items.map((item) => item.key), ["hit"]);
  assert.deepEqual([pages, found.nextCursor], [[0, 1, 2], "3:"]);
  const empty = await api.listIssues({ ...listing, cursor: "3:" }).run();
  assert.deepEqual([empty.items, empty.nextCursor, pages.length], [[], "8:", 8]);
});

test("keeps a label the space no longer has", async () => {
  const { api, writes } = await tracker({
    "GET /task/abc": () => task("abc", { tags: [{ name: "old" }] }),
    "GET /list/900": () => LIST,
    "GET /space/77/tag": () => ({ tags: [{ name: "bug" }] }),
    "POST /task/abc/tag/bug": () => ({}),
  });
  await api.update({ ...at, key: "abc", labels: ["old", "bug"] }).run();
  assert.deepEqual(writes().map((call) => `${call.method} ${call.path}`), ["POST /task/abc/tag/bug"]);
});

test("a tag named like a path step is never sent where it would reach the task itself", async () => {
  const { api, writes } = await tracker({
    "GET /task/abc": () => task("abc", { tags: [{ name: ".." }, { name: "." }] }),
    "GET /list/900": () => LIST,
  });
  await assert.rejects(api.update({ ...at, key: "abc", labels: [] }).run());
  assert.deepEqual(writes(), []);
});

test("survives untidy data without sending T3 Code a blank", async () => {
  const { api } = await tracker({
    "GET /list/900/task": () => ({
      tasks: [
        task("a", {
          name: "  ", status: null, creator: { id: 5, username: null, email: null }, assignees: [null, { id: 6, username: " " }],
          tags: [{ name: " " }, null, { name: " x " }], date_updated: null, url: "", custom_id: " ",
        }),
      ],
      last_page: true,
    }),
  });
  const [item] = (await api.listIssues(listing).run()).items;
  assert.deepEqual(
    [item!.title, item!.state.name, item!.author!.login, item!.assignees[0]!.login, item!.labels, item!.url, item!.displayKey],
    ["#a", "Unknown", "5", "6", [{ name: "x", color: null }], "https://app.clickup.com/t/a", "#a"],
  );
});

test("finds lists once for callers together, and waits out one rate limit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  let refused = false;
  const { api, calls } = await tracker({
    "GET /user": () => ({ user: ANA }),
    "GET /team": () => ({ teams: [{ id: "9", name: "Acme" }] }),
    "GET /team/9/space": () => {
      if (refused) return { spaces: [] };
      refused = true;
      return new Response("{}", { status: 429, headers: { "x-ratelimit-reset": "1800000020" } });
    },
  });
  const probe = () => api.probeCredential({ token: "pk_once", fields: {} }).run();
  const both = Promise.all([probe(), probe()]);
  for (let i = 0; i < 40; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(1_000);
  }
  const [first, second] = await both;
  assert.deepEqual(first, second);
  assert.equal(calls.filter((call) => call.path === "/team").length, 1);
  assert.equal(calls.filter((call) => call.path === "/team/9/space").length, 2);
});

test("says a change may have been made when ClickUp does not answer it", async () => {
  const { api } = await tracker({ "GET /task/abc": () => task("abc") });
  const answering = globalThis.fetch;
  globalThis.fetch = (url, init) => (init?.method === "GET" ? answering(url, init) : Promise.reject(new Error("down")));
  await assert.rejects(api.comment({ ...at, key: "abc", body: "x" }).run(), /may or may not/);
});

test("pages comments without repeating the cursor's own, and clears a description", async () => {
  const { api, writes } = await tracker({
    "GET /task/abc": () => task("abc"),
    "PUT /task/abc": () => ({}),
    "GET /task/abc/comment": () => ({
      comments: [
        { id: 2, comment_text: "b", user: ANA, date: "200" },
        { id: 1, comment_text: "a", user: null, date: "100" },
      ],
    }),
  });
  const page = await api.getComments({ ...at, key: "abc", cursor: "200:2" }).run();
  assert.deepEqual([page.comments.map((entry) => entry.id), page.nextCursor], [["1"], null]);
  await api.update({ ...at, key: "abc", body: "" }).run();
  assert.deepEqual(writes()[0].body, { description: " " });
});

test("refuses every write to a task outside the list, and allows a second location", async () => {
  const outside = await tracker({ "GET /task/abc": () => task("abc", { list: { id: "901" } }) });
  for (const write of [
    outside.api.comment({ ...at, key: "abc", body: "x" }),
    outside.api.update({ ...at, key: "abc", title: "x" }),
    outside.api.setState({ ...at, key: "abc", state: "complete" }),
  ]) {
    await assert.rejects(write.run(), /not in the ClickUp list/);
  }
  assert.deepEqual(outside.writes(), []);
  const second = await tracker({
    "GET /task/abc": () => task("abc", { list: { id: "901" }, locations: [{ id: "900" }] }),
    "POST /task/abc/comment": () => ({}),
  });
  await second.api.comment({ ...at, key: "abc", body: "x" }).run();
  assert.equal(second.writes().length, 1);
  assert.deepEqual(second.writes()[0].body, {
    comment: [
      { text: "x", attributes: {} },
      { text: "\n", attributes: {} },
    ],
    notify_all: false,
  });
});

test("writes a comment with ClickUp's formatting, and as plain words if ClickUp refuses it", async () => {
  const sent: unknown[] = [];
  const { api } = await tracker({
    "GET /task/abc": () => task("abc"),
    "POST /task/abc/comment": (call) => {
      sent.push(call.body);
      return sent.length === 1 ? new Response("{}", { status: 400 }) : {};
    },
  });
  await api.comment({ ...at, key: "abc", body: "**Done**, see `x`" }).run();
  assert.deepEqual(sent, [
    {
      comment: [
        { text: "Done", attributes: { bold: true } },
        { text: ", see ", attributes: {} },
        { text: "x", attributes: { code: true } },
        { text: "\n", attributes: {} },
      ],
      notify_all: false,
    },
    { comment_text: "**Done**, see `x`", notify_all: false },
  ]);
});

test("reads comments as Markdown with links, and an event for each linked pull request", async () => {
  const { api } = await tracker({
    "GET /task/abc": () => task("abc", { status: { status: "complete", type: "closed" }, date_done: "300" }),
    "GET /list/900": () => LIST,
    "GET /user": () => ({ user: ANA }),
    "GET /task/abc/comment": () => ({
      comments: [
        {
          id: 7,
          user: BEN,
          date: "200",
          comment_text: "Done: https://github.com/acme/web/pull/12",
          comment: [
            { text: "Done", attributes: { bold: true } },
            { text: ": " },
            { type: "link_mention", text: "", link_mention: { url: "https://github.com/acme/web/pull/12" } },
            { text: "\n" },
            { text: "a" },
            { text: "\n", attributes: { list: { list: "checked" } } },
            { type: "tag", text: "@Ana", user: { id: 1, username: "Ana" } },
            { text: "\n" },
          ],
        },
      ],
    }),
  });
  const detail = await api.getIssue({ ...at, key: "abc" }).run();
  assert.equal(detail.comments[0]!.body, "**Done**: <https://github.com/acme/web/pull/12>\n\n- [x] a\n\n@Ana");
  assert.equal(detail.comments[0]!.url, "https://app.clickup.com/t/abc?comment=7");
  assert.deepEqual(
    detail.events.map((event) => [event.kind, event.detail, event.actor?.login ?? null, event.reference?.url ?? null]),
    [
      ["referenced", "acme/web#12", "ben", "https://github.com/acme/web/pull/12"],
    ],
  );
});

test("updates assignees and tags as differences, checking everything first", async () => {
  const routes: Routes = {
    "GET /task/abc": () => task("abc"),
    "GET /list/900": () => LIST,
    "GET /list/900/member": () => ({ members: [ANA, BEN] }),
    "GET /team": () => ({ teams: [] }),
    "GET /space/77/tag": () => ({ tags: [{ name: "bug" }, { name: "Feature" }] }),
    "PUT /task/abc": () => ({}),
    "POST /task/abc/tag/Feature": () => ({}),
    "DELETE /task/abc/tag/bug": () => ({}),
  };
  const good = await tracker(routes);
  await good.api.update({ ...at, key: "abc", labels: ["feature"], assignees: ["ana"] }).run();
  assert.deepEqual(good.writes().find((call) => call.method === "PUT")!.body, { assignees: { add: [1], rem: [2] } });
  assert.deepEqual(good.writes().map((call) => `${call.method} ${call.path}`).toSorted(), [
    "DELETE /task/abc/tag/bug",
    "POST /task/abc/tag/Feature",
    "PUT /task/abc",
  ]);
  const bad = await tracker(routes);
  await assert.rejects(bad.api.update({ ...at, key: "abc", title: "n", labels: ["nope"] }).run());
  assert.deepEqual(bad.writes(), []);
});

test("creates in the list and moves only to a status the list has", async () => {
  const { api, writes } = await tracker({
    "GET /list/900": () => LIST,
    "GET /list/900/member": () => ({ members: [BEN] }),
    "GET /team": () => ({ teams: [] }),
    "GET /task/abc": () => task("abc"),
    "POST /list/900/task": () => task("new1", { custom_id: "DEV-7" }),
    "PUT /task/abc": () => ({}),
  });
  const created = await api.create({ ...at, title: "T", body: "B", labels: [], assignees: ["ben"] }).run();
  assert.deepEqual(created, { key: "new1", displayKey: "DEV-7", url: "https://app.clickup.com/t/new1" });
  assert.deepEqual(writes()[0].body, { name: "T", markdown_content: "B", tags: [], assignees: [2] });
  await assert.rejects(api.setState({ ...at, key: "abc", state: "Shipped" }).run());
  await api.setState({ ...at, key: "abc", state: "Complete" }).run();
  assert.deepEqual(writes().at(-1)!.body, { status: "complete" });
});

test("searches every word in names, ids and descriptions, reading on past pages without a match", async () => {
  const pages: number[] = [];
  const { api } = await tracker({
    "GET /list/900/task": ({ url }) => {
      const page = Number(url.searchParams.get("page"));
      pages.push(page);
      if (page < 2) return { tasks: Array.from({ length: 100 }, (_, i) => task(`p${page}x${i}`)), last_page: false };
      return {
        tasks: [
          task("t1", { name: "Fix login button" }),
          task("t2", { name: "Other", text_content: "the LOGIN page breaks" }),
          task("t3", { name: "Other", custom_id: "DEV-12" }),
          task("t4", { name: "Login form" }),
        ],
        last_page: true,
      };
    },
  });
  const search = async (query: string) =>
    (await api.listIssues({ ...listing, query, cursor: "2:" }).run()).items.map((item) => item.key).toSorted();
  assert.deepEqual(await search("login"), ["t1", "t2", "t4"]);
  assert.deepEqual(await search(" Login  BUTTON "), ["t1"]);
  assert.deepEqual(await search("dev-12"), ["t3"]);
  assert.deepEqual(await search("CU-t4"), ["t4"]);
  assert.deepEqual(await search("#t2"), ["t2"]);
  const first = await api.listIssues({ ...listing, query: "login" }).run();
  // Each page is read once, whichever search asked for it first.
  assert.deepEqual([first.items.length, pages], [3, [2, 0, 1]]);
});

test("opening, listing and changing a task reads ClickUp as little as it can", async () => {
  const { api, calls } = await tracker({
    "GET /user": () => ({ user: ANA }),
    "GET /task/abc": () => task("abc"),
    "GET /task/abc/comment": () => ({ comments: [] }),
    "GET /list/900": () => LIST,
    "GET /list/900/task": () => ({ tasks: [task("abc")], last_page: true }),
    "GET /space/77/tag": () => ({ tags: [{ name: "bug" }, { name: "ui" }] }),
    "PUT /task/abc": () => ({}),
    "POST /task/abc/tag/ui": () => ({}),
  });
  const reads = async (work: () => Promise<unknown>) => {
    const before = calls.length;
    await work();
    return calls.slice(before).map((call) => `${call.method} ${call.path}`);
  };
  assert.equal((await reads(() => api.getIssue({ ...at, key: "abc" }).run())).length, 4);
  // Statuses and the account are shared for a minute; the task and its comments are read every time.
  assert.deepEqual(await reads(() => api.getIssue({ ...at, key: "abc" }).run()), ["GET /task/abc", "GET /task/abc/comment"]);
  assert.deepEqual(await reads(() => api.listIssues({ ...listing, involvement: "assigned", viewer: "ana" }).run()), [
    "GET /list/900/task",
  ]);
  assert.deepEqual(await reads(() => api.setState({ ...at, key: "abc", state: "complete" }).run()), [
    "GET /task/abc",
    "PUT /task/abc",
  ]);
  assert.deepEqual(await reads(() => api.update({ ...at, key: "abc", labels: ["bug", "ui"] }).run()), [
    "GET /task/abc",
    "GET /space/77/tag",
    "POST /task/abc/tag/ui",
  ]);
  // A refreshed first page reads the shared things again.
  assert.deepEqual(
    (await reads(() => api.listIssues({ ...listing, involvement: "assigned", viewer: "ana", refresh: true }).run())).toSorted(),
    ["GET /list/900/task", "GET /user"],
  );
  // The next task opened reads its list's statuses again too.
  assert.deepEqual((await reads(() => api.getIssue({ ...at, key: "abc" }).run())).toSorted(), [
    "GET /list/900",
    "GET /task/abc",
    "GET /task/abc/comment",
  ]);
});

test("a search after a change reads ClickUp again", async () => {
  let name = "Old name";
  const { api, calls } = await tracker({
    "GET /list/900/task": () => ({ tasks: [task("abc", { name })], last_page: true }),
    "GET /task/abc": () => task("abc", { name }),
    "PUT /task/abc": ({ body }) => {
      name = body.name;
      return {};
    },
  });
  const titles = async (query: string) => (await api.listIssues({ ...listing, query }).run()).items.map((item) => item.title);
  assert.deepEqual(await titles("name"), ["Old name"]);
  assert.deepEqual(await titles("old"), ["Old name"]);
  assert.equal(calls.filter((call) => call.path === "/list/900/task").length, 1);
  await api.update({ ...at, key: "abc", title: "New name" }).run();
  assert.deepEqual(await titles("name"), ["New name"]);
});

test("a status the shared read does not know yet is looked for again before refusing", async () => {
  let statuses = [TODO];
  const { api, writes } = await tracker({
    "GET /task/abc": () => task("abc"),
    "GET /task/abc/comment": () => ({ comments: [] }),
    "GET /user": () => ({ user: ANA }),
    "GET /list/900": () => ({ ...LIST, statuses }),
    "PUT /task/abc": () => ({}),
  });
  await api.getIssue({ ...at, key: "abc" }).run();
  statuses = [TODO, { status: "in review", type: "custom", orderindex: 1 }];
  await api.setState({ ...at, key: "abc", state: "In Review" }).run();
  assert.deepEqual(writes()[0]!.body, { status: "in review" });
  await assert.rejects(api.setState({ ...at, key: "abc", state: "Shipped" }).run(), /not one this ClickUp list has/);
});

test("a search reads deep into a list once, and each keystroke after reuses it", async () => {
  const pages: number[] = [];
  const { api } = await tracker({
    "GET /list/900/task": ({ url }) => {
      const page = Number(url.searchParams.get("page"));
      pages.push(page);
      if (page < 12) return { tasks: Array.from({ length: 100 }, (_, i) => task(`p${page}x${i}`)), last_page: false };
      return { tasks: [task("deep", { name: "Fix login bug" })], last_page: true };
    },
  });
  for (const query of ["l", "lo", "login"]) {
    const found = await api.listIssues({ ...listing, query }).run();
    assert.ok(found.items.some((item) => item.key === "deep"), query);
  }
  assert.equal(pages.length, 13);
  // A plain listing still reads ClickUp itself.
  await api.listIssues(listing).run();
  assert.equal(pages.length, 14);
});
