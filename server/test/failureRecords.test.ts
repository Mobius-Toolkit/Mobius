import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { ConfigProvider, Effect, Layer, Ref, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { FailureRecords, jobLogTail } from "../src/FailureRecords.ts";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { RecordIssues } from "../src/RecordIssues.ts";
import { testDatabase } from "./testDatabase.ts";

interface Created {
  readonly repository: string;
  readonly title: string;
  readonly body: string;
  readonly start: boolean;
  readonly kind: string;
  readonly id: number;
}

const created = Ref.makeUnsafe<ReadonlyArray<Created>>([]);
const status = Ref.makeUnsafe<"created" | "no-workstream" | "refused">("created");
const issues = new Map<number, { readonly state: string } | "gone" | "refused">();
const pulls = new Map<
  number,
  { readonly state: string; readonly merged: boolean; readonly sha: string }
>();
const updates: Array<{ readonly number: number; readonly sha: string }> = [];

const jsonResponse = (body: unknown, code = 200) =>
  new Response(JSON.stringify(body), {
    status: code,
    headers: { "content-type": "application/json" },
  });

const UpdateBody = Schema.Struct({ expected_head_sha: Schema.String });

const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
  const address = new URL(String(url));
  const issue = /^\/repos\/owner\/shop\/issues\/(\d+)$/.exec(address.pathname);
  if (issue !== null) {
    const found = issues.get(Number(issue[1]));
    if (found === undefined || found === "gone") {
      return jsonResponse({ message: "Not Found" }, 404);
    }
    if (found === "refused") {
      return jsonResponse({ message: "Forbidden" }, 403);
    }
    return jsonResponse({ number: Number(issue[1]), state: found.state });
  }
  const update = /^\/repos\/owner\/shop\/pulls\/(\d+)\/update-branch$/.exec(address.pathname);
  if (update !== null && init?.method === "PUT") {
    const body = Schema.decodeUnknownSync(UpdateBody)(JSON.parse(String(init.body)));
    updates.push({ number: Number(update[1]), sha: body.expected_head_sha });
    return jsonResponse({ message: "Updating pull request branch." }, 202);
  }
  const pull = /^\/repos\/owner\/shop\/pulls\/(\d+)$/.exec(address.pathname);
  const found = pull === null ? undefined : pulls.get(Number(pull[1]));
  if (found === undefined) {
    return jsonResponse({ message: "Not Found" }, 404);
  }
  return jsonResponse({ state: found.state, merged: found.merged, head: { sha: found.sha } });
};

const repository: Repository = {
  fullName: "owner/shop",
  owner: "owner",
  name: "shop",
  defaultBranch: "main",
  cloneUrl: "",
  appId: 1,
  appSlug: "mobius",
  octokit: new Octokit({ request: { fetch: fakeFetch } }),
  token: () => Effect.succeed(""),
  readToken: () => Effect.succeed(""),
};

const database = Layer.unwrap(
  testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
).pipe(Layer.provideMerge(BunServices.layer));

const services = FailureRecords.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({ repository: () => Effect.succeed(repository) }),
    Layer.mock(RecordIssues)({
      create: (request) =>
        Ref.update(created, (all) => [...all, request]).pipe(Effect.andThen(Ref.get(status))),
    }),
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({ HOME: "/home/alice", MOBIUS_DB: "/data/mobius.db" }),
    ),
  ]),
  Layer.provideMerge(database),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM ci_failure_places`;
  yield* sql`DELETE FROM ci_failures`;
  yield* sql`DELETE FROM ci_breaks`;
  yield* sql`DELETE FROM check_timeouts`;
  yield* sql`DELETE FROM init_failures`;
  yield* sql`DELETE FROM tasks`;
  yield* Ref.set(created, []);
  yield* Ref.set(status, "created");
  issues.clear();
  pulls.clear();
  updates.length = 0;
});

const addFailure = (options: {
  readonly places: number;
  readonly issue?: number;
  readonly test?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [failure] = yield* sql<{ id: number }>`
      INSERT INTO ci_failures (repository, reason, test, location, issue, created_at)
      VALUES ('owner/shop', '  The price is wrong  ', ${options.test ?? "TestPlan"}, '', ${options.issue ?? 0}, '2027-01-01T00:00:00Z')
      RETURNING id`;
    const id = failure?.id ?? 0;
    for (let place = 0; place < options.places; place++) {
      yield* sql`INSERT INTO ci_failure_places (failure, pull_request, ci_break, head, job_urls, lines, created_at)
        VALUES (${id}, ${41 + place}, 0, ${`head${41 + place}`}, 'https://github.com/owner/shop/actions/runs/1/job/2',
                'line 1\nline 2', '2027-01-01T00:00:00Z')`;
    }
    return id;
  });

const addCheckTimeout = (issue = 0) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO check_timeouts (repository, task_issue, session, timeout, output, issue, created_at)
      VALUES ('owner/shop', 7, 3, '15m0s', 'slow\n', ${issue}, '2027-01-01T00:00:00Z')`;
  });

