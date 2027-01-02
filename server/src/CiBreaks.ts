import { Clock, Context, DateTime, Duration, Effect, Layer, Option, Schema } from "effect";
import { HttpClient } from "effect/http";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { CiStop, ReadCiBreaksResult } from "./api/CiBreaks.ts";
import {
  branchWorkflowRuns,
  checkRunAnnotations,
  closeIssue,
  GitHub,
  type GitHubError,
  isGone,
  issue as readIssue,
  jobLog,
  refusedByGitHub,
  rerunFailedJobs,
  type Repository,
  runAttemptJobs,
  type UnknownRepository,
  workflowRun,
  workflowState,
} from "./GitHub.ts";
import type { GoNotFound } from "./GoNotices.ts";
import { GoNotices } from "./GoNotices.ts";
import { GoSocket, type GoSocketError } from "./GoSocket.ts";
import { byteLength, issueBodyBytes, jobLogTail } from "./FailureRecords.ts";
import { IncomingEvents } from "./IncomingEvents.ts";
import { RecordIssues } from "./RecordIssues.ts";
import { Switches } from "./Switches.ts";

// The longest age of a failed run to start a CI break.
const maxBreakRunAge = Duration.hours(24);

// The start of the message of the annotation that GitHub adds to a job that passed its time limit. GitHub gives such a
// job, its run and its step the conclusion cancelled, as it does for a cancel by a newer push.
const timeLimitPrefix = "The job has exceeded the maximum execution time";

const logSection = (log: string) => `\nEnd of the job log:\n\n\`\`\`\`\n${log}\n\`\`\`\`\n`;

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

interface Run {
  readonly id: number;
  readonly workflowId: number;
  readonly name: string;
  readonly url: string;
  readonly status: string;
  readonly conclusion: string;
  readonly event: string;
  readonly createdAt: number;
  readonly attempt: number;
  readonly headRepository: string;
  readonly headSha: string;
}

const CiBreak = Schema.Struct({
  id: Schema.Int,
  workflowId: Schema.Int,
  workflowName: Schema.String,
  runId: Schema.Int,
  runUrl: Schema.String,
  runAttempt: Schema.Int,
  runEvent: Schema.String,
  rerunAt: Schema.String,
  result: Schema.String,
  issue: Schema.Int,
});

interface End {
  readonly result: string;
  readonly endedRunId: number;
}

const ignoredBreakEvent = (event: string) =>
  event === "workflow_dispatch" || event === "repository_dispatch";

const failedRunConclusion = (conclusion: string) =>
  conclusion === "failure" || conclusion === "timed_out" || conclusion === "startup_failure";

// newestWorkflowRuns keeps the run with the highest id of each workflow.
const newestWorkflowRuns = (runs: ReadonlyArray<Run>) => {
  const newest = new Map<number, Run>();
  for (const run of runs) {
    const current = newest.get(run.workflowId);
    if (current === undefined || run.id > current.id) {
      newest.set(run.workflowId, run);
    }
  }
  return newest;
};

const toRun = (raw: {
  readonly id: number | bigint;
  readonly workflow_id: number | bigint;
  readonly name?: string | null;
  readonly html_url: string;
  readonly status: string | null;
  readonly conclusion: string | null;
  readonly event: string;
  readonly created_at: string;
  readonly run_attempt?: number;
  readonly head_repository?: { readonly full_name: string } | null;
  readonly head_sha: string;
}): Run => ({
  id: Number(raw.id),
  workflowId: Number(raw.workflow_id),
  name: raw.name ?? "",
  url: raw.html_url,
  status: raw.status ?? "",
  conclusion: raw.conclusion ?? "",
  event: raw.event,
  createdAt: Option.match(DateTime.make(raw.created_at), {
    onNone: () => 0,
    onSome: DateTime.toEpochMillis,
  }),
  attempt: raw.run_attempt ?? 0,
  headRepository: raw.head_repository?.full_name ?? "",
  headSha: raw.head_sha,
});

// refusedAs gives the value when GitHub refuses the call with a 4xx status, for example for a missing permission.
const refusedAs = <A, R>(value: A, effect: Effect.Effect<A, GitHubError, R>) =>
  effect.pipe(
    Effect.catchTag("GitHubError", (error) =>
      refusedByGitHub(error) ? Effect.succeed(value) : Effect.fail(error),
    ),
  );

// failedBreakStep gives the name of the first failed step of the job. A job that passed its time limit has no failed
// step, so the first cancelled step is the one.
const failedBreakStep = (
  job: {
    readonly steps?: ReadonlyArray<{
      readonly name: string;
      readonly conclusion: string | null;
    }>;
  },
  timeLimit: string,
) =>
  job.steps?.find(
    (step) =>
      failedRunConclusion(step.conclusion ?? "") ||
      (timeLimit !== "" && step.conclusion === "cancelled"),
  )?.name ?? "";

// newerRunRuns tells whether a run of the workflow of the break with an id above the failed run is queued or in
// progress.
const newerRunRuns = (byId: ReadonlyMap<number, Run>, ciBreak: typeof CiBreak.Type) =>
  [...byId.values()].some(
    (run) =>
      run.workflowId === ciBreak.workflowId &&
      run.id > ciBreak.runId &&
      (run.status === "queued" || run.status === "in_progress"),
  );

