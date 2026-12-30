import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { Role } from "../src/api/Roles.ts";
import { SlotWait } from "../src/api/Slots.ts";
import { baseRoles, makeTestServer, TestServer } from "./testServer.ts";

const ErrorBody = Schema.Struct({ error: Schema.String });
const Listed = Schema.Struct({ data: Schema.Array(Role) });
const Changed = Schema.Struct({ data: Role, record: Schema.String });
const Merged = Schema.Struct({
  roles: Schema.Array(
    Schema.Struct({ role: Schema.String, harness: Schema.String, set: Schema.Boolean }),
  ),
});
const Bindings = Schema.Struct({
  bindings: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      harness: Schema.String,
      model: Schema.String,
      max: Schema.Int,
    }),
  ),
});
const SettingRows = Schema.Array(
  Schema.Struct({
    role: Schema.String,
    harness: Schema.NullOr(Schema.String),
    model: Schema.NullOr(Schema.String),
    effort: Schema.NullOr(Schema.String),
    context: Schema.NullOr(Schema.Int),
    max: Schema.NullOr(Schema.Int),
  }),
);
const BindingRows = Schema.Array(Schema.Struct({ id: Schema.Int, harness: Schema.String }));

const send = (method: "GET" | "PUT" | "DELETE" | "POST", path: string, body?: Schema.Json) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    const request = HttpClientRequest.make(method)(path);
    return yield* server.client.execute(
      body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, body),
    );
  });

const AccessHold = Schema.Struct({ hold: Schema.NullOr(SlotWait) });

const accessHold = (key: { harness: string; model: string; effort: string }) =>
  send("POST", "/internal/access/hold", {
    harness: key.harness,
    model: key.model,
    effort: key.effort,
  }).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(AccessHold)),
    Effect.map((answer) => answer.hold),
  );

const inDatabase = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const server = yield* TestServer;
    return yield* effect.pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
  });

const settingRows = inDatabase(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql`SELECT role, harness, model, effort, context, max FROM role_settings ORDER BY role`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(SettingRows)),
    );
  }),
);

const bindingRows = inDatabase(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql`SELECT id, harness FROM implementer_bindings ORDER BY id`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(BindingRows)),
    );
  }),
);

