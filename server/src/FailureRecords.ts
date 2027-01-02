import {
  Config,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Path,
  RegExp as Regex,
  Schema,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { EndCiFailuresResult } from "./api/FailureRecords.ts";
import type { RecordKind } from "./api/IssueCreate.ts";
import {
  GitHub,
  type GitHubError,
  issue,
  pullRequest,
  refusedByGitHub,
  type Repository,
  type UnknownRepository,
  updatePullRequestBranch,
} from "./GitHub.ts";
import type { GoSocketError } from "./GoSocket.ts";
import { RecordIssues } from "./RecordIssues.ts";

// issueBodyBytes is below the limit of GitHub for the body of an issue: 65,536 characters.
export const issueBodyBytes = 60000;
const jobLogLines = 200;
const logTail = 60000;
const failureLinesFormat = (lines: string) => `\n\`\`\`\`\n${lines}\n\`\`\`\`\n`;
const outputHead = "\nEnd of the output:\n\n````\n";
const outputTail = "\n````\n";

// The Diagnoser output has no length bound. These limits, in characters, keep the head of the issue body and the title
// below the limits of GitHub.
const failureReasonChars = 2000;
const failureNameChars = 200;

// noBranchUpdate is the branch_updated_at of a place that got no update. It is older than the window of the places of an
// ended record, so the wait for the merge commit never sees the place.
const noBranchUpdate = "0001-01-01T00:00:00Z";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const byteLength = (text: string) => encoder.encode(text).length;

const cutChars = (text: string, limit: number) => Array.from(text).slice(0, limit).join("");

// tail gives the last count characters of text.
const tail = (text: string, count: number) => {
  const characters = Array.from(text);
  return characters.slice(Math.max(0, characters.length - count)).join("");
};

// jobLogTail gives the last lines of jobLog, at most jobLogLines lines and at most limit bytes. It always keeps the end of
// the last line.
export const jobLogTail = (jobLog: string, limit: number) => {
  const all = jobLog.split("\n");
  const lines = all.slice(Math.max(0, all.length - jobLogLines));
  let size = 0;
  let first = lines.length;
  while (first > 0 && size + byteLength(lines[first - 1] ?? "") + 1 <= limit) {
    first--;
    size += byteLength(lines[first] ?? "") + 1;
  }
  if (first === lines.length) {
    const bytes = encoder.encode(lines[lines.length - 1] ?? "");
    let start = Math.max(0, bytes.length - limit);
    while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) {
      start++;
    }
    return decoder.decode(bytes.slice(start));
  }
  return lines.slice(first).join("\n");
};

const issueLink = (repository: string, number: number) =>
  number === 0 ? "" : `https://github.com/${repository}/issues/${number}`;

const outputSection = (head: string, output: string) =>
  output === ""
    ? head
    : head +
      outputHead +
      jobLogTail(
        output.replace(/\n+$/, ""),
        Math.max(0, issueBodyBytes - byteLength(head) - byteLength(outputHead + outputTail)),
      ) +
      outputTail;

const ciFailureName = (failure: { test: string; location: string; reason: string }) =>
  failure.test !== ""
    ? failure.test
    : failure.location !== ""
      ? failure.location
      : cutChars(failure.reason, 80);