export class CiBreaks extends Context.Service<
  CiBreaks,
  {
    // read keeps the breaks of the CI of the default branch of the repository. A break of a workflow starts when its
    // newest completed run failed, the run has not the event workflow_dispatch or repository_dispatch, and GitHub created
    // it within 24 hours of now. Mobius runs the failed jobs of that run again one time. The result of the break is flaky
    // when the new attempt passes, and hard when it fails. While a newer run of the workflow is queued or in progress,
    // Mobius does not run the failed jobs again, because the new attempt can cancel that run (a concurrency group of
    // the workflow). A hard break ends when a newer run of the workflow passes, or when a later attempt of the failed
    // run passes. When GitHub refuses the list of runs with a 4xx status (for example with no permission), Mobius skips
    // the CI for this poll. A workflow whose newest failed run already had a break, also an ended one, starts a new
    // break only with a newer failed run. A run that passed the time limit of a job counts as a failed run. It adds the
    // diagnosis of each break that has a result and no issue and no diagnosis yet, when the run of the break is in the
    // list of runs. The head of a diagnosis is the head commit of the failed run.
    readonly read: (request: {
      readonly repository: string;
      readonly now: string;
    }) => Effect.Effect<
      typeof ReadCiBreaksResult.Type,
      DatabaseError | GitHubError | UnknownRepository | GoSocketError | GoNotFound
    >;
    // createIssues creates the task issue of each break of the repository that needs one: a hard break that is open, and
    // a flaky break. The issue goes below the maintenance Workstream of the organization, with the label mobius:ready
    // only for a flaky break. An organization with no open maintenance Workstream, or with no issue repository that
    // Mobius can find, gets no issue, and the next poll tries again. A break whose issue fails gets a log line, and the
    // next poll tries it again. It does not stop the other breaks. When an open failure record with a place of the break
    // has an issue that is open, the break takes that issue and Mobius creates none. When GitHub refuses the list of jobs,
    // Mobius creates no issue.
    readonly createIssues: (
      repository: string,
    ) => Effect.Effect<void, DatabaseError | GitHubError | UnknownRepository | GoSocketError>;
    // startTasks dispatches the task issue of each open hard break that never had a task, and starts its Implementer at
    // once, also with Autopilot off. An issue that had a task, also an ended one, gets no new start. When the Implementer
    // fails to start, the task stays dispatched, and the Lead can start it. A switch that is off holds the start.
    readonly startTasks: (
      repository: string,
    ) => Effect.Effect<void, DatabaseError | GitHubError | UnknownRepository | GoSocketError>;
    // stop gives the task issue numbers of the open hard breaks of the repository that have an issue, also an issue
    // that is not below the Workstream yet. While it has some, Mobius starts no task in the repository except these
    // issues. An open hard break with no issue and an open diagnosis also starts the stop: the list then holds the
    // number 0, which is no issue.
    readonly stop: (repository: string) => Effect.Effect<ReadonlyArray<number>, DatabaseError>;
    // stops gives the open hard breaks that have a task issue, in the order of the repositories and then of the break
    // ids. Each one stops the dispatch of its repository.
    readonly stops: Effect.Effect<ReadonlyArray<typeof CiStop.Type>, DatabaseError>;
    // stopRefusal gives the refusal for a start of a task of the issue while the stop of the repository is on, or an
    // empty text.
    readonly stopRefusal: (
      repository: string,
      issue: number,
    ) => Effect.Effect<string, DatabaseError | UnknownRepository>;
  }
