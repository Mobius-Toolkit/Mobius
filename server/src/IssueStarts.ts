import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { GitHub, issue, issueEvents, openIssuesWithLabel } from "./GitHub.ts";
import type { GitHubError, UnknownRepository } from "./GitHub.ts";
import { GoSocket } from "./GoSocket.ts";

const readyLabel = "mobius:ready";
const triageLabel = "mobius:triage";
const projectLabel = "mobius:project";
const readyUpgradeEndpoint = "ready_upgrade";
const issuesEndpoint = "issues";
const startField = "start";
const labeledChange = "labeled";

const RepositoryNumber = Schema.Struct({ repository: Schema.String, number: Schema.Int });
const Found = Schema.Struct({ found: Schema.Int });

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

export class IssueStarts extends Context.Service<
  IssueStarts,
  {
    // requestStart sets the Start of the issue. An issue with no row gets a row with no Workstream. It gives false, and
    // stores nothing, for an issue with no row that GitHub does not give or gives closed.
    readonly requestStart: (
      repository: string,
      number: number,
      by: string,
    ) => Effect.Effect<boolean, DatabaseError | GitHubError | UnknownRepository>;
    readonly clearStart: (repository: string, number: number) => Effect.Effect<void, DatabaseError>;
    // upgradeReadyStarts reads the open issues with mobius:ready one time on the first poll of a repository or after an
    // upgrade, and records each add event as an incoming start change, so waiting Starts from before the issues cursor
    // are not lost. copied tells that Go copied the issues of the repository.
    readonly upgradeReadyStarts: (
      repository: string,
      copied: boolean,
    ) => Effect.Effect<void, DatabaseError | GitHubError | UnknownRepository>;
  }
