import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, layer } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { makeTestServer, TestServer } from "./testServer.ts";

const ErrorBody = Schema.Struct({ error: Schema.String });
const RecordBody = Schema.Struct({ record: Schema.String });
const Binding = Schema.Struct({
  refused: Schema.String,
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  level: Schema.String,
});
const Rows = Schema.Array(
  Schema.Struct({
    repository: Schema.String,
    issue: Schema.Int,
    role: Schema.String,
    harness: Schema.String,
    model: Schema.String,
    effort: Schema.String,
  }),
);

const Seeded = Layer.effect(
  TestServer,
  Effect.gen(function* () {
    const server = yield* makeTestServer({ agents: true });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO workstreams (id, repository, number, state, title)
        VALUES (1, 'owner/shop', 12, 'open', 'Integrate loyalty plans')`;
      yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream)
        VALUES (1, 'owner/shop', 41, 'Add plan model', '', 'open', 'owner', 1),
               (2, 'owner/other', 7, 'Link it', '', 'open', 'owner', 1),
               (3, 'owner/shop', 50, 'No Workstream', '', 'open', 'owner', NULL)`;
    }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
    return server;
  }),
).pipe(Layer.provide(BunServices.layer));

const rows = Effect.gen(function* () {
  const server = yield* TestServer;
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql`SELECT repository, issue, role, harness, model, effort FROM issue_bindings ORDER BY repository, issue, role`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Rows)),
    );
  }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
});

