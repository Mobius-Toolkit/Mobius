import { assert, describe, it } from "@effect/vitest";
import { Duration, Effect, Layer, Ref, type Schema } from "effect";
import { TestClock } from "effect/testing";
import { GoSocket } from "../src/GoSocket.ts";
import { Activity } from "../src/acp/Activity.ts";
import { SessionReplies } from "../src/SessionReplies.ts";
import { SessionTurns } from "../src/SessionTurns.ts";

const chat = { organization: "owner", repository: "owner/plants", workstream: 12 };

const update = (sessionUpdate: string, text = "", status?: string): Schema.Json => ({
  update: { sessionUpdate, content: { text }, ...(status === undefined ? {} : { status }) },
});

interface Calls {
  readonly added: Array<string>;
  readonly appended: Array<string>;
  readonly delivered: Array<number>;
}

const run = <A>(
  body: (
    replies: SessionReplies["Service"],
    calls: Calls,
    turns: SessionTurns["Service"],
  ) => Effect.Effect<A, unknown>,
) =>
  Effect.gen(function* () {
    const calls: Calls = { added: [], appended: [], delivered: [] };
    const next = yield* Ref.make(40);
    const go = Layer.succeed(
      GoSocket,
      GoSocket.of({
        skillRepository: () => Effect.die("unused"),
        skillNamesEver: () => Effect.die("unused"),
        issueRepository: () => Effect.die("unused"),
        dispatchCiTask: () => Effect.die("unused"),
        startCiImplementer: () => Effect.die("unused"),
        publishCIStops: Effect.void,
        sendOutgoing: () => Effect.die("unused"),
        setCopiedIssueState: () => Effect.die("unused"),
        applyStateLabels: () => Effect.die("unused"),
        addStartedRecord: () => Effect.die("unused"),
        applyLevel: () => Effect.die("unused"),
        setLevel: () => Effect.die("unused"),
        creatorClosed: () => Effect.die("unused"),
        publishRecurringTasks: () => Effect.die("unused"),
        stopWorkstream: () => Effect.die("unused"),
        publishWorkstreams: Effect.void,
        publishPauses: Effect.void,
        publishSwitches: Effect.void,
        wakePoll: Effect.void,
        publishTranscriptRow: () => Effect.void,
        record: () => Effect.void,
        chatMessage: () => Effect.void,
        addReplyMessage: (message) =>
          Effect.gen(function* () {
            calls.added.push(`${message.author}:${message.text}`);
            return yield* Ref.updateAndGet(next, (id) => id + 1);
          }),
        appendReplyMessage: (message) =>
          Effect.sync(() => void calls.appended.push(`${message.id}:${message.text}`)),
        deliver: (message) => Effect.sync(() => void calls.delivered.push(message)),
        sessionEnded: () => Effect.void,
        agentsMemory: Effect.succeed({ maxes: {}, writing: [] }),
        toolsList: () => Effect.succeed([]),
        toolsCall: () => Effect.succeed({ content: "", isError: false }),
        ghToken: () => Effect.succeed(""),
      }),
    );
    const { replies, turns } = yield* Effect.all({
      replies: SessionReplies,
      turns: SessionTurns,
    }).pipe(
      Effect.provide(
        SessionReplies.layer.pipe(Layer.provideMerge(SessionTurns.layer), Layer.provide(go)),
      ),
    );
    return yield* body(replies, calls, turns);
  });

