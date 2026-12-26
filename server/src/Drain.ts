import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";

export class Drain extends Context.Service<
  Drain,
  {
    readonly track: (role: string) => Effect.Effect<boolean, DatabaseError>;
    readonly tryTrack: (role: string) => Effect.Effect<boolean, DatabaseError>;
    readonly untrack: Effect.Effect<void, DatabaseError>;
  }
>()("mobius/server/Drain") {
  static readonly layer = Layer.effect(
    Drain,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const Row = Schema.Struct({ id: Schema.String });
      const Session = Schema.Struct({ id: Schema.String, role: Schema.String });

      // The insert checks the flag in the same statement, so a Go write of the flag cannot come between them.
      const insertUnlessSealed = SqlSchema.findAll({
        Request: Session,
        Result: Row,
        execute: (session) => sql`
          INSERT INTO drain_sessions (id, role)
          SELECT ${session.id}, ${session.role}
          WHERE NOT EXISTS (SELECT 1 FROM drain_state WHERE sealed = 1)
          RETURNING id`,
      });

      const insertUnlessDraining = SqlSchema.findAll({
        Request: Session,
        Result: Row,
        execute: (session) => sql`
          INSERT INTO drain_sessions (id, role)
          SELECT ${session.id}, ${session.role}
          WHERE NOT EXISTS (SELECT 1 FROM drain_state WHERE draining = 1)
          RETURNING id`,
      });

      const deleteCounted = SqlSchema.void({
        Request: Schema.Void,
        execute: () => sql`
          DELETE FROM drain_sessions
          WHERE id = (SELECT d.id FROM drain_sessions d WHERE d.uncounted = 0 ORDER BY d.id LIMIT 1)`,
      });

      const add = (insert: typeof insertUnlessSealed, role: string) =>
        Effect.gen(function* () {
          const id = yield* Effect.sync(() => crypto.randomUUID());
          const rows = yield* insert({ id, role });
          return rows.length > 0;
        }).pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

      const track = Effect.fn("Drain.track")((role: string) => add(insertUnlessSealed, role));

      const tryTrack = Effect.fn("Drain.tryTrack")((role: string) =>
        add(insertUnlessDraining, role),
      );

      const untrack = deleteCounted().pipe(
        Effect.mapError((cause) => new DatabaseError({ cause })),
      );

      return Drain.of({ track, tryTrack, untrack });
    }),
  );
}
