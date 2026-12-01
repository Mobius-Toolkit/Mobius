import { SqliteClient } from "@effect/sql-sqlite-bun";
import { BunServices } from "@effect/platform-bun";
import { assert, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { Devices } from "../src/api/Devices.ts";
import { TestServer, testServer } from "./testServer.ts";

const logins = [
  ["Firefox", "2026-12-01T10:00:00.5Z"],
  ["Safari", "2026-12-01T11:00:00Z"],
  ["Chrome", "2026-12-01T12:00:00.123456789Z"],
] as const;

const Seeded = Layer.effect(
  TestServer,
  Effect.gen(function* () {
    const server = yield* testServer;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Effect.forEach(
        logins,
        ([userAgent, createdAt], index) =>
          sql.unsafe(
            `INSERT INTO device_logins (token_hash, password_fingerprint, user_agent, created_at)
             VALUES (X'0${index}', X'00', '${userAgent}', '${createdAt}')`,
          ),
        { discard: true },
      );
    }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
    return server;
  }),
).pipe(Layer.provide(BunServices.layer));

const Body = Schema.Struct({ data: Devices });
const ErrorBody = Schema.Struct({ error: Schema.String });

// The layer waits for a real process, so it runs with the real clock.
layer(Seeded, { excludeTestServices: true })("the device routes of the Bun process", (it) => {
  const list = Effect.fn("list")(function* (device: string) {
    const server = yield* TestServer;
    return yield* server.client.execute(
      HttpClientRequest.get("/api/devices").pipe(
        HttpClientRequest.setHeader("x-mobius-device", device),
      ),
    );
  });

  it.effect("list the newest login first, with the stored times and this device", () =>
    Effect.gen(function* () {
      const response = yield* list("2");
      const { data } = yield* HttpClientResponse.schemaBodyJson(Body)(response);
      assert.strictEqual(response.status, 200);
      assert.strictEqual(data.thisDevice, 2);
      assert.deepStrictEqual(data.logins, [
        { id: 3, userAgent: "Chrome", createdAt: "2026-12-01T12:00:00.123456789Z" },
        { id: 2, userAgent: "Safari", createdAt: "2026-12-01T11:00:00Z" },
        { id: 1, userAgent: "Firefox", createdAt: "2026-12-01T10:00:00.5Z" },
      ]);
    }),
  );

  it.effect("answer an id that is not a number with 400 and the error message", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      const response = yield* server.client.del("/api/devices/first");
      const body = yield* HttpClientResponse.schemaBodyJson(ErrorBody)(response);
      assert.strictEqual(response.status, 400);
      assert.notStrictEqual(body.error, "");
    }),
  );

  it.effect("end a login with a logout and answer 204 also for an unknown id", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      const logout = yield* server.client.del("/api/devices/1");
      const unknown = yield* server.client.del("/api/devices/99");
      const { data } = yield* HttpClientResponse.schemaBodyJson(Body)(yield* list("3"));
      assert.strictEqual(logout.status, 204);
      assert.strictEqual(unknown.status, 204);
      assert.deepStrictEqual(
        data.logins.map((login) => login.userAgent),
        ["Chrome", "Safari"],
      );
    }),
  );
});
