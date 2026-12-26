import { Context, Effect, Layer, Option, Queue, Schema } from "effect";
import type { Activity } from "./acp/Activity.ts";
import { GoSocket, type GoSocketError } from "./GoSocket.ts";

const Update = Schema.Struct({
  update: Schema.Struct({
    sessionUpdate: Schema.String,
    _meta: Schema.optional(
      Schema.Struct({
        "_claude/origin": Schema.optional(Schema.Struct({ kind: Schema.optional(Schema.String) })),
        claudeCode: Schema.optional(
          Schema.Struct({
            toolResponse: Schema.optional(Schema.Struct({ isAsync: Schema.optional(Schema.Json) })),
          }),
        ),
      }),
    ),
  }),
});

const decodeUpdate = Schema.decodeUnknownOption(Update);

const workUpdates = [
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
];

// The origin kinds of the end of an autonomous turn. Any other kind ends a turn of a user.
const autonomousOrigins = [
  "task-notification",
  "peer",
  "coordinator",
  "observer",
  "observer-activity",
];

// A turn of the session. Its fields change only between two yields of a fiber, so no lock holds them.
export interface TurnState {
  readonly activity: Activity;
  // prompted tells that the session row got a prompt row.
  prompted: boolean;
  // acpPrompted tells that the ACP session got a prompt, across the rows that continue it.
  acpPrompted: boolean;
  // turn tells that a turn runs: the prompt sent its text and the agent did not end the turn.
  turn: boolean;
  // sending tells that the prompt request is open.
  sending: boolean;
  subagent: boolean;
  // autonomous tells that a turn runs that no prompt of Mobius started.
  autonomous: boolean;
  // autonomousEnd is the time of the end of an autonomous turn while a prompt runs, until the next work update.
  autonomousEnd: number | undefined;
  // stopRequested tells that a stop came while no turn ran.
  stopRequested: boolean;
  // stopping tells that a stop came while a turn ran, until the next turn starts.
  stopping: boolean;
  pauseWaiting: boolean;
  // retries is the number of retry prompts since the last normal end of a turn.
  retries: number;
  cannotDo: string;
  // delivery is the id of the chat message of the turn that has no delivery time yet, or 0.
  delivery: number;
  // ended gets a value at each end of an autonomous turn while a prompt runs. stopped gets a value at each stop that
  // comes while no turn runs.
  readonly ended: Queue.Queue<void>;
  readonly stopped: Queue.Queue<void>;
}

export class SessionTurns extends Context.Service<
  SessionTurns,
  {
    // open gives the turn state of the session row, and keeps the activity of its agent.
    readonly open: (session: number, activity: Activity) => Effect.Effect<TurnState>;
    // touch records the activity of a Mobius tool call, also while no prompt runs.
    readonly touch: (session: number, now: number) => Effect.Effect<void>;
    readonly find: (session: number) => Effect.Effect<Option.Option<TurnState>>;
    // note follows the autonomous turns of a Claude Code agent. An autonomous turn is a turn that the CLI starts alone,
    // for example when a background task ends. A turn that Mobius started sends all its updates before the response of
    // its prompt. Thus a work update while no prompt runs, or after the response of the prompt (late), belongs to an
    // autonomous turn.
    readonly note: (
      session: number,
      params: Schema.Json,
      late: boolean,
      now: number,
    ) => Effect.Effect<void>;
    // deliver gives the chat message of the delivery its delivery time, unless it has the time already.
    readonly deliver: (session: number) => Effect.Effect<void, GoSocketError>;
    // move gives the ACP session of the row from to the row to.
    readonly move: (from: number, to: number) => Effect.Effect<void>;
    readonly release: (session: number) => Effect.Effect<void>;
  }
>()("mobius/server/SessionTurns") {
  static readonly layer = Layer.effect(
    SessionTurns,
    Effect.gen(function* () {
      const go = yield* GoSocket;
      const states = new Map<number, TurnState>();

      const open = Effect.fn("SessionTurns.open")(function* (session: number, activity: Activity) {
        const state: TurnState = {
          activity,
          prompted: false,
          acpPrompted: false,
          turn: false,
          sending: false,
          subagent: false,
          autonomous: false,
          autonomousEnd: undefined,
          stopRequested: false,
          stopping: false,
          pauseWaiting: false,
          retries: 0,
          cannotDo: "",
          delivery: 0,
          ended: yield* Queue.sliding<void>(1),
          stopped: yield* Queue.sliding<void>(1),
        };
        states.set(session, state);
        return state;
      });

      const touch = Effect.fn("SessionTurns.touch")((session: number, now: number) =>
        Effect.sync(() => states.get(session)?.activity.touch(now)),
      );

      const find = Effect.fn("SessionTurns.find")((session: number) =>
        Effect.sync(() => Option.fromNullishOr(states.get(session))),
      );

      const note = Effect.fn("SessionTurns.note")(
        (session: number, params: Schema.Json, late: boolean, now: number) =>
          Effect.gen(function* () {
            const state = states.get(session);
            const decoded = decodeUpdate(params);
            if (state === undefined || Option.isNone(decoded)) {
              return;
            }
            const { sessionUpdate, _meta } = decoded.value.update;
            const running = state.turn && !late;
            if (workUpdates.includes(sessionUpdate)) {
              state.autonomousEnd = undefined;
              if (!running && state.acpPrompted) {
                state.autonomous = true;
              }
              if (
                sessionUpdate === "tool_call_update" &&
                running &&
                _meta?.claudeCode?.toolResponse?.isAsync === true
              ) {
                state.subagent = true;
              }
              return;
            }
            if (sessionUpdate !== "usage_update") {
              return;
            }
            const origin = _meta?.["_claude/origin"]?.kind ?? "";
            if (!autonomousOrigins.includes(origin)) {
              return;
            }
            state.autonomous = false;
            // The adapter holds the turn open for a background subagent, so the prompt is not absorbed.
            if (running && !state.subagent) {
              state.autonomousEnd = now;
              yield* Queue.offer(state.ended, undefined);
            }
          }),
      );

      const move = Effect.fn("SessionTurns.move")((from: number, to: number) =>
        Effect.gen(function* () {
          const old = states.get(from);
          if (old === undefined) {
            return;
          }
          const state = yield* open(to, old.activity);
          state.acpPrompted = old.acpPrompted;
          states.delete(from);
        }),
      );

      const release = Effect.fn("SessionTurns.release")((session: number) =>
        Effect.sync(() => {
          states.delete(session);
        }),
      );

      const deliver = Effect.fn("SessionTurns.deliver")(function* (session: number) {
        const state = states.get(session);
        if (state === undefined || state.delivery === 0) {
          return;
        }
        yield* go.deliver(state.delivery);
        state.delivery = 0;
      });

      return SessionTurns.of({ open, touch, find, note, deliver, move, release });
    }),
  );
}
