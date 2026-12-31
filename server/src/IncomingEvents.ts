import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";

export const IncomingEvent = Schema.Struct({
  id: Schema.Int,
  event: Schema.String,
  actor: Schema.String,
  label: Schema.String,
  renamedTo: Schema.String,
  createdAt: Schema.String,
});
export type IncomingEvent = typeof IncomingEvent.Type;

export const EventItem = Schema.Struct({
  number: Schema.Int,
  changing: Schema.Boolean,
  triaging: Schema.Boolean,
  hasReady: Schema.Boolean,
  stateIssue: Schema.Boolean,
  events: Schema.Array(IncomingEvent),
});

export const BodyChange = Schema.Struct({
  externalId: Schema.String,
  number: Schema.Int,
  field: Schema.String,
  change: Schema.String,
  actor: Schema.String,
  metadata: Schema.String,
  status: Schema.String,
  createdAt: Schema.String,
});

export const ReadEvents = Schema.Struct({
  repository: Schema.String,
  app: Schema.String,
  items: Schema.Array(EventItem),
  bodyChanges: Schema.Array(BodyChange),
  cursor: Schema.Struct({
    endpoint: Schema.String,
    since: Schema.NullOr(Schema.String),
    etag: Schema.NullOr(Schema.String),
  }),
});

const stateLabels = ["mobius:working", "mobius:review", "mobius:needs-human", "mobius:question"];

const settingLabels: Record<string, string> = {
  autopilot: "mobius:autopilot",
  auto_merge: "mobius:auto-merge",
  evergreen: "mobius:evergreen",
  maintenance: "mobius:maintenance",
  skills: "mobius:skills",
};

const settingField = (label: string) =>
  Object.keys(settingLabels).find((field) => settingLabels[field] === label);

const labelChanges = ["labeled", "unlabeled"];

// fieldOf gives the field of the event and the metadata of its incoming change. It gives none for an event that is no
// change of a field of a Workstream, of a tree issue, of the triage or of the state labels of an issue.
export const fieldOf = (
  event: IncomingEvent,
): Option.Option<{ field: string; metadata: Record<string, string> }> => {
  if (labelChanges.includes(event.event)) {
    const label = event.label;
    if (stateLabels.includes(label)) {
      return Option.some({ field: "state_labels", metadata: { label } });
    }
    if (label === "mobius:workstream") {
      return Option.some({ field: "workstream", metadata: { label } });
    }
    if (label === "mobius:project") {
      return Option.some({ field: "kind", metadata: { label } });
    }
    if (label === "mobius:triage") {
      return Option.some({ field: "triage", metadata: { at: event.createdAt, label } });
    }
    if (label === "mobius:ready") {
      return Option.some({ field: "start", metadata: { label } });
    }
    const field = settingField(label);
    return field === undefined ? Option.none() : Option.some({ field, metadata: { label } });
  }
  if (event.event === "closed" || event.event === "reopened") {
    return Option.some({ field: "state", metadata: {} });
  }
  if (event.event === "renamed") {
    return Option.some({ field: "title", metadata: { title: event.renamedTo } });
  }
  return Option.none();
};

const rank = (event: IncomingEvent) => (settingField(event.label) === undefined ? 0 : 1);

const includes = (item: typeof EventItem.Type, event: IncomingEvent) => {
  if (item.changing) {
    return true;
  }
  const found = fieldOf(event);
  if (Option.isNone(found)) {
    return false;
  }
  const field = found.value.field;
  return (
    (item.triaging && field === "triage") ||
    (item.hasReady && field === "start") ||
    (item.stateIssue && field === "state_labels")
  );
};

const fieldsOf = (events: ReadonlyArray<IncomingEvent>) =>
  Effect.succeed(
    events.map((event) => {
      const found = fieldOf(event);
      return Option.isSome(found) ? found.value.field : null;
    }),
  );

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

