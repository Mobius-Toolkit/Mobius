import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { AcpRunner } from "../src/AcpRunner.ts";
import { CuratorPrompt } from "../src/CuratorPrompt.ts";
import { Curators } from "../src/Curators.ts";
import { Git } from "../src/Git.ts";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GitLock } from "../src/GitLock.ts";
import { GoCurators } from "../src/GoCurators.ts";
import { GoSocketError } from "../src/GoSocket.ts";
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
    Layer.mock(Memory)({ newestVersionId: () => Effect.succeed(0) }),
    Layer.mock(SkillProposals)({}),
    Layer.mock(CuratorPrompt)({}),
    Layer.mock(Git)({}),
    Layer.mock(GitLock)({}),
    Layer.mock(GoCurators)({
      register: () => Effect.fail(new GoSocketError({ message: "no Go host" })),
      deliver: ({ text }) =>
        Effect.gen(function* () {
          if (delivered !== undefined) {
            yield* Deferred.succeed(delivered, text);
          }
          if (deliveryFails) {
            return yield* new GoSocketError({ message: "the chat refuses" });
          }
        }),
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
  for (const table of ["sessions", "curator_requests"]) {
    yield* sql.unsafe(`DELETE FROM ${table}`);
  }
  refused = false;
  deliveryFails = false;
  hasSkillRepository = false;
  added.length = 0;
  failed.length = 0;
  delivered = undefined;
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
