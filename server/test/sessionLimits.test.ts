import { assert, describe, it } from "@effect/vitest";
import { Effect, type Schema } from "effect";
import { SessionLimits } from "../src/SessionLimits.ts";

const message = { update: { sessionUpdate: "agent_message_chunk", content: { text: "x" } } };

const usage = (rateLimit: Schema.JsonObject): Schema.Json => ({
  update: { sessionUpdate: "usage_update", _meta: { "_claude/rateLimit": rateLimit } },
});

const run = <A>(body: (limits: SessionLimits["Service"]) => Effect.Effect<A>) =>
  Effect.gen(function* () {
    const limits = yield* SessionLimits;
    return yield* body(limits);
  }).pipe(Effect.provide(SessionLimits.layer));

describe("the limit detect of the agent sessions", () => {
  it.effect("limits the turn after the status rejected, until the turn ends", () =>
    run((limits) =>
      Effect.gen(function* () {
        yield* limits.begin(1);
        assert.isFalse(yield* limits.note(1, "claude-code", message, "hello"));
        assert.isTrue(yield* limits.note(1, "claude-code", usage({ status: "rejected" }), ""));
        assert.isTrue(yield* limits.note(1, "claude-code", message, "raw text"));
        const turn = yield* limits.end(1, false, false);
        assert.deepStrictEqual(turn, { limited: true, limitText: "", subscription: false });
        assert.isFalse(yield* limits.note(1, "claude-code", message, "later"));
      }),
    ),
  );

  it.effect("does not limit the turn when overage is in use or no turn runs", () =>
    run((limits) =>
      Effect.gen(function* () {
        const rejected = usage({ status: "rejected", isUsingOverage: true });
        yield* limits.begin(1);
        assert.isFalse(yield* limits.note(1, "claude-code", rejected, ""));
        assert.isFalse(yield* limits.note(2, "claude-code", usage({ status: "rejected" }), ""));
        assert.isFalse(
          yield* limits.note(2, "claude-code", message, "You've hit your session limit"),
        );
      }),
    ),
  );

  it.effect("detects the usage limit text of Claude Code and of Antigravity", () =>
    run((limits) =>
      Effect.gen(function* () {
        yield* limits.begin(1);
        assert.isFalse(yield* limits.note(1, "claude-code", message, "You've hit your thing"));
        assert.isTrue(
          yield* limits.note(1, "claude-code", message, "You've hit your session limit"),
        );
        assert.deepStrictEqual(yield* limits.end(1, false, false), {
          limited: true,
          limitText: "",
          subscription: false,
        });
        yield* limits.begin(2);
        assert.isFalse(yield* limits.note(2, "claude-code", message, "Usage Limit Reached"));
        assert.isTrue(yield* limits.note(2, "antigravity", message, "Usage Limit Reached: 5h"));
        assert.deepStrictEqual(yield* limits.end(2, false, false), {
          limited: true,
          limitText: "Usage Limit Reached: 5h",
          subscription: false,
        });
      }),
    ),
  );

  it.effect("keeps the subscription error after the turn until the next begin", () =>
    run((limits) =>
      Effect.gen(function* () {
        const text = "Claude Code can't use your Claude subscription. Log in.";
        yield* limits.begin(1);
        assert.isFalse(yield* limits.note(1, "antigravity", message, text));
        assert.isTrue(yield* limits.note(1, "claude-code", message, text));
        assert.deepStrictEqual(yield* limits.end(1, false, false), {
          limited: true,
          limitText: text,
          subscription: true,
        });
        assert.isTrue(yield* limits.subscription(1));
        yield* limits.begin(1);
        assert.isFalse(yield* limits.subscription(1));
      }),
    ),
  );

  it.effect("makes the error Authentication required the subscription error", () =>
    run((limits) =>
      Effect.gen(function* () {
        yield* limits.begin(1);
        assert.deepStrictEqual(yield* limits.end(1, true, false), {
          limited: false,
          limitText: "",
          subscription: true,
        });
        assert.isTrue(yield* limits.subscription(1));
      }),
    ),
  );

  it.effect("keeps the turn open while a retry runs, and clear ends it", () =>
    run((limits) =>
      Effect.gen(function* () {
        yield* limits.begin(1);
        yield* limits.note(1, "claude-code", usage({ status: "rejected" }), "");
        assert.isTrue((yield* limits.end(1, false, true)).limited);
        assert.isTrue((yield* limits.end(1, false, false)).limited);
        assert.isFalse((yield* limits.end(1, false, false)).limited);
        yield* limits.begin(1);
        yield* limits.clear(1);
        assert.isFalse(yield* limits.note(1, "claude-code", usage({ status: "rejected" }), ""));
      }),
    ),
  );

  it.effect("keeps the reset time of the rate limit in milliseconds across turns", () =>
    run((limits) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* limits.resetHint(1), 0);
        yield* limits.note(
          1,
          "claude-code",
          usage({ status: "allowed", resetsAt: 1790000000 }),
          "",
        );
        yield* limits.begin(1);
        yield* limits.end(1, false, false);
        assert.strictEqual(yield* limits.resetHint(1), 1790000000000);
      }),
    ),
  );

  it.effect("forgets a released session, except one with the subscription error", () =>
    run((limits) =>
      Effect.gen(function* () {
        yield* limits.note(1, "claude-code", usage({ resetsAt: 1790000000 }), "");
        yield* limits.release(1);
        assert.strictEqual(yield* limits.resetHint(1), 0);
        yield* limits.begin(2);
        yield* limits.end(2, true, false);
        yield* limits.release(2);
        assert.isTrue(yield* limits.subscription(2));
      }),
    ),
  );
});