// ciFailureBody gives the body of the issue of failure: the reason, the test, the location, and for each place the pull
// request or the run, the links of the failed jobs and the failed lines. The body has less than issueBodyBytes bytes:
// the lines of a place lose their first lines.
const ciFailureBody = (
  repository: Repository,
  failure: typeof CiFailure.Type,
  places: ReadonlyArray<typeof Place.Type>,
) => {
  let head = `The same CI failure occurs in ${places.length} places.\n\nReason: ${cutChars(failure.reason.trim(), failureReasonChars)}\n`;
  if (failure.test !== "") {
    head += `Test: ${cutChars(failure.test, failureNameChars)}\n`;
  }
  if (failure.location !== "") {
    head += `Location: ${cutChars(failure.location, failureNameChars)}\n`;
  }
  let used = byteLength(head);
  const sections = places.map((place) => {
    let section =
      place.pullRequest !== 0
        ? `\nPull request: https://github.com/${repository.fullName}/pull/${place.pullRequest}\nHead: ${place.head}\n`
        : `\nRun on ${repository.defaultBranch}: ${place.runUrl}\nHead: ${place.head}\n`;
    for (const url of place.jobUrls.split("\n")) {
      if (url !== "") {
        section += `Failed job: ${url}\n`;
      }
    }
    used += byteLength(section) + byteLength(failureLinesFormat(""));
    return section;
  });
  let body = head;
  places.forEach((place, index) => {
    body +=
      (sections[index] ?? "") +
      failureLinesFormat(
        jobLogTail(place.lines, Math.floor(Math.max(0, issueBodyBytes - used) / places.length)),
      );
  });
  return body;
};

const checkTimeoutBody = (timeout: typeof CheckTimeoutRow.Type) =>
  outputSection(
    `The local check \`.mobius/check\` did not end in the time limit.\n\nTask issue: ${issueLink(timeout.repository, timeout.taskIssue)}\nSession: ${timeout.session}\nTime limit: ${timeout.timeout}\n`,
    timeout.output,
  );

const initFailureBody = (failure: typeof InitFailureRow.Type, timeLimit: string) => {
  const reason = failure.result === "timeout" ? "did not end in the time limit" : "failed";
  let head = `The setup script \`.mobius/init\` ${reason}.\n\nRepository: ${failure.repository}\nTask issue: ${issueLink(failure.repository, failure.taskIssue)}\nSession: ${failure.session}\nCommit: ${failure.commitSha}\n`;
  if (failure.result === "timeout") {
    head += `Time limit: ${timeLimit}\n`;
  }
  return outputSection(head, failure.output);
};

const CiFailure = Schema.Struct({
  id: Schema.Int,
  reason: Schema.String,
  test: Schema.String,
  location: Schema.String,
  issue: Schema.Int,
});

const Place = Schema.Struct({
  id: Schema.Int,
  pullRequest: Schema.Int,
  head: Schema.String,
  jobUrls: Schema.String,
  lines: Schema.String,
  branchUpdatedAt: Schema.String,
  runUrl: Schema.String,
});

const CheckTimeoutRow = Schema.Struct({
  id: Schema.Int,
  repository: Schema.String,
  taskIssue: Schema.Int,
  session: Schema.Int,
  timeout: Schema.String,
  output: Schema.String,
  issue: Schema.Int,
  issueRow: Schema.NullOr(Schema.Int),
});

const InitFailureRow = Schema.Struct({
  id: Schema.Int,
  repository: Schema.String,
  taskIssue: Schema.Int,
  session: Schema.Int,
  commitSha: Schema.String,
  result: Schema.String,
  output: Schema.String,
  issue: Schema.Int,
  issueRow: Schema.NullOr(Schema.Int),
});

const Id = Schema.Struct({ id: Schema.Int });
const Found = Schema.Struct({ found: Schema.Int });
const RepositoryName = Schema.Struct({ repository: Schema.String });

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

type RecordError = DatabaseError | GitHubError | UnknownRepository | GoSocketError;

