import { Context, DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { SwitchKind, type HeldWork, type SwitchesOff } from "./api/Switches.ts";
import { GoSocket } from "./GoSocket.ts";
import { Slots } from "./Slots.ts";

type Kind = typeof SwitchKind.Type;

const switchNames = { start: "Start", merge: "Merge", repairs: "Repairs" } as const;

const HeldRow = Schema.Struct({
  kind: SwitchKind,
  repository: Schema.String,
  issue: Schema.Int,
  title: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  workstreamTitle: Schema.String,
  heldAt: Schema.String,
});

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

export class Switches extends Context.Service<
  Switches,
  {
    readonly off: Effect.Effect<typeof SwitchesOff.Type, DatabaseError>;
    readonly held: Effect.Effect<ReadonlyArray<typeof HeldWork.Type>, DatabaseError>;
    // set turns the switch on or off and gives the text of its Record. Turning it on also forgets the work that it
    // held. Turning it off again keeps the first time.
    readonly set: (kind: Kind, on: boolean) => Effect.Effect<string, DatabaseError>;
    // hold records that the switch holds the work of the issue, unless the switch is on.
    readonly hold: (
      kind: Kind,
      repository: string,
      issue: number,
    ) => Effect.Effect<void, DatabaseError>;
    // repairIssue tells if the issue is the issue of a CI break, a check timeout, an init failure or a CI failure.
    readonly repairIssue: (
      repository: string,
      issue: number,
    ) => Effect.Effect<boolean, DatabaseError>;
  }
>()("mobius/server/Switches") {
  static readonly layer = Layer.effect(
    Switches,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const goSocket = yield* GoSocket;
      const slots = yield* Slots;

      const listKinds = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ kind: Schema.String }),
        execute: () => sql`SELECT kind FROM global_pauses`,
      });

      const listHeld = SqlSchema.findAll({
        Request: Schema.Void,
        Result: HeldRow,
        execute: () => sql`
          SELECT h.kind, h.repository, h.issue, h.held_at AS heldAt, i.title,
                 w.repository AS workstreamRepository, CAST(w.number AS INTEGER) AS workstream,
                 w.title AS workstreamTitle
          FROM held_work h
          JOIN global_pauses p ON p.kind = h.kind
          JOIN issues i ON i.number = h.issue AND i.state = 'open' AND i.repository = h.repository
          JOIN workstreams w ON w.id = i.workstream AND w.state = 'open'
          ORDER BY julianday(h.held_at), h.kind, h.repository, h.issue`,
      });

      const addPause = SqlSchema.void({
        Request: Schema.Struct({ kind: SwitchKind, pausedAt: Schema.String }),
        execute: (row) => sql`
          INSERT INTO global_pauses (kind, paused_at) VALUES (${row.kind}, ${row.pausedAt})
          ON CONFLICT (kind) DO NOTHING`,
      });

      const deleteHeld = SqlSchema.void({
        Request: SwitchKind,
        execute: (kind) => sql`DELETE FROM held_work WHERE kind = ${kind}`,
      });

      const deletePause = SqlSchema.void({
        Request: SwitchKind,
        execute: (kind) => sql`DELETE FROM global_pauses WHERE kind = ${kind}`,
      });

      const addHeld = SqlSchema.findAll({
        Request: Schema.Struct({
          kind: SwitchKind,
          repository: Schema.String,
          issue: Schema.Int,
          heldAt: Schema.String,
        }),
        Result: Schema.Struct({ issue: Schema.Int }),
        execute: (row) => sql`
          INSERT INTO held_work (kind, repository, issue, held_at)
          SELECT ${row.kind}, ${row.repository}, ${row.issue}, ${row.heldAt}
          WHERE EXISTS (SELECT 1 FROM global_pauses WHERE kind = ${row.kind})
          ON CONFLICT (kind, repository, issue) DO NOTHING
          RETURNING issue`,
      });

      const isRepairIssue = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, issue: Schema.Int }),
        Result: Schema.Struct({ found: Schema.Int }),
        execute: (row) => sql`
          SELECT 1 AS found FROM ci_breaks WHERE repository = ${row.repository} AND issue = ${row.issue}
          UNION ALL
          SELECT 1 FROM check_timeouts WHERE repository = ${row.repository} AND issue = ${row.issue}
          UNION ALL
          SELECT 1 FROM init_failures WHERE repository = ${row.repository} AND issue = ${row.issue}
          UNION ALL
          SELECT 1 FROM ci_failures WHERE repository = ${row.repository} AND issue = ${row.issue}`,
      });

      const off = database(listKinds()).pipe(
        Effect.map((rows) => ({
          start: rows.some((row) => row.kind === "start"),
          merge: rows.some((row) => row.kind === "merge"),
          repairs: rows.some((row) => row.kind === "repairs"),
        })),
        Effect.withSpan("Switches.off"),
      );

      const held = database(listHeld()).pipe(Effect.withSpan("Switches.held"));

      const set = Effect.fn("Switches.set")(function* (kind: Kind, on: boolean) {
        const pausedAt = DateTime.formatIso(yield* DateTime.now);
        yield* database(
          sql.withTransaction(
            on
              ? deleteHeld(kind).pipe(Effect.andThen(deletePause(kind)))
              : addPause({ kind, pausedAt }),
          ),
        );
        yield* goSocket.publishSwitches;
        yield* slots.wake;
        if (on) {
          yield* goSocket.wakePoll;
        }
        const text = `You turned ${switchNames[kind]} ${on ? "on" : "off"}.`;
        yield* goSocket.record({ text, chats: [], links: [], allOrganizations: true });
        return text;
      });

      const hold = Effect.fn("Switches.hold")(function* (
        kind: Kind,
        repository: string,
        issue: number,
      ) {
        const heldAt = DateTime.formatIso(yield* DateTime.now);
        const added = yield* database(addHeld({ kind, repository, issue, heldAt }));
        if (added.length > 0) {
          yield* goSocket.publishSwitches;
        }
      });

      const repairIssue = Effect.fn("Switches.repairIssue")(function* (
        repository: string,
        issue: number,
      ) {
        const rows = yield* database(isRepairIssue({ repository, issue }));
        return rows.length > 0;
      });

      return Switches.of({ off, held, set, hold, repairIssue });
    }),
  );
}
