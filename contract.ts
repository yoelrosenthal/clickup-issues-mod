// The parts of T3 Code's issue tracker interface this mod implements, declared by hand from
// packages/source-control-core/src/server/IssueTracker.ts and packages/contracts/src/issue.ts at
// 0.1.14-nightly.20261201.5550 (commit eca5cb0c0f), unchanged in 5611 (8f6990c03d) and in
// 0.1.15-nightly.20261207.5864 (886f8e20d2). Types only:
// nothing here runs.

/**
 * An Effect as far as this mod needs one: T3 Code hands its own in, and `yield*` inside `gen`
 * gives back its value. Effect's real types are not reproduced.
 */
export interface Effect<A> {
  [Symbol.iterator](): Iterator<unknown, A, unknown>;
}

export type Option<A> = { readonly _tag: "None" } | { readonly _tag: "Some"; readonly value: A };

export type ErrorReason = "missing-tool" | "unauthenticated" | "rate-limited" | "not-found" | "failed";

export interface IssueTrackerErrorFields {
  readonly tracker: string;
  readonly operation: string;
  readonly reason: ErrorReason;
  readonly detail: string;
  readonly retryAt?: number;
}

export interface IssueTrackerCredential {
  readonly token: string;
  readonly fields: Readonly<Record<string, string>>;
}

export interface IssueTrackerHostService {
  readonly credentials: {
    readonly get: (kind: string) => Effect<Option<IssueTrackerCredential>>;
  };
}

/** T3 Code's own values, which the patched registry hands to `createTracker` (see server-hook.ts). */
export interface Internals {
  readonly gen: <A>(body: () => Generator<unknown, A, unknown>) => Effect<A>;
  readonly callback: <A>(
    register: (resume: (effect: Effect<A>) => void, signal: AbortSignal) => void,
  ) => Effect<A>;
  readonly IssueTrackerHost: Effect<IssueTrackerHostService>;
  /** Yielding one fails the Effect with it. */
  readonly IssueTrackerError: new (fields: IssueTrackerErrorFields) => Effect<never>;
}

// ---- contracts ------------------------------------------------------------------------------

export interface IssueActor {
  readonly isBot?: boolean;
  readonly login: string;
  readonly name: string | null;
  readonly avatarUrl: string | null;
}

export interface IssueLabel {
  readonly name: string;
  readonly color: string | null;
  readonly description?: string | null;
}

export interface IssueState {
  readonly category: "open" | "closed";
  readonly name: string;
  readonly closeReason?: string;
}

export interface TrackerIssueSummary {
  readonly key: string;
  readonly displayKey: string;
  readonly title: string;
  readonly url: string;
  readonly author: IssueActor | null;
  readonly state: IssueState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
  readonly assignees: ReadonlyArray<IssueActor>;
  readonly labels: ReadonlyArray<IssueLabel>;
  readonly commentCount: number;
}

export interface IssueComment {
  readonly id: string;
  readonly author: IssueActor | null;
  readonly body: string;
  readonly createdAt: string;
  readonly url: string | null;
}

export interface IssueViewerPermissions {
  readonly setState: boolean;
  readonly comment: boolean;
  readonly edit: boolean;
  readonly labels: boolean;
  readonly assignees: boolean;
}

export interface TrackerIssueDetail extends TrackerIssueSummary {
  readonly body: string;
  readonly viewer: string | null;
  readonly viewerPermissions: IssueViewerPermissions;
  readonly states: ReadonlyArray<IssueState>;
  readonly comments: ReadonlyArray<IssueComment>;
  readonly commentsCursor: string | null;
  readonly events: ReadonlyArray<IssueEvent>;
  readonly linkedPullRequests: ReadonlyArray<never>;
}

/** Something that happened to an issue that nobody wrote words for. */
export interface IssueEvent {
  readonly id: string;
  readonly kind: "closed" | "reopened" | "labeled" | "unlabeled" | "assigned" | "unassigned" | "renamed" | "referenced" | "state-changed";
  readonly actor: IssueActor | null;
  readonly createdAt: string;
  readonly detail: string | null;
  /** The change request a `referenced` event came from, so T3 Code can open it. */
  readonly reference?: {
    readonly repository: string;
    readonly number: number;
    readonly kind: "issue" | "pull-request";
    readonly url: string;
  };
}

