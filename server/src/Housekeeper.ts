import {
  Config,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  type PlatformError,
  Schedule,
  Schema,
} from "effect";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { Git, type GitError } from "./Git.ts";
import { GitLock, type GitLockError } from "./GitLock.ts";
import { attempt, GitHub, type GitHubError, type Repository } from "./GitHub.ts";

// All calls share the rate limit of GitHub.
const maxBranchChecks = 100;

const sessionDirectories = ["review", "judge", "research", "curator", "diagnoser"];

const EndedBranch = Schema.Struct({
  id: Schema.Number,
  repository: Schema.String,
  issue: Schema.Number,
  branch: Schema.String,
  pullRequest: Schema.Number,
});

const AnswerStatus = Schema.Struct({ status: Schema.Finite });

const RateLimitSigns = Schema.Struct({
  response: Schema.Struct({
    headers: Schema.Struct({ "x-ratelimit-remaining": Schema.optional(Schema.String) }),
    data: Schema.Struct({ documentation_url: Schema.optional(Schema.String) }),
  }),
});

const statusOf = (error: GitHubError) =>
  Option.map(Schema.decodeUnknownOption(AnswerStatus)(error.cause), ({ status }) => status);

const isNotFound = (error: GitHubError) => Option.contains(statusOf(error), 404);

// A call that GitHub refused with a 4xx status, for example for a missing permission, gets no second try. A primary
// and a secondary rate limit answer 403 or 429 too, and the next run tries their call again. The primary limit has
// the header x-ratelimit-remaining 0. The secondary limit has a documentation_url that ends with #abuse-rate-limits
// or secondary-rate-limits.
const refusedByGitHub = (error: GitHubError) =>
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

const databaseError = (cause: SqlError.SqlError | Schema.SchemaError) =>
  Effect.fail(new DatabaseError({ cause }));

const logFailure = (job: string) =>
  Effect.catch((error: PlatformError.PlatformError | DatabaseError | GitError | GitLockError) =>
    Effect.logWarning("A job of the Housekeeper failed.").pipe(
      Effect.annotateLogs({ job, error: String(error) }),
    ),
  );

export class Housekeeper extends Context.Service<
  Housekeeper,
  {
    readonly removeDirectories: Effect.Effect<void, PlatformError.PlatformError | DatabaseError>;
    readonly pruneWorktrees: Effect.Effect<
      void,
      PlatformError.PlatformError | GitError | GitLockError
    >;
    readonly deleteMergedBranches: Effect.Effect<void, DatabaseError>;
    readonly run: Effect.Effect<void>;
  }
