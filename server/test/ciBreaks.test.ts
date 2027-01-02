import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { ConfigProvider, Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { CiBreaks } from "../src/CiBreaks.ts";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GoNotices } from "../src/GoNotices.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { IncomingEvents } from "../src/IncomingEvents.ts";
import { testDatabase } from "./testDatabase.ts";

interface FakeRun {
  readonly id: number;
  readonly workflow_id: number;
  readonly name: string;
  readonly html_url: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly event: string;
  readonly created_at: string;
  readonly run_attempt: number;
  readonly head_repository: { readonly full_name: string };
  readonly head_sha: string;
}

const now = "2027-01-02T12:00:00Z";

const run = (changes: Partial<FakeRun> = {}): FakeRun => ({
  id: 10,
  workflow_id: 1,
  name: "CI",
  html_url: "https://github.com/owner/shop/actions/runs/10",
  status: "completed",
  conclusion: "failure",
  event: "push",
  created_at: "2027-01-02T10:00:00Z",
  run_attempt: 1,
  head_repository: { full_name: "owner/shop" },
  head_sha: "abc",
  ...changes,
});

const github = {
  runs: [] as Array<FakeRun>,
  listStatus: 200,
  workflows: new Map<number, string>(),
  issues: new Map<number, string>(),
  jobs: new Map<string, ReadonlyArray<{ readonly id: number; readonly conclusion: string }>>(),
  annotations: new Map<number, ReadonlyArray<string>>(),
  reruns: [] as Array<number>,
  rerunStatus: 201,
  closed: [] as Array<number>,
};

const comments: Array<string> = [];
const stops = Ref.makeUnsafe(0);
const copiedStates: Array<string> = [];

const jsonResponse = (body: unknown, code = 200) =>
  new Response(JSON.stringify(body), {
    status: code,
    headers: { "content-type": "application/json" },
  });

const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
  const address = new URL(String(url));
  const method = init?.method ?? "GET";
  const path = address.pathname.replace("/repos/owner/shop", "");
  if (path === "/actions/runs" && method === "GET") {
    return github.listStatus === 200
      ? jsonResponse({ workflow_runs: github.runs })
      : jsonResponse({ message: "Forbidden" }, github.listStatus);
  }
  const workflow = /^\/actions\/workflows\/(\d+)$/.exec(path);
  if (workflow !== null) {
    const state = github.workflows.get(Number(workflow[1]));
    return state === undefined
      ? jsonResponse({ message: "Not Found" }, 404)
      : jsonResponse({ state });
  }
  const rerun = /^\/actions\/runs\/(\d+)\/rerun-failed-jobs$/.exec(path);
  if (rerun !== null) {
    github.reruns.push(Number(rerun[1]));
    return jsonResponse({}, github.rerunStatus);
  }
  const attemptJobs = /^\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/.exec(path);
  if (attemptJobs !== null) {
    return jsonResponse({ jobs: github.jobs.get(`${attemptJobs[1]}/${attemptJobs[2]}`) ?? [] });
  }
  const one = /^\/actions\/runs\/(\d+)$/.exec(path);
  if (one !== null) {
    const found = github.runs.find((candidate) => candidate.id === Number(one[1]));
    return found === undefined ? jsonResponse({ message: "Not Found" }, 404) : jsonResponse(found);
  }
  const annotations = /^\/check-runs\/(\d+)\/annotations$/.exec(path);
  if (annotations !== null) {
    const messages = github.annotations.get(Number(annotations[1])) ?? [];
    return jsonResponse(messages.map((message) => ({ message })));
  }
  const issue = /^\/issues\/(\d+)$/.exec(path);
  if (issue !== null) {
    const number = Number(issue[1]);
    const state = github.issues.get(number);
    if (state === undefined) {
      return jsonResponse({ message: "Not Found" }, 404);
    }
    if (method === "PATCH") {
      github.closed.push(number);
      github.issues.set(number, "closed");
    }
    return jsonResponse({ number, state: github.issues.get(number) });
  }
  return jsonResponse({ message: "Not Found" }, 404);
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

