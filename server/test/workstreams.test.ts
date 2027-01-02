import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { GoSession } from "../src/GoSession.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { Workstreams } from "../src/Workstreams.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";
const published = Ref.makeUnsafe(0);
const sent = Ref.makeUnsafe<ReadonlyArray<number>>([]);
const events = Ref.makeUnsafe<
  ReadonlyArray<{ kind: string; text: string; workstream: number; link: string }>
>([]);

const services = Workstreams.layer.pipe(
  Layer.provide([
    Layer.mock(GoSocket)({
      publishWorkstreams: Ref.update(published, (count) => count + 1),
      sendOutgoing: (_name, id) => Ref.update(sent, (all) => [...all, id]),
    }),
    Layer.mock(GoSession)({
      leadEvent: (event) =>
        Ref.update(events, (all) => [
          ...all,
          {
            kind: event.kind,
            text: event.text,
            workstream: event.workstream,
            link: event.links.map((link) => link.text).join(),
          },
        ]),
    }),
    ConfigProvider.layer(ConfigProvider.fromUnknown({ MOBIUS_UI_URL: "https://ui.test" })),
  ]),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM outgoing_changes`;
  yield* sql`DELETE FROM workstreams`;
  yield* sql`INSERT INTO workstreams (repository, number, state, title, body)
    VALUES (${shop}, 12, 'open', 'Loyalty', 'Old')`;
  yield* Ref.set(published, 0);
  yield* Ref.set(sent, []);
  yield* Ref.set(events, []);
});

const changes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    id: number;
    field: string;
  }>`SELECT id, field FROM outgoing_changes ORDER BY id`;
});

const row = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    title: string;
    body: string;
    autopilot: number;
    autoMerge: number;
    evergreen: number;
    maintenance: number;
    skills: number;
  }>`SELECT title, body, autopilot, auto_merge AS autoMerge, evergreen, maintenance, skills
     FROM workstreams WHERE number = 12`;
  return rows[0];
});

describe("Workstreams.setBrief", () => {
  it.effect("writes the Brief with no chat link, adds a body change and sends it", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;

      const id = yield* workstreams.setBrief(
        shop,
        12,
        "New text\n\n[Open the Lead chat in Mobius](https://ui.test/workstreams/acme/shop/12)\n",
      );

      assert.strictEqual((yield* row)?.body, "New text");
      assert.deepStrictEqual(
        (yield* changes).map((change) => [change.id, change.field]),
        [[id, "body"]],
      );
      assert.deepStrictEqual(yield* Ref.get(sent), [id]);
      assert.strictEqual(yield* Ref.get(published), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("changes nothing for a Workstream that is not open", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE workstreams SET state = 'closed'`;

      const id = yield* workstreams.setBrief(shop, 12, "New");

      assert.strictEqual(id, 0);
      assert.strictEqual((yield* row)?.body, "Old");
      assert.strictEqual((yield* changes).length, 0);
      assert.strictEqual(yield* Ref.get(published), 0);
    }).pipe(Effect.provide(services)),
  );
});

describe("Workstreams.changeBrief", () => {
  it.effect("adds a brief_change event with the quoted Brief", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;

      yield* workstreams.changeBrief(shop, 12, "alice", "Line one\nLine two");

      const [event] = yield* Ref.get(events);
      assert.strictEqual(event?.kind, "brief_change");
      assert.strictEqual(event?.workstream, 12);
      assert.strictEqual(event?.link, '#12 "Loyalty"');
      assert.match(
        event?.text ?? "",
        /^\d{4}-\d\d-\d\d \d\d:\d\d UTC change of the Brief of Workstream #12 "Loyalty" by @alice:\n\n> Line one\n> Line two$/,
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds no event for a Workstream that is not open", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE workstreams SET state = 'closed'`;

      yield* workstreams.changeBrief(shop, 12, "alice", "New");

      assert.strictEqual((yield* Ref.get(events)).length, 0);
    }).pipe(Effect.provide(services)),
  );
});

