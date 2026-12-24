import { Clock, Context, Duration, Effect, Layer, Option } from "effect";
import { Activity } from "./acp/Activity.ts";
import type { DatabaseError } from "./api/DatabaseError.ts";
import type { PromptWatch } from "./api/Sessions.ts";
import { TranscriptWriter } from "./TranscriptWriter.ts";

type Watch = typeof PromptWatch.Type;

export interface Turn {
  readonly watch: Watch;
  readonly activity: Activity;
  readonly steering: boolean;
  // steer gives true when the agent put the text into the running turn.
  readonly steer: (text: string) => Effect.Effect<boolean>;
  readonly cancel: Effect.Effect<void>;
}

const warn = (message: string, session: number) => (error: DatabaseError) =>
  Effect.logWarning(message).pipe(
    Effect.annotateLogs({ session: String(session), error: String(error.cause) }),
  );

// An open tool call holds the cancel until the background timeout after the last activity, because a cancel can
// end a command that still runs.
const openCallWait = (turn: Turn, idle: number) => {
  const { retries, hangTimeout, backgroundTimeout } = turn.watch;
  if (retries > 0 || !turn.activity.hasOpenCalls || idle >= backgroundTimeout) {
    return 0;
  }
  return Math.min(hangTimeout, backgroundTimeout - idle);
};

export class Hangs extends Context.Service<
  Hangs,
  {
    // guard runs prompt and watches its turn. It gives none after the cancel of a turn that had no activity for the hang
    // timeout, and stops prompt then.
    readonly guard: <A, E, R>(
      turn: Turn,
      prompt: Effect.Effect<A, E, R>,
    ) => Effect.Effect<Option.Option<A>, E, R>;
    // touch records the activity of the turn that the session runs, or does nothing when no turn watches the session.
    readonly touch: (session: string) => Effect.Effect<void>;
  }
>()("mobius/server/Hangs") {
  static readonly make = Effect.gen(function* () {
    const transcript = yield* TranscriptWriter;
    const turns = new Map<string, Activity>();

    const watch = Effect.fn("Hangs.watch")(function* (turn: Turn) {
      const { session, retries, hangTimeout, backgroundTimeout } = turn.watch;
      let notedActivity = -1;
      let firstCheck: number | undefined;
      let lastCheck: number | undefined;

      // A check goes out only in a turn that is no retry, and only when the agent had activity after the last check.
      // It goes out for at most the background timeout after the first check of the current hour.
      const check = Effect.fn("Hangs.check")(function* (now: number) {
        const activity = turn.activity.last;
        if (retries > 0 || (lastCheck !== undefined && activity <= lastCheck)) {
          return false;
        }
        if (lastCheck === undefined || activity - lastCheck >= hangTimeout) {
          firstCheck = now;
        }
        if (firstCheck !== undefined && now - firstCheck >= backgroundTimeout) {
          return false;
        }
        lastCheck = now;
        const rows = yield* transcript
          .check(session, turn.watch.checkNote, turn.watch.checkText)
          .pipe(
            Effect.as(true),
            Effect.catchTag("DatabaseError", (error) =>
              warn(
                "The check rows of the session were not added",
                session,
              )(error).pipe(Effect.as(false)),
            ),
          );
        return rows && (yield* turn.steer(turn.watch.checkText));
      });

      let wait = hangTimeout;
      while (true) {
        yield* Effect.sleep(Duration.millis(wait));
        const now = yield* Clock.currentTimeMillis;
        const activity = turn.activity.last;
        const idle = now - activity;
        if (idle < hangTimeout) {
          wait = hangTimeout - idle;
          continue;
        }
        if (turn.steering) {
          if (yield* check(now)) {
            wait = hangTimeout;
            continue;
          }
        } else {
          const open = openCallWait(turn, idle);
          if (open > 0) {
            if (activity > notedActivity) {
              notedActivity = activity;
              yield* transcript
                .note(session, turn.watch.openCallNote)
                .pipe(
                  Effect.catchTag(
                    "DatabaseError",
                    warn("The note of the open tool call was not added", session),
                  ),
                );
            }
            wait = open;
            continue;
          }
        }
        yield* turn.cancel;
        return;
      }
    });

    const guard = Effect.fn("Hangs.guard")(function* <A, E, R>(
      turn: Turn,
      prompt: Effect.Effect<A, E, R>,
    ) {
      const key = String(turn.watch.session);
      turns.set(key, turn.activity);
      turn.activity.begin(yield* Clock.currentTimeMillis);
      return yield* Effect.raceFirst(
        prompt.pipe(Effect.map(Option.some)),
        watch(turn).pipe(Effect.as(Option.none<A>())),
      ).pipe(Effect.ensuring(Effect.sync(() => turns.delete(key))));
    });

    const touch = Effect.fn("Hangs.touch")(function* (session: string) {
      const activity = turns.get(session);
      if (activity !== undefined) {
        activity.touch(yield* Clock.currentTimeMillis);
      }
    });

    return Hangs.of({ guard, touch });
  });

  static readonly layer = Layer.effect(Hangs, Hangs.make);
}
