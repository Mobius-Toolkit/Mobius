import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { type IncomingEvent, IncomingEvents } from "../src/IncomingEvents.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "owner/shop";

const database = Layer.unwrap(
  testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
).pipe(Layer.provideMerge(BunServices.layer));

const services = IncomingEvents.layer.pipe(Layer.provideMerge(database));

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe("DELETE FROM incoming_changes");
  yield* sql.unsafe("DELETE FROM own_writes");
  yield* sql.unsafe("DELETE FROM sync_cursors");
});

const labelEvent = (id: number, event: string, label: string, actor: string): IncomingEvent => ({
  id,
  event,
  actor,
  label,
  renamedTo: "",
  createdAt: "2026-01-01T00:00:00Z",
});

const cursor = { endpoint: "issues", since: "2026-01-01T00:00:00Z", etag: null };

const read = (events: ReadonlyArray<IncomingEvent>) =>
  IncomingEvents.use((incoming) =>
    incoming.readEvents({
      repository: shop,
      app: "mobius-app[bot]",
      items: [
        { number: 12, changing: true, triaging: false, hasReady: false, stateIssue: false, events },
      ],
      bodyChanges: [],
      cursor,
    }),
  );

const changesOf = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ external_id: string; field: string; status: string }>`
    SELECT external_id, field, status FROM incoming_changes ORDER BY id`;
});

describe("IncomingEvents", () => {
  it.effect("adds no second incoming change for the same events", () =>
    Effect.gen(function* () {
      yield* reset;
      const events = [
        labelEvent(7, "labeled", "mobius:autopilot", "owner"),
        labelEvent(8, "unlabeled", "mobius:evergreen", "owner"),
      ];

      yield* read(events);
      yield* read(events);

      assert.deepStrictEqual(
        (yield* changesOf).map((row) => row.external_id),
        ["7", "8"],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("puts the setting labels after the other changes", () =>
    Effect.gen(function* () {
      yield* reset;

      yield* read([
        labelEvent(1, "labeled", "mobius:autopilot", "owner"),
        labelEvent(2, "labeled", "mobius:workstream", "owner"),
      ]);

      assert.deepStrictEqual(
        (yield* changesOf).map((row) => row.field),
        ["workstream", "autopilot"],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps only the events of the flags of an issue that is not changing", () =>
    Effect.gen(function* () {
      yield* reset;
      const incoming = yield* IncomingEvents;

      yield* incoming.readEvents({
        repository: shop,
        app: "mobius-app[bot]",
        items: [
          {
            number: 12,
            changing: false,
            triaging: true,
            hasReady: false,
            stateIssue: false,
            events: [
              labelEvent(1, "labeled", "mobius:triage", "owner"),
              labelEvent(2, "labeled", "mobius:ready", "owner"),
            ],
          },
        ],
        bodyChanges: [],
        cursor,
      });

      assert.deepStrictEqual(
        (yield* changesOf).map((row) => row.field),
        ["triage"],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("marks the event of the App done and deletes the matching own write", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const incoming = yield* IncomingEvents;
      yield* incoming.addOwnWrite(shop, 12, "state_labels", "mobius:working", "labeled");

      yield* incoming.readEvents({
        repository: shop,
        app: "mobius-app[bot]",
        items: [
          {
            number: 12,
            changing: false,
            triaging: false,
            hasReady: false,
            stateIssue: true,
            events: [labelEvent(6, "labeled", "mobius:working", "mobius-app[bot]")],
          },
        ],
        bodyChanges: [],
        cursor,
      });

      assert.deepStrictEqual(
        (yield* changesOf).map((row) => row.status),
        ["done"],
      );
      assert.deepStrictEqual(yield* sql`SELECT id FROM own_writes`, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stores the cursor and the own writes of a parent and a blocker", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const incoming = yield* IncomingEvents;

      yield* read([]);
      const parent = yield* incoming.addParentOwnWrite(shop, 3, "owner/other", 9, "added");
      const blocker = yield* incoming.addBlockerOwnWrite(shop, 3, "owner/other", 4, "removed");

      assert.notStrictEqual(parent, blocker);
      assert.deepStrictEqual(
        (yield* sql<{ field: string; change: string }>`
          SELECT field, json_extract(metadata, '$.change') AS change FROM own_writes ORDER BY id`).map(
          (row) => ({ ...row }),
        ),
        [
          { field: "parent", change: "added" },
          { field: "blockers", change: "removed" },
        ],
      );
      assert.strictEqual(
        (yield* sql<{
          since: string;
        }>`SELECT since FROM sync_cursors WHERE repository = ${shop}`)[0]?.since,
        "2026-01-01T00:00:00Z",
      );
    }).pipe(Effect.provide(services)),
  );
});
