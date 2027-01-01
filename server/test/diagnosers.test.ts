import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClientRequest, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { makeTestServer, TestServer } from "./testServer.ts";

const notCaused = " The change of the pull request did not cause this failure.\n";
const caused = " The change of the pull request caused this failure.\n";

const Diagnosis = Schema.Struct({ section: Schema.String, waits: Schema.Boolean });
const Answer = Schema.Struct({ text: Schema.String, refused: Schema.String });

const Seeded = Layer.effect(
  TestServer,
  Effect.gen(function* () {
    const server = yield* makeTestServer({});
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at)
        VALUES (5, 'diagnoser', 'claude', 'sonnet', 'owner/shop', 0, '2026-10-05T00:00:00Z'),
               (6, 'diagnoser', 'claude', 'sonnet', 'owner/shop', 0, '2026-10-05T00:00:00Z')`;
      yield* sql`INSERT INTO ci_diagnoses (id, repository, pull_request, ci_break, head, session, created_at, ended_at)
        VALUES (1, 'owner/shop', 42, 0, 'abc', 5, '2026-10-05T00:00:00Z', ''),
               (2, 'owner/shop', 43, 0, 'def', 6, '2026-10-05T00:00:00Z', '2026-10-05T01:00:00Z')`;
    }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
    return server;
  }),
).pipe(Layer.provide(BunServices.layer));

const post = Effect.fn("post")(function* (path: string, body: Schema.Json) {
  const server = yield* TestServer;
  return yield* server.client.execute(
    HttpClientRequest.post(path).pipe(HttpClientRequest.bodyJsonUnsafe(body)),
  );
});

const report = Effect.fn("report")(function* (
  session: number,
  failure: Partial<Record<string, Schema.Json>>,
) {
  const response = yield* post("/internal/diagnosers/report-failure", {
    session,
    failure: {
      reason: "The plan test expects cents.",
      test: "TestPlan",
      location: "plan_test.go:12",
      lines: "--- FAIL: TestPlan\n",
      caused_by_pull_request: false,
      same_record: 0,
      ...failure,
    },
  });
  assert.strictEqual(response.status, 200);
  return yield* HttpClientResponse.schemaBodyJson(Answer)(response);
});

const rows = Effect.fn("rows")(function* (query: string) {
  const server = yield* TestServer;
  return yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.unsafe<Record<string, Schema.Json>>(query);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
});

layer(Seeded, { excludeTestServices: true })("the Diagnoser routes of the Bun process", (it) => {
  it.effect(
    "a failure that the pull request did not cause gets a record, a place and a reason",
    () =>
      Effect.gen(function* () {
        const answer = yield* report(5, {});
        assert.strictEqual(answer.refused, "");
        assert.match(answer.text, /^Saved in the record \d+\.$/);
        const records = yield* rows(
          "SELECT id, reason, test, location, issue FROM ci_failures WHERE test = 'TestPlan'",
        );
        assert.lengthOf(records, 1);
        const id = records[0]?.id;
        assert.strictEqual(
          (yield* rows("SELECT reasons FROM ci_diagnoses WHERE id = 1"))[0]?.reasons,
          `- The plan test expects cents. Test: TestPlan. Location: plan_test.go:12.${notCaused}  Record ${id}.\n`,
        );
        const places = yield* rows(
          `SELECT pull_request, head, lines FROM ci_failure_places WHERE failure = ${id}`,
        );
        assert.deepStrictEqual(places, [
          { pull_request: 42, head: "abc", lines: "--- FAIL: TestPlan" },
        ]);
      }),
  );

  it.effect("the same call again is refused and saves nothing more", () =>
    Effect.gen(function* () {
      const answer = yield* report(5, {});
      assert.strictEqual(
        answer.refused,
        "Mobius already saved this failure. Do not call report_failure again for it.",
      );
      assert.lengthOf(yield* rows("SELECT id FROM ci_failure_places"), 1);
    }),
  );

  it.effect("a second pull request with the same test and location shares the record", () =>
    Effect.gen(function* () {
      const answer = yield* report(6, {});
      assert.match(answer.text, /^Saved in the record \d+\.$/);
      assert.lengthOf(yield* rows("SELECT id FROM ci_failures WHERE test = 'TestPlan'"), 1);
      assert.lengthOf(yield* rows("SELECT id FROM ci_failure_places"), 2);
    }),
  );

  it.effect("a record that is not open in the repository is refused", () =>
    Effect.gen(function* () {
      const answer = yield* report(5, { test: "TestOther", same_record: 999 });
      assert.strictEqual(answer.refused, "999 is not an open failure record of this repository.");
      const negative = yield* report(5, { test: "TestOther", same_record: -1 });
      assert.strictEqual(negative.refused, "same_record must not be negative.");
      const empty = yield* report(5, { reason: " " });
      assert.strictEqual(empty.refused, "reason and lines must not be empty.");
    }),
  );

  it.effect("a failure that the pull request caused has no record", () =>
    Effect.gen(function* () {
      const answer = yield* report(5, {
        reason: "The change breaks TestPlan.",
        test: "TestChange",
        caused_by_pull_request: true,
      });
      assert.strictEqual(
        answer.text,
        "Saved. The pull request caused the failure, so it has no record.",
      );
      assert.lengthOf(yield* rows("SELECT id FROM ci_failures WHERE test = 'TestChange'"), 0);
      const [diagnosis] = yield* rows("SELECT reasons FROM ci_diagnoses WHERE id = 1");
      assert.include(
        String(diagnosis?.reasons),
        `- The change breaks TestPlan. Test: TestChange. Location: plan_test.go:12.${caused}`,
      );
    }),
  );

  it.effect(
    "the diagnosis of an ended head gives each record its open issue under its own reason",
    () =>
      Effect.gen(function* () {
        const [plan] = yield* rows("SELECT id FROM ci_failures WHERE test = 'TestPlan'");
        yield* rows(`UPDATE ci_failures SET issue = 7 WHERE id = ${plan?.id}`);
        yield* rows(
          `UPDATE ci_diagnoses SET reasons = '- The other test fails.${notCaused}  Record 999.\n- The plan test fails.${notCaused}  Record ${plan?.id}.\n' WHERE id = 2`,
        );
        const response = yield* post("/internal/diagnosers/ended-diagnosis", {
          repository: "owner/shop",
          defaultBranch: "main",
          pullRequest: 43,
          head: "def",
        });
        const { section } = yield* HttpClientResponse.schemaBodyJson(Diagnosis)(response);
        const want = `- The other test fails.${notCaused}- The plan test fails.${notCaused}  The open issue #7 holds this failure. Do not fix it in this task.\n`;
        assert.include(section, `Diagnosis of the failed jobs:\n${want}\n`);
        assert.include(section, "1. When a commit of origin/main already fixed the test");
      }),
  );

  it.effect("the diagnosis of a head with no ended row is empty", () =>
    Effect.gen(function* () {
      const response = yield* post("/internal/diagnosers/ended-diagnosis", {
        repository: "owner/shop",
        defaultBranch: "main",
        pullRequest: 42,
        head: "abc",
      });
      const { section } = yield* HttpClientResponse.schemaBodyJson(Diagnosis)(response);
      assert.strictEqual(section, "");
    }),
  );
});
