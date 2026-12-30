import { SqliteClient } from "@effect/sql-sqlite-bun";
import { BunServices } from "@effect/platform-bun";
import { assert, layer } from "@effect/vitest";
import {
  ConfigProvider,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Path,
  Ref,
  Schema,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { TestClock } from "effect/testing";
import { Git } from "../src/Git.ts";
import { GitHub } from "../src/GitHub.ts";
import { GitLock } from "../src/GitLock.ts";
import { Housekeeper } from "../src/Housekeeper.ts";
import { branchKey, type FakeFailure, FakeGitHub } from "./FakeGitHub.ts";
import { testDatabase } from "./testDatabase.ts";

const interval = Duration.hours(1);
const shop = "acme/shop";

class TestData extends Context.Service<TestData, Effect.Success<typeof testDatabase>>()(
  "mobius/server/test/TestData",
) {
  static readonly layer = Layer.effect(TestData, testDatabase);
}

const database = Layer.unwrap(
  TestData.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
).pipe(Layer.provideMerge(TestData.layer));

const configuration = Layer.unwrap(
  Effect.gen(function* () {
    const data = yield* TestData;
    const fake = yield* FakeGitHub;
    return ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        MOBIUS_DB: data.file,
        MOBIUS_GITHUB_API_URL: fake.url,
        MOBIUS_POLL_SECONDS: 30,
        MOBIUS_HOUSEKEEPER_SECONDS: Duration.toSeconds(interval),
      }),
    );
  }),
);

const housekeeper = Housekeeper.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(Git.layer, GitLock.layer)),
  Layer.provideMerge(GitHub.layer),
  Layer.provideMerge(configuration),
  Layer.provideMerge(FakeGitHub.layer),
  Layer.provideMerge(database),
  Layer.provideMerge(BunServices.layer),
);

const addShop = Effect.fn("addShop")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fake = yield* FakeGitHub;
  yield* sql`INSERT INTO github_apps (app_id, slug, private_key, client_id, client_secret)
    VALUES (7, 'mobius', ${fake.privateKey}, '', '')`;
  fake.state.installations.push({
    id: 1,
    appId: 7,
    account: { login: "acme", type: "Organization" },
    repositories: [
      { fullName: shop, defaultBranch: "main", cloneUrl: `https://github.test/${shop}.git` },
    ],
  });
  fake.state.branches.set(branchKey(shop, "main"), "main-head");
});

interface PullSetting {
  readonly state: "open" | "closed";
  readonly merged: boolean;
}

const open: PullSetting = { state: "open", merged: false };
const merged: PullSetting = { state: "closed", merged: true };
const closed: PullSetting = { state: "closed", merged: false };

// The ended task of the issue has the branch mobius/<issue> and the pull request number <issue> + 1. The branch has
// the head of the pull request.
const addEndedTask = Effect.fn("addEndedTask")(function* (
  issue: number,
  pull: PullSetting,
  repository = shop,
) {
  const sql = yield* SqlClient.SqlClient;
  const fake = yield* FakeGitHub;
  const branch = `mobius/${issue}`;
  yield* sql`INSERT INTO tasks (id, repository, issue, workstream, state, dispatched_at, branch, pull_request)
    VALUES (${issue}, ${repository}, ${issue}, 12, 'ended', '2026-10-04T10:00:00Z', ${branch}, ${issue + 1})`;
  fake.state.pullRequests.push({
    repository,
    number: issue + 1,
    ...pull,
    head: `head-${issue}`,
  });
  fake.state.branches.set(branchKey(repository, branch), `head-${issue}`);
});

const checkedTasks = Effect.fn("checkedTasks")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ id: Schema.Number }),
    execute: () => sql`SELECT id FROM tasks WHERE branch_checked = 1 ORDER BY id`,
  })();
  return rows.map(({ id }) => id);
});

const hasBranch = (fake: typeof FakeGitHub.Service, branch: string, repository = shop) =>
  fake.state.branches.has(branchKey(repository, branch));

const pullReads = (fake: typeof FakeGitHub.Service) =>
  fake.state.requests.filter(
    (request) => request.method === "GET" && request.url.includes("/pulls/"),
  );

