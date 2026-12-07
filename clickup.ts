// ClickUp as a T3 Code issue tracker, over ClickUp's REST API v2.
// A scope is a list id, an issue key is a task id, and ClickUp tags are the labels.
//
// Closely adapted from svetch's pingdotgg/t3code#41482 (MIT, see NOTICE.md).
import type {
  Effect,
  ErrorReason,
  Internals,
  IssueActor,
  IssueLabel,
  IssueState,
  IssueViewerPermissions,
  Method,
  Operations,
  ProbeResult,
  StandaloneIssueTracker,
  TrackerIssueSummary,
} from "./contract.ts";
import { restoreFileLinks, showFileImages } from "./images.ts";
import { commentToMarkdown, markdownToComment, pullRequestLinks, taskUrl } from "./richtext.ts";

const KIND = "clickup";
const HOST = "app.clickup.com";
const API = "https://api.clickup.com/api/v2";
/**
 * The scope of every task opened by link: a link names no list, and T3 Code compares scopes to tell
 * links apart, so it has to be the same each time. A project that links it may change such tasks.
 */
const LINK_SCOPE = "task";
const LINK_SCOPE_NAME = "Any task opened by its link";

const TASKS_PAGE = 100;
const COMMENTS_PAGE = 25;
const CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 30_000;
/** Pages read past ones the filters empty, before a listing hands over a cursor instead. */
const MAX_PAGES_PER_READ = 5;
/** A search reads further, over pages shared for a while so each keystroke does not read them again. */
const MAX_PAGES_PER_SEARCH = 20;
const SEARCH_TTL_MS = 30_000;
const READ_TTL_MS = 60_000;
const DISCOVERY_TTL_MS = 10 * 60_000;
/** One rate-limit window. What was read by then is kept, so asking again carries on from there. */
const DISCOVERY_WAIT_MS = 70_000;
const CLOSED_TYPES: ReadonlyArray<unknown> = ["closed", "done"];

const DESCRIPTOR = {
  tracker: KIND,
  displayName: "ClickUp",
  host: HOST,
  scopeNoun: "list",
  credential: { label: "Personal API token", helpUrl: "https://app.clickup.com/settings/apps" },
};

const CAPABILITIES = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  /**
   * Off: this means every state change arrives as an event, and ClickUp's API gives no history.
   * The events it can tell (pull requests its comments link) are still sent, and T3 Code shows
   * them either way.
   */
  events: false,
  /** Words are matched against each task's name, ids and description as the list is read. */
  search: true,
};

// ---- ClickUp's answers ----------------------------------------------------------------------
// What ClickUp documents. Fields the code checks are typed loosely; a missing field it relies on
// ends the call as "ClickUp returned an unexpected body".

type Id = string | number;
interface User {
  readonly id?: Id | null;
  readonly username?: unknown;
  readonly email?: unknown;
  readonly profilePicture?: unknown;
}
type Person = User & { readonly id: Id };
interface Status {
  readonly status: string;
  readonly type?: string;
  readonly orderindex?: unknown;
}
interface Tag {
  readonly name: string;
  readonly tag_bg?: unknown;
}
interface Task {
  readonly id: string;
  readonly name?: unknown;
  readonly custom_id?: unknown;
  readonly url?: unknown;
  readonly status?: Status | null;
  readonly date_created?: unknown;
  readonly date_updated?: unknown;
  readonly date_done?: unknown;
  readonly date_closed?: unknown;
  readonly creator?: User | null;
  readonly assignees?: ReadonlyArray<User | null> | null;
  readonly watchers?: ReadonlyArray<User | null> | null;
  readonly tags?: ReadonlyArray<Tag | null> | null;
  readonly list: { readonly id: Id };
  readonly locations?: ReadonlyArray<{ readonly id?: Id } | null> | null;
  readonly team_id?: string;
  readonly permission_level?: string | null;
  readonly markdown_description?: string | null;
  readonly description?: string | null;
  readonly text_content?: unknown;
}
interface List {
  readonly space: { readonly id: string };
  readonly statuses?: ReadonlyArray<Status | null> | null;
}
interface Comment {
  readonly id: Id;
  readonly comment_text?: string | null;
  /** The comment's pieces with their formatting; see richtext.ts. */
  readonly comment?: unknown;
  readonly user?: User | null;
  readonly date: string;
}
interface Team {
  readonly id: string;
  readonly name?: unknown;
  readonly members?: ReadonlyArray<{ readonly user?: User | null }> | null;
}
interface Named {
  readonly id: string;
  readonly name?: unknown;
}
interface Folder extends Named {
  readonly lists?: ReadonlyArray<Named> | null;
}

class ClickUpError extends Error {
  readonly reason: ErrorReason;
  readonly retryAt: number | undefined;
  /** ClickUp's HTTP status, where it refused a request. */
  readonly status: number | undefined;
  constructor(reason: ErrorReason, detail: string, retryAt?: number, status?: number) {
    super(detail);
    this.reason = reason;
    this.retryAt = retryAt;
    this.status = status;
  }
}
const failed = (detail: string, status?: number) => new ClickUpError("failed", detail, undefined, status);

// ---- shapes -------------------------------------------------------------------------------