export interface IssueCapabilities {
  readonly create: boolean;
  readonly edit: boolean;
  readonly comment: boolean;
  readonly labels: boolean;
  readonly assignees: boolean;
  readonly reactions: boolean;
  readonly templates: boolean;
  readonly linkedPullRequests: boolean;
  readonly events: boolean;
  readonly search: boolean;
}

export interface StandaloneIssueTrackerDescriptor {
  readonly tracker: string;
  readonly displayName: string;
  readonly host: string;
  readonly scopeNoun: string;
  readonly credential: { readonly label: string; readonly helpUrl: string | null };
}

export interface IssueTrackerScope {
  readonly key: string;
  readonly name: string;
}

export interface IssueCandidates {
  readonly labels: ReadonlyArray<IssueLabel & { readonly description: string | null }>;
  readonly assignees: ReadonlyArray<IssueActor & { readonly id: string }>;
  readonly truncated: boolean;
}

export interface IssueScopeTarget {
  readonly cwd: string;
  readonly host: string;
  readonly scope: string;
}

export interface IssueTarget extends IssueScopeTarget {
  readonly key: string;
}

export type IssueInvolvementFilter =
  | { readonly involvement: "all" }
  | { readonly involvement: "assigned" | "authored" | "mentioned"; readonly viewer: string };

export type ListIssuesInput = IssueScopeTarget &
  IssueInvolvementFilter & {
    readonly state: "all" | "open" | "closed";
    readonly limit: number;
    readonly query?: string | undefined;
    readonly labels?: ReadonlyArray<string> | undefined;
    readonly assignee?: string | undefined;
    readonly sort: "updated" | "created";
    readonly cursor?: string | undefined;
    readonly refresh?: boolean | undefined;
  };

export interface ProbeResult {
  readonly account: string;
  readonly workspace?: string | undefined;
  readonly scopes: ReadonlyArray<IssueTrackerScope>;
}

/** Each method's input and what its Effect gives back. */
export interface Operations {
  probe: [IssueTrackerCredential, ProbeResult];
  getViewer: [{ readonly cwd: string; readonly host: string }, string];
  listIssues: [ListIssuesInput, { readonly items: ReadonlyArray<TrackerIssueSummary>; readonly nextCursor: string | null }];
  getIssue: [IssueTarget, TrackerIssueDetail];
  getIssueLink: [IssueTarget, Pick<TrackerIssueSummary, "title" | "url" | "displayKey">];
  getComments: [IssueTarget & { readonly cursor: string }, { readonly comments: ReadonlyArray<IssueComment>; readonly nextCursor: string | null }];
  create: [
    IssueScopeTarget & {
      readonly title: string;
      readonly body: string;
      readonly labels: ReadonlyArray<string>;
      readonly assignees: ReadonlyArray<string>;
    },
    { readonly key: string; readonly displayKey: string; readonly url: string },
  ];
  comment: [IssueTarget & { readonly body: string }, void];
  update: [
    IssueTarget & {
      readonly title?: string | undefined;
      readonly body?: string | undefined;
      readonly labels?: ReadonlyArray<string> | undefined;
      readonly assignees?: ReadonlyArray<string> | undefined;
    },
    void,
  ];
  setState: [IssueTarget & { readonly state: string }, void];
  listCandidates: [IssueScopeTarget & { readonly query?: string | undefined }, IssueCandidates];
}

export type Method = Exclude<keyof Operations, "probe">;

export type StandaloneIssueTracker = { readonly [K in Method]: (input: Operations[K][0]) => Effect<Operations[K][1]> } & {
  readonly kind: string;
  readonly capabilities: IssueCapabilities;
  readonly standalone: StandaloneIssueTrackerDescriptor;
  readonly parseIssueUrl: (
    url: URL,
  ) => { readonly host: string; readonly workspace: string; readonly scope: string; readonly key: string } | null;
  readonly probeCredential: (credential: IssueTrackerCredential) => Effect<ProbeResult>;
};
