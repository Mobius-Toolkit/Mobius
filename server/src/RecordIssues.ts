import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { CreateRecordIssue, Maintenance, RecordIssueStatus } from "./api/RecordIssues.ts";
import { GitHub, type GitHubError, type UnknownRepository } from "./GitHub.ts";
import type { GoSocketError } from "./GoSocket.ts";
import { OutgoingChanges } from "./OutgoingChanges.ts";
import { GoSocket } from "./GoSocket.ts";
import { IssueCreate } from "./IssueCreate.ts";

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

export class RecordIssues extends Context.Service<
  RecordIssues,
  {
    // maintenance gives the maintenance Workstream of the organization: the issue repository, and the number of its open
    // Workstream with the maintenance setting and the lowest number, or 0 when it has none.
    readonly maintenance: (
      organization: string,
    ) => Effect.Effect<typeof Maintenance.Type, DatabaseError | GoSocketError>;
    // create creates the issue of a record of Mobius (a CI break, a CI failure, a check timeout or an init failure) below
    // the maintenance Workstream of the organization of the repository, with the create handler, and sends it. The send
    // writes the number to the record. A send that fails leaves the create pending, and a later poll sends it again. It
    // gives no-workstream when the organization has no open maintenance Workstream, and refused when Mobius has no issue
    // repository for the organization.
    readonly create: (
      request: typeof CreateRecordIssue.Type,
    ) => Effect.Effect<
      typeof RecordIssueStatus.Type,
      DatabaseError | GitHubError | UnknownRepository | GoSocketError
    >;
  }
>()("mobius/server/RecordIssues") {
  static readonly layer = Layer.effect(
    RecordIssues,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const goSocket = yield* GoSocket;
      const outgoing = yield* OutgoingChanges;
      const issueCreate = yield* IssueCreate;

      const maintenanceNumber = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String }),
        Result: Schema.Struct({ number: Schema.Int }),
        execute: (row) => sql`
          SELECT CAST(number AS INTEGER) AS number FROM workstreams
          WHERE state = 'open' AND number IS NOT NULL AND maintenance AND repository = ${row.repository}
          ORDER BY number LIMIT 1`,
      });

      const maintenance = Effect.fn("RecordIssues.maintenance")(function* (organization: string) {
        const found = yield* goSocket.issueRepository(organization);
        if (found.refusal !== "") {
          return { repository: "", number: 0, refusal: found.refusal };
        }
        const [row] = yield* database(maintenanceNumber({ repository: found.repository }));
        return { repository: found.repository, number: row?.number ?? 0, refusal: "" };
      });

      const create = Effect.fn("RecordIssues.create")(function* (
        request: typeof CreateRecordIssue.Type,
      ) {
        const repository = yield* github.repository(request.repository);
        const workstream = yield* maintenance(repository.owner);
        if (workstream.refusal !== "") {
          yield* Effect.logWarning("Mobius cannot find the maintenance Workstream").pipe(
            Effect.annotateLogs({ repository: repository.fullName, refusal: workstream.refusal }),
          );
          return "refused" as const;
        }
        if (workstream.number === 0) {
          return "no-workstream" as const;
        }
        const added = yield* issueCreate.addToCreate({
          repository: repository.fullName,
          author: `${repository.appSlug}[bot]`,
          workstreamRepository: workstream.repository,
          workstream: workstream.number,
          title: request.title,
          body: request.body,
          mark: "",
          blockers: [],
          labels: [],
          curator: false,
          start: request.start,
          record: { kind: request.kind, id: request.id },
        });
        yield* outgoing.sendNow(repository.fullName, added.createId);
        return "created" as const;
      });

      return RecordIssues.of({ maintenance, create });
    }),
  );
}
