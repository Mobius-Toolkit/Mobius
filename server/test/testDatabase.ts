import { Database } from "bun:sqlite";
import { Effect, FileSystem, Path, Schema } from "effect";

export class TestDatabaseError extends Schema.TaggedError<TestDatabaseError>()(
  "TestDatabaseError",
  { cause: Schema.Defect() },
) {}

const noTransactionMarker = "-- +goose NO TRANSACTION\n";

// bun:sqlite runs a file with many statements only through `Database.run`.
const applyMigration = Effect.fn("testDatabase.applyMigration")((database: Database, sql: string) =>
  Effect.try({
    try: () => {
      if (sql.startsWith(noTransactionMarker)) {
        database.run(sql);
      } else {
        database.transaction(() => database.run(sql)).immediate();
      }
    },
    catch: (cause) => new TestDatabaseError({ cause }),
  }),
);

export const testDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "mobius-test-" });
  const file = path.join(directory, "mobius.db");
  const migrations = path.resolve(import.meta.dirname, "../../internal/store/migrations");

  const database = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new Database(file),
      catch: (cause) => new TestDatabaseError({ cause }),
    }),
    (opened) => Effect.sync(() => opened.close()),
  );
  yield* Effect.try({
    try: () => database.run("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;"),
    catch: (cause) => new TestDatabaseError({ cause }),
  });

  // The file names start with a 14 digit version, so the name order is the version order.
  const names = (yield* fs.readDirectory(migrations))
    .filter((name) => name.endsWith(".sql"))
    .toSorted();
  yield* Effect.forEach(
    names,
    (name) =>
      fs.readFileString(path.join(migrations, name)).pipe(
        Effect.flatMap((sql) => applyMigration(database, sql)),
        Effect.mapError((cause) => new TestDatabaseError({ cause })),
      ),
    { discard: true },
  );

  return { directory, file };
});
