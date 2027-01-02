import { assert, describe, it, layer } from "@effect/vitest";
import { Effect, Fiber, Layer, Option, Queue, Ref, type Schema } from "effect";
import { TestClock } from "effect/testing";
import { Activity } from "../src/acp/Activity.ts";
import { waitBackgroundTasks } from "../src/BackgroundWait.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { SessionTurns } from "../src/SessionTurns.ts";
import {
  agentServer,
  post,
  prompt,
  startSession,
  transcriptRows,
  turnBody,
  workDirectory,
} from "./sessionKit.ts";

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
    addReplyMessage: () => Effect.succeed(1),
    appendReplyMessage: () => Effect.void,
    deliver: () => Effect.void,
    sessionEnded: () => Effect.void,
    agentsMemory: Effect.succeed({ maxes: {}, writing: [] }),
    toolsList: () => Effect.succeed([]),
    toolsCall: () => Effect.succeed({ content: "", isError: false }),
    ghToken: () => Effect.succeed(""),
  }),
);

const work = (sessionUpdate: string, meta: Schema.Json = {}): Schema.Json => ({
  update: { sessionUpdate, _meta: meta },
});

const origin = (kind: string): Schema.Json => ({ "_claude/origin": { kind } });

const open = Effect.gen(function* () {
  const turns = yield* SessionTurns;
  const state = yield* turns.open(1, new Activity());
  return { turns, state };
}).pipe(Effect.provide(SessionTurns.layer.pipe(Layer.provide(go))));

describe("the autonomous turns of a session", () => {
  it.effect("take the activity of a tool call while no prompt runs", () =>
    Effect.gen(function* () {
      const { turns, state } = yield* open;
      yield* turns.touch(1, 500);
      assert.strictEqual(state.activity.last, 500);
    }),
  );

  it.effect("start with a work update while no prompt runs, and end with the end of the turn", () =>
    Effect.gen(function* () {
      const { turns, state } = yield* open;
      yield* turns.note(1, work("agent_message_chunk"), false, 10);
      assert.isFalse(state.autonomous);

      state.acpPrompted = true;
      yield* turns.note(1, work("agent_message_chunk"), false, 20);
      assert.isTrue(state.autonomous);

      yield* turns.note(1, work("usage_update", origin("user")), false, 30);
      assert.isTrue(state.autonomous);
      yield* turns.note(1, work("usage_update", origin("task-notification")), false, 40);
      assert.isFalse(state.autonomous);
    }),
  );

  it.effect("take the response of a running prompt as absorbed after an autonomous end", () =>
    Effect.gen(function* () {
      const { turns, state } = yield* open;
      state.acpPrompted = true;
      state.turn = true;

      yield* turns.note(1, work("usage_update", origin("peer")), false, 50);

      assert.strictEqual(state.autonomousEnd, 50);
      assert.isTrue(Option.isSome(yield* Queue.poll(state.ended)));

      yield* turns.note(1, work("tool_call"), false, 60);
      assert.isUndefined(state.autonomousEnd);
      assert.isFalse(state.autonomous);
    }),
  );

  it.effect("start no absorb watch while a background subagent holds the turn", () =>
    Effect.gen(function* () {
      const { turns, state } = yield* open;
      state.acpPrompted = true;
      state.turn = true;

      yield* turns.note(
        1,
        work("tool_call_update", { claudeCode: { toolResponse: { isAsync: true } } }),
        false,
        10,
      );
      yield* turns.note(1, work("usage_update", origin("task-notification")), false, 20);

      assert.isTrue(state.subagent);
      assert.isUndefined(state.autonomousEnd);
    }),
  );

  it.effect("count an update after the response of the prompt as autonomous", () =>
    Effect.gen(function* () {
      const { turns, state } = yield* open;
      state.acpPrompted = true;
      state.turn = true;

      yield* turns.note(1, work("agent_message_chunk"), true, 10);

      assert.isTrue(state.autonomous);
    }),
  );

  it.effect("keep the ACP prompt mark when the session moves to a new row", () =>
    Effect.gen(function* () {
      const { turns, state } = yield* open;
      state.acpPrompted = true;

      yield* turns.move(1, 2);

      assert.isTrue(Option.isNone(yield* turns.find(1)));
      const moved = yield* turns.find(2);
      assert.isTrue(Option.isSome(moved) && moved.value.acpPrompted);
    }),
  );
});