export class IncomingEvents extends Context.Service<
  IncomingEvents,
  {
    // fieldsOf gives the field of each event, or null for an event that is no change of a field.
    readonly fieldsOf: (
      events: ReadonlyArray<IncomingEvent>,
    ) => Effect.Effect<ReadonlyArray<string | null>>;
    // addOwnWrite stores that the send of the field of the issue writes the change kind, so the poll finds no incoming
    // change in the event of that write. The label is "" for a write with no label. It gives the id of the row.
    readonly addOwnWrite: (
      repository: string,
      number: number,
      field: string,
      label: string,
      kind: string,
    ) => Effect.Effect<number, DatabaseError>;
    readonly addParentOwnWrite: (
      repository: string,
      number: number,
      parentRepository: string,
      parent: number,
      kind: string,
    ) => Effect.Effect<number, DatabaseError>;
    readonly addBlockerOwnWrite: (
      repository: string,
      number: number,
      blockerRepository: string,
      blocker: number,
      kind: string,
    ) => Effect.Effect<number, DatabaseError>;
    // readEvents adds an incoming change for each event of a field that the poll did not read before, adds the body
    // changes, and sets the issue cursor, in one transaction. The row keeps the id of the event, so a second read of
    // the event does nothing. An event of the Mobius App that matches an own write deletes the oldest matching own
    // write, and its row is done, so no handler applies it. The changes of the setting labels come after the other
    // changes, because a person can add a setting label before the label mobius:workstream, and the handler of the
    // setting needs the row that the add of the Workstream makes. The other changes keep their order.
    readonly readEvents: (input: typeof ReadEvents.Type) => Effect.Effect<void, DatabaseError>;
  }
