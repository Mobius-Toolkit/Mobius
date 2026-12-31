import { Context, DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type {
  AddWorkstreamToCreate,
  DropWorkstreamCreate,
  SendWorkstreamCreate,
  SendWorkstreamCreateAnswer,
} from "./api/WorkstreamCreate.ts";
import { GitHub, type GitHubError, refusedByGitHub, type UnknownRepository } from "./GitHub.ts";
import { GoSession } from "./GoSession.ts";
import { GoSocket, type GoSocketError } from "./GoSocket.ts";
import { findOrCreateIssue } from "./IssueCreate.ts";

const createField = "create";

class MissingRow extends Schema.TaggedError<MissingRow>()("MissingRow", {
  message: Schema.String,
}) {}

const Id = Schema.Struct({ id: Schema.Int });

const PendingAction = Schema.Struct({
  createdWorkstream: Schema.NullOr(Schema.Int),
  role: Schema.String,
  workstream: Schema.Int,
});

const WorkstreamToCreate = Schema.Struct({
  number: Schema.NullOr(Schema.Int),
  title: Schema.String,
  body: Schema.String,
  evergreen: Schema.BooleanFromBit,
  maintenance: Schema.BooleanFromBit,
  skills: Schema.BooleanFromBit,
});

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const quote = (text: string) =>
  text === ""
    ? ""
    : text
        .replace(/\n$/, "")
        .split("\n")
        .map((line) => `> ${line}`)
        .join("\n");

const timeText = (at: DateTime.DateTime) => {
  const iso = DateTime.formatIso(at);
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
};

export class WorkstreamCreate extends Context.Service<
  WorkstreamCreate,
  {
    // add adds the row of the new Workstream with no number, and its create change, in one transaction. With an
    // approved action, it also sets created_workstream of the action. A second add of the same action finds
    // created_workstream, so it adds no second row. It gives the id of the row and the id of its create change.
    readonly add: (
      request: typeof AddWorkstreamToCreate.Type,
    ) => Effect.Effect<{ workstream: number; change: number }, DatabaseError>;
    // send finds or creates the issue of the Workstream row with the title and the Brief, and the marker of the change.
    // It writes the number to the row, adds the outgoing changes that write the label, the settings and the Brief to
    // the issue, and adds the creation event for the Lead. A row that has a number has its issue, so a send again only
    // adds a creation event that is missing. The caller holds the mutex of the item.
    readonly send: (
      request: typeof SendWorkstreamCreate.Type,
    ) => Effect.Effect<
      typeof SendWorkstreamCreateAnswer.Type,
      DatabaseError | GitHubError | UnknownRepository | GoSocketError
    >;
    // drop marks the create change refused, deletes the row of the Workstream that has no number, and clears
    // created_workstream of the action, so a new approval of the action adds a new row and a new change.
    readonly drop: (
      request: typeof DropWorkstreamCreate.Type,
    ) => Effect.Effect<void, DatabaseError>;
  }
>()("mobius/server/WorkstreamCreate") {
  static readonly layer = Layer.effect(
    WorkstreamCreate,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const goSocket = yield* GoSocket;
      const goSession = yield* GoSession;
      const github = yield* GitHub;

      const getPendingAction = SqlSchema.findAll({
        Request: Id,
        Result: PendingAction,
        execute: (row) => sql`
          SELECT created_workstream AS createdWorkstream, role, workstream
          FROM pending_actions WHERE id = ${row.id}`,
      });

      const getCreateChange = SqlSchema.findAll({
        Request: Id,
        Result: Id,
        execute: (row) =>
          sql`SELECT id FROM outgoing_changes WHERE field = ${createField} AND workstream = ${row.id}`,
      });

      const addWorkstream = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          title: Schema.String,
          body: Schema.String,
          at: Schema.String,
          evergreen: Schema.Boolean,
          maintenance: Schema.Boolean,
          skills: Schema.Boolean,
          creator: Schema.NullOr(Schema.Int),
        }),
        Result: Id,
        execute: (row) => sql`
          INSERT INTO workstreams (repository, title, body, state, created_at, autopilot, auto_merge, evergreen,
                                   maintenance, skills, creator_workstream)
          VALUES (${row.repository}, ${row.title}, ${row.body}, 'open', ${row.at}, 0, 0, ${row.evergreen ? 1 : 0},
                  ${row.maintenance ? 1 : 0}, ${row.skills ? 1 : 0}, ${row.creator})
          RETURNING id`,
      });

      const addChange = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          workstream: Schema.NullOr(Schema.Int),
          number: Schema.NullOr(Schema.Int),
          field: Schema.String,
          at: Schema.String,
        }),
        Result: Id,
        execute: (row) => sql`
          INSERT INTO outgoing_changes (integration, repository, number, workstream, field, status, created_at)
          VALUES ('github', ${row.repository}, ${row.number}, ${row.workstream}, ${row.field}, 'pending', ${row.at})
          RETURNING id`,
      });

      const setCreatedWorkstream = SqlSchema.void({
        Request: Schema.Struct({ workstream: Schema.Int, id: Schema.Int }),
        execute: (row) =>
          sql`UPDATE pending_actions SET created_workstream = ${row.workstream} WHERE id = ${row.id}`,
      });

      const getWorkstreamToCreate = SqlSchema.findAll({
        Request: Id,
        Result: WorkstreamToCreate,
        execute: (row) => sql`
          SELECT number, title, body, evergreen, maintenance, skills FROM workstreams WHERE id = ${row.id}`,
      });

      const setNumber = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, number: Schema.Int }),
        execute: (row) =>
          sql`UPDATE workstreams SET number = ${row.number} WHERE id = ${row.id} AND number IS NULL`,
      });

      const hasCreationEvent = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, number: Schema.Int }),
        Result: Schema.Struct({ found: Schema.Int }),
        execute: (row) => sql`
          SELECT 1 AS found FROM lead_events
          WHERE kind = 'creation' AND repository = ${row.repository} AND workstream = ${row.number}`,
      });

      const setChangeStatus = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, status: Schema.Literals(["refused"]) }),
        execute: (row) =>
          sql`UPDATE outgoing_changes SET status = ${row.status} WHERE id = ${row.id}`,
      });

      const deleteWorkstream = SqlSchema.void({
        Request: Id,
        execute: (row) => sql`DELETE FROM workstreams WHERE id = ${row.id} AND number IS NULL`,
      });

      const clearCreatedWorkstream = SqlSchema.void({
        Request: Id,
        execute: (row) => sql`
          UPDATE pending_actions SET created_workstream = NULL, awaits_number = 0
          WHERE created_workstream = ${row.id}`,
      });

      const add = Effect.fn("WorkstreamCreate.add")(function* (
        request: typeof AddWorkstreamToCreate.Type,
      ) {
        const at = DateTime.formatIso(yield* DateTime.now);
        const result = yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              let creator: number | null = null;
              if (request.action !== 0) {
                const [action] = yield* getPendingAction({ id: request.action });
                if (action === undefined) {
                  return yield* Effect.fail(new MissingRow({ message: "the action has no row" }));
                }
                if (action.createdWorkstream !== null) {
                  const [existing] = yield* getCreateChange({ id: action.createdWorkstream });
                  if (existing === undefined) {
                    return yield* Effect.fail(
                      new MissingRow({ message: "the Workstream has no create change" }),
                    );
                  }
                  return {
                    workstream: action.createdWorkstream,
                    change: existing.id,
                    added: false,
                  };
                }
                if (action.role === "lead") {
                  creator = action.workstream;
                }
              }
              const [workstream] = yield* addWorkstream({
                repository: request.repository,
                title: request.title,
                body: request.brief,
                at,
                evergreen: request.evergreen || request.maintenance,
                maintenance: request.maintenance,
                skills: request.skills,
                creator,
              });
              if (workstream === undefined) {
                return yield* Effect.fail(
                  new MissingRow({ message: "the insert of the Workstream gave no row" }),
                );
              }
              const [change] = yield* addChange({
                repository: request.repository,
                workstream: workstream.id,
                number: null,
                field: createField,
                at,
              });
              if (change === undefined) {
                return yield* Effect.fail(
                  new MissingRow({ message: "the insert of the change gave no row" }),
                );
              }
              if (request.action !== 0) {
                yield* setCreatedWorkstream({ workstream: workstream.id, id: request.action });
              }
              return { workstream: workstream.id, change: change.id, added: true };
            }),
          ),
        );
        if (result.added) {
          yield* goSocket.publishWorkstreams;
        }
        return { workstream: result.workstream, change: result.change };
      });

      const send = Effect.fn("WorkstreamCreate.send")(function* (
        request: typeof SendWorkstreamCreate.Type,
      ) {
        const [row] = yield* database(getWorkstreamToCreate({ id: request.workstream }));
        if (row === undefined) {
          yield* Effect.logWarning("The row of the Workstream to create is gone.").pipe(
            Effect.annotateLogs({ repository: request.repository, workstream: request.workstream }),
          );
          return { status: "gone" as const, number: 0, filled: false };
        }
        const repository = yield* github.repository(request.repository);
        let number = row.number;
        let filled = false;
        if (number === null) {
          const outcome = yield* findOrCreateIssue(
            repository,
            `<!-- mobius:write ${request.change} -->`,
            row.title,
            row.body,
            [],
          ).pipe(
            Effect.map((created) => ({ created })),
            Effect.catchTag("GitHubError", (error) => Effect.succeed({ error })),
          );
          if ("error" in outcome) {
            yield* Effect.logWarning("The create of the Workstream failed.").pipe(
              Effect.annotateLogs({
                repository: request.repository,
                workstream: request.workstream,
                error: String(outcome.error),
              }),
            );
            return {
              status: refusedByGitHub(outcome.error) ? ("refused" as const) : ("waiting" as const),
              number: 0,
              filled: false,
            };
          }
          const created = outcome.created.number;
          const fields = [
            "workstream",
            ...(row.evergreen ? ["evergreen"] : []),
            ...(row.maintenance ? ["maintenance"] : []),
            ...(row.skills ? ["skills"] : []),
            "body",
          ];
          const at = DateTime.formatIso(yield* DateTime.now);
          yield* database(
            sql.withTransaction(
              Effect.gen(function* () {
                yield* setNumber({ id: request.workstream, number: created });
                for (const field of fields) {
                  yield* addChange({
                    repository: request.repository,
                    workstream: null,
                    number: created,
                    field,
                    at,
                  });
                }
              }),
            ),
          );
          number = created;
          filled = true;
          yield* goSocket.publishWorkstreams;
        }
        const owed =
          (yield* database(hasCreationEvent({ repository: request.repository, number }))).length ===
          0;
        if (owed) {
          const name = `#${number} "${row.title}"`;
          const text = `${timeText(yield* DateTime.now)} creation of Workstream #${number} "${row.title}" by @${repository.appSlug}[bot]:\n\n${quote(row.body)}`;
          yield* goSession.leadEvent({
            workstreamRepository: request.repository,
            workstream: number,
            repository: "",
            issue: 0,
            kind: "creation",
            text,
            links: [
              { text: name, kind: "workstream", repository: request.repository, number, name: "" },
            ],
          });
        }
        return { status: "ready" as const, number, filled };
      });

      const drop = Effect.fn("WorkstreamCreate.drop")(function* (
        request: typeof DropWorkstreamCreate.Type,
      ) {
        yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* setChangeStatus({ id: request.change, status: "refused" });
              yield* deleteWorkstream({ id: request.workstream });
              yield* clearCreatedWorkstream({ id: request.workstream });
            }),
          ),
        );
        yield* goSocket.publishWorkstreams;
      });

      return WorkstreamCreate.of({ add, send, drop });
    }),
  );
}
