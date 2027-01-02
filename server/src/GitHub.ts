import { App } from "@octokit/app";
import { Octokit } from "@octokit/core";
import {
  Clock,
  Config,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Ref,
  Schema,
  Semaphore,
} from "effect";
import { HttpClient } from "effect/http";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { GitHubError, UnknownRepository } from "./api/GitHubErrors.ts";

export { GitHubError, UnknownRepository };

export interface Repository {
  // The name is "owner/name".
  readonly fullName: string;
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly cloneUrl: string;
  readonly appId: number;
  readonly appSlug: string;
  // Each request carries the installation token and gets a new token before the token expires.
  readonly octokit: Octokit;
  // The token is valid for one more minute or longer.
  token(): Effect.Effect<string, GitHubError>;
  // The token can only read: contents, issues, pull requests, checks, actions and metadata.
  readToken(): Effect.Effect<string, GitHubError>;
}

interface Entry {
  readonly etag: string;
  readonly headers: Headers;
  readonly body: ArrayBuffer;
  readonly usedAt: number;
}

interface Token {
  readonly token: string;
  readonly expiresAt: number;
}

interface State {
  readonly repositories: ReadonlyArray<Repository>;
  readonly readAt: Option.Option<number>;
  // The key of a token is the installation id and "write" or "read".
  readonly tokens: ReadonlyMap<string, Token>;
  // The key of an entry is the installation id, the URL and the Accept header, because one URL can give different
  // bodies.
  readonly entries: ReadonlyMap<string, Entry>;
}

interface Reply {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly body: ArrayBuffer;
}

const AppRow = Schema.Struct({
  appId: Schema.Number,
  slug: Schema.String,
  privateKey: Schema.String,
});

const callLimit = Duration.minutes(5);
const entryLife = Duration.hours(1);
const tokenMargin = Duration.minutes(1);
const pageSize = 100;

const databaseError = (cause: SqlError.SqlError | Schema.SchemaError) =>
  Effect.fail(new DatabaseError({ cause }));

export const attempt = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new GitHubError({ cause }) });

const AnswerStatus = Schema.Struct({ status: Schema.Finite });

const RateLimitSigns = Schema.Struct({
  response: Schema.Struct({
    headers: Schema.Struct({ "x-ratelimit-remaining": Schema.optional(Schema.String) }),
    data: Schema.Struct({ documentation_url: Schema.optional(Schema.String) }),
  }),
});

export const statusOf = (error: GitHubError) =>
  Option.map(Schema.decodeUnknownOption(AnswerStatus)(error.cause), ({ status }) => status);

// A call that GitHub refused with a 4xx status, for example for a missing permission, gets no second try. A primary
// and a secondary rate limit answer 403 or 429 too, and the next run tries their call again. The primary limit has
// the header x-ratelimit-remaining 0. The secondary limit has a documentation_url that ends with #abuse-rate-limits
// or secondary-rate-limits.
export const refusedByGitHub = (error: GitHubError) =>
  Option.match(statusOf(error), {
    onNone: () => false,
    onSome: (status) => {
      const limited =
        (status === 403 || status === 429) &&
        Option.match(Schema.decodeUnknownOption(RateLimitSigns)(error.cause), {
          onNone: () => false,
          onSome: ({ response }) =>
            response.headers["x-ratelimit-remaining"] === "0" ||
            (response.data.documentation_url?.endsWith("#abuse-rate-limits") ?? false) ||
            (response.data.documentation_url?.endsWith("secondary-rate-limits") ?? false),
        });
      return status < 500 && !limited;
    },
  });

const toResponse = (reply: Reply) =>
  new Response(reply.body.byteLength === 0 ? null : reply.body, {
    status: reply.status,
    statusText: reply.statusText,
    headers: reply.headers,
  });

export class GitHub extends Context.Service<
  GitHub,
  {
    repositories(): Effect.Effect<ReadonlyArray<Repository>, DatabaseError>;
    repository(fullName: string): Effect.Effect<Repository, DatabaseError | UnknownRepository>;
  }