const EPOCH = new Date(0).toISOString();
const iso = (millis: unknown) =>
  millis == null || !/^\d{1,15}$/.test(String(millis)) ? null : new Date(Number(millis)).toISOString();
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const lower = (value: unknown) => String(value).trim().toLowerCase();

const people = (users: ReadonlyArray<User | null | undefined> | null | undefined) =>
  (users ?? []).filter((user): user is Person => user?.id != null);
const nameOf = (user: Person) => text(user.username) || text(user.email) || String(user.id);
const toActor = (user: Person, login = nameOf(user)): IssueActor => ({
  login,
  name: text(user.username) || null,
  avatarUrl: text(user.profilePicture) || null,
});
/** T3 Code tells people apart by login, so two with one display name go by email. */
const toActors = (users: ReadonlyArray<Person>) =>
  users.map((user) => {
    const shared = users.some((other) => other !== user && lower(nameOf(other)) === lower(nameOf(user)));
    return toActor(user, shared ? text(user.email) || String(user.id) : undefined);
  });
const isCalled = (user: Person, name: string) =>
  lower(nameOf(user)) === lower(name) || (text(user.email) !== "" && lower(user.email) === lower(name));
const sameUser = (user: User | null | undefined, other: { readonly id: Id }) =>
  user?.id != null && String(user.id) === String(other.id);

const statusOf = (task: Task): Status =>
  text(task.status?.status) === "" ? { status: "Unknown", type: "open" } : task.status!;
const isClosed = (status: Status) => CLOSED_TYPES.includes(status.type);
const toState = (status: Status): IssueState =>
  isClosed(status)
    ? { category: "closed", name: text(status.status), closeReason: "completed" }
    : { category: "open", name: text(status.status) };

const tagsOf = (task: { readonly tags?: ReadonlyArray<Tag | null> | null }) =>
  (task.tags ?? []).filter((tag): tag is Tag => text(tag?.name) !== "");
const toLabel = (tag: Tag): IssueLabel => ({ name: text(tag.name), color: text(tag.tag_bg) || null });

const titleOf = (task: Task) => text(task.name) || `#${task.id}`;
const displayKeyOf = (task: Task) => text(task.custom_id) || `#${task.id}`;
const urlOf = (task: Task) => text(task.url) || taskUrl(task.id);
const isInList = (task: Task, listId: string) =>
  [task.list, ...(task.locations ?? [])].some((list) => String(list?.id) === listId);

/** Every word of the query appears in the task's name, id, custom id or description. */
function matchesQuery(task: Task, words: ReadonlyArray<string>) {
  if (words.length === 0) return true;
  const haystack = [task.name, task.id, `#${task.id}`, `CU-${task.id}`, task.custom_id, task.text_content ?? task.description]
    .map((part) => (part == null ? "" : lower(part)))
    .join("\n");
  return words.every((word) => haystack.includes(word));
}
const queryWords = (query: string | undefined) => lower(query ?? "").split(/\s+/).filter(Boolean);

function toSummary(task: Task, commentCount = 0): TrackerIssueSummary {
  const createdAt = iso(task.date_created) ?? EPOCH;
  return {
    key: String(task.id),
    displayKey: displayKeyOf(task),
    title: titleOf(task),
    url: urlOf(task),
    author: task.creator?.id == null ? null : toActor(task.creator as Person),
    state: toState(statusOf(task)),
    createdAt,
    updatedAt: iso(task.date_updated) ?? createdAt,
    closedAt: iso(task.date_done) ?? iso(task.date_closed),
    assignees: toActors(people(task.assignees)),
    labels: tagsOf(task).map(toLabel),
    commentCount,
  };
}

/** Names for mentions that carry only an id, from the people a task and its comments name. */
function namesOf(...groups: ReadonlyArray<ReadonlyArray<User | null | undefined> | null | undefined>) {
  const names = new Map<string, string>();
  for (const user of groups.flatMap((group) => people(group))) names.set(String(user.id), nameOf(user));
  return (id: string) => names.get(id);
}

const authorOf = (comment: Comment) => (comment.user?.id == null ? null : toActor(comment.user as Person));

/**
 * ClickUp answers newest first; T3 Code reads oldest first. Bodies are Markdown, as Linear's are,
 * with their images served by images.ts.
 */
const toComments = (client: Client, taskId: string, comments: ReadonlyArray<Comment>, extra: ReadonlyArray<User | null> = []) => {
  const nameFor = namesOf(extra, comments.map((comment) => comment.user ?? null));
  return Promise.all(
    comments.toReversed().map(async (comment) => ({
      id: String(comment.id),
      author: authorOf(comment),
      body: await client.showImages(commentToMarkdown(comment.comment, comment.comment_text ?? "", nameFor)),
      createdAt: iso(comment.date) ?? EPOCH,
      url: `${taskUrl(taskId)}?comment=${encodeURIComponent(String(comment.id))}`,
    })),
  );
};

/**
 * Each pull request a comment links, as T3 Code shows a pull request that mentions an issue.
 * Closing is left out: ClickUp's API doesn't say who closed a task, and T3 Code would name
 * nobody "ghost". The header already shows the status and when it was closed.
 */
