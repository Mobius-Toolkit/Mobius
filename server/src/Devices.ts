import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { DeviceLogin } from "./api/Devices.ts";

const DeviceRow = Schema.Struct({
  id: Schema.Int,
  userAgent: Schema.String,
  createdAt: Schema.String,
});

export class Devices extends Context.Service<
  Devices,
  {
    list: Effect.Effect<ReadonlyArray<typeof DeviceLogin.Type>, DatabaseError>;
    remove(id: number): Effect.Effect<void, DatabaseError>;
  }
>()("mobius/server/Devices") {
  static readonly layer = Layer.effect(
    Devices,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const listLogins = SqlSchema.findAll({
        Request: Schema.Void,
        Result: DeviceRow,
        execute: () => sql`
          SELECT id, user_agent AS userAgent, created_at AS createdAt
          FROM device_logins
          ORDER BY id DESC`,
      });

      const deleteLogin = SqlSchema.void({
        Request: Schema.Int,
        execute: (id) => sql`DELETE FROM device_logins WHERE id = ${id}`,
      });

      const list = listLogins().pipe(
        Effect.mapError((cause) => new DatabaseError({ cause })),
        Effect.withSpan("Devices.list"),
      );

      const remove = Effect.fn("Devices.remove")(function* (id: number) {
        yield* deleteLogin(id).pipe(Effect.mapError((cause) => new DatabaseError({ cause })));
      });

      return Devices.of({ list, remove });
    }),
  );
}
