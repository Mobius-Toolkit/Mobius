import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import type { AddToCreate } from "../src/api/IssueCreate.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { IssueCreate } from "../src/IssueCreate.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";
const published = Ref.makeUnsafe(0);

const services = IssueCreate.layer.pipe(
  Layer.provide(
    Layer.mock(GoSocket)({ publishWorkstreams: Ref.update(published, (count) => count + 1) }),
  ),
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
  ]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  yield* sql`INSERT INTO workstreams (id, repository, number, state, title)
    VALUES (1, ${shop}, 12, 'open', 'Loyalty')`;
  yield* Ref.set(published, 0);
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