describe("the reply text of the agent sessions", () => {
  it.effect("is the text after the last tool call", () =>
    run((replies) =>
      Effect.gen(function* () {
        yield* replies.begin(1);
        for (const [kind, text] of [
          ["agent_message_chunk", "I read the code."],
          ["tool_call", ""],
          ["tool_call_update", ""],
          ["agent_message_chunk", "Plans store "],
          ["agent_message_chunk", "cents."],
          ["agent_thought_chunk", "Done."],
        ] as const) {
          yield* replies.note(1, update(kind, text), true, false);
        }
        assert.strictEqual((yield* replies.read(1)).text, "Plans store cents.");
      }),
    ),
  );

  it.effect("keeps the reply after a failed or cancelled tool call update", () =>
    Effect.gen(function* () {
      for (const [status, want] of [
        ["failed", "The final text."],
        ["cancelled", "The final text."],
        ["completed", ""],
        [undefined, ""],
      ] as const) {
        yield* run((replies) =>
          Effect.gen(function* () {
            yield* replies.begin(1);
            yield* replies.note(1, update("agent_message_chunk", "The first text."), true, false);
            yield* replies.note(1, update("tool_call"), true, false);
            yield* replies.note(1, update("agent_message_chunk", "The final text."), true, false);
            yield* replies.note(1, update("tool_call_update", "", status), true, false);
            assert.strictEqual((yield* replies.read(1)).text, want);
          }),
        );
      }
    }),
  );

  it.effect("resets the reply at a tool call whose content is a list", () =>
    run((replies) =>
      Effect.gen(function* () {
        yield* replies.begin(1);
        yield* replies.note(1, update("agent_message_chunk", "Added."), true, false);
        yield* replies.note(
          1,
          {
            update: {
              sessionUpdate: "tool_call_update",
              status: "completed",
              content: [{ type: "content" }],
            },
          },
          true,
          false,
        );
        yield* replies.note(1, update("agent_message_chunk", "Saved."), true, false);
        assert.strictEqual((yield* replies.read(1)).text, "Saved.");
      }),
    ),
  );

  it.effect("adds nothing before the first prompt and while the turn is limited", () =>
    run((replies, calls) =>
      Effect.gen(function* () {
        yield* replies.setAuthor(1, "Lead", chat);
        yield* replies.note(1, update("agent_message_chunk", "early"), true, false);
        yield* replies.begin(1);
        yield* replies.note(1, update("agent_message_chunk", "You've hit your limit"), true, true);
        yield* replies.note(1, update("agent_thought_chunk"), true, true);
        assert.deepStrictEqual(yield* replies.read(1), { text: "", hasChat: true });
        assert.deepStrictEqual(calls, { added: [], appended: [], delivered: [] });
      }),
    ),
  );

  it.effect(
    "grows one chat message until a tool call and delivers at the first thought or tool call",
    () =>
      run((replies, calls, turns) =>
        Effect.gen(function* () {
          const state = yield* turns.open(1, new Activity());
          state.delivery = 77;
          yield* replies.begin(1);
          yield* replies.setAuthor(1, "Lead", chat);
          yield* replies.note(1, update("agent_message_chunk", "One "), true, false);
          yield* replies.note(1, update("agent_message_chunk", "two."), true, false);
          yield* replies.note(1, update("tool_call"), true, false);
          yield* replies.note(1, update("agent_message_chunk", "Three."), true, false);
          yield* replies.note(1, update("agent_thought_chunk"), false, false);
          assert.deepStrictEqual(calls, {
            added: ["Lead:One ", "Lead:Three."],
            appended: ["41:two."],
            delivered: [77],
          });
        }),
      ),
  );

  it.effect("adds no chat message with no author, and keeps its state when the session moves", () =>
    run((replies, calls) =>
      Effect.gen(function* () {
        yield* replies.begin(1);
        yield* replies.note(1, update("agent_message_chunk", "Report."), true, false);
        assert.deepStrictEqual(yield* replies.read(1), { text: "Report.", hasChat: false });
        assert.deepStrictEqual(calls.added, []);
        yield* replies.move(1, 2);
        assert.strictEqual((yield* replies.read(2)).text, "Report.");
        assert.strictEqual((yield* replies.read(1)).text, "");
        yield* replies.begin(3);
        yield* replies.note(3, update("agent_message_chunk", "Done."), true, false);
        yield* replies.release(3);
        yield* TestClock.adjust(Duration.seconds(30));
        assert.strictEqual((yield* replies.read(3)).text, "Done.");
        yield* TestClock.adjust(Duration.minutes(1));
        assert.strictEqual((yield* replies.read(3)).text, "");
      }),
    ),
  );
});
