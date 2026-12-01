import { SqliteClient } from "@effect/sql-sqlite-bun";
import { BunServices } from "@effect/platform-bun";
import { assert, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { Usage } from "../src/api/Usage.ts";
import { usageSeed } from "./usageSeeds.ts";
import { TestServer, testServer } from "./testServer.ts";

const SeededServer = Layer.effect(
  TestServer,
  Effect.gen(function* () {
    const server = yield* testServer;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Effect.forEach(usageSeed, (statement) => sql.unsafe(statement), { discard: true });
    }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
    return server;
  }),
).pipe(Layer.provide(BunServices.layer));

const period = "from=2026-10-04T00:00:00Z&to=2026-10-06T00:00:00Z";
const Body = Schema.Struct({ data: Usage });
const ErrorBody = Schema.Struct({ error: Schema.String });

// The layer waits for a real process, so it runs with the real clock.
layer(SeededServer, { excludeTestServices: true })("the Usage routes of the Bun process", (it) => {
  it.effect("answer a filter with one value and a group with two values in an envelope", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      const response = yield* server.client.get(
        `/api/usage?${period}&harness=claude-code&group=role&group=harness`,
      );
      const { data } = yield* HttpClientResponse.schemaBodyJson(Body)(response);
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(
        data.groups.map((item) => item.group),
        [
          ["claude-code", "Implementer"],
          ["claude-code", "Reviewer"],
        ],
      );
    }),
  );

  it.effect("answer an unknown time zone with 400 and the error message", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      const response = yield* server.client.get(`/api/usage?${period}&tz=Mars/Base`);
      assert.strictEqual(response.status, 400);
      assert.deepStrictEqual(yield* response.json, {
        error: "The time zone Mars/Base is not an IANA name.",
      });
    }),
  );

  const badRequests: ReadonlyArray<readonly [string, string]> = [
    ["usage", ""],
    ["usage", `${period}&group=session`],
    ["usage", `${period}&group=modelEffort`],
    ["usage/times", ""],
    ["usage/times", `${period}&group=session`],
    ["usage/skills", ""],
    ["usage/skills", `${period}&group=skill`],
    ["usage/quality", ""],
    ["usage/quality", `${period}&group=role`],
  ];
  for (const [route, query] of badRequests) {
    it.effect(`answer /api/${route}?${query} with 400`, () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const response = yield* server.client.get(`/api/${route}?${query}`);
        const body = yield* HttpClientResponse.schemaBodyJson(ErrorBody)(response);
        assert.strictEqual(response.status, 400);
        assert.notStrictEqual(body.error, "");
      }),
    );
  }
});