>()("mobius/server/CiBreaks") {
  static readonly layer = Layer.effect(
    CiBreaks,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const goSocket = yield* GoSocket;
      const goNotices = yield* GoNotices;
      const incomingEvents = yield* IncomingEvents;
      const recordIssues = yield* RecordIssues;
      const switches = yield* Switches;
      const http = yield* HttpClient.HttpClient;

      const openBreaks = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String }),
        Result: CiBreak,
        execute: (row) => sql`
          SELECT id, workflow_id AS workflowId, workflow_name AS workflowName, run_id AS runId, run_url AS runUrl,
                 run_attempt AS runAttempt, run_event AS runEvent, rerun_at AS rerunAt, result, issue
          FROM ci_breaks WHERE repository = ${row.repository} AND ended_at = '' ORDER BY id`,
      });

      const breaksToDiagnose = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String }),
        Result: Schema.Struct({ id: Schema.Int, runId: Schema.Int }),
        execute: (row) => sql`
          SELECT id, run_id AS runId FROM ci_breaks
          WHERE repository = ${row.repository} AND issue = 0 AND issue_row IS NULL
            AND (result = 'flaky' OR result = 'hard' AND ended_at = '')
            AND NOT EXISTS (SELECT 1 FROM ci_diagnoses WHERE ci_diagnoses.ci_break = ci_breaks.id)
          ORDER BY id`,
      });

      const addDiagnosis = SqlSchema.void({
        Request: Schema.Struct({
          repository: Schema.String,
          ciBreak: Schema.Int,
          head: Schema.String,
          createdAt: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO ci_diagnoses (repository, pull_request, ci_break, head, created_at)
          VALUES (${row.repository}, 0, ${row.ciBreak}, ${row.head}, ${row.createdAt})
          ON CONFLICT (repository, pull_request, ci_break, head) DO NOTHING`,
      });

      const newestBreakRun = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, workflowId: Schema.Int }),
        Result: Schema.Struct({ runId: Schema.Int }),
        execute: (row) => sql`
          SELECT CAST(COALESCE(MAX(run_id), 0) AS INTEGER) AS runId FROM ci_breaks
          WHERE repository = ${row.repository} AND workflow_id = ${row.workflowId}`,
      });

      const addBreak = SqlSchema.void({
        Request: Schema.Struct({
          repository: Schema.String,
          workflowId: Schema.Int,
          workflowName: Schema.String,
          runId: Schema.Int,
          runUrl: Schema.String,
          runAttempt: Schema.Int,
          runEvent: Schema.String,
          rerunAt: Schema.String,
          result: Schema.String,
          startedAt: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO ci_breaks (repository, workflow_id, workflow_name, run_id, run_url, run_attempt, run_event, rerun_at, result, started_at)
          VALUES (${row.repository}, ${row.workflowId}, ${row.workflowName}, ${row.runId}, ${row.runUrl}, ${row.runAttempt},
                  ${row.runEvent}, ${row.rerunAt}, ${row.result}, ${row.startedAt})`,
      });

      const setRunEvent = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, event: Schema.String }),
        execute: (row) => sql`UPDATE ci_breaks SET run_event = ${row.event} WHERE id = ${row.id}`,
      });

      const setResult = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, result: Schema.String }),
        execute: (row) => sql`UPDATE ci_breaks SET result = ${row.result} WHERE id = ${row.id}`,
      });

      const setRerun = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, rerunAt: Schema.String }),
        execute: (row) => sql`UPDATE ci_breaks SET rerun_at = ${row.rerunAt} WHERE id = ${row.id}`,
      });

      const endBreak = SqlSchema.void({
        Request: Schema.Struct({
          id: Schema.Int,
          result: Schema.String,
          endedRunId: Schema.Int,
          endedAt: Schema.String,
        }),
        execute: (row) => sql`
          UPDATE ci_breaks SET result = ${row.result}, ended_run_id = ${row.endedRunId}, ended_at = ${row.endedAt}
          WHERE id = ${row.id}`,
      });

      const sharedWithPullRequest = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, issue: Schema.Int }),
        Result: Schema.Struct({ found: Schema.Int }),
        execute: (row) => sql`
          SELECT 1 AS found FROM ci_failures JOIN ci_failure_places ON ci_failure_places.failure = ci_failures.id
          WHERE ci_failures.repository = ${row.repository} AND ci_failures.ended_at = '' AND ci_failures.issue = ${row.issue}
            AND ci_failure_places.pull_request != 0
          LIMIT 1`,
      });

      const breaksWithoutIssue = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String }),
        Result: CiBreak,
        execute: (row) => sql`
          SELECT id, workflow_id AS workflowId, workflow_name AS workflowName, run_id AS runId, run_url AS runUrl,
                 run_attempt AS runAttempt, run_event AS runEvent, rerun_at AS rerunAt, result, issue
          FROM ci_breaks
          WHERE repository = ${row.repository} AND issue = 0 AND issue_row IS NULL
            AND (result = 'flaky' OR result = 'hard' AND ended_at = '')
            AND NOT EXISTS (SELECT 1 FROM ci_diagnoses WHERE ci_diagnoses.ci_break = ci_breaks.id AND ci_diagnoses.ended_at = '')
            AND NOT EXISTS (
              SELECT 1 FROM ci_failures JOIN ci_failure_places ON ci_failure_places.failure = ci_failures.id
              WHERE ci_failure_places.ci_break = ci_breaks.id AND ci_failures.issue = 0
                AND ci_failures.issue_row IS NOT NULL AND ci_failures.ended_at = ''
            )
          ORDER BY id`,
      });

      const openHardBreaks = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String }),
        Result: CiBreak,
        execute: (row) => sql`
          SELECT id, workflow_id AS workflowId, workflow_name AS workflowName, run_id AS runId, run_url AS runUrl,
                 run_attempt AS runAttempt, run_event AS runEvent, rerun_at AS rerunAt, result, issue
          FROM ci_breaks WHERE repository = ${row.repository} AND ended_at = '' AND result = 'hard' ORDER BY id`,
      });

      const openStopBreaks = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({
          repository: Schema.String,
          workflowName: Schema.String,
          runUrl: Schema.String,
          issue: Schema.Int,
        }),
        execute: () => sql`
          SELECT repository, workflow_name AS workflowName, run_url AS runUrl, issue FROM ci_breaks
          WHERE ended_at = '' AND result = 'hard' AND issue != 0 ORDER BY repository, id`,
      });

      const hasDiagnosingBreak = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String }),
        Result: Schema.Struct({ found: Schema.Int }),
        execute: (row) => sql`
          SELECT 1 AS found FROM ci_breaks JOIN ci_diagnoses ON ci_diagnoses.ci_break = ci_breaks.id
          WHERE ci_breaks.repository = ${row.repository} AND ci_breaks.issue = 0 AND ci_breaks.result = 'hard'
            AND ci_breaks.ended_at = '' AND ci_diagnoses.ended_at = ''
          LIMIT 1`,
      });

      const failureIssue = SqlSchema.findAll({
        Request: Schema.Struct({ id: Schema.Int }),
        Result: Schema.Struct({ issue: Schema.Int }),
        execute: (row) => sql`
          SELECT ci_failures.issue AS issue FROM ci_failures
          JOIN ci_failure_places ON ci_failure_places.failure = ci_failures.id
          WHERE ci_failure_places.ci_break = ${row.id} AND ci_failures.issue != 0 AND ci_failures.ended_at = ''
          ORDER BY ci_failures.id LIMIT 1`,
      });

      const setBreakIssue = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int, issue: Schema.Int }),
        execute: (row) => sql`UPDATE ci_breaks SET issue = ${row.issue} WHERE id = ${row.id}`,
      });

      const hasTask = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, issue: Schema.Int }),
        Result: Schema.Struct({ found: Schema.Int }),
        execute: (row) => sql`
          SELECT 1 AS found FROM tasks WHERE repository = ${row.repository} AND issue = ${row.issue}`,
      });

      const deleteOwnWrite = SqlSchema.void({
        Request: Schema.Struct({ id: Schema.Int }),
        execute: (row) => sql`DELETE FROM own_writes WHERE id = ${row.id}`,
      });

      const nowText = DateTime.now.pipe(Effect.map(DateTime.formatIso));

      // jobTimeLimit gives the message of the annotation of a job that passed its time limit, or "" for another job. A
      // 4xx answer of GitHub for the annotations gives "".
      const jobTimeLimit = Effect.fn("CiBreaks.jobTimeLimit")(function* (
        repository: Repository,
        job: { readonly id: number | bigint; readonly conclusion: string | null },
      ) {
        if (job.conclusion !== "cancelled") {
          return "";
        }
        const annotations = yield* refusedAs([], checkRunAnnotations(repository, Number(job.id)));
        return (
          annotations.find((annotation) => annotation.message?.startsWith(timeLimitPrefix))
            ?.message ?? ""
        );
      });

      // attemptTimedOut tells whether a job of the attempt of the run passed its time limit.
      const attemptTimedOut = Effect.fn("CiBreaks.attemptTimedOut")(function* (
        repository: Repository,
        run: number,
        attempt: number,
      ) {
        const jobs = yield* refusedAs([], runAttemptJobs(repository, run, attempt));
        for (const job of jobs) {
          if ((yield* jobTimeLimit(repository, job)) !== "") {
            return true;
          }
        }
        return false;
      });

      // ciBreakBody gives the body of the issue of the break: the run, the result of the re-run, and each failed job of
      // the failed attempt with its failed step and the end of its log. The body has less than issueBodyBytes bytes: a
      // long log loses its first lines. A job log that GitHub refuses with a 4xx status, for example an expired log, gives
      // a job with no log.
      const ciBreakBody = Effect.fn("CiBreaks.body")(function* (
        repository: Repository,
        ciBreak: typeof CiBreak.Type,
      ) {
        const jobs = yield* runAttemptJobs(repository, ciBreak.runId, ciBreak.runAttempt);
        const result =
          ciBreak.result === "flaky"
            ? "Result of the re-run: flaky. The re-run of the failed jobs passed.\n"
            : "Result of the re-run: hard. One of these causes applies: the re-run of the failed jobs failed, GitHub refused the re-run, or a newer run of the workflow failed.\n";
        const head = `The workflow "${ciBreak.workflowName}" failed on ${repository.defaultBranch}.\n\nRun: ${ciBreak.runUrl}\nAttempt: ${ciBreak.runAttempt}\n\n${result}`;
        const sections: Array<string> = [];
        const logs: Array<string> = [];
        let used = byteLength(head);
        for (const job of jobs) {
          const timeLimit = yield* jobTimeLimit(repository, job);
          if (timeLimit === "" && !failedRunConclusion(job.conclusion ?? "")) {
            continue;
          }
          const step = failedBreakStep(job, timeLimit);
          const section =
            `\nFailed job: ${job.name}\n` +
            (step === "" ? "" : `Failed step: ${step}\n`) +
            (timeLimit === "" ? "" : `Time limit: ${timeLimit}\n`);
          sections.push(section);
          const log = yield* refusedAs(
            "",
            jobLog(repository, Number(job.id)).pipe(
              Effect.provideService(HttpClient.HttpClient, http),
            ),
          );
          logs.push(log.replace(/\n+$/, ""));
          used += byteLength(section) + byteLength(logSection(""));
        }
        const limit = Math.floor(Math.max(0, issueBodyBytes - used) / sections.length);
        return sections.reduce(
          (body, section, index) =>
            body +
            section +
            (logs[index] === "" ? "" : logSection(jobLogTail(logs[index] ?? "", limit))),
          head,
        );
      });

      // createIssue creates the issue of the break. The send of the create stores its number in the break and in each
      // open failure record with a place of the break and no issue.
      const createIssue = Effect.fn("CiBreaks.createIssue")(function* (
        repository: Repository,
        ciBreak: typeof CiBreak.Type,
      ) {
        const [shared] = yield* database(failureIssue({ id: ciBreak.id }));
        if (shared !== undefined) {
          const found = yield* readIssue(repository, shared.issue).pipe(
            Effect.catchTag("GitHubError", (error) =>
              refusedByGitHub(error)
                ? Effect.logWarning("Mobius cannot read the issue of a failure record").pipe(
                    Effect.annotateLogs({
                      repository: repository.fullName,
                      issue: shared.issue,
                      error: String(error.cause),
                    }),
                    Effect.as("refused" as const),
                  )
                : Effect.fail(error),
            ),
          );
          if (found === "refused") {
            return;
          }
          if (Option.isSome(found) && found.value.state === "open") {
            yield* database(setBreakIssue({ id: ciBreak.id, issue: shared.issue }));
            if (ciBreak.result === "hard") {
              yield* goSocket.publishCIStops;
            }
            return;
          }
        }
        const body = yield* ciBreakBody(repository, ciBreak).pipe(
          Effect.catchTag("GitHubError", (error) =>
            refusedByGitHub(error)
              ? Effect.logWarning("Mobius cannot read the jobs of a CI break").pipe(
                  Effect.annotateLogs({
                    repository: repository.fullName,
                    run: ciBreak.runId,
                    error: String(error.cause),
                  }),
                  Effect.as(undefined),
                )
              : Effect.fail(error),
          ),
        );
        if (body === undefined) {
          return;
        }
        yield* recordIssues.create({
          repository: repository.fullName,
          title: `Fix the failed workflow "${ciBreak.workflowName}" on ${repository.defaultBranch}`,
          body,
          start: ciBreak.result === "flaky",
          kind: "ci_break",
          id: ciBreak.id,
        });
      });

      const createIssues = Effect.fn("CiBreaks.createIssues")(function* (name: string) {
        const repository = yield* github.repository(name);
        const breaks = yield* database(breaksWithoutIssue({ repository: repository.fullName }));
        if (breaks.length === 0) {
          return;
        }
        const workstream = yield* recordIssues.maintenance(repository.owner);
        if (workstream.refusal !== "") {
          yield* Effect.logWarning("Mobius cannot find the maintenance Workstream").pipe(
            Effect.annotateLogs({ repository: repository.fullName, refusal: workstream.refusal }),
          );
          return;
        }
        if (workstream.number === 0) {
          return;
        }
        for (const ciBreak of breaks) {
          yield* createIssue(repository, ciBreak).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Mobius cannot create the issue of a CI break").pipe(
                Effect.annotateLogs({
                  repository: repository.fullName,
                  ciBreak: ciBreak.id,
                  error: String(error),
                }),
              ),
            ),
          );
        }
      });

      // heldBySwitch records the issue as held work and tells true when the switch Start is off, or the switch Repairs is
      // off: the issue is the issue of a CI break.
      const heldBySwitch = Effect.fn("CiBreaks.heldBySwitch")(function* (
        repository: string,
        issue: number,
      ) {
        const off = yield* switches.off;
        if (off.start) {
          yield* switches.hold("start", repository, issue);
          return true;
        }
        if (off.repairs) {
          yield* switches.hold("repairs", repository, issue);
          return true;
        }
        return false;
      });

      const startTasks = Effect.fn("CiBreaks.startTasks")(function* (name: string) {
        const repository = yield* github.repository(name);
        const breaks = yield* database(openHardBreaks({ repository: repository.fullName }));
        for (const ciBreak of breaks) {
          if (ciBreak.issue === 0) {
            continue;
          }
          const had = yield* database(
            hasTask({ repository: repository.fullName, issue: ciBreak.issue }),
          );
          if (had.length > 0) {
            continue;
          }
          const workstream = yield* recordIssues.maintenance(repository.owner);
          if (workstream.refusal !== "") {
            yield* Effect.logWarning("Mobius cannot find the maintenance Workstream").pipe(
              Effect.annotateLogs({ repository: repository.fullName, refusal: workstream.refusal }),
            );
            return;
          }
          if (workstream.number === 0) {
            return;
          }
          const found = yield* readIssue(repository, ciBreak.issue).pipe(
            Effect.catchTag("GitHubError", (error) =>
              refusedByGitHub(error)
                ? Effect.logWarning("Mobius cannot read the issue of a CI break").pipe(
                    Effect.annotateLogs({
                      repository: repository.fullName,
                      issue: ciBreak.issue,
                      error: String(error.cause),
                    }),
                    Effect.as(Option.none()),
                  )
                : Effect.fail(error),
            ),
          );
          if (Option.isNone(found) || found.value.state !== "open") {
            continue;
          }
          if (yield* heldBySwitch(repository.fullName, ciBreak.issue)) {
            continue;
          }
          const request = {
            repository: repository.fullName,
            issue: ciBreak.issue,
            workstreamRepository: workstream.repository,
            workstream: workstream.number,
          };
          yield* goSocket.dispatchCiTask(request);
          yield* goSocket.startCiImplementer(request).pipe(
            Effect.catchTag("GoSocketError", (error) =>
              Effect.logWarning("Mobius cannot start the Implementer of a CI break").pipe(
                Effect.annotateLogs({
                  repository: repository.fullName,
                  issue: ciBreak.issue,
                  error: error.message,
                }),
              ),
            ),
          );
        }
      });

      // markTimedOutRuns gives the runs where the newest run of a workflow has the conclusion timed_out when the run is
      // completed, is cancelled, has an id above the newest break run of its workflow, and one of its jobs passed its time
      // limit. A 4xx answer of GitHub for the jobs or the annotations means that the run is not timed out.
      const markTimedOutRuns = Effect.fn("CiBreaks.markTimedOutRuns")(function* (
        repository: Repository,
        runs: ReadonlyArray<Run>,
      ) {
        const timedOut = new Set<number>();
        for (const run of newestWorkflowRuns(runs).values()) {
          if (run.status !== "completed" || run.conclusion !== "cancelled") {
            continue;
          }
          const [newest] = yield* database(
            newestBreakRun({ repository: repository.fullName, workflowId: run.workflowId }),
          );
          if (run.id <= (newest?.runId ?? 0)) {
            continue;
          }
          if (yield* attemptTimedOut(repository, run.id, run.attempt)) {
            timedOut.add(run.id);
          }
        }
        return runs.map((run) =>
          timedOut.has(run.id) ? { ...run, conclusion: "timed_out" } : run,
        );
      });

      const endCiBreak = Effect.fn("CiBreaks.endCiBreak")(function* (
        ciBreak: typeof CiBreak.Type,
        end: End,
      ) {
        yield* database(
          endBreak({
            id: ciBreak.id,
            result: end.result,
            endedRunId: end.endedRunId,
            endedAt: yield* nowText,
          }),
        );
        if (ciBreak.issue !== 0 && end.result === "hard") {
          yield* goSocket.publishCIStops;
        }
      });

      // breakRunEvent gives the event of the failed run of the break: the event of the run when the list of runs has it,
      // else the stored event. A break with no stored event reads the run from GitHub one time and stores its event.
      // handled is true when the break ended because GitHub does not find the run, or when GitHub refuses the read with
      // another 4xx status (the next poll tries again).
      const breakRunEvent = Effect.fn("CiBreaks.breakRunEvent")(function* (
        repository: Repository,
        ciBreak: typeof CiBreak.Type,
        run: Run | undefined,
      ) {
        let event = run === undefined ? ciBreak.runEvent : run.event;
        if (event === "") {
          const found = yield* workflowRun(repository, ciBreak.runId).pipe(
            Effect.catchTag("GitHubError", (error) =>
              refusedByGitHub(error) ? Effect.succeed(undefined) : Effect.fail(error),
            ),
          );
          if (found === undefined) {
            return { event: "", handled: true };
          }
          if (Option.isNone(found)) {
            yield* endCiBreak(ciBreak, { result: ciBreak.result, endedRunId: 0 });
            return { event: "", handled: true };
          }
          event = found.value.event;
        }
        if (ciBreak.runEvent === "") {
          yield* database(setRunEvent({ id: ciBreak.id, event }));
        }
        return { event, handled: false };
      });

      // closeBreakIssue closes the task issue of the break with a comment that links to the passed run, when the issue is
      // open. It tells whether the issue needs no more close: it is closed, or GitHub does not find it. A 4xx answer of
      // GitHub is no error, and the break stays open until the next poll tries again.
      const closeBreakIssue = Effect.fn("CiBreaks.closeBreakIssue")(function* (
        repository: Repository,
        ciBreak: typeof CiBreak.Type,
        passed: Run,
      ) {
        const number = ciBreak.issue;
        const closing = Effect.gen(function* () {
          const found = yield* readIssue(repository, number);
          if (Option.isNone(found) || found.value.state === "closed") {
            return true;
          }
          const ownWrite = yield* database(
            incomingEvents.addOwnWrite(repository.fullName, number, "state", "", "closed"),
          );
          yield* closeIssue(repository, number, "completed").pipe(
            Effect.tapError(() => database(deleteOwnWrite({ id: ownWrite }))),
          );
          const changed = yield* goSocket.setCopiedIssueState(
            repository.fullName,
            number,
            "closed",
          );
          if (changed > 0) {
            yield* goSocket.publishWorkstreams;
          }
          yield* goNotices.postComment(
            repository.fullName,
            number,
            `The workflow "${ciBreak.workflowName}" passed again on ${repository.defaultBranch} in the run ${passed.url}. Mobius closes this issue.`,
          );
          return true;
        });
        return yield* closing.pipe(
          Effect.catchTag("GitHubError", (error) => {
            if (isGone(error.cause)) {
              return Effect.succeed(true);
            }
            return refusedByGitHub(error)
              ? Effect.logWarning("Mobius cannot close the issue of a CI break").pipe(
                  Effect.annotateLogs({
                    repository: repository.fullName,
                    issue: number,
                    error: String(error.cause),
                  }),
                  Effect.as(false),
                )
              : Effect.fail(error);
          }),
        );
      });

      // breakIssueClosed tells whether the task issue number of a hard break is closed, or GitHub does not find it. A 4xx
      // answer of GitHub is no error, and the break stays open until the next poll tries again.
      const breakIssueClosed = Effect.fn("CiBreaks.breakIssueClosed")(function* (
        repository: Repository,
        number: number,
      ) {
        return yield* readIssue(repository, number).pipe(
          Effect.map((found) => Option.isNone(found) || found.value.state === "closed"),
          Effect.catchTag("GitHubError", (error) =>
            refusedByGitHub(error)
              ? Effect.logWarning("Mobius cannot read the issue of a CI break").pipe(
                  Effect.annotateLogs({
                    repository: repository.fullName,
                    issue: number,
                    error: String(error.cause),
                  }),
                  Effect.as(false),
                )
              : Effect.fail(error),
          ),
        );
      });

      // advanceBreak runs the failed jobs again when Mobius did not do it yet, no newer run of the workflow passed or
      // failed and no newer run of the workflow is queued or in progress (the break then waits with no result). A newer
      // failed run makes the break hard with no re-run. It stores the result of the new attempt, and ends the break when a
      // newer run of the workflow passed. A hard break also ends when a later attempt of the failed run passed: the list
      // of runs gives the newest attempt of each run. An open break of a run with the event workflow_dispatch or
      // repository_dispatch ends with no ended run, also when the run is not in the list of runs. An open break whose
      // workflow is no longer active on the default branch (GitHub answers 404, or the workflow state is not active) ends
      // with no ended run when the workflow has no completed run newer than the failed run in the list of runs. A new
      // attempt that completes with a conclusion other than success, cancelled and skipped, and a newer failed run, make
      // the break hard. A cancelled or skipped attempt (a newer push cancels it) gives no result: the next completed run
      // of the workflow decides the break, unless a job of the attempt passed its time limit: then the attempt failed.
      // Mobius stores the mark of the re-run after the call, so a run that already has a new attempt (for example after a
      // stop between the call and the mark) is not run again. When GitHub refuses the call with a 4xx status (for example
      // with no permission, or for a run older than 30 days), the failure stays a failure, so the break is hard. Another
      // error returns, and the next poll tries again. A hard break that ends with a passed run closes its open task issue
      // first, unless an open failure record with a place on a pull request has the same issue: the issue then closes
      // only with its fix. A hard break with a task issue also ends when that issue is closed or GitHub does not find it,
      // with no ended run.
      const advanceBreak = Effect.fn("CiBreaks.advanceBreak")(function* (
        repository: Repository,
        start: typeof CiBreak.Type,
        byId: ReadonlyMap<number, Run>,
        newest: Run | undefined,
      ) {
        let ciBreak = start;
        const run = byId.get(ciBreak.runId);
        const { event, handled } = yield* breakRunEvent(repository, ciBreak, run);
        if (handled) {
          return;
        }
        const ended = (end: Partial<End> = {}) =>
          endCiBreak(ciBreak, { result: ciBreak.result, endedRunId: 0, ...end });
        if (ignoredBreakEvent(event)) {
          return yield* ended();
        }
        const rerunNow = () =>
          nowText.pipe(
            Effect.flatMap((rerunAt) => database(setRerun({ id: ciBreak.id, rerunAt }))),
          );
        const newerThanBreak = newest !== undefined && newest.id > ciBreak.runId;
        let passed = newerThanBreak && newest.conclusion === "success" ? newest : undefined;
        if (ciBreak.rerunAt === "") {
          if (passed !== undefined) {
            return yield* ended({ endedRunId: passed.id });
          }
          if (newerRunRuns(byId, ciBreak)) {
            return;
          }
          if (newerThanBreak && failedRunConclusion(newest.conclusion)) {
            yield* database(setResult({ id: ciBreak.id, result: "hard" }));
            return yield* rerunNow();
          }
          if ((yield* workflowState(repository, ciBreak.workflowId)) !== "active") {
            return yield* ended();
          }
          if (run === undefined || run.attempt <= ciBreak.runAttempt) {
            const refused = yield* rerunFailedJobs(repository, ciBreak.runId).pipe(
              Effect.as(false),
              Effect.catchTag("GitHubError", (error) =>
                refusedByGitHub(error) ? Effect.succeed(true) : Effect.fail(error),
              ),
            );
            if (refused) {
              yield* database(setResult({ id: ciBreak.id, result: "hard" }));
            }
          }
          return yield* rerunNow();
        }
        passed =
          passed ??
          (newest !== undefined && newest.id === ciBreak.runId && newest.conclusion === "success"
            ? newest
            : undefined);
        const rerunEnded =
          run !== undefined &&
          run.status === "completed" &&
          run.attempt > ciBreak.runAttempt &&
          run.conclusion !== "skipped";
        let rerunCompleted = rerunEnded && run.conclusion !== "cancelled";
        if (ciBreak.result === "" && rerunEnded && !rerunCompleted) {
          rerunCompleted = yield* attemptTimedOut(repository, run.id, run.attempt);
        }
        if (
          ciBreak.result === "" &&
          rerunCompleted &&
          run !== undefined &&
          run.conclusion === "success"
        ) {
          return yield* endCiBreak(ciBreak, { result: "flaky", endedRunId: run.id });
        }
        const newerFailed = newerThanBreak && failedRunConclusion(newest.conclusion);
        if (ciBreak.result === "" && (rerunCompleted || newerFailed)) {
          ciBreak = { ...ciBreak, result: "hard" };
          yield* database(setResult({ id: ciBreak.id, result: ciBreak.result }));
        }
        if (passed !== undefined) {
          if (ciBreak.result === "hard" && ciBreak.issue !== 0) {
            const shared = yield* database(
              sharedWithPullRequest({ repository: repository.fullName, issue: ciBreak.issue }),
            );
            if (shared.length === 0 && !(yield* closeBreakIssue(repository, ciBreak, passed))) {
              return;
            }
          }
          return yield* ended({ endedRunId: passed.id });
        }
        if (ciBreak.result === "hard" && ciBreak.issue !== 0) {
          if (yield* breakIssueClosed(repository, ciBreak.issue)) {
            return yield* ended();
          }
        }
        const hasNewer = newerThanBreak || newerRunRuns(byId, ciBreak);
        if (!hasNewer && (yield* workflowState(repository, ciBreak.workflowId)) !== "active") {
          return yield* ended();
        }
      });

      const startBreak = Effect.fn("CiBreaks.startBreak")(function* (
        repository: Repository,
        run: Run,
      ) {
        const startedAt = yield* nowText;
        const again = run.attempt > 1;
        yield* database(
          addBreak({
            repository: repository.fullName,
            workflowId: run.workflowId,
            workflowName: run.name,
            runId: run.id,
            runUrl: run.url,
            runAttempt: run.attempt,
            runEvent: run.event,
            rerunAt: again ? startedAt : "",
            result: again ? "hard" : "",
            startedAt,
          }),
        );
      });

      const diagnoseBreaks = Effect.fn("CiBreaks.diagnoseBreaks")(function* (
        repository: Repository,
        byId: ReadonlyMap<number, Run>,
      ) {
        const breaks = yield* database(breaksToDiagnose({ repository: repository.fullName }));
        for (const ciBreak of breaks) {
          const run = byId.get(ciBreak.runId);
          if (run === undefined) {
            continue;
          }
          yield* database(
            addDiagnosis({
              repository: repository.fullName,
              ciBreak: ciBreak.id,
              head: run.headSha,
              createdAt: yield* nowText,
            }),
          );
        }
      });

      const read = Effect.fn("CiBreaks.read")(function* (request: {
        readonly repository: string;
        readonly now: string;
      }) {
        const repository = yield* github.repository(request.repository);
        const listed = yield* branchWorkflowRuns(repository, repository.defaultBranch).pipe(
          Effect.catchTag("GitHubError", (error) =>
            refusedByGitHub(error) ? Effect.succeed(undefined) : Effect.fail(error),
          ),
        );
        if (listed === undefined) {
          return { skipped: true };
        }
        const nowMillis = yield* Option.match(DateTime.make(request.now), {
          onNone: () => Clock.currentTimeMillis,
          onSome: (time) => Effect.succeed(DateTime.toEpochMillis(time)),
        });
        const own = listed.map(toRun).filter((run) => run.headRepository === repository.fullName);
        const runs = yield* markTimedOutRuns(repository, own);
        const byId = new Map(runs.map((run) => [run.id, run]));
        const newest = newestWorkflowRuns(
          runs.filter(
            (run) =>
              run.status === "completed" &&
              run.conclusion !== "cancelled" &&
              run.conclusion !== "skipped",
          ),
        );
        const breaks = yield* database(openBreaks({ repository: repository.fullName }));
        const open = new Set<number>();
        for (const ciBreak of breaks) {
          open.add(ciBreak.workflowId);
          yield* advanceBreak(repository, ciBreak, byId, newest.get(ciBreak.workflowId));
        }
        for (const [workflow, run] of newest) {
          if (open.has(workflow) || !failedRunConclusion(run.conclusion)) {
            continue;
          }
          if (
            ignoredBreakEvent(run.event) ||
            nowMillis - run.createdAt > Duration.toMillis(maxBreakRunAge)
          ) {
            continue;
          }
          const [newestRun] = yield* database(
            newestBreakRun({ repository: repository.fullName, workflowId: workflow }),
          );
          if (run.id <= (newestRun?.runId ?? 0)) {
            continue;
          }
          yield* startBreak(repository, run);
        }
        yield* diagnoseBreaks(repository, byId);
        return { skipped: false };
      });

      const stop = Effect.fn("CiBreaks.stop")(function* (name: string) {
        const breaks = yield* database(openHardBreaks({ repository: name }));
        const issues = new Set(
          breaks.flatMap((ciBreak) => (ciBreak.issue === 0 ? [] : [ciBreak.issue])),
        );
        const diagnosing = yield* database(hasDiagnosingBreak({ repository: name }));
        if (diagnosing.length > 0) {
          issues.add(0);
        }
        return [...issues].toSorted((a, b) => a - b);
      });

      const stops = database(openStopBreaks()).pipe(
        Effect.flatMap((breaks) =>
          github.repositories().pipe(
            Effect.map((repositories) =>
              breaks.map((ciBreak) => ({
                repository: ciBreak.repository,
                branch:
                  repositories.find((candidate) => candidate.fullName === ciBreak.repository)
                    ?.defaultBranch ?? "",
                workflow: ciBreak.workflowName,
                runUrl: ciBreak.runUrl,
                issue: ciBreak.issue,
                issueUrl: `https://github.com/${ciBreak.repository}/issues/${ciBreak.issue}`,
              })),
            ),
          ),
        ),
      );

      const stopRefusal = Effect.fn("CiBreaks.stopRefusal")(function* (
        name: string,
        issue: number,
      ) {
        const issues = yield* stop(name);
        if (issues.length === 0 || issues.includes(issue)) {
          return "";
        }
        const repository = yield* github.repository(name);
        const links = issues
          .filter((stopped) => stopped !== 0)
          .map((stopped) => `https://github.com/${name}/issues/${stopped}`);
        if (links.length === 0) {
          return `Mobius started no task: the CI of ${repository.defaultBranch} has a hard break. Mobius makes its task issue.`;
        }
        return `Mobius started no task: the CI of ${repository.defaultBranch} has a hard break. Fix it first in ${links.join(", ")}.`;
      });

      return CiBreaks.of({ read, createIssues, startTasks, stop, stops, stopRefusal });
    }),
  );
}