export class FailureRecords extends Context.Service<
  FailureRecords,
  {
    // recordCheckTimeout stores the timeout of the local check of a session, when its repository has no open record. The
    // output has no local path.
    readonly recordCheckTimeout: (request: {
      readonly repository: string;
      readonly taskIssue: number;
      readonly session: number;
      readonly timeout: string;
      readonly output: string;
      readonly worktree: string;
    }) => Effect.Effect<void, DatabaseError>;
    // recordInitFailure stores the failure of the init script of a session, when its repository has no open record. It
    // stores nothing while the repository has an open break of the CI of the default branch.
    readonly recordInitFailure: (request: {
      readonly repository: string;
      readonly taskIssue: number;
      readonly session: number;
      readonly commit: string;
      readonly result: string;
      readonly output: string;
      readonly worktree: string;
    }) => Effect.Effect<void, DatabaseError>;
    // checkTimeoutIssue acts on the open record of a check timeout of the repository. A record with no issue gets an issue
    // below the maintenance Workstream of the organization, with mobius:ready. An organization with no open maintenance
    // Workstream gets no issue, and the record ends. The record ends when its issue is closed, or GitHub does not find it.
    readonly checkTimeoutIssue: (repository: string) => Effect.Effect<void, RecordError>;
    // initFailureIssue acts on the open record of an init failure with the rules of checkTimeoutIssue.
    readonly initFailureIssue: (
      repository: string,
      timeLimit: string,
    ) => Effect.Effect<void, RecordError>;
    // ciFailureIssues creates the task issue of each open failure record of the repository that has two or more places and
    // no issue.
    readonly ciFailureIssues: (repository: string) => Effect.Effect<void, RecordError>;
    // endCiFailures ends each open failure record of the repository whose issue is closed. When a merged pull request
    // closed the issue, it updates the branch of each open pull request of the record whose head is the head of its place.
    // A failed step does not stop the other steps.
    readonly endCiFailures: (request: {
      readonly repository: string;
      readonly now: string;
      readonly updatedAfter: string;
    }) => Effect.Effect<
      typeof EndCiFailuresResult.Type,
      DatabaseError | GitHubError | UnknownRepository
    >;
  }