const captureLogs = Effect.fn("captureLogs")(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const logs: Array<string> = [];
  const logger = Logger.layer([
    Logger.make((options) => {
      logs.push(`${options.logLevel}: ${String(options.message)}`);
    }),
  ]);
  yield* effect.pipe(Effect.provide(logger));
  return logs;
});

layer(housekeeper, { buildPerTest: true })("Housekeeper branches", (it) => {
  it.effect("a merged pull request loses its branch, and an open pull request keeps it", () =>
    Effect.gen(function* () {
      const fake = yield* FakeGitHub;
      const { deleteMergedBranches } = yield* Housekeeper;
      yield* addShop();
      yield* addEndedTask(41, open);

      yield* deleteMergedBranches;

      assert.isTrue(hasBranch(fake, "mobius/41"));
      assert.deepStrictEqual(yield* checkedTasks(), []);

      const pull = fake.state.pullRequests[0];
      assert.isDefined(pull);
      Object.assign(pull, merged);
      yield* deleteMergedBranches;

      assert.isFalse(hasBranch(fake, "mobius/41"));
      assert.isTrue(hasBranch(fake, "main"));
      assert.deepStrictEqual(yield* checkedTasks(), [41]);
    }),
  );

  it.effect("a pull request that closed with no merge keeps its branch", () =>
    Effect.gen(function* () {
      const fake = yield* FakeGitHub;
      const { deleteMergedBranches } = yield* Housekeeper;
      yield* addShop();
      yield* addEndedTask(41, closed);

      yield* deleteMergedBranches;

      assert.isTrue(hasBranch(fake, "mobius/41"));
      assert.deepStrictEqual(yield* checkedTasks(), [41]);
    }),
  );

  it.effect(
    "a merged pull request whose branch got a commit after the merge keeps its branch",
    () =>
      Effect.gen(function* () {
        const fake = yield* FakeGitHub;
        const { deleteMergedBranches } = yield* Housekeeper;
        yield* addShop();
        yield* addEndedTask(41, merged);
        fake.state.branches.set(branchKey(shop, "mobius/41"), "commit-after-the-merge");

        yield* deleteMergedBranches;

        assert.isTrue(hasBranch(fake, "mobius/41"));
        assert.deepStrictEqual(yield* checkedTasks(), [41]);
      }),
  );

  it.effect("a refused delete keeps its branch, and the next row loses its branch", () =>
    Effect.gen(function* () {
      const fake = yield* FakeGitHub;
      const { deleteMergedBranches } = yield* Housekeeper;
      yield* addShop();
      yield* addEndedTask(41, merged);
      yield* addEndedTask(43, merged);
      fake.state.refusedDeletions.set(branchKey(shop, "mobius/41"), "Cannot delete this branch");

      yield* deleteMergedBranches;

      assert.isTrue(hasBranch(fake, "mobius/41"));
      assert.isFalse(hasBranch(fake, "mobius/43"));
      assert.deepStrictEqual(yield* checkedTasks(), [41, 43]);
    }),
  );

  it.effect(
    "a failure of GitHub with a 5xx status or a rate limit leaves the row for the next run",
    () =>
      Effect.gen(function* () {
        const fake = yield* FakeGitHub;
        const { deleteMergedBranches } = yield* Housekeeper;
        yield* addShop();
        yield* addEndedTask(41, merged);
        const deletion = "DELETE /repos/acme/shop/git/refs/heads%2Fmobius%2F41";
        const limits = "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api";
        const failures: ReadonlyArray<FakeFailure> = [
          { status: 500, headers: {} },
          { status: 403, headers: { "x-ratelimit-remaining": "0" } },
          { status: 429, headers: { "x-ratelimit-remaining": "0" } },
          {
            status: 403,
            headers: { "retry-after": "60" },
            documentationUrl: `${limits}#about-secondary-rate-limits`,
          },
          {
            status: 429,
            headers: { "retry-after": "60" },
            documentationUrl: `${limits}#abuse-rate-limits`,
          },
        ];

        for (const failure of failures) {
          fake.state.failedRequests.set(deletion, failure);
          yield* deleteMergedBranches;
          assert.deepStrictEqual(yield* checkedTasks(), [], JSON.stringify(failure));
        }

        fake.state.failedRequests.delete(deletion);
        yield* deleteMergedBranches;
        assert.isFalse(hasBranch(fake, "mobius/41"));
        assert.deepStrictEqual(yield* checkedTasks(), [41]);
      }),
  );

  it.effect("a 403 or a 429 that is no rate limit is a refusal and finishes the row", () =>
    Effect.gen(function* () {
      const fake = yield* FakeGitHub;
      const { deleteMergedBranches } = yield* Housekeeper;
      yield* addShop();
      yield* addEndedTask(41, merged);
      yield* addEndedTask(43, merged);
      fake.state.failedRequests.set("DELETE /repos/acme/shop/git/refs/heads%2Fmobius%2F41", {
        status: 403,
        headers: { "x-ratelimit-remaining": "4999" },
        documentationUrl: "https://docs.github.com/rest/git/refs#delete-a-reference",
      });
      fake.state.failedRequests.set("DELETE /repos/acme/shop/git/refs/heads%2Fmobius%2F43", {
        status: 429,
        headers: {},
      });

      yield* deleteMergedBranches;

      assert.deepStrictEqual(yield* checkedTasks(), [41, 43]);
    }),
  );

  it.effect(
    "a merged pull request whose branch read answers 404 gives a checked row and no warning log",
    () =>
      Effect.gen(function* () {
        const fake = yield* FakeGitHub;
        const { deleteMergedBranches } = yield* Housekeeper;
        yield* addShop();
        yield* addEndedTask(41, merged);
        fake.state.branches.delete(branchKey(shop, "mobius/41"));

        const logs = yield* captureLogs(deleteMergedBranches);

        assert.deepStrictEqual(yield* checkedTasks(), [41]);
        assert.deepStrictEqual(logs, []);
        assert.isFalse(
          fake.state.requests.some(
            (request) => request.method === "DELETE" && request.url.includes("/git/refs/"),
          ),
        );
      }),
  );

  it.effect("a 404 answer of the delete gives a checked row", () =>
    Effect.gen(function* () {
      const fake = yield* FakeGitHub;
      const { deleteMergedBranches } = yield* Housekeeper;
      yield* addShop();
      yield* addEndedTask(41, merged);
      fake.state.failedRequests.set("DELETE /repos/acme/shop/git/refs/heads%2Fmobius%2F41", {
        status: 404,
        headers: {},
      });

      const logs = yield* captureLogs(deleteMergedBranches);

      assert.deepStrictEqual(yield* checkedTasks(), [41]);
      assert.deepStrictEqual(logs, []);
    }),
  );

  it.effect("a branch that a live task of the same issue has stays with no read of GitHub", () =>
    Effect.gen(function* () {
      const fake = yield* FakeGitHub;
      const sql = yield* SqlClient.SqlClient;
      const { deleteMergedBranches } = yield* Housekeeper;
      yield* addShop();
      yield* addEndedTask(41, merged);
      yield* sql`INSERT INTO tasks (id, repository, issue, workstream, state, dispatched_at, branch)
        VALUES (100, ${shop}, 41, 12, 'working', '2026-10-05T10:00:00Z', 'mobius/41')`;

      yield* deleteMergedBranches;

      assert.isTrue(hasBranch(fake, "mobius/41"));
      assert.deepStrictEqual(yield* checkedTasks(), []);
      assert.strictEqual(pullReads(fake).length, 0);
    }),
  );

  it.effect("a row of a repository that Mobius cannot read stays with no read of GitHub", () =>
    Effect.gen(function* () {
      const fake = yield* FakeGitHub;
      const { deleteMergedBranches } = yield* Housekeeper;
      yield* addShop();
      yield* addEndedTask(41, merged, "acme/gone");

      yield* deleteMergedBranches;

      assert.isTrue(hasBranch(fake, "mobius/41", "acme/gone"));
      assert.deepStrictEqual(yield* checkedTasks(), []);
      assert.strictEqual(pullReads(fake).length, 0);
    }),
  );

  it.effect("one run reads the pull requests of at most 100 rows", () =>
    Effect.gen(function* () {
      const fake = yield* FakeGitHub;
      const { deleteMergedBranches } = yield* Housekeeper;
      yield* addShop();
      yield* Effect.forEach(
        Array.from({ length: 101 }, (_, index) => index + 1),
        (issue) => addEndedTask(issue, closed),
        { discard: true },
      );

      yield* deleteMergedBranches;

      assert.strictEqual(pullReads(fake).length, 100);
      assert.strictEqual((yield* checkedTasks()).length, 100);
      assert.notInclude(yield* checkedTasks(), 101);

      yield* deleteMergedBranches;

      assert.strictEqual((yield* checkedTasks()).length, 101);
    }),
  );
});

