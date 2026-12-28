import {
  Context,
  DateTime,
  Duration,
  Effect,
  Schedule,
  FileSystem,
  Layer,
  Option,
  Schema,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { type EndSession, type FailSession, SessionEndFailed } from "./api/SessionEnd.ts";
import { Drain } from "./Drain.ts";
import { GoSocket } from "./GoSocket.ts";
import { type Hold, SessionHolds } from "./SessionHolds.ts";
import { SessionTurns } from "./SessionTurns.ts";
import { Slots } from "./Slots.ts";
import { compact } from "./transcript/Line.ts";
import { TranscriptWriter } from "./TranscriptWriter.ts";
import { TurnUsage } from "./TurnUsage.ts";

export class SessionEnd extends Context.Service<
  SessionEnd,
  {
    // end ends the row of the session, tells Go, and releases the slot and the count of the drain. The release also runs
    // when a step before it fails.
    readonly end: (
      session: number,
      request: typeof EndSession.Type,
    ) => Effect.Effect<void, DatabaseError | SessionEndFailed>;
    // fail adds the error to the Transcript and ends the session with the reason "failed".
    readonly fail: (
      session: number,
      request: typeof FailSession.Type,
    ) => Effect.Effect<void, DatabaseError | SessionEndFailed>;
  }
>()("mobius/server/SessionEnd") {
  static readonly layer = Layer.effect(
    SessionEnd,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const usage = yield* TurnUsage;
      const transcript = yield* TranscriptWriter;
      const slots = yield* Slots;
      const drain = yield* Drain;
      const holds = yield* SessionHolds;
      const turns = yield* SessionTurns;
      const goSocket = yield* GoSocket;

      const readWait = SqlSchema.findAll({
        Request: Schema.Int,
        Result: Schema.Struct({ queueWait: Schema.NullOr(Schema.String) }),
        execute: (session) =>
          sql`SELECT queue_wait AS queueWait FROM sessions WHERE id = ${session}`,
      });

      const endRow = SqlSchema.void({
        Request: Schema.Struct({
          session: Schema.Int,
          endedAt: Schema.String,
          reason: Schema.String,
        }),
        execute: (row) => sql`
          UPDATE sessions
          SET ended_at = ${row.endedAt}, end_reason = ${row.reason}, queue_reason = NULL, queue_wait = NULL
          WHERE id = ${row.session}`,
      });

      const release = Effect.fn("SessionEnd.release")(
        function* (hold: Hold, untrackId: string) {
          if (hold.ticket > 0) {
            yield* slots.release(hold.ticket);
          }
          if (hold.tracked || hold.uncounted) {
            yield* drain.untrack(untrackId, hold.uncounted);
          }
        },
        // The untrack id makes a repeat end no second count.
        Effect.retry({ times: 5, schedule: Schedule.spaced(Duration.seconds(1)) }),
        Effect.catchTag("DatabaseError", (error) =>
          Effect.logError("The release of the count of a session in the drain failed").pipe(
            Effect.annotateLogs({ error: String(error.cause) }),
          ),
        ),
      );

      const end = Effect.fn("SessionEnd.end")(function* (
        session: number,
        request: typeof EndSession.Type,
      ) {
        const hold = yield* holds.remove(session);
        if (!request.keep) {
          yield* turns.release(session);
        }
        yield* Effect.gen(function* () {
          yield* usage
            .end({ session, subject: request.subject, keep: request.keep })
            .pipe(
              Effect.catchTag("DatabaseError", (error) =>
                Effect.logWarning("The usage of the session is lost").pipe(
                  Effect.annotateLogs({ session, error: String(error.cause) }),
                ),
              ),
            );
          if (request.scratch !== "") {
            yield* fs
              .remove(request.scratch, { recursive: true, force: true })
              .pipe(Effect.mapError((cause) => new SessionEndFailed({ error: String(cause) })));
          }
          const waits = yield* readWait(session).pipe(
            Effect.mapError((cause) => new DatabaseError({ cause })),
          );
          const waited = waits.some((row) => row.queueWait === "paused");
          const endedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
          yield* endRow({ session, endedAt, reason: request.reason }).pipe(
            Effect.mapError((cause) => new DatabaseError({ cause })),
          );
          // The kept Harness process stays open unless the hook ran its keep step, so a failed hook fails the end.
          yield* goSocket
            .sessionEnded({ session, waited })
            .pipe(
              Effect.catchTag("GoSocketError", (error) =>
                request.keep
                  ? Effect.fail(new SessionEndFailed({ error: error.message }))
                  : Effect.logWarning("The Go server did not finish the end of the session").pipe(
                      Effect.annotateLogs({ session, error: error.message }),
                    ),
              ),
            );
        }).pipe(
          Effect.ensuring(
            Option.match(hold, {
              onNone: () => Effect.void,
              onSome: (held) => release(held, request.untrackId),
            }),
          ),
        );
      });

      const fail = Effect.fn("SessionEnd.fail")(function* (
        session: number,
        request: typeof FailSession.Type,
      ) {
        yield* transcript
          .add(session, "error", compact({ message: request.error }), false)
          .pipe(
            Effect.catchTag("DatabaseError", (error) =>
              Effect.logWarning("The error row of the session is lost").pipe(
                Effect.annotateLogs({ session, error: String(error.cause) }),
              ),
            ),
          );
        yield* end(session, { ...request, reason: "failed" });
      });

      return SessionEnd.of({ end, fail });
    }),
  );
}