>()("mobius/server/GitHub") {
  static readonly layer = Layer.effect(
    GitHub,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const apiUrl = yield* Config.String("MOBIUS_GITHUB_API_URL");
      const pollInterval = yield* Config.Int("MOBIUS_POLL_SECONDS").pipe(
        Config.map(Duration.seconds),
      );
      const context = yield* Effect.context();
      const run = Effect.runPromiseWith(context);

      const state = yield* Ref.make<State>({
        repositories: [],
        readAt: Option.none(),
        tokens: new Map(),
        entries: new Map(),
      });
      const refreshLock = yield* Semaphore.make(1);
      const tokenLock = yield* Semaphore.make(1);

      const listApps = SqlSchema.findAll({
        Request: Schema.Void,
        Result: AppRow,
        execute: () =>
          sql`SELECT app_id AS appId, slug, private_key AS privateKey FROM github_apps ORDER BY app_id`,
      });

      const send = Effect.fn("GitHub.send")(
        function* (url: string, init: RequestInit) {
          return yield* Effect.tryPromise({
            try: async (signal): Promise<Reply> => {
              const answer = await fetch(url, {
                ...init,
                signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
              });
              return {
                status: answer.status,
                statusText: answer.statusText,
                headers: answer.headers,
                body: await answer.arrayBuffer(),
              };
            },
            catch: (cause) => new GitHubError({ cause }),
          });
        },
        Effect.timeoutOrElse({
          duration: callLimit,
          orElse: () =>
            Effect.fail(new GitHubError({ cause: "The call took more than 5 minutes." })),
        }),
      );

      const conditional = Effect.fn("GitHub.conditional")(function* (
        installation: number,
        url: string,
        init: RequestInit,
      ) {
        const headers = new Headers(init.headers);
        if (init.method !== "GET" || headers.has("if-none-match")) {
          return yield* send(url, init);
        }
        const key = `${installation}\n${url}\n${headers.get("accept")}`;
        const now = yield* Clock.currentTimeMillis;
        const entry = yield* Ref.modify(state, (current) => {
          const entries = new Map(
            [...current.entries].filter(
              ([, kept]) => now - kept.usedAt < Duration.toMillis(entryLife),
            ),
          );
          const found = entries.get(key);
          if (found !== undefined) {
            entries.set(key, { ...found, usedAt: now });
          }
          return [found, { ...current, entries }];
        });
        if (entry !== undefined) {
          headers.set("if-none-match", entry.etag);
        }
        const reply = yield* send(url, { ...init, headers });
        const etag = reply.headers.get("etag");
        if (reply.status === 304 && entry !== undefined) {
          const kept = new Headers(entry.headers);
          for (const [name, value] of reply.headers) {
            if (name.startsWith("x-ratelimit-")) {
              kept.set(name, value);
            }
          }
          return { status: 200, statusText: "OK", headers: kept, body: entry.body };
        }
        if (reply.status === 200 && etag !== null) {
          yield* Ref.update(state, (current) => ({
            ...current,
            entries: new Map(current.entries).set(key, {
              etag,
              headers: new Headers(reply.headers),
              body: reply.body,
              usedAt: now,
            }),
          }));
        }
        return reply;
      });

      const cachedToken = Effect.fn("GitHub.cachedToken")(function* (key: string) {
        const now = yield* Clock.currentTimeMillis;
        const { tokens } = yield* Ref.get(state);
        const found = tokens.get(key);
        return found !== undefined && found.expiresAt - now > Duration.toMillis(tokenMargin)
          ? found.token
          : undefined;
      });

      const installationToken = Effect.fn("GitHub.installationToken")(function* (
        app: App,
        installation: number,
        read: boolean,
      ) {
        const key = `${installation}:${read ? "read" : "write"}`;
        const cached = yield* cachedToken(key);
        if (cached !== undefined) {
          return cached;
        }
        return yield* tokenLock.withPermits(1)(
          Effect.gen(function* () {
            const again = yield* cachedToken(key);
            if (again !== undefined) {
              return again;
            }
            const created = yield* attempt(() =>
              app.octokit.request("POST /app/installations/{installation_id}/access_tokens", {
                installation_id: installation,
                permissions: read
                  ? {
                      contents: "read",
                      issues: "read",
                      pull_requests: "read",
                      checks: "read",
                      actions: "read",
                      metadata: "read",
                    }
                  : undefined,
              }),
            );
            const expiresAt = yield* Schema.decodeEffect(Schema.DateTimeUtcFromString)(
              created.data.expires_at,
            ).pipe(Effect.mapError((cause) => new GitHubError({ cause })));
            yield* Ref.update(state, (current) => ({
              ...current,
              tokens: new Map(current.tokens).set(key, {
                token: created.data.token,
                expiresAt: DateTime.toEpochMillis(expiresAt),
              }),
            }));
            return created.data.token;
          }),
        );
      });

      const pages = Effect.fn("GitHub.pages")(function* <A>(
        read: (page: number) => Effect.Effect<ReadonlyArray<A>, GitHubError>,
      ) {
        const all: Array<A> = [];
        for (let page = 1; ; page++) {
          const items = yield* read(page);
          all.push(...items);
          if (items.length < pageSize) {
            return all;
          }
        }
      });

      const readApp = Effect.fn("GitHub.readApp")(function* (row: typeof AppRow.Type) {
        const application = yield* Effect.try({
          try: () =>
            new App({
              appId: row.appId,
              privateKey: row.privateKey,
              Octokit: Octokit.defaults({
                baseUrl: apiUrl,
                request: {
                  fetch: (url: string, init: RequestInit) =>
                    run(send(url, init).pipe(Effect.map(toResponse)), {
                      signal: init.signal ?? undefined,
                    }),
                },
              }),
            }),
          catch: (cause) => new GitHubError({ cause }),
        });
        const installations = yield* pages((page) =>
          attempt(() =>
            application.octokit.request("GET /app/installations", { per_page: pageSize, page }),
          ).pipe(Effect.map((response) => response.data)),
        );
        const found: Array<Repository> = [];
        for (const installation of installations) {
          const octokit = new Octokit({
            baseUrl: apiUrl,
            request: {
              fetch: (url: string, init: RequestInit) =>
                run(
                  Effect.gen(function* () {
                    const headers = new Headers(init.headers);
                    headers.set(
                      "authorization",
                      `token ${yield* installationToken(application, installation.id, false)}`,
                    );
                    return toResponse(
                      yield* conditional(installation.id, url, { ...init, headers }),
                    );
                  }),
                  { signal: init.signal ?? undefined },
                ),
            },
          });
          const repositories = yield* pages((page) =>
            attempt(() =>
              octokit.request("GET /installation/repositories", { per_page: pageSize, page }),
            ).pipe(Effect.map((response) => response.data.repositories)),
          );
          for (const repository of repositories) {
            found.push({
              fullName: repository.full_name,
              owner: repository.owner.login,
              name: repository.name,
              defaultBranch: repository.default_branch,
              cloneUrl: repository.clone_url,
              appId: row.appId,
              appSlug: row.slug,
              octokit,
              token: () => installationToken(application, installation.id, false),
              readToken: () => installationToken(application, installation.id, true),
            });
          }
        }
        return found;
      });

      const refresh = Effect.fn("GitHub.refresh")(function* () {
        const apps = yield* listApps().pipe(
          Effect.catchTags({
            SqlError: databaseError,
            SchemaError: databaseError,
          }),
        );
        const { repositories: last } = yield* Ref.get(state);
        const read = yield* Effect.forEach(apps, (app) =>
          readApp(app).pipe(
            Effect.catchTag("GitHubError", (error) =>
              Effect.logWarning("The read of the repositories of a GitHub App failed.").pipe(
                Effect.annotateLogs({ app: app.slug, error: String(error.cause) }),
                Effect.as(last.filter((repository) => repository.appId === app.appId)),
              ),
            ),
          ),
        );
        const now = yield* Clock.currentTimeMillis;
        yield* Ref.update(state, (current) => ({
          ...current,
          repositories: read.flat(),
          readAt: Option.some(now),
        }));
      });

      const repositories = Effect.fn("GitHub.repositories")(function* () {
        const now = yield* Clock.currentTimeMillis;
        const { readAt } = yield* Ref.get(state);
        if (Option.isNone(readAt) || now - readAt.value >= Duration.toMillis(pollInterval)) {
          yield* refresh();
        }
        return (yield* Ref.get(state)).repositories;
      }, refreshLock.withPermits(1));

      const repository = Effect.fn("GitHub.repository")(function* (fullName: string) {
        const found = (yield* repositories()).find((candidate) => candidate.fullName === fullName);
        return found ?? (yield* new UnknownRepository({ fullName }));
      });

      return GitHub.of({ repositories, repository });
    }),
  );
}

