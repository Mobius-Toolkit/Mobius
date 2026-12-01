import { assert, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { SkillQuery } from "../src/api/Usage.ts";
import { period, usageApi, usageClient } from "./usageApi.ts";
import { skillEmptyRoleSeed, skillsSeed } from "./usageSeeds.ts";

type Query = Partial<Omit<Schema.Struct.Type<typeof SkillQuery>, "from" | "to">>;

const getSkills = Effect.fn("getSkills")(function* (query: Query = {}) {
  const client = yield* usageClient;
  const { data } = yield* client.usage.skills({ query: { ...period, ...query } });
  return data;
});

const row = (
  skill: string,
  source: "mobius" | "harness",
  group: ReadonlyArray<string>,
  uses: number,
  had: number,
  used: number,
) => ({ skill, source, group, uses, had, used });

layer(usageApi(skillsSeed))("GET /api/usage/skills", (it) => {
  it.effect("counts each skill in the period", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual((yield* getSkills()).rows, [
        row("review-diff", "mobius", [], 3, 2, 2),
        row("frontend-design", "harness", [], 1, 0, 1),
        row("commit", "mobius", [], 0, 1, 0),
      ]);
    }),
  );

  it.effect("totals", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual((yield* getSkills()).totals, { uses: 4, skills: 3, sessions: 3 });
    }),
  );

  const filters: ReadonlyArray<readonly [string, Query, ReadonlyArray<string>]> = [
    ["harness", { harness: ["devin"] }, ["frontend-design"]],
    ["role", { role: ["Implementer"] }, ["review-diff", "commit"]],
    ["repository", { repository: ["o/b"] }, ["frontend-design"]],
    ["source mobius", { source: ["mobius"] }, ["review-diff", "commit"]],
    [
      "several values",
      { harness: ["devin", "claude-code"] },
      ["review-diff", "frontend-design", "commit"],
    ],
  ];
  for (const [name, query, want] of filters) {
    it.effect(`the filter ${name}`, () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          (yield* getSkills(query)).rows.map((item) => item.skill),
          want,
        );
      }),
    );
  }

  it.effect("the harness source removes the copied skills", () =>
    Effect.gen(function* () {
      const data = yield* getSkills({ source: ["harness"] });
      assert.deepStrictEqual(data.rows, [row("frontend-design", "harness", [], 1, 0, 1)]);
      assert.deepStrictEqual(data.totals, { uses: 1, skills: 1, sessions: 1 });
    }),
  );

  it.effect("the group by role splits a skill", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual((yield* getSkills({ group: ["role"] })).rows, [
        row("review-diff", "mobius", ["Implementer"], 2, 1, 1),
        row("review-diff", "mobius", ["Reviewer"], 1, 1, 1),
        row("frontend-design", "harness", ["Reviewer"], 1, 0, 1),
        row("commit", "mobius", ["Implementer"], 0, 1, 0),
      ]);
    }),
  );

  it.effect("the group by source gives the source", () =>
    Effect.gen(function* () {
      const data = yield* getSkills({ group: ["source"] });
      assert.deepStrictEqual(
        data.rows.map((item) => item.group),
        data.rows.map((item) => [item.source]),
      );
    }),
  );

  it.effect("two fields sum each combination", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual((yield* getSkills({ group: ["role", "harness"] })).rows, [
        row("review-diff", "mobius", ["claude-code", "Implementer"], 2, 1, 1),
        row("review-diff", "mobius", ["claude-code", "Reviewer"], 1, 1, 1),
        row("frontend-design", "harness", ["devin", "Reviewer"], 1, 0, 1),
        row("commit", "mobius", ["claude-code", "Implementer"], 0, 1, 0),
      ]);
    }),
  );

  it.effect("no field gives rows with no group values", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        (yield* getSkills()).rows.map((item) => item.group),
        [[], [], []],
      );
    }),
  );

  it.effect("the options ignore the filters and the other periods", () =>
    Effect.gen(function* () {
      const data = yield* getSkills({ harness: ["devin"], source: ["harness"] });
      assert.deepStrictEqual(data.options, {
        harnesses: ["claude-code", "devin"],
        roles: ["Implementer", "Reviewer"],
        repositories: ["o/a", "o/b"],
        sources: ["harness", "mobius"],
      });
    }),
  );
});

layer(usageApi(skillEmptyRoleSeed))("GET /api/usage/skills groups", (it) => {
  it.effect("keep an empty value", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual((yield* getSkills({ group: ["harness", "role"] })).rows, [
        row("review-diff", "mobius", ["claude-code", ""], 1, 0, 1),
      ]);
    }),
  );
});