>()("mobius/server/Housekeeper") {
  static readonly layer = Layer.effect(
    Housekeeper,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const github = yield* GitHub;
      const git = yield* Git;
      const lock = yield* GitLock;
      const database = yield* Config.String("MOBIUS_DB");
      // The data directory is the directory of the database.
      const dataDirectory = path.dirname(database);
      const worktrees = path.join(dataDirectory, "worktrees");
      const scratch = path.join(dataDirectory, "scratch");

      const listOpenSessions = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ id: Schema.Number }),
        execute: () => sql`SELECT id FROM sessions WHERE ended_at IS NULL ORDER BY id`,
      });

      const listLiveIssues = SqlSchema.findAll({
        Request: Schema.String,
        Result: Schema.Struct({ issue: Schema.Number }),
        execute: (repository) =>
          sql`SELECT issue FROM tasks WHERE repository = ${repository} AND state <> 'ended' ORDER BY id`,
      });

      const listEndedBranches = SqlSchema.findAll({
        Request: Schema.Void,
        Result: EndedBranch,
        execute: () =>
          sql`SELECT id, repository, issue, branch, pull_request AS pullRequest FROM tasks
            WHERE state = 'ended' AND branch IS NOT NULL AND pull_request IS NOT NULL AND branch_checked = 0
            ORDER BY id`,
      });

      const findLiveBranch = SqlSchema.findOneOption({
        Request: Schema.Struct({ repository: Schema.String, issue: Schema.Number }),
        Result: Schema.Struct({ branch: Schema.NullOr(Schema.String) }),
        execute: ({ repository, issue }) =>
          sql`SELECT branch FROM tasks WHERE repository = ${repository} AND issue = ${issue} AND state <> 'ended'`,
      });

      const setBranchChecked = SqlSchema.void({
        Request: Schema.Number,
        execute: (id) => sql`UPDATE tasks SET branch_checked = 1 WHERE id = ${id}`,
      });

      const subdirectories = Effect.fn("Housekeeper.subdirectories")(function* (directory: string) {
        const entries = yield* fs.readDirectoryEntries(directory).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed([]),
          ),
        );
        return entries.filter((entry) => entry.type === "Directory").map((entry) => entry.name);
      });

      const isOwned = Effect.fn("Housekeeper.isOwned")(function* (
        repository: string,
        name: string,
        open: ReadonlySet<string>,
      ) {
        const separator = name.indexOf("-");
        const kind = separator === -1 ? name : name.slice(0, separator);
        const id = separator === -1 ? "" : name.slice(separator + 1);
        if (kind === "task") {
          const issues = yield* listLiveIssues(repository).pipe(
            Effect.catchTags({ SqlError: databaseError, SchemaError: databaseError }),
          );
          return issues.some(({ issue }) => String(issue) === id);
        }
        return sessionDirectories.includes(kind) ? open.has(id) : true;
      });

      // A directory is read before the sessions and the tasks, so a new session or task owns each directory that it
      // made. The name of a directory tells its owner: worktrees/<owner>/<repository>/task-<issue> is a task, the
      // directories of the roles below worktrees/<owner>/<repository> and scratch/<id> are sessions. The other
      // directories stay.
      const removeDirectories = Effect.gen(function* () {
        const directories: Array<{ readonly repository: string; readonly name: string }> = [];
        for (const owner of yield* subdirectories(worktrees)) {
          for (const repository of yield* subdirectories(path.join(worktrees, owner))) {
            for (const name of yield* subdirectories(path.join(worktrees, owner, repository))) {
              directories.push({ repository: `${owner}/${repository}`, name });
            }
          }
        }
        const sessions = yield* subdirectories(scratch);
        const open = new Set(
          (yield* listOpenSessions().pipe(
            Effect.catchTags({ SqlError: databaseError, SchemaError: databaseError }),
          )).map(({ id }) => String(id)),
        );
        for (const { repository, name } of directories) {
          if (!(yield* isOwned(repository, name, open))) {
            yield* fs.remove(path.join(worktrees, repository, name), {
              recursive: true,
              force: true,
            });
          }
        }
        for (const id of sessions) {
          if (!open.has(id)) {
            yield* fs.remove(path.join(scratch, id), { recursive: true, force: true });
          }
        }
      }).pipe(Effect.withSpan("Housekeeper.removeDirectories"));

      const pruneWorktrees = Effect.gen(function* () {
        const repositories: string[] = [];
        for (const owner of yield* subdirectories(worktrees)) {
          for (const repository of yield* subdirectories(path.join(worktrees, owner))) {
            repositories.push(`${owner}/${repository}`);
          }
        }
        yield* lock.withLock(Effect.forEach(repositories, git.prune, { discard: true }));
      }).pipe(Effect.withSpan("Housekeeper.pruneWorktrees"));

      // The branch of the pull request of an ended task goes away when the pull request merged and the branch has its
      // head. It tells if the row needs no more work.
      const deleteMergedBranch = Effect.fn("Housekeeper.deleteMergedBranch")(function* (
        repository: Repository,
        row: typeof EndedBranch.Type,
      ) {
        const pull = yield* attempt(() =>
          repository.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
            owner: repository.owner,
            repo: repository.name,
            pull_number: row.pullRequest,
          }),
        );
        if (pull.data.state === "open") {
          return false;
        }
        if (!pull.data.merged) {
          return true;
        }
        const head = yield* attempt(() =>
          repository.octokit.request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
            owner: repository.owner,
            repo: repository.name,
            ref: `heads/${row.branch}`,
          }),
        ).pipe(
          Effect.map(Option.some),
          Effect.catchIf(isNotFound, () => Effect.succeed(Option.none())),
        );
        if (Option.isNone(head) || head.value.data.object.sha !== pull.data.head.sha) {
          return true;
        }
        yield* attempt(() =>
          repository.octokit.request("DELETE /repos/{owner}/{repo}/git/refs/{ref}", {
            owner: repository.owner,
            repo: repository.name,
            ref: `heads/${row.branch}`,
          }),
        ).pipe(Effect.catchIf(isNotFound, () => Effect.void));
        return true;
      });

      // A row is done after its delete, after a refusal of GitHub and after a decision to keep the branch. A branch
      // stays when a live task of the same issue has it, when its pull request closed with no merge, and when it has
      // a commit that is not in the pull request. A branch of an open pull request waits.
      const deleteMergedBranches = Effect.gen(function* () {
        const rows = yield* listEndedBranches().pipe(
          Effect.catchTags({ SqlError: databaseError, SchemaError: databaseError }),
        );
        let calls = 0;
        for (const row of rows) {
          if (calls === maxBranchChecks) {
            break;
          }
          const repository = yield* github.repository(row.repository).pipe(
            Effect.map(Option.some),
            Effect.catchTag("UnknownRepository", () => Effect.succeed(Option.none())),
          );
          if (Option.isNone(repository)) {
            continue;
          }
          const live = yield* findLiveBranch({ repository: row.repository, issue: row.issue }).pipe(
            Effect.catchTags({ SqlError: databaseError, SchemaError: databaseError }),
          );
          if (Option.isSome(live) && live.value.branch === row.branch) {
            continue;
          }
          calls++;
          const checked = yield* deleteMergedBranch(repository.value, row).pipe(
            Effect.catchTag("GitHubError", (error) =>
              Effect.logWarning("The Housekeeper could not delete a branch.").pipe(
                Effect.annotateLogs({
                  repository: row.repository,
                  branch: row.branch,
                  error: String(error.cause),
                }),
                Effect.as(refusedByGitHub(error)),
              ),
            ),
          );
          if (checked) {
            yield* setBranchChecked(row.id).pipe(
              Effect.catchTags({ SqlError: databaseError, SchemaError: databaseError }),
            );
          }
        }
      }).pipe(Effect.withSpan("Housekeeper.deleteMergedBranches"));

      const run = Effect.gen(function* () {
        yield* pruneWorktrees.pipe(logFailure("pruneWorktrees"));
        yield* removeDirectories.pipe(logFailure("removeDirectories"));
        yield* deleteMergedBranches.pipe(logFailure("deleteMergedBranches"));
      });

      return Housekeeper.of({ removeDirectories, pruneWorktrees, deleteMergedBranches, run });
    }),
  );

  // The jobs run at once and then after each interval of MOBIUS_HOUSEKEEPER_SECONDS.
  static readonly schedule = Layer.effectDiscard(
    Effect.gen(function* () {
      const housekeeper = yield* Housekeeper;
      const interval = yield* Config.Int("MOBIUS_HOUSEKEEPER_SECONDS").pipe(
        Config.map(Duration.seconds),
      );
      yield* housekeeper.run.pipe(Effect.repeat(Schedule.spaced(interval)), Effect.forkScoped);
    }),
  );
}
