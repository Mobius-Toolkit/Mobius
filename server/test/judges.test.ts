import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Deferred, Duration, Effect, Fiber, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { AcpRunner } from "../src/AcpRunner.ts";
import type { RunJudge } from "../src/api/Judges.ts";
import { Git } from "../src/Git.ts";
import { GitLock } from "../src/GitLock.ts";
import { GoJudges } from "../src/GoJudges.ts";
import { Judges } from "../src/Judges.ts";
import { McpHost } from "../src/McpHost.ts";
import { RepositoryFiles } from "../src/RepositoryFiles.ts";
import { Session } from "../src/Session.ts";
import { SessionBinding } from "../src/SessionBinding.ts";
import { SessionEnd } from "../src/SessionEnd.ts";
import { SessionHolds } from "../src/SessionHolds.ts";
import { SessionOpen } from "../src/SessionOpen.ts";
import { Steps } from "../src/Steps.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";
const dataDir = mkdtempSync(join(tmpdir(), "judges-"));
const worktree = (session: number) => `${dataDir}/worktrees/${shop}/judge-${session}`;

type Prompted = "done" | "moved" | "hung";

const calls: Array<string> = [];
let prompted: Prompted = "done";
let gate: Deferred.Deferred<void> | undefined;

const request: typeof RunJudge.Type = {
  task: 7,
  repository: shop,
  workstreamRepository: shop,
  workstream: 3,
  issue: 12,
  head: "abc",
  from: "checks",
  settings: {
    dataDir,
    agentsAddr: "127.0.0.1:1",
    toolsTimeout: 1000,
    startTimeout: 1000,
    maxRestarts: 1,
    limits: {
      hangTimeout: 1000,
      backgroundTimeout: 1000,
      absorbTimeout: 1000,
      startTimeout: 1000,
      maxRetries: 1,
    },
    texts: { retry: "", hangFor: "", backgroundFor: "", absorbFor: "" },
    detailsPrefix: "",
    wait: { prompt: "wait", interval: 10, timeout: 100, note: "" },
  },
};