export const isGone = (cause: unknown) =>
  Predicate.hasProperty(cause, "status") && (cause.status === 404 || cause.status === 410);

const listPages = Effect.fn("GitHub.listPages")(function* <A>(
  read: (page: number) => Effect.Effect<ReadonlyArray<A>, GitHubError>,
) {
  const all: Array<A> = [];
  for (let page = 1; ; page++) {
    const items = yield* read(page);
    all.push(...items);
    if (items.length < pageSize) {
      return all;
    }
  }
});

// issue gives the issue or the pull request number, or none when the repository has no such issue.
export const issue = Effect.fn("GitHub.issue")(function* (repository: Repository, number: number) {
  return yield* attempt(() =>
    repository.octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}", {
      owner: repository.owner,
      repo: repository.name,
      issue_number: number,
    }),
  ).pipe(
    Effect.map((response) => Option.some(response.data)),
    Effect.catchTag("GitHubError", (error) =>
      isGone(error.cause) ? Effect.succeed(Option.none()) : Effect.fail(error),
    ),
  );
});

// parentIssue gives the parent issue of the issue number, or none when it has no parent.
export const parentIssue = Effect.fn("GitHub.parentIssue")(function* (
  repository: Repository,
  number: number,
) {
  return yield* attempt(() =>
    repository.octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}/parent", {
      owner: repository.owner,
      repo: repository.name,
      issue_number: number,
    }),
  ).pipe(
    Effect.map((response) => Option.some(response.data)),
    Effect.catchTag("GitHubError", (error) =>
      isGone(error.cause) ? Effect.succeed(Option.none()) : Effect.fail(error),
    ),
  );
});

// issueBlockedBy gives the issues that block the issue number. It gives none when the repository has no such issue.
export const issueBlockedBy = Effect.fn("GitHub.issueBlockedBy")(function* (
  repository: Repository,
  number: number,
) {
  return yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request(
        "GET /repos/{owner}/{repo}/issues/{issue_number}/dependencies/blocked_by",
        {
          owner: repository.owner,
          repo: repository.name,
          issue_number: number,
          per_page: pageSize,
          page,
        },
      ),
    ).pipe(Effect.map((response) => response.data)),
  ).pipe(
    Effect.catchTag("GitHubError", (error) =>
      isGone(error.cause) ? Effect.succeed([]) : Effect.fail(error),
    ),
  );
});

// subIssues gives the sub-issues of the issue number.
export const subIssues = Effect.fn("GitHub.subIssues")(function* (
  repository: Repository,
  number: number,
) {
  return yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", {
        owner: repository.owner,
        repo: repository.name,
        issue_number: number,
        per_page: pageSize,
        page,
      }),
    ).pipe(Effect.map((response) => response.data)),
  );
});

// pullRequestBody gives the description of the pull request number.
export const pullRequestBody = Effect.fn("GitHub.pullRequestBody")(function* (
  repository: Repository,
  number: number,
) {
  const response = yield* attempt(() =>
    repository.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
      owner: repository.owner,
      repo: repository.name,
      pull_number: number,
    }),
  );
  return response.data.body ?? "";
});

// pullRequest gives the pull request number.
export const pullRequest = Effect.fn("GitHub.pullRequest")(function* (
  repository: Repository,
  number: number,
) {
  const response = yield* attempt(() =>
    repository.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
      owner: repository.owner,
      repo: repository.name,
      pull_number: number,
    }),
  );
  return response.data;
});

