import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { AcpRunner } from "../src/AcpRunner.ts";
import { DatabaseError } from "../src/api/DatabaseError.ts";
import { CuratorPrompt } from "../src/CuratorPrompt.ts";
import { Curators } from "../src/Curators.ts";
import { Git } from "../src/Git.ts";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GitLock } from "../src/GitLock.ts";
import { GoCurators } from "../src/GoCurators.ts";
import { GoSocketError } from "../src/GoSocket.ts";
import { IssueCreate } from "../src/IssueCreate.ts";
import { McpHost } from "../src/McpHost.ts";
import { Memory } from "../src/Memory.ts";
import { Session } from "../src/Session.ts";
import { SessionBinding } from "../src/SessionBinding.ts";
import { SessionEnd } from "../src/SessionEnd.ts";
import { SessionHolds } from "../src/SessionHolds.ts";
import { SessionOpen } from "../src/SessionOpen.ts";
import { SessionReplies } from "../src/SessionReplies.ts";
import { SkillProposals } from "../src/SkillProposals.ts";
import { Steps } from "../src/Steps.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";
const skills = "acme/mobius-skills";

let refused = false;
let deliveryFails = false;
let hasSkillRepository = false;
const added: Array<string> = [];
const failed: Array<string> = [];
let issueNumber: number | null = 41;
let dropRow = false;
let requestFails = false;
const sentIssues: Array<number> = [];
let delivered: Deferred.Deferred<string> | undefined;

const repositoryNamed = (fullName: string) => ({ fullName }) as Repository;

const services = Curators.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({
      repositories: () =>
        Effect.succeed(hasSkillRepository ? [repositoryNamed(shop), repositoryNamed(skills)] : []),
    }),
    Layer.mock(AcpRunner)({}),
    Layer.mock(McpHost)({}),
    Layer.mock(Session)({}),
    Layer.mock(SessionBinding)({
      binding: () =>
        Effect.succeed({
          harness: "claude-code",
          model: "opus",
          effort: "medium",
          context: 0,
          max: 0,
          level: "role",
        }),
    }),
    Layer.mock(SessionEnd)({
      fail: (_session, request) =>
        Effect.sync(() => {
          failed.push(request.error);
        }),
      end: () => Effect.void,
    }),
    Layer.mock(SessionHolds)({}),
    Layer.mock(SessionOpen)({
      add: ({ spec }) =>
        Effect.sync(() => {
          added.push(spec.repository);
          return { refused, session: added.length };
        }),
    }),
    Layer.mock(SessionReplies)({}),
    Layer.mock(Steps)({}),
    Layer.mock(Memory)({
      newestVersionId: () => Effect.succeed(0),
      curatorEdit: ({ file }) =>
        Effect.succeed(
          file === "shared"
            ? { text: "Saved the edit.", refused: "" }
            : { text: "", refused: "There is no memory file." },
        ),
    }),
    Layer.mock(SkillProposals)({}),
    Layer.mock(CuratorPrompt)({}),
    Layer.mock(Git)({}),
    Layer.mock(GitLock)({}),
    Layer.effect(
      IssueCreate,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return IssueCreate.of({
          addToCreate: (request) =>
            sql`INSERT INTO issues (repository, number, title, body, state, author)
              VALUES (${request.repository}, NULL, ${request.title}, ${request.body}, 'open', 'mobius')
              RETURNING id`.pipe(
              Effect.map((rows) => ({ issueId: Number(rows[0]?.id), createId: 7 })),
              Effect.mapError((cause) => new DatabaseError({ cause })),
            ),
          sendCreate: () => Effect.die("unused"),
          sendParent: () => Effect.die("unused"),
        });
      }),
    ),
    Layer.effect(
      GoCurators,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return GoCurators.of({
          register: () => Effect.fail(new GoSocketError({ message: "no Go host" })),
          prepare: () => Effect.die("unused"),
          issueRequest: (request) =>
            requestFails
              ? Effect.fail(new GoSocketError({ message: "#40 is not an issue." }))
              : Effect.succeed({
                  repository: request.repository,
                  author: "app[bot]",
                  workstreamRepository: request.maintenanceRepository,
                  workstream: request.maintenanceNumber,
                  title: request.title,
                  body: request.body,
                  mark: "— Curator",
                  blockers: [],
                  labels: [],
                  curator: true,
                  start: false,
                }),
          issueSend: ({ issue }) =>
            Effect.gen(function* () {
              sentIssues.push(issue);
              if (dropRow) {
                yield* sql`DELETE FROM issues WHERE id = ${issue}`;
              } else {
                yield* sql`UPDATE issues SET number = ${issueNumber === null ? null : issueNumber + sentIssues.length - 1} WHERE id = ${issue}`;
              }
            }).pipe(Effect.mapError((cause) => new GoSocketError({ message: String(cause) }))),
          deliver: ({ text }) =>
            Effect.gen(function* () {
              if (delivered !== undefined) {
                yield* Deferred.succeed(delivered, text);
              }
              if (deliveryFails) {
                return yield* new GoSocketError({ message: "the chat refuses" });
              }
            }),
        });
      }),
    ),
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
  for (const table of ["sessions", "curator_requests", "issues"]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  refused = false;
  deliveryFails = false;
  hasSkillRepository = false;
  added.length = 0;
  failed.length = 0;
  delivered = undefined;
  issueNumber = 41;
  dropRow = false;
  requestFails = false;
  sentIssues.length = 0;
});