>()("mobius/server/IncomingEvents") {
  static readonly layer = Layer.effect(
    IncomingEvents,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const insertOwnWrite = SqlSchema.findOne({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          field: Schema.String,
          metadata: Schema.String,
          at: Schema.String,
        }),
        Result: Schema.Struct({ id: Schema.Int }),
        execute: (row) => sql`
          INSERT INTO own_writes (integration, repository, number, field, metadata, created_at)
          VALUES ('github', ${row.repository}, ${row.number}, ${row.field}, ${row.metadata}, ${row.at})
          RETURNING id`,
      });

      const known = SqlSchema.findAll({
        Request: Schema.String,
        Result: Schema.Struct({ found: Schema.Int }),
        execute: (externalId) => sql`
          SELECT 1 AS found FROM incoming_changes WHERE integration = 'github' AND external_id = ${externalId}`,
      });

      const deleteOldestOwnWrite = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          number: Schema.Int,
          field: Schema.String,
          label: Schema.String,
          change: Schema.String,
        }),
        Result: Schema.Struct({ id: Schema.Int }),
        execute: (row) => sql`
          DELETE FROM own_writes
          WHERE id = (
            SELECT o.id FROM own_writes o
            WHERE o.repository = ${row.repository} AND o.number = ${row.number} AND o.field = ${row.field}
              AND json_extract(o.metadata, '$.label') = ${row.label}
              AND json_extract(o.metadata, '$.change') = ${row.change}
            ORDER BY o.id LIMIT 1)
          RETURNING id`,
      });

      const addIncomingChange = SqlSchema.void({
        Request: Schema.Struct({
          externalId: Schema.String,
          repository: Schema.String,
          number: Schema.Int,
          field: Schema.String,
          change: Schema.String,
          actor: Schema.String,
          metadata: Schema.String,
          status: Schema.String,
          at: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO incoming_changes (integration, external_id, repository, number, field, change, actor, metadata, status, created_at)
          VALUES ('github', ${row.externalId}, ${row.repository}, ${row.number}, ${row.field}, ${row.change}, ${row.actor}, ${row.metadata}, ${row.status}, ${row.at})
          ON CONFLICT (integration, external_id) DO NOTHING`,
      });

      const setCursor = SqlSchema.void({
        Request: Schema.Struct({
          repository: Schema.String,
          endpoint: Schema.String,
          since: Schema.NullOr(Schema.String),
          etag: Schema.NullOr(Schema.String),
        }),
        execute: (row) => sql`
          INSERT INTO sync_cursors (repository, endpoint, since, etag)
          VALUES (${row.repository}, ${row.endpoint}, ${row.since}, ${row.etag})
          ON CONFLICT (repository, endpoint) DO UPDATE SET since = excluded.since, etag = excluded.etag`,
      });

      const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

      const addWrite = Effect.fn("IncomingEvents.addWrite")(function* (
        repository: string,
        number: number,
        field: string,
        metadata: Record<string, string | number>,
      ) {
        const at = yield* now;
        const row = yield* database(
          insertOwnWrite({ repository, number, field, metadata: JSON.stringify(metadata), at }),
        );
        return row.id;
      });

      const addOwnWrite = Effect.fn("IncomingEvents.addOwnWrite")(function* (
        repository: string,
        number: number,
        field: string,
        label: string,
        kind: string,
      ) {
        return yield* addWrite(repository, number, field, { label, change: kind });
      });

      const addParentOwnWrite = Effect.fn("IncomingEvents.addParentOwnWrite")(function* (
        repository: string,
        number: number,
        parentRepository: string,
        parent: number,
        kind: string,
      ) {
        return yield* addWrite(repository, number, "parent", {
          parent_repository: parentRepository,
          parent,
          change: kind,
        });
      });

      const addBlockerOwnWrite = Effect.fn("IncomingEvents.addBlockerOwnWrite")(function* (
        repository: string,
        number: number,
        blockerRepository: string,
        blocker: number,
        kind: string,
      ) {
        return yield* addWrite(repository, number, "blockers", {
          blocker_repository: blockerRepository,
          blocker,
          change: kind,
        });
      });

      const readEvents = Effect.fn("IncomingEvents.readEvents")(function* (
        input: typeof ReadEvents.Type,
      ) {
        const at = yield* now;
        const events = input.items.flatMap((item) =>
          item.events
            .filter((event) => includes(item, event))
            .map((event) => ({ number: item.number, event })),
        );
        const ordered = events.toSorted((a, b) => rank(a.event) - rank(b.event));
        yield* database(
          sql.withTransaction(
            Effect.gen(function* () {
              for (const { number, event } of ordered) {
                const found = fieldOf(event);
                if (Option.isNone(found)) {
                  continue;
                }
                const { field, metadata } = found.value;
                const externalId = String(event.id);
                if ((yield* known(externalId)).length > 0) {
                  continue;
                }
                let status = "pending";
                if (event.actor.toLowerCase() === input.app.toLowerCase()) {
                  const own = {
                    repository: input.repository,
                    number,
                    change: event.event,
                  };
                  let removed = yield* deleteOldestOwnWrite({
                    ...own,
                    field,
                    label: metadata["label"] ?? "",
                  });
                  if (removed.length === 0) {
                    removed = yield* deleteOldestOwnWrite({ ...own, field: "bucket", label: "" });
                  }
                  if (removed.length > 0) {
                    status = "done";
                  }
                }
                yield* addIncomingChange({
                  externalId,
                  repository: input.repository,
                  number,
                  field,
                  change: event.event,
                  actor: event.actor,
                  metadata: JSON.stringify(metadata),
                  status,
                  at,
                });
              }
              for (const change of input.bodyChanges) {
                let status = change.status;
                if (change.metadata === "{}") {
                  if ((yield* known(change.externalId)).length > 0) {
                    continue;
                  }
                  if (change.actor.toLowerCase() === input.app.toLowerCase()) {
                    const removed = yield* deleteOldestOwnWrite({
                      repository: input.repository,
                      number: change.number,
                      field: "body",
                      label: "",
                      change: "edited",
                    });
                    if (removed.length > 0) {
                      status = "done";
                    }
                  }
                }
                yield* addIncomingChange({
                  externalId: change.externalId,
                  repository: input.repository,
                  number: change.number,
                  field: change.field,
                  change: change.change,
                  actor: change.actor,
                  metadata: change.metadata,
                  status,
                  at: change.createdAt,
                });
              }
              yield* setCursor({ repository: input.repository, ...input.cursor });
            }),
          ),
        );
      });

      return IncomingEvents.of({
        fieldsOf,
        addOwnWrite,
        addParentOwnWrite,
        addBlockerOwnWrite,
        readEvents,
      });
    }),
  );
}