// updatePullRequestBranch merges the base branch of the pull request number into its head branch, if the head is sha.
// GitHub answers 202 Accepted when it starts the update, which is a success.
export const updatePullRequestBranch = Effect.fn("GitHub.updatePullRequestBranch")(function* (
  repository: Repository,
  number: number,
  sha: string,
) {
  yield* attempt(() =>
    repository.octokit.request("PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch", {
      owner: repository.owner,
      repo: repository.name,
      pull_number: number,
      expected_head_sha: sha,
    }),
  );
});

// markReadyForReview makes the draft pull request with the GraphQL node id ready for review.
export const markReadyForReview = Effect.fn("GitHub.markReadyForReview")(function* (
  repository: Repository,
  id: string,
) {
  yield* attempt(() =>
    repository.octokit.graphql(
      "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }",
      { id },
    ),
  );
});

// setPullRequestBody replaces the description of the pull request number.
export const setPullRequestBody = Effect.fn("GitHub.setPullRequestBody")(function* (
  repository: Repository,
  number: number,
  body: string,
) {
  yield* attempt(() =>
    repository.octokit.request("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", {
      owner: repository.owner,
      repo: repository.name,
      pull_number: number,
      body,
    }),
  );
});

// openIssuesWithLabel gives the open issues with the label. It gives no pull request.
export const openIssuesWithLabel = Effect.fn("GitHub.openIssuesWithLabel")(function* (
  repository: Repository,
  label: string,
) {
  const issues = yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request("GET /repos/{owner}/{repo}/issues", {
        owner: repository.owner,
        repo: repository.name,
        state: "open",
        labels: label,
        per_page: pageSize,
        page,
      }),
    ).pipe(Effect.map((response) => response.data)),
  );
  return issues.filter((found) => found.pull_request === undefined);
});

// issueEvents gives the events of the issue number, the oldest first.
export const issueEvents = Effect.fn("GitHub.issueEvents")(function* (
  repository: Repository,
  number: number,
) {
  return yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}/events", {
        owner: repository.owner,
        repo: repository.name,
        issue_number: number,
        per_page: pageSize,
        page,
      }),
    ).pipe(Effect.map((response) => response.data)),
  );
});

const TreeEventIssue = Schema.Struct({
  number: Schema.Int,
  repository_url: Schema.optional(Schema.NullOr(Schema.String)),
  repository: Schema.optional(
    Schema.NullOr(Schema.Struct({ full_name: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
});

const TreeEvent = Schema.Struct({
  id: Schema.Int,
  event: Schema.String,
  actor: Schema.optional(Schema.NullOr(Schema.Struct({ login: Schema.String }))),
  created_at: Schema.String,
  parent_issue: Schema.optional(Schema.NullOr(TreeEventIssue)),
  sub_issue: Schema.optional(Schema.NullOr(TreeEventIssue)),
  blocked_by: Schema.optional(Schema.NullOr(TreeEventIssue)),
});

export type TreeEvent = typeof TreeEvent.Type;

// treeEventRepository gives the full name of the repository of the other issue of a sub-issue or blocker event, or
// fallback when GitHub gave none.
export const treeEventRepository = (
  found: typeof TreeEventIssue.Type,
  fallback: string,
): string => {
  const fullName = found.repository?.full_name;
  if (fullName !== undefined && fullName !== null && fullName !== "") {
    return fullName;
  }
  const url = found.repository_url ?? "";
  const start = url.indexOf("/repos/");
  return start >= 0 && url.length > start + "/repos/".length
    ? url.slice(start + "/repos/".length)
    : fallback;
};

// treeEvents gives the events of the issue number with the sub-issue and blocker issue objects, the oldest first. It
// gives none when the repository has no such issue.
export const treeEvents = Effect.fn("GitHub.treeEvents")(function* (
  repository: Repository,
  number: number,
) {
  return yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}/events", {
        owner: repository.owner,
        repo: repository.name,
        issue_number: number,
        per_page: pageSize,
        page,
      }),
    ).pipe(
      Effect.flatMap((response) =>
        Schema.decodeUnknownEffect(Schema.Array(TreeEvent))(response.data).pipe(
          Effect.mapError((cause) => new GitHubError({ cause })),
        ),
      ),
    ),
  ).pipe(
    Effect.catchTag("GitHubError", (error) =>
      isGone(error.cause) ? Effect.succeed([]) : Effect.fail(error),
    ),
  );
});

const BodyEditPage = Schema.Struct({
  repository: Schema.Struct({
    issue: Schema.Struct({
      page: Schema.Struct({
        nodes: Schema.Array(Schema.Struct({ editedAt: Schema.String, diff: Schema.String })),
        pageInfo: Schema.Struct({
          hasNextPage: Schema.Boolean,
          endCursor: Schema.NullOr(Schema.String),
        }),
      }),
    }),
  }),
});

