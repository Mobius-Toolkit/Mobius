import { BunServices } from "@effect/platform-bun";
import { assert, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { makeTestServer, TestServer } from "./testServer.ts";

const States = Schema.Struct({
  states: Schema.Array(
    Schema.Struct({ checked: Schema.Boolean, passed: Schema.Boolean, reason: Schema.String }),
  ),
});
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

const states = Effect.gen(function* () {
  const response = yield* post("/internal/access/states", { keys: [key] });
  return (yield* HttpClientResponse.schemaBodyJson(States)(response)).states;
});

const check = (current: typeof binding, next: typeof binding) =>
  post("/internal/access/check", { current, next }).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Checked)),
    Effect.map((answer) => answer.refused),
  );

const waitForChecked = Effect.gen(function* () {
  while (!(yield* states).every((state) => state.checked)) {
    yield* Effect.sleep("100 millis");
  }
});

layer(
  Layer.effect(
    TestServer,
    makeTestServer({ agents: true, env: { MOBIUS_POLL_SECONDS: "1" } }),
  ).pipe(Layer.provide(BunServices.layer)),
  { excludeTestServices: true },
)("the access check of the Bun process on the poll interval", (it) => {
  it.effect(
    "check each key that the Go program lists, and then tell the Go program to sync the items",
    () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const before = server.go.accessSyncs.count;
        assert.deepStrictEqual(yield* states, [{ checked: false, passed: false, reason: "" }]);

        server.fakeGo.setAccessKeys([key]);
        yield* waitForChecked;

        assert.deepStrictEqual(yield* states, [{ checked: true, passed: true, reason: "" }]);
        assert.isAbove(server.go.accessSyncs.count, before);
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
      assert.deepStrictEqual(yield* states, [{ checked: false, passed: false, reason: "" }]);
    }),
  );
});
