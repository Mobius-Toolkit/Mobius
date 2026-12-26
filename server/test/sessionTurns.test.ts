import { assert, describe, it, layer } from "@effect/vitest";
import { Effect, Layer, Option, Queue, type Schema } from "effect";
import { Activity } from "../src/acp/Activity.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { SessionTurns } from "../src/SessionTurns.ts";
import {
  agentServer,
  post,
  prompt,
  startSession,
  transcriptRows,
  workDirectory,
} from "./sessionKit.ts";

const go = Layer.succeed(
  GoSocket,
  GoSocket.of({
    publishWorkstreams: Effect.void,
    publishPauses: Effect.void,
    publishTranscriptRow: () => Effect.void,
    record: () => Effect.void,
    chatMessage: () => Effect.void,
    addReplyMessage: () => Effect.succeed(1),
    appendReplyMessage: () => Effect.void,
    deliver: () => Effect.void,
    sessionEnded: () => Effect.void,
    roleBindings: Effect.succeed({ roles: [] }),
    agentsMemory: Effect.succeed({ maxes: {}, writing: [], kept: [] }),
    toolsList: () => Effect.succeed([]),
    toolsCall: () => Effect.succeed({ content: "", isError: false }),
    ghToken: () => Effect.succeed(""),
    setBackground: () => Effect.void,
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
      yield* post(`/internal/sessions/${started.id}/cannot-do`, { reason: "No access." });
      const result = yield* prompt(started.id, "Work.");

      assert.strictEqual(result.outcome, "done");
      assert.strictEqual(result.cannotDo, "No access.");
      assert.deepStrictEqual(yield* transcriptRows(7), before);
    }),
  );
});