const bodyEditsQuery = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      page: userContentEdits(first: 100, after: $after) {
        nodes { editedAt diff }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

// issueBodyEdits gives the edits of the body of the issue number, the newest first. diff is the full body after the
// edit. An issue with no edit has none.
export const issueBodyEdits = Effect.fn("GitHub.issueBodyEdits")(function* (
  repository: Repository,
  number: number,
) {
  const edits: Array<{ readonly editedAt: string; readonly diff: string }> = [];
  let after: string | null = null;
  while (true) {
    const cursor: string | null = after;
    const data: unknown = yield* attempt(() =>
      repository.octokit.graphql(bodyEditsQuery, {
        owner: repository.owner,
        name: repository.name,
        number,
        after: cursor,
      }),
    );
    const { page } = (yield* Schema.decodeUnknownEffect(BodyEditPage)(data).pipe(
      Effect.mapError((cause) => new GitHubError({ cause })),
    )).repository.issue;
    edits.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) {
      return edits;
    }
    after = page.pageInfo.endCursor;
  }
});

const projectLabel = "mobius:project";

// issueFields gives the columns of the row of issues for the issue, and its sorted label names. github holds the id and
// the label names.
export const issueFields = (found: {
  readonly id: number | bigint;
  readonly title: string;
  readonly body?: string | null;
  readonly state: string;
  readonly user?: { readonly login: string } | null;
  readonly labels: ReadonlyArray<string | { readonly name?: string }>;
}) => {
  const labels = found.labels
    .map((label) => (typeof label === "string" ? label : (label.name ?? "")))
    .toSorted();
  return {
    title: found.title,
    body: found.body ?? "",
    state: found.state,
    author: found.user?.login ?? "",
    kind: labels.includes(projectLabel) ? "project" : "task",
    github: JSON.stringify({ id: found.id, labels }),
    labels,
  };
};

const pad2 = (value: number) => String(value).padStart(2, "0");

// formatRfc3339Seconds formats time as UTC YYYY-MM-DDTHH:MM:SSZ. GitHub comment queries reject sub-second or zero dates.
export const formatRfc3339Seconds = (time: DateTime.Utc) => {
  const parts = DateTime.toPartsUtc(time);
  return `${String(parts.year).padStart(4, "0")}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}:${pad2(parts.second)}Z`;
};

// listLabels gives all labels of repository.
export const listLabels = Effect.fn("GitHub.listLabels")(function* (repository: Repository) {
  return yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request("GET /repos/{owner}/{repo}/labels", {
        owner: repository.owner,
        repo: repository.name,
        per_page: pageSize,
        page,
      }),
    ).pipe(Effect.map((response) => response.data)),
  );
});

// createLabel creates a label in repository.
export const createLabel = Effect.fn("GitHub.createLabel")(function* (
  repository: Repository,
  label: { readonly name: string; readonly color: string; readonly description: string },
) {
  yield* attempt(() =>
    repository.octokit.request("POST /repos/{owner}/{repo}/labels", {
      owner: repository.owner,
      repo: repository.name,
      name: label.name,
      color: label.color,
      description: label.description,
    }),
  );
});

// updateLabel sets the color of an existing label in repository.
export const updateLabel = Effect.fn("GitHub.updateLabel")(function* (
  repository: Repository,
  name: string,
  color: string,
) {
  yield* attempt(() =>
    repository.octokit.request("PATCH /repos/{owner}/{repo}/labels/{name}", {
      owner: repository.owner,
      repo: repository.name,
      name,
      color,
    }),
  );
});

// commentsSince gives the conversation comments of all issues and pull requests of repository that changed at or
// after since, or all comments when since is none.
export const commentsSince = Effect.fn("GitHub.commentsSince")(function* (
  repository: Repository,
  since: Option.Option<DateTime.Utc>,
) {
  return yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request("GET /repos/{owner}/{repo}/issues/comments", {
        owner: repository.owner,
        repo: repository.name,
        sort: "updated",
        direction: "asc",
        ...(Option.isSome(since) ? { since: formatRfc3339Seconds(since.value) } : {}),
        per_page: pageSize,
        page,
      }),
    ).pipe(Effect.map((response) => response.data)),
  );
});

// reviewCommentsSince gives the review comments of all pull requests of repository that changed at or after since, or
// all review comments when since is none.
export const reviewCommentsSince = Effect.fn("GitHub.reviewCommentsSince")(function* (
  repository: Repository,
  since: Option.Option<DateTime.Utc>,
) {
  return yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request("GET /repos/{owner}/{repo}/pulls/comments", {
        owner: repository.owner,
        repo: repository.name,
        sort: "updated",
        direction: "asc",
        ...(Option.isSome(since) ? { since: formatRfc3339Seconds(since.value) } : {}),
        per_page: pageSize,
        page,
      }),
    ).pipe(Effect.map((response) => response.data)),
  );
});

// addComment adds a conversation comment to the issue or the pull request number.
export const addComment = Effect.fn("GitHub.addComment")(function* (
  repository: Repository,
  number: number,
  body: string,
) {
  const response = yield* attempt(() =>
    repository.octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
      owner: repository.owner,
      repo: repository.name,
      issue_number: number,
      body,
    }),
  );
  return { id: Number(response.data.id), url: response.data.html_url };
});

// replyToReviewComment adds a reply to the review thread of the pull request number that starts with the comment root.
export const replyToReviewComment = Effect.fn("GitHub.replyToReviewComment")(function* (
  repository: Repository,
  number: number,
  root: number,
  body: string,
) {
  const response = yield* attempt(() =>
    repository.octokit.request(
      "POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies",
      {
        owner: repository.owner,
        repo: repository.name,
        pull_number: number,
        comment_id: root,
        body,
      },
    ),
  );
  return { id: Number(response.data.id), url: response.data.html_url };
});