const addEnded = (sql: SqlClient.SqlClient, repository: string, role: string, count: number) =>
  Effect.forEach(
    Array.from({ length: count }),
    () =>
      sql`INSERT INTO sessions (role, harness, model, organization, repository, workstream_repository, workstream, started_at, ended_at, end_reason)
        VALUES (${role}, 'claude', 'opus', 'acme', ${repository}, '', 0, '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z', 'done')`,
  );

describe("startAfterEnds", () => {
  it.effect("starts no Curator for fewer than 10 ended sessions", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const curators = yield* Curators;
      yield* addEnded(sql, shop, "implementer", 9);

      yield* curators.startAfterEnds(shop);

      assert.deepStrictEqual(added, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("starts a Curator for 10 ended sessions that are no Curator sessions", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const curators = yield* Curators;
      yield* addEnded(sql, shop, "implementer", 10);
      yield* addEnded(sql, shop, "curator", 3);
      refused = true;

      yield* curators.startAfterEnds(shop);

      assert.deepStrictEqual(added, [shop]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("counts no session that ended before the last Curator session started", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const curators = yield* Curators;
      yield* addEnded(sql, shop, "implementer", 10);
      yield* sql`INSERT INTO sessions (role, harness, model, organization, repository, workstream_repository, workstream, started_at, ended_at, end_reason)
        VALUES ('curator', 'claude', 'opus', 'acme', ${shop}, '', 0, '2026-10-03T00:00:00Z', '2026-10-04T00:00:00Z', 'done')`;

      yield* curators.startAfterEnds(shop);

      assert.deepStrictEqual(added, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "starts the Curator of the skill repository for 10 ended sessions of the organization",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        const curators = yield* Curators;
        yield* addEnded(sql, shop, "implementer", 5);
        yield* addEnded(sql, "acme/blog", "implementer", 5);
        hasSkillRepository = true;
        refused = true;

        yield* curators.startAfterEnds(shop);

        assert.deepStrictEqual(added, [skills]);
      }).pipe(Effect.provide(services)),
  );

  it.effect("starts no Curator of the skill repository when the organization has none", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const curators = yield* Curators;
      yield* addEnded(sql, shop, "implementer", 5);
      yield* addEnded(sql, "acme/blog", "implementer", 5);

      yield* curators.startAfterEnds(shop);

      assert.deepStrictEqual(added, []);
    }).pipe(Effect.provide(services)),
  );
});

describe("startForRequests", () => {
  it.effect("starts a Curator only when requests of the Owner wait", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const curators = yield* Curators;
      refused = true;

      yield* curators.startForRequests(shop);
      assert.deepStrictEqual(added, []);

      yield* sql`INSERT INTO curator_requests (repository, text) VALUES (${shop}, 'Add the lesson.')`;
      yield* curators.startForRequests(shop);
      assert.deepStrictEqual(added, [shop]);
    }).pipe(Effect.provide(services)),
  );
});

