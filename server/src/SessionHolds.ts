import { Context, Effect, Layer, Option, Semaphore } from "effect";
import type { DatabaseError } from "./api/DatabaseError.ts";
import { Drain } from "./Drain.ts";
import type { GoSocketError } from "./GoSocket.ts";
import { GoSession } from "./GoSession.ts";

// How the drain counts a session: "count" counts it again, "uncount" stops the count, and "draining" stops the count
// while the drain is on.
export type CountMode = "count" | "uncount" | "draining";

export interface Hold {
  // queuedAt is the time when the session was added.
  readonly queuedAt: string;
  // ticket is the id of the slot of the session, or 0.
  readonly ticket: number;
  // tracked tells that the drain counts the session. uncounted tells that the session waits for the end of a pause and
  // the drain does not count it. They are never both true.
  readonly tracked: boolean;
  readonly uncounted: boolean;
}

export class SessionHolds extends Context.Service<
  SessionHolds,
  {
    readonly add: (session: number, queuedAt: string, tracked: boolean) => Effect.Effect<void>;
    // take stores the slot of the session. A Worker is counted in the drain from its slot.
    readonly take: (session: number, ticket: number, worker: boolean) => Effect.Effect<void>;
    readonly queuedAt: (session: number) => Effect.Effect<Option.Option<string>>;
    // count changes the count of the session in the drain, and tells the Go host. It gives false when the session must
    // count again after seal.
    readonly count: (
      session: number,
      mode: CountMode,
    ) => Effect.Effect<boolean, DatabaseError | GoSocketError>;
    // uncounted gives the sessions that wait for the end of a pause.
    readonly uncounted: Effect.Effect<ReadonlyArray<number>>;
    // remove gives the hold of the session and forgets it.
    readonly remove: (session: number) => Effect.Effect<Option.Option<Hold>>;
  }
>()("mobius/server/SessionHolds") {
  static readonly layer = Layer.effect(
    SessionHolds,
    Effect.gen(function* () {
      const drain = yield* Drain;
      const go = yield* GoSession;
      const holds = new Map<number, Hold>();
      const lock = yield* Semaphore.make(1);

      const add = Effect.fn("SessionHolds.add")(function* (
        session: number,
        queuedAt: string,
        tracked: boolean,
      ) {
        yield* Effect.sync(() =>
          holds.set(session, { queuedAt, ticket: 0, tracked, uncounted: false }),
        );
      });

      const take = Effect.fn("SessionHolds.take")(function* (
        session: number,
        ticket: number,
        worker: boolean,
      ) {
        yield* Effect.sync(() => {
          const hold = holds.get(session);
          if (hold !== undefined) {
            holds.set(session, { ...hold, ticket, tracked: hold.tracked || worker });
          }
        });
      });

      const queuedAt = Effect.fn("SessionHolds.queuedAt")(function* (session: number) {
        return yield* Effect.sync(() => Option.fromNullishOr(holds.get(session)?.queuedAt));
      });

      const setUncounted = Effect.fn("SessionHolds.setUncounted")(function* (
        session: number,
        hold: Hold,
        uncounted: boolean,
      ) {
        if (uncounted && hold.tracked) {
          yield* drain.uncount;
          holds.set(session, { ...hold, tracked: false, uncounted: true });
          yield* go.drainChanged;
        } else if (!uncounted && hold.uncounted) {
          if (!(yield* drain.countAgain)) {
            yield* go.drainChanged;
            return false;
          }
          holds.set(session, { ...hold, tracked: true, uncounted: false });
          yield* go.drainChanged;
        }
        return true;
      });

      const count = Effect.fn("SessionHolds.count")(function* (session: number, mode: CountMode) {
        return yield* lock.withPermits(1)(
          Effect.gen(function* () {
            const hold = holds.get(session);
            if (hold === undefined) {
              return true;
            }
            const uncounted = mode === "draining" ? yield* drain.draining : mode === "uncount";
            return yield* setUncounted(session, hold, uncounted);
          }),
        );
      });

      const uncounted = Effect.sync(() =>
        [...holds].filter(([, hold]) => hold.uncounted).map(([session]) => session),
      );

      const remove = Effect.fn("SessionHolds.remove")(function* (session: number) {
        return yield* lock.withPermits(1)(
          Effect.sync(() => {
            const hold = holds.get(session);
            holds.delete(session);
            return Option.fromNullishOr(hold);
          }),
        );
      });

      return SessionHolds.of({ add, take, queuedAt, count, uncounted, remove });
    }),
  );
}
