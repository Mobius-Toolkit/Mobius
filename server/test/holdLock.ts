import { SqliteClient } from "@effect/sql-sqlite-bun";
import { BunRuntime } from "@effect/platform-bun";
import { Config, Console, Effect } from "effect";
import { SqlClient } from "effect/sql";

// Holds a write transaction open for 500 ms after it writes the row "holder".
const program = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`INSERT INTO lock_order (writer) VALUES ('holder')`;
      yield* Console.log("locked");
      yield* Effect.sleep("500 millis");
    }),
  );
}).pipe(Effect.provide(SqliteClient.layerConfig({ filename: Config.String("MOBIUS_DB") })));

BunRuntime.runMain(program);
