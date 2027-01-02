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
import type { RunReviewer } from "../src/api/Reviewers.ts";
import { Git } from "../src/Git.ts";
import { GitLock } from "../src/GitLock.ts";
import { GoReviewers } from "../src/GoReviewers.ts";
import { McpHost } from "../src/McpHost.ts";
import { RepositoryFiles } from "../src/RepositoryFiles.ts";
import { Reviewers } from "../src/Reviewers.ts";
import { Session } from "../src/Session.ts";
import { SessionBinding } from "../src/SessionBinding.ts";
import { SessionEnd } from "../src/SessionEnd.ts";
import { SessionHolds } from "../src/SessionHolds.ts";
import { SessionOpen } from "../src/SessionOpen.ts";
import { Steps } from "../src/Steps.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";
const dataDir = mkdtempSync(join(tmpdir(), "reviewers-"));
const worktree = (session: number) => `${dataDir}/worktrees/${shop}/review-${session}`;

type Prompted = "done" | "moved" | "hung";

const calls: Array<string> = [];
let prompted: Prompted = "done";
let reported: Array<boolean> = [];
let gone = false;
let left = false;
let gate: Deferred.Deferred<void> | undefined;

const request: typeof RunReviewer.Type = {
  task: 7,
  repository: shop,
  workstreamRepository: shop,
  workstream: 3,
  issue: 12,
  pullRequest: 5,
  parent: 30,
  head: "abc",
  defaultBranch: "main",
  needs: { prompt: "needs", waitPrompt: "needs wait" },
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

const done = { outcome: "done" as const, cannotDo: "", updates: 0 };

const services = Reviewers.layer.pipe(
  Layer.provide([
    Layer.mock(AcpRunner)({ close: (id) => Effect.sync(() => void calls.push(`close ${id}`)) }),
    Layer.mock(McpHost)({ closeKey: (key) => Effect.sync(() => void calls.push(`key ${key}`)) }),
    Layer.mock(Session)({
      waitBeforeOpen: () => Effect.succeed(prompted === "moved" ? "moved" : "done"),
      prompt: (_, turn) =>
        gate === undefined
          ? Effect.sync(() => {
              calls.push(`prompt ${turn.text} ${turn.images.length}`);
              return prompted === "moved" ? done : { ...done, outcome: prompted };
            })
          : Deferred.await(gate).pipe(Effect.as(done)),
      waitBackground: () => Effect.succeed(done),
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
      add: (added) =>
        Effect.sync(() => {
          calls.push(`add ${added.spec.parent} ${added.spec.task} ${added.tracked}`);
          return { refused: false, session: 41 };
        }),
      waitSlot: () => Effect.succeed({ left }),
      open: () =>
        Effect.succeed({ id: "acp", key: "mcp", images: false, steering: false, updates: 0 }),
    }),
    Layer.mock(Steps)({ add: () => Effect.void }),
    Layer.mock(RepositoryFiles)({
      fetch: () => Effect.sync(() => void calls.push("fetch")),
    }),
    Layer.mock(Git)({
      addDetachedWorktree: (repository, dir, commit) =>
        Effect.sync(() => {
          mkdirSync(dir, { recursive: true });
          calls.push(`add ${repository} ${dir} ${commit}`);
        }),
      mergeBase: (repository, one, other) =>
        Effect.sync(() => {
          calls.push(`merge-base ${repository} ${one} ${other}`);
          return "base1";
        }),
      removeWorktree: (repository, dir) =>
        Effect.sync(() => void calls.push(`remove ${repository} ${dir}`)),
    }),
    Layer.mock(GitLock)({ withLock: (effect) => effect }),
    Layer.mock(GoReviewers)({
      register: (registered) =>
        Effect.sync(
          () =>
            void calls.push(
              `register ${registered.task} ${registered.session} ${registered.pullRequest} ${registered.head}`,
            ),
        ),
      prepare: (prepared) =>
        Effect.sync(() => {
          calls.push(`prepare ${prepared.task} ${prepared.base}`);
          return {
            gone,
            prompt: "review",
            images: [{ mimeType: "image/png", data: "AA==" }],
            note: " [no images]",
          };
        }),
      needs: () => Effect.sync(() => ({ reported: reported.shift() ?? true })),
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
  reported = [];
  gone = false;
  left = false;
  gate = undefined;
});

describe("run", () => {
  it.effect("runs the session in a worktree at the head, and ends it with the reason done", () =>
    Effect.gen(function* () {
      yield* reset;
      const reviewers = yield* Reviewers;

      const run = yield* reviewers.run(request);

      assert.deepStrictEqual(run, { outcome: "done", session: 41, error: "" });
      assert.notInclude(calls, "end 41 done");
      assert.deepStrictEqual(calls, [
        "add 30 7 false",
        "register 7 41 5 abc",
        "fetch",
        `add ${shop} ${worktree(41)} abc`,
        `merge-base ${shop} origin/main abc`,
        "prepare 7 base1",
        "prompt review [no images] 0",
        "close acp",
        "key mcp",
        `remove ${shop} ${worktree(41)}`,
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("sends one more prompt when the Reviewer made no deployment needs call", () =>
    Effect.gen(function* () {
      yield* reset;
      const reviewers = yield* Reviewers;
      reported = [false, true];

      const run = yield* reviewers.run(request);

      assert.strictEqual(run.outcome, "done");
      assert.deepStrictEqual(
        calls.filter((call) => call.startsWith("prompt")),
        ["prompt review [no images] 0", "prompt needs 0"],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("fails the run when the second turn gives no deployment needs", () =>
    Effect.gen(function* () {
      yield* reset;
      const reviewers = yield* Reviewers;
      reported = [false, false];

      const run = yield* reviewers.run(request);

      assert.deepStrictEqual(run, {
        outcome: "failed",
        session: 41,
        error: "The Reviewer gave no deployment needs.",
      });
      assert.include(calls, "fail 41 The Reviewer gave no deployment needs.");
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives the outcomes moved and hung, and ends the session with them", () =>
    Effect.gen(function* () {
      yield* reset;
      const reviewers = yield* Reviewers;

      prompted = "moved";
      const moved = yield* reviewers.run(request);
      prompted = "hung";
      const hung = yield* reviewers.run(request);

      assert.strictEqual(moved.outcome, "moved");
      assert.strictEqual(hung.outcome, "hung");
      assert.deepStrictEqual(
        calls.filter((call) => call.startsWith("end")),
        ["end 41 moved", "end 41 hung"],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("ends the session with the reason stopped when the task ended", () =>
    Effect.gen(function* () {
      yield* reset;
      const reviewers = yield* Reviewers;
      gone = true;

      const run = yield* reviewers.run(request);

      assert.deepStrictEqual(run, { outcome: "stopped", session: 41, error: "" });
      assert.include(calls, "end 41 stopped");
      assert.include(calls, `remove ${shop} ${worktree(41)}`);
    }).pipe(Effect.provide(services)),
  );

  it.effect("ends the session with the reason declined when it left the queue", () =>
    Effect.gen(function* () {
      yield* reset;
      const reviewers = yield* Reviewers;
      left = true;

      const run = yield* reviewers.run(request);

      assert.deepStrictEqual(run, { outcome: "left", session: 41, error: "" });
      assert.include(calls, "end 41 declined");
      assert.notInclude(calls, "fetch");
    }).pipe(Effect.provide(services)),
  );

  it.effect("stops the session of the task, and ends it with the reason stopped", () =>
    Effect.gen(function* () {
      yield* reset;
      const reviewers = yield* Reviewers;
      gate = yield* Deferred.make<void>();

      assert.isFalse(yield* reviewers.stop(7));
      const running = yield* reviewers.run(request).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(1));
      assert.isTrue(yield* reviewers.stop(7));
      const run = yield* Fiber.join(running);

      assert.deepStrictEqual(run, { outcome: "stopped", session: 41, error: "" });
      assert.include(calls, "end 41 stopped");
      assert.include(calls, `remove ${shop} ${worktree(41)}`);
      assert.isFalse(yield* reviewers.stop(7));
    }).pipe(Effect.provide(services)),
  );
});
