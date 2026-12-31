import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GoSession } from "../src/GoSession.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { WorkstreamCreate } from "../src/WorkstreamCreate.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";
const published = Ref.makeUnsafe(0);
const events = Ref.makeUnsafe<
  ReadonlyArray<{
    kind: string;
    text: string;
    workstream: number;
    issue: number;
    links: ReadonlyArray<{ kind: string; number: number }>;
  }>
>([]);

interface ListedIssue {
  readonly id: number;
  readonly number: number;
  readonly body: string;
  readonly user: { readonly login: string };
}

const fake = {
  listed: [] as Array<ListedIssue>,
  created: [] as Array<{ title: string; body: string; labels: ReadonlyArray<string> }>,
  failure: undefined as number | undefined,
};

const jsonResponse = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fakeFetch = async (_url: string | URL | Request, init?: RequestInit) => {
  if (init?.method === "POST") {
    const body: { title: string; body: string; labels: ReadonlyArray<string> } = JSON.parse(
      String(init.body),
    );
    if (fake.failure !== undefined) {
      return jsonResponse({ message: "Validation Failed" }, fake.failure);
    }
    fake.created.push(body);
    return jsonResponse({ id: 5000 + fake.created.length, number: 13 }, 201);
  }
  return jsonResponse(fake.listed);
};

const repository: Repository = {
  fullName: shop,
  owner: "acme",
  name: "shop",
  defaultBranch: "main",
  cloneUrl: "",
  appId: 1,
  appSlug: "mobius",
  octokit: new Octokit({ baseUrl: "http://github.test", request: { fetch: fakeFetch } }),
  token: () => Effect.succeed(""),
  readToken: () => Effect.succeed(""),
};

