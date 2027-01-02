import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import type { DatabaseError } from "../src/api/DatabaseError.ts";
import type { WorkstreamConflict } from "../src/api/WorkstreamRoutes.ts";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { IssueBindings } from "../src/IssueBindings.ts";
import { WorkstreamClose, type CopiedTask } from "../src/WorkstreamClose.ts";
import { WorkstreamRoutes } from "../src/WorkstreamRoutes.ts";
import { Workstreams } from "../src/Workstreams.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";
const calls = Ref.makeUnsafe<ReadonlyArray<string>>([]);
const closing = Ref.makeUnsafe<ReadonlyArray<{ repository: string; number: number }>>([]);

const task = (fields: Partial<CopiedTask>): CopiedTask => ({
  pullRequest: false,
  repository: shop,
  number: 0,
  title: "",
  url: "",
  open: true,
  bucket: false,
  project: false,
  ...fields,
});

const tasks: ReadonlyArray<CopiedTask> = [
  task({ number: 41, bucket: true }),
  task({ number: 50, open: false }),
  task({ number: 51 }),
  task({ number: 52, project: true }),
  task({ number: 53 }),
];

const repository = { fullName: shop } as Repository;

const refusal = <A>(effect: Effect.Effect<A, DatabaseError | WorkstreamConflict>) =>
  Effect.flip(effect).pipe(
    Effect.map((error) => (error._tag === "WorkstreamConflict" ? error.error : "database error")),
  );

const note = (text: string) => Ref.update(calls, (all) => [...all, text]);

const routes = WorkstreamRoutes.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({
      repository: (name) =>
        name === shop
          ? Effect.succeed(repository)
          : Effect.die("The repository of the test is unknown."),
    }),
    Layer.mock(GoSocket)({
      setLevel: (name, number, title, level) => note(`level ${name} ${number} ${title} ${level}`),
    }),
    Layer.mock(IssueBindings)({
      next: (role) =>
        Effect.succeed({
          harness: "claude-code",
          model: role,
          effort: "",
          level: role === "lead" ? "workstream" : "role",
        }),
    }),
    Layer.mock(Workstreams)({
      setEvergreen: (name, number, on) => note(`evergreen ${name} ${number} ${on}`),
    }),
    Layer.mock(WorkstreamClose)({
      closing: Ref.get(closing),
      copiedTasks: () => Effect.succeed(tasks),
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
  yield* sql`DELETE FROM inbox_items`;
  yield* sql`DELETE FROM tasks`;
  yield* sql`DELETE FROM issues`;
  yield* sql`DELETE FROM workstream_mcp_servers`;
  yield* sql`DELETE FROM mcp_servers`;
  yield* sql`DELETE FROM workstreams`;
  yield* Ref.set(calls, []);
  yield* Ref.set(closing, []);
});

