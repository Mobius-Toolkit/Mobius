import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { ConfigProvider, Effect, Layer, Ref } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import type { CreateRecordIssue } from "../src/api/RecordIssues.ts";
import { CiBreaks } from "../src/CiBreaks.ts";
import { GitHub, type Repository } from "../src/GitHub.ts";
import { GoNotices } from "../src/GoNotices.ts";
import { GoSocket, GoSocketError, type CiTaskRequest } from "../src/GoSocket.ts";
import { IncomingEvents } from "../src/IncomingEvents.ts";
import { RecordIssues } from "../src/RecordIssues.ts";
import { Switches } from "../src/Switches.ts";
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

interface FakeJob {
  readonly id: number;
  readonly name?: string;
  readonly conclusion: string;
  readonly steps?: ReadonlyArray<{ readonly name: string; readonly conclusion: string }>;
}

const github = {
  runs: [] as Array<FakeRun>,
  listStatus: 200,
  workflows: new Map<number, string>(),
  issues: new Map<number, string>(),
  jobs: new Map<string, ReadonlyArray<FakeJob>>(),
  jobLogs: new Map<number, string>(),
  jobLogStatus: 200,
  jobsStatus: 200,
  annotations: new Map<number, ReadonlyArray<string>>(),
  reruns: [] as Array<number>,
  rerunStatus: 201,
  closed: [] as Array<number>,
  forbidden: new Set<number>(),
};

const comments: Array<string> = [];
const created: Array<typeof CreateRecordIssue.Type> = [];
const dispatched: Array<typeof CiTaskRequest.Type> = [];
const started: Array<typeof CiTaskRequest.Type> = [];
const held: Array<string> = [];
const fake = {
  maintenance: { repository: "owner/shop", number: 20, refusal: "" },
  off: { start: false, merge: false, repairs: false },
  implementerFails: false,
};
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
    return github.jobsStatus === 200
      ? jsonResponse({ jobs: github.jobs.get(`${attemptJobs[1]}/${attemptJobs[2]}`) ?? [] })
      : jsonResponse({ message: "Forbidden" }, github.jobsStatus);
  }
  const log = /^\/actions\/jobs\/(\d+)\/logs$/.exec(path);
  if (log !== null) {
    return new Response(null, {
      status: 302,
      headers: { location: `https://logs.test/${log[1]}` },
    });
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
    if (github.forbidden.has(number)) {
      return jsonResponse({ message: "Forbidden" }, 403);
    }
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

const logHost = HttpClient.make((request) => {
  const id = Number(request.url.split("/").pop());
  return Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      new Response(github.jobLogs.get(id) ?? "", { status: github.jobLogStatus }),
    ),
  );
});

