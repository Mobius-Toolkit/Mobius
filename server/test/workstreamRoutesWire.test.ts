import { assert, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { BunServices } from "@effect/platform-bun";
import { makeTestServer, TestServer } from "./testServer.ts";

const ErrorBody = Schema.Struct({ error: Schema.String });
const Data = Schema.Struct({ data: Schema.Array(Schema.Unknown) });

const Server = Layer.effect(TestServer, makeTestServer({})).pipe(Layer.provide(BunServices.layer));

const send = (method: "GET" | "PUT" | "POST", path: string, body?: Schema.Json) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    const request = HttpClientRequest.make(method)(path);
    return yield* server.client.execute(
      body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, body),
    );
  });

// The layer waits for a real process, so it runs with the real clock.
layer(Server, { excludeTestServices: true })("the Workstream routes of the Bun process", (it) => {
  it.effect("give an empty list with no Workstream", () =>
    Effect.gen(function* () {
      const response = yield* send("GET", "/api/workstreams");
      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual((yield* HttpClientResponse.schemaBodyJson(Data)(response)).data, []);
      const waiting = yield* send("GET", "/api/workstreams/waiting");
      assert.strictEqual(waiting.status, 200);
      assert.deepStrictEqual((yield* HttpClientResponse.schemaBodyJson(Data)(waiting)).data, []);
    }),
  );

  it.effect("answer 409 with the text of the refusal for a repository with no access", () =>
    Effect.gen(function* () {
      for (const [method, path, body] of [
        ["GET", "/api/workstreams/owner/none/12/details", undefined],
        ["GET", "/api/workstreams/owner/none/12/closure", undefined],
        ["POST", "/api/workstreams/owner/none/12/close", undefined],
        ["POST", "/api/workstreams/owner/none/12/complete", undefined],
        ["PUT", "/api/workstreams/owner/none/12/autopilot", { level: "start" }],
        ["PUT", "/api/workstreams/owner/none/12/evergreen", { on: true }],
      ] as const) {
        const response = yield* send(method, path, body);
        assert.strictEqual(response.status, 409, path);
        assert.strictEqual(
          (yield* HttpClientResponse.schemaBodyJson(ErrorBody)(response)).error,
          "The Mobius App has no access to owner/none.",
        );
      }
    }),
  );

  it.effect("answer 400 for a level that does not exist", () =>
    Effect.gen(function* () {
      const response = yield* send("PUT", "/api/workstreams/owner/shop/12/autopilot", {
        level: "always",
      });
      assert.strictEqual(response.status, 400);
    }),
  );
});