layer(agentServer(), { excludeTestServices: true })("the stop of a turn", (turn) => {
  turn.effect("marks a stop while no turn runs, so the next prompt sends nothing", () =>
    Effect.gen(function* () {
      const cwd = yield* workDirectory;
      const started = yield* startSession(cwd, { session: 7 });

      const before = yield* transcriptRows(7);
      const stopped = yield* post(`/internal/sessions/${started.id}/stop`, { action: "request" });
      const result = yield* prompt(started.id, "Work.");

      assert.strictEqual(stopped.status, 200);
      assert.strictEqual(result.outcome, "done");
      assert.deepStrictEqual(yield* transcriptRows(7), before);
    }),
  );

  turn.effect("sends a prompt after the mark is taken", () =>
    Effect.gen(function* () {
      const cwd = yield* workDirectory;
      const started = yield* startSession(cwd, { session: 7 });

      yield* post(`/internal/sessions/${started.id}/stop`, { action: "request" });
      yield* post(`/internal/sessions/${started.id}/stop`, { action: "take" });
      yield* prompt(started.id, "Work.");

      const rows = yield* transcriptRows(7);
      assert.deepStrictEqual(
        rows.map((row) => row.kind),
        ["prompt", "update"],
      );
      assert.strictEqual(rows[0]?.json, '{"text":"Work."}');
    }),
  );

  turn.effect("ends the prompt with no send when the agent called cannot_do before it", () =>
    Effect.gen(function* () {
      const cwd = yield* workDirectory;
      const started = yield* startSession(cwd, { session: 7 });

      const before = yield* transcriptRows(7);
      yield* post(`/internal/sessions/${started.id}/cannot-do`, {
        action: "set",
        reason: "No access.",
      });
      const result = yield* prompt(started.id, "Work.");

      assert.strictEqual(result.outcome, "done");
      assert.strictEqual(result.cannotDo, "No access.");
      assert.deepStrictEqual(yield* transcriptRows(7), before);
    }),
  );
});

const call = (id: string, meta: Schema.Json = {}, rawInput: Schema.Json = {}): Schema.Json => ({
  update: { sessionUpdate: "tool_call", toolCallId: id, rawInput, _meta: meta },
});

const row = (path: string, body: object) =>
  post(path, body).pipe(Effect.flatMap((response) => response.json));

const rowPath = (name: string) => `/internal/sessions/7/${name}`;

describe("the background state of a session", () => {
  it.effect(
    "starts with an async result, a command that went to the background, or run_in_background",
    () =>
      Effect.gen(function* () {
        const { turns, state } = yield* open;
        yield* turns.note(1, call("a"), false, 1);
        assert.isFalse(state.background);

        yield* turns.note(
          1,
          call("b", { claudeCode: { toolResponse: { isAsync: true } } }),
          false,
          2,
        );
        assert.isTrue(state.background);

        state.background = false;
        yield* turns.note(
          1,
          call("c", { claudeCode: { toolResponse: { backgroundedToDeliverMessage: true } } }),
          false,
          3,
        );
        assert.isTrue(state.background);

        state.background = false;
        yield* turns.note(1, call("d", {}, { run_in_background: true }), false, 4);
        assert.isTrue(state.background);
      }),
  );

  it.effect("ignores a task of a subagent", () =>
    Effect.gen(function* () {
      const { turns, state } = yield* open;
      yield* turns.note(1, call("a", { claudeCode: { parentToolUseId: "p" } }), false, 1);
      yield* turns.note(
        1,
        call("a", { claudeCode: { toolResponse: { isAsync: true } } }),
        false,
        2,
      );
      assert.isFalse(state.background);
    }),
  );
});

layer(agentServer(), { excludeTestServices: true })("the turn fields of a session", (turn) => {
  turn.effect("holds the new details in order, and wakes a wait", () =>
    Effect.gen(function* () {
      const cwd = yield* workDirectory;
      yield* startSession(cwd, { session: 7 });

      yield* row(rowPath("details"), { action: "push", text: "A", details: [] });
      assert.deepStrictEqual(
        yield* row(rowPath("details"), { action: "push", text: "B", details: [] }),
        { details: ["A", "B"] },
      );
      assert.deepStrictEqual(yield* row(rowPath("wait-wake"), { timeout: 1000 }), { woke: true });
      assert.deepStrictEqual(yield* row(rowPath("wait-wake"), { timeout: 10 }), { woke: false });
      assert.deepStrictEqual(
        yield* row(rowPath("details"), { action: "steered", text: "", details: ["A"] }),
        { details: ["B"] },
      );
      assert.deepStrictEqual(
        yield* row(rowPath("details"), { action: "steered", text: "", details: ["X"] }),
        { details: ["B"] },
      );
      assert.deepStrictEqual(
        yield* row(rowPath("details"), { action: "restore", text: "R", details: [] }),
        { details: ["R", "B"] },
      );
      assert.deepStrictEqual(
        yield* row(rowPath("details"), { action: "take", text: "", details: [] }),
        {
          details: ["R", "B"],
        },
      );
      assert.deepStrictEqual(
        yield* row(rowPath("details"), { action: "read", text: "", details: [] }),
        {
          details: [],
        },
      );
    }),
  );

  turn.effect(
    "holds the saving mark and the cannot_do reason, and the cannot_do ends the background state",
    () =>
      Effect.gen(function* () {
        const cwd = yield* workDirectory;
        const started = yield* startSession(cwd, { session: 7 });
        const acp = (name: string) => `/internal/sessions/${started.id}/${name}`;

        assert.deepStrictEqual(yield* row(rowPath("saving"), { action: "set", saving: true }), {
          saving: true,
        });
        assert.deepStrictEqual(yield* row(rowPath("saving"), { action: "read", saving: false }), {
          saving: true,
        });
        assert.deepStrictEqual(yield* row(acp("cannot-do"), { action: "set", reason: "No." }), {
          reason: "No.",
        });
        assert.deepStrictEqual(yield* row(acp("cannot-do"), { action: "read", reason: "" }), {
          reason: "No.",
        });
        assert.deepStrictEqual(yield* row(rowPath("background"), {}), {
          background: false,
          waiting: false,
        });
      }),
  );
});

