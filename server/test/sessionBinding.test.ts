import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { makeTestServer, TestServer } from "./testServer.ts";

const Binding = Schema.Struct({
  refused: Schema.String,
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  context: Schema.Int,
  max: Schema.Int,
  level: Schema.String,
  next: Schema.Struct({
    harness: Schema.String,
    model: Schema.String,
    effort: Schema.String,
    context: Schema.Int,
    max: Schema.Int,
  }),
});

const Seeded = Layer.effect(
  TestServer,
  Effect.gen(function* () {
    const server = yield* makeTestServer({ agents: true });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO role_settings (role, harness, model, effort, max, context, updated_at)
        VALUES ('implementer', 'claude-code', 'opus', 'high', 2, 200000, '2026-10-04T10:00:00Z')`;
      yield* sql`INSERT INTO issue_bindings (repository, issue, role, harness, model, effort, updated_at)
        VALUES ('owner/shop', 12, 'implementer', 'claude-code', 'sonnet', 'low', '2026-10-04T10:00:00Z'),
               ('owner/shop', 41, 'implementer', 'devin', 'opus', 'medium', '2026-10-04T10:00:00Z'),
               ('owner/shop', 12, 'lead', 'devin', 'opus', 'low', '2026-10-04T10:00:00Z')`;
    }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
    return server;
  }),
).pipe(Layer.provide(BunServices.layer));

const session = (spec: Partial<Record<string, string | number | Record<string, string>>>) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    const request = HttpClientRequest.bodyJsonUnsafe(
      HttpClientRequest.post("/internal/issue-bindings/session"),
      {
        role: "implementer",
        repository: "owner/shop",
        workstreamRepository: "owner/shop",
        workstream: 12,
        issue: 0,
        ...spec,
      },
    );
    return yield* HttpClientResponse.schemaBodyJson(Binding)(yield* server.client.execute(request));
  });

// The layer waits for a real process, so it runs with the real clock.
layer(Seeded, { excludeTestServices: true })("the session binding of the Bun process", (it) => {
  it.effect(
    "the setting of the task wins, and a Harness with no context limit drops the context",
    () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* session({ issue: 41 }), {
          refused: "",
          harness: "devin",
          model: "opus",
          effort: "medium",
          context: 0,
          max: 2,
          level: "task",
          next: { harness: "", model: "", effort: "", context: 0, max: 0 },
        });
      }),
  );

  it.effect(
    "the setting of the Workstream wins when the task has none, and claude-code keeps the context",
    () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* session({ issue: 50 }), {
          refused: "",
          harness: "claude-code",
          model: "sonnet",
          effort: "low",
          context: 200000,
          max: 2,
          level: "workstream",
          next: { harness: "", model: "", effort: "", context: 0, max: 0 },
        });
      }),
  );

  it.effect(
    "the Role binding applies when no setting exists, also for a Role with no setting",
    () =>
      Effect.gen(function* () {
        const other = yield* session({ workstream: 99 });
        const judge = yield* session({ role: "judge" });
        const researcher = yield* session({ role: "researcher" });

        assert.deepStrictEqual([other.level, other.model, other.context], ["role", "opus", 200000]);
        assert.deepStrictEqual([judge.level, judge.harness], ["role", "claude-code"]);
        assert.deepStrictEqual([researcher.level, researcher.harness], ["role", "claude-code"]);
      }),
  );

  it.effect(
    "a Lead session reads the lead setting, and a task setting counts only for the Implementer",
    () =>
      Effect.gen(function* () {
        const lead = yield* session({ role: "lead_chat", issue: 41 });
        const operator = yield* session({ role: "operator" });

        assert.deepStrictEqual(
          [lead.level, lead.harness, lead.effort],
          ["workstream", "devin", "low"],
        );
        assert.strictEqual(operator.level, "role");
      }),
  );

  it.effect(
    "give the Role binding with a setting over it, and keep the context only for claude-code",
    () =>
      Effect.gen(function* () {
        const kept = yield* session({
          issue: 41,
          setting: { harness: "claude-code", model: "sonnet", effort: "low" },
        });
        const dropped = yield* session({
          setting: { harness: "devin", model: "opus", effort: "low" },
        });

        assert.deepStrictEqual(kept.next, {
          harness: "claude-code",
          model: "sonnet",
          effort: "low",
          context: 200000,
          max: 2,
        });
        assert.deepStrictEqual(dropped.next.context, 0);
        assert.strictEqual(dropped.next.harness, "devin");
      }),
  );

  it.effect("refuse a Role that has no Role binding", () =>
    Effect.gen(function* () {
      assert.strictEqual(
        (yield* session({ role: "nobody" })).refused,
        "The Role nobody has no Role binding",
      );
    }),
  );
});