layer(housekeeper, { buildPerTest: true })("Housekeeper directories", (it) => {
  it.effect("the directories that nothing owns go away, and the others stay", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const { directory } = yield* TestData;
      const { removeDirectories } = yield* Housekeeper;
      yield* sql`INSERT INTO tasks (id, repository, issue, workstream, state, dispatched_at) VALUES
        (1, ${shop}, 41, 12, 'working', '2026-10-04T10:00:00Z'),
        (2, 'acme/blog', 98, 12, 'working', '2026-10-04T10:00:00Z'),
        (3, ${shop}, 97, 12, 'ended', '2026-10-04T10:00:00Z')`;
      yield* sql`INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at, ended_at) VALUES
        (5, 'Reviewer', 'claude-code', 'sonnet', ${shop}, 12, '2026-10-04T10:00:00Z', NULL),
        (6, 'Reviewer', 'claude-code', 'sonnet', ${shop}, 12, '2026-10-04T10:00:00Z', '2026-10-04T11:00:00Z')`;
      const worktrees = path.join(directory, "worktrees", "acme", "shop");
      const stale = [
        path.join(worktrees, "task-99"),
        path.join(worktrees, "task-98"),
        path.join(worktrees, "task-97"),
        path.join(worktrees, "review-12345"),
        path.join(worktrees, "judge-6"),
        path.join(worktrees, "research-7"),
        path.join(worktrees, "curator-8"),
        path.join(worktrees, "diagnoser-9"),
        path.join(directory, "scratch", "777"),
        path.join(directory, "scratch", "6"),
      ];
      const owned = [
        path.join(worktrees, "task-41"),
        path.join(worktrees, "review-5"),
        path.join(worktrees, "other"),
        path.join(directory, "scratch", "5"),
        path.join(directory, "leads", "acme", "shop", "12"),
      ];
      yield* Effect.forEach(
        [...stale, ...owned],
        (dir) => fs.makeDirectory(path.join(dir, "inner"), { recursive: true }),
        { discard: true },
      );

      yield* removeDirectories;

      for (const dir of stale) {
        assert.isFalse(yield* fs.exists(dir), `${dir} stays`);
      }
      for (const dir of owned) {
        assert.isTrue(yield* fs.exists(dir), `${dir} is gone`);
      }
    }),
  );

  it.effect("a data directory with no worktrees and no scratch has nothing to remove", () =>
    Effect.gen(function* () {
      const { removeDirectories } = yield* Housekeeper;

      yield* removeDirectories;
    }),
  );
});