describe("start", () => {
  it.effect("adds no session and keeps no run when the drain is sealed", () =>
    Effect.gen(function* () {
      yield* reset;
      const curators = yield* Curators;
      refused = true;

      const first = yield* curators.start(shop);
      const second = yield* curators.start(shop);

      assert.deepStrictEqual([first, second], [{ refused: true }, { refused: true }]);
      assert.deepStrictEqual(added, [shop, shop]);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "gives the failure of a session to the Coordinator chat, and removes the requests",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        const curators = yield* Curators;
        yield* sql`INSERT INTO curator_requests (repository, text) VALUES (${shop}, 'Add the lesson.')`;
        delivered = yield* Deferred.make<string>();

        const started = yield* curators.start(shop);
        const text = yield* Deferred.await(delivered);

        assert.deepStrictEqual(started, { refused: false });
        assert.include(text, "Result of the Curator 1 on the requests of the Owner:");
        assert.include(text, "- Add the lesson.");
        assert.include(text, "The Curator did not change the memory files.");
        assert.include(text, "The Curator failed: no Go host");
        assert.deepStrictEqual(failed, ["no Go host"]);
        yield* Effect.yieldNow;
        const left = yield* sql`SELECT id FROM curator_requests`;
        assert.deepStrictEqual(left, []);
      }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the requests when the chat refuses the result", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const curators = yield* Curators;
      yield* sql`INSERT INTO curator_requests (repository, text) VALUES (${shop}, 'Add the lesson.')`;
      deliveryFails = true;
      delivered = yield* Deferred.make<string>();

      yield* curators.start(shop);
      yield* Deferred.await(delivered);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;

      const left = yield* sql`SELECT id FROM curator_requests`;
      assert.lengthOf(left, 1);
    }).pipe(Effect.provide(services)),
  );
});

describe("tell", () => {
  it.effect("saves the request and starts a Curator of the repository", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const curators = yield* Curators;
      delivered = yield* Deferred.make<string>();

      const started = yield* curators.tell(shop, "Add the lesson.");
      const text = yield* Deferred.await(delivered);

      assert.deepStrictEqual(started, { refused: false });
      assert.deepStrictEqual(added, [shop]);
      assert.include(text, "- Add the lesson.");
      yield* Effect.yieldNow;
      assert.deepStrictEqual(yield* sql`SELECT id FROM curator_requests`, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("removes the request when the drain is sealed", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const curators = yield* Curators;
      refused = true;

      const started = yield* curators.tell(shop, "Add the lesson.");

      assert.deepStrictEqual(started, { refused: true });
      assert.deepStrictEqual(yield* sql`SELECT id FROM curator_requests`, []);
    }).pipe(Effect.provide(services)),
  );
});

describe("editMemory", () => {
  const edit = { repository: shop, file: "shared", old: "", new: "A lesson.", reason: "add" };

  it.effect("refuses the same edit again in the same session only", () =>
    Effect.gen(function* () {
      yield* reset;
      const curators = yield* Curators;

      const first = yield* curators.editMemory({ session: 1, ...edit });
      const again = yield* curators.editMemory({ session: 1, ...edit });
      const other = yield* curators.editMemory({ session: 2, ...edit });

      assert.deepStrictEqual(first, { text: "Saved the edit.", refused: "" });
      assert.strictEqual(
        again.refused,
        "Mobius already saved this edit. Do not call edit_memory again for it.",
      );
      assert.strictEqual(other.refused, "");
    }).pipe(Effect.provide(services)),
  );

  it.effect("does not remember a refused edit", () =>
    Effect.gen(function* () {
      yield* reset;
      const curators = yield* Curators;

      const first = yield* curators.editMemory({ session: 3, ...edit, file: "lead" });
      const again = yield* curators.editMemory({ session: 3, ...edit, file: "lead" });

      assert.deepStrictEqual(
        [first.refused, again.refused],
        ["There is no memory file.", "There is no memory file."],
      );
    }).pipe(Effect.provide(services)),
  );
});

