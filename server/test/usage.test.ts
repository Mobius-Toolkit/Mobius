import { assert, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { BadRequest, UsageQuery } from "../src/api/Usage.ts";
import { period, usageApi, usageClient } from "./usageApi.ts";
import { contextSeed, effortSeed, usageSeed } from "./usageSeeds.ts";

type Query = Partial<Omit<Schema.Struct.Type<typeof UsageQuery>, "from" | "to">>;

const getUsage = Effect.fn("getUsage")(function* (query: Query = {}) {
  const client = yield* usageClient;
  const { data } = yield* client.usage.usage({ query: { ...period, ...query } });
  return data;
});

const groupsOf = (data: {
  readonly groups: ReadonlyArray<{ readonly group: ReadonlyArray<string> }>;
}) => data.groups.map((item) => item.group);

layer(usageApi(usageSeed))("GET /api/usage", (it) => {
  it.effect("totals count distinct sessions in the period", () =>
    Effect.gen(function* () {
      const data = yield* getUsage();
      assert.deepStrictEqual(data.totals, {
        sessions: 3,
        contextMax: null,
        contextMaxSize: null,
        contextMean: null,
        inputTokens: 177,
        outputTokens: 18,
        cacheReadTokens: 1000,
        cacheWriteTokens: 5,
        costUsd: 2.25,
      });
    }),
  );

  const filters: ReadonlyArray<readonly [string, Query, number, number]> = [
    ["two harnesses", { harness: ["devin", "claude-code"] }, 3, 177],
    ["one harness", { harness: ["devin"] }, 1, 20],
    ["model", { model: ["opus"] }, 1, 150],
    ["two models", { model: ["swe", "sonnet"] }, 2, 27],
    ["model does not match the reported model", { model: ["claude-opus-5"] }, 0, 0],
    ["model version", { modelVersion: ["claude-opus-5"] }, 1, 150],
    ["model version does not match the model", { modelVersion: ["opus"] }, 0, 0],
    ["effort", { effort: ["low"] }, 1, 7],
    ["role", { role: ["Reviewer"] }, 2, 27],
    ["repository", { repository: ["o/b"] }, 1, 20],
    ["filters together", { role: ["Reviewer"], repository: ["o/a"] }, 1, 7],
    ["no match", { harness: ["antigravity"] }, 0, 0],
  ];
  for (const [name, query, sessions, input] of filters) {
    it.effect(`the filter ${name}`, () =>
      Effect.gen(function* () {
        const data = yield* getUsage(query);
        assert.strictEqual(data.totals.sessions, sessions);
        assert.strictEqual(data.totals.inputTokens ?? 0, input);
      }),
    );
  }

  const groups: ReadonlyArray<readonly [string, Query, ReadonlyArray<ReadonlyArray<string>>]> = [
    ["harness", { group: ["harness"] }, [["claude-code"], ["devin"]]],
    ["model", { group: ["model"] }, [["opus"], ["sonnet"], ["swe"]]],
    ["effort", { group: ["effort"] }, [[""], ["high"], ["low"]]],
    ["model version", { group: ["modelVersion"] }, [[""], ["claude-opus-5"]]],
    ["role", { group: ["role"] }, [["Implementer"], ["Reviewer"]]],
    ["repository", { group: ["repository"] }, [["o/a"], ["o/b"]]],
    ["no group", {}, [[]]],
    ["a field two times", { group: ["harness", "harness"] }, [["claude-code"], ["devin"]]],
    [
      "two fields in the order of the route",
      { group: ["role", "harness"] },
      [
        ["claude-code", "Implementer"],
        ["claude-code", "Reviewer"],
        ["devin", "Reviewer"],
      ],
    ],
    [
      "an empty value",
      { group: ["modelVersion", "effort"] },
      [
        ["", ""],
        ["", "low"],
        ["claude-opus-5", "high"],
      ],
    ],
  ];
  for (const [name, query, want] of groups) {
    it.effect(`the groups by ${name}`, () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(groupsOf(yield* getUsage(query)), want);
      }),
    );
  }

  it.effect("two fields sum each combination", () =>
    Effect.gen(function* () {
      const data = yield* getUsage({ group: ["role", "harness"] });
      assert.deepStrictEqual(
        data.groups.map((item) => [item.values.sessions, item.values.inputTokens]),
        [
          [1, 150],
          [1, 7],
          [1, 20],
        ],
      );
    }),
  );

  it.effect("the values of a group", () =>
    Effect.gen(function* () {
      const data = yield* getUsage({ group: ["harness"] });
      assert.deepStrictEqual(
        data.groups.map((item) => item.values),
        [
          {
            sessions: 2,
            contextMax: null,
            contextMaxSize: null,
            contextMean: null,
            inputTokens: 157,
            outputTokens: 16,
            cacheReadTokens: 1000,
            cacheWriteTokens: 5,
            costUsd: 2.25,
          },
          {
            sessions: 1,
            contextMax: null,
            contextMaxSize: null,
            contextMean: null,
            inputTokens: 20,
            outputTokens: 2,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            costUsd: null,
          },
        ],
      );
    }),
  );

  it.effect("no field gives one group and days with no group values", () =>
    Effect.gen(function* () {
      const data = yield* getUsage();
      assert.strictEqual(data.groups.length, 1);
      assert.deepStrictEqual(data.groups[0]?.group, []);
      assert.deepStrictEqual(data.days[0]?.group, []);
    }),
  );

  it.effect("the days in UTC", () =>
    Effect.gen(function* () {
      const data = yield* getUsage({ group: ["harness"] });
      assert.deepStrictEqual(
        data.days.map((item) => [item.day, item.group]),
        [
          ["2026-10-04", ["claude-code"]],
          ["2026-10-05", ["claude-code"]],
          ["2026-10-05", ["devin"]],
        ],
      );
      assert.strictEqual(data.days[0]?.values.sessions, 1);
      assert.strictEqual(data.days[0]?.values.inputTokens, 100);
    }),
  );

  it.effect("the days in a time zone", () =>
    Effect.gen(function* () {
      const data = yield* getUsage({ tz: "Europe/Berlin", group: ["harness"] });
      assert.deepStrictEqual(
        data.days.map((item) => [item.day, item.group, item.values.inputTokens]),
        [
          ["2026-10-05", ["claude-code"], 150],
          ["2026-10-05", ["devin"], 20],
          ["2026-10-06", ["claude-code"], 7],
        ],
      );
    }),
  );

  it.effect("a sum with only null values is null", () =>
    Effect.gen(function* () {
      const data = yield* getUsage({ harness: ["devin"] });
      assert.strictEqual(data.totals.costUsd, null);
      assert.strictEqual(data.totals.cacheReadTokens, null);
      assert.strictEqual(data.totals.cacheWriteTokens, null);
      assert.strictEqual(data.days[0]?.values.costUsd, null);
      assert.strictEqual(data.groups[0]?.values.costUsd, null);
    }),
  );

  it.effect("the options ignore the filters", () =>
    Effect.gen(function* () {
      const data = yield* getUsage({ harness: ["devin"] });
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
      const error = yield* getUsage({ tz: "Mars/Base" }).pipe(Effect.flip);
      assert.deepStrictEqual(
        error,
        new BadRequest({ error: "The time zone Mars/Base is not an IANA name." }),
      );
    }),
  );
});