// updateComment replaces the body of the conversation comment id of an issue or a pull request.
export const updateComment = Effect.fn("GitHub.updateComment")(function* (
  repository: Repository,
  id: number,
  body: string,
) {
  yield* attempt(() =>
    repository.octokit.request("PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}", {
      owner: repository.owner,
      repo: repository.name,
      comment_id: id,
      body,
    }),
  );
});

// issueComments gives the conversation comments of the issue or the pull request number.
export const issueComments = Effect.fn("GitHub.issueComments")(function* (
  repository: Repository,
  number: number,
) {
  return yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        owner: repository.owner,
        repo: repository.name,
        issue_number: number,
        per_page: pageSize,
        page,
      }),
    ).pipe(Effect.map((response) => response.data)),
  );
});

// reviewComments gives the review comments of the pull request number.
export const reviewComments = Effect.fn("GitHub.reviewComments")(function* (
  repository: Repository,
  number: number,
) {
  return yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/comments", {
        owner: repository.owner,
        repo: repository.name,
        pull_number: number,
        per_page: pageSize,
        page,
      }),
    ).pipe(Effect.map((response) => response.data)),
  );
});

const ThreadNodes = Schema.Struct({
  nodes: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      isResolved: Schema.Boolean,
      comments: Schema.Struct({
        nodes: Schema.Array(Schema.Struct({ databaseId: Schema.NullOr(Schema.Int) })),
      }),
    }),
  ),
  pageInfo: Schema.Struct({
    hasNextPage: Schema.Boolean,
    endCursor: Schema.NullOr(Schema.String),
  }),
});

const FirstThreads = (alias: string) =>
  Schema.Struct({
    repository: Schema.Struct({
      [alias]: Schema.NullOr(Schema.Struct({ id: Schema.String, reviewThreads: ThreadNodes })),
    }),
  });

const NextThreads = Schema.Struct({
  node: Schema.Struct({ page: ThreadNodes }),
});

const threadFields = "id isResolved comments(first: 1) { nodes { databaseId } }";
const pageFields = "pageInfo { hasNextPage endCursor }";

// reviewThreads gives the review threads of the pull request number: the GraphQL node id, the id of the first comment
// and whether the thread is resolved.
export const reviewThreads = Effect.fn("GitHub.reviewThreads")(function* (
  repository: Repository,
  number: number,
) {
  const alias = `pr${number}`;
  const first = yield* attempt(() =>
    repository.octokit.graphql(
      `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${alias}: pullRequest(number: ${number}) { id reviewThreads(first: 100) { nodes { ${threadFields} } ${pageFields} } } } }`,
      { owner: repository.owner, name: repository.name },
    ),
  ).pipe(
    Effect.flatMap((data) =>
      Schema.decodeUnknownEffect(FirstThreads(alias))(data).pipe(
        Effect.mapError((cause) => new GitHubError({ cause })),
      ),
    ),
  );
  const found = first.repository[alias];
  if (found === null || found === undefined) {
    return yield* new GitHubError({ cause: "GitHub gave no pull request" });
  }
  const threads: Array<{
    readonly id: string;
    readonly comment: number;
    readonly resolved: boolean;
  }> = [];
  let page: typeof ThreadNodes.Type = found.reviewThreads;
  while (true) {
    for (const thread of page.nodes) {
      const root = thread.comments.nodes[0]?.databaseId;
      if (root !== null && root !== undefined) {
        threads.push({ id: thread.id, comment: root, resolved: thread.isResolved });
      }
    }
    if (!page.pageInfo.hasNextPage) {
      return threads;
    }
    const cursor = page.pageInfo.endCursor;
    page = yield* attempt(() =>
      repository.octokit.graphql(
        `query($id: ID!, $after: String) { node(id: $id) { ... on PullRequest { page: reviewThreads(first: 100, after: $after) { nodes { ${threadFields} } ${pageFields} } } } }`,
        { id: found.id, after: cursor },
      ),
    ).pipe(
      Effect.flatMap((data) =>
        Schema.decodeUnknownEffect(NextThreads)(data).pipe(
          Effect.mapError((cause) => new GitHubError({ cause })),
        ),
      ),
      Effect.map((next) => next.node.page),
    );
  }
});

// resolveReviewThread resolves the review thread with the GraphQL node id.
export const resolveReviewThread = Effect.fn("GitHub.resolveReviewThread")(function* (
  repository: Repository,
  id: string,
) {
  yield* attempt(() =>
    repository.octokit.graphql(
      "mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { clientMutationId } }",
      { id },
    ),
  );
});

const ClosingIssues = Schema.Struct({
  repository: Schema.Record(
    Schema.String,
    Schema.NullOr(
      Schema.Struct({
        closingIssuesReferences: Schema.Struct({
          nodes: Schema.Array(Schema.Struct({ number: Schema.Int })),
        }),
      }),
    ),
  ),
});

const PartialClosingIssues = Schema.Struct({
  data: ClosingIssues,
  errors: Schema.Array(
    Schema.Struct({ type: Schema.optional(Schema.String), message: Schema.String }),
  ),
});

// commitMessages gives the message of each commit of Mobius after the commit base up to the commit head, the oldest
// first. The repository only gives the access.
export const commitMessages = Effect.fn("GitHub.commitMessages")(function* (
  repository: Repository,
  base: string,
  head: string,
) {
  const commits = yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
        owner: "Mobius-Toolkit",
        repo: "Mobius",
        basehead: `${base}...${head}`,
        per_page: pageSize,
        page,
      }),
    ).pipe(Effect.map((response) => response.data.commits)),
  );
  return commits.map((commit) => commit.commit.message);
});