const services = WorkstreamCreate.layer.pipe(
  Layer.provide([
    Layer.mock(GoSocket)({ publishWorkstreams: Ref.update(published, (count) => count + 1) }),
    Layer.mock(GitHub)({ repository: () => Effect.succeed(repository) }),
    Layer.mock(GoSession)({
      leadEvent: (event) =>
        Ref.update(events, (all) => [
          ...all,
          {
            kind: event.kind,
            text: event.text,
            workstream: event.workstream,
            issue: event.issue,
            links: event.links.map((link) => ({ kind: link.kind, number: link.number })),
          },
        ]),
    }),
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
  for (const table of ["outgoing_changes", "lead_events", "pending_actions", "workstreams"]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  yield* sql`INSERT INTO workstreams (id, repository, number, state, title)
    VALUES (1, ${shop}, 12, 'open', 'Loyalty')`;
  yield* Ref.set(published, 0);
  yield* Ref.set(events, []);
  fake.listed = [];
  fake.created = [];
  fake.failure = undefined;
});

const add = (action: number) =>
  Effect.gen(function* () {
    return yield* (yield* WorkstreamCreate).add({
      repository: shop,
      title: "Garden",
      brief: "Plants",
      evergreen: false,
      maintenance: true,
      skills: false,
      action,
    });
  });

const send = (workstream: number, change: number) =>
  Effect.gen(function* () {
    return yield* (yield* WorkstreamCreate).send({ repository: shop, workstream, change });
  });

const addAction = (role: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO pending_actions (id, organization, repository, workstream, issue, role, tool, arguments, state, time)
      VALUES (9, 'acme', ${shop}, 12, 0, ${role}, 'create_workstream', '{}', 'approved', '2026-10-04T10:00:00Z')`;
  });

describe("add", () => {
  it.effect("adds the row with no number and its create change", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;

      const { workstream, change } = yield* add(0);

      const [row] = yield* sql<{
        number: number | null;
        title: string;
        body: string;
        evergreen: number;
        maintenance: number;
        skills: number;
        creator: number | null;
      }>`SELECT number, title, body, evergreen, maintenance, skills, creator_workstream AS creator
        FROM workstreams WHERE id = ${workstream}`;
      const [created] = yield* sql<{ field: string; workstream: number; status: string }>`
        SELECT field, workstream, status FROM outgoing_changes WHERE id = ${change}`;
      assert.deepStrictEqual(row, {
        number: null,
        title: "Garden",
        body: "Plants",
        evergreen: 1,
        maintenance: 1,
        skills: 0,
        creator: null,
      });
      assert.deepStrictEqual(created, { field: "create", workstream, status: "pending" });
      assert.strictEqual(yield* Ref.get(published), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives the same row to a second add of the approved action", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addAction("lead");

      const first = yield* add(9);
      const second = yield* add(9);

      const [row] = yield* sql<{ creator: number | null }>`
        SELECT creator_workstream AS creator FROM workstreams WHERE id = ${first.workstream}`;
      const [action] = yield* sql<{ created: number | null }>`
        SELECT created_workstream AS created FROM pending_actions WHERE id = 9`;
      const [count] = yield* sql<{ count: number }>`SELECT count(*) AS count FROM workstreams`;
      assert.deepStrictEqual(second, first);
      assert.strictEqual(row?.creator, 12);
      assert.strictEqual(action?.created, first.workstream);
      assert.strictEqual(count?.count, 2);
    }).pipe(Effect.provide(services)),
  );
});

describe("send", () => {
  it.effect(
    "creates the issue, writes the number and the changes, and adds one creation event",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        const { workstream, change } = yield* add(0);

        const answer = yield* send(workstream, change);
        yield* sql`INSERT INTO lead_events (repository, workstream, kind, payload, time, issue_repository, issue)
          VALUES (${shop}, 13, 'creation', 'x', '2026-10-04T10:00:00Z', '', 0)`;
        const again = yield* send(workstream, change);

        const [row] = yield* sql<{
          number: number;
        }>`SELECT number FROM workstreams WHERE id = ${workstream}`;
        const fields = yield* sql<{ field: string }>`
        SELECT field FROM outgoing_changes WHERE number = 13 ORDER BY id`;
        const all = yield* Ref.get(events);
        assert.deepStrictEqual(answer, { status: "ready", number: 13, filled: true });
        assert.deepStrictEqual(again, { status: "ready", number: 13, filled: false });
        assert.deepStrictEqual(fake.created, [
          { title: "Garden", body: `Plants\n\n<!-- mobius:write ${change} -->`, labels: [] },
        ]);
        assert.strictEqual(row?.number, 13);
        assert.deepStrictEqual(
          fields.map((f) => f.field),
          ["workstream", "evergreen", "maintenance", "body"],
        );
        assert.strictEqual(all.length, 1);
        assert.strictEqual(all[0]?.kind, "creation");
        assert.strictEqual(all[0]?.workstream, 13);
        assert.strictEqual(all[0]?.issue, 0);
        assert.deepStrictEqual(all[0]?.links, [{ kind: "workstream", number: 13 }]);
        assert.match(
          all[0]?.text ?? "",
          / creation of Workstream #13 "Garden" by @mobius\[bot\]:\n\n> Plants$/,
        );
      }).pipe(Effect.provide(services)),
  );

  it.effect("finds the issue of the App that has the marker, and creates none", () =>
    Effect.gen(function* () {
      yield* reset;
      const { workstream, change } = yield* add(0);
      fake.listed = [
        {
          id: 7,
          number: 61,
          body: `Plants\n\n<!-- mobius:write ${change} -->`,
          user: { login: "Mobius[bot]" },
        },
      ];

      const answer = yield* send(workstream, change);

      assert.deepStrictEqual(answer, { status: "ready", number: 61, filled: true });
      assert.deepStrictEqual(fake.created, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the change pending after a failure that a repeat can fix", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const { workstream, change } = yield* add(0);
      fake.failure = 500;

      const answer = yield* send(workstream, change);

      const [row] = yield* sql<{
        number: number | null;
      }>`SELECT number FROM workstreams WHERE id = ${workstream}`;
      assert.deepStrictEqual(answer, { status: "waiting", number: 0, filled: false });
      assert.isNull(row?.number);
    }).pipe(Effect.provide(services)),
  );

  it.effect("tells that GitHub refused the create, and keeps the row", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const { workstream, change } = yield* add(0);
      fake.failure = 422;

      const answer = yield* send(workstream, change);

      const [row] = yield* sql<{ id: number }>`SELECT id FROM workstreams WHERE id = ${workstream}`;
      assert.deepStrictEqual(answer, { status: "refused", number: 0, filled: false });
      assert.strictEqual(row?.id, workstream);
    }).pipe(Effect.provide(services)),
  );

  it.effect("tells that the row is gone", () =>
    Effect.gen(function* () {
      yield* reset;

      const answer = yield* send(999, 1);

      assert.deepStrictEqual(answer, { status: "gone", number: 0, filled: false });
    }).pipe(Effect.provide(services)),
  );
});

describe("drop", () => {
  it.effect("refuses the change, deletes the row and clears the action", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addAction("coordinator");
      const { workstream, change } = yield* add(9);
      yield* sql`UPDATE pending_actions SET awaits_number = 1 WHERE id = 9`;

      yield* (yield* WorkstreamCreate).drop({ workstream, change });

      const rows = yield* sql<{ id: number }>`SELECT id FROM workstreams WHERE id = ${workstream}`;
      const [refused] = yield* sql<{
        status: string;
      }>`SELECT status FROM outgoing_changes WHERE id = ${change}`;
      const [action] = yield* sql<{ created: number | null; awaits: number }>`
        SELECT created_workstream AS created, awaits_number AS awaits FROM pending_actions WHERE id = 9`;
      assert.deepStrictEqual(rows, []);
      assert.strictEqual(refused?.status, "refused");
      assert.deepStrictEqual(action, { created: null, awaits: 0 });
    }).pipe(Effect.provide(services)),
  );
});