describe("the Workstream routes", () => {
  it.effect("list the open Workstreams by repository and the newest first with their flags", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* reset;
      yield* sql`INSERT INTO workstreams (repository, number, title, body, autopilot, evergreen, state, finished_at) VALUES
        ('o/a', 1, 'Loyalty plans', 'Ship the plans.', 1, 0, 'open', '2026-10-04T11:00:00Z'),
        ('o/a', 2, 'Seasonal prices', '', 0, 0, 'open', NULL),
        ('o/a', 3, 'Early renewals', '', 0, 1, 'open', NULL),
        ('o/a', 4, 'Closed plans', '', 0, 0, 'closed', NULL),
        ('o/a', 5, 'Reported design', 'Finish the design.', 0, 0, 'open', '2026-10-04T12:00:00Z')`;
      yield* sql`INSERT INTO issues (repository, number, title, body, state, author, workstream) VALUES
        ('o/a', 11, 'Plan model', '', 'closed', 'owner', (SELECT id FROM workstreams WHERE number = 1))`;
      yield* sql`INSERT INTO tasks (repository, workstream_repository, issue, workstream, state, dispatched_at) VALUES
        ('o/a', 'o/a', 21, 2, 'ready_for_review', '2026-10-04T10:00:00Z'),
        ('o/a', 'o/a', 31, 3, 'approval', '2026-10-04T10:00:00Z'),
        ('o/a', 'o/a', 32, 3, 'ended', '2026-10-04T10:00:00Z')`;

      const list = yield* (yield* WorkstreamRoutes).list;

      assert.deepStrictEqual(
        list.map((row) => [
          row.number,
          row.title,
          row.brief,
          row.autopilot,
          row.evergreen,
          row.allTasksClosed,
          row.reportedFinished,
          row.readyToMerge,
        ]),
        [
          [5, "Reported design", "Finish the design.", "off", false, false, true, false],
          [3, "Early renewals", "", "off", true, false, false, false],
          [2, "Seasonal prices", "", "off", false, false, false, true],
          [1, "Loyalty plans", "Ship the plans.", "start", false, true, false, false],
        ],
      );
    }).pipe(Effect.provide(routes)),
  );

  it.effect("count the open todos of each Workstream and leave out the closing Workstream", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* reset;
      yield* sql`INSERT INTO workstreams (repository, number, title, body, autopilot, evergreen, state) VALUES
        ('o/a', 1, 'Loyalty plans', '', 0, 0, 'open'),
        ('o/a', 2, 'Seasonal prices', '', 0, 0, 'open'),
        ('o/a', 3, 'Closing plans', '', 0, 0, 'open')`;
      yield* sql`INSERT INTO inbox_items (kind, organization, repository, workstream_repository, workstream, issue, title, text, link, time, dismissed_at) VALUES
        ('todo', 'o', 'o/a', 'o/a', 1, 11, 'OPEN_ONE', '', '', '2026-10-04T10:00:00Z', NULL),
        ('todo', 'o', 'o/a', 'o/a', 1, 12, 'OPEN_TWO', '', '', '2026-10-04T10:01:00Z', NULL),
        ('todo', 'o', 'o/a', 'o/a', 1, 13, 'DISMISSED_ONE', '', '', '2026-10-04T10:02:00Z', '2026-10-04T10:03:00Z'),
        ('question', 'o', 'o/a', 'o/a', 1, 14, 'Question', '', '', '2026-10-04T10:04:00Z', NULL),
        ('todo', 'o', 'o/a', 'o/a', 2, 21, 'OTHER_WORKSTREAM', '', '', '2026-10-04T10:05:00Z', NULL)`;
      yield* Ref.set(closing, [{ repository: "o/a", number: 3 }]);

      const list = yield* (yield* WorkstreamRoutes).list;

      assert.deepStrictEqual(
        list.map((row) => [row.number, row.openTodos]),
        [
          [2, 1],
          [1, 2],
        ],
      );
    }).pipe(Effect.provide(routes)),
  );

  it.effect("list no Workstream with no row", () =>
    Effect.gen(function* () {
      yield* reset;
      assert.deepStrictEqual(yield* (yield* WorkstreamRoutes).list, []);
    }).pipe(Effect.provide(routes)),
  );

  it.effect("list the open Workstreams that have no number, the newest first", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* reset;
      yield* sql`INSERT INTO workstreams (id, repository, number, title, body, autopilot, evergreen, state) VALUES
        (1, 'o/a', NULL, 'Hourly backup', '', 0, 0, 'open'),
        (2, 'o/a', 7, 'Loyalty plans', '', 0, 0, 'open'),
        (3, 'o/b', NULL, 'Upkeep', '', 0, 1, 'open'),
        (4, 'o/a', NULL, 'Dropped plans', '', 0, 0, 'closed')`;

      assert.deepStrictEqual(yield* (yield* WorkstreamRoutes).waiting, [
        { id: 3, repository: "o/b", title: "Upkeep", evergreen: true },
        { id: 1, repository: "o/a", title: "Hourly backup", evergreen: false },
      ]);
    }).pipe(Effect.provide(routes)),
  );

  it.effect("count the issues below a bucket and leave out the bucket and the Projects", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* reset;
      yield* sql`INSERT INTO workstreams (id, repository, number, title, body, state, created_at, maintenance)
        VALUES (1, ${shop}, 12, 'Loyalty', '', 'open', '2026-10-04T10:00:00.5Z', 1)`;
      yield* sql`INSERT INTO mcp_servers (id, organization, name, kind, url, headers, command, args, env, updated_at) VALUES
        (3, 'acme', 'b', 'http', 'https://b', '[]', '', '[]', '[]', '2026-12-01T10:00:00Z'),
        (4, 'acme', 'a', 'http', 'https://a', '[]', '', '[]', '[]', '2026-12-01T10:00:00Z')`;
      yield* sql`INSERT INTO workstream_mcp_servers (repository, workstream, server) VALUES (${shop}, 12, 3), (${shop}, 12, 4)`;

      const details = yield* (yield* WorkstreamRoutes).details(shop, 12);

      assert.deepStrictEqual(details, {
        createdAt: "2026-10-04T10:00:00.5Z",
        completedTasks: 1,
        openTasks: 2,
        evergreen: false,
        maintenance: true,
        skills: false,
        lead: { harness: "claude-code", model: "lead", effort: "", own: true },
        operator: { harness: "claude-code", model: "operator", effort: "", own: false },
        implementer: { harness: "claude-code", model: "implementer", effort: "", own: false },
        mcpServers: [4, 3],
      });
    }).pipe(Effect.provide(routes)),
  );

  it.effect("refuse an issue that is no open Workstream and a repository with no access", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* reset;
      yield* sql`INSERT INTO workstreams (repository, number, title, body, state)
        VALUES (${shop}, 13, 'Closed', '', 'closed')`;
      const service = yield* WorkstreamRoutes;

      const closed = yield* refusal(service.details(shop, 13));
      const missing = yield* refusal(service.setAutopilot(shop, 99, "start"));

      assert.strictEqual(closed, "The issue is not an open Workstream.");
      assert.strictEqual(missing, "The issue is not an open Workstream.");
      assert.deepStrictEqual(yield* Ref.get(calls), []);
    }).pipe(Effect.provide(routes)),
  );

  it.effect("set the level in Go and give the Record of the Lead chat", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* reset;
      yield* sql`INSERT INTO workstreams (repository, number, title, body, state)
        VALUES (${shop}, 12, 'Loyalty', '', 'open')`;

      const record = yield* (yield* WorkstreamRoutes).setAutopilot(shop, 12, "start_and_merge");

      assert.deepStrictEqual(yield* Ref.get(calls), [`level ${shop} 12 Loyalty start_and_merge`]);
      assert.deepStrictEqual(record, {
        text: "You set the Autopilot level to Start and merge.",
        chats: [{ organization: "acme", repository: shop, workstream: 12 }],
        links: [],
      });
    }).pipe(Effect.provide(routes)),
  );

  it.effect("turn Evergreen on and refuse the Workstreams that Mobius manages", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* reset;
      yield* sql`INSERT INTO workstreams (repository, number, title, body, state, maintenance, skills) VALUES
        (${shop}, 12, 'Loyalty', '', 'open', 0, 0),
        (${shop}, 13, 'Upkeep', '', 'open', 1, 0),
        (${shop}, 14, 'Skills', '', 'open', 0, 1)`;
      const service = yield* WorkstreamRoutes;

      const record = yield* service.setEvergreen(shop, 12, true);
      const maintenance = yield* refusal(service.setEvergreen(shop, 13, false));
      const skills = yield* refusal(service.setEvergreen(shop, 14, false));

      assert.strictEqual(record.text, "You turned Evergreen on.");
      assert.deepStrictEqual(yield* Ref.get(calls), [`evergreen ${shop} 12 true`]);
      assert.strictEqual(
        maintenance,
        "#13 is the Maintenance Workstream. Mobius manages it, so its evergreen value cannot change.",
      );
      assert.strictEqual(
        skills,
        "#14 is the Skills Workstream. Mobius manages it, so its evergreen value cannot change.",
      );
    }).pipe(Effect.provide(routes)),
  );
});