const waitBody = (text: string, timeout: number) => ({
  turn: turnBody(text),
  interval: 10,
  timeout,
  note: "The wait ended.",
});

layer(agentServer(), { excludeTestServices: true })("the wait for the background tasks", (turn) => {
  turn.effect("sends no prompt while no background task runs", () =>
    Effect.gen(function* () {
      const cwd = yield* workDirectory;
      const started = yield* startSession(cwd, { session: 7 });
      yield* row(`/internal/sessions/${started.id}/wait-background`, waitBody("Check.", 1000));
      const rows = yield* transcriptRows(7);
      assert.isFalse(rows.some((item) => item.kind === "prompt"));
    }),
  );
});

describe("the turn state of a session row", () => {
  it.effect(
    "keeps its details when the agent opens it again and when the session moves to it",
    () =>
      Effect.gen(function* () {
        const turns = yield* SessionTurns;
        const first = yield* turns.open(1, new Activity());
        first.details = ["A"];
        const activity = new Activity();

        const again = yield* turns.open(1, activity);
        assert.strictEqual(again, first);
        assert.strictEqual(again.activity, activity);
        assert.deepStrictEqual(again.details, ["A"]);

        const target = yield* turns.open(2, new Activity());
        target.details = ["B"];
        yield* turns.move(1, 2);
        assert.deepStrictEqual((yield* turns.find(2)).pipe(Option.getOrThrow).details, ["B"]);
      }).pipe(Effect.provide(SessionTurns.layer.pipe(Layer.provide(go)))),
  );
});

describe("the wait for the background tasks of a session", () => {
  const start = Effect.gen(function* () {
    const { state } = yield* open;
    state.background = true;
    const sent = yield* Ref.make(0);
    const notes = yield* Ref.make(0);
    const send = Ref.updateAndGet(sent, (count) => count + 1).pipe(Effect.as("done" as const));
    const addNote = Ref.update(notes, (count) => count + 1);
    return { state, sent, notes, send, addNote };
  });

  it.effect("sends the prompt again each interval and ends with a note after the timeout", () =>
    Effect.gen(function* () {
      const { state, sent, notes, send, addNote } = yield* start;
      const fiber = yield* waitBackgroundTasks(state, send, addNote, 100, 250).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust(100);
      assert.strictEqual(yield* Ref.get(sent), 2);
      yield* TestClock.adjust(100);
      assert.strictEqual(yield* Ref.get(sent), 3);
      assert.strictEqual(yield* Ref.get(notes), 0);
      yield* TestClock.adjust(100);
      assert.strictEqual(yield* Fiber.join(fiber), "done");
      assert.strictEqual(yield* Ref.get(sent), 4);
      assert.strictEqual(yield* Ref.get(notes), 1);
      assert.isFalse(state.background);
    }),
  );

  it.effect("ends the sleep at once with new details", () =>
    Effect.gen(function* () {
      const { state, sent, notes, send, addNote } = yield* start;
      const fiber = yield* waitBackgroundTasks(state, send, addNote, 1000, 5000).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust(1);
      assert.strictEqual(yield* Ref.get(sent), 1);
      state.details = ["A"];
      yield* Queue.offer(state.pushed, undefined);
      yield* TestClock.adjust(1);
      assert.strictEqual(yield* Fiber.join(fiber), "done");
      assert.strictEqual(yield* Ref.get(sent), 1);
      assert.strictEqual(yield* Ref.get(notes), 0);
    }),
  );

  it.effect("ends when the agent ends the background state, and sends no prompt with none", () =>
    Effect.gen(function* () {
      const { state, sent, notes, addNote } = yield* start;
      const send = Ref.update(sent, (count) => count + 1).pipe(
        Effect.tap(() => Effect.sync(() => void (state.background = false))),
        Effect.as("done" as const),
      );
      assert.strictEqual(yield* waitBackgroundTasks(state, send, addNote, 100, 1000), "done");
      assert.strictEqual(yield* Ref.get(sent), 1);
      assert.strictEqual(yield* waitBackgroundTasks(state, send, addNote, 100, 1000), "done");
      assert.strictEqual(yield* Ref.get(sent), 1);
      assert.strictEqual(yield* Ref.get(notes), 0);
    }),
  );
});