>()("mobius/server/FailureRecords") {
  static readonly layer = Layer.effect(
    FailureRecords,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const recordIssues = yield* RecordIssues;
      const path = yield* Path.Path;
      const dataDirectory = path.dirname(yield* Config.String("MOBIUS_DB"));
      const home = yield* Config.String("HOME").pipe(Config.withDefault(""));

      // The longest path comes first.
      const hidePaths = (output: string, worktree: string) => {
        const names = new Map<string, string>();
        for (const [from, to] of [
          [worktree, "<worktree>"],
          [dataDirectory, "<data_dir>"],
          [home, "<home>"],
        ] as const) {
          if (from !== "" && !names.has(from)) {
            names.set(from, to);
          }
        }
        if (names.size === 0) {
          return output;
        }
        const pattern = new globalThis.RegExp([...names.keys()].map(Regex.escape).join("|"), "g");
        return output.replace(pattern, (found) => names.get(found) ?? found);
      };

      const addCheckTimeout = SqlSchema.void({
        Request: Schema.Struct({
          repository: Schema.String,
          taskIssue: Schema.Int,
          session: Schema.Int,
          timeout: Schema.String,
          output: Schema.String,
          createdAt: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO check_timeouts (repository, task_issue, session, timeout, output, created_at)
          SELECT ${row.repository}, ${row.taskIssue}, ${row.session}, ${row.timeout}, ${row.output}, ${row.createdAt}
          WHERE NOT EXISTS (SELECT 1 FROM check_timeouts WHERE repository = ${row.repository} AND ended_at = '')`,
      });

      const addInitFailure = SqlSchema.void({
        Request: Schema.Struct({
          repository: Schema.String,
          taskIssue: Schema.Int,
          session: Schema.Int,
          commit: Schema.String,
          result: Schema.String,
          output: Schema.String,
          createdAt: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO init_failures (repository, task_issue, session, commit_sha, result, output, created_at)
          SELECT ${row.repository}, ${row.taskIssue}, ${row.session}, ${row.commit}, ${row.result}, ${row.output}, ${row.createdAt}
          WHERE NOT EXISTS (SELECT 1 FROM init_failures WHERE repository = ${row.repository} AND ended_at = '')`,
      });

      const hasOpenBreak = SqlSchema.findAll({
        Request: RepositoryName,
        Result: Found,
        execute: (row) =>
          sql`SELECT 1 AS found FROM ci_breaks WHERE repository = ${row.repository} AND ended_at = '' LIMIT 1`,
      });

      const openCheckTimeout = SqlSchema.findAll({
        Request: RepositoryName,
        Result: CheckTimeoutRow,
        execute: (row) => sql`
          SELECT id, repository, task_issue AS taskIssue, session, timeout, output, issue, issue_row AS issueRow
          FROM check_timeouts WHERE repository = ${row.repository} AND ended_at = ''`,
      });

      const openInitFailure = SqlSchema.findAll({
        Request: RepositoryName,
        Result: InitFailureRow,
        execute: (row) => sql`
          SELECT id, repository, task_issue AS taskIssue, session, commit_sha AS commitSha, result, output, issue,
                 issue_row AS issueRow
          FROM init_failures WHERE repository = ${row.repository} AND ended_at = ''`,
      });

      const endRecord = (table: "check_timeouts" | "init_failures") =>
        SqlSchema.void({
          Request: Schema.Struct({ endedAt: Schema.String, id: Schema.Int }),
          execute: (row) =>
            sql`UPDATE ${sql(table)} SET ended_at = ${row.endedAt} WHERE id = ${row.id}`,
        });
      const endCheckTimeout = endRecord("check_timeouts");
      const endInitFailure = endRecord("init_failures");

      const failuresWithoutIssue = SqlSchema.findAll({
        Request: RepositoryName,
        Result: CiFailure,
        execute: (row) => sql`
          SELECT ci_failures.id AS id, ci_failures.reason AS reason, ci_failures.test AS test,
                 ci_failures.location AS location, ci_failures.issue AS issue
          FROM ci_failures
          WHERE ci_failures.repository = ${row.repository} AND issue = 0 AND issue_row IS NULL AND ended_at = ''
            AND (SELECT COUNT(*) FROM ci_failure_places WHERE failure = ci_failures.id) >= 2
            AND NOT EXISTS (
              SELECT 1 FROM ci_failure_places JOIN ci_breaks ON ci_breaks.id = ci_failure_places.ci_break
              WHERE ci_failure_places.failure = ci_failures.id AND ci_breaks.issue = 0
                AND (ci_breaks.result = 'flaky' OR ci_breaks.result = 'hard' AND ci_breaks.ended_at = '')
            )
          ORDER BY id`,
      });

      const failuresWithIssue = SqlSchema.findAll({
        Request: RepositoryName,
        Result: CiFailure,
        execute: (row) => sql`
          SELECT id, reason, test, location, issue FROM ci_failures
          WHERE repository = ${row.repository} AND issue <> 0 AND ended_at = '' ORDER BY id`,
      });

      const failurePlaces = SqlSchema.findAll({
        Request: Id,
        Result: Place,
        execute: (row) => sql`
          SELECT ci_failure_places.id AS id, ci_failure_places.pull_request AS pullRequest,
                 ci_failure_places.head AS head, ci_failure_places.job_urls AS jobUrls,
                 ci_failure_places.lines AS lines, ci_failure_places.branch_updated_at AS branchUpdatedAt,
                 COALESCE(ci_breaks.run_url, '') AS runUrl
          FROM ci_failure_places LEFT JOIN ci_breaks ON ci_breaks.id = ci_failure_places.ci_break
          WHERE ci_failure_places.failure = ${row.id}
          ORDER BY ci_failure_places.id`,
      });

      const endCiFailure = SqlSchema.void({
        Request: Schema.Struct({ endedAt: Schema.String, id: Schema.Int }),
        execute: (row) =>
          sql`UPDATE ci_failures SET ended_at = ${row.endedAt} WHERE id = ${row.id}`,
      });

      const setPlacesUpdated = SqlSchema.void({
        Request: Schema.Struct({ updatedAt: Schema.String, failure: Schema.Int }),
        execute: (row) => sql`
          UPDATE ci_failure_places SET branch_updated_at = ${row.updatedAt}
          WHERE failure = ${row.failure} AND branch_updated_at = ''`,
      });

      const setPlaceUpdated = SqlSchema.void({
        Request: Schema.Struct({ updatedAt: Schema.String, id: Schema.Int }),
        execute: (row) =>
          sql`UPDATE ci_failure_places SET branch_updated_at = ${row.updatedAt} WHERE id = ${row.id}`,
      });

      const endedPullRequestPlaces = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, updatedAfter: Schema.String }),
        Result: Schema.Struct({
          id: Schema.Int,
          pullRequest: Schema.Int,
          head: Schema.String,
          branchUpdatedAt: Schema.String,
        }),
        execute: (row) => sql`
          SELECT ci_failure_places.id AS id, ci_failure_places.pull_request AS pullRequest,
                 ci_failure_places.head AS head, ci_failure_places.branch_updated_at AS branchUpdatedAt
          FROM ci_failure_places JOIN ci_failures ON ci_failures.id = ci_failure_places.failure
          WHERE ci_failures.repository = ${row.repository} AND ci_failures.ended_at <> ''
            AND ci_failure_places.pull_request <> 0
            AND (ci_failure_places.branch_updated_at = '' OR ci_failure_places.branch_updated_at > ${row.updatedAfter})
          ORDER BY ci_failure_places.id`,
      });

      const newestTaskPullRequest = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, issue: Schema.Int }),
        Result: Schema.Struct({ pullRequest: Schema.NullOr(Schema.Int) }),
        execute: (row) => sql`
          SELECT pull_request AS pullRequest FROM tasks
          WHERE repository = ${row.repository} AND issue = ${row.issue} ORDER BY id DESC LIMIT 1`,
      });

      const nowText = DateTime.now.pipe(Effect.map(DateTime.formatIso));

      const recordCheckTimeout = Effect.fn("FailureRecords.recordCheckTimeout")(
        function* (request: {
          readonly repository: string;
          readonly taskIssue: number;
          readonly session: number;
          readonly timeout: string;
          readonly output: string;
          readonly worktree: string;
        }) {
          const createdAt = yield* nowText;
          yield* database(
            addCheckTimeout({
              repository: request.repository,
              taskIssue: request.taskIssue,
              session: request.session,
              timeout: request.timeout,
              output: tail(hidePaths(request.output, request.worktree), logTail),
              createdAt,
            }),
          );
        },
      );

      const recordInitFailure = Effect.fn("FailureRecords.recordInitFailure")(function* (request: {
        readonly repository: string;
        readonly taskIssue: number;
        readonly session: number;
        readonly commit: string;
        readonly result: string;
        readonly output: string;
        readonly worktree: string;
      }) {
        const breaks = yield* database(hasOpenBreak({ repository: request.repository }));
        if (breaks.length > 0) {
          return;
        }
        const createdAt = yield* nowText;
        yield* database(
          addInitFailure({
            repository: request.repository,
            taskIssue: request.taskIssue,
            session: request.session,
            commit: request.commit,
            result: request.result,
            output: tail(hidePaths(request.output, request.worktree), logTail),
            createdAt,
          }),
        );
      });

      // issueClosed tells whether the task issue number of a record is closed, or GitHub does not find it. A 4xx answer of
      // GitHub is no error, and the record stays open until the next poll tries again.
      const issueClosed = Effect.fn("FailureRecords.issueClosed")(function* (
        repository: Repository,
        number: number,
      ) {
        return yield* issue(repository, number).pipe(
          Effect.map((found) => Option.isNone(found) || found.value.state === "closed"),
          Effect.catchTag("GitHubError", (error) =>
            refusedByGitHub(error)
              ? Effect.logWarning("Mobius cannot read the issue of a record").pipe(
                  Effect.annotateLogs({
                    repository: repository.fullName,
                    issue: number,
                    error: String(error.cause),
                  }),
                  Effect.as(false),
                )
              : Effect.fail(error),
          ),
        );
      });

      // openRecordIssue acts on an open record of a check timeout or an init failure: it ends the record when its issue is
      // closed, and it creates the issue of a record that has none.
      const openRecordIssue = Effect.fn("FailureRecords.openRecordIssue")(function* (
        repository: Repository,
        record: { readonly id: number; readonly issue: number; readonly issueRow: number | null },
        end: (endedAt: string) => Effect.Effect<void, DatabaseError>,
        create: {
          readonly kind: typeof RecordKind.Type;
          readonly title: string;
          readonly body: string;
        },
      ) {
        if (record.issue > 0) {
          if (yield* issueClosed(repository, record.issue)) {
            yield* end(yield* nowText);
          }
          return;
        }
        if (record.issueRow !== null) {
          return;
        }
        const status = yield* recordIssues.create({
          repository: repository.fullName,
          title: create.title,
          body: create.body,
          start: true,
          kind: create.kind,
          id: record.id,
        });
        if (status === "no-workstream") {
          yield* end(yield* nowText);
        }
      });

      const checkTimeoutIssue = Effect.fn("FailureRecords.checkTimeoutIssue")(function* (
        repositoryName: string,
      ) {
        const repository = yield* github.repository(repositoryName);
        const [timeout] = yield* database(openCheckTimeout({ repository: repositoryName }));
        if (timeout === undefined) {
          return;
        }
        yield* openRecordIssue(
          repository,
          timeout,
          (endedAt) => database(endCheckTimeout({ endedAt, id: timeout.id })),
          {
            kind: "check_timeout",
            title: `Examine the time of the local check of ${repositoryName}`,
            body: checkTimeoutBody(timeout),
          },
        );
      });

      const initFailureIssue = Effect.fn("FailureRecords.initFailureIssue")(function* (
        repositoryName: string,
        timeLimit: string,
      ) {
        const repository = yield* github.repository(repositoryName);
        const [failure] = yield* database(openInitFailure({ repository: repositoryName }));
        if (failure === undefined) {
          return;
        }
        yield* openRecordIssue(
          repository,
          failure,
          (endedAt) => database(endInitFailure({ endedAt, id: failure.id })),
          {
            kind: "init_failure",
            title: `Fix the setup script .mobius/init of ${repositoryName}`,
            body: initFailureBody(failure, timeLimit),
          },
        );
      });

      const ciFailureIssues = Effect.fn("FailureRecords.ciFailureIssues")(function* (
        repositoryName: string,
      ) {
        const failures = yield* database(failuresWithoutIssue({ repository: repositoryName }));
        if (failures.length === 0) {
          return;
        }
        const repository = yield* github.repository(repositoryName);
        for (const failure of failures) {
          const places = yield* database(failurePlaces({ id: failure.id }));
          const status = yield* recordIssues.create({
            repository: repositoryName,
            title: `Fix the CI failure of ${cutChars(ciFailureName(failure), failureNameChars)}`,
            body: ciFailureBody(repository, failure, places),
            start: true,
            kind: "ci_failure",
            id: failure.id,
          });
          if (status !== "created") {
            return;
          }
        }
      });

      // fixMerged tells whether the newest task of the issue has a merged pull request.
      const fixMerged = Effect.fn("FailureRecords.fixMerged")(function* (
        repository: Repository,
        number: number,
      ) {
        const [newest] = yield* database(
          newestTaskPullRequest({ repository: repository.fullName, issue: number }),
        );
        if (newest === undefined || newest.pullRequest === null) {
          return false;
        }
        const pullNumber = newest.pullRequest;
        return yield* pullRequest(repository, pullNumber).pipe(
          Effect.map((read) => read.merged),
          Effect.catchTag("GitHubError", (error) =>
            refusedByGitHub(error)
              ? Effect.logWarning("Mobius cannot read the pull request of a record").pipe(
                  Effect.annotateLogs({
                    repository: repository.fullName,
                    pullRequest: pullNumber,
                    error: String(error.cause),
                  }),
                  Effect.as(false),
                )
              : Effect.fail(error),
          ),
        );
      });

      // endCiFailure ends the failure when its issue is closed. A close with no merged pull request ends the record with
      // no update of a branch.
      const endCiFailureOf = Effect.fn("FailureRecords.endCiFailure")(function* (
        repository: Repository,
        failure: typeof CiFailure.Type,
      ) {
        if (!(yield* issueClosed(repository, failure.issue))) {
          return;
        }
        if (!(yield* fixMerged(repository, failure.issue))) {
          yield* database(setPlacesUpdated({ updatedAt: noBranchUpdate, failure: failure.id }));
        }
        yield* database(endCiFailure({ endedAt: yield* nowText, id: failure.id }));
      });

      // updateFailureBranch updates the branch of the pull request of the place when the pull request is open and its head
      // is the head of the place, and stores the time of the update. Else it stores noBranchUpdate, also after a 4xx
      // answer of GitHub. It tells whether the branch got an update.
      const updateFailureBranch = Effect.fn("FailureRecords.updateFailureBranch")(function* (
        repository: Repository,
        place: { readonly id: number; readonly pullRequest: number; readonly head: string },
        now: string,
      ) {
        const read = yield* pullRequest(repository, place.pullRequest).pipe(
          Effect.map(Option.some),
          Effect.catchTag("GitHubError", (error) =>
            refusedByGitHub(error) ? Effect.succeed(Option.none()) : Effect.fail(error),
          ),
        );
        const updated =
          Option.isSome(read) && read.value.state === "open" && read.value.head.sha === place.head
            ? yield* updatePullRequestBranch(repository, place.pullRequest, place.head).pipe(
                Effect.as(true),
                Effect.catchTag("GitHubError", (error) =>
                  refusedByGitHub(error) ? Effect.succeed(false) : Effect.fail(error),
                ),
              )
            : false;
        yield* database(
          setPlaceUpdated({ updatedAt: updated ? now : noBranchUpdate, id: place.id }),
        );
        return updated;
      });

      const endCiFailures = Effect.fn("FailureRecords.endCiFailures")(function* (request: {
        readonly repository: string;
        readonly now: string;
        readonly updatedAfter: string;
      }) {
        const repository = yield* github.repository(request.repository);
        const failures = yield* database(failuresWithIssue({ repository: request.repository }));
        const errors: Array<string> = [];
        const updated: Array<number> = [];
        const waiting: Array<{
          readonly pullRequest: number;
          readonly head: string;
          readonly branchUpdatedAt: string;
        }> = [];
        const keep = <A, E>(step: Effect.Effect<A, E>) =>
          step.pipe(
            Effect.map(Option.some),
            Effect.catch((error) =>
              Effect.sync(() => {
                errors.push(String(error));
                return Option.none<A>();
              }),
            ),
          );
        for (const failure of failures) {
          yield* keep(endCiFailureOf(repository, failure));
        }
        const places = yield* keep(
          database(
            endedPullRequestPlaces({
              repository: request.repository,
              updatedAfter: request.updatedAfter,
            }),
          ),
        );
        for (const place of Option.getOrElse(places, () => [])) {
          if (place.branchUpdatedAt === "") {
            const started = yield* keep(updateFailureBranch(repository, place, request.now));
            if (Option.getOrElse(started, () => false)) {
              updated.push(place.pullRequest);
            }
          } else {
            waiting.push({
              pullRequest: place.pullRequest,
              head: place.head,
              branchUpdatedAt: place.branchUpdatedAt,
            });
          }
        }
        return { updated, waiting, errors };
      });

      return FailureRecords.of({
        recordCheckTimeout,
        recordInitFailure,
        checkTimeoutIssue,
        initFailureIssue,
        ciFailureIssues,
        endCiFailures,
      });
    }),
  );
}
