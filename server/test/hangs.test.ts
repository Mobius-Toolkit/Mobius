import { assert, describe, it } from "@effect/vitest";
import { Clock, Duration, Effect, Fiber, Layer, Option, Ref } from "effect";
import { TestClock } from "effect/testing";
import { Activity } from "../src/acp/Activity.ts";
import type { PromptWatch } from "../src/api/Sessions.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { Hangs, type Turn } from "../src/Hangs.ts";

const minute = Duration.toMillis(Duration.minutes(1));

const watchOf = (overrides: Partial<typeof PromptWatch.Type> = {}): typeof PromptWatch.Type => ({
  session: 7,
  retries: 0,
  hangTimeout: 15 * minute,
  backgroundTimeout: 60 * minute,
  startTimeout: 1000,
  checkText: "Tell Mobius your state.",
  checkNote: "Mobius asks the agent for its state.",
  openCallNote: "A tool call is open.",
  ...overrides,
});

const toolCall = (status: string) => ({
  sessionId: "s",
  update: { sessionUpdate: "tool_call", toolCallId: "call-1", status },
});

const makeHangs = Effect.gen(function* () {
  const notes = yield* Ref.make<ReadonlyArray<string>>([]);
  const checks = yield* Ref.make<ReadonlyArray<string>>([]);
  const goSocket = Layer.succeed(
    GoSocket,
    GoSocket.of({
      publishWorkstreams: Effect.void,
      publishPauses: Effect.void,
      publishTranscriptRow: () => Effect.void,
      record: () => Effect.void,
      chatMessage: () => Effect.void,
      roleBindings: Effect.succeed({ roles: [] }),
      agentsMemory: Effect.succeed({ maxes: {}, writing: [], kept: [] }),
      toolsList: () => Effect.succeed([]),
      toolsCall: () => Effect.succeed({ content: "", isError: false }),
      ghToken: () => Effect.succeed(""),
      setBackground: () => Effect.void,
      hangNote: (request) => Ref.update(notes, (all) => [...all, request.text]),
      hangCheck: (request) => Ref.update(checks, (all) => [...all, request.text]),
    }),
  );
  const hangs = yield* Hangs.make.pipe(Effect.provide(goSocket));
  return { hangs, notes, checks };
});

const makeTurn = Effect.fn("makeTurn")(function* (
  options: { steering?: boolean; injected?: boolean; watch?: typeof PromptWatch.Type } = {},
) {
  const cancels = yield* Ref.make(0);
  const steers = yield* Ref.make<ReadonlyArray<string>>([]);
  const turn: Turn = {
    watch: options.watch ?? watchOf(),
    activity: new Activity(),
    steering: options.steering ?? false,
    steer: (text) =>
      Ref.update(steers, (all) => [...all, text]).pipe(Effect.as(options.injected ?? true)),
    cancel: Ref.update(cancels, (count) => count + 1),
  };
  return { turn, cancels, steers };
});

const answers = Effect.sleep(Duration.minutes(30)).pipe(Effect.as("answer"));

