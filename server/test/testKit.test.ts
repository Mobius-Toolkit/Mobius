import { SqliteClient } from "@effect/sql-sqlite-bun";
import { BunServices } from "@effect/platform-bun";
import { assert, describe, it, layer } from "@effect/vitest";
import { ConfigProvider, Effect, Layer, Path, Schema, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse, HttpServer } from "effect/http";
import { HttpApiTest } from "effect/http-api";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SqlClient, SqlSchema } from "effect/sql";
import { Api, HealthResponse } from "../src/api/Api.ts";
import { QueryErrorsLayer } from "../src/api/UsageHandlers.ts";
import { RequestLimitsLayer } from "../src/api/VoiceHandlers.ts";
import { Database } from "../src/Database.ts";
import { InternalHandlers, Release } from "../src/Http.ts";
import { FakeGitHub } from "./FakeGitHub.ts";
import { testDatabase } from "./testDatabase.ts";
import { TestServer } from "./testServer.ts";

const NotFoundBody = Schema.Struct({ message: Schema.String });
const healthClient = HttpApiTest.groups(Api, ["internal"]);
const fakeDatabase = Layer.succeed(Database, Database.of({ ping: Effect.void }));

// The layer waits for a real process, so it runs with the real clock.
layer(TestServer.layer.pipe(Layer.provide(BunServices.layer)), { excludeTestServices: true })(
  "testServer",
  (suite) => {
    suite.effect("the health route answers after testServer starts", () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const response = yield* server.client.get("/internal/health");
        const body = yield* HttpClientResponse.schemaBodyJson(HealthResponse)(response);
        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(body, { data: { ok: true, release: "" } });
      }),
    );
  },
);

describe("the internal health route", () => {
  it.effect("reports the configured release tag", () =>
    Effect.gen(function* () {
      const client = yield* healthClient;
      const body = yield* client.internal.health();
      assert.deepStrictEqual(body, { data: { ok: true, release: "v0.1.640" } });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          InternalHandlers.pipe(
            Layer.provide(fakeDatabase),
            Layer.provide(Layer.succeed(Release, "v0.1.640")),
          ),
          QueryErrorsLayer,
          RequestLimitsLayer,
          HttpServer.layerServices,
        ),
      ),
    ),
  );
});

describe("a write of the Bun process and a second connection", () => {
  it.effect("a write transaction waits for an open BEGIN IMMEDIATE transaction", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { file } = yield* testDatabase;

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE lock_order (id INTEGER PRIMARY KEY, writer TEXT NOT NULL)`;

        const holder = yield* spawner.spawn(
          ChildProcess.make("bun", [path.resolve(import.meta.dirname, "holdLock.ts")], {
            env: { MOBIUS_DB: file },
            extendEnv: true,
            stderr: "inherit",
          }),
        );
        yield* holder.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.filter((line) => line === "locked"),
          Stream.take(1),
          Stream.runDrain,
        );

        yield* sql.withTransaction(sql`INSERT INTO lock_order (writer) VALUES ('waiter')`);

        const writers = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ writer: Schema.String }),
          execute: () => sql`SELECT writer FROM lock_order ORDER BY id`,
        })();
        assert.deepStrictEqual(
          writers.map((row) => row.writer),
          ["holder", "waiter"],
        );
      }).pipe(Effect.provide(SqliteClient.layer({ filename: file })));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});

describe("the Database layer", () => {
  it.effect("turns on foreign keys", () =>
    Effect.gen(function* () {
      const { file } = yield* testDatabase;

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* SqlSchema.findAll({
          Request: Schema.Void,
          Result: Schema.Struct({ foreign_keys: Schema.Finite }),
          execute: () => sql`PRAGMA foreign_keys`,
        })();
        assert.deepStrictEqual(rows, [{ foreign_keys: 1 }]);
      }).pipe(
        Effect.provide(
          Database.layer.pipe(
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ MOBIUS_DB: file }))),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});

layer(
  FakeGitHub.layer.pipe(
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.provide(BunServices.layer),
  ),
)("FakeGitHub", (suite) => {
  suite.effect("answers 404 with the GitHub error body", () =>
    Effect.gen(function* () {
      const github = yield* FakeGitHub;
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(`${github.url}/repos/owner/shop`);
      const body = yield* HttpClientResponse.schemaBodyJson(NotFoundBody)(response);
      assert.strictEqual(response.status, 404);
      assert.deepStrictEqual(body, { message: "Not Found" });
      assert.deepStrictEqual(github.state.requests, [
        { method: "GET", url: "/repos/owner/shop", ifNoneMatch: undefined },
      ]);
    }),
  );
});