describe("reportGap", () => {
  it.effect("posts the gap to the Coordinator chat and refuses the same text again", () =>
    Effect.gen(function* () {
      yield* reset;
      const curators = yield* Curators;
      delivered = yield* Deferred.make<string>();

      const first = yield* curators.reportGap({ session: 4, repository: shop, text: "A gap." });
      const text = yield* Deferred.await(delivered);
      const again = yield* curators.reportGap({ session: 4, repository: shop, text: "A gap." });

      assert.deepStrictEqual(first, {
        text: "Posted the gap report in the Coordinator chat.",
        refused: "",
      });
      assert.strictEqual(text, `Gap of Mobius from the Curator 4 of ${shop}:\n\nA gap.`);
      assert.strictEqual(
        again.refused,
        "Mobius already posted this gap report. Do not call report_gap again for it.",
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses an empty text", () =>
    Effect.gen(function* () {
      yield* reset;
      const curators = yield* Curators;

      const result = yield* curators.reportGap({ session: 5, repository: shop, text: "  " });

      assert.strictEqual(result.refused, "text must not be empty.");
    }).pipe(Effect.provide(services)),
  );
});

const issue = (session: number, title: string, over = {}) => ({
  session,
  repository: shop,
  maintenanceRepository: shop,
  maintenanceNumber: 20,
  title,
  body: "The test fails in CI.",
  blockedBy: [40],
  ...over,
});

describe("createIssue", () => {
  it.effect("creates the issue and names its number", () =>
    Effect.gen(function* () {
      yield* reset;
      const curators = yield* Curators;

      const result = yield* curators.createIssue(issue(10, "Fix the flaky test"));

      assert.deepStrictEqual(result, { text: "Created #41.", refused: "" });
      assert.lengthOf(sentIssues, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("names the repository of an issue in another repository than the Workstream", () =>
    Effect.gen(function* () {
      yield* reset;
      const curators = yield* Curators;

      const result = yield* curators.createIssue(
        issue(11, "Fix it", { maintenanceRepository: "acme/plans" }),
      );

      assert.strictEqual(result.text, `Created ${shop}#41.`);
    }).pipe(Effect.provide(services)),
  );

  it.effect("tells that the issue comes later when GitHub gave no number", () =>
    Effect.gen(function* () {
      yield* reset;
      issueNumber = null;
      const curators = yield* Curators;

      const result = yield* curators.createIssue(issue(12, "Fix it"));

      assert.strictEqual(result.text, 'Mobius creates the issue "Fix it" on GitHub later.');
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses when GitHub refused the write and does not count the issue", () =>
    Effect.gen(function* () {
      yield* reset;
      dropRow = true;
      const curators = yield* Curators;

      const result = yield* curators.createIssue(issue(13, "Fix it"));
      dropRow = false;
      const again = yield* curators.createIssue(issue(13, "Fix it"));

      assert.strictEqual(result.refused, "GitHub refused the write.");
      assert.strictEqual(again.refused, "");
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses the fourth issue of a session", () =>
    Effect.gen(function* () {
      yield* reset;
      const curators = yield* Curators;

      for (const title of ["a", "b", "c"]) {
        yield* curators.createIssue(issue(14, title));
      }
      const fourth = yield* curators.createIssue(issue(14, "d"));
      const other = yield* curators.createIssue(issue(15, "d"));

      assert.strictEqual(
        fourth.refused,
        "You created 3 issues in this session. This is the maximum.",
      );
      assert.strictEqual(other.refused, "");
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a title of an issue of the same session", () =>
    Effect.gen(function* () {
      yield* reset;
      const curators = yield* Curators;

      yield* curators.createIssue(issue(16, "Fix it"));
      const again = yield* curators.createIssue(issue(16, "Fix it"));

      assert.strictEqual(
        again.refused,
        "You already created an issue with this title in this session. Do not call create_issue again for it.",
      );
      assert.lengthOf(sentIssues, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses an empty title and a blocker below 1", () =>
    Effect.gen(function* () {
      yield* reset;
      const curators = yield* Curators;

      const empty = yield* curators.createIssue(issue(17, " "));
      const blocker = yield* curators.createIssue(issue(17, "Fix it", { blockedBy: [0] }));

      assert.strictEqual(empty.refused, "title must not be empty.");
      assert.strictEqual(blocker.refused, "parent and each blocked_by must be 1 or more.");
      assert.deepStrictEqual(sentIssues, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("fails with the refusal of Go for the blockers and adds no row", () =>
    Effect.gen(function* () {
      yield* reset;
      requestFails = true;
      const sql = yield* SqlClient.SqlClient;
      const curators = yield* Curators;

      const failure = yield* curators.createIssue(issue(18, "Fix it")).pipe(Effect.flip);

      assert.strictEqual(failure._tag, "SessionFailed");
      assert.deepStrictEqual(yield* sql`SELECT id FROM issues`, []);
    }).pipe(Effect.provide(services)),
  );
});