describe("the watch of the hang of a turn", () => {
  it.effect("cancels a turn with no activity for the hang timeout and stops the prompt", () =>
    Effect.gen(function* () {
      const { hangs } = yield* makeHangs;
      const { turn, cancels } = yield* makeTurn();
      const fiber = yield* Effect.forkChild(hangs.guard(turn, Effect.never));

      yield* TestClock.adjust(Duration.minutes(15));

      assert.isTrue(Option.isNone(yield* Fiber.join(fiber)));
      assert.strictEqual(yield* Ref.get(cancels), 1);
    }),
  );

  it.effect("sends no cancel while the agent has activity within the hang timeout", () =>
    Effect.gen(function* () {
      const { hangs } = yield* makeHangs;
      const { turn, cancels } = yield* makeTurn();
      const fiber = yield* Effect.forkChild(hangs.guard(turn, answers));

      for (let step = 0; step < 3; step += 1) {
        yield* TestClock.adjust(Duration.minutes(10));
        turn.activity.touch(yield* Clock.currentTimeMillis);
      }
      yield* TestClock.adjust(Duration.minutes(1));

      assert.deepStrictEqual(Option.getOrUndefined(yield* Fiber.join(fiber)), "answer");
      assert.strictEqual(yield* Ref.get(cancels), 0);
    }),
  );

  it.effect("counts an update that is no work as no activity", () =>
    Effect.gen(function* () {
      const { hangs } = yield* makeHangs;
      const { turn, cancels } = yield* makeTurn();
      const fiber = yield* Effect.forkChild(hangs.guard(turn, Effect.never));

      yield* TestClock.adjust(Duration.minutes(10));
      turn.activity.note(
        { sessionId: "s", update: { sessionUpdate: "usage_update", used: 1, size: 2 } },
        yield* Clock.currentTimeMillis,
      );
      yield* TestClock.adjust(Duration.minutes(5));

      assert.isTrue(Option.isNone(yield* Fiber.join(fiber)));
      assert.strictEqual(yield* Ref.get(cancels), 1);
    }),
  );

  it.effect("counts the touch of a session as activity", () =>
    Effect.gen(function* () {
      const { hangs } = yield* makeHangs;
      const { turn, cancels } = yield* makeTurn();
      const fiber = yield* Effect.forkChild(hangs.guard(turn, Effect.never));

      yield* TestClock.adjust(Duration.minutes(10));
      yield* hangs.touch("7");
      yield* hangs.touch("8");
      yield* TestClock.adjust(Duration.minutes(5));
      assert.strictEqual(yield* Ref.get(cancels), 0);
      yield* TestClock.adjust(Duration.minutes(10));

      assert.isTrue(Option.isNone(yield* Fiber.join(fiber)));
      assert.strictEqual(yield* Ref.get(cancels), 1);
    }),
  );

  it.effect("asks the agent for its state with a check, and sends no cancel while it answers", () =>
    Effect.gen(function* () {
      const { hangs, checks } = yield* makeHangs;
      const { turn, cancels, steers } = yield* makeTurn({ steering: true });
      const fiber = yield* Effect.forkChild(hangs.guard(turn, answers));

      yield* TestClock.adjust(Duration.minutes(15));

      assert.deepStrictEqual(yield* Ref.get(checks), ["Tell Mobius your state."]);
      assert.deepStrictEqual(yield* Ref.get(steers), ["Tell Mobius your state."]);
      assert.strictEqual(yield* Ref.get(cancels), 0);
      yield* TestClock.adjust(Duration.minutes(15));
      assert.deepStrictEqual(Option.getOrUndefined(yield* Fiber.join(fiber)), "answer");
    }),
  );

  it.effect("sends the cancel when a check finds no activity after the last check", () =>
    Effect.gen(function* () {
      const { hangs, checks } = yield* makeHangs;
      const { turn, cancels } = yield* makeTurn({ steering: true });
      const fiber = yield* Effect.forkChild(hangs.guard(turn, Effect.never));

      yield* TestClock.adjust(Duration.minutes(30));

      assert.isTrue(Option.isNone(yield* Fiber.join(fiber)));
      assert.strictEqual((yield* Ref.get(checks)).length, 1);
      assert.strictEqual(yield* Ref.get(cancels), 1);
    }),
  );

  it.effect("sends the cancel when the agent takes no steering request", () =>
    Effect.gen(function* () {
      const { hangs } = yield* makeHangs;
      const { turn, cancels } = yield* makeTurn({ steering: true, injected: false });
      const fiber = yield* Effect.forkChild(hangs.guard(turn, Effect.never));

      yield* TestClock.adjust(Duration.minutes(15));

      assert.isTrue(Option.isNone(yield* Fiber.join(fiber)));
      assert.strictEqual(yield* Ref.get(cancels), 1);
    }),
  );

  it.effect("sends no check in a retry", () =>
    Effect.gen(function* () {
      const { hangs, checks } = yield* makeHangs;
      const { turn, cancels, steers } = yield* makeTurn({
        steering: true,
        watch: watchOf({ retries: 1 }),
      });
      const fiber = yield* Effect.forkChild(hangs.guard(turn, Effect.never));

      yield* TestClock.adjust(Duration.minutes(15));

      assert.isTrue(Option.isNone(yield* Fiber.join(fiber)));
      assert.deepStrictEqual(yield* Ref.get(checks), []);
      assert.deepStrictEqual(yield* Ref.get(steers), []);
      assert.strictEqual(yield* Ref.get(cancels), 1);
    }),
  );

  it.effect("sends no check after the background timeout of the first check", () =>
    Effect.gen(function* () {
      const { hangs, checks } = yield* makeHangs;
      const { turn, cancels } = yield* makeTurn({ steering: true });
      const fiber = yield* Effect.forkChild(hangs.guard(turn, Effect.never));

      for (let step = 0; step < 4; step += 1) {
        yield* TestClock.adjust(Duration.minutes(15));
        yield* TestClock.adjust(Duration.minutes(1));
        turn.activity.touch(yield* Clock.currentTimeMillis);
      }
      assert.strictEqual((yield* Ref.get(checks)).length, 4);
      yield* TestClock.adjust(Duration.minutes(15));

      assert.isTrue(Option.isNone(yield* Fiber.join(fiber)));
      assert.strictEqual((yield* Ref.get(checks)).length, 4);
      assert.strictEqual(yield* Ref.get(cancels), 1);
    }),
  );

  it.effect("waits for an open tool call until the background timeout, with one note", () =>
    Effect.gen(function* () {
      const { hangs, notes } = yield* makeHangs;
      const { turn, cancels } = yield* makeTurn();
      const fiber = yield* Effect.forkChild(hangs.guard(turn, Effect.never));
      yield* TestClock.adjust(Duration.millis(1));
      turn.activity.note(toolCall("in_progress"), yield* Clock.currentTimeMillis);

      yield* TestClock.adjust(Duration.minutes(45));
      assert.deepStrictEqual(yield* Ref.get(notes), ["A tool call is open."]);
      assert.strictEqual(yield* Ref.get(cancels), 0);
      yield* TestClock.adjust(Duration.minutes(15));

      assert.isTrue(Option.isNone(yield* Fiber.join(fiber)));
      assert.deepStrictEqual(yield* Ref.get(notes), ["A tool call is open."]);
      assert.strictEqual(yield* Ref.get(cancels), 1);
    }),
  );

  it.effect("adds the note of the open tool call again after new activity", () =>
    Effect.gen(function* () {
      const { hangs, notes } = yield* makeHangs;
      const { turn } = yield* makeTurn();
      const fiber = yield* Effect.forkChild(hangs.guard(turn, Effect.never));
      yield* TestClock.adjust(Duration.millis(1));
      turn.activity.note(toolCall("in_progress"), yield* Clock.currentTimeMillis);

      yield* TestClock.adjust(Duration.minutes(15));
      assert.strictEqual((yield* Ref.get(notes)).length, 1);
      yield* TestClock.adjust(Duration.minutes(5));
      turn.activity.touch(yield* Clock.currentTimeMillis);
      yield* TestClock.adjust(Duration.minutes(15));

      assert.strictEqual((yield* Ref.get(notes)).length, 2);
      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("sends the cancel at the hang timeout after the end of the open tool call", () =>
    Effect.gen(function* () {
      const { hangs, notes } = yield* makeHangs;
      const { turn, cancels } = yield* makeTurn();
      const fiber = yield* Effect.forkChild(hangs.guard(turn, Effect.never));
      yield* TestClock.adjust(Duration.millis(1));
      turn.activity.note(toolCall("in_progress"), yield* Clock.currentTimeMillis);
      yield* TestClock.adjust(Duration.minutes(5));
      turn.activity.note(toolCall("completed"), yield* Clock.currentTimeMillis);

      yield* TestClock.adjust(Duration.minutes(15));

      assert.isTrue(Option.isNone(yield* Fiber.join(fiber)));
      assert.deepStrictEqual(yield* Ref.get(notes), []);
      assert.strictEqual(yield* Ref.get(cancels), 1);
    }),
  );

  it.effect("sends the cancel after the hang timeout in a retry that has an open tool call", () =>
    Effect.gen(function* () {
      const { hangs } = yield* makeHangs;
      const { turn, cancels } = yield* makeTurn({ watch: watchOf({ retries: 2 }) });
      const fiber = yield* Effect.forkChild(hangs.guard(turn, Effect.never));
      yield* TestClock.adjust(Duration.millis(1));
      turn.activity.note(toolCall("in_progress"), yield* Clock.currentTimeMillis);

      yield* TestClock.adjust(Duration.minutes(16));

      assert.isTrue(Option.isNone(yield* Fiber.join(fiber)));
      assert.strictEqual(yield* Ref.get(cancels), 1);
    }),
  );
});