// compare gives the status and the commits of base...head, and the files of the first page. GitHub gives up to 300
// files on that page.
export const compare = Effect.fn("GitHub.compare")(function* (
  repository: Repository,
  base: string,
  head: string,
) {
  const read = (page: number) =>
    attempt(() =>
      repository.octokit.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
        owner: repository.owner,
        repo: repository.name,
        basehead: `${base}...${head}`,
        per_page: pageSize,
        page,
      }),
    );
  const first = yield* read(1);
  const commits = [...first.data.commits];
  let last = first.data.commits.length;
  for (let page = 2; last === pageSize; page++) {
    const next = yield* read(page);
    commits.push(...next.data.commits);
    last = next.data.commits.length;
  }
  return { status: first.data.status, commits, files: first.data.files ?? [] };
});

// commitFiles gives the names of the files that the commit sha changes. It reads one page.
export const commitFiles = Effect.fn("GitHub.commitFiles")(function* (
  repository: Repository,
  sha: string,
) {
  const response = yield* attempt(() =>
    repository.octokit.request("GET /repos/{owner}/{repo}/commits/{ref}", {
      owner: repository.owner,
      repo: repository.name,
      ref: sha,
      per_page: 300,
    }),
  );
  return (response.data.files ?? []).map((file) => file.filename);
});

// pullRequestFiles gives the names of the files that the pull request number changes.
export const pullRequestFiles = Effect.fn("GitHub.pullRequestFiles")(function* (
  repository: Repository,
  number: number,
) {
  const files = yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/files", {
        owner: repository.owner,
        repo: repository.name,
        pull_number: number,
        per_page: pageSize,
        page,
      }),
    ).pipe(Effect.map((response) => response.data)),
  );
  return files.map((file) => file.filename);
});

