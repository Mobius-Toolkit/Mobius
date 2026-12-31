import { Context, DateTime, Effect, Layer, Option, Schema, Semaphore } from "effect";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { attempt, GitHub, type GitHubError, type Repository } from "./GitHub.ts";
import { GoNotices } from "./GoNotices.ts";
import { Inbox } from "./Inbox.ts";

const checkRunName = "Mobius";
const pageSize = 100;

const Notice = Schema.Struct({
  id: Schema.Int,
  title: Schema.String,
  reason: Schema.String,
  text: Schema.String,
  output: Schema.String,
  next: Schema.String,
  leadKind: Schema.String,
  leadText: Schema.String,
  checkTitle: Schema.String,
  checkSummary: Schema.String,
  checkCreate: Schema.BooleanFromBit,
  createdAt: Schema.String,
  task: Schema.Int,
  state: Schema.String,
  issue: Schema.Int,
  workstream: Schema.Int,
  workstreamRepository: Schema.String,
  pullRequest: Schema.NullOr(Schema.Int),
  ciFailedHead: Schema.NullOr(Schema.String),
});

type Noticed = typeof Notice.Type;

const comment = (notice: Noticed) => `${notice.text}\n\nNext step: ${notice.next}`;

const AnswerStatus = Schema.Struct({ status: Schema.Finite });

const gone = (error: GitHubError) =>
  Option.match(Schema.decodeUnknownOption(AnswerStatus)(error.cause), {
    onNone: () => false,
    onSome: ({ status }) => status === 404 || status === 410,
  });

const databaseError = (cause: SqlError.SqlError | Schema.SchemaError) =>
  Effect.fail(new DatabaseError({ cause }));

export class StopNotices extends Context.Service<
  StopNotices,
  {
    // send delivers the stop notices of the repository that an earlier step stored: the stopped Inbox item, the stop
    // event of the Lead and the comment. A notice is deleted after all of them succeed, or when its task left
    // needs_human, or when GitHub answers 404 or 410 for its check. A write that fails stays for the next poll. With a
    // task, send delivers only the notice of that task. With task 0, it delivers each notice of the repository whose
    // task is in needs_human.
    readonly send: (repository: string, task: number) => Effect.Effect<void, DatabaseError>;
  }
