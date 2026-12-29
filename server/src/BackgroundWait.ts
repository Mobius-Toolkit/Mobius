import { Clock, Duration, Effect, Queue } from "effect";
import type { TurnState } from "./SessionTurns.ts";

// waitBackgroundTasks sends a prompt with send while a background task runs and no new details wait, and again each
// interval milliseconds. After timeout milliseconds it clears the background state and adds the note. New details end
// the sleep at once. It gives the outcome of the first prompt that did not end as done.
export const waitBackgroundTasks = Effect.fn("BackgroundWait.waitBackgroundTasks")(function* <E, R>(
  state: TurnState,
  send: Effect.Effect<"done" | "moved" | "hung", E, R>,
  addNote: Effect.Effect<void, E, R>,
  interval: number,
  timeout: number,
) {
  const waiting = () => state.background && state.details.length === 0;
  const started = yield* Clock.currentTimeMillis;
  while (waiting()) {
    const outcome = yield* send;
    if (outcome !== "done" || !waiting()) {
      return outcome;
    }
    if ((yield* Clock.currentTimeMillis) - started >= timeout) {
      state.background = false;
      yield* addNote;
      return outcome;
    }
    yield* Queue.clear(state.pushed);
    if (state.details.length === 0) {
      yield* Queue.take(state.pushed).pipe(Effect.timeoutOption(Duration.millis(interval)));
    }
  }
  return "done" as const;
});