function eventsOf(comments: ReadonlyArray<Comment>) {
  const seen = new Set<string>();
  return comments.toReversed().flatMap((comment) =>
    pullRequestLinks(comment.comment, comment.comment_text ?? "").flatMap((link) => {
      const key = link.url.toLowerCase();
      if (seen.has(key)) return [];
      seen.add(key);
      const detail = `${link.repository}#${link.number}`;
      return [
        {
          id: `${comment.id}:${link.url}`,
          kind: "referenced" as const,
          actor: authorOf(comment),
          createdAt: iso(comment.date) ?? EPOCH,
          detail,
          reference: { repository: link.repository, number: link.number, kind: "pull-request" as const, url: link.url },
        },
      ];
    }),
  );
}

interface CommentsPage {
  readonly comments: ReadonlyArray<Comment>;
  readonly more: boolean;
}
function commentsCursor({ comments, more }: CommentsPage) {
  const oldest = comments.at(-1);
  return !more || oldest === undefined ? null : `${oldest.date}:${oldest.id}`;
}

/** A level ClickUp does not report grants everything, so its own refusal is what shows. */
function viewerPermissions(task: Task, scope: string): IssueViewerPermissions {
  const level = task.permission_level;
  const edit = level == null || level === "edit" || level === "create";
  const permissions = {
    setState: edit,
    comment: edit || level === "comment",
    edit,
    labels: edit,
    assignees: edit,
  };
  // Labels belong to a list's space, which the link scope does not name.
  if (scope === LINK_SCOPE) return { ...permissions, labels: false };
  if (isInList(task, scope)) return permissions;
  return { setState: false, comment: false, edit: false, labels: false, assignees: false };
}

/** The list's statuses in workflow order, with the task's own even if the list dropped it. */
function workflow(list: List | null, current: Status) {
  const statuses = (list?.statuses ?? []).filter((status): status is Status => text(status?.status) !== "");
  const all = statuses.some((status) => status.status === current.status)
    ? statuses
    : [...statuses, current];
  const order = (status: Status) => Number(status.orderindex ?? 0) || 0;
  return all.toSorted((a, b) => order(a) - order(b));
}

/** `<page>:<task ids already listed from it>`: an update can reorder a page between reads. */
function parseListCursor(cursor: string | undefined) {
  const match = /^(\d+):([a-z0-9,]*)$/i.exec(cursor ?? "");
  return match === null
    ? { page: 0, listed: new Set<string>() }
    : { page: Number(match[1]), listed: new Set(match[2]!.split(",").filter(Boolean)) };
}

/** `/t/<id>` or `/<workspace id>/t/<id>`. Custom task id links (`/t/<team>/<ID>`) stay ordinary. */
function taskIdOfUrl(url: URL) {
  if (url.protocol !== "https:" || url.host.toLowerCase() !== HOST) return null;
  return /^(?:\/\d+)?\/t\/([a-z0-9]+)\/?$/i.exec(url.pathname)?.[1] ?? null;
}