// closingIssues gives the numbers of the issues that each pull request of Mobius in numbers closes, with one GraphQL
// call. A number that is not a pull request has no closed issue. The repository only gives the access.
export const closingIssues = Effect.fn("GitHub.closingIssues")(function* (
  repository: Repository,
  numbers: ReadonlyArray<number>,
) {
  const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {${numbers
    .map(
      (number) =>
        ` pr${number}: pullRequest(number: ${number}) { closingIssuesReferences(first: 100) { nodes { number } } }`,
    )
    .join("")} } }`;
  const answered = yield* attempt(() =>
    repository.octokit.graphql(query, { owner: "Mobius-Toolkit", name: "Mobius" }),
  ).pipe(
    Effect.flatMap((data) =>
      Schema.decodeUnknownEffect(ClosingIssues)(data).pipe(
        Effect.mapError((cause) => new GitHubError({ cause })),
      ),
    ),
    Effect.catchTag("GitHubError", (error) =>
      Option.match(Schema.decodeUnknownOption(PartialClosingIssues)(error.cause), {
        onNone: () => Effect.fail(error),
        onSome: (partial) =>
          partial.errors.every((failure) => failure.type === "NOT_FOUND")
            ? Effect.succeed(partial.data)
            : Effect.fail(error),
      }),
    ),
  );
  const closing = new Map<number, ReadonlyArray<number>>();
  for (const number of numbers) {
    const node = answered.repository[`pr${number}`];
    if (node !== null && node !== undefined) {
      closing.set(
        number,
        node.closingIssuesReferences.nodes.map((closed) => closed.number),
      );
    }
  }
  return closing;
});

// checkRuns gives the latest check run of each name on the commit sha.
export const checkRuns = Effect.fn("GitHub.checkRuns")(function* (
  repository: Repository,
  sha: string,
) {
  return yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", {
        owner: repository.owner,
        repo: repository.name,
        ref: sha,
        per_page: pageSize,
        page,
      }),
    ).pipe(Effect.map((response) => response.data.check_runs)),
  );
});

// workflowRuns gives the workflow runs of GitHub Actions on the commit sha.
export const workflowRuns = Effect.fn("GitHub.workflowRuns")(function* (
  repository: Repository,
  sha: string,
) {
  return yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request("GET /repos/{owner}/{repo}/actions/runs", {
        owner: repository.owner,
        repo: repository.name,
        head_sha: sha,
        per_page: pageSize,
        page,
      }),
    ).pipe(Effect.map((response) => response.data.workflow_runs)),
  );
});

// branchWorkflowRuns gives the first page of the workflow runs of GitHub Actions on the branch.
export const branchWorkflowRuns = Effect.fn("GitHub.branchWorkflowRuns")(function* (
  repository: Repository,
  branch: string,
) {
  const response = yield* attempt(() =>
    repository.octokit.request("GET /repos/{owner}/{repo}/actions/runs", {
      owner: repository.owner,
      repo: repository.name,
      branch,
      per_page: pageSize,
    }),
  );
  return response.data.workflow_runs;
});

// workflowState gives the state of the workflow id, for example "active" or "disabled_manually". It gives "" when GitHub
// does not find the workflow.
export const workflowState = Effect.fn("GitHub.workflowState")(function* (
  repository: Repository,
  id: number,
) {
  return yield* attempt(() =>
    repository.octokit.request("GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}", {
      owner: repository.owner,
      repo: repository.name,
      workflow_id: id,
    }),
  ).pipe(
    Effect.map((response): string => response.data.state),
    Effect.catchTag("GitHubError", (error) =>
      isGone(error.cause) ? Effect.succeed("") : Effect.fail(error),
    ),
  );
});

// workflowRun gives the workflow run id, or none when GitHub does not find it.
export const workflowRun = Effect.fn("GitHub.workflowRun")(function* (
  repository: Repository,
  id: number,
) {
  return yield* attempt(() =>
    repository.octokit.request("GET /repos/{owner}/{repo}/actions/runs/{run_id}", {
      owner: repository.owner,
      repo: repository.name,
      run_id: id,
    }),
  ).pipe(
    Effect.map((response) => Option.some(response.data)),
    Effect.catchTag("GitHubError", (error) =>
      isGone(error.cause) ? Effect.succeed(Option.none()) : Effect.fail(error),
    ),
  );
});

// rerunFailedJobs runs the failed jobs of the workflow run id again. It needs the permission actions: write.
export const rerunFailedJobs = Effect.fn("GitHub.rerunFailedJobs")(function* (
  repository: Repository,
  id: number,
) {
  yield* attempt(() =>
    repository.octokit.request(
      "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs",
      {
        owner: repository.owner,
        repo: repository.name,
        run_id: id,
      },
    ),
  );
});

// addLabel adds the label to the issue number.
export const addLabel = Effect.fn("GitHub.addLabel")(function* (
  repository: Repository,
  number: number,
  label: string,
) {
  yield* attempt(() =>
    repository.octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/labels", {
      owner: repository.owner,
      repo: repository.name,
      issue_number: number,
      labels: [label],
    }),
  );
});

// removeLabel removes the label from the issue number. An issue with no such label is no error.
export const removeLabel = Effect.fn("GitHub.removeLabel")(function* (
  repository: Repository,
  number: number,
  label: string,
) {
  yield* attempt(() =>
    repository.octokit.request("DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}", {
      owner: repository.owner,
      repo: repository.name,
      issue_number: number,
      name: label,
    }),
  ).pipe(
    Effect.catchTag("GitHubError", (error) =>
      isGone(error.cause) ? Effect.void : Effect.fail(error),
    ),
  );
});

// closeIssue closes the issue number with the reason.
export const closeIssue = Effect.fn("GitHub.closeIssue")(function* (
  repository: Repository,
  number: number,
  reason: "completed" | "not_planned",
) {
  yield* attempt(() =>
    repository.octokit.request("PATCH /repos/{owner}/{repo}/issues/{issue_number}", {
      owner: repository.owner,
      repo: repository.name,
      issue_number: number,
      state: "closed",
      state_reason: reason,
    }),
  );
});

// closePullRequest closes the pull request number with no merge.
export const closePullRequest = Effect.fn("GitHub.closePullRequest")(function* (
  repository: Repository,
  number: number,
) {
  yield* attempt(() =>
    repository.octokit.request("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", {
      owner: repository.owner,
      repo: repository.name,
      pull_number: number,
      state: "closed",
    }),
  );
});

// runAttemptJobs gives the first page of the jobs of the attempt of the workflow run.
export const runAttemptJobs = Effect.fn("GitHub.runAttemptJobs")(function* (
  repository: Repository,
  run: number,
  runAttempt: number,
) {
  const response = yield* attempt(() =>
    repository.octokit.request(
      "GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs",
      {
        owner: repository.owner,
        repo: repository.name,
        run_id: run,
        attempt_number: runAttempt,
        per_page: pageSize,
      },
    ),
  );
  return response.data.jobs;
});

// checkRunAnnotations gives the annotations of the check run id.
export const checkRunAnnotations = Effect.fn("GitHub.checkRunAnnotations")(function* (
  repository: Repository,
  id: number,
) {
  return yield* listPages((page) =>
    attempt(() =>
      repository.octokit.request(
        "GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations",
        {
          owner: repository.owner,
          repo: repository.name,
          check_run_id: id,
          per_page: pageSize,
          page,
        },
      ),
    ).pipe(Effect.map((response) => response.data)),
  );
});

// jobLog gives the log of the job of GitHub Actions with the id. The job of a check run of GitHub Actions has the id of
// the check run. The log comes from a link of GitHub that needs no token, so the token does not go to that host. A 4xx
// status of that host, for example for an expired log, is an error that refusedByGitHub accepts.
export const jobLog = Effect.fn("GitHub.jobLog")(function* (repository: Repository, id: number) {
  const link = yield* attempt(() =>
    repository.octokit.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", {
      owner: repository.owner,
      repo: repository.name,
      job_id: id,
      request: { redirect: "manual" },
    }),
  );
  const location = link.headers.location;
  if (location === undefined) {
    return yield* new GitHubError({ cause: `The job log of ${id} has no link.` });
  }
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.get(location).pipe(
    Effect.mapError((cause) => new GitHubError({ cause })),
    Effect.timeoutOrElse({
      duration: callLimit,
      orElse: () => Effect.fail(new GitHubError({ cause: "The call took more than 5 minutes." })),
    }),
  );
  if (response.status >= 400 && response.status < 500) {
    return yield* new GitHubError({ cause: { status: response.status } });
  }
  if (response.status !== 200) {
    return yield* new GitHubError({ cause: `The job log of ${id}: status ${response.status}.` });
  }
  return yield* response.text.pipe(Effect.mapError((cause) => new GitHubError({ cause })));
});
