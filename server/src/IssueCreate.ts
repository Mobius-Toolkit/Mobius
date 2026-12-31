import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type {
  AddToCreate,
  CopiedIssue,
  SendCreate,
  SendCreateAnswer,
  SendParent,
} from "./api/IssueCreate.ts";
import {
  attempt,
  GitHub,
  type GitHubError,
  issue as readIssue,
  issueFields,
  refusedByGitHub,
  type Repository,
  type UnknownRepository,
} from "./GitHub.ts";
import { GoSession } from "./GoSession.ts";
import { GoSocket, type GoSocketError } from "./GoSocket.ts";
import { Slots } from "./Slots.ts";

const projectLabel = "mobius:project";
const evergreenLabel = "mobius:evergreen";
const createField = "create";
const parentField = "parent";
const blockersField = "blockers";
const recordSource = "record";
const triageLabel = "mobius:triage";
const implementerRole = "implementer";

const Metadata = Schema.fromJsonString(
  Schema.Struct({
    github: Schema.Struct({ labels: Schema.Array(Schema.String) }),
    mobius: Schema.optional(
      Schema.Struct({
        awaits_number: Schema.optional(Schema.Boolean),
        curator: Schema.optional(Schema.Boolean),
        record: Schema.optional(Schema.Boolean),
        refused: Schema.optional(Schema.String),
        implementer: Schema.optional(
          Schema.Struct({
            harness: Schema.String,
            model: Schema.optional(Schema.String),
            effort: Schema.optional(Schema.String),
          }),
        ),
      }),
    ),
  }),
);

const IssueToSend = Schema.Struct({
  id: Schema.Int,
  number: Schema.NullOr(Schema.Int),
  title: Schema.String,
  triage: Schema.Int,
  metadata: Schema.String,
  workstreamRepository: Schema.NullOr(Schema.String),
  workstreamNumber: Schema.NullOr(Schema.Int),
});

const IssueToLink = Schema.Struct({
  number: Schema.NullOr(Schema.Int),
  metadata: Schema.String,
  parent: Schema.NullOr(Schema.Int),
  parentRow: Schema.NullOr(Schema.Int),
  parentRepository: Schema.NullOr(Schema.String),
  parentNumber: Schema.NullOr(Schema.Int),
  workstreamRepository: Schema.NullOr(Schema.String),
  workstreamNumber: Schema.NullOr(Schema.Int),
});

const GitHubIdOfMetadata = Schema.fromJsonString(
  Schema.Struct({ github: Schema.Struct({ id: Schema.optional(Schema.Int) }) }),
);

const OwnWrite = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  field: Schema.String,
  metadata: Schema.String,
  at: Schema.String,
});

const bucketCapacity = 100;
const bucketField = "bucket";
const addedChange = "added";

const ErrorMessage = Schema.Struct({ message: Schema.String });

const quoted = (text: string) => JSON.stringify(text);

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
    // sendCreate sends the create change of the issue row: it finds or creates the issue on GitHub, writes its number
    // and github id, merges the row that a copy added for that number, and writes the number of a record and the kept
    // Implementer setting. It then adds the issue_created event when the row awaits its number, and marks the change
    // sent. The row keeps awaits_number until the event exists, so a send again after a crash adds one event. A
    // refusal of GitHub that no repeat can fix drops the row and refuses its changes. The caller holds the mutex of the
    // item.
    readonly sendCreate: (
      request: typeof SendCreate.Type,
    ) => Effect.Effect<
      typeof SendCreateAnswer.Type,
      DatabaseError | GitHubError | UnknownRepository | GoSocketError
    >;
    // sendParent links the issue as a sub-issue of its parent issue, or of the Workstream issue when the row has no
    // parent row, and marks the change sent. GitHub can refuse the link to the Workstream issue: the issue then goes
    // below an open bucket of the Workstream, and the row stores that bucket. The change waits while the parent row has
    // no number, and while no bucket takes the issue and the Workstream issue is full. A refusal that no repeat fixes
    // refuses the change. The caller holds the mutex of the item.
    readonly sendParent: (
      request: typeof SendParent.Type,
    ) => Effect.Effect<{ waiting: boolean }, DatabaseError | UnknownRepository>;
  }