function requireTaskId(key: string) {
  const id = key.trim().replace(/^(?:#|CU-)/i, "");
  if (/^[a-z0-9]+$/i.test(id)) return id;
  throw new ClickUpError(
    "not-found",
    "This is not a ClickUp task id. Custom task ids are not supported; use the task's own id.",
  );
}

function requireListId(scope: string) {
  const id = scope.trim();
  if (id === LINK_SCOPE) throw failed("A new task needs a ClickUp list. Link one to this project.");
  if (!/^\d+$/.test(id)) throw failed("The scope is not a ClickUp list id.");
  return id;
}

async function mapLimit<T, R>(items: ReadonlyArray<T>, work: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  return results;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- client -------------------------------------------------------------------------------

/** Seconds or milliseconds; ClickUp does not say which. */
function resetAt(header: string | null) {
  if (header == null || !/^\d+$/.test(header)) return undefined;
  const at = header.length <= 10 ? Number(header) * 1000 : Number(header);
  return Number.isSafeInteger(at) && at > Date.now() ? at : undefined;
}

/** Reads shared for a while, by token and path. One caller giving up does not stop the others. */
const shared = new Map<string, { until: number; value: Promise<unknown> }>();
function sharedRead<T>(token: string, path: string, ttl: number, load: () => Promise<T>, fresh = false): Promise<T> {
  const now = Date.now();
  for (const [key, entry] of shared) if (entry.until <= now) shared.delete(key);
  const key = `${token} ${path}`;
  const hit = shared.get(key);
  // A fresh read replaces what was shared, so the next shared read sees it too.
  if (hit !== undefined && !fresh) return hit.value as Promise<T>;
  const value = load();
  const entry = { until: now + ttl, value };
  shared.set(key, entry);
  value.catch(() => shared.get(key) === entry && shared.delete(key));
  return value;
}

/** Drops a token's shared reads under `prefix`, or all of them but list discovery. */
function forget(token: string, prefix?: string) {
  for (const key of shared.keys()) {
    if (!key.startsWith(`${token} `)) continue;
    const path = key.slice(token.length + 1);
    if (prefix === undefined ? !path.startsWith("lists ") : path.startsWith(prefix)) shared.delete(key);
  }
}

type Query = Record<string, string | number | boolean | ReadonlyArray<string> | undefined>;

function requester(token: string, signal?: AbortSignal) {
  const send = sender(token, signal);
  return async <T = unknown>(method: string, path: string, options?: { query?: Query; body?: unknown }): Promise<T> => {
    try {
      return await send<T>(method, path, options);
    } finally {
      // Rows a search shared may be what a write changed, whether or not ClickUp answered it.
      if (method !== "GET") forget(token, "search ");
    }
  };
}

function sender(token: string, signal?: AbortSignal) {
  /** Resolves to ClickUp's answer, which is trusted to have the documented shape `T`. */
  return async <T = unknown>(
    method: string,
    path: string,
    { query = {}, body }: { query?: Query; body?: unknown } = {},
  ): Promise<T> => {
    const url = new URL(API + path);
    // A name from ClickUp such as a tag called ".." must not move the request to another
    // endpoint: "/task/x/tag/.." would otherwise reach "/task/x/" and, with DELETE, remove the task.
    if (url.origin + url.pathname !== API + path || url.search !== "" || url.hash !== "") {
      throw failed("ClickUp can't be asked for this name; rename it in ClickUp.");
    }
    for (const [name, value] of Object.entries(query)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const item of value) url.searchParams.append(`${name}[]`, item);
      else url.searchParams.append(name, String(value));
    }
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let response: Response;
    let json: unknown = null;
    try {
      response = await fetch(url, {
        method,
        // A personal token is sent bare. A redirect is refused so it never leaves ClickUp.
        headers: {
          authorization: token,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      const raw = await response.text();
      try {
        json = JSON.parse(raw);
      } catch {}
    } catch {
      throw failed(
        method === "GET"
          ? "ClickUp could not be reached."
          : "ClickUp did not answer, so this change may or may not have been made. Check before trying again.",
      );
    }
    if (response.ok) return (json ?? {}) as T;
    const ecode = (json as { ECODE?: unknown } | null)?.ECODE;
    const code = /^[A-Z]+_\d{1,4}$/.test(String(ecode ?? "")) ? String(ecode) : undefined;
    if (response.status === 429) {
      throw new ClickUpError(
        "rate-limited",
        "ClickUp's rate limit was reached.",
        resetAt(response.headers.get("x-ratelimit-reset")),
      );
    }
    // An id this token cannot see is a 401 with OAUTH_027, not a 404.
    if (response.status === 404 || code === "OAUTH_027") {
      throw new ClickUpError("not-found", "ClickUp has no such item, or this account cannot see it.");
    }
    if (response.status === 401) {
      throw new ClickUpError("unauthenticated", "ClickUp rejected the API token.");
    }
    throw failed(`ClickUp refused the request (HTTP ${response.status}${code ? `, ${code}` : ""}).`, response.status);
  };
}

/** Reads ClickUp as one caller. */
function createClient(token: string, signal?: AbortSignal): Client {
  const request = requester(token, signal);
  const get = <T>(path: string, query?: Query) => request<T>("GET", path, { query });
  // Shared reads are not tied to one caller's signal.
  const shareable = <T>(path: string, again: boolean) =>
    sharedRead(token, path, READ_TTL_MS, () => requester(token)<T>("GET", path), again);
  const recent = <T>(path: string) => shareable<T>(path, false);
  return {
    request,
    showImages: (markdown: string) => showFileImages(markdown, token).catch(() => markdown),
    restoreImages: (markdown: string) => restoreFileLinks(markdown, token),
    forgetShared: () => forget(token),
    /** Who the token signs in as, read again: a probe must see a token that stopped working. */
    viewer: async () => (await shareable<{ user: User }>("/user", true)).user as Person,
    recentViewer: async () => (await recent<{ user: User }>("/user")).user as Person,
    task: (id: string) => get<Task>(`/task/${id}`, { include_markdown_description: true }),
    /** The list read again; what is shared is replaced with it. */
    list: (id: Id) => shareable<List>(`/list/${id}`, true),
    recentList: (id: Id) => recent<List>(`/list/${id}`),
    recentWorkspaces: async () => (await recent<{ teams: Team[] }>("/team")).teams,
    recentSpaces: async (teamId: string) => (await recent<{ spaces: Named[] }>(`/team/${teamId}/space`)).spaces,
    recentMembers: async (listId: string) =>
      people((await recent<{ members: User[] }>(`/list/${listId}/member`)).members),
    recentTags: async (spaceId: string) => tagsOf(await recent<{ tags: Tag[] }>(`/space/${spaceId}/tag`)),
    searchRead: <T>(path: string, query: Query) =>
      sharedRead(token, `search ${path} ${JSON.stringify(query)}`, SEARCH_TTL_MS, () => requester(token)<T>("GET", path, { query })),
    comments: async (taskId: string, after?: { start: string; startId: string }): Promise<CommentsPage> => {
      const data = await get<{ comments: Comment[] }>(
        `/task/${taskId}/comment`,
        after === undefined ? {} : { start: after.start, start_id: after.startId },
      );
      // A later page may repeat the cursor's own comment; a full raw page means more remain.
      const comments =
        after === undefined
          ? data.comments
          : data.comments.filter((comment) => String(comment.id) !== after.startId);
      return { comments, more: data.comments.length >= COMMENTS_PAGE && comments.length > 0 };
    },
  };
}
interface Client {
  readonly request: ReturnType<typeof requester>;
  /** Markdown with ClickUp's private images served from this computer (see images.ts). */
  readonly showImages: (markdown: string) => Promise<string>;
  /** Markdown going to ClickUp, with the addresses showImages made put back. */
  readonly restoreImages: (markdown: string) => string;
  /** What T3 Code's refresh asks for: people, tags, statuses and search pages read again. */
  readonly forgetShared: () => void;
  readonly viewer: () => Promise<Person>;
  readonly recentViewer: () => Promise<Person>;
  readonly task: (id: string) => Promise<Task>;
  readonly list: (id: Id) => Promise<List>;
  readonly recentList: (id: Id) => Promise<List>;
  readonly recentWorkspaces: () => Promise<Team[]>;
  readonly recentSpaces: (teamId: string) => Promise<Named[]>;
  readonly recentMembers: (listId: string) => Promise<Person[]>;
  readonly recentTags: (spaceId: string) => Promise<Tag[]>;
  readonly searchRead: <T>(path: string, query: Query) => Promise<T>;
  readonly comments: (taskId: string, after?: { start: string; startId: string }) => Promise<CommentsPage>;
}

// ---- list discovery -----------------------------------------------------------------------

interface Discovery {
  readonly workspace: string;
  readonly scopes: ProbeResult["scopes"];
}

async function discover(token: string): Promise<Discovery> {
  const request = requester(token);
  const deadline = Date.now() + DISCOVERY_WAIT_MS;
  const load = async <T>(path: string): Promise<T> => {
    for (;;) {
      try {
        return await request<T>("GET", path, { query: { archived: false } });
      } catch (error) {
        const limited = error instanceof ClickUpError && error.reason === "rate-limited";
        const retryAt = error instanceof ClickUpError ? error.retryAt : undefined;
        const wait = Math.max((retryAt ?? Date.now() + 15_000) - Date.now(), 1_000);
        if (!limited || Date.now() + wait > deadline) throw error;
        await sleep(wait);
      }
    }
  };
  // Each read is kept on its own, so a discovery cut short carries on when asked again.
  const read = <T>(path: string) => sharedRead(token, `lists ${path}`, DISCOVERY_TTL_MS, () => load<T>(path));

  const { teams } = await read<{ teams: Team[] }>("/team");
  const found = (
    await mapLimit(teams, async (team) =>
      (await read<{ spaces: Named[] }>(`/team/${team.id}/space`)).spaces.map((space) => ({ team, space })),
    )
  ).flat();
  // A name says only what tells lists apart: the workspace and space when there are several.
  const spaces = found.map(({ team, space }) => ({
    id: space.id,
    path: [...(teams.length > 1 ? [team.name] : []), ...(found.length > 1 ? [space.name] : [])],
  }));
  const lists = await mapLimit(spaces, async (space) => {
    const [{ folders }, { lists: loose }] = await Promise.all([
      read<{ folders: Folder[] }>(`/space/${space.id}/folder`),
      read<{ lists: Named[] }>(`/space/${space.id}/list`),
    ]);
    const named = (list: Named, ...parents: unknown[]) => ({
      key: String(list.id),
      name: [...space.path, ...parents, list.name].map((part) => text(part) || "Untitled").join(" / "),
    });
    return [
      ...loose.map((list) => named(list)),
      ...folders.flatMap((folder) => (folder.lists ?? []).map((list) => named(list, folder.name))),
    ];
  });
  return {
    workspace: teams.map((team) => text(team.name)).filter(Boolean).join(", "),
    scopes: [...lists.flat(), { key: LINK_SCOPE, name: LINK_SCOPE_NAME }],
  };
}

/** The last discovery is used while a newer one runs: T3 Code waits for this on many screens. */
const discoveries = new Map<string, { found?: Discovery; at: number; pending?: Promise<unknown> | undefined }>();
async function discovered(token: string): Promise<Discovery> {
  const known = discoveries.get(token) ?? { at: 0 };
  discoveries.set(token, known);
  if (known.found !== undefined && Date.now() - known.at < DISCOVERY_TTL_MS) return known.found;
  known.pending ??= discover(token)
    .then((found) => Object.assign(known, { found, at: Date.now() }))
    .finally(() => (known.pending = undefined));
  if (known.found === undefined) await known.pending;
  else known.pending.catch(() => {});
  // Set by now: a discovery that failed threw above.
  return known.found!;
}

// ---- people and tags ----------------------------------------------------------------------

/** The workspace a list is in; ClickUp's list read does not name it. */
async function owningWorkspace(client: Client, listId: string, teams: ReadonlyArray<Team>) {
  if (teams.length <= 1) return teams[0]?.id;
  const { space } = await client.recentList(listId);
  for (const team of teams) {
    const spaces = await client.recentSpaces(team.id);
    if (spaces.some((candidate) => candidate.id === space.id)) return team.id;
  }
  return undefined;
}

const membersOf = (team: Team | undefined) => people((team?.members ?? []).map((member) => member.user));

/** A list's own members, then its workspace's: list members leave out inherited access. */
async function assignable(client: Client, listId: string, workspaceId?: string) {
  const [members, teams] = await Promise.all([client.recentMembers(listId), client.recentWorkspaces()]);
  const owner = workspaceId ?? (await owningWorkspace(client, listId, teams));
  const byId = new Map<Id, Person>();
  for (const user of [...members, ...membersOf(teams.find((team) => team.id === owner))]) {
    if (!byId.has(user.id)) byId.set(user.id, user);
  }
  return [...byId.values()];
}

/**
 * Ids, names or emails to user ids. T3 Code names whoever is already assigned and gives an id for a
 * new pick, so a name is first someone already on the task, each of them once.
 */
async function memberIds(
  client: Client,
  listId: string,
  wanted: ReadonlyArray<string>,
  current: ReadonlyArray<Person> = [],
  workspaceId?: string,
): Promise<Id[]> {
  const free = [...current];
  const claim = (matches: (user: Person) => boolean) => {
    const index = free.findIndex(matches);
    return index === -1 ? undefined : free.splice(index, 1)[0]!.id;
  };
  const isId = (value: string) => /^\d+$/.test(value.trim());
  const ids: Array<Id | undefined> = wanted.map((value) =>
    isId(value) ? (claim((user) => sameUser(user, { id: value.trim() })) ?? Number(value)) : undefined,
  );
  wanted.forEach((value, index) => {
    ids[index] ??= claim((user) => isCalled(user, value));
  });
  if (ids.includes(undefined)) {
    const everyone = await assignable(client, listId, workspaceId);
    wanted.forEach((value, index) => {
      if (ids[index] !== undefined) return;
      const matches = everyone.filter((user) => isCalled(user, value));
      if (matches.length > 1) {
        throw failed("More than one person in ClickUp has that name. Use their email or id.");
      }
      if (matches.length === 0) {
        throw failed("An assignee is not a member of this ClickUp list's workspace.");
      }
      ids[index] = matches[0]!.id;
    });
  }
  // Every one is found by now: a missing one threw above.
  return [...new Set(ids)] as Id[];
}

/** Tag names as ClickUp spells them: the task's own, then its space's. */
async function tagNames(
  client: Client,
  spaceId: () => Promise<string>,
  names: ReadonlyArray<string>,
  current: ReadonlyArray<Tag> = [],
): Promise<string[]> {
  const find = (tags: ReadonlyArray<Tag>, name: string) => tags.find((tag) => lower(tag.name) === lower(name))?.name;
  const known = names.map((name) => find(current, name));
  if (known.includes(undefined)) {
    const tags = await client.recentTags(await spaceId());
    names.forEach((name, index) => {
      known[index] ??= find(tags, name);
      if (known[index] === undefined) throw failed("A tag is not one this ClickUp space has.");
    });
  }
  // Every one is found by now: a missing one threw above.
  return [...new Set(known)] as string[];
}

// ---- operations ---------------------------------------------------------------------------

function requireInList(task: Task, scope: string) {
  // T3 Code only allows a write under the link scope where the project links it, or links no list.
  if (scope === LINK_SCOPE || isInList(task, scope)) return task;
  throw failed("This task is not in the ClickUp list it was looked up in. Use the task's link instead.");
}

/** The last check before ClickUp is changed. */
const writableTask = async (client: Client, input: { readonly key: string; readonly scope: string }) =>
  requireInList(await client.task(requireTaskId(input.key)), input.scope.trim());

type Implementations = {
  readonly [K in keyof Operations]: (client: Client, input: Operations[K][0]) => Promise<Operations[K][1]>;
};

const operations: Implementations = {
  probe: async (client, { token }) => {
    const user = await client.viewer();
    const { workspace, scopes } = await discovered(token);
    return { account: nameOf(user), ...(workspace === "" ? {} : { workspace }), scopes };
  },

  getViewer: async (client) => nameOf(await client.recentViewer()),

  listIssues: async (client, input) => {
    if (input.scope.trim() === LINK_SCOPE) return { items: [], nextCursor: null };
    const listId = requireListId(input.scope);
    // A first page asked to refresh reads everything shared again, the next task opened included.
    if (input.refresh === true && input.cursor === undefined) client.forgetShared();
    const viewer = input.involvement === "all" ? undefined : await client.recentViewer();
    const assignee = input.assignee;
    const named =
      assignee === undefined
        ? undefined
        : (await assignable(client, listId)).filter((user) => isCalled(user, assignee));
    if (named?.length === 0) return { items: [], nextCursor: null };
    // ClickUp ORs repeated assignees, so one set narrows the read and the rest is filtered below.
    const narrowBy = input.involvement === "assigned" ? [viewer!] : named;
    const closedStatuses =
      input.state === "closed"
        ? ((await client.recentList(listId)).statuses ?? [])
            .filter((status): status is Status => status != null && isClosed(status))
            .map((status) => status.status)
        : [];
    const labels = (input.labels ?? []).map(lower);
    const words = queryWords(input.query);
    const keep = (task: Task) => {
      const assignees = people(task.assignees);
      const holds = (user: Person) => assignees.some((assignee) => sameUser(assignee, user));
      return (
        (input.state === "all" || toState(statusOf(task)).category === input.state) &&
        matchesQuery(task, words) &&
        (named === undefined || named.some(holds)) &&
        labels.every((label) => tagsOf(task).some((tag) => lower(tag.name) === label)) &&
        (input.involvement !== "assigned" || holds(viewer!)) &&
        (input.involvement !== "authored" || sameUser(task.creator, viewer!)) &&
        // ClickUp has no mentions; following a task is the nearest thing.
        (input.involvement !== "mentioned" || people(task.watchers).some((user) => sameUser(user, viewer!)))
      );
    };
    const by = input.sort === "created" ? "createdAt" : "updatedAt";
    let { page, listed } = parseListCursor(input.cursor);
    const searching = words.length > 0;
    for (let reads = 1; ; reads++) {
      const path = `/list/${listId}/task`;
      const query: Query = {
        page,
        order_by: input.sort === "created" ? "created" : "updated",
        subtasks: true,
        include_timl: true,
        include_closed: input.state !== "open",
        assignees: narrowBy?.map((user) => String(user.id)),
        statuses: closedStatuses.length > 0 ? closedStatuses : undefined,
        tags: input.labels?.length ? input.labels : undefined,
      };
      type Page = { tasks: Task[]; last_page?: boolean };
      const data = searching ? await client.searchRead<Page>(path, query) : await client.request<Page>("GET", path, { query });
      const remaining = data.tasks
        .filter(keep)
        .map((task) => toSummary(task))
        .toSorted((a, b) => b[by].localeCompare(a[by]))
        .filter((item) => !listed.has(item.key));
      const lastPage = data.last_page ?? data.tasks.length < TASKS_PAGE;
      if (remaining.length === 0 && !lastPage && reads < (searching ? MAX_PAGES_PER_SEARCH : MAX_PAGES_PER_READ)) {
        page += 1;
        listed = new Set();
        continue;
      }
      const items = remaining.slice(0, input.limit);
      const nextCursor =
        remaining.length > items.length
          ? `${page}:${[...listed, ...items.map((item) => item.key)].join(",")}`
          : lastPage
            ? null
            : `${page + 1}:`;
      return { items, nextCursor };
    }
  },

  getIssue: async (client, input) => {
    const task = await client.task(requireTaskId(input.key));
    const optional = <T>(promise: Promise<T>) => promise.catch(() => null);
    const [comments, list, me] = await Promise.all([
      client.comments(task.id),
      optional(client.recentList(task.list.id)),
      optional(client.recentViewer()),
    ]);
    const status = statusOf(task);
    return {
      ...toSummary(task, comments.comments.length),
      body: await client.showImages(task.markdown_description ?? task.description ?? ""),
      viewer: me === null ? null : nameOf(me),
      viewerPermissions: viewerPermissions(task, input.scope.trim()),
      states: list === null ? [toState(status)] : workflow(list, status).map(toState),
      comments: await toComments(client, task.id, comments.comments, [task.creator ?? null, ...(task.assignees ?? []), ...(task.watchers ?? [])]),
      commentsCursor: commentsCursor(comments),
      events: eventsOf(comments.comments),
      linkedPullRequests: [],
    };
  },

  getIssueLink: async (client, input) => {
    const task = await writableTask(client, input);
    return { title: titleOf(task), url: urlOf(task), displayKey: displayKeyOf(task) };
  },

  getComments: async (client, input) => {
    const match = /^(\d+):([^:]+)$/.exec(input.cursor);
    if (match === null) throw failed("The comment cursor is not ClickUp's.");
    const taskId = requireTaskId(input.key);
    const page = await client.comments(taskId, { start: match[1]!, startId: match[2]! });
    return { comments: await toComments(client, taskId, page.comments), nextCursor: commentsCursor(page) };
  },

  create: async (client, input) => {
    const listId = requireListId(input.scope);
    const [tags, assignees] = await Promise.all([
      // A list never moves to another space, so a shared read names it.
      tagNames(client, async () => (await client.recentList(listId)).space.id, input.labels),
      memberIds(client, listId, input.assignees),
    ]);
    const task = await client.request<Task>("POST", `/list/${listId}/task`, {
      body: {
        name: input.title,
        ...(input.body === "" ? {} : { markdown_content: client.restoreImages(input.body) }),
        tags,
        assignees,
      },
    });
    return { key: String(task.id), displayKey: displayKeyOf(task), url: urlOf(task) };
  },

  comment: async (client, input) => {
    const task = await writableTask(client, input);
    const body = client.restoreImages(input.body);
    const post = (content: object) =>
      client.request("POST", `/task/${task.id}/comment`, { body: { ...content, notify_all: false } });
    // Written with ClickUp's own formatting, so Markdown shows as it reads rather than as stars.
    try {
      await post({ comment: markdownToComment(body) });
    } catch (error) {
      // A refusal (HTTP 400) means nothing was posted: send the words as they are. ClickUp takes
      // formatting it doesn't know without complaint, so this catches only a malformed comment.
      if (!(error instanceof ClickUpError && error.status === 400)) throw error;
      await post({ comment_text: body });
    }
  },

  update: async (client, input) => {
    const task = await writableTask(client, input);
    const current = people(task.assignees);
    const tags = tagsOf(task);
    // Every value is checked before the first write, so a refusal changes nothing.
    const assignees =
      input.assignees === undefined
        ? undefined
        : await memberIds(client, String(task.list.id), input.assignees, current, task.team_id);
    const wantedTags =
      input.labels === undefined
        ? undefined
        : await tagNames(client, async () => (await client.recentList(task.list.id)).space.id, input.labels, tags);
    const fields: {
      name?: string;
      description?: string;
      markdown_content?: string;
      assignees?: { add: Id[]; rem: Id[] };
    } = {};
    if (input.title !== undefined) fields.name = input.title;
    // ClickUp ignores an empty description; a space is how it clears one.
    if (input.body === "") fields.description = " ";
    else if (input.body !== undefined) fields.markdown_content = client.restoreImages(input.body);
    if (assignees !== undefined) {
      fields.assignees = {
        add: assignees.filter((id) => !current.some((user) => sameUser(user, { id }))),
        rem: current.map((user) => user.id).filter((id) => !assignees.includes(id)),
      };
    }
    if (Object.keys(fields).length > 0) {
      await client.request("PUT", `/task/${task.id}`, { body: fields });
    }
    if (wantedTags === undefined) return;
    const has = (name: string, among: ReadonlyArray<string>) => among.some((other) => lower(other) === lower(name));
    const names = tags.map((tag) => tag.name);
    const writes: Array<readonly [method: "POST" | "DELETE", name: string]> = [
      ...wantedTags.filter((name) => !has(name, names)).map((name) => ["POST", name] as const),
      ...names.filter((name) => !has(name, wantedTags)).map((name) => ["DELETE", name] as const),
    ];
    try {
      await mapLimit(writes, ([method, name]) =>
        client.request(method, `/task/${task.id}/tag/${encodeURIComponent(name)}`),
      );
    } catch (error) {
      throw new ClickUpError(
        error instanceof ClickUpError ? error.reason : "failed",
        "ClickUp may have kept part of this change before refusing the rest.",
        error instanceof ClickUpError ? error.retryAt : undefined,
      );
    }
  },

  setState: async (client, input) => {
    const task = await writableTask(client, input);
    const named = (list: List) =>
      workflow(list, statusOf(task)).find((status) => lower(status.status) === lower(input.state));
    // A status missing from the shared read may be new, so the list is read again before refusing.
    const wanted = named(await client.recentList(task.list.id)) ?? named(await client.list(task.list.id));
    if (wanted === undefined) throw failed("The status is not one this ClickUp list has.");
    await client.request("PUT", `/task/${task.id}`, { body: { status: wanted.status } });
  },

  listCandidates: async (client, input) => {
    let tags: Tag[] = [];
    let users: Person[];
    if (input.scope.trim() === LINK_SCOPE) {
      // Which workspace a link's task is in is not known here, so people are offered only if there is one.
      const teams = await client.recentWorkspaces();
      users = teams.length === 1 ? membersOf(teams[0]) : [];
    } else {
      const listId = requireListId(input.scope);
      const list = await client.recentList(listId);
      [tags, users] = await Promise.all([client.recentTags(list.space.id), assignable(client, listId)]);
    }
    const actors = toActors(users);
    return {
      labels: tags.map((tag) => ({ ...toLabel(tag), description: null })),
      assignees: users.map((user, index) => ({ ...actors[index]!, id: String(user.id) })),
      truncated: false,
    };
  },
};

// ---- T3 Code's tracker interface ----------------------------------------------------------

/** Called from inside T3 Code's server with its own internals; returns the driver's `make` Effect. */
export function createTracker({ gen, callback, IssueTrackerHost, IssueTrackerError }: Internals) {
  const toError = (operation: string, error: unknown) =>
    new IssueTrackerError({
      tracker: KIND,
      operation,
      reason: error instanceof ClickUpError ? error.reason : "failed",
      detail: error instanceof ClickUpError ? error.message : "ClickUp returned an unexpected body.",
      ...(error instanceof ClickUpError && error.retryAt !== undefined ? { retryAt: error.retryAt } : {}),
    });

  const fromPromise = <A>(operation: string, work: (signal: AbortSignal) => Promise<A>) =>
    callback<A>((resume, signal) => {
      work(signal).then(
        (value) =>
          resume(
            gen(function* () {
              return value;
            }),
          ),
        (error: unknown) =>
          resume(
            gen(function* () {
              return yield* toError(operation, error);
            }),
          ),
      );
    });

  return gen(function* () {
    const host = yield* IssueTrackerHost;

    const call =
      <K extends Method>(operation: K) =>
      (input: Operations[K][0]): Effect<Operations[K][1]> =>
        gen(function* () {
          // Read on every call and in the caller's fiber, which is what names the account.
          const stored = yield* host.credentials.get(KIND);
          if (stored._tag === "None") {
            return yield* toError(
              operation,
              new ClickUpError("unauthenticated", "ClickUp is not connected on this server."),
            );
          }
          const { token } = stored.value;
          return yield* fromPromise(operation, async (signal) =>
            operations[operation](createClient(token, signal), input),
          );
        });

    const tracker: StandaloneIssueTracker = {
      kind: KIND,
      capabilities: CAPABILITIES,
      standalone: DESCRIPTOR,
      parseIssueUrl: (url) => {
        const key = taskIdOfUrl(url);
        return key === null ? null : { host: HOST, workspace: "", scope: LINK_SCOPE, key };
      },
      probeCredential: (credential) =>
        fromPromise("probe", async (signal) => operations.probe(createClient(credential.token, signal), credential)),
      getViewer: call("getViewer"),
      listIssues: call("listIssues"),
      getIssue: call("getIssue"),
      getIssueLink: call("getIssueLink"),
      getComments: call("getComments"),
      create: call("create"),
      comment: call("comment"),
      update: call("update"),
      setState: call("setState"),
      listCandidates: call("listCandidates"),
    };
    return tracker;
  });
}
