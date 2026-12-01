import { assert, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { BadRequest, QualityQuery } from "../src/api/Usage.ts";
import { endedTasksSql } from "../src/endedTasksSql.ts";
import { period, usageApi, usageClient } from "./usageApi.ts";
import { qualitySeed } from "./usageSeeds.ts";

type Query = Partial<Omit<Schema.Struct.Type<typeof QualityQuery>, "from" | "to">>;

const getQuality = Effect.fn("getQuality")(function* (query: Query = {}) {
  const client = yield* usageClient;
  const { data } = yield* client.usage.quality({ query: { ...period, ...query } });
  return data;
});

layer(usageApi(qualitySeed))("GET /api/usage/quality", (it) => {
  it.effect("means the review rounds of the done Reviewers", () =>
    Effect.gen(function* () {
      const { totals } = yield* getQuality({ model: ["opus"] });
      assert.strictEqual(totals.tasks, 1);
      assert.strictEqual(totals.reviewRounds, 2);
    }),
  );

  it.effect("means the fix rounds after the first Implementer session, and skips a moved one", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* getQuality({ model: ["opus"] })).totals.fixRounds, 2);
      const sonnet = (yield* getQuality({ model: ["sonnet"] })).totals;
      assert.strictEqual(sonnet.tasks, 1);
      assert.strictEqual(sonnet.fixRounds, 0);
    }),
  );

  it.effect("counts the needs_human and asked states", () =>
    Effect.gen(function* () {
      const { totals } = yield* getQuality({ model: ["opus"] });
      assert.strictEqual(totals.needsHuman, 2);
      assert.strictEqual(totals.questions, 1);
    }),
  );

  it.effect("counts the work seconds from the first working state", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* getQuality({ model: ["opus"] })).totals.workSeconds, 88200);
    }),
  );

  it.effect("sums the tokens and the cost of two roles", () =>
    Effect.gen(function* () {
      const { totals } = yield* getQuality();
      assert.deepStrictEqual(
        [
          totals.inputTokens,
          totals.outputTokens,
          totals.cacheReadTokens,
          totals.cacheWriteTokens,
          totals.costUsd,
        ],
        [150, 15, 1000, 5, 2],
      );
    }),
  );

  it.effect("means the cost only over the tasks with a value", () =>
    Effect.gen(function* () {
      const { totals } = yield* getQuality();
      assert.strictEqual(totals.workSeconds, 47700);
      assert.strictEqual(totals.costUsd, 2);
    }),
  );

  it.effect("counts a merged pull request and skips a task that is not ended", () =>
    Effect.gen(function* () {
      const { totals } = yield* getQuality();
      assert.strictEqual(totals.tasks, 3);
      assert.strictEqual(totals.merged, 1);
    }),
  );

  it.effect("uses the day of the end", () =>
    Effect.gen(function* () {
      const data = yield* getQuality();
      assert.deepStrictEqual(
        data.days.map((item) => [item.day, item.values.tasks]),
        [
          ["2026-10-04", 1],
          ["2026-10-05", 2],
        ],
      );
      assert.strictEqual(data.days[0]?.values.workSeconds, 7200);
    }),
  );

  it.effect("uses the time zone for the day", () =>
    Effect.gen(function* () {
      const data = yield* getQuality({ tz: "Europe/Berlin" });
      assert.deepStrictEqual(
        data.days.map((item) => [item.day, item.values.tasks]),
        [
          ["2026-10-05", 2],
          ["2026-10-06", 1],
        ],
      );
    }),
  );

  it.effect("groups by the first working state, and counts a task with no working state", () =>
    Effect.gen(function* () {
      const data = yield* getQuality({ group: ["model"] });
      assert.deepStrictEqual(
        data.groups.map((item) => item.group),
        [[""], ["opus"], ["sonnet"]],
      );
      const [noWorking] = data.groups;
      assert.strictEqual(noWorking?.values.tasks, 1);
      assert.strictEqual(noWorking?.values.workSeconds, null);
      assert.strictEqual(noWorking?.values.costUsd, null);
    }),
  );

  it.effect("groups by two fields in the order of the route", () =>
    Effect.gen(function* () {
      const data = yield* getQuality({ group: ["effort", "model"] });
      assert.deepStrictEqual(
        data.groups.map((item) => item.group),
        [
          ["", ""],
          ["opus", "high"],
          ["sonnet", "high"],
        ],
      );
    }),
  );

  const filters: ReadonlyArray<readonly [string, Query, number]> = [
    ["no filter", {}, 3],
    ["harness", { harness: ["claude-code"] }, 2],
    ["model", { model: ["sonnet"] }, 1],
    ["effort", { effort: ["high"] }, 2],
    ["repository", { repository: ["o/a"] }, 3],
    ["repository with no task in the period", { repository: ["o/b"] }, 0],
    ["no match", { harness: ["devin"] }, 0],
  ];
  for (const [name, query, tasks] of filters) {
    it.effect(`the filter ${name}`, () =>
      Effect.gen(function* () {
        assert.strictEqual((yield* getQuality(query)).totals.tasks, tasks);
      }),
    );
  }

  it.effect("the options ignore the filters", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual((yield* getQuality({ model: ["sonnet"] })).options, {
        harnesses: ["claude-code"],
        models: ["opus", "sonnet"],
        efforts: ["high"],
        repositories: ["o/a"],
      });
    }),
  );

  it.effect("an unknown time zone is a bad request", () =>
    Effect.gen(function* () {
      const error = yield* getQuality({ tz: "Mars/Base" }).pipe(Effect.flip);
      assert.deepStrictEqual(
        error,
        new BadRequest({ error: "The time zone Mars/Base is not an IANA name." }),
      );
    }),
  );
});

layer(usageApi([]))("the ended task query", (it) => {
  it.effect("has no correlated subquery", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const plan = yield* SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ detail: Schema.String }),
        execute: () => sql.unsafe(`EXPLAIN QUERY PLAN ${endedTasksSql}`),
      })();
      assert.notInclude(plan.map((step) => step.detail).join("\n"), "CORRELATED SCALAR SUBQUERY");
    }),
  );
});