const services = CiBreaks.layer.pipe(
  Layer.provide([
    Layer.succeed(HttpClient.HttpClient, logHost),
    Layer.mock(RecordIssues)({
      maintenance: () => Effect.succeed(fake.maintenance),
      create: (request) =>
        Effect.sync(() => created.push(request)).pipe(Effect.as("created" as const)),
    }),
    Layer.mock(Switches)({
      off: Effect.sync(() => fake.off),
      hold: (kind, _repository, issue) => Effect.sync(() => held.push(`${kind} ${issue}`)),
    }),
    Layer.mock(GitHub)({
      repository: () => Effect.succeed(repository),
      repositories: () => Effect.succeed([repository]),
    }),
    Layer.mock(GoSocket)({
      publishCIStops: Ref.update(stops, (count) => count + 1),
      publishWorkstreams: Effect.void,
      dispatchCiTask: (request) => Effect.sync(() => dispatched.push(request)),
      startCiImplementer: (request) =>
        fake.implementerFails
          ? Effect.fail(new GoSocketError({ message: "no start" }))
          : Effect.sync(() => started.push(request)),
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
  yield* sql`DELETE FROM ci_failure_places`;
  yield* sql`DELETE FROM ci_failures`;
  yield* sql`DELETE FROM tasks`;
  yield* sql`DELETE FROM ci_breaks`;
  github.runs = [];
  github.listStatus = 200;
  github.workflows = new Map([[1, "active"]]);
  github.issues.clear();
  github.jobs.clear();
  github.jobLogs.clear();
  github.jobLogStatus = 200;
  github.jobsStatus = 200;
  created.length = 0;
  dispatched.length = 0;
  started.length = 0;
  held.length = 0;
  fake.maintenance = { repository: "owner/shop", number: 20, refusal: "" };
  fake.off = { start: false, merge: false, repairs: false };
  fake.implementerFails = false;
  github.annotations.clear();
  github.reruns = [];
  github.rerunStatus = 201;
  github.closed = [];
  github.forbidden.clear();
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

const insertBreak = (result: string, issue = 0, id = 1) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO ci_breaks (id, repository, workflow_id, workflow_name, run_id, run_url, run_attempt, run_event, rerun_at, result, issue, started_at)
      VALUES (${id}, 'owner/shop', ${id}, 'CI', 10, 'https://github.com/owner/shop/actions/runs/10', 1, 'push', '2027-01-02T10:00:00Z', ${result}, ${issue}, '2027-01-02T10:00:00Z')`;
  });

const failedJobs = (...jobs: ReadonlyArray<FakeJob>) => github.jobs.set("10/1", jobs);

const failedTestJob: FakeJob = {
  id: 901,
  name: "test",
  conclusion: "failure",
  steps: [
    { name: "Set up", conclusion: "success" },
    { name: "Run go test", conclusion: "failure" },
  ],
};

const createIssues = Effect.gen(function* () {
  const breaks = yield* CiBreaks;
  yield* breaks.createIssues("owner/shop");
});

const startTasks = Effect.gen(function* () {
  const breaks = yield* CiBreaks;
  yield* breaks.startTasks("owner/shop");
});

const insertFailure = (issue: number, issueRow: number | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO ci_failures (id, repository, reason, created_at, issue, issue_row) VALUES (1, 'owner/shop', 'Fails.', '2027-01-02T10:00:00Z', ${issue}, ${issueRow})`;
    yield* sql`INSERT INTO ci_failure_places (failure, ci_break, head, job_urls, lines, created_at) VALUES (1, 1, 'abc', '', '', '2027-01-02T10:00:00Z')`;
  });

describe("CiBreaks issues", () => {
  it.effect(
    "creates the issue of a hard break with the failed job, step and log and no start",
    () =>
      Effect.gen(function* () {
        yield* reset;
        yield* insertBreak("hard");
        failedJobs({ id: 900, name: "lint", conclusion: "success", steps: [] }, failedTestJob);
        github.jobLogs.set(901, "ok  internal/store\n--- FAIL: TestPlan\nFAIL\n");

        yield* createIssues;

        assert.strictEqual(created.length, 1);
        const [request] = created;
        assert.strictEqual(request?.title, 'Fix the failed workflow "CI" on main');
        assert.strictEqual(request?.start, false);
        assert.strictEqual(request?.kind, "ci_break");
        assert.strictEqual(request?.id, 1);
        for (const want of [
          'The workflow "CI" failed on main.',
          "Run: https://github.com/owner/shop/actions/runs/10",
          "Attempt: 1",
          "Result of the re-run: hard.",
          "Failed job: test",
          "Failed step: Run go test",
          "--- FAIL: TestPlan",
        ]) {
          assert.include(request?.body, want);
        }
        assert.notInclude(request?.body, "lint");
      }).pipe(Effect.provide(services)),
  );

  it.effect("starts the issue of a flaky break", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("flaky");
      failedJobs(failedTestJob);

      yield* createIssues;

      assert.strictEqual(created[0]?.start, true);
      assert.include(created[0]?.body, "Result of the re-run: flaky.");
      assert.notInclude(created[0]?.body, "End of the job log");
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps two long logs below the limit of GitHub and the end of each log", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard");
      failedJobs(
        {
          id: 910,
          name: "check",
          conclusion: "failure",
          steps: [{ name: "Run check", conclusion: "failure" }],
        },
        {
          id: 911,
          name: "e2e",
          conclusion: "failure",
          steps: [{ name: "Run e2e", conclusion: "failure" }],
        },
      );
      for (const [id, name] of [
        [910, "check"],
        [911, "e2e"],
      ] as const) {
        github.jobLogs.set(
          id,
          Array.from(
            { length: 200 },
            (_, index) => `${name} line ${String(index + 1).padStart(3, "0")} ${"x".repeat(480)}`,
          ).join("\n") + "\n",
        );
      }

      yield* createIssues;

      const body = created[0]?.body ?? "";
      assert.isBelow(new TextEncoder().encode(body).length, 65536);
      for (const want of [
        "Failed job: check",
        "check line 200 ",
        "Failed job: e2e",
        "e2e line 200 ",
      ]) {
        assert.include(body, want);
      }
    }).pipe(Effect.provide(services)),
  );

  it.effect("names the job, the cancelled step and the time limit of a timed out job", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard");
      failedJobs({
        id: 920,
        name: "check / e2e",
        conclusion: "cancelled",
        steps: [
          { name: "Set up job", conclusion: "success" },
          { name: "Install browsers", conclusion: "cancelled" },
        ],
      });
      github.annotations.set(920, ["The job has exceeded the maximum execution time of 15m0s"]);
      github.jobLogs.set(920, "Installing browsers\n");

      yield* createIssues;

      const body = created[0]?.body ?? "";
      for (const want of [
        "Failed job: check / e2e",
        "Failed step: Install browsers",
        "Time limit: The job has exceeded the maximum execution time of 15m0s",
        "Installing browsers",
      ]) {
        assert.include(body, want);
      }
      assert.notInclude(body, "Set up job");
    }).pipe(Effect.provide(services)),
  );

  it.effect("creates no issue without an open maintenance Workstream or an issue repository", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard");
      failedJobs(failedTestJob);
      fake.maintenance = { repository: "owner/shop", number: 0, refusal: "" };

      yield* createIssues;
      fake.maintenance = { repository: "", number: 0, refusal: "No repository." };
      yield* createIssues;
      assert.strictEqual(created.length, 0);

      fake.maintenance = { repository: "owner/shop", number: 20, refusal: "" };
      yield* createIssues;
      assert.strictEqual(created.length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("creates no issue while GitHub refuses the list of jobs or the log", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard");
      failedJobs(failedTestJob);
      github.jobLogs.set(901, "--- FAIL: TestPlan\n");
      github.jobsStatus = 403;

      yield* createIssues;
      github.jobsStatus = 200;
      github.jobLogStatus = 500;
      yield* createIssues;
      assert.strictEqual(created.length, 0);

      github.jobLogStatus = 200;
      yield* createIssues;
      assert.strictEqual(created.length, 1);
      assert.include(created[0]?.body, "--- FAIL: TestPlan");
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives a job with no log when the log host refuses with a 4xx status", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard");
      failedJobs(failedTestJob);
      github.jobLogStatus = 404;

      yield* createIssues;

      assert.include(created[0]?.body, "Failed step: Run go test");
      assert.notInclude(created[0]?.body, "End of the job log");
    }).pipe(Effect.provide(services)),
  );

  it.effect("creates the issue of the other breaks when one break fails", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard", 0, 1);
      yield* insertBreak("hard", 0, 2);
      failedJobs(failedTestJob);
      github.jobLogStatus = 500;
      yield* createIssues;
      assert.strictEqual(created.length, 0);

      github.jobLogStatus = 200;
      yield* createIssues;
      assert.deepStrictEqual(
        created.map((request) => request.id),
        [1, 2],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("waits while a failure with a place of the break has a pending create", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* insertBreak("hard");
      yield* insertFailure(0, 9);
      failedJobs(failedTestJob);

      yield* createIssues;
      assert.strictEqual(created.length, 0);

      yield* sql`UPDATE ci_failures SET issue_row = NULL`;
      yield* createIssues;
      assert.strictEqual(created.length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("takes the open issue of a failure record and publishes the stop of a hard break", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* insertBreak("hard");
      yield* insertFailure(30, null);
      github.issues.set(30, "open");

      yield* createIssues;

      assert.strictEqual(created.length, 0);
      assert.deepStrictEqual(yield* sql`SELECT issue FROM ci_breaks`, [{ issue: 30 }]);
      assert.strictEqual(yield* Ref.get(stops), 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("creates its own issue when the issue of the failure record is closed", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard");
      yield* insertFailure(30, null);
      github.issues.set(30, "closed");
      failedJobs(failedTestJob);

      yield* createIssues;

      assert.strictEqual(created.length, 1);
      assert.strictEqual(yield* Ref.get(stops), 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("creates no issue for a break that has an issue", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard", 30);

      yield* createIssues;

      assert.strictEqual(created.length, 0);
    }).pipe(Effect.provide(services)),
  );
});

describe("CiBreaks tasks", () => {
  it.effect("dispatches the issue of a hard break and starts its Implementer", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard", 30);
      github.issues.set(30, "open");

      yield* startTasks;

      const request = {
        repository: "owner/shop",
        issue: 30,
        workstreamRepository: "owner/shop",
        workstream: 20,
      };
      assert.deepStrictEqual(dispatched, [request]);
      assert.deepStrictEqual(started, [request]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("starts no task for an issue that had a task", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* insertBreak("hard", 30);
      github.issues.set(30, "open");
      yield* sql`INSERT INTO tasks (repository, workstream_repository, issue, workstream, state, dispatched_at, state_at)
        VALUES ('owner/shop', 'owner/shop', 30, 20, 'ended', '2027-01-02T10:00:00Z', '2027-01-02T10:00:00Z')`;

      yield* startTasks;

      assert.strictEqual(dispatched.length, 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("starts no task for a flaky break, a break with no issue or a closed issue", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("flaky", 30, 1);
      yield* insertBreak("hard", 0, 2);
      yield* insertBreak("hard", 31, 3);
      github.issues.set(30, "open");
      github.issues.set(31, "closed");

      yield* startTasks;

      assert.strictEqual(dispatched.length, 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("starts no task until the maintenance Workstream is open", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard", 30);
      github.issues.set(30, "open");
      fake.maintenance = { repository: "owner/shop", number: 0, refusal: "" };
      yield* startTasks;
      fake.maintenance = { repository: "", number: 0, refusal: "No repository." };
      yield* startTasks;
      assert.strictEqual(dispatched.length, 0);

      fake.maintenance = { repository: "owner/shop", number: 20, refusal: "" };
      yield* startTasks;
      assert.strictEqual(dispatched.length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("holds the start while the switch Start or the switch Repairs is off", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard", 30);
      github.issues.set(30, "open");
      fake.off = { start: true, merge: false, repairs: true };
      yield* startTasks;
      fake.off = { start: false, merge: false, repairs: true };
      yield* startTasks;

      assert.deepStrictEqual(held, ["start 30", "repairs 30"]);
      assert.strictEqual(dispatched.length, 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the dispatched task when the Implementer fails to start", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard", 30);
      github.issues.set(30, "open");
      fake.implementerFails = true;

      yield* startTasks;

      assert.strictEqual(dispatched.length, 1);
      assert.strictEqual(started.length, 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("goes on with the next break when GitHub refuses the read of an issue", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard", 30, 1);
      yield* insertBreak("hard", 31, 2);
      github.issues.set(31, "open");
      github.forbidden.add(30);

      yield* startTasks;

      assert.deepStrictEqual(
        dispatched.map((request) => request.issue),
        [31],
      );
    }).pipe(Effect.provide(services)),
  );
});

describe("CiBreaks stops", () => {
  it.effect("gives the issues of the open hard breaks that have an issue", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard", 30, 1);
      yield* insertBreak("hard", 0, 2);
      yield* insertBreak("flaky", 31, 3);
      const breaks = yield* CiBreaks;

      assert.deepStrictEqual(yield* breaks.stop("owner/shop"), [30]);
      assert.deepStrictEqual(yield* breaks.stop("owner/other"), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds the number 0 for an open hard break with no issue and an open diagnosis", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* insertBreak("hard", 0, 1);
      yield* sql`INSERT INTO ci_diagnoses (repository, pull_request, ci_break, head, created_at)
        VALUES ('owner/shop', 0, 1, 'abc', '2027-01-02T10:00:00Z')`;
      const breaks = yield* CiBreaks;

      assert.deepStrictEqual(yield* breaks.stop("owner/shop"), [0]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("lists the stops of the breaks with an issue and ends them with the break", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* insertBreak("hard", 30, 1);
      yield* insertBreak("hard", 0, 2);
      yield* insertBreak("flaky", 31, 3);
      const breaks = yield* CiBreaks;

      assert.deepStrictEqual(yield* breaks.stops, [
        {
          repository: "owner/shop",
          branch: "main",
          workflow: "CI",
          runUrl: "https://github.com/owner/shop/actions/runs/10",
          issue: 30,
          issueUrl: "https://github.com/owner/shop/issues/30",
        },
      ]);

      yield* sql`UPDATE ci_breaks SET ended_at = '2027-01-02T11:00:00Z' WHERE id = 1`;
      assert.deepStrictEqual(yield* breaks.stops, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a start of another issue and names the issue of the stop", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* insertBreak("hard", 30, 1);
      const breaks = yield* CiBreaks;

      assert.strictEqual(yield* breaks.stopRefusal("owner/shop", 30), "");
      assert.strictEqual(
        yield* breaks.stopRefusal("owner/shop", 31),
        "Mobius started no task: the CI of main has a hard break. Fix it first in https://github.com/owner/shop/issues/30.",
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("tells that the task issue of the break is not made yet", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* insertBreak("hard", 0, 1);
      yield* sql`INSERT INTO ci_diagnoses (repository, pull_request, ci_break, head, created_at)
        VALUES ('owner/shop', 0, 1, 'abc', '2027-01-02T10:00:00Z')`;
      const breaks = yield* CiBreaks;

      assert.strictEqual(
        yield* breaks.stopRefusal("owner/shop", 31),
        "Mobius started no task: the CI of main has a hard break. Mobius makes its task issue.",
      );
    }).pipe(Effect.provide(services)),
  );
});
