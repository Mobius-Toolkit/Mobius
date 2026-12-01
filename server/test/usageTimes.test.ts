import { assert, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { BadRequest, UsageQuery } from "../src/api/Usage.ts";
import { period, usageApi, usageClient } from "./usageApi.ts";
import { timesSeed } from "./usageSeeds.ts";

type Query = Partial<Omit<Schema.Struct.Type<typeof UsageQuery>, "from" | "to">>;
type Stats = ReadonlyArray<{ readonly count: number }>;

const getTimes = Effect.fn("getTimes")(function* (query: Query = {}) {
  const client = yield* usageClient;
  const { data } = yield* client.usage.times({ query: { ...period, ...query } });
  return data;
});

const rowsOf = (stats: Stats) => stats.reduce((total, stat) => total + stat.count, 0);

layer(usageApi(timesSeed))("GET /api/usage/times", (it) => {
  it.effect("totals count the rows in the period", () =>
    Effect.gen(function* () {
      const data = yield* getTimes();
      assert.deepStrictEqual(
        data.totals.map((stat) => [
          stat.kind,
          stat.name,
          stat.count,
          stat.totalSeconds,
          stat.meanSeconds,
        ]),
        [
          ["state", "approval", 1, 7200, 7200],
          ["state", "working", 1, 1800, 1800],
          ["step", "check", 2, 180, 90],
          ["step", "ci", 1, 300, 300],
          ["step", "queue", 3, 45, 15],
        ],
      );
    }),
  );

  it.effect("results count a null result as success", () =>
    Effect.gen(function* () {
      const data = yield* getTimes();
      assert.deepStrictEqual(
        data.totals.map((stat) => [stat.name, stat.results]),
        [
          ["approval", []],
          ["working", []],
          [
            "check",
            [
              { result: "fail", count: 1 },
              { result: "success", count: 1 },
            ],
          ],
          ["ci", [{ result: "stopped", count: 1 }]],
          ["queue", [{ result: "success", count: 3 }]],
        ],
      );
    }),
  );

  const filters: ReadonlyArray<readonly [string, Query, number]> = [
    ["no filter", {}, 8],
    ["harness", { harness: ["devin"] }, 1],
    ["harness excludes a state with no session", { harness: ["claude-code"] }, 6],
    ["model", { model: ["opus"] }, 5],
    ["two models", { model: ["swe", "sonnet"] }, 2],
    ["model does not match the reported model", { model: ["claude-opus-5"] }, 0],
    ["model version of a session", { modelVersion: ["claude-opus-5"] }, 4],
    ["model version does not match the model", { modelVersion: ["opus"] }, 0],
    ["effort", { effort: ["high"] }, 5],
    ["role", { role: ["Reviewer"] }, 2],
    ["repository", { repository: ["o/b"] }, 2],
    ["filters together", { role: ["Reviewer"], repository: ["o/a"] }, 1],
    ["no match", { harness: ["antigravity"] }, 0],
  ];
  for (const [name, query, rows] of filters) {
    it.effect(`the filter ${name}`, () =>
      Effect.gen(function* () {
        assert.strictEqual(rowsOf((yield* getTimes(query)).totals), rows);
      }),
    );
  }

  const groups: ReadonlyArray<readonly [string, Query, ReadonlyArray<ReadonlyArray<string>>]> = [
    ["harness", { group: ["harness"] }, [[""], ["claude-code"], ["devin"]]],
    ["model", { group: ["model"] }, [[""], ["opus"], ["sonnet"], ["swe"]]],
    ["effort", { group: ["effort"] }, [[""], ["high"], ["low"]]],
    ["model version", { group: ["modelVersion"] }, [[""], ["claude-opus-5"]]],
    ["role", { group: ["role"] }, [[""], ["Implementer"], ["Reviewer"]]],
    ["repository", { group: ["repository"] }, [["o/a"], ["o/b"]]],
    ["no group", {}, [[]]],
    [
      "an empty value",
      { group: ["modelVersion", "effort"] },
      [
        ["", ""],
        ["", "high"],
        ["", "low"],
        ["claude-opus-5", "high"],
      ],
    ],
  ];
  for (const [name, query, want] of groups) {
    it.effect(`the groups by ${name}`, () =>
      Effect.gen(function* () {
        const data = yield* getTimes(query);
        assert.deepStrictEqual(
          data.groups.map((item) => item.group),
          want,
        );
      }),
    );
  }

  it.effect("two fields sum each combination", () =>
    Effect.gen(function* () {
      const data = yield* getTimes({ group: ["role", "harness"] });
      assert.deepStrictEqual(
        data.groups.map((item) => [item.group, rowsOf(item.stats)]),
        [
          [["", ""], 1],
          [["claude-code", "Implementer"], 5],
          [["claude-code", "Reviewer"], 1],
          [["devin", "Reviewer"], 1],
        ],
      );
    }),
  );

  it.effect("the model version of a step with no turn", () =>
    Effect.gen(function* () {
      const data = yield* getTimes({ group: ["modelVersion"] });
      assert.deepStrictEqual(
        data.groups.map((item) => [item.group, rowsOf(item.stats)]),
        [
          [[""], 4],
          [["claude-opus-5"], 4],
        ],
      );
    }),
  );

  it.effect("the days in UTC", () =>
    Effect.gen(function* () {
      const data = yield* getTimes();
      assert.deepStrictEqual(
        data.days.map((item) => [item.day, rowsOf(item.stats)]),
        [
          ["2026-10-04", 1],
          ["2026-10-05", 7],
        ],
      );
      assert.strictEqual(data.days[0]?.stats[0]?.name, "queue");
      assert.strictEqual(data.days[0]?.stats[0]?.totalSeconds, 10);
    }),
  );

  it.effect("the days in a time zone", () =>
    Effect.gen(function* () {
      const data = yield* getTimes({ tz: "Europe/Berlin" });
      assert.deepStrictEqual(
        data.days.map((item) => [item.day, rowsOf(item.stats)]),
        [
          ["2026-10-05", 7],
          ["2026-10-06", 1],
        ],
      );
    }),
  );

  it.effect("the options ignore the filters", () =>
    Effect.gen(function* () {
      const data = yield* getTimes({ harness: ["devin"] });
      assert.deepStrictEqual(data.options, {
        harnesses: ["claude-code", "devin"],
        models: ["opus", "sonnet", "swe"],
        modelVersions: ["claude-opus-5"],
        efforts: ["high", "low"],
        roles: ["Implementer", "Reviewer"],
        repositories: ["o/a", "o/b"],
      });
    }),
  );

  it.effect("an unknown time zone is a bad request", () =>
    Effect.gen(function* () {
      const error = yield* getTimes({ tz: "Mars/Base" }).pipe(Effect.flip);
      assert.deepStrictEqual(
        error,
        new BadRequest({ error: "The time zone Mars/Base is not an IANA name." }),
      );
    }),
  );
});