const endedAt = (table: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ endedAt: string }>`SELECT ended_at AS endedAt FROM ${sql(table)}`;
    return rows.map((row) => row.endedAt !== "");
  });

describe("jobLogTail", () => {
  it("keeps the last lines that fit the limit", () => {
    assert.strictEqual(jobLogTail("one\ntwo\nthree", 10), "two\nthree");
  });

  it("keeps the end of the last line, with no broken character", () => {
    assert.strictEqual(jobLogTail("aébc", 3), "bc");
    assert.strictEqual(jobLogTail("aébcd", 4), "bcd");
  });

  it("keeps at most 200 lines", () => {
    const lines = Array.from({ length: 300 }, (_, index) => `l${index}`);
    assert.strictEqual(jobLogTail(lines.join("\n"), 100000).split("\n").length, 200);
  });
});

describe("FailureRecords", () => {
  it.effect(
    "stores one check timeout with no local path while the repository has an open record",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        const records = yield* FailureRecords;
        const request = {
          repository: "owner/shop",
          taskIssue: 7,
          session: 3,
          timeout: "15m0s",
          output: "error in /work/tree/a.go and /home/alice/b.go\n",
          worktree: "/work/tree",
        };

        yield* records.recordCheckTimeout(request);
        yield* records.recordCheckTimeout({ ...request, session: 4 });

        assert.deepStrictEqual(
          yield* sql`SELECT task_issue AS taskIssue, session, timeout, output FROM check_timeouts`,
          [
            {
              taskIssue: 7,
              session: 3,
              timeout: "15m0s",
              output: "error in <worktree>/a.go and <home>/b.go\n",
            },
          ],
        );
      }).pipe(Effect.provide(services)),
  );

  it.effect("stores no init failure while the repository has an open break of the CI", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const records = yield* FailureRecords;
      const request = {
        repository: "owner/shop",
        taskIssue: 7,
        session: 3,
        commit: "abc",
        result: "fail",
        output: "boom",
        worktree: "/work/tree",
      };
      yield* sql`INSERT INTO ci_breaks (repository, workflow_id, workflow_name, run_id, run_url, run_attempt, started_at)
        VALUES ('owner/shop', 1, 'CI', 1, 'https://example.test/run', 1, '2027-01-01T00:00:00Z')`;

      yield* records.recordInitFailure(request);
      assert.deepStrictEqual(yield* sql`SELECT id FROM init_failures`, []);

      yield* sql`UPDATE ci_breaks SET ended_at = '2027-01-02T00:00:00Z'`;
      yield* records.recordInitFailure(request);
      yield* records.recordInitFailure({ ...request, session: 4 });
      assert.deepStrictEqual(
        yield* sql`SELECT session, commit_sha AS commitSha, result FROM init_failures`,
        [{ session: 3, commitSha: "abc", result: "fail" }],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "creates the issue of a timeout record with the time limit and the end of the output",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const records = yield* FailureRecords;
        yield* addCheckTimeout();

        yield* records.checkTimeoutIssue("owner/shop");

        const [request] = yield* Ref.get(created);
        assert.strictEqual(request?.title, "Examine the time of the local check of owner/shop");
        assert.strictEqual(request?.kind, "check_timeout");
        assert.strictEqual(request?.start, true);
        assert.strictEqual(
          request?.body,
          "The local check `.mobius/check` did not end in the time limit.\n\nTask issue: https://github.com/owner/shop/issues/7\nSession: 3\nTime limit: 15m0s\n\nEnd of the output:\n\n````\nslow\n````\n",
        );
      }).pipe(Effect.provide(services)),
  );

  it.effect("ends a timeout record when the organization has no maintenance Workstream", () =>
    Effect.gen(function* () {
      yield* reset;
      const records = yield* FailureRecords;
      yield* Ref.set(status, "no-workstream");
      yield* addCheckTimeout();

      yield* records.checkTimeoutIssue("owner/shop");

      assert.deepStrictEqual(yield* endedAt("check_timeouts"), [true]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps a timeout record open while no issue repository is found", () =>
    Effect.gen(function* () {
      yield* reset;
      const records = yield* FailureRecords;
      yield* Ref.set(status, "refused");
      yield* addCheckTimeout();

      yield* records.checkTimeoutIssue("owner/shop");

      assert.deepStrictEqual(yield* endedAt("check_timeouts"), [false]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("ends a timeout record with an issue only when the issue is closed or gone", () =>
    Effect.gen(function* () {
      yield* reset;
      const records = yield* FailureRecords;
      yield* addCheckTimeout(60);

      issues.set(60, { state: "open" });
      yield* records.checkTimeoutIssue("owner/shop");
      issues.set(60, "refused");
      yield* records.checkTimeoutIssue("owner/shop");
      assert.deepStrictEqual(yield* endedAt("check_timeouts"), [false]);

      issues.set(60, { state: "closed" });
      yield* records.checkTimeoutIssue("owner/shop");
      assert.deepStrictEqual(yield* endedAt("check_timeouts"), [true]);
      assert.deepStrictEqual(yield* Ref.get(created), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("creates the issue of an init failure with the time limit of a timeout", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const records = yield* FailureRecords;
      yield* sql`INSERT INTO init_failures (repository, task_issue, session, commit_sha, result, output, created_at)
        VALUES ('owner/shop', 7, 3, 'abc', 'timeout', 'stuck', '2027-01-01T00:00:00Z')`;

      yield* records.initFailureIssue("owner/shop", "15m0s");

      const [request] = yield* Ref.get(created);
      assert.strictEqual(request?.title, "Fix the setup script .mobius/init of owner/shop");
      assert.strictEqual(request?.kind, "init_failure");
      assert.strictEqual(
        request?.body,
        "The setup script `.mobius/init` did not end in the time limit.\n\nRepository: owner/shop\nTask issue: https://github.com/owner/shop/issues/7\nSession: 3\nCommit: abc\nTime limit: 15m0s\n\nEnd of the output:\n\n````\nstuck\n````\n",
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("creates one issue for a failure with two places and none for one place", () =>
    Effect.gen(function* () {
      yield* reset;
      const records = yield* FailureRecords;
      yield* addFailure({ places: 1, test: "TestOne" });
      const two = yield* addFailure({ places: 2 });

      yield* records.ciFailureIssues("owner/shop");

      const all = yield* Ref.get(created);
      assert.strictEqual(all.length, 1);
      assert.strictEqual(all[0]?.id, two);
      assert.strictEqual(all[0]?.kind, "ci_failure");
      assert.strictEqual(all[0]?.title, "Fix the CI failure of TestPlan");
      assert.strictEqual(
        all[0]?.body,
        "The same CI failure occurs in 2 places.\n\nReason: The price is wrong\nTest: TestPlan\n\nPull request: https://github.com/owner/shop/pull/41\nHead: head41\nFailed job: https://github.com/owner/shop/actions/runs/1/job/2\n\n````\nline 1\nline 2\n````\n\nPull request: https://github.com/owner/shop/pull/42\nHead: head42\nFailed job: https://github.com/owner/shop/actions/runs/1/job/2\n\n````\nline 1\nline 2\n````\n",
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("names a failure with no test by its location, else by the start of its reason", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const records = yield* FailureRecords;
      const id = yield* addFailure({ places: 2, test: "" });
      yield* sql`UPDATE ci_failures SET reason = ${"x".repeat(100)} WHERE id = ${id}`;

      yield* records.ciFailureIssues("owner/shop");

      const [request] = yield* Ref.get(created);
      assert.strictEqual(request?.title, `Fix the CI failure of ${"x".repeat(80)}`);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the body of a failure with long lines below the limit of GitHub", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const records = yield* FailureRecords;
      yield* addFailure({ places: 2 });
      yield* sql`UPDATE ci_failure_places SET lines = ${"é".repeat(70000)}`;

      yield* records.ciFailureIssues("owner/shop");

      const [request] = yield* Ref.get(created);
      assert.isBelow(new TextEncoder().encode(request?.body ?? "").length, 60000);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "creates no issue for a failure while the organization has no maintenance Workstream",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const records = yield* FailureRecords;
        yield* Ref.set(status, "no-workstream");
        yield* addFailure({ places: 2 });
        yield* addFailure({ places: 2, test: "TestTwo" });

        yield* records.ciFailureIssues("owner/shop");

        assert.strictEqual((yield* Ref.get(created)).length, 1);
        assert.deepStrictEqual(yield* endedAt("ci_failures"), [false, false]);
      }).pipe(Effect.provide(services)),
  );

  it.effect("updates the branch of each open pull request of a record whose fix merged", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const records = yield* FailureRecords;
      yield* addFailure({ places: 2, issue: 46 });
      yield* sql`INSERT INTO tasks (repository, issue, workstream, state, dispatched_at, pull_request)
        VALUES ('owner/shop', 46, 1, 'ended', '2027-01-01T00:00:00Z', 50)`;
      issues.set(46, { state: "closed" });
      pulls.set(50, { state: "closed", merged: true, sha: "merge" });
      pulls.set(41, { state: "open", merged: false, sha: "head41" });
      pulls.set(42, { state: "open", merged: false, sha: "newer" });

      const result = yield* records.endCiFailures({
        repository: "owner/shop",
        now: "2027-01-03T00:00:00Z",
        updatedAfter: "2027-01-02T00:00:00Z",
      });

      assert.deepStrictEqual(result, { updated: [41], waiting: [], errors: [] });
      assert.deepStrictEqual(updates, [{ number: 41, sha: "head41" }]);
      assert.deepStrictEqual(yield* endedAt("ci_failures"), [true]);
      assert.deepStrictEqual(
        yield* sql`SELECT pull_request AS pullRequest, branch_updated_at AS at FROM ci_failure_places ORDER BY id`,
        [
          { pullRequest: 41, at: "2027-01-03T00:00:00Z" },
          { pullRequest: 42, at: "0001-01-01T00:00:00Z" },
        ],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives the places that wait for the merge commit of an earlier update", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      const records = yield* FailureRecords;
      yield* addFailure({ places: 2, issue: 46 });
      yield* sql`UPDATE ci_failures SET ended_at = '2027-01-02T00:00:00Z'`;
      yield* sql`UPDATE ci_failure_places SET branch_updated_at = '2027-01-02T12:00:00Z' WHERE pull_request = 41`;
      yield* sql`UPDATE ci_failure_places SET branch_updated_at = '2026-12-01T00:00:00Z' WHERE pull_request = 42`;

      const result = yield* records.endCiFailures({
        repository: "owner/shop",
        now: "2027-01-02T12:01:00Z",
        updatedAfter: "2027-01-02T00:00:00Z",
      });

      assert.deepStrictEqual(result, {
        updated: [],
        waiting: [{ pullRequest: 41, head: "head41", branchUpdatedAt: "2027-01-02T12:00:00Z" }],
        errors: [],
      });
      assert.deepStrictEqual(updates, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "ends a record whose issue closed with no merged pull request and updates no branch",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        const records = yield* FailureRecords;
        yield* addFailure({ places: 2, issue: 46 });
        issues.set(46, "gone");
        pulls.set(41, { state: "open", merged: false, sha: "head41" });

        const result = yield* records.endCiFailures({
          repository: "owner/shop",
          now: "2027-01-03T00:00:00Z",
          updatedAfter: "2027-01-02T00:00:00Z",
        });

        assert.deepStrictEqual(result, { updated: [], waiting: [], errors: [] });
        assert.deepStrictEqual(updates, []);
        assert.deepStrictEqual(yield* endedAt("ci_failures"), [true]);
        assert.deepStrictEqual(yield* sql`SELECT branch_updated_at AS at FROM ci_failure_places`, [
          { at: "0001-01-01T00:00:00Z" },
          { at: "0001-01-01T00:00:00Z" },
        ]);
      }).pipe(Effect.provide(services)),
  );

  it.effect("keeps a record open while its issue is open", () =>
    Effect.gen(function* () {
      yield* reset;
      const records = yield* FailureRecords;
      yield* addFailure({ places: 2, issue: 46 });
      issues.set(46, { state: "open" });

      yield* records.endCiFailures({
        repository: "owner/shop",
        now: "2027-01-03T00:00:00Z",
        updatedAfter: "2027-01-02T00:00:00Z",
      });

      assert.deepStrictEqual(yield* endedAt("ci_failures"), [false]);
    }).pipe(Effect.provide(services)),
  );
});
