import { Context, DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { AddToCreate, CopiedIssue } from "./api/IssueCreate.ts";
import { issueFields } from "./GitHub.ts";
import { GoSocket } from "./GoSocket.ts";

const projectLabel = "mobius:project";
const evergreenLabel = "mobius:evergreen";
const createField = "create";
const parentField = "parent";
const blockersField = "blockers";
const recordSource = "record";

const Id = Schema.Struct({ id: Schema.Int });

class MissingRow extends Schema.TaggedError<MissingRow>()("MissingRow", {
  message: Schema.String,
}) {}

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const copiedRow = (copied: typeof CopiedIssue.Type) => {
  const fields = issueFields({
    id: copied.githubId,
    title: copied.title,
    body: copied.body,
    state: copied.state,
    user: { login: copied.author },
    labels: copied.labels,
  });
  return {
    repository: copied.repository,
    number: copied.number,
    title: fields.title,
    body: fields.body,
    state: fields.state,
    author: fields.author,
    kind: fields.kind,
    github: fields.github,
  };
};

export class IssueCreate extends Context.Service<
  IssueCreate,
  {
    // addToCreate adds the row of issues with no number, its blockers and the outgoing changes create, parent and
    // blockers in order, in one transaction. A record stores the id of the row in its own row in the same
    // transaction. The row of a curator issue has the triage state. When start is true, the row gets the Start columns
    // with the source "record".
    readonly addToCreate: (
      request: typeof AddToCreate.Type,
    ) => Effect.Effect<{ issueId: number; createId: number }, DatabaseError>;
  }
>()("mobius/server/IssueCreate") {
  static readonly layer = Layer.effect(
    IssueCreate,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const goSocket = yield* GoSocket;

      const getWorkstream = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Id,
        execute: (row) =>
          sql`SELECT id FROM workstreams WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const CopiedRow = Schema.Struct({
        repository: Schema.String,
        number: Schema.Int,
        title: Schema.String,
        body: Schema.String,
        state: Schema.String,
        author: Schema.String,
        kind: Schema.String,
        github: Schema.String,
      });

      const addCopiedIssue = SqlSchema.findAll({
        Request: Schema.Struct({ ...CopiedRow.fields, workstream: Schema.Int }),
        Result: Id,
        execute: (row) => sql`
          INSERT INTO issues (repository, number, title, body, state, author, workstream, kind, evergreen, triage,
                              metadata)
          VALUES (${row.repository}, ${row.number}, ${row.title}, ${row.body}, ${row.state}, ${row.author},
                  ${row.workstream}, ${row.kind},
                  ${row.kind} = 'project' AND EXISTS (SELECT 1 FROM json_each(${row.github}, '$.labels') l WHERE l.value = ${evergreenLabel}),
                  EXISTS (SELECT 1 FROM json_each(${row.github}, '$.labels') l WHERE l.value = 'mobius:triage'),
                  json_object('github', json(${row.github})))
          ON CONFLICT (repository, number) DO UPDATE SET
            title = CASE WHEN issues.workstream IS NULL THEN excluded.title ELSE issues.title END,
            body = CASE WHEN issues.workstream IS NULL THEN excluded.body ELSE issues.body END,
            state = CASE WHEN issues.workstream IS NULL THEN excluded.state ELSE issues.state END,
            kind = CASE WHEN issues.workstream IS NULL THEN excluded.kind ELSE issues.kind END,
            evergreen = CASE WHEN issues.workstream IS NULL THEN excluded.evergreen ELSE issues.evergreen END,
            author = excluded.author,
            workstream = excluded.workstream,
            parent = CASE
              WHEN EXISTS (SELECT 1 FROM outgoing_changes c WHERE c.issue = issues.id AND c.field = 'parent' AND c.status = 'pending')
              THEN issues.parent
              ELSE excluded.parent
            END,
            metadata = json_set(issues.metadata, '$.github', json(json_extract(excluded.metadata, '$.github')))
          RETURNING id`,
      });

      const addCopiedBlockerIssue = SqlSchema.findAll({
        Request: CopiedRow,
        Result: Id,
        execute: (row) => sql`
          INSERT INTO issues (repository, number, title, body, state, author, kind, triage, metadata)
          VALUES (${row.repository}, ${row.number}, ${row.title}, ${row.body}, ${row.state}, ${row.author}, ${row.kind},
                  EXISTS (SELECT 1 FROM json_each(${row.github}, '$.labels') l WHERE l.value = 'mobius:triage'),
                  json_object('github', json(${row.github})))
          ON CONFLICT (repository, number) DO UPDATE SET
            title = CASE WHEN issues.triage THEN issues.title ELSE excluded.title END,
            state = excluded.state,
            author = excluded.author
          RETURNING id`,
      });

      const addBlocker = SqlSchema.void({
        Request: Schema.Struct({ issue: Schema.Int, blocker: Schema.Int }),
        execute: (row) =>
          sql`INSERT INTO blockers (issue, blocker) VALUES (${row.issue}, ${row.blocker}) ON CONFLICT DO NOTHING`,
      });

      const addIssue = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          title: Schema.String,
          body: Schema.String,
          author: Schema.String,
          workstream: Schema.Int,
          parent: Schema.NullOr(Schema.Int),
          kind: Schema.String,
          evergreen: Schema.Boolean,
          triage: Schema.Boolean,
          startAt: Schema.NullOr(Schema.String),
          startBy: Schema.String,
          metadata: Schema.String,
        }),
        Result: Id,
        execute: (row) => sql`
          INSERT INTO issues (repository, title, body, state, author, workstream, parent, kind, evergreen, triage,
                              start_requested_at, start_requested_by, metadata)
          VALUES (${row.repository}, ${row.title}, ${row.body}, 'open', ${row.author}, ${row.workstream}, ${row.parent},
                  ${row.kind}, ${row.evergreen ? 1 : 0}, ${row.triage ? 1 : 0}, ${row.startAt}, ${row.startBy},
                  ${row.metadata})
          RETURNING id`,
      });

      const addChange = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          issue: Schema.Int,
          field: Schema.String,
          text: Schema.NullOr(Schema.String),
          at: Schema.String,
        }),
        Result: Id,
        execute: (row) => sql`
          INSERT INTO outgoing_changes (integration, repository, issue, field, text, status, created_at)
          VALUES ('github', ${row.repository}, ${row.issue}, ${row.field}, ${row.text}, 'pending', ${row.at})
          RETURNING id`,
      });

      const RecordRow = Schema.Struct({ row: Schema.Int, id: Schema.Int });
      const setRecordRow = {
        ci_break: SqlSchema.void({
          Request: RecordRow,
          execute: (r) => sql`UPDATE ci_breaks SET issue_row = ${r.row} WHERE id = ${r.id}`,
        }),
        ci_failure: SqlSchema.void({
          Request: RecordRow,
          execute: (r) => sql`UPDATE ci_failures SET issue_row = ${r.row} WHERE id = ${r.id}`,
        }),
        check_timeout: SqlSchema.void({
          Request: RecordRow,
          execute: (r) => sql`UPDATE check_timeouts SET issue_row = ${r.row} WHERE id = ${r.id}`,
        }),
        init_failure: SqlSchema.void({
          Request: RecordRow,
          execute: (r) => sql`UPDATE init_failures SET issue_row = ${r.row} WHERE id = ${r.id}`,
        }),
      };

      const addToCreate = Effect.fn("IssueCreate.addToCreate")(function* (
        request: typeof AddToCreate.Type,
      ) {
        const { setting, record } = request;
        const mobius =
          request.curator || setting !== undefined || record !== undefined
            ? {
                ...(request.curator ? { curator: true } : {}),
                ...(record !== undefined ? { record: true } : {}),
                ...(setting !== undefined
                  ? {
                      implementer: {
                        harness: setting.harness,
                        ...(setting.model === "" ? {} : { model: setting.model }),
                        ...(setting.effort === "" ? {} : { effort: setting.effort }),
                      },
                    }
                  : {}),
              }
            : undefined;
        const metadata = JSON.stringify({
          github: { id: 0, labels: request.labels },
          ...(mobius === undefined ? {} : { mobius }),
        });
        const at = DateTime.formatIso(yield* DateTime.now);
        const kind = request.labels.includes(projectLabel) ? "project" : "task";

        const result = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const [workstream] = yield* getWorkstream({
                repository: request.workstreamRepository,
                number: request.workstream,
              });
              if (workstream === undefined) {
                return yield* Effect.fail(new MissingRow({ message: "the Workstream has no row" }));
              }
              let parent: number | null = null;
              if (request.parent !== undefined) {
                if (request.parent.id !== 0) {
                  parent = request.parent.id;
                } else if (request.parent.issue !== undefined) {
                  const [added] = yield* addCopiedIssue({
                    ...copiedRow(request.parent.issue),
                    workstream: workstream.id,
                  });
                  parent = added?.id ?? null;
                }
              }
              const [issue] = yield* addIssue({
                repository: request.repository,
                title: request.title,
                body: request.body,
                author: request.author,
                workstream: workstream.id,
                parent,
                kind,
                evergreen: kind === "project" && request.labels.includes(evergreenLabel),
                triage: request.curator,
                startAt: request.start ? at : null,
                startBy: request.start ? recordSource : "",
                metadata,
              });
              if (issue === undefined) {
                return yield* Effect.fail(
                  new MissingRow({ message: "the insert of the issue gave no row" }),
                );
              }
              if (record !== undefined) {
                yield* setRecordRow[record.kind]({ row: issue.id, id: record.id });
              }
              for (const blocker of request.blockers) {
                let blockerId = blocker.id;
                if (blockerId === 0 && blocker.issue !== undefined) {
                  const [added] = yield* addCopiedBlockerIssue(copiedRow(blocker.issue));
                  blockerId = added?.id ?? 0;
                }
                yield* addBlocker({ issue: issue.id, blocker: blockerId });
              }
              const change = (field: string, text: string | null) =>
                addChange({
                  repository: request.repository,
                  issue: issue.id,
                  field,
                  text,
                  at,
                }).pipe(Effect.map(([added]) => added?.id ?? 0));
              const createId = yield* change(
                createField,
                request.mark === "" ? null : request.mark,
              );
              yield* change(parentField, null);
              yield* change(blockersField, null);
              return { issueId: issue.id, createId };
            }),
          ),
        );
        yield* goSocket.publishWorkstreams;
        return result;
      });

      return IssueCreate.of({ addToCreate });
    }),
  );
}