layer(usageApi(contextSeed))("GET /api/usage context", (it) => {
  it.effect("of a group and of the totals", () =>
    Effect.gen(function* () {
      const data = yield* getUsage({ group: ["role"] });
      assert.deepStrictEqual(data.totals, {
        sessions: 4,
        contextMax: 412000,
        contextMaxSize: 1000000,
        contextMean: 229001,
        inputTokens: 140,
        outputTokens: 14,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        costUsd: null,
      });
      assert.deepStrictEqual(
        data.groups.map((item) => [item.group, item.values]),
        [
          [
            ["Implementer"],
            {
              sessions: 3,
              contextMax: 412000,
              contextMaxSize: 1000000,
              contextMean: 229001,
              inputTokens: 100,
              outputTokens: 10,
              cacheReadTokens: null,
              cacheWriteTokens: null,
              costUsd: null,
            },
          ],
          [
            ["Reviewer"],
            {
              sessions: 1,
              contextMax: null,
              contextMaxSize: null,
              contextMean: null,
              inputTokens: 40,
              outputTokens: 4,
              cacheReadTokens: null,
              cacheWriteTokens: null,
              costUsd: null,
            },
          ],
        ],
      );
    }),
  );
});

layer(usageApi(effortSeed))("GET /api/usage groups that split a model", (it) => {
  it.effect("by its efforts", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(groupsOf(yield* getUsage({ group: ["model", "effort"] })), [
        ["opus", "high"],
        ["opus", "medium"],
      ]);
      assert.deepStrictEqual(groupsOf(yield* getUsage({ group: ["modelVersion", "effort"] })), [
        ["claude-opus-5", "high"],
        ["claude-opus-5", "medium"],
      ]);
    }),
  );
});
