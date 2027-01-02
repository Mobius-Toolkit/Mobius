import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { ConfigProvider, Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { CopyState } from "../src/CopyState.ts";
import { CopyTree } from "../src/CopyTree.ts";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GoSession } from "../src/GoSession.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { RecurringDirectories } from "../src/RecurringDirectories.ts";
import { Workstreams } from "../src/Workstreams.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";
const published = Ref.makeUnsafe(0);
const sent = Ref.makeUnsafe<ReadonlyArray<number>>([]);
const events = Ref.makeUnsafe<
  ReadonlyArray<{ kind: string; text: string; workstream: number; link: string }>
>([]);

const calls: Array<string> = [];
const issueState = { labels: ["mobius:workstream"], state: "open" };
const treeAnswer = {
  added: true,
  reopened: true,
  changeId: 7,
  copyFailed: false,
  deleted: true,
  recurring: [3, 4],
};
let copied = true;
let parent: "none" | "found" | "fails" = "none";

const fakeFetch = async (url: string | URL | Request) => {
  if (new URL(String(url)).pathname.endsWith("/parent")) {
    return parent === "found"
      ? new Response(
          JSON.stringify({
            number: 7,
            repository_url: "https://api.github.com/repos/acme/shop",
            labels: [{ name: "mobius:workstream" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      : new Response("{}", {
          status: parent === "fails" ? 500 : 404,
          headers: { "content-type": "application/json" },
        });
  }
  return new Response(
    JSON.stringify({
      number: 12,
      title: "Loyalty",
      body: "Brief\nmore",
      state: issueState.state,
      created_at: "2026-01-02T03:04:05Z",
      labels: issueState.labels.map((name) => ({ name })),
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};

const repository: Repository = {
  fullName: shop,
  owner: "acme",
  name: "shop",
  defaultBranch: "main",
  cloneUrl: "",
  appId: 1,
  appSlug: "mobius",
  octokit: new Octokit({ request: { fetch: fakeFetch } }),
  token: () => Effect.succeed(""),
  readToken: () => Effect.succeed(""),
};

const services = Workstreams.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({ repository: () => Effect.succeed(repository) }),
    Layer.mock(CopyState)({
      isCopied: () => Effect.succeed(copied),
      breakCopy: () =>
        Effect.sync(() => {
          calls.push("break");
        }),
    }),
    Layer.mock(CopyTree)({
      add: (_name, image, copy) =>
        Effect.sync(() => {
          calls.push(`tree add ${image.number} ${image.title} ${image.labels.join()} ${copy}`);
          return { added: treeAnswer.added, copyFailed: treeAnswer.copyFailed };
        }),
      reopen: () =>
        Effect.succeed({
          reopened: treeAnswer.reopened,
          changeId: treeAnswer.changeId,
          copyFailed: treeAnswer.copyFailed,
        }),
      remove: () =>
        Effect.succeed({ deleted: treeAnswer.deleted, recurring: treeAnswer.recurring }),
      copySubtree: (_workstreamRepository, workstream, _rootRepository, root) =>
        Effect.sync(() => {
          calls.push(`copy ${workstream} ${root}`);
        }),
    }),
    Layer.mock(RecurringDirectories)({
      remove: (ids) =>
        Effect.sync(() => {
          calls.push(`dirs ${ids.join()}`);
        }),
    }),
    Layer.mock(GoSocket)({
      publishWorkstreams: Effect.sync(() => {
        calls.push("publish");
      }).pipe(Effect.andThen(Ref.update(published, (count) => count + 1))),
      sendOutgoing: (_name, id) => Ref.update(sent, (all) => [...all, id]),
      stopWorkstream: (_name, number) =>
        Effect.sync(() => {
          calls.push(`stop ${number}`);
        }),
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
  calls.length = 0;
  issueState.labels = ["mobius:workstream"];
  issueState.state = "open";
  Object.assign(treeAnswer, {
    added: true,
    reopened: true,
    changeId: 7,
    copyFailed: false,
    deleted: true,
    recurring: [3, 4],
  });
  copied = true;
  parent = "none";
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

describe("Workstreams.add", () => {
  it.effect("adds the row with the issue, publishes, and adds a creation event", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;
      yield* TestClock.setTime(Date.UTC(2026, 0, 2, 3, 4, 5));

      yield* workstreams.add(shop, 12, "alice");

      assert.deepStrictEqual(calls, ["tree add 12 Loyalty mobius:workstream true", "publish"]);
      assert.deepStrictEqual(yield* Ref.get(events), [
        {
          kind: "creation",
          text: '2026-01-02 03:04 UTC creation of Workstream #12 "Loyalty" by @alice:\n\n> Brief\n> more',
          workstream: 12,
          link: '#12 "Loyalty"',
        },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds no second creation event for a known row, and one when none exists", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;
      const sql = yield* SqlClient.SqlClient;
      treeAnswer.added = false;
      copied = false;

      yield* workstreams.add(shop, 12, "alice");
      assert.strictEqual((yield* Ref.get(events)).length, 1);
      assert.strictEqual(yield* Ref.get(published), 0);

      yield* sql`INSERT INTO lead_events (repository, workstream, kind, payload, time)
        VALUES (${shop}, 12, 'creation', 'x', '2026-01-01T00:00:00Z')`;
      yield* workstreams.add(shop, 12, "alice");
      assert.strictEqual((yield* Ref.get(events)).length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("breaks the copy when the tree read failed", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;
      treeAnswer.added = false;
      treeAnswer.copyFailed = true;

      yield* workstreams.add(shop, 12, "alice");

      assert.deepStrictEqual(calls.slice(-1), ["break"]);
      assert.strictEqual(yield* Ref.get(published), 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("copies the subtree into the Workstream above for an issue with no label", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;
      issueState.labels = [];
      parent = "found";
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO workstreams (repository, number, state, title, body)
        VALUES (${shop}, 7, 'open', 'Above', '')`;

      yield* workstreams.add(shop, 12, "alice");

      assert.deepStrictEqual(calls, ["copy 7 12", "publish"]);
      assert.deepStrictEqual(yield* Ref.get(events), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("does nothing for a closed issue", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;
      issueState.state = "closed";

      yield* workstreams.add(shop, 12, "alice");

      assert.deepStrictEqual(calls, []);
    }).pipe(Effect.provide(services)),
  );
});

describe("Workstreams.reopen", () => {
  it.effect("sends the state change, publishes, and adds a reopen event", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;

      yield* workstreams.reopen(shop, 12, "alice");

      assert.deepStrictEqual(yield* Ref.get(sent), [7]);
      assert.strictEqual(yield* Ref.get(published), 1);
      assert.deepStrictEqual(
        (yield* Ref.get(events)).map((event) => [event.kind, event.workstream]),
        [["reopen", 12]],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("changes nothing for an open row, and breaks the copy after a failed read", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;
      treeAnswer.reopened = false;
      treeAnswer.copyFailed = true;

      yield* workstreams.reopen(shop, 12, "alice");

      assert.deepStrictEqual(calls, ["break"]);
      assert.deepStrictEqual(yield* Ref.get(events), []);
      assert.deepStrictEqual(yield* Ref.get(sent), []);
    }).pipe(Effect.provide(services)),
  );
});

describe("Workstreams.remove", () => {
  it.effect("removes the directories, copies the subtree above, and stops the work", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;

      yield* workstreams.remove(shop, 12);

      assert.deepStrictEqual(calls, ["dirs 3,4", "publish", "stop 12"]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stops the work when the copy above fails, and when no row was deleted", () =>
    Effect.gen(function* () {
      yield* reset;
      const workstreams = yield* Workstreams;
      parent = "fails";
      yield* workstreams.remove(shop, 12);
      assert.deepStrictEqual(calls.slice(-1), ["stop 12"]);

      calls.length = 0;
      treeAnswer.deleted = false;
      yield* workstreams.remove(shop, 12);
      assert.deepStrictEqual(calls, ["stop 12"]);
    }).pipe(Effect.provide(services)),
  );
});
