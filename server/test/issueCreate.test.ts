import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import type { AddToCreate } from "../src/api/IssueCreate.ts";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GoSession } from "../src/GoSession.ts";
import { GoSocket, GoSocketError } from "../src/GoSocket.ts";
import { IssueCreate } from "../src/IssueCreate.ts";
import { Slots } from "../src/Slots.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";
const published = Ref.makeUnsafe(0);
const pausesPublished = Ref.makeUnsafe(0);
const woken = Ref.makeUnsafe(0);
const events = Ref.makeUnsafe<ReadonlyArray<{ kind: string; text: string; issue: number }>>([]);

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
  failEvent: false,
};

const jsonResponse = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
  if (init?.method === "POST") {
    const body: { title: string; body: string; labels: ReadonlyArray<string> } = JSON.parse(
      String(init.body),
    );
    if (fake.failure !== undefined) {
      return jsonResponse({ message: "Validation Failed" }, fake.failure);
    }
    fake.created.push(body);
    return jsonResponse({ id: 5000 + fake.created.length, number: 100 + fake.created.length }, 201);
  }
  void url;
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

const services = IssueCreate.layer.pipe(
  Layer.provide([
    Layer.mock(GoSocket)({
      publishWorkstreams: Ref.update(published, (count) => count + 1),
      publishPauses: Ref.update(pausesPublished, (count) => count + 1),
    }),
    Layer.mock(GitHub)({ repository: () => Effect.succeed(repository) }),
    Layer.mock(Slots)({ wake: Ref.update(woken, (count) => count + 1) }),
    Layer.mock(GoSession)({
      leadEvent: (event) =>
        fake.failEvent
          ? Effect.fail(new GoSocketError({ message: "down" }))
          : Ref.update(events, (all) => [
              ...all,
              { kind: event.kind, text: event.text, issue: event.issue },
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
  for (const table of [
    "outgoing_changes",
    "blockers",
    "issues",
    "workstreams",
    "ci_breaks",
    "init_failures",
    "lead_events",
    "issue_bindings",
  ]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  yield* sql`INSERT INTO workstreams (id, repository, number, state, title)
    VALUES (1, ${shop}, 12, 'open', 'Loyalty')`;
  yield* Ref.set(published, 0);
  yield* Ref.set(pausesPublished, 0);
  yield* Ref.set(woken, 0);
  yield* Ref.set(events, []);
  fake.listed = [];
  fake.created = [];
  fake.failure = undefined;
  fake.failEvent = false;
});

const request = (change: Partial<typeof AddToCreate.Type>): typeof AddToCreate.Type => ({
  repository: shop,
  author: "mobius[bot]",
  workstreamRepository: shop,
  workstream: 12,
  title: "Add points",
  body: "Body",
  mark: "",
  blockers: [],
  labels: [],
  curator: false,
  start: false,
  ...change,
});

const copied = (number: number, labels: ReadonlyArray<string>) => ({
  repository: shop,
  number,
  title: `Issue ${number}`,
  body: "Copied body",
  state: "open",
  author: "mallory",
  githubId: 1000 + number,
  labels,
});

describe("addToCreate", () => {
  it.effect("adds the row, the copied parent and blocker, and the three changes in order", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;

      const added = yield* (yield* IssueCreate).addToCreate(
        request({
          mark: "mark",
          labels: ["mobius:project", "mobius:evergreen"],
          setting: { harness: "claude", model: "opus", effort: "" },
          parent: { id: 0, issue: copied(30, ["mobius:project", "a"]) },
          blockers: [{ id: 0, issue: copied(31, ["mobius:triage"]) }],
        }),
      );

      const [row] = yield* sql<{
        number: number | null;
        author: string;
        workstream: number;
        parent: number;
        kind: string;
        evergreen: number;
        triage: number;
        start_requested_at: string | null;
        start_requested_by: string;
        metadata: string;
      }>`SELECT * FROM issues WHERE id = ${added.issueId}`;
      const [parent] = yield* sql<{
        id: number;
        kind: string;
        workstream: number;
        metadata: string;
      }>`
        SELECT id, kind, workstream, metadata FROM issues WHERE number = 30`;
      const [blocker] = yield* sql<{ id: number; triage: number; workstream: number | null }>`
        SELECT id, triage, workstream FROM issues WHERE number = 31`;
      const links = yield* sql<{ issue: number; blocker: number }>`SELECT * FROM blockers`;
      const changes = yield* sql<{
        id: number;
        field: string;
        text: string | null;
        status: string;
      }>`
        SELECT id, field, text, status FROM outgoing_changes ORDER BY id`;
      assert.strictEqual(row?.number, null);
      assert.strictEqual(row?.author, "mobius[bot]");
      assert.strictEqual(row?.workstream, 1);
      assert.strictEqual(row?.parent, parent?.id);
      assert.strictEqual(row?.kind, "project");
      assert.strictEqual(row?.evergreen, 1);
      assert.strictEqual(row?.triage, 0);
      assert.strictEqual(row?.start_requested_at, null);
      assert.strictEqual(row?.start_requested_by, "");
      assert.deepStrictEqual(JSON.parse(row?.metadata ?? ""), {
        github: { id: 0, labels: ["mobius:project", "mobius:evergreen"] },
        mobius: { implementer: { harness: "claude", model: "opus" } },
      });
      assert.strictEqual(parent?.kind, "project");
      assert.strictEqual(parent?.workstream, 1);
      assert.deepStrictEqual(JSON.parse(parent?.metadata ?? ""), {
        github: { id: 1030, labels: ["a", "mobius:project"] },
      });
      assert.strictEqual(blocker?.triage, 1);
      assert.strictEqual(blocker?.workstream, null);
      assert.deepStrictEqual(links, [{ issue: added.issueId, blocker: blocker?.id }]);
      assert.deepStrictEqual(
        changes.map(({ field, text, status }) => ({ field, text, status })),
        [
          { field: "create", text: "mark", status: "pending" },
          { field: "parent", text: null, status: "pending" },
          { field: "blockers", text: null, status: "pending" },
        ],
      );
      assert.strictEqual(changes[0]?.id, added.createId);
      assert.strictEqual(yield* Ref.get(published), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("links an existing parent and blocker by id, and sets the curator triage state", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, kind)
        VALUES (40, ${shop}, 40, 'Parent', '', 'open', 'x', 'project'),
               (41, ${shop}, 41, 'Blocker', '', 'open', 'x', 'task')`;

      const added = yield* (yield* IssueCreate).addToCreate(
        request({ parent: { id: 40 }, blockers: [{ id: 41 }], curator: true }),
      );

      const [row] = yield* sql<{ parent: number; triage: number; metadata: string }>`
        SELECT parent, triage, metadata FROM issues WHERE id = ${added.issueId}`;
      const links = yield* sql<{ issue: number; blocker: number }>`SELECT * FROM blockers`;
      assert.strictEqual(row?.parent, 40);
      assert.strictEqual(row?.triage, 1);
      assert.deepStrictEqual(JSON.parse(row?.metadata ?? ""), {
        github: { id: 0, labels: [] },
        mobius: { curator: true },
      });
      assert.deepStrictEqual(links, [{ issue: added.issueId, blocker: 41 }]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("stores the row in the record and the Start of a record issue", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO ci_breaks (id, repository, workflow_id, workflow_name, run_id, run_url, run_attempt, started_at)
        VALUES (7, ${shop}, 1, 'CI', 2, 'u', 1, '2026-10-04T10:00:00Z')`;
      yield* sql`INSERT INTO init_failures (id, repository, task_issue, session, commit_sha, result, output, created_at)
        VALUES (8, ${shop}, 1, 1, 'abc', 'fail', '', '2026-10-04T10:00:00Z')`;

      const first = yield* (yield* IssueCreate).addToCreate(
        request({ start: true, record: { kind: "ci_break", id: 7 } }),
      );
      const second = yield* (yield* IssueCreate).addToCreate(
        request({ start: true, record: { kind: "init_failure", id: 8 } }),
      );

      const [row] = yield* sql<{
        start_requested_at: string | null;
        start_requested_by: string;
        metadata: string;
      }>`SELECT start_requested_at, start_requested_by, metadata FROM issues WHERE id = ${first.issueId}`;
      const [breakRow] = yield* sql<{
        issue_row: number;
      }>`SELECT issue_row FROM ci_breaks WHERE id = 7`;
      const [initRow] = yield* sql<{
        issue_row: number;
      }>`SELECT issue_row FROM init_failures WHERE id = 8`;
      assert.strictEqual(row?.start_requested_by, "record");
      assert.notStrictEqual(row?.start_requested_at, null);
      assert.deepStrictEqual(JSON.parse(row?.metadata ?? ""), {
        github: { id: 0, labels: [] },
        mobius: { record: true },
      });
      assert.strictEqual(breakRow?.issue_row, first.issueId);
      assert.strictEqual(initRow?.issue_row, second.issueId);
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds no row and publishes nothing when the Workstream has no row", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;

      const result = yield* (yield* IssueCreate)
        .addToCreate(request({ workstream: 99 }))
        .pipe(Effect.flip);

      const issues = yield* sql<{ id: number }>`SELECT id FROM issues`;
      assert.strictEqual(result._tag, "DatabaseError");
      assert.strictEqual(issues.length, 0);
      assert.strictEqual(yield* Ref.get(published), 0);
    }).pipe(Effect.provide(services)),
  );
});

const marker = (change: number) => `<!-- mobius:write ${change} -->`;

const addRow = (sql: SqlClient.SqlClient, mobius: object | undefined, triage = 0) =>
  sql`INSERT INTO issues (id, repository, title, body, state, author, workstream, kind, triage, metadata)
    VALUES (1, ${shop}, 'Add points', 'Body', 'open', 'mobius[bot]', 1, 'task', ${triage},
            ${JSON.stringify({ github: { id: 0, labels: ["a"] }, ...(mobius === undefined ? {} : { mobius }) })})`.pipe(
    Effect.andThen(
      sql`INSERT INTO outgoing_changes (id, integration, repository, issue, field, status, created_at)
        VALUES (5, 'github', ${shop}, 1, 'create', 'pending', '2026-10-04T10:00:00Z'),
               (6, 'github', ${shop}, 1, 'parent', 'pending', '2026-10-04T10:00:00Z')`,
    ),
  );

const state = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{ number: number | null; metadata: string }>`
      SELECT number, metadata FROM issues WHERE id = 1`;
    const changes = yield* sql<{ id: number; status: string }>`
      SELECT id, status FROM outgoing_changes ORDER BY id`;
    return { row, changes };
  });

const send = Effect.gen(function* () {
  return yield* (yield* IssueCreate).sendCreate({
    repository: shop,
    issue: 1,
    change: 5,
    body: "Body",
  });
});

describe("sendCreate", () => {
  it.effect(
    "creates the issue with the marker and writes the number, the record and the setting",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* addRow(sql, { record: true, implementer: { harness: "claude", model: "opus" } }, 1);
        yield* sql`INSERT INTO ci_breaks (id, repository, workflow_id, workflow_name, run_id, run_url, run_attempt, started_at, issue_row)
        VALUES (7, ${shop}, 1, 'CI', 2, 'u', 1, '2026-10-04T10:00:00Z', 1)`;
        yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, kind, metadata)
        VALUES (20, ${shop}, 101, 'Copy', '', 'open', 'x', 'task', '{"github":{"id":9,"labels":[]}}'),
               (21, ${shop}, 30, 'Blocker', '', 'open', 'x', 'task', '{"github":{"id":9,"labels":[]}}')`;
        yield* sql`INSERT INTO blockers (issue, blocker) VALUES (21, 20)`;

        const answer = yield* send;

        const { row, changes } = yield* state(sql);
        const [copy] = yield* sql<{ id: number }>`SELECT id FROM issues WHERE id = 20`;
        const [blocker] = yield* sql<{ blocker: number }>`SELECT blocker FROM blockers`;
        const [recorded] = yield* sql<{ issue: number }>`SELECT issue FROM ci_breaks WHERE id = 7`;
        const [binding] = yield* sql<{
          issue: number;
          role: string;
          harness: string;
          model: string;
          effort: string;
        }>`
        SELECT issue, role, harness, model, effort FROM issue_bindings`;
        assert.deepStrictEqual(answer, { status: "sent", number: 101, record: true });
        assert.deepStrictEqual(fake.created, [
          { title: "Add points", body: `Body\n\n${marker(5)}`, labels: ["a", "mobius:triage"] },
        ]);
        assert.strictEqual(row?.number, 101);
        assert.deepStrictEqual(JSON.parse(row?.metadata ?? ""), {
          github: { id: 5001, labels: ["a"] },
        });
        assert.deepStrictEqual(changes, [
          { id: 5, status: "sent" },
          { id: 6, status: "pending" },
        ]);
        assert.isUndefined(copy);
        assert.strictEqual(blocker?.blocker, 1);
        assert.strictEqual(recorded?.issue, 101);
        assert.deepStrictEqual(binding, {
          issue: 101,
          role: "implementer",
          harness: "claude",
          model: "opus",
          effort: "",
        });
        assert.deepStrictEqual(yield* Ref.get(events), []);
        assert.strictEqual(yield* Ref.get(published), 1);
        assert.strictEqual(yield* Ref.get(pausesPublished), 1);
        assert.strictEqual(yield* Ref.get(woken), 1);
      }).pipe(Effect.provide(services)),
  );

  it.effect("finds the issue of the App that has the marker, and creates none", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addRow(sql, undefined);
      fake.listed = [
        { id: 7, number: 60, body: `Other\n\n${marker(5)}`, user: { login: "mallory" } },
        { id: 8, number: 61, body: `Body\n\n${marker(5)}`, user: { login: "Mobius[bot]" } },
      ];

      const answer = yield* send;

      const { row } = yield* state(sql);
      assert.deepStrictEqual(answer, { status: "sent", number: 61, record: false });
      assert.deepStrictEqual(fake.created, []);
      assert.strictEqual(row?.number, 61);
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds the issue_created event one time after a failed send", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addRow(sql, { awaits_number: true, curator: true });
      fake.failEvent = true;

      const failed = yield* send.pipe(Effect.flip);
      const afterFailure = yield* state(sql);
      fake.failEvent = false;
      const again = yield* send;
      const third = yield* send;

      assert.strictEqual(failed._tag, "GoSocketError");
      assert.strictEqual(afterFailure.row?.number, 101);
      assert.strictEqual(afterFailure.changes[0]?.status, "pending");
      assert.deepStrictEqual(JSON.parse(afterFailure.row?.metadata ?? "").mobius, {
        awaits_number: true,
        curator: true,
      });
      assert.deepStrictEqual(again, { status: "sent", number: 101, record: false });
      assert.deepStrictEqual(third, { status: "sent", number: 101, record: false });
      assert.deepStrictEqual(yield* Ref.get(events), [
        {
          kind: "issue_created",
          text: 'Mobius created acme/shop#101 "Add points" of a create_issue call of the Curator.',
          issue: 101,
        },
      ]);
      const { row, changes } = yield* state(sql);
      assert.isUndefined(JSON.parse(row?.metadata ?? "").mobius);
      assert.strictEqual(changes[0]?.status, "sent");
      assert.strictEqual(fake.created.length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds no event when the event exists after a crash before the clear", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addRow(sql, undefined);
      yield* sql`UPDATE issues SET number = 55,
        metadata = '{"github":{"id":1,"labels":[]},"mobius":{"awaits_number":true}}' WHERE id = 1`;
      yield* sql`INSERT INTO lead_events (repository, workstream, kind, payload, time, issue, issue_repository)
        VALUES (${shop}, 12, 'issue_created', 'text', '2026-10-04T10:00:00Z', 55, ${shop})`;

      yield* send;

      const { row, changes } = yield* state(sql);
      assert.deepStrictEqual(yield* Ref.get(events), []);
      assert.isUndefined(JSON.parse(row?.metadata ?? "").mobius);
      assert.strictEqual(changes[0]?.status, "sent");
    }).pipe(Effect.provide(services)),
  );

  it.effect("drops the row and tells the Lead when GitHub refuses the create", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addRow(sql, undefined);
      fake.failure = 422;

      const answer = yield* send;

      const rows = yield* sql<{ id: number }>`SELECT id FROM issues WHERE id = 1`;
      const changes = yield* sql<{ id: number; status: string }>`
        SELECT id, status FROM outgoing_changes ORDER BY id`;
      const [event] = yield* Ref.get(events);
      assert.deepStrictEqual(answer, { status: "dropped", number: 0, record: false });
      assert.strictEqual(rows.length, 0);
      assert.deepStrictEqual(changes, [
        { id: 5, status: "refused" },
        { id: 6, status: "refused" },
      ]);
      assert.strictEqual(event?.kind, "issue_create_refused");
      assert.include(event?.text ?? "", 'GitHub refused the create of the issue "Add points": ');
      assert.include(event?.text ?? "", "Validation Failed");
      assert.include(event?.text ?? "", "Create it again with create_issue.");
      assert.strictEqual(yield* Ref.get(published), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "adds the refusal event one time and does not call GitHub again after a failed send",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* addRow(sql, undefined);
        fake.failure = 422;
        fake.failEvent = true;

        const failed = yield* send.pipe(Effect.flip);
        const kept = yield* state(sql);
        fake.failure = undefined;
        fake.failEvent = false;
        const again = yield* send;
        const rows = yield* sql<{ id: number }>`SELECT id FROM issues WHERE id = 1`;

        assert.strictEqual(failed._tag, "GoSocketError");
        assert.strictEqual(kept.changes[0]?.status, "pending");
        assert.strictEqual(again.status, "dropped");
        assert.deepStrictEqual(fake.created, []);
        assert.strictEqual(rows.length, 0);
        assert.deepStrictEqual(
          (yield* Ref.get(events)).map(({ kind }) => kind),
          ["issue_create_refused"],
        );
      }).pipe(Effect.provide(services)),
  );

  it.effect("clears the row of a record and adds no event when GitHub refuses the create", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addRow(sql, { record: true });
      yield* sql`INSERT INTO ci_breaks (id, repository, workflow_id, workflow_name, run_id, run_url, run_attempt, started_at, issue_row)
        VALUES (7, ${shop}, 1, 'CI', 2, 'u', 1, '2026-10-04T10:00:00Z', 1)`;
      fake.failure = 404;

      const answer = yield* send;

      const [recorded] = yield* sql<{ issue_row: number | null }>`
        SELECT issue_row FROM ci_breaks WHERE id = 7`;
      assert.strictEqual(answer.status, "dropped");
      assert.strictEqual(recorded?.issue_row, null);
      assert.deepStrictEqual(yield* Ref.get(events), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the change pending when GitHub fails with a server error", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* addRow(sql, { awaits_number: true });
      fake.failure = 500;

      const answer = yield* send;

      const { row, changes } = yield* state(sql);
      assert.deepStrictEqual(answer, { status: "waiting", number: 0, record: false });
      assert.strictEqual(row?.number, null);
      assert.deepStrictEqual(changes, [
        { id: 5, status: "pending" },
        { id: 6, status: "pending" },
      ]);
      assert.deepStrictEqual(yield* Ref.get(events), []);
      assert.strictEqual(yield* Ref.get(published), 0);
    }).pipe(Effect.provide(services)),
  );
});