// The fake Go host does not write the row of a stored setting, so a test that clears a setting seeds it.
const seed = (repository: string, issue: number, role: string) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT OR REPLACE INTO issue_bindings (repository, issue, role, harness, model, effort, updated_at)
        VALUES (${repository}, ${issue}, ${role}, 'claude-code', 'sonnet', 'low', '2026-10-04T10:00:00Z')`;
    }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
  });

const send = (method: "PUT" | "DELETE" | "POST", path: string, body?: Schema.Json) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    const request = HttpClientRequest.make(method)(path);
    return yield* server.client.execute(
      body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, body),
    );
  });

const setting = { harness: "claude-code", model: "sonnet", effort: "low" };

// The layer waits for a real process, so it runs with the real clock.
layer(Seeded, { excludeTestServices: true })(
  "the issue setting routes of the Bun process",
  (it) => {
    it.effect(
      "set the setting of a task with its Record in the chat of the Workstream, and clear it",
      () =>
        Effect.gen(function* () {
          const server = yield* TestServer;
          const path = "/api/repositories/owner/shop/issues/41/implementer";

          const put = yield* send("PUT", path, setting);

          assert.strictEqual(put.status, 200);
          assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(RecordBody)(put), {
            record:
              "The Owner set the Implementer of #41 Add plan model to claude-code · sonnet · low.",
          });
          assert.deepStrictEqual(server.go.issueBindings.at(-1), {
            role: "implementer",
            repository: "owner/shop",
            workstreamRepository: "owner/shop",
            workstream: 12,
            issue: 41,
            ...setting,
          });
          assert.deepStrictEqual(server.go.records.at(-1), {
            text: "The Owner set the Implementer of #41 Add plan model to claude-code · sonnet · low.",
            chats: [{ organization: "owner", repository: "owner/shop", workstream: 12 }],
            links: [
              {
                text: "#41 Add plan model",
                kind: "task",
                repository: "owner/shop",
                number: 41,
                name: "",
              },
            ],
          });
          assert.isTrue(server.go.publishes.some((publish) => publish.workstreams));

          yield* seed("owner/shop", 41, "implementer");
          const cleared = yield* send("DELETE", path);

          assert.strictEqual(cleared.status, 200);
          assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(RecordBody)(cleared), {
            record: "The Owner cleared the setting of the Implementer of #41 Add plan model.",
          });
          assert.deepStrictEqual(yield* rows, []);
        }),
    );

    it.effect("give a clear of a task with no setting an empty Record and no chat line", () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const before = server.go.records.length;

        const cleared = yield* send("DELETE", "/api/repositories/owner/shop/issues/41/implementer");

        assert.strictEqual(cleared.status, 200);
        assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(RecordBody)(cleared), {
          record: "",
        });
        assert.strictEqual(server.go.records.length, before);
      }),
    );

    it.effect("refuse the setting of a task that is in no Workstream with 422", () =>
      Effect.gen(function* () {
        const put = yield* send(
          "PUT",
          "/api/repositories/owner/shop/issues/50/implementer",
          setting,
        );

        assert.strictEqual(put.status, 422);
        assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(ErrorBody)(put), {
          error: "owner/shop#50 is in no Workstream.",
        });
      }),
    );

    it.effect(
      "give the Record of a clear for a task in no Workstream to the chat of the organization",
      () =>
        Effect.gen(function* () {
          const server = yield* TestServer;
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO issue_bindings (repository, issue, role, harness, model, effort, updated_at)
            VALUES ('owner/shop', 50, 'implementer', 'devin', 'opus', '', '2026-10-04T10:00:00Z')`;
          }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));

          const cleared = yield* send(
            "DELETE",
            "/api/repositories/owner/shop/issues/50/implementer",
          );

          assert.strictEqual(cleared.status, 200);
          assert.deepStrictEqual(server.go.records.at(-1), {
            text: "The Owner cleared the setting of the Implementer of owner/shop#50 No Workstream.",
            chats: [{ organization: "owner", repository: "", workstream: 0 }],
            links: [
              {
                text: "owner/shop#50 No Workstream",
                kind: "task",
                repository: "owner/shop",
                number: 50,
                name: "",
              },
            ],
          });
        }),
    );

    it.effect("check and store a setting while no Role write runs", () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const gate = yield* Deferred.make<void>();
        const stores = server.go.issueBindings.length;
        const checks = server.go.roleChecks.length;
        server.fakeGo.setRoleCheckGate(Deferred.await(gate));
        const role = yield* send("PUT", "/api/roles/judge", {
          harness: "devin",
          model: "sonnet",
          effort: "",
          context: 0,
          max: 3,
        }).pipe(Effect.forkChild);
        yield* Effect.gen(function* () {
          while (server.go.roleChecks.length === checks) {
            yield* Effect.sleep("10 millis");
          }
        });
        const stored = yield* send(
          "PUT",
          "/api/repositories/owner/shop/issues/41/implementer",
          setting,
        ).pipe(Effect.forkChild);

        yield* Effect.sleep("300 millis");
        assert.strictEqual(server.go.issueBindings.length, stores);
        server.fakeGo.setRoleCheckGate(Effect.void);
        yield* Deferred.succeed(gate, undefined);

        assert.strictEqual((yield* Fiber.join(role)).status, 200);
        assert.strictEqual((yield* Fiber.join(stored)).status, 200);
        assert.strictEqual(server.go.issueBindings.length, stores + 1);
        yield* send("DELETE", "/api/roles/judge");
      }),
    );

    it.effect("set the Lead, the Operator and the Implementer of a Workstream", () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const base = "/api/workstreams/owner/shop/12";

        const lead = yield* send("PUT", `${base}/lead`, setting);
        const operator = yield* send("PUT", `${base}/operator`, setting);
        const implementer = yield* send("PUT", `${base}/implementer`, setting);

        assert.deepStrictEqual(
          yield* Effect.forEach(
            [lead, operator, implementer],
            HttpClientResponse.schemaBodyJson(RecordBody),
          ),
          [
            { record: "The Owner set the Lead to claude-code · sonnet · low." },
            { record: "The Owner set the Operator to claude-code · sonnet · low." },
            {
              record:
                "The Owner set the Implementer of the Workstream to claude-code · sonnet · low.",
            },
          ],
        );
        assert.deepStrictEqual(
          server.go.issueBindings.slice(-3).map((call) => [call.workstream, call.role]),
          [
            [12, "lead"],
            [12, "operator"],
            [12, "implementer"],
          ],
        );
        assert.deepStrictEqual(server.go.records.at(-1)?.chats, [
          { organization: "owner", repository: "owner/shop", workstream: 12 },
        ]);

        yield* seed("owner/shop", 12, "lead");
        yield* seed("owner/shop", 12, "operator");
        yield* seed("owner/shop", 12, "implementer");
        yield* send("DELETE", `${base}/lead`);
        yield* send("DELETE", `${base}/operator`);
        yield* send("DELETE", `${base}/implementer`);
        assert.deepStrictEqual(yield* rows, []);
      }),
    );

    it.effect("refuse a setting that Go refuses with 422 and store no row", () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        server.fakeGo.setIssueBindingRefusal("roles.implementer.effort: no such effort");

        const put = yield* send(
          "PUT",
          "/api/repositories/owner/shop/issues/41/implementer",
          setting,
        );
        server.fakeGo.setIssueBindingRefusal("");

        assert.strictEqual(put.status, 422);
        assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(ErrorBody)(put), {
          error: "roles.implementer.effort: no such effort",
        });
        assert.deepStrictEqual(yield* rows, []);
      }),
    );

    it.effect("refuse a repository of no access with 422 for a task and 409 for a Workstream", () =>
      Effect.gen(function* () {
        const task = yield* send(
          "PUT",
          "/api/repositories/owner/none/issues/41/implementer",
          setting,
        );
        const workstream = yield* send("PUT", "/api/workstreams/owner/none/12/lead", setting);

        assert.strictEqual(task.status, 422);
        assert.strictEqual(workstream.status, 409);
        assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(ErrorBody)(workstream), {
          error: "The Mobius App has no access to owner/none.",
        });
      }),
    );

    it.effect(
      "answer 409 for an issue that is no open Workstream, and 400 for a body that is no JSON",
      () =>
        Effect.gen(function* () {
          const server = yield* TestServer;
          const conflict = yield* send("PUT", "/api/workstreams/owner/shop/41/lead", setting);
          const broken = yield* server.client.execute(
            HttpClientRequest.put("/api/workstreams/owner/shop/12/lead").pipe(
              HttpClientRequest.bodyText("{", "application/json"),
            ),
          );

          assert.strictEqual(conflict.status, 409);
          assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(ErrorBody)(conflict), {
            error: "The issue is not an open Workstream.",
          });
          assert.strictEqual(broken.status, 400);
        }),
    );

    it.effect("serve the internal routes of the Go roles: set, next binding and clear", () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        const target = { role: "implementer", repository: "owner/shop", issue: 41 };

        const set = yield* send("POST", "/internal/issue-bindings/set", { ...target, ...setting });
        const next = yield* send("POST", "/internal/issue-bindings/next", target);
        const workstreamOnly = yield* send("POST", "/internal/issue-bindings/next", {
          ...target,
          role: "lead",
        });
        const other = yield* send("POST", "/internal/issue-bindings/next", {
          role: "implementer",
          repository: "owner/other",
          issue: 7,
        });
        const unknown = yield* send("POST", "/internal/issue-bindings/clear", {
          ...target,
          role: "judge",
        });
        const cleared = yield* send("POST", "/internal/issue-bindings/clear", target);

        assert.deepStrictEqual(yield* set.json, { refused: "" });
        assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(Binding)(next), {
          refused: "",
          harness: "claude-code",
          model: "opus",
          effort: "high",
          level: "role",
        });
        assert.deepStrictEqual(server.go.issueBindings.at(-1), {
          role: "implementer",
          repository: "owner/other",
          workstreamRepository: "owner/shop",
          workstream: 12,
          issue: 7,
        });
        assert.strictEqual(
          (yield* HttpClientResponse.schemaBodyJson(Binding)(workstreamOnly)).refused,
          "owner/shop#41 is not a Workstream issue.",
        );
        assert.strictEqual((yield* HttpClientResponse.schemaBodyJson(Binding)(other)).refused, "");
        assert.deepStrictEqual(yield* unknown.json, {
          refused: "The Role judge has no setting for an issue.",
        });
        assert.deepStrictEqual(yield* cleared.json, { refused: "" });
        assert.deepStrictEqual(yield* rows, []);
      }),
    );
  },
);