const services = CiBreaks.layer.pipe(
  Layer.provide([
    Layer.mock(GitHub)({ repository: () => Effect.succeed(repository) }),
    Layer.mock(GoSocket)({
      publishCIStops: Ref.update(stops, (count) => count + 1),
      publishWorkstreams: Effect.void,
      setCopiedIssueState: (_repository, _number, state) =>
        Effect.sync(() => copiedStates.push(state)).pipe(Effect.as(1)),
    }),
    Layer.mock(GoNotices)({
      postComment: (_repository, _number, text) => Effect.sync(() => comments.push(text)),
    }),
    Layer.mock(IncomingEvents)({ addOwnWrite: () => Effect.succeed(1) }),
    ConfigProvider.layer(ConfigProvider.fromUnknown({})),
  ]),
  Layer.provideMerge(database),
);

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM ci_diagnoses`;
  yield* sql`DELETE FROM ci_breaks`;
  github.runs = [];
  github.listStatus = 200;
  github.workflows = new Map([[1, "active"]]);
  github.issues.clear();
  github.jobs.clear();
  github.annotations.clear();
  github.reruns = [];
  github.rerunStatus = 201;
  github.closed = [];
  comments.length = 0;
  copiedStates.length = 0;
  yield* Ref.set(stops, 0);
});

const read = Effect.gen(function* () {
  const breaks = yield* CiBreaks;
  return yield* breaks.read({ repository: "owner/shop", now });
});

const rows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    runId: number;
    result: string;
    rerun: number;
    endedRunId: number;
    ended: number;
    event: string;
  }>`SELECT run_id AS runId, result, rerun_at <> '' AS rerun, ended_run_id AS endedRunId,
            ended_at <> '' AS ended, run_event AS event FROM ci_breaks ORDER BY id`;
});

describe("CiBreaks", () => {
  it.effect("starts a break for a failed run and runs its failed jobs again one time", () =>
    Effect.gen(function* () {
      yield* reset;
      github.runs = [run()];

      assert.deepStrictEqual(yield* read, { skipped: false });
      yield* read;
      yield* read;

      assert.deepStrictEqual(github.reruns, [10]);
      assert.deepStrictEqual(yield* rows, [
        { runId: 10, result: "", rerun: 1, endedRunId: 0, ended: 0, event: "push" },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("ends the break as flaky with a diagnosis when the new attempt passes", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      github.runs = [run()];
      yield* read;
      yield* read;

      github.runs = [run({ run_attempt: 2, conclusion: "success" })];
      yield* read;

      assert.deepStrictEqual(yield* rows, [
        { runId: 10, result: "flaky", rerun: 1, endedRunId: 10, ended: 1, event: "push" },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT head, ci_break AS ciBreak FROM ci_diagnoses`, [
        { head: "abc", ciBreak: 1 },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "gives a hard break when the new attempt fails, and a newer passed run closes its issue",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        github.runs = [run()];
        yield* read;
        yield* read;
        github.runs = [run({ run_attempt: 2 })];
        yield* read;
        assert.strictEqual((yield* rows)[0]?.result, "hard");

        yield* sql`UPDATE ci_breaks SET issue = 5`;
        github.issues.set(5, "open");
        github.runs = [
          run({
            id: 11,
            conclusion: "success",
            html_url: "https://github.com/owner/shop/actions/runs/11",
          }),
          run({ run_attempt: 2 }),
        ];
        yield* read;

        assert.deepStrictEqual(github.closed, [5]);
        assert.deepStrictEqual(comments, [
          'The workflow "CI" passed again on main in the run https://github.com/owner/shop/actions/runs/11. Mobius closes this issue.',
        ]);
        assert.deepStrictEqual(copiedStates, ["closed"]);
        assert.deepStrictEqual(yield* rows, [
          { runId: 10, result: "hard", rerun: 1, endedRunId: 11, ended: 1, event: "push" },
        ]);
        assert.strictEqual(yield* Ref.get(stops), 1);
      }).pipe(Effect.provide(services)),
  );

  it.effect(
    "keeps the break open while an open failure record of a pull request has the issue",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        github.runs = [run({ run_attempt: 2 })];
        yield* sql`INSERT INTO ci_breaks (repository, workflow_id, workflow_name, run_id, run_url, run_attempt, run_event, rerun_at, result, issue, started_at)
        VALUES ('owner/shop', 1, 'CI', 10, 'u', 1, 'push', '2027-01-02T10:00:00Z', 'hard', 5, '2027-01-02T10:00:00Z')`;
        const [failure] = yield* sql<{ id: number }>`
        INSERT INTO ci_failures (repository, reason, test, location, issue, created_at)
        VALUES ('owner/shop', 'r', 't', '', 5, '2027-01-02T10:00:00Z') RETURNING id`;
        yield* sql`INSERT INTO ci_failure_places (failure, pull_request, ci_break, head, job_urls, lines, created_at)
        VALUES (${failure?.id ?? 0}, 41, 0, 'h', '', '', '2027-01-02T10:00:00Z')`;
        github.issues.set(5, "open");
        github.runs = [run({ id: 11, conclusion: "success" }), run({ run_attempt: 2 })];

        yield* read;

        assert.deepStrictEqual(github.closed, []);
        assert.deepStrictEqual(yield* rows, [
          { runId: 10, result: "hard", rerun: 1, endedRunId: 11, ended: 1, event: "push" },
        ]);
      }).pipe(Effect.provide(services)),
  );

  it.effect("skips the CI when GitHub refuses the list of runs", () =>
    Effect.gen(function* () {
      yield* reset;
      github.runs = [run()];
      github.listStatus = 403;

      assert.deepStrictEqual(yield* read, { skipped: true });
      assert.deepStrictEqual(yield* rows, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("starts no break for an old run, a manual run or a run of a fork", () =>
    Effect.gen(function* () {
      yield* reset;
      github.runs = [
        run({ id: 10, workflow_id: 1, created_at: "2027-01-01T11:00:00Z" }),
        run({ id: 11, workflow_id: 2, event: "workflow_dispatch" }),
        run({ id: 12, workflow_id: 3, head_repository: { full_name: "fork/shop" } }),
        run({ id: 13, workflow_id: 4, status: "in_progress", conclusion: null }),
      ];

      yield* read;

      assert.deepStrictEqual(yield* rows, []);
      assert.deepStrictEqual(github.reruns, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives a hard break when GitHub refuses the re-run", () =>
    Effect.gen(function* () {
      yield* reset;
      github.runs = [run()];
      github.rerunStatus = 403;

      yield* read;
      yield* read;

      assert.deepStrictEqual(yield* rows, [
        { runId: 10, result: "hard", rerun: 1, endedRunId: 0, ended: 0, event: "push" },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("runs the failed jobs again at the next read after a server error", () =>
    Effect.gen(function* () {
      yield* reset;
      github.runs = [run()];
      yield* read;
      github.rerunStatus = 500;
      const failure = yield* Effect.flip(read);
      assert.strictEqual(failure._tag, "GitHubError");
      assert.deepStrictEqual(yield* rows, [
        { runId: 10, result: "", rerun: 0, endedRunId: 0, ended: 0, event: "push" },
      ]);

      github.rerunStatus = 201;
      yield* read;

      assert.deepStrictEqual(github.reruns, [10, 10]);
      assert.strictEqual((yield* rows)[0]?.rerun, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("makes the break hard with no re-run when a newer run failed", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO ci_breaks (repository, workflow_id, workflow_name, run_id, run_url, run_attempt, run_event, started_at)
        VALUES ('owner/shop', 1, 'CI', 10, 'u', 1, 'push', '2027-01-02T10:00:00Z')`;
      github.runs = [run({ id: 11 }), run({ id: 10 })];

      yield* read;

      assert.deepStrictEqual(github.reruns, []);
      assert.deepStrictEqual(yield* rows, [
        { runId: 10, result: "hard", rerun: 1, endedRunId: 0, ended: 0, event: "push" },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("holds the re-run while a newer run is in progress", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO ci_breaks (repository, workflow_id, workflow_name, run_id, run_url, run_attempt, run_event, started_at)
        VALUES ('owner/shop', 1, 'CI', 10, 'u', 1, 'push', '2027-01-02T10:00:00Z')`;
      github.runs = [run({ id: 11, status: "in_progress", conclusion: null }), run({ id: 10 })];

      yield* read;

      assert.deepStrictEqual(github.reruns, []);
      assert.strictEqual((yield* rows)[0]?.rerun, 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("counts a cancelled run that passed the time limit of a job as a failed run", () =>
    Effect.gen(function* () {
      yield* reset;
      github.runs = [run({ conclusion: "cancelled" })];
      github.jobs.set("10/1", [{ id: 100, conclusion: "cancelled" }]);
      github.annotations.set(100, ["The job has exceeded the maximum execution time of 5m0s"]);

      yield* read;
      yield* read;

      assert.deepStrictEqual(github.reruns, [10]);
      assert.strictEqual((yield* rows).length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("starts no break for a cancelled run with no time limit annotation", () =>
    Effect.gen(function* () {
      yield* reset;
      github.runs = [run({ conclusion: "cancelled" })];
      github.jobs.set("10/1", [{ id: 100, conclusion: "cancelled" }]);
      github.annotations.set(100, ["Canceling since a higher priority waiting request exists"]);

      yield* read;

      assert.deepStrictEqual(github.reruns, []);
      assert.deepStrictEqual(yield* rows, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("ends a break whose workflow is not active anymore", () =>
    Effect.gen(function* () {
      yield* reset;
      github.runs = [run()];
      yield* read;
      yield* read;
      github.workflows.set(1, "disabled_manually");

      yield* read;

      assert.deepStrictEqual(yield* rows, [
        { runId: 10, result: "", rerun: 1, endedRunId: 0, ended: 1, event: "push" },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "ends a break of a manual run that the list of runs does not have, and it reads the run once",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO ci_breaks (repository, workflow_id, workflow_name, run_id, run_url, run_attempt, started_at)
        VALUES ('owner/shop', 1, 'CI', 10, 'u', 1, '2027-01-02T10:00:00Z')`;
        github.runs = [];

        yield* read;
        assert.deepStrictEqual(yield* rows, [
          { runId: 10, result: "", rerun: 0, endedRunId: 0, ended: 1, event: "" },
        ]);
      }).pipe(Effect.provide(services)),
  );

  it.effect("ends a hard break when its task issue is closed and it publishes the stop", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO ci_breaks (repository, workflow_id, workflow_name, run_id, run_url, run_attempt, run_event, rerun_at, result, issue, started_at)
        VALUES ('owner/shop', 1, 'CI', 10, 'u', 1, 'push', '2027-01-02T10:00:00Z', 'hard', 5, '2027-01-02T10:00:00Z')`;
      github.runs = [run({ run_attempt: 2 })];
      github.issues.set(5, "closed");

      yield* read;

      assert.strictEqual((yield* rows)[0]?.ended, 1);
      assert.strictEqual(yield* Ref.get(stops), 1);
    }).pipe(Effect.provide(services)),
  );
});
