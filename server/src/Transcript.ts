import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { TranscriptPage } from "./api/Agents.ts";
import { lineOf, Row } from "./transcript/Line.ts";

const pageSize = 100;

export class Transcript extends Context.Service<
  Transcript,
  {
    // The page has the lines with an id below before, or the newest lines when before is 0. The oldest line is first.
    page(session: number, before: number): Effect.Effect<typeof TranscriptPage.Type, DatabaseError>;
  }
>()("mobius/server/Transcript") {
  static readonly layer = Layer.effect(
    Transcript,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const listRows = SqlSchema.findAll({
        Request: Schema.Struct({ session: Schema.Int, before: Schema.Int, limit: Schema.Int }),
        Result: Row,
        execute: ({ session, before, limit }) => sql`
          SELECT id, session, time, kind, json FROM transcript
          WHERE session = ${session} AND (${before} = 0 OR id < ${before})
          ORDER BY id DESC LIMIT ${limit}`,
      });

      const firstPrompt = SqlSchema.findOne({
        Request: Schema.Int,
        Result: Schema.Struct({ id: Schema.NullOr(Schema.Int) }),
        execute: (session) => sql`
          SELECT MIN(id) AS id FROM transcript WHERE session = ${session} AND kind = 'prompt'`,
      });

      const page = Effect.fn("Transcript.page")(
        function* (session: number, before: number) {
          // One more row than the page tells if older rows exist.
          const found = yield* listRows({ session, before, limit: pageSize + 1 });
          const rows = found.slice(0, pageSize).toReversed();
          const first = yield* firstPrompt(session);
          const lines = yield* Effect.forEach(rows, (row) => lineOf(row, row.id === first.id));
          return { lines, older: found.length > pageSize };
        },
        Effect.mapError((cause) => new DatabaseError({ cause })),
      );

      return Transcript.of({ page });
    }),
  );
}