layer(Layer.empty)("Housekeeper schedule", (it) => {
  it.effect("the jobs run at the start, and again after each interval", () =>
    Effect.gen(function* () {
      const runs = yield* Ref.make(0);
      const stub = Layer.succeed(
        Housekeeper,
        Housekeeper.of({
          removeDirectories: Effect.void,
          pruneWorktrees: Effect.void,
          deleteMergedBranches: Effect.void,
          run: Ref.update(runs, (count) => count + 1),
        }),
      );
      const seconds = ConfigProvider.layer(
        ConfigProvider.fromUnknown({ MOBIUS_HOUSEKEEPER_SECONDS: Duration.toSeconds(interval) }),
      );
      yield* Layer.build(Housekeeper.schedule.pipe(Layer.provide(stub), Layer.provide(seconds)));

      yield* Effect.yieldNow;
      assert.strictEqual(yield* Ref.get(runs), 1);

      yield* TestClock.adjust(Duration.subtract(interval, Duration.millis(1)));
      assert.strictEqual(yield* Ref.get(runs), 1);

      yield* TestClock.adjust(Duration.millis(1));
      assert.strictEqual(yield* Ref.get(runs), 2);

      yield* TestClock.adjust(interval);
      assert.strictEqual(yield* Ref.get(runs), 3);
    }).pipe(Effect.scoped),
  );
});
