import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Config, Context, Duration, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

export class DatabaseError extends Schema.TaggedError<DatabaseError>()(
  "DatabaseError",
  { cause: Schema.Defect() },
  { httpApiStatus: 500 },
) {}

export class Database extends Context.Service<
  Database,
  {
    readonly ping: Effect.Effect<void, DatabaseError>;
  }
>()("mobius/server/Database") {
  static readonly layer = Layer.effect(
    Database,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`PRAGMA foreign_keys = ON`;

      const selectOne = SqlSchema.findOne({
        Request: Schema.Void,
        Result: Schema.Struct({ ok: Schema.Finite }),
        execute: () => sql`SELECT 1 AS ok`,
      });

      const ping = selectOne().pipe(
        Effect.asVoid,
        Effect.mapError((cause) => new DatabaseError({ cause })),
        Effect.withSpan("Database.ping"),
      );

      return Database.of({ ping });
    }),
  ).pipe(
    Layer.provideMerge(
      SqliteClient.layerConfig({
        filename: Config.String("MOBIUS_DB"),
        busyTimeout: Config.succeed(Duration.seconds(5)),
      }),
    ),
  );
}
