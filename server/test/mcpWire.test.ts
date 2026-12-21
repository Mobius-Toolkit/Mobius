import { BunServices } from "@effect/platform-bun";
import { assert, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { FetchHttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Layer } from "effect";
import { TestServer, testServer } from "./testServer.ts";

const ErrorBody = Schema.Struct({ error: Schema.String });
const Server = Schema.Struct({
  id: Schema.Int,
  name: Schema.String,
  headers: Schema.Array(Schema.Struct({ name: Schema.String })),
});

const Seeded = Layer.effect(
  TestServer,
  Effect.gen(function* () {
    const server = yield* testServer;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO workstreams (repository, number, state) VALUES ('owner/shop', 12, 'open')`;
    }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
    return server;
  }),
).pipe(Layer.provide(BunServices.layer));

// The layer waits for a real process, so it runs with the real clock.
layer(Seeded, { excludeTestServices: true })("the MCP server routes of the Bun process", (it) => {
  it.effect(
    "add a server with 201, a Record in the body and the Record and the change on go.sock",
    () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const request = HttpClientRequest.post("/api/organizations/owner/mcp-servers").pipe(
          HttpClientRequest.bodyJsonUnsafe({
            name: "makeadir",
            kind: "http",
            url: "https://makeadir.example.com/mcp",
            headers: [{ name: "Authorization", value: "Bearer secret-token" }],
          }),
        );

        const response = yield* server.client.execute(request);
        const body = yield* HttpClientResponse.schemaBodyJson(
          Schema.Struct({ data: Server, record: Schema.String }),
        )(response);

        assert.strictEqual(response.status, 201);
        assert.strictEqual(body.record, "You added the MCP server makeadir.");
        assert.deepStrictEqual(body.data.headers, [{ name: "Authorization" }]);
        assert.deepStrictEqual(
          server.go.records.at(-1)?.text,
          "You added the MCP server makeadir.",
        );
        assert.isAbove(server.go.publishes.length, 0);
        const list = yield* server.client.get("/api/organizations/owner/mcp-servers");
        assert.notInclude(yield* list.text, "secret-token");
      }),
  );

  it.effect("answer 422 with the reason and 400 for a body that is not JSON", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;
      const refused = yield* server.client.execute(
        HttpClientRequest.post("/api/organizations/owner/mcp-servers").pipe(
          HttpClientRequest.bodyJsonUnsafe({ name: "mobius", kind: "stdio", command: "x" }),
        ),
      );
      const broken = yield* server.client.execute(
        HttpClientRequest.post("/api/organizations/owner/mcp-servers").pipe(
          HttpClientRequest.bodyText("{", "application/json"),
        ),
      );

      assert.strictEqual(refused.status, 422);
      assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(ErrorBody)(refused), {
        error: "The name of an MCP server must not be mobius.",
      });
      assert.strictEqual(broken.status, 400);
    }),
  );

  it.effect(
    "set the selection of a Workstream with a Record, and answer 404 for an unknown Workstream",
    () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const select = (number: number) =>
          server.client.execute(
            HttpClientRequest.put(`/api/workstreams/owner/shop/${number}/mcp-servers`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ ids: [] }),
            ),
          );

        const known = yield* select(12);
        const unknown = yield* select(99);

        assert.strictEqual(known.status, 200);
        assert.deepStrictEqual(yield* known.json, {
          record: "You cleared the MCP servers of the Workstream.",
        });
        assert.strictEqual(unknown.status, 404);
        assert.deepStrictEqual(yield* unknown.json, {
          error: "The issue is not an open Workstream.",
        });
      }),
  );

  it.effect("send the browser from the callback to the page of the servers with 303", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;

      const response = yield* server.client
        .get("/api/mcp-oauth/callback?state=wrong&code=c")
        .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));

      assert.strictEqual(response.status, 303);
      assert.strictEqual(
        response.headers["location"],
        "/settings/mcp-servers?oauth=failed&reason=No+connection+waits+for+this+answer+of+the+authorization+server.",
      );
    }),
  );

  it.effect("give the client document", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;

      const response = yield* server.client.get("/api/mcp-oauth/client");

      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(yield* response.json, {
        client_id: "https://mobius.example.com/api/mcp-oauth/client",
        client_name: "Mobius",
        redirect_uris: ["https://mobius.example.com/api/mcp-oauth/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
    }),
  );

  it.effect("give the servers of an Operator with no selection as an empty list", () =>
    Effect.gen(function* () {
      const server = yield* TestServer;

      const response = yield* server.client.execute(
        HttpClientRequest.post("/internal/operator-mcp-servers").pipe(
          HttpClientRequest.bodyJsonUnsafe({ repository: "owner/shop", workstream: 12 }),
        ),
      );

      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(yield* response.json, { servers: [] });
    }),
  );
});