>()("mobius/server/StopNotices") {
  static readonly layer = Layer.effect(
    StopNotices,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const go = yield* GoNotices;
      const inbox = yield* Inbox;
      const lock = yield* Semaphore.make(1);

      const listNotices = SqlSchema.findAll({
        Request: Schema.String,
        Result: Notice,
        execute: (repository) => sql`
          SELECT n.id, n.title, n.reason, n.text, n.output, n.next, n.lead_kind AS leadKind,
                 n.lead_text AS leadText, n.check_title AS checkTitle,
                 n.check_summary AS checkSummary, CAST(n.check_create AS BOOLEAN) AS checkCreate,
                 n.created_at AS createdAt, t.id AS task, t.state, t.issue, t.workstream,
                 t.workstream_repository AS workstreamRepository, t.pull_request AS pullRequest,
                 t.ci_failed_head AS ciFailedHead
          FROM stop_notices n
          JOIN tasks t ON t.id = n.task
          WHERE t.repository = ${repository}
          ORDER BY n.id`,
      });

      const deleteNotice = SqlSchema.void({
        Request: Schema.Int,
        execute: (id) => sql`DELETE FROM stop_notices WHERE id = ${id}`,
      });

      const listStopEvents = SqlSchema.findAll({
        Request: Schema.Struct({
          workstreamRepository: Schema.String,
          repository: Schema.String,
          issue: Schema.Int,
          kind: Schema.String,
          payload: Schema.String,
        }),
        Result: Schema.Struct({ time: Schema.String }),
        execute: (key) => sql`
          SELECT time FROM lead_events
          WHERE repository = ${key.workstreamRepository} AND issue_repository = ${key.repository}
            AND issue = ${key.issue} AND kind = ${key.kind} AND payload = ${key.payload}`,
      });

      const listStoppedItems = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, issue: Schema.Int }),
        Result: Schema.Struct({ text: Schema.String, time: Schema.String }),
        execute: (key) => sql`
          SELECT text, time FROM inbox_items
          WHERE repository = ${key.repository} AND issue = ${key.issue} AND kind = 'stopped'
          ORDER BY id`,
      });

      const findOpenQuestion = SqlSchema.findOneOption({
        Request: Schema.Struct({ repository: Schema.String, issue: Schema.Int }),
        Result: Schema.Struct({ id: Schema.Int }),
        execute: (key) => sql`
          SELECT id FROM inbox_items
          WHERE dismissed_at IS NULL AND repository = ${key.repository} AND issue = ${key.issue}
            AND kind = 'question'
          LIMIT 1`,
      });

      const notBefore = Effect.fn("StopNotices.notBefore")(function* (
        value: string,
        limit: DateTime.Utc,
      ) {
        const parsed = yield* Schema.decodeEffect(Schema.DateTimeUtcFromString)(value).pipe(
          Effect.option,
        );
        return Option.isSome(parsed) && DateTime.isGreaterThanOrEqualTo(parsed.value, limit);
      });

      const checkRuns = Effect.fn("StopNotices.checkRuns")(function* (
        repository: Repository,
        sha: string,
      ) {
        const all = [];
        for (let page = 1; ; page++) {
          const response = yield* attempt(() =>
            repository.octokit.request("GET /repos/{owner}/{repo}/commits/{ref}/check-runs", {
              owner: repository.owner,
              repo: repository.name,
              ref: sha,
              per_page: pageSize,
              page,
            }),
          );
          all.push(...response.data.check_runs);
          if (response.data.check_runs.length < pageSize) {
            return all;
          }
        }
      });

      // failStoppedCheck completes the open Mobius check of the head as failure. The head is the failed head of a CI
      // stop, or else the head of the pull request of the task. A head with no open Mobius check gets a failed one only
      // when create is true, unless it already has a failed Mobius check with the same title, so that a retry adds no
      // second check. A task with no pull request has no check.
      const failStoppedCheck = Effect.fn("StopNotices.failStoppedCheck")(function* (
        repository: Repository,
        notice: Noticed,
      ) {
        let head = notice.ciFailedHead;
        if (head === null) {
          const pullRequest = notice.pullRequest;
          if (pullRequest === null) {
            return;
          }
          const response = yield* attempt(() =>
            repository.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
              owner: repository.owner,
              repo: repository.name,
              pull_number: pullRequest,
            }),
          );
          head = response.data.head.sha;
        }
        const sha = head;
        const output = { title: notice.checkTitle, summary: notice.checkSummary };
        let failed = false;
        for (const run of yield* checkRuns(repository, sha)) {
          if (run.name !== checkRunName) {
            continue;
          }
          if (run.status !== "completed") {
            yield* attempt(() =>
              repository.octokit.request("PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}", {
                owner: repository.owner,
                repo: repository.name,
                check_run_id: run.id,
                name: checkRunName,
                status: "completed",
                conclusion: "failure",
                output,
              }),
            );
            return;
          }
          failed = failed || (run.conclusion === "failure" && run.output.title === output.title);
        }
        if (failed || !notice.checkCreate) {
          return;
        }
        yield* attempt(() =>
          repository.octokit.request("POST /repos/{owner}/{repo}/check-runs", {
            owner: repository.owner,
            repo: repository.name,
            name: checkRunName,
            head_sha: sha,
            status: "completed",
            conclusion: "failure",
            output,
          }),
        );
      });

      // addStoppedItemOnce adds the stopped Inbox item of the notice unless the issue has an item with the same text from
      // createdAt or later. Then it dismisses the item when the issue has an open question item.
      const addStoppedItemOnce = Effect.fn("StopNotices.addStoppedItemOnce")(function* (
        notice: Noticed,
        repository: string,
        createdAt: DateTime.Utc,
      ) {
        const text =
          notice.output === "" ? comment(notice) : `${comment(notice)}\n\n${notice.output}`;
        const key = { repository, issue: notice.issue };
        let added = false;
        for (const item of yield* listStoppedItems(key)) {
          added = added || (item.text === text && (yield* notBefore(item.time, createdAt)));
        }
        if (!added) {
          yield* inbox.add({
            kind: "stopped",
            organization: repository.split("/")[0] ?? "",
            repository,
            workstreamRepository: notice.workstreamRepository,
            workstream: notice.workstream,
            issue: notice.issue,
            pullRequest: notice.pullRequest ?? 0,
            title: notice.title,
            reason: notice.reason,
            text,
            link: `https://github.com/${repository}/issues/${notice.issue}`,
            merging: 0,
            questions: "",
          });
        }
        if (Option.isSome(yield* findOpenQuestion(key))) {
          yield* inbox.dismissIssueItems(repository, notice.issue, ["stopped"]);
        }
      });

      // deliver does each write of the stop notice once. The comment is the last write, so that a retry after a failed
      // write does not post it twice. A failed check write stops the comment, and it stops the item and the stop event
      // only when the notice creates the check, because the stop event of such a notice says that the check is failed.
      const deliver = Effect.fn("StopNotices.deliver")(function* (
        notice: Noticed,
        repositoryName: string,
      ) {
        const repository = yield* github.repository(repositoryName);
        const createdAt = yield* Schema.decodeEffect(Schema.DateTimeUtcFromString)(
          notice.createdAt,
        );
        const checked =
          notice.checkTitle === ""
            ? undefined
            : yield* failStoppedCheck(repository, notice).pipe(
                Effect.catchTag("GitHubError", (error) =>
                  gone(error) ? Effect.void : Effect.fail(error),
                ),
                Effect.result,
              );
        if (checked?._tag === "Failure" && notice.checkCreate) {
          return yield* checked.failure;
        }
        if (notice.text !== "") {
          yield* addStoppedItemOnce(notice, repositoryName, createdAt);
        }
        const events = yield* listStopEvents({
          workstreamRepository: notice.workstreamRepository,
          repository: repositoryName,
          issue: notice.issue,
          kind: notice.leadKind,
          payload: notice.leadText,
        });
        let delivered = false;
        for (const event of events) {
          delivered = delivered || (yield* notBefore(event.time, createdAt));
        }
        if (!delivered) {
          yield* go.addStopEvent({
            task: notice.task,
            title: notice.title,
            kind: notice.leadKind,
            text: notice.leadText,
          });
        }
        if (checked?._tag === "Failure") {
          return yield* checked.failure;
        }
        if (notice.text !== "") {
          yield* go
            .postComment(repositoryName, notice.issue, comment(notice))
            .pipe(Effect.catchTag("GoNotFound", () => Effect.void));
        }
      });

      const send = Effect.fn("StopNotices.send")(
        function* (repository: string, task: number) {
          for (const notice of yield* listNotices(repository)) {
            if (task !== 0 && notice.task !== task) {
              continue;
            }
            if (notice.state === "needs_human") {
              const delivered = yield* deliver(notice, repository).pipe(
                Effect.as(true),
                Effect.catch((error) =>
                  Effect.logWarning("The delivery of a stop notice failed.").pipe(
                    Effect.annotateLogs({
                      repository,
                      issue: String(notice.issue),
                      error: String(error),
                    }),
                    Effect.as(false),
                  ),
                ),
              );
              if (!delivered) {
                continue;
              }
            }
            yield* deleteNotice(notice.id);
          }
        },
        (effect) =>
          effect.pipe(
            lock.withPermits(1),
            Effect.catchTags({ SqlError: databaseError, SchemaError: databaseError }),
          ),
      );

      return StopNotices.of({ send });
    }),
  );
}
