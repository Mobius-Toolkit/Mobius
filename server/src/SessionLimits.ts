import { Context, Effect, Layer, Option, Predicate, Schema } from "effect";
import type { Harness } from "./api/Sessions.ts";

const RateLimit = Schema.Struct({
  resetsAt: Schema.optional(Schema.Json),
  status: Schema.optional(Schema.String),
  isUsingOverage: Schema.optional(Schema.Json),
});

const Update = Schema.Struct({
  update: Schema.Struct({
    sessionUpdate: Schema.optional(Schema.String),
    _meta: Schema.optional(Schema.Struct({ "_claude/rateLimit": Schema.optional(RateLimit) })),
  }),
});

const decodeUpdate = Schema.decodeUnknownOption(Update);

// The adapter of Claude Code gives this start of the reply text when it cannot use the Claude subscription.
const subscriptionErrorStart = "Claude Code can't use your Claude subscription";

const isLimitText = (text: string): boolean =>
  text.startsWith("You've hit your ") && text.includes(" limit");

interface State {
  turn: boolean;
  limited: boolean;
  limitText: string;
  subscription: boolean;
  resetHint: number;
}

export interface TurnLimits {
  readonly limited: boolean;
  readonly limitText: string;
  readonly subscription: boolean;
}

export class SessionLimits extends Context.Service<
  SessionLimits,
  {
    // begin starts a turn of the session and clears the limit state of the turn before it.
    readonly begin: (session: number) => Effect.Effect<void>;
    // note reads an update of a turn and the text of the message chunk that it joined. It gives true when the turn is
    // limited after the update: the message chunks that follow are the raw text of the limit.
    readonly note: (
      session: number,
      harness: typeof Harness.Type,
      params: Schema.Json,
      chunk: string,
    ) => Effect.Effect<boolean>;
    // end gives the state of the turn and then ends the turn, unless retrying tells that a retry keeps it open.
    // authRequired tells that the turn failed with the error "Authentication required" of Claude Code, which is the
    // subscription error. The subscription state stays until the next begin.
    readonly end: (
      session: number,
      authRequired: boolean,
      retrying: boolean,
    ) => Effect.Effect<TurnLimits>;
    // clear ends the turn that a retry kept open, and clears each state.
    readonly clear: (session: number) => Effect.Effect<void>;
    // resetHint is the last reset time of a rate limit of the session in milliseconds since the epoch, or 0.
    readonly resetHint: (session: number) => Effect.Effect<number>;
    readonly subscription: (session: number) => Effect.Effect<boolean>;
    // turn tells if a turn of the session runs.
    readonly turn: (session: number) => Effect.Effect<boolean>;
    // release forgets the session unless it ended with the subscription error, which the chat reads after the end.
    readonly release: (session: number) => Effect.Effect<void>;
  }
>()("mobius/server/SessionLimits") {
  static readonly layer = Layer.sync(SessionLimits, () => {
    const states = new Map<number, State>();

    const stateOf = (session: number): State => {
      const found = states.get(session);
      if (found !== undefined) {
        return found;
      }
      const created = {
        turn: false,
        limited: false,
        limitText: "",
        subscription: false,
        resetHint: 0,
      };
      states.set(session, created);
      return created;
    };

    const begin = Effect.fn("SessionLimits.begin")((session: number) =>
      Effect.sync(() => {
        const state = stateOf(session);
        state.turn = true;
        state.limited = false;
        state.limitText = "";
        state.subscription = false;
      }),
    );

    const note = Effect.fn("SessionLimits.note")(
      (session: number, harness: typeof Harness.Type, params: Schema.Json, chunk: string) =>
        Effect.sync(() => {
          const state = stateOf(session);
          const decoded = decodeUpdate(params);
          if (Option.isNone(decoded)) {
            return state.limited;
          }
          const { sessionUpdate, _meta } = decoded.value.update;
          const rateLimit = _meta?.["_claude/rateLimit"];
          const resetsAt = rateLimit?.resetsAt;
          if (Predicate.isNumber(resetsAt) && Number.isInteger(resetsAt)) {
            state.resetHint = resetsAt * 1000;
          }
          // With overage in use, the status "rejected" does not end the turn.
          if (state.turn && rateLimit?.status === "rejected" && rateLimit.isUsingOverage !== true) {
            state.limited = true;
          }
          if (sessionUpdate === "agent_message_chunk" && state.turn) {
            if (harness === "claude-code" && isLimitText(chunk)) {
              state.limited = true;
            }
            if (harness === "antigravity" && chunk.startsWith("Usage Limit Reached")) {
              state.limited = true;
              state.limitText = chunk;
            }
            if (harness === "claude-code" && chunk.startsWith(subscriptionErrorStart)) {
              state.limited = true;
              state.subscription = true;
              state.limitText = chunk;
            }
          }
          return state.limited;
        }),
    );

    const end = Effect.fn("SessionLimits.end")(
      (session: number, authRequired: boolean, retrying: boolean) =>
        Effect.sync(() => {
          const state = stateOf(session);
          const limited = state.limited;
          if (authRequired) {
            state.subscription = true;
          }
          const result = {
            limited,
            limitText: state.limitText,
            subscription: state.subscription,
          };
          if (!retrying) {
            state.turn = false;
            state.limited = false;
            state.limitText = "";
          }
          return result;
        }),
    );

    const clear = Effect.fn("SessionLimits.clear")((session: number) =>
      Effect.sync(() => {
        const state = stateOf(session);
        state.turn = false;
        state.limited = false;
        state.limitText = "";
        state.subscription = false;
      }),
    );

    const resetHint = Effect.fn("SessionLimits.resetHint")((session: number) =>
      Effect.sync(() => states.get(session)?.resetHint ?? 0),
    );

    const subscription = Effect.fn("SessionLimits.subscription")((session: number) =>
      Effect.sync(() => states.get(session)?.subscription ?? false),
    );

    const turn = Effect.fn("SessionLimits.turn")((session: number) =>
      Effect.sync(() => states.get(session)?.turn ?? false),
    );

    const release = Effect.fn("SessionLimits.release")((session: number) =>
      Effect.sync(() => {
        if (states.get(session)?.subscription !== true) {
          states.delete(session);
        }
      }),
    );

    return SessionLimits.of({ begin, note, end, clear, resetHint, subscription, turn, release });
  });
}
