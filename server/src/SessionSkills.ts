import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { skillCall } from "./acp/SkillUse.ts";
import type { Harness } from "./api/Sessions.ts";
import { DatabaseError } from "./api/DatabaseError.ts";

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

export class SessionSkills extends Context.Service<
  SessionSkills,
  {
    // note adds a skill_uses row for the first update of a tool call of the session that uses a skill. The source of the
    // row is "mobius" for a skill that Mobius copied into the session, and "harness" for another skill.
    readonly note: (
      session: number,
      harness: typeof Harness.Type,
      dir: string,
      params: Schema.Json,
    ) => Effect.Effect<void, DatabaseError>;
    // release forgets the tool calls of the session.
    readonly release: (session: number) => Effect.Effect<void>;
  }
>()("mobius/server/SessionSkills") {
  static readonly layer = Layer.effect(
    SessionSkills,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const calls = new Map<number, Set<string>>();

      const readSession = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: Schema.Struct({
          organization: Schema.String,
          repository: Schema.String,
          role: Schema.String,
        }),
        execute: (session) =>
          sql`SELECT organization, repository, role FROM sessions WHERE id = ${session}`,
      });

      const isCopied = SqlSchema.findOneOption({
        Request: Schema.Struct({ session: Schema.Int, skill: Schema.String }),
        Result: Schema.Struct({ skill: Schema.String }),
        execute: (row) =>
          sql`SELECT skill FROM session_skills WHERE session = ${row.session} AND skill = ${row.skill} LIMIT 1`,
      });

      const addUse = SqlSchema.void({
        Request: Schema.Struct({
          session: Schema.Int,
          organization: Schema.String,
          repository: Schema.String,
          role: Schema.String,
          harness: Schema.String,
          skill: Schema.String,
          source: Schema.String,
          usedAt: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO skill_uses (session, organization, repository, role, harness, skill, source, used_at)
          VALUES (${row.session}, ${row.organization}, ${row.repository}, ${row.role}, ${row.harness}, ${row.skill},
                  ${row.source}, ${row.usedAt})`,
      });

      const note = Effect.fn("SessionSkills.note")(function* (
        session: number,
        harness: typeof Harness.Type,
        dir: string,
        params: Schema.Json,
      ) {
        const used = skillCall(harness, dir, params);
        if (Option.isNone(used) || calls.get(session)?.has(used.value.call)) {
          return;
        }
        const row = yield* database(readSession(session));
        if (Option.isNone(row)) {
          return;
        }
        const copied = yield* database(isCopied({ session, skill: used.value.skill }));
        yield* database(
          addUse({
            session,
            ...row.value,
            harness,
            skill: used.value.skill,
            source: Option.isSome(copied) ? "mobius" : "harness",
            usedAt: DateTime.formatIso(yield* DateTime.now),
          }),
        );
        const seen = calls.get(session) ?? new Set<string>();
        seen.add(used.value.call);
        calls.set(session, seen);
      });

      return SessionSkills.of({
        note,
        release: (session) => Effect.sync(() => void calls.delete(session)),
      });
    }),
  );
}
