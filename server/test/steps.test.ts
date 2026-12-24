import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import type { AddStep } from "../src/api/Steps.ts";
import { Steps } from "../src/Steps.ts";
import { testDatabase } from "./testDatabase.ts";

const services = Steps.layer.pipe(
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const step = (overrides: Partial<typeof AddStep.Type> = {}): typeof AddStep.Type => ({
  kind: "check",
  session: 5,
  task: 3,
  issue: 41,
  workstream: 12,
  organization: "owner",
  repository: "owner/shop",
  role: "implementer",
  harness: "claude-code",
  model: "opus",
  effort: "high",
  startedAt: "2026-10-04T23:00:00Z",
  endedAt: "2026-10-04T23:01:00Z",
  attempt: 2,
  result: "fail",
  ...overrides,
});

const rows = Effect.fn("rows")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    kind: string;
    session: number | null;
    task: number | null;
    issue: number | null;
    effort: string | null;
    attempt: number | null;
    result: string | null;
  }>`SELECT kind, session, task, issue, effort, attempt, result FROM step_times ORDER BY id`;
});

describe("the step rows of the agent sessions", () => {
  it.layer(services)((layered) => {
    layered.effect("a step has the values of its session, its attempt and its result", () =>
      Effect.gen(function* () {
        const steps = yield* Steps;
        yield* steps.add(step());
        assert.deepStrictEqual(yield* rows(), [
          {
            kind: "check",
            session: 5,
            task: 3,
            issue: 41,
            effort: "high",
            attempt: 2,
            result: "fail",
          },
        ]);
      }),
    );

    layered.effect("a step with no task, no effort, no attempt and no result has NULL values", () =>
      Effect.gen(function* () {
        const steps = yield* Steps;
        yield* steps.add(
          step({ kind: "queue", task: 0, issue: null, effort: "", attempt: null, result: "" }),
        );
        const all = yield* rows();
        assert.deepStrictEqual(all[all.length - 1], {
          kind: "queue",
          session: 5,
          task: null,
          issue: null,
          effort: null,
          attempt: null,
          result: null,
        });
      }),
    );
  });
});