describe("Workstreams.setTitle", () => {
  it.effect("writes the title and sends a title change", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;

      yield* workstreams.setTitle(shop, 12, "Renamed");

      assert.strictEqual((yield* row)?.title, "Renamed");
      assert.deepStrictEqual(
        (yield* changes).map((change) => change.field),
        ["title"],
      );
      assert.strictEqual((yield* Ref.get(sent)).length, 1);
      assert.strictEqual(yield* Ref.get(published), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds no change for a Workstream with no row", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;

      yield* workstreams.setTitle(shop, 99, "Renamed");

      assert.strictEqual((yield* changes).length, 0);
      assert.strictEqual(yield* Ref.get(published), 0);
    }).pipe(Effect.provide(services)),
  );
});

describe("Workstreams.changeLevel", () => {
  it.effect("sets the level, sends both label changes and adds an event", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;

      yield* workstreams.changeLevel(shop, 12, "Loyalty", "start_and_merge", "the Owner");

      const found = yield* row;
      assert.deepStrictEqual([found?.autopilot, found?.autoMerge], [1, 1]);
      assert.deepStrictEqual(
        (yield* changes).map((change) => change.field),
        ["autopilot", "auto_merge"],
      );
      assert.strictEqual((yield* Ref.get(sent)).length, 2);
      assert.strictEqual(yield* Ref.get(published), 1);
      const [event] = yield* Ref.get(events);
      assert.strictEqual(event?.kind, "autopilot");
      assert.match(
        event?.text ?? "",
        / Autopilot of Workstream #12 "Loyalty" is "Start and merge", by the Owner\.$/,
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds no event when the level stays the same", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;

      yield* workstreams.changeLevel(shop, 12, "Loyalty", "off", "@alice");

      assert.strictEqual((yield* changes).length, 2);
      assert.strictEqual(yield* Ref.get(published), 1);
      assert.strictEqual((yield* Ref.get(events)).length, 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("changes nothing for a Workstream with no row", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;

      yield* workstreams.changeLevel(shop, 99, "Gone", "start", "@alice");

      assert.strictEqual((yield* changes).length, 0);
      assert.strictEqual(yield* Ref.get(published), 0);
      assert.strictEqual((yield* Ref.get(events)).length, 0);
    }).pipe(Effect.provide(services)),
  );
});

describe("Workstreams.setLevel", () => {
  it.effect("tells if the level changed and adds no event", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;

      const first = yield* workstreams.setLevel(shop, 12, "merge");
      const second = yield* workstreams.setLevel(shop, 12, "merge");
      const missing = yield* workstreams.setLevel(shop, 99, "merge");

      assert.deepStrictEqual(first, { found: true, changed: true });
      assert.deepStrictEqual(second, { found: true, changed: false });
      assert.deepStrictEqual(missing, { found: false, changed: false });
      assert.strictEqual((yield* Ref.get(events)).length, 0);
    }).pipe(Effect.provide(services)),
  );
});

describe("the setting changes", () => {
  it.effect("sets evergreen and skills with one label change each", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;

      yield* workstreams.setEvergreen(shop, 12, true);
      yield* workstreams.setSkills(shop, 12, true);

      const found = yield* row;
      assert.deepStrictEqual([found?.evergreen, found?.skills], [1, 1]);
      assert.deepStrictEqual(
        (yield* changes).map((change) => change.field),
        ["evergreen", "skills"],
      );
      assert.strictEqual((yield* Ref.get(sent)).length, 2);
      assert.strictEqual(yield* Ref.get(published), 2);
    }).pipe(Effect.provide(services)),
  );

  it.effect("makes a Maintenance Workstream evergreen", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;

      yield* workstreams.setMaintenance(shop, 12, true);

      const found = yield* row;
      assert.deepStrictEqual([found?.maintenance, found?.evergreen], [1, 1]);
      assert.deepStrictEqual(
        (yield* changes).map((change) => change.field),
        ["maintenance", "evergreen"],
      );
      assert.strictEqual((yield* Ref.get(sent)).length, 2);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps evergreen when the maintenance setting goes off", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE workstreams SET maintenance = 1, evergreen = 1`;

      yield* workstreams.setMaintenance(shop, 12, false);

      const found = yield* row;
      assert.deepStrictEqual([found?.maintenance, found?.evergreen], [0, 1]);
      assert.deepStrictEqual(
        (yield* changes).map((change) => change.field),
        ["maintenance"],
      );
    }).pipe(Effect.provide(services)),
  );
});