>()("mobius/server/IssueCreate") {
  static readonly layer = Layer.effect(
    IssueCreate,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const goSocket = yield* GoSocket;
      const goSession = yield* GoSession;
      const github = yield* GitHub;
      const slots = yield* Slots;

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

      const getIssueToSend = SqlSchema.findAll({
        Request: Id,
        Result: IssueToSend,
        execute: (row) => sql`
          SELECT i.id, i.number, i.title, i.triage, i.metadata, w.repository AS workstreamRepository,
                 w.number AS workstreamNumber
          FROM issues i LEFT JOIN workstreams w ON w.id = i.workstream
          WHERE i.id = ${row.id}`,
      });

      const findCopied = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Id,
        execute: (row) =>
          sql`SELECT id FROM issues WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const FromTo = Schema.Struct({ from: Schema.Int, to: Schema.Int });
      const mergeCopied = [
        (row: typeof FromTo.Type) =>
          sql`UPDATE OR IGNORE blockers SET issue = ${row.to} WHERE issue = ${row.from}`,
        (row: typeof FromTo.Type) =>
          sql`UPDATE OR IGNORE blockers SET blocker = ${row.to} WHERE blocker = ${row.from}`,
        (row: typeof FromTo.Type) =>
          sql`DELETE FROM blockers WHERE issue = ${row.from} OR blocker = ${row.from}`,
        (row: typeof FromTo.Type) =>
          sql`UPDATE issues SET parent = ${row.to} WHERE parent = ${row.from}`,
        (row: typeof FromTo.Type) => sql`
          UPDATE outgoing_changes SET issue = ${row.to}
          WHERE issue = ${row.from}
            AND field NOT IN (SELECT c.field FROM outgoing_changes c WHERE c.issue = ${row.to})`,
        (row: typeof FromTo.Type) => sql`DELETE FROM outgoing_changes WHERE issue = ${row.from}`,
        (row: typeof FromTo.Type) => sql`DELETE FROM issues WHERE id = ${row.from}`,
      ].map((execute) => SqlSchema.void({ Request: FromTo, execute }));

      const setNumber = SqlSchema.findAll({
        Request: Schema.Struct({ id: Schema.Int, number: Schema.Int, githubId: Schema.Int }),
        Result: Id,
        execute: (row) => sql`
          UPDATE issues
          SET number = ${row.number},
              metadata = json_remove(json_set(metadata, '$.github.id', ${row.githubId}), '$.mobius')
          WHERE id = ${row.id} AND number IS NULL
          RETURNING id`,
      });

      const keepAwaiting = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, curator: Schema.Boolean }),
        execute: (row) => sql`
          UPDATE issues
          SET metadata = json_set(metadata, '$.mobius',
                                  json_object('awaits_number', json('true'), 'curator', json(${row.curator ? "true" : "false"})))
          WHERE id = ${row.id}`,
      });

      const clearMobius = SqlSchema.void({
        Request: Id,
        execute: (row) =>
          sql`UPDATE issues SET metadata = json_remove(metadata, '$.mobius') WHERE id = ${row.id}`,
      });

      const setChangeStatus = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, status: Schema.Literals(["sent", "refused"]) }),
        execute: (row) =>
          sql`UPDATE outgoing_changes SET status = ${row.status} WHERE id = ${row.id}`,
      });

      const markRefused = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, text: Schema.String }),
        execute: (row) => sql`
          UPDATE issues SET metadata = json_set(metadata, '$.mobius', json_object('refused', ${row.text}))
          WHERE id = ${row.id}`,
      });

      const hasRefusedEvent = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          workstream: Schema.Int,
          text: Schema.String,
        }),
        Result: Schema.Struct({ found: Schema.Int }),
        execute: (row) => sql`
          SELECT 1 AS found FROM lead_events
          WHERE kind = 'issue_create_refused' AND repository = ${row.repository}
            AND workstream = ${row.workstream} AND payload = ${row.text}`,
      });

      const hasCreatedEvent = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Schema.Struct({ found: Schema.Int }),
        execute: (row) => sql`
          SELECT 1 AS found FROM lead_events
          WHERE kind = 'issue_created' AND issue_repository = ${row.repository} AND issue = ${row.number}`,
      });

      const upsertImplementer = SqlSchema.void({
        Request: Schema.Struct({
          repository: Schema.String,
          issue: Schema.Int,
          harness: Schema.String,
          model: Schema.String,
          effort: Schema.String,
          at: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO issue_bindings (repository, issue, role, harness, model, effort, updated_at)
          VALUES (${row.repository}, ${row.issue}, ${implementerRole}, ${row.harness}, ${row.model}, ${row.effort}, ${row.at})
          ON CONFLICT (repository, issue, role) DO UPDATE SET harness = excluded.harness, model = excluded.model,
            effort = excluded.effort, updated_at = excluded.updated_at`,
      });

      const setRecordNumber = [
        (r: typeof RecordRow.Type) =>
          sql`UPDATE ci_breaks SET issue = ${r.id} WHERE issue_row = ${r.row}`,
        (r: typeof RecordRow.Type) => sql`
          UPDATE ci_failures SET issue = ${r.id}
          WHERE issue = 0 AND ended_at = '' AND id IN (
            SELECT failure FROM ci_failure_places
            WHERE ci_break IN (SELECT ci_breaks.id FROM ci_breaks WHERE ci_breaks.issue_row = ${r.row})
          )`,
        (r: typeof RecordRow.Type) =>
          sql`UPDATE ci_failures SET issue = ${r.id} WHERE issue_row = ${r.row}`,
        (r: typeof RecordRow.Type) =>
          sql`UPDATE check_timeouts SET issue = ${r.id} WHERE issue_row = ${r.row}`,
        (r: typeof RecordRow.Type) =>
          sql`UPDATE init_failures SET issue = ${r.id} WHERE issue_row = ${r.row}`,
      ].map((execute) => SqlSchema.void({ Request: RecordRow, execute }));

      const clearRecordRow = [
        (r: typeof Id.Type) => sql`UPDATE ci_breaks SET issue_row = NULL WHERE issue_row = ${r.id}`,
        (r: typeof Id.Type) =>
          sql`UPDATE ci_failures SET issue_row = NULL WHERE issue_row = ${r.id}`,
        (r: typeof Id.Type) =>
          sql`UPDATE check_timeouts SET issue_row = NULL WHERE issue_row = ${r.id}`,
        (r: typeof Id.Type) =>
          sql`UPDATE init_failures SET issue_row = NULL WHERE issue_row = ${r.id}`,
      ].map((execute) => SqlSchema.void({ Request: Id, execute }));

      const dropRow = [
        (r: typeof Id.Type) =>
          sql`UPDATE outgoing_changes SET status = 'refused' WHERE status = 'pending' AND issue = ${r.id}`,
        (r: typeof Id.Type) => sql`DELETE FROM blockers WHERE issue = ${r.id}`,
        (r: typeof Id.Type) => sql`DELETE FROM issues WHERE id = ${r.id} AND number IS NULL`,
      ].map((execute) => SqlSchema.void({ Request: Id, execute }));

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

      const findOrCreateIssue = Effect.fn("IssueCreate.findOrCreateIssue")(function* (
        repository: Repository,
        marker: string,
        title: string,
        body: string,
        labels: ReadonlyArray<string>,
      ) {
        const listed = yield* attempt(() =>
          repository.octokit.request("GET /repos/{owner}/{repo}/issues", {
            owner: repository.owner,
            repo: repository.name,
            state: "all",
            sort: "created",
            direction: "desc",
            per_page: 100,
          }),
        );
        const app = `${repository.appSlug}[bot]`.toLowerCase();
        const found = listed.data.find(
          (issue) =>
            issue.pull_request === undefined &&
            issue.user?.login.toLowerCase() === app &&
            (issue.body ?? "").includes(marker),
        );
        if (found !== undefined) {
          return { id: Number(found.id), number: found.number };
        }
        const created = yield* attempt(() =>
          repository.octokit.request("POST /repos/{owner}/{repo}/issues", {
            owner: repository.owner,
            repo: repository.name,
            title,
            body: `${body}\n\n${marker}`,
            labels: [...labels],
          }),
        );
        return { id: Number(created.data.id), number: created.data.number };
      });

      const sendCreate = Effect.fn("IssueCreate.sendCreate")(function* (
        request: typeof SendCreate.Type,
      ) {
        const [row] = yield* database(getIssueToSend({ id: request.issue }));
        if (row === undefined) {
          return yield* database(Effect.fail(new MissingRow({ message: "the issue has no row" })));
        }
        const meta = yield* database(Schema.decodeEffect(Metadata)(row.metadata));
        const mobius = meta.mobius;
        if (row.workstreamRepository === null || row.workstreamNumber === null) {
          return yield* database(
            Effect.fail(new MissingRow({ message: "the issue is not in a Workstream" })),
          );
        }
        const workstream = { repository: row.workstreamRepository, number: row.workstreamNumber };
        const record = mobius?.record === true;

        const finish = Effect.fn("IssueCreate.finish")(function* (number: number) {
          if (mobius?.awaits_number === true) {
            const owed =
              (yield* database(hasCreatedEvent({ repository: request.repository, number })))
                .length === 0;
            if (owed) {
              const name = `${request.repository}#${number} ${quoted(row.title)}`;
              yield* goSession.leadEvent({
                workstreamRepository: workstream.repository,
                workstream: workstream.number,
                repository: request.repository,
                issue: number,
                kind: "issue_created",
                text:
                  mobius.curator === true
                    ? `Mobius created ${name} of a create_issue call of the Curator.`
                    : `Mobius created ${name} of your earlier create_issue call.`,
                links: [
                  { text: name, kind: "task", repository: request.repository, number, name: "" },
                ],
              });
            }
            yield* database(clearMobius({ id: row.id }));
          }
          yield* database(setChangeStatus({ id: request.change, status: "sent" }));
        });

        const drop = Effect.fn("IssueCreate.drop")(function* (text: string | undefined) {
          if (text !== undefined) {
            const owed =
              (yield* database(
                hasRefusedEvent({
                  repository: workstream.repository,
                  workstream: workstream.number,
                  text,
                }),
              )).length === 0;
            if (owed) {
              yield* goSession.leadEvent({
                workstreamRepository: workstream.repository,
                workstream: workstream.number,
                repository: request.repository,
                issue: 0,
                kind: "issue_create_refused",
                text,
                links: [],
              });
            }
          }
          yield* database(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* setChangeStatus({ id: request.change, status: "refused" });
                for (const dropStatement of dropRow) {
                  yield* dropStatement({ id: row.id });
                }
                if (record) {
                  for (const clear of clearRecordRow) {
                    yield* clear({ id: row.id });
                  }
                }
              }),
            ),
          );
          yield* goSocket.publishWorkstreams;
          return { status: "dropped" as const, number: 0, record: false };
        });

        if (row.number !== null) {
          yield* finish(row.number);
          return { status: "sent" as const, number: row.number, record: false };
        }
        if (mobius?.refused !== undefined) {
          return yield* drop(mobius.refused);
        }

        const labels = row.triage === 0 ? meta.github.labels : [...meta.github.labels, triageLabel];
        const repository = yield* github.repository(request.repository);
        const outcome = yield* findOrCreateIssue(
          repository,
          `<!-- mobius:write ${request.change} -->`,
          row.title,
          request.body,
          labels,
        ).pipe(
          Effect.map((created) => ({ created })),
          Effect.catchTag("GitHubError", (error) => Effect.succeed({ error })),
        );

        if ("error" in outcome) {
          const { error } = outcome;
          yield* Effect.logWarning("The create of the issue failed.").pipe(
            Effect.annotateLogs({
              repository: request.repository,
              issue: row.id,
              error: String(error),
            }),
          );
          if (!refusedByGitHub(error)) {
            return { status: "waiting" as const, number: 0, record: false };
          }
          if (record) {
            return yield* drop(undefined);
          }
          const reason = Option.match(Schema.decodeUnknownOption(ErrorMessage)(error.cause), {
            onNone: () => String(error),
            onSome: ({ message }) => message,
          });
          const text =
            mobius?.curator === true
              ? `GitHub refused the create of the issue ${quoted(row.title)} of the Curator: ${reason}.`
              : `GitHub refused the create of the issue ${quoted(row.title)}: ${reason}. Create it again with create_issue.`;
          yield* database(markRefused({ id: row.id, text }));
          return yield* drop(text);
        }

        const { id: githubId, number } = outcome.created;
        const at = DateTime.formatIso(yield* DateTime.now);
        const implementer = mobius?.implementer;
        yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const [copied] = yield* findCopied({ repository: request.repository, number });
              if (copied !== undefined) {
                for (const merge of mergeCopied) {
                  yield* merge({ from: copied.id, to: row.id });
                }
              }
              const [set] = yield* setNumber({ id: row.id, number, githubId });
              if (set === undefined) {
                return yield* Effect.fail(new MissingRow({ message: "the issue row is gone" }));
              }
              if (mobius?.awaits_number === true) {
                yield* keepAwaiting({ id: row.id, curator: mobius.curator === true });
              }
              if (record) {
                for (const write of setRecordNumber) {
                  yield* write({ row: row.id, id: number });
                }
              }
              if (implementer !== undefined) {
                yield* upsertImplementer({
                  repository: request.repository,
                  issue: number,
                  harness: implementer.harness,
                  model: implementer.model ?? "",
                  effort: implementer.effort ?? "",
                  at,
                });
              }
            }),
          ),
        );
        yield* finish(number);
        if (implementer !== undefined) {
          yield* goSocket.publishPauses;
          yield* slots.wake;
        }
        yield* goSocket.publishWorkstreams;
        return { status: "sent" as const, number, record };
      });

      const getIssueToLink = SqlSchema.findAll({
        Request: Id,
        Result: IssueToLink,
        execute: (row) => sql`
          SELECT i.number, i.metadata, i.parent, p.id AS parentRow, p.repository AS parentRepository,
                 p.number AS parentNumber, w.repository AS workstreamRepository, w.number AS workstreamNumber
          FROM issues i
          LEFT JOIN workstreams w ON w.id = i.workstream
          LEFT JOIN issues p ON p.id = i.parent
          WHERE i.id = ${row.id}`,
      });

      const addOwnWrite = SqlSchema.findAll({
        Request: OwnWrite,
        Result: Id,
        execute: (row) => sql`
          INSERT INTO own_writes (integration, repository, number, field, metadata, created_at)
          VALUES ('github', ${row.repository}, ${row.number}, ${row.field}, ${row.metadata}, ${row.at})
          RETURNING id`,
      });

      const deleteOwnWrite = SqlSchema.void({
        Request: Id,
        execute: (row) => sql`DELETE FROM own_writes WHERE id = ${row.id}`,
      });

      const listOpenBuckets = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, workstream: Schema.Int }),
        Result: Schema.Struct({ number: Schema.Int }),
        execute: (row) => sql`
          SELECT CAST(json_extract(b.value, '$.number') AS INTEGER) AS number
          FROM workstreams w, json_each(w.metadata, '$.github.buckets') b
          WHERE w.repository = ${row.repository} AND w.number = ${row.workstream}
            AND json_extract(b.value, '$.state') = 'open' AND json_extract(b.value, '$.number') IS NOT NULL
            AND coalesce(json_extract(b.value, '$.pending'), 0) = 0
          ORDER BY json_extract(b.value, '$.number') DESC`,
      });

      const setBucket = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, bucket: Schema.Int }),
        execute: (row) => sql`
          UPDATE issues SET metadata = json_set(metadata, '$.github.bucket', ${row.bucket}) WHERE id = ${row.id}`,
      });

      const sendParent = Effect.fn("IssueCreate.sendParent")(function* (
        request: typeof SendParent.Type,
      ) {
        const [row] = yield* database(getIssueToLink({ id: request.issue }));
        if (row === undefined || row.number === null) {
          return yield* database(Effect.fail(new MissingRow({ message: "the issue has no row" })));
        }
        const number = row.number;
        const refuse = Effect.fn("IssueCreate.refuse")(function* () {
          yield* database(setChangeStatus({ id: request.change, status: "refused" }));
          return { waiting: false };
        });
        const failed = Effect.fn("IssueCreate.failed")(function* (error: GitHubError) {
          yield* Effect.logWarning("The send of the parent failed.").pipe(
            Effect.annotateLogs({
              repository: request.repository,
              issue: number,
              error: String(error),
            }),
          );
          return refusedByGitHub(error) ? yield* refuse() : { waiting: true };
        });
        const named = (name: string, from: Repository) =>
          name.toLowerCase() === from.fullName.toLowerCase()
            ? Effect.succeed(from)
            : github
                .repository(name)
                .pipe(Effect.catchTag("UnknownRepository", () => Effect.succeed(undefined)));

        const repository = yield* github.repository(request.repository);
        let parentName = row.workstreamRepository;
        let parentNumber = row.workstreamNumber;
        if (row.parent !== null) {
          if (row.parentRow === null) {
            yield* Effect.logWarning("The parent row is gone.").pipe(
              Effect.annotateLogs({ repository: request.repository, issue: number }),
            );
            return yield* refuse();
          }
          if (row.parentNumber === null || row.parentRepository === null) {
            return { waiting: true };
          }
          parentName = row.parentRepository;
          parentNumber = row.parentNumber;
        }
        if (parentName === null || parentNumber === null) {
          return yield* refuse();
        }
        const parentRepository = yield* named(parentName, repository);
        if (parentRepository === undefined) {
          return yield* refuse();
        }

        const meta = yield* database(Schema.decodeEffect(GitHubIdOfMetadata)(row.metadata));
        let githubId = meta.github.id ?? 0;
        if (githubId === 0) {
          const found = yield* readIssue(repository, number).pipe(Effect.result);
          if (found._tag === "Failure") {
            return yield* failed(found.failure);
          }
          if (Option.isNone(found.success)) {
            return yield* refuse();
          }
          githubId = Number(found.success.value.id);
        }

        const link = Effect.fn("IssueCreate.link")(function* (
          target: Repository,
          parent: number,
          field: string,
          metadata: object,
        ) {
          const own = yield* database(
            addOwnWrite({
              repository: request.repository,
              number,
              field,
              metadata: JSON.stringify(metadata),
              at: DateTime.formatIso(yield* DateTime.now),
            }),
          );
          const result = yield* attempt(() =>
            target.octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", {
              owner: target.owner,
              repo: target.name,
              issue_number: parent,
              sub_issue_id: githubId,
              replace_parent: true,
            }),
          ).pipe(Effect.result);
          if (result._tag === "Failure") {
            for (const added of own) {
              yield* database(deleteOwnWrite({ id: added.id }));
            }
          }
          return result;
        });

        const linked = yield* link(parentRepository, parentNumber, "parent", {
          parent_repository: parentRepository.fullName,
          parent: parentNumber,
          change: addedChange,
        });
        if (linked._tag === "Success") {
          yield* database(setChangeStatus({ id: request.change, status: "sent" }));
          return { waiting: false };
        }
        if (row.parent !== null || !refusedByGitHub(linked.failure)) {
          return yield* failed(linked.failure);
        }

        const buckets = yield* database(
          listOpenBuckets({ repository: parentRepository.fullName, workstream: parentNumber }),
        );
        for (const bucket of buckets) {
          const result = yield* link(parentRepository, bucket.number, bucketField, {
            label: "",
            change: addedChange,
          });
          if (result._tag === "Failure") {
            if (!refusedByGitHub(result.failure)) {
              return yield* failed(result.failure);
            }
            yield* Effect.logWarning("The bucket refused the parent.").pipe(
              Effect.annotateLogs({
                repository: request.repository,
                issue: number,
                bucket: bucket.number,
                error: String(result.failure),
              }),
            );
            continue;
          }
          yield* database(setBucket({ id: request.issue, bucket: bucket.number }));
          yield* database(setChangeStatus({ id: request.change, status: "sent" }));
          return { waiting: false };
        }
        const direct = yield* attempt(() =>
          parentRepository.octokit.request(
            "GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues",
            {
              owner: parentRepository.owner,
              repo: parentRepository.name,
              issue_number: parentNumber,
              per_page: bucketCapacity,
            },
          ),
        ).pipe(Effect.result);
        if (direct._tag === "Failure") {
          return yield* failed(direct.failure);
        }
        if (direct.success.data.length >= bucketCapacity) {
          return { waiting: true };
        }
        return yield* failed(linked.failure);
      });

      return IssueCreate.of({ addToCreate, sendCreate, sendParent });
    }),
  );
}