const clearRows = inDatabase(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM role_settings`;
    yield* sql`DELETE FROM implementer_bindings`;
  }),
);

const devin = { harness: "devin", model: "sonnet", effort: "", context: 0, max: 3 };

// The layer waits for a real process, so it runs with the real clock.
// The fake agent lists the model default, so the access check of a Role that config.toml gives passes.
const AgentServer = Layer.effect(
  TestServer,
  makeTestServer({
    agents: true,
    env: { MOBIUS_ROLES: JSON.stringify(baseRoles.map((role) => ({ ...role, model: "default" }))) },
  }),
);

layer(AgentServer.pipe(Layer.provide(BunServices.layer)), { excludeTestServices: true })(
  "the role routes of the Bun process",
  (it) => {
    it.effect("list each Role of config.toml in order with no UI value", () =>
      Effect.gen(function* () {
        yield* clearRows;

        const response = yield* send("GET", "/api/roles");

        assert.strictEqual(response.status, 200);
        const { data } = yield* HttpClientResponse.schemaBodyJson(Listed)(response);
        assert.deepStrictEqual(
          data.map((role) => role.role),
          [
            "lead",
            "coordinator",
            "triager",
            "implementer",
            "researcher",
            "reviewer",
            "judge",
            "curator",
            "diagnoser",
            "operator",
          ],
        );
        assert.deepStrictEqual(data[6], {
          role: "judge",
          harness: "claude-code",
          model: "default",
          effort: "high",
          context: 0,
          max: 2,
          ui: { harness: false, model: false, effort: false, context: false, max: false },
          moreBindings: [],
        });
      }),
    );

    it.effect("set a Role with its checks, its Record and its wake, and reset it", () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        yield* clearRows;
        const records = server.go.records.length;
        const applied = server.go.roleApplied.count;

        const put = yield* send("PUT", "/api/roles/judge", devin);

        assert.strictEqual(put.status, 200);
        const changed = yield* HttpClientResponse.schemaBodyJson(Changed)(put);
        assert.strictEqual(changed.record, "You set the Role Judge to devin, sonnet, max 3.");
        assert.deepStrictEqual(changed.data.ui, {
          harness: true,
          model: true,
          effort: true,
          context: false,
          max: true,
        });
        assert.strictEqual(changed.data.harness, "devin");
        assert.deepStrictEqual(yield* settingRows, [
          { role: "judge", harness: "devin", model: "sonnet", effort: "", context: null, max: 3 },
        ]);
        assert.deepStrictEqual(server.go.roleChecks.at(-1)?.changed, ["judge"]);
        assert.deepStrictEqual(
          server.go.roleChecks.at(-1)?.roles.find((role) => role.role === "judge"),
          { role: "judge", ...devin },
        );
        assert.isNull(yield* accessHold(devin));
        assert.isAbove(server.go.roleApplied.count, applied);
        assert.isTrue(server.go.publishes.some((publish) => publish.pauses));
        assert.deepStrictEqual(server.go.records.slice(records), [
          {
            text: "You set the Role Judge to devin, sonnet, max 3.",
            chats: [],
            links: [{ text: "Judge", kind: "role", repository: "", number: 0, name: "judge" }],
            allOrganizations: true,
          },
        ]);

        const merged = yield* send("POST", "/internal/roles/merged", {});
        const roles = (yield* HttpClientResponse.schemaBodyJson(Merged)(merged)).roles;
        assert.deepStrictEqual(
          roles.filter((role) => role.set).map((role) => [role.role, role.harness]),
          [["judge", "devin"]],
        );

        const deleted = yield* send("DELETE", "/api/roles/judge");

        assert.strictEqual(deleted.status, 200);
        assert.strictEqual(
          (yield* HttpClientResponse.schemaBodyJson(Changed)(deleted)).record,
          "You reset the Role Judge to claude-code, default, effort high, max 2.",
        );
        assert.deepStrictEqual(yield* settingRows, []);
      }),
    );

    it.effect("store no row for the values of config.toml", () =>
      Effect.gen(function* () {
        yield* clearRows;

        const put = yield* send("PUT", "/api/roles/judge", {
          harness: "claude-code",
          model: "default",
          effort: "high",
          context: 0,
          max: 2,
        });

        assert.strictEqual(put.status, 200);
        assert.deepStrictEqual(yield* settingRows, []);
      }),
    );

    it.effect(
      "refuse a max below 1, a failed check and a model that the Harness refuses with 422",
      () =>
        Effect.gen(function* () {
          const server = yield* TestServer;
          yield* clearRows;

          const max = yield* send("PUT", "/api/roles/judge", { ...devin, max: 0 });
          server.fakeGo.setRoleCheckRefusal("roles.judge.model: must not be empty");
          const check = yield* send("PUT", "/api/roles/judge", devin);
          server.fakeGo.setRoleCheckRefusal("");
          const access = yield* send("PUT", "/api/roles/judge", { ...devin, model: "nope" });

          assert.deepStrictEqual([max.status, check.status, access.status], [422, 422, 422]);
          assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(ErrorBody)(max), {
            error: "roles.judge.max: must be 1 or more",
          });
          assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(ErrorBody)(check), {
            error: "roles.judge.model: must not be empty",
          });
          assert.strictEqual(
            (yield* HttpClientResponse.schemaBodyJson(ErrorBody)(access)).error,
            'access check failed: devin refuses model "nope", it has: default, sonnet',
          );
          assert.deepStrictEqual(yield* accessHold({ ...devin, model: "nope" }), {
            kind: "no_access",
            reason: "waits for the access check of devin nope",
          });
          assert.deepStrictEqual(yield* settingRows, []);
        }),
    );

    it.effect("refuse a Role that is not a Role with 400", () =>
      Effect.gen(function* () {
        const put = yield* send("PUT", "/api/roles/nobody", devin);

        assert.strictEqual(put.status, 400);
      }),
    );

    it.effect("add, change and remove an Implementer binding", () =>
      Effect.gen(function* () {
        const server = yield* TestServer;
        yield* clearRows;
        const second = { harness: "devin", model: "sonnet", effort: "", context: 0, max: 1 };

        const added = yield* send("POST", "/api/roles/implementer/bindings", second);

        assert.strictEqual(added.status, 200);
        const addedBody = yield* HttpClientResponse.schemaBodyJson(Changed)(added);
        assert.strictEqual(
          addedBody.record,
          "You added the Implementer binding devin, sonnet, max 1.",
        );
        const id = addedBody.data.moreBindings[0]?.id ?? 0;
        assert.isAbove(id, 0);
        assert.isNull(yield* accessHold(second));
        assert.deepStrictEqual(server.go.records.at(-1)?.links, [
          {
            text: "Implementer binding",
            kind: "role",
            repository: "",
            number: 0,
            name: "implementer",
          },
        ]);

        const bindings = yield* send("POST", "/internal/roles/implementer-bindings", {});
        assert.deepStrictEqual(
          (yield* HttpClientResponse.schemaBodyJson(Bindings)(bindings)).bindings.map((b) => [
            b.id,
            b.harness,
            b.model,
            b.max,
          ]),
          [
            [0, "claude-code", "default", 2],
            [id, "devin", "sonnet", 1],
          ],
        );

        const changed = yield* send("PUT", `/api/roles/implementer/bindings/${id}`, {
          ...second,
          max: 4,
        });

        assert.strictEqual(changed.status, 200);
        assert.strictEqual(
          (yield* HttpClientResponse.schemaBodyJson(Changed)(changed)).record,
          "You changed the Implementer binding devin, sonnet, max 1 to devin, sonnet, max 4.",
        );

        const removed = yield* send("DELETE", `/api/roles/implementer/bindings/${id}`);

        assert.strictEqual(removed.status, 200);
        assert.strictEqual(
          (yield* HttpClientResponse.schemaBodyJson(Changed)(removed)).record,
          "You removed the Implementer binding devin, sonnet, max 4.",
        );
        assert.deepStrictEqual(yield* bindingRows, []);
      }),
    );

    it.effect(
      "give the Role override at id 0 and the extra bindings in order on implementer-bindings",
      () =>
        Effect.gen(function* () {
          yield* clearRows;
          yield* send("PUT", "/api/roles/implementer", {
            harness: "devin",
            model: "default",
            effort: "",
            context: 0,
            max: 5,
          });
          const first = yield* send("POST", "/api/roles/implementer/bindings", {
            harness: "claude-code",
            model: "default",
            effort: "high",
            context: 0,
            max: 1,
          });
          const second = yield* send("POST", "/api/roles/implementer/bindings", devin);
          const firstId =
            (yield* HttpClientResponse.schemaBodyJson(Changed)(first)).data.moreBindings[0]?.id ??
            0;
          const secondId =
            (yield* HttpClientResponse.schemaBodyJson(Changed)(second)).data.moreBindings[1]?.id ??
            0;

          const response = yield* send("POST", "/internal/roles/implementer-bindings", {});
          assert.strictEqual(response.status, 200);
          const body = yield* HttpClientResponse.schemaBodyJson(Bindings)(response);
          assert.deepStrictEqual(
            body.bindings.map((b) => [b.id, b.harness, b.model, b.max]),
            [
              [0, "devin", "default", 5],
              [firstId, "claude-code", "default", 1],
              [secondId, "devin", "sonnet", 3],
            ],
          );
        }),
    );

    it.effect("give 404 for a change or a removal of an unknown binding", () =>
      Effect.gen(function* () {
        yield* clearRows;

        const put = yield* send("PUT", "/api/roles/implementer/bindings/999", devin);
        const deleted = yield* send("DELETE", "/api/roles/implementer/bindings/999");

        assert.deepStrictEqual([put.status, deleted.status], [404, 404]);
        assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(ErrorBody)(put), {
          error: "The Implementer has no such binding.",
        });
      }),
    );

    it.effect("move the second binding to the first place when the first binding is removed", () =>
      Effect.gen(function* () {
        yield* clearRows;
        const only = yield* send("DELETE", "/api/roles/implementer/bindings/0");
        assert.strictEqual(only.status, 422);
        assert.deepStrictEqual(yield* HttpClientResponse.schemaBodyJson(ErrorBody)(only), {
          error: "The Implementer has only one binding. Add another binding before you remove it.",
        });
        yield* send("POST", "/api/roles/implementer/bindings", {
          harness: "devin",
          model: "sonnet",
          effort: "",
          context: 0,
          max: 1,
        });

        const removed = yield* send("DELETE", "/api/roles/implementer/bindings/0");

        assert.strictEqual(removed.status, 200);
        const body = yield* HttpClientResponse.schemaBodyJson(Changed)(removed);
        assert.strictEqual(
          body.record,
          "You removed the Implementer binding claude-code, default, effort high, max 2.",
        );
        assert.strictEqual(body.data.harness, "devin");
        assert.deepStrictEqual(body.data.moreBindings, []);
        assert.deepStrictEqual(yield* bindingRows, []);
        assert.deepStrictEqual(yield* settingRows, [
          {
            role: "implementer",
            harness: "devin",
            model: "sonnet",
            effort: "",
            context: null,
            max: 1,
          },
        ]);
      }),
    );
  },
);
