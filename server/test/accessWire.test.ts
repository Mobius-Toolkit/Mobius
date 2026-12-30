import { BunServices } from "@effect/platform-bun";
import { assert, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { SlotWait } from "../src/api/Slots.ts";
import { makeTestServer, TestServer } from "./testServer.ts";

const Hold = Schema.Struct({ hold: Schema.NullOr(SlotWait) });
const Checked = Schema.Struct({ refused: Schema.String });

const binding = { harness: "devin", model: "sonnet", effort: "", context: 0, max: 1 };
const key = { harness: "devin", model: "sonnet", effort: "" };

const post = (path: string, body: Schema.Json) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    return yield* server.client.execute(
      HttpClientRequest.bodyJsonUnsafe(HttpClientRequest.post(path), body),
    );
  });

const hold = (checked: typeof key) =>
  post("/internal/access/hold", checked).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Hold)),
    Effect.map((answer) => answer.hold),
  );

const check = (current: typeof binding, next: typeof binding) =>
  post("/internal/access/check", { current, next }).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Checked)),
    Effect.map((answer) => answer.refused),
  );

const waitForChecked = Effect.gen(function* () {
  while ((yield* hold(key))?.reason.startsWith("waits for the access check of ") === true) {
    yield* Effect.sleep("100 millis");
  }
});

layer(
  Layer.effect(
    TestServer,
    makeTestServer({
      agents: true,
      env: {
        MOBIUS_POLL_SECONDS: "1",
        MOBIUS_ROLES: JSON.stringify([{ role: "lead", ...binding }]),
      },
    }),
  ).pipe(Layer.provide(BunServices.layer)),
  { excludeTestServices: true },
)("the access check of the Bun process on the poll interval", (it) => {
  it.effect("check each key of the Roles", () =>
    Effect.gen(function* () {
      yield* waitForChecked;

      assert.isNull(yield* hold(key));
      assert.deepStrictEqual(yield* hold({ ...key, effort: "high" }), {
        kind: "no_access",
        reason: "waits for the access check of devin sonnet",
      });
    }),
  );

  it.effect("run no check for a key that the binding of the change keeps", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* check(binding, { ...binding, max: 5 }), "");
    }),
  );
});

layer(
  Layer.effect(
    TestServer,
    makeTestServer({ agents: true, env: { MOBIUS_FAKE_ERROR_DATA: '"no API key"' } }),
  ).pipe(Layer.provide(BunServices.layer)),
  { excludeTestServices: true },
)("the access check of a Harness that fails", (it) => {
  it.effect("refuse the change with the error text of the Harness and store no result", () =>
    Effect.gen(function* () {
      const refused = yield* check({ ...binding, harness: "claude-code" }, binding);

      assert.strictEqual(refused, 'access check failed: devin: Internal error "no API key"');
      assert.deepStrictEqual(yield* hold(key), {
        kind: "no_access",
        reason: "waits for the access check of devin sonnet",
      });
    }),
  );
});

layer(
  Layer.effect(
    TestServer,
    makeTestServer({
      agents: true,
      env: {
        MOBIUS_POLL_SECONDS: "1",
        MOBIUS_ROLES: JSON.stringify([{ role: "lead", ...binding }]),
        MOBIUS_FAKE_ERROR_DATA: '"no API key"',
      },
    }),
  ).pipe(Layer.provide(BunServices.layer)),
  { excludeTestServices: true },
)("the access hold of a key whose poll check failed", (it) => {
  it.effect("give a failed no_access hold", () =>
    Effect.gen(function* () {
      yield* waitForChecked;

      assert.deepStrictEqual(yield* hold(key), {
        kind: "no_access",
        reason: 'access check failed: devin: Internal error "no API key"',
      });
    }),
  );
});
