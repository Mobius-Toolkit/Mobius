import { SqliteClient } from "@effect/sql-sqlite-bun";
import { BunServices } from "@effect/platform-bun";
import { DateTime, Effect, Layer } from "effect";
import { HttpServer } from "effect/http";
import { HttpApiTest } from "effect/http-api";
import { SqlClient } from "effect/sql";
import { Api } from "../src/api/Api.ts";
import { QueryErrorsLayer, UsageHandlers } from "../src/api/UsageHandlers.ts";
import { RequestLimitsLayer } from "../src/api/VoiceHandlers.ts";
import { Usage } from "../src/Usage.ts";
import { testDatabase } from "./testDatabase.ts";

export const period = {
  from: DateTime.makeUnsafe("2026-10-04T00:00:00Z"),
  to: DateTime.makeUnsafe("2026-10-06T00:00:00Z"),
};

export const usageClient = HttpApiTest.groups(Api, ["usage"]);

const database = Layer.unwrap(
  testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
);

const seeded = (statements: ReadonlyArray<string>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), { discard: true });
    }),
  ).pipe(Layer.provideMerge(database));

// The layer of a test suite: the Usage routes over a migrated database that holds the rows of statements.
export const usageApi = (statements: ReadonlyArray<string>) =>
  Layer.mergeAll(
    UsageHandlers.pipe(
      Layer.provide(Usage.layer),
      Layer.provideMerge(Layer.merge(QueryErrorsLayer, RequestLimitsLayer)),
    ),
    HttpServer.layerServices,
  ).pipe(Layer.provideMerge(seeded(statements)), Layer.provide(BunServices.layer));