const services = Judges.layer.pipe(
  Layer.provide([
    Layer.mock(AcpRunner)({ close: (id) => Effect.sync(() => void calls.push(`close ${id}`)) }),
    Layer.mock(McpHost)({ closeKey: (key) => Effect.sync(() => void calls.push(`key ${key}`)) }),
    Layer.mock(Session)({
      waitBeforeOpen: () => Effect.succeed(prompted === "moved" ? "moved" : "done"),
      prompt: () =>
        gate === undefined
          ? Effect.succeed({
              outcome: prompted === "moved" ? "done" : prompted,
              cannotDo: "",
              updates: 0,
            })
          : Deferred.await(gate).pipe(
              Effect.as({ outcome: "done" as const, cannotDo: "", updates: 0 }),
            ),
      waitBackground: () => Effect.succeed({ outcome: "done" as const, cannotDo: "", updates: 0 }),
    }),
    Layer.mock(SessionBinding)({
      binding: () =>
        Effect.succeed({
          harness: "claude-code",
          model: "opus",
          effort: "medium",
          context: 0,
          max: 0,
          level: "role",
        }),
    }),
    Layer.mock(SessionEnd)({
      end: (row, end) => Effect.sync(() => void calls.push(`end ${row} ${end.reason}`)),
      fail: (row, end) => Effect.sync(() => void calls.push(`fail ${row} ${end.error}`)),
    }),
    Layer.mock(SessionHolds)({ queuedAt: () => Effect.succeed(Option.none()) }),
    Layer.mock(SessionOpen)({
      add: () => Effect.succeed({ refused: false, session: 41 }),
      waitSlot: () => Effect.succeed({ left: false }),
      open: () =>
        Effect.succeed({ id: "acp", key: "mcp", images: false, steering: false, updates: 0 }),
    }),
    Layer.mock(Steps)({}),
    Layer.mock(RepositoryFiles)({
      fetch: () => Effect.sync(() => void calls.push("fetch")),
    }),
    Layer.mock(Git)({
      addDetachedWorktree: (repository, dir, commit) =>
        Effect.sync(() => {
          mkdirSync(dir, { recursive: true });
          calls.push(`add ${repository} ${dir} ${commit}`);
        }),
      removeWorktree: (repository, dir) =>
        Effect.sync(() => void calls.push(`remove ${repository} ${dir}`)),
    }),
    Layer.mock(GitLock)({ withLock: (effect) => effect }),
    Layer.mock(GoJudges)({
      register: (registered) =>
        Effect.sync(() => void calls.push(`register ${registered.task} ${registered.session}`)),
      prepare: () => Effect.succeed({ prompt: "judge" }),
    }),
  ]),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM sessions`;
  calls.length = 0;
  prompted = "done";
  gate = undefined;
});

describe("quiet", () => {
  it.effect("ends the quiet period after its time with no newer item", () =>
    Effect.gen(function* () {
      const judges = yield* Judges;
      const period = 60_000;
      const ended = (newest: string | null) => judges.quiet({ task: 7, newest, period });

      assert.isFalse(yield* ended("2026-10-05T00:00:00Z"));
      yield* TestClock.adjust(Duration.seconds(59));
      assert.isFalse(yield* ended("2026-10-05T00:00:00Z"));
      yield* TestClock.adjust(Duration.seconds(1));
      assert.isTrue(yield* ended("2026-10-05T00:00:00Z"));
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "starts the period again for a newer item, and forgets a task with no newest item",
    () =>
      Effect.gen(function* () {
        const judges = yield* Judges;
        const period = 60_000;
        yield* judges.quiet({ task: 8, newest: "2026-10-05T00:00:00Z", period });
        yield* TestClock.adjust(Duration.seconds(61));

        assert.isFalse(yield* judges.quiet({ task: 8, newest: "2026-10-05T00:00:01Z", period }));
        yield* TestClock.adjust(Duration.seconds(61));
        assert.isTrue(yield* judges.quiet({ task: 8, newest: "2026-10-05T00:00:01Z", period }));
        assert.isFalse(yield* judges.quiet({ task: 8, newest: null, period }));
        assert.isFalse(yield* judges.quiet({ task: 8, newest: "2026-10-05T00:00:01Z", period }));
      }).pipe(Effect.provide(services)),
  );
});

describe("run", () => {
  it.effect("runs the session in a worktree at the head, and ends it with the reason done", () =>
    Effect.gen(function* () {
      yield* reset;
      const judges = yield* Judges;

      const run = yield* judges.run(request);

      assert.deepStrictEqual(run, { outcome: "done", session: 41, error: "" });
      assert.deepStrictEqual(calls, [
        "register 7 41",
        "fetch",
        `add ${shop} ${worktree(41)} abc`,
        "close acp",
        "key mcp",
        `remove ${shop} ${worktree(41)}`,
        "end 41 done",
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives the outcomes moved and hung, and ends the session with them", () =>
    Effect.gen(function* () {
      yield* reset;
      const judges = yield* Judges;

      prompted = "moved";
      const moved = yield* judges.run(request);
      prompted = "hung";
      const hung = yield* judges.run(request);

      assert.strictEqual(moved.outcome, "moved");
      assert.strictEqual(hung.outcome, "hung");
      assert.deepStrictEqual(
        calls.filter((call) => call.startsWith("end")),
        ["end 41 moved", "end 41 hung"],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("stops the session of the task, and ends it with the reason stopped", () =>
    Effect.gen(function* () {
      yield* reset;
      const judges = yield* Judges;
      gate = yield* Deferred.make<void>();

      assert.isFalse(yield* judges.stop(7));
      const running = yield* judges.run(request).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(1));
      assert.isTrue(yield* judges.stop(7));
      const run = yield* Fiber.join(running);

      assert.deepStrictEqual(run, { outcome: "stopped", session: 41, error: "" });
      assert.include(calls, "end 41 stopped");
      assert.include(calls, `remove ${shop} ${worktree(41)}`);
      assert.isFalse(yield* judges.stop(7));
    }).pipe(Effect.provide(services)),
  );
});
