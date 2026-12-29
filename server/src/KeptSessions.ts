import { Context, DateTime, Duration, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { AcpRunner } from "./AcpRunner.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { KeepSession } from "./api/Kept.ts";
import { GoSession } from "./GoSession.ts";
import { McpHost } from "./McpHost.ts";
import { TurnUsage } from "./TurnUsage.ts";

// The time that Mobius keeps the Harness session of an Implementer round open for the next round of the task. The prompt
// cache of the Harness stays valid in that time.
const keepTime = Duration.minutes(60);

const levelRole = "role";

interface Kept {
  readonly row: number;
  readonly session: string;
  readonly key: string;
  readonly binding: string;
  readonly level: string;
  readonly state: string;
  readonly keptAt: DateTime.Utc;
}

const endsAt = (kept: Kept) => DateTime.addDuration(kept.keptAt, keepTime);

const isOver = (kept: Kept, now: DateTime.Utc) =>
  DateTime.toEpochMillis(now) - DateTime.toEpochMillis(kept.keptAt) >= Duration.toMillis(keepTime);

// A kept session holds no Worker slot, because the sessions row of its round is ended. The table kept_sessions holds the
// task, the row and the end time of each kept session for the Go host.
export class KeptSessions extends Context.Service<
  KeptSessions,
  {
    // keep keeps the session for the next round of the task, and closes the earlier kept session of the task.
    readonly keep: (request: typeof KeepSession.Type) => Effect.Effect<void, DatabaseError>;
    // take removes the kept session of the task. It closes the session and gives none when the keep time ended, the
    // Harness process ended, or the binding is not binding.
    readonly take: (
      task: number,
      binding: string,
      now: DateTime.Utc,
    ) => Effect.Effect<
      Option.Option<{
        readonly row: number;
        readonly session: string;
        readonly key: string;
        readonly state: string;
      }>,
      DatabaseError
    >;
    readonly close: (task: number) => Effect.Effect<void, DatabaseError>;
    // binding gives the binding of the kept session of the task when it follows the Role.
    readonly binding: (task: number) => Effect.Effect<Option.Option<string>>;
    // closeStale closes each kept session that follows the Role and whose binding is not in bindings.
    readonly closeStale: (bindings: ReadonlyArray<string>) => Effect.Effect<void, DatabaseError>;
    readonly closeAll: Effect.Effect<void, DatabaseError>;
    // expire closes each kept session whose keep time ended or whose Harness process ended.
    readonly expire: (now: DateTime.Utc) => Effect.Effect<void, DatabaseError>;
  }
>()("mobius/server/KeptSessions") {
  static readonly layer = Layer.effect(
    KeptSessions,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const runner = yield* AcpRunner;
      const mcp = yield* McpHost;
      const usage = yield* TurnUsage;
      const go = yield* GoSession;
      const kept = new Map<number, Kept>();

      const store = SqlSchema.void({
        Request: Schema.Struct({
          task: Schema.Int,
          row: Schema.Int,
          session: Schema.String,
          keptUntil: Schema.String,
        }),
        execute: (request) => sql`
          INSERT OR REPLACE INTO kept_sessions (task_id, session, acp_session, kept_until)
          VALUES (${request.task}, ${request.row}, ${request.session}, ${request.keptUntil})`,
      });

      const remove = SqlSchema.void({
        Request: Schema.Struct({ row: Schema.Int }),
        execute: (request) => sql`DELETE FROM kept_sessions WHERE session = ${request.row}`,
      });

      // A restart of the Bun server program ends each Harness process, so no kept session survives it.
      yield* sql`DELETE FROM kept_sessions`.pipe(
        Effect.mapError((cause) => new DatabaseError({ cause })),
      );

      const publish = (row: number) =>
        go
          .publishNode(row)
          .pipe(
            Effect.catchTag("GoSocketError", (error) =>
              Effect.logWarning("The Go server did not publish the row of a kept session").pipe(
                Effect.annotateLogs({ session: row, error: error.message }),
              ),
            ),
          );

      // forget removes the table row of the kept session and tells the clients.
      const forget = Effect.fn("KeptSessions.forget")(function* (entry: Kept) {
        yield* remove({ row: entry.row }).pipe(
          Effect.mapError((cause) => new DatabaseError({ cause })),
        );
        yield* publish(entry.row);
      });

      // closeSession closes a kept session that is not in kept, and its MCP key.
      const closeSession = Effect.fn("KeptSessions.closeSession")(function* (entry: Kept) {
        yield* runner.close(entry.session);
        yield* mcp.closeKey(entry.key);
        yield* usage.forget(entry.row);
        yield* forget(entry);
      });

      const pop = (task: number) =>
        Effect.sync(() => {
          const entry = kept.get(task);
          kept.delete(task);
          return Option.fromNullishOr(entry);
        });

      const keep = Effect.fn("KeptSessions.keep")(function* (request: typeof KeepSession.Type) {
        const entry: Kept = {
          row: request.row,
          session: request.session,
          key: request.key,
          binding: request.binding,
          level: request.level,
          state: request.state,
          keptAt: request.now,
        };
        // A failed keep closes the session, so Bun owns the session after each answer of this route.
        yield* store({
          task: request.task,
          row: entry.row,
          session: entry.session,
          keptUntil: DateTime.formatIso(endsAt(entry)),
        }).pipe(
          Effect.mapError((cause) => new DatabaseError({ cause })),
          Effect.tapError(() => closeSession(entry).pipe(Effect.ignore)),
        );
        const old = kept.get(request.task);
        kept.set(request.task, entry);
        yield* publish(entry.row);
        if (old !== undefined) {
          yield* closeSession(old);
        }
      });

      return KeptSessions.of({
        keep,
        take: Effect.fn("KeptSessions.take")(function* (
          task: number,
          binding: string,
          now: DateTime.Utc,
        ) {
          const found = yield* pop(task);
          if (Option.isNone(found)) {
            return Option.none();
          }
          const entry = found.value;
          if (
            isOver(entry, now) ||
            !(yield* runner.alive(entry.session)) ||
            entry.binding !== binding
          ) {
            yield* closeSession(entry);
            return Option.none();
          }
          yield* forget(entry);
          return Option.some({
            row: entry.row,
            session: entry.session,
            key: entry.key,
            state: entry.state,
          });
        }),
        close: Effect.fn("KeptSessions.close")(function* (task: number) {
          const found = yield* pop(task);
          if (Option.isSome(found)) {
            yield* closeSession(found.value);
          }
        }),
        binding: (task) =>
          Effect.sync(() => {
            const entry = kept.get(task);
            return entry?.level === levelRole ? Option.some(entry.binding) : Option.none();
          }),
        closeStale: Effect.fn("KeptSessions.closeStale")(function* (
          bindings: ReadonlyArray<string>,
        ) {
          const stale = [...kept].filter(
            ([, entry]) => entry.level === levelRole && !bindings.includes(entry.binding),
          );
          for (const [task, entry] of stale) {
            kept.delete(task);
            yield* closeSession(entry);
          }
        }),
        closeAll: Effect.gen(function* () {
          const all = [...kept.values()];
          kept.clear();
          for (const entry of all) {
            yield* closeSession(entry);
          }
        }).pipe(Effect.withSpan("KeptSessions.closeAll")),
        expire: Effect.fn("KeptSessions.expire")(function* (now: DateTime.Utc) {
          for (const [task, entry] of kept) {
            if (isOver(entry, now) || !(yield* runner.alive(entry.session))) {
              kept.delete(task);
              yield* closeSession(entry);
            }
          }
        }),
      });
    }),
  );
}
