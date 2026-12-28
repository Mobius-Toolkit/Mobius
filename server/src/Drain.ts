import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";

const heldPrefix = "session:";

export class Drain extends Context.Service<
  Drain,
  {
    // A row of a session that Bun holds has an id with the prefix "session:". The start of the process removes these rows,
    // because the holds that would release them are gone.
    readonly track: (role: string, bunHeld?: boolean) => Effect.Effect<boolean, DatabaseError>;
    readonly tryTrack: (role: string, bunHeld?: boolean) => Effect.Effect<boolean, DatabaseError>;
    readonly untrack: (id: string, uncounted: boolean) => Effect.Effect<void, DatabaseError>;
    // uncount stops the count of one counted session, and countAgain starts it. countAgain gives false after seal.
    readonly uncount: Effect.Effect<void, DatabaseError>;
    readonly countAgain: Effect.Effect<boolean, DatabaseError>;
    readonly draining: Effect.Effect<boolean, DatabaseError>;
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

      // The request row and the delete are one transaction, so a repeated request finds its row and deletes nothing.
      const recordUntrack = SqlSchema.findAll({
        Request: Row,
        Result: Row,
        execute: (request) => sql`
          INSERT OR IGNORE INTO drain_untracks (id) VALUES (${request.id}) RETURNING id`,
      });

      const deleteCounted = SqlSchema.void({
        Request: Schema.Void,
        execute: () => sql`
          DELETE FROM drain_sessions
          WHERE id = (SELECT d.id FROM drain_sessions d WHERE d.uncounted = 0 ORDER BY d.id LIMIT 1)`,
      });

      const deleteUncounted = SqlSchema.void({
        Request: Schema.Void,
        execute: () => sql`
          DELETE FROM drain_sessions
          WHERE id = (SELECT d.id FROM drain_sessions d WHERE d.uncounted = 1 ORDER BY d.id LIMIT 1)`,
      });

      const markUncounted = SqlSchema.void({
        Request: Schema.Void,
        execute: () => sql`
          UPDATE drain_sessions SET uncounted = 1
          WHERE id = (SELECT d.id FROM drain_sessions d WHERE d.uncounted = 0 ORDER BY d.id LIMIT 1)`,
      });

      // The flag check and the update are one statement, so a Go seal cannot come between them.
      const markCountedUnlessSealed = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Row,
        execute: () => sql`
          UPDATE drain_sessions SET uncounted = 0
          WHERE id = (SELECT d.id FROM drain_sessions d WHERE d.uncounted = 1 ORDER BY d.id LIMIT 1)
            AND NOT EXISTS (SELECT 1 FROM drain_state WHERE sealed = 1)
          RETURNING id`,
      });

      const readDraining = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ draining: Schema.Int }),
        execute: () => sql`SELECT draining FROM drain_state`,
      });

      const readSealedRows = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ sealed: Schema.Int }),
        execute: () => sql`SELECT sealed FROM drain_state`,
      });

      const add = Effect.fn("Drain.add")(
        function* (insert: typeof insertUnlessSealed, role: string, bunHeld: boolean) {
          const id = yield* Effect.sync(() => `${bunHeld ? heldPrefix : ""}${crypto.randomUUID()}`);
          const rows = yield* insert({ id, role });
          return rows.length > 0;
        },
        Effect.mapError((cause) => new DatabaseError({ cause })),
      );

      const track = (role: string, bunHeld = false) => add(insertUnlessSealed, role, bunHeld);

      const tryTrack = (role: string, bunHeld = false) => add(insertUnlessDraining, role, bunHeld);

      yield* sql`DELETE FROM drain_sessions WHERE id LIKE ${`${heldPrefix}%`}`.pipe(
        Effect.mapError((cause) => new DatabaseError({ cause })),
      );

      const untrack = Effect.fn("Drain.untrack")(
        (id: string, uncounted: boolean) =>
          sql.withTransaction(
            Effect.gen(function* () {
              const fresh = yield* recordUntrack({ id });
              if (fresh.length > 0) {
                yield* uncounted ? deleteUncounted() : deleteCounted();
              }
            }),
          ),
        Effect.mapError((cause) => new DatabaseError({ cause })),
      );

      const uncount = markUncounted().pipe(
        Effect.mapError((cause) => new DatabaseError({ cause })),
      );

      // A countAgain with no uncounted row counts nothing, and it gives true, as the call of a session that is counted.
      const countAgain = markCountedUnlessSealed().pipe(
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.succeed(true)
            : readSealedRows().pipe(
                Effect.map((sealed) => !sealed.some((row) => row.sealed !== 0)),
              ),
        ),
        Effect.mapError((cause) => new DatabaseError({ cause })),
      );

      const draining = readDraining().pipe(
        Effect.map((rows) => rows.some((row) => row.draining !== 0)),
        Effect.mapError((cause) => new DatabaseError({ cause })),
      );

      return Drain.of({ track, tryTrack, untrack, uncount, countAgain, draining });
    }),
  );
}
