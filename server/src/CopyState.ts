import { Context, DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { GoSocket } from "./GoSocket.ts";

const RepositoryNumber = Schema.Struct({ repository: Schema.String, number: Schema.Int });

const Metadata = Schema.fromJsonString(
  Schema.Struct({
    github: Schema.Struct({ labels: Schema.optional(Schema.Array(Schema.String)) }),
  }),
);

const MetadataRow = Schema.Struct({ metadata: Schema.String });

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

export class CopyState extends Context.Service<
  CopyState,
  {
    // changeCopiedLabels adds and removes labels on the copied row of the issue, counts the change in label_changes in
    // the same transaction, and publishes the change Workstreams. A missing row still counts the change.
    readonly changeCopiedLabels: (
      repository: string,
      number: number,
      add: ReadonlyArray<string>,
      remove: ReadonlyArray<string>,
    ) => Effect.Effect<void, DatabaseError>;
  }
>()("mobius/server/CopyState") {
  static readonly layer = Layer.effect(
    CopyState,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const goSocket = yield* GoSocket;

      const findMetadata = SqlSchema.findAll({
        Request: RepositoryNumber,
        Result: MetadataRow,
        execute: (row) =>
          sql`SELECT metadata FROM issues WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      const setIssueLabels = SqlSchema.void({
        Request: Schema.Struct({
          ...RepositoryNumber.fields,
          labels: Schema.Array(Schema.String),
        }),
        execute: (row) => sql`
          UPDATE issues SET metadata = json_set(metadata, '$.github.labels', json(${JSON.stringify(row.labels)}))
          WHERE repository = ${row.repository} AND number = ${row.number}`,
      });

      // label_changes.count is the count of the repository after the change, so the largest count of a repository is
      // the count of all its changes. The key repository is lower case, because GitHub does not tell the case of a name.
      const countChange = SqlSchema.void({
        Request: Schema.Struct({ ...RepositoryNumber.fields, at: Schema.String }),
        execute: (row) => sql`
          INSERT INTO label_changes (repository, number, count, changed_at)
          VALUES (${row.repository.toLowerCase()}, ${row.number},
                  (SELECT COALESCE(MAX(count), 0) + 1 FROM label_changes WHERE repository = ${row.repository.toLowerCase()}),
                  ${row.at})
          ON CONFLICT (repository, number) DO UPDATE SET count = excluded.count, changed_at = excluded.changed_at`,
      });

      const changeCopiedLabels = Effect.fn("CopyState.changeCopiedLabels")(function* (
        repository: string,
        number: number,
        add: ReadonlyArray<string>,
        remove: ReadonlyArray<string>,
      ) {
        const at = DateTime.formatIso(yield* DateTime.now);
        yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              const rows = yield* findMetadata({ repository, number });
              const row = rows[0];
              if (row !== undefined) {
                const stored = yield* Schema.decodeUnknownEffect(Metadata)(row.metadata);
                const labels = (stored.github.labels ?? []).filter(
                  (name) => !remove.includes(name),
                );
                for (const name of add) {
                  if (!labels.includes(name)) {
                    labels.push(name);
                  }
                }
                yield* setIssueLabels({ repository, number, labels: labels.toSorted() });
              }
              yield* countChange({ repository, number, at });
            }),
          ),
        );
        yield* goSocket.publishWorkstreams;
      });

      return CopyState.of({ changeCopiedLabels });
    }),
  );
}