>()("mobius/server/IssueStarts") {
  static readonly layer = Layer.effect(
    IssueStarts,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const goSocket = yield* GoSocket;

      const hasIssue = SqlSchema.findAll({
        Request: RepositoryNumber,
        Result: Found,
        execute: (row) =>
          sql`SELECT 1 AS found FROM issues WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const setStart = SqlSchema.void({
        Request: Schema.Struct({
          ...RepositoryNumber.fields,
          at: Schema.String,
          by: Schema.String,
        }),
        execute: (row) => sql`
          UPDATE issues SET start_requested_at = ${row.at}, start_requested_by = ${row.by}
          WHERE repository = ${row.repository} AND number = ${row.number} AND state = 'open'`,
      });

      const addStartIssue = SqlSchema.void({
        Request: Schema.Struct({
          ...RepositoryNumber.fields,
          title: Schema.String,
          body: Schema.String,
          state: Schema.String,
          author: Schema.String,
          kind: Schema.String,
          github: Schema.String,
          at: Schema.String,
          by: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO issues (repository, number, title, body, state, author, kind, triage, start_requested_at,
                              start_requested_by, metadata)
          VALUES (${row.repository}, ${row.number}, ${row.title}, ${row.body}, ${row.state}, ${row.author}, ${row.kind},
                  EXISTS (SELECT 1 FROM json_each(${row.github}, '$.labels') l WHERE l.value = ${triageLabel}),
                  ${row.at}, ${row.by}, json_object('github', json(${row.github})))
          ON CONFLICT (repository, number) DO UPDATE SET
            start_requested_at = excluded.start_requested_at,
            start_requested_by = excluded.start_requested_by
          WHERE issues.state = 'open'`,
      });

      const clearIssueStart = SqlSchema.findAll({
        Request: RepositoryNumber,
        Result: Found,
        execute: (row) => sql`
          UPDATE issues SET start_requested_at = NULL, start_requested_by = ''
          WHERE repository = ${row.repository} AND number = ${row.number}
            AND (start_requested_at IS NOT NULL OR start_requested_by != '')
          RETURNING 1 AS found`,
      });

      const hasCursor = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, endpoint: Schema.String }),
        Result: Found,
        execute: (row) => sql`
          SELECT 1 AS found FROM sync_cursors WHERE repository = ${row.repository} AND endpoint = ${row.endpoint}`,
      });

      const addIncomingChange = SqlSchema.void({
        Request: Schema.Struct({
          externalId: Schema.String,
          repository: Schema.String,
          number: Schema.Int,
          actor: Schema.String,
          metadata: Schema.String,
          createdAt: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO incoming_changes (integration, external_id, repository, number, field, change, actor, metadata,
                                        status, created_at)
          VALUES ('github', ${row.externalId}, ${row.repository}, ${row.number}, ${startField}, ${labeledChange},
                  ${row.actor}, ${row.metadata}, 'pending', ${row.createdAt})
          ON CONFLICT (integration, external_id) DO NOTHING`,
      });

      const deleteCursor = SqlSchema.void({
        Request: Schema.Struct({ repository: Schema.String, endpoint: Schema.String }),
        execute: (row) =>
          sql`DELETE FROM sync_cursors WHERE repository = ${row.repository} AND endpoint = ${row.endpoint}`,
      });

      const requestStart = Effect.fn("IssueStarts.requestStart")(function* (
        repository: string,
        number: number,
        by: string,
      ) {
        const known = (yield* database(hasIssue({ repository, number }))).length > 0;
        const at = DateTime.formatIso(yield* DateTime.now);
        if (known) {
          yield* database(sql.withTransaction(setStart({ repository, number, at, by })));
        } else {
          const found = yield* issue(yield* github.repository(repository), number);
          if (Option.isNone(found) || found.value.state !== "open") {
            return false;
          }
          const labels = found.value.labels
            .map((label) => (typeof label === "string" ? label : (label.name ?? "")))
            .toSorted();
          yield* database(
            sql.withTransaction(
              addStartIssue({
                repository,
                number,
                title: found.value.title,
                body: found.value.body ?? "",
                state: found.value.state,
                author: found.value.user?.login ?? "",
                kind: labels.includes(projectLabel) ? "project" : "task",
                github: JSON.stringify({ id: found.value.id, labels }),
                at,
                by,
              }),
            ),
          );
        }
        yield* goSocket.publishWorkstreams;
        return true;
      });

      const clearStart = Effect.fn("IssueStarts.clearStart")(function* (
        repository: string,
        number: number,
      ) {
        const cleared = yield* database(clearIssueStart({ repository, number }));
        if (cleared.length > 0) {
          yield* goSocket.publishWorkstreams;
        }
      });

      const upgradeReadyStarts = Effect.fn("IssueStarts.upgradeReadyStarts")(function* (
        repository: string,
        copied: boolean,
      ) {
        const cursor = (endpoint: string) => hasCursor({ repository, endpoint });
        if ((yield* database(cursor(readyUpgradeEndpoint))).length === 0) {
          if (!copied || (yield* database(cursor(issuesEndpoint))).length > 0) {
            return;
          }
        }
        const read = yield* github.repository(repository);
        const events: Array<{ number: number; id: number; actor: string }> = [];
        for (const found of yield* openIssuesWithLabel(read, readyLabel)) {
          const ready = (yield* issueEvents(read, found.number)).findLast(
            (event) =>
              event.event === labeledChange && "label" in event && event.label.name === readyLabel,
          );
          if (ready?.actor) {
            events.push({ number: found.number, id: ready.id, actor: ready.actor.login });
          }
        }
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        const metadata = JSON.stringify({ label: readyLabel, upgrade: true });
        yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              for (const event of events) {
                yield* addIncomingChange({
                  externalId: String(event.id),
                  repository,
                  number: event.number,
                  actor: event.actor,
                  metadata,
                  createdAt,
                });
              }
              yield* deleteCursor({ repository, endpoint: readyUpgradeEndpoint });
            }),
          ),
        );
      });

      return IssueStarts.of({ requestStart, clearStart, upgradeReadyStarts });
    }),
  );
}
