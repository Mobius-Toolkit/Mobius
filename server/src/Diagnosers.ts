import { Clock, Context, DateTime, Effect, FileSystem, Layer, Option, Schema, Scope } from "effect";
import { HttpClient } from "effect/http";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import { program } from "./acp/Command.ts";
import { AcpRunner } from "./AcpRunner.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import {
  DiagnoserFailed,
  type DiagnoserSettings,
  type EndedDiagnosisRequest,
  type PullRequestDiagnosisRequest,
  type ReportedFailure,
  type StartDiagnoser,
} from "./api/Diagnosers.ts";
import { type OpenBinding, type OpenSpec } from "./api/SessionOpen.ts";
import { Harness, SessionFailed, type PromptTurn } from "./api/Sessions.ts";
import { Git } from "./Git.ts";
import { GitLock } from "./GitLock.ts";
import {
  checkRunAnnotations,
  checkRuns,
  GitHub,
  type GitHubError,
  jobLog,
  pullRequest as readPullRequest,
  refusedByGitHub,
  runAttemptJobs,
  workflowRuns,
  type Repository,
} from "./GitHub.ts";
import { GoResearchers } from "./GoResearchers.ts";
import { McpHost } from "./McpHost.ts";
import { RepositoryFiles } from "./RepositoryFiles.ts";
import { Session } from "./Session.ts";
import { SessionBinding } from "./SessionBinding.ts";
import { SessionEnd } from "./SessionEnd.ts";
import { SessionHolds } from "./SessionHolds.ts";
import { SessionOpen } from "./SessionOpen.ts";
import { Steps } from "./Steps.ts";

// failureLines is the number of lines of a failure that Mobius keeps in a place.
const failureLines = 100;

const checkRunName = "Mobius";
const githubActions = "github-actions";

// timeLimitPrefix starts the message of the annotation that GitHub adds to a job that passed its time limit.
const timeLimitPrefix = "The job has exceeded the maximum execution time";

const causedSentence = " The change of the pull request caused this failure.\n";
const notCausedSentence = " The change of the pull request did not cause this failure.\n";
const recordLine = /  Record (\d+)\.\n/g;
const openIssueSentence = (issue: number) =>
  `  The open issue #${issue} holds this failure. Do not fix it in this task.\n`;

const notCausedSteps = (defaultBranch: string) => `
For each failure that the change of the pull request did not cause:
1. When a commit of origin/${defaultBranch} already fixed the test (git log HEAD..origin/${defaultBranch} -- <test file>), merge origin/${defaultBranch}, and write no second fix.
2. When the newest runs of ${defaultBranch} fail the same test (gh run list --branch ${defaultBranch}), do not fix the test in this task.
3. When the reason of the failure names an open issue, do not fix the test, and make no commit for it.
4. Fix the test only when the log and the code show its cause.
5. Else make no commit. Then Mobius runs the failed jobs again one time.
`;

const diagnosisSection = (reasons: string, defaultBranch: string) =>
  reasons === ""
    ? ""
    : `\nDiagnosis of the failed jobs:\n${reasons}${
        reasons.includes(notCausedSentence) ? notCausedSteps(defaultBranch) : ""
      }`;

const DiagnosisRow = Schema.Struct({
  id: Schema.Int,
  repository: Schema.String,
  pullRequest: Schema.Int,
  ciBreak: Schema.Int,
  head: Schema.String,
  reasons: Schema.String,
  session: Schema.NullOr(Schema.Int),
  endedAt: Schema.String,
});

const FailureRow = Schema.Struct({
  id: Schema.Int,
  issue: Schema.Int,
});

const OpenFailureRow = Schema.Struct({
  id: Schema.Int,
  reason: Schema.String,
  test: Schema.String,
  location: Schema.String,
  places: Schema.Int,
});

const BreakRow = Schema.Struct({
  runId: Schema.Int,
  runUrl: Schema.String,
  runAttempt: Schema.Int,
});

const IdRow = Schema.Struct({ id: Schema.Int });

type CheckRun = {
  readonly id: number | bigint;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly html_url: string | null;
  readonly app?: { readonly slug?: string } | null;
};

type WorkflowRun = {
  readonly id: number | bigint;
  readonly workflow_id: number | bigint;
  readonly status: string | null;
  readonly conclusion: string | null;
  readonly run_attempt?: number;
};

type Job = {
  readonly id: number | bigint;
  readonly name: string;
  readonly html_url: string | null;
  readonly conclusion: string | null;
  readonly steps?: ReadonlyArray<{ readonly name: string; readonly conclusion: string | null }>;
};

const failedConclusion = (conclusion: string | null) =>
  conclusion === "failure" || conclusion === "timed_out" || conclusion === "cancelled";

const failedRunConclusion = (conclusion: string | null) =>
  conclusion === "failure" || conclusion === "timed_out" || conclusion === "startup_failure";

const failedWorkflowRun = (run: WorkflowRun) =>
  run.status === "completed" &&
  (failedConclusion(run.conclusion) || run.conclusion === "startup_failure");

// newestWorkflowRuns keeps the run with the highest id of each workflow, as the check runs keep the latest run of each
// name. An older run that a newer run replaced, for example a cancelled one, does not count.
const newestWorkflowRuns = (runs: ReadonlyArray<WorkflowRun>) => {
  const newest = new Map<number | bigint, WorkflowRun>();
  for (const run of runs) {
    const current = newest.get(run.workflow_id);
    if (current === undefined || run.id > current.id) {
      newest.set(run.workflow_id, run);
    }
  }
  return [...newest.values()];
};

const failedStepName = (job: Job) =>
  job.steps?.find((step) => failedRunConclusion(step.conclusion))?.name ?? "";

// A job that passed its time limit has no failed step, so the first cancelled step is the one.
const failedBreakStep = (job: Job, timeLimit: string) =>
  job.steps?.find(
    (step) =>
      failedRunConclusion(step.conclusion) || (timeLimit !== "" && step.conclusion === "cancelled"),
  )?.name ?? "";

const hungError = "the agent had no activity after the last retry";

const nanoseconds = Clock.currentTimeNanos.pipe(Effect.map((nanos) => nanos.toString()));

const describe = (error: { readonly _tag: string; readonly error?: string }) =>
  error.error ?? String(error);

const query = <A, R>(effect: Effect.Effect<A, SqlError.SqlError | Schema.SchemaError, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const refused = (text: string) => ({ text: "", refused: text });

const ownerOf = (repository: string) => repository.slice(0, repository.indexOf("/"));

type Attempt = {
  readonly row: number;
  readonly binding: typeof OpenBinding.Type;
  readonly level: string;
  readonly dir: string;
  acp: string;
  key: string;
  copied: boolean;
  waiting: boolean;
  ended: boolean;
};

type Reported = {
  readonly jobUrls: string;
  readonly failures: Set<string>;
};

type Outcome = "ended" | "moved";
const ended: Outcome = "ended";
const moved: Outcome = "moved";

const promptTurn = (
  spec: typeof OpenSpec.Type,
  attempt: Attempt,
  settings: typeof DiagnoserSettings.Type,
  text: string,
): typeof PromptTurn.Type => ({
  text,
  images: [],
  followsRole: attempt.level === "role",
  dir: attempt.dir,
  subject: subjectOf(spec, attempt),
  limits: settings.limits,
  texts: settings.texts,
});

const subjectOf = (spec: typeof OpenSpec.Type, attempt: Attempt) => ({
  task: 0,
  issue: spec.issue,
  workstream: spec.workstream,
  organization: spec.organization,
  repository: spec.repository,
  role: spec.role,
  harness: attempt.binding.harness,
  model: attempt.binding.model,
  effort: attempt.binding.effort,
});

const logged = <A, E extends { readonly _tag: string; readonly error?: string }>(
  what: string,
  effect: Effect.Effect<A, E>,
) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.logWarning(`Diagnoser: ${what} failed`).pipe(
        Effect.annotateLogs({ error: describe(error) }),
      ),
    ),
  );

// refusedAsEmpty gives the value none for a call that GitHub refuses with a 4xx status.
const refusedAsEmpty = <A, R>(effect: Effect.Effect<A, GitHubError, R>) =>
  effect.pipe(
    Effect.map(Option.some),
    Effect.catchTag("GitHubError", (error) =>
      refusedByGitHub(error) ? Effect.succeed(Option.none<A>()) : Effect.fail(error),
    ),
  );

// A Diagnoser reads the failed jobs of a head commit in a worktree that is detached at that head, and reports each
// failure that it finds. One worker of a repository runs one Diagnoser at a time, for the oldest diagnosis with no end.
export class Diagnosers extends Context.Service<
  Diagnosers,
  {
    // start starts the worker of the repository, when none runs. A diagnosis that the worker misses stays open, and the
    // poll of its task starts the worker again.
    readonly start: (request: typeof StartDiagnoser.Type) => Effect.Effect<void>;
    // pullRequestDiagnosis gives the section of the items of a fix round with the diagnosis of the failed head of the
    // pull request. waits tells that the round waits while the Diagnoser of the head has not ended. A head with no row
    // gets a row and a worker. The section is empty when the Diagnoser reported no failure.
    readonly pullRequestDiagnosis: (
      request: typeof PullRequestDiagnosisRequest.Type,
    ) => Effect.Effect<{ readonly section: string; readonly waits: boolean }, DatabaseError>;
    // endedDiagnosis gives the section of the diagnosis of an ended Diagnoser of the head. It waits for no Diagnoser and
    // starts none.
    readonly endedDiagnosis: (
      request: typeof EndedDiagnosisRequest.Type,
    ) => Effect.Effect<string, DatabaseError>;
    // reportFailure saves one failure that the Diagnoser found in the place of its session. The place is the pull
    // request and the head of the diagnosis. The failure goes in the reasons of the diagnosis, which the fix round
    // reads. A failure that the pull request did not cause also goes in a record, and so does each failure of a break of
    // the default branch. The record is the one that same_record names, else an open record with the same test and
    // location, else a new record. It gives the refusal text when the call is refused.
    readonly reportFailure: (
      session: number,
      failure: typeof ReportedFailure.Type,
    ) => Effect.Effect<
      { readonly text: string; readonly refused: string },
      DatabaseError | DiagnoserFailed
    >;
  }
>()("mobius/server/Diagnosers") {
  static readonly layer = Layer.effect(
    Diagnosers,
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const http = yield* HttpClient.HttpClient;
      const runner = yield* AcpRunner;
      const mcpHost = yield* McpHost;
      const session = yield* Session;
      const sessionBinding = yield* SessionBinding;
      const sessionEnd = yield* SessionEnd;
      const holds = yield* SessionHolds;
      const sessionOpen = yield* SessionOpen;
      const steps = yield* Steps;
      const go = yield* GoResearchers;
      const files = yield* RepositoryFiles;
      const github = yield* GitHub;
      const git = yield* Git;
      const lock = yield* GitLock;

      const workers = new Set<string>();
      const reported = new Map<number, Reported>();

      const getDiagnosis = SqlSchema.findOneOption({
        Request: Schema.Struct({
          repository: Schema.String,
          pullRequest: Schema.Int,
          head: Schema.String,
        }),
        Result: DiagnosisRow,
        execute: ({ repository, pullRequest: number, head }) =>
          sql`SELECT id, repository, pull_request AS pullRequest, ci_break AS ciBreak, head, reasons, session, ended_at AS endedAt FROM ci_diagnoses WHERE repository = ${repository} AND pull_request = ${number} AND ci_break = 0 AND head = ${head}`,
      });

      const addDiagnosis = SqlSchema.void({
        Request: Schema.Struct({
          repository: Schema.String,
          pullRequest: Schema.Int,
          head: Schema.String,
          createdAt: Schema.String,
        }),
        execute: ({ repository, pullRequest: number, head, createdAt }) =>
          sql`INSERT INTO ci_diagnoses (repository, pull_request, ci_break, head, created_at) VALUES (${repository}, ${number}, 0, ${head}, ${createdAt}) ON CONFLICT (repository, pull_request, ci_break, head) DO NOTHING`,
      });

      const nextDiagnosis = SqlSchema.findOneOption({
        Request: Schema.String,
        Result: DiagnosisRow,
        execute: (repository) =>
          sql`SELECT id, repository, pull_request AS pullRequest, ci_break AS ciBreak, head, reasons, session, ended_at AS endedAt FROM ci_diagnoses WHERE repository = ${repository} AND ended_at = '' ORDER BY id LIMIT 1`,
      });

      const diagnosisBySession = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: DiagnosisRow,
        execute: (row) =>
          sql`SELECT id, repository, pull_request AS pullRequest, ci_break AS ciBreak, head, reasons, session, ended_at AS endedAt FROM ci_diagnoses WHERE session = ${row}`,
      });

      const setSession = SqlSchema.void({
        Request: Schema.Struct({ session: Schema.Int, id: Schema.Int }),
        execute: ({ session: row, id }) =>
          sql`UPDATE ci_diagnoses SET session = ${row}, reasons = '' WHERE id = ${id}`,
      });

      const addReason = SqlSchema.void({
        Request: Schema.Struct({ reasons: Schema.String, id: Schema.Int }),
        execute: ({ reasons, id }) =>
          sql`UPDATE ci_diagnoses SET reasons = reasons || ${reasons} WHERE id = ${id}`,
      });

      const endDiagnosis = SqlSchema.void({
        Request: Schema.Struct({ endedAt: Schema.String, id: Schema.Int }),
        execute: ({ endedAt, id }) =>
          sql`UPDATE ci_diagnoses SET ended_at = ${endedAt} WHERE id = ${id}`,
      });

      const getBreak = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: BreakRow,
        execute: (id) =>
          sql`SELECT run_id AS runId, run_url AS runUrl, run_attempt AS runAttempt FROM ci_breaks WHERE id = ${id}`,
      });

      const openFailures = SqlSchema.findAll({
        Request: Schema.String,
        Result: OpenFailureRow,
        execute: (repository) =>
          sql`SELECT ci_failures.id AS id, ci_failures.reason AS reason, ci_failures.test AS test, ci_failures.location AS location, COUNT(ci_failure_places.id) AS places
            FROM ci_failures LEFT JOIN ci_failure_places ON ci_failure_places.failure = ci_failures.id
            WHERE ci_failures.repository = ${repository} AND ci_failures.ended_at = ''
            GROUP BY ci_failures.id
            ORDER BY ci_failures.id`,
      });

      const getOpenFailure = SqlSchema.findOneOption({
        Request: Schema.Struct({ id: Schema.Int, repository: Schema.String }),
        Result: FailureRow,
        execute: ({ id, repository }) =>
          sql`SELECT id, issue FROM ci_failures WHERE id = ${id} AND repository = ${repository} AND ended_at = ''`,
      });

      const findOpenFailure = SqlSchema.findOneOption({
        Request: Schema.Struct({
          repository: Schema.String,
          test: Schema.String,
          location: Schema.String,
        }),
        Result: IdRow,
        execute: ({ repository, test, location }) =>
          sql`SELECT id FROM ci_failures WHERE repository = ${repository} AND ended_at = '' AND test = ${test} AND location = ${location} ORDER BY id LIMIT 1`,
      });

      const addFailure = SqlSchema.findOneOption({
        Request: Schema.Struct({
          repository: Schema.String,
          reason: Schema.String,
          test: Schema.String,
          location: Schema.String,
          createdAt: Schema.String,
        }),
        Result: IdRow,
        execute: ({ repository, reason, test, location, createdAt }) =>
          sql`INSERT INTO ci_failures (repository, reason, test, location, created_at) VALUES (${repository}, ${reason}, ${test}, ${location}, ${createdAt}) RETURNING id`,
      });

      const addPlace = SqlSchema.void({
        Request: Schema.Struct({
          failure: Schema.Int,
          pullRequest: Schema.Int,
          ciBreak: Schema.Int,
          head: Schema.String,
          jobUrls: Schema.String,
          lines: Schema.String,
          createdAt: Schema.String,
        }),
        execute: ({ failure, pullRequest: number, ciBreak, head, jobUrls, lines, createdAt }) =>
          sql`INSERT INTO ci_failure_places (failure, pull_request, ci_break, head, job_urls, lines, created_at)
            VALUES (${failure}, ${number}, ${ciBreak}, ${head}, ${jobUrls}, ${lines}, ${createdAt})
            ON CONFLICT (failure, pull_request, ci_break) DO UPDATE SET head = excluded.head, job_urls = excluded.job_urls, lines = excluded.lines`,
      });

      const timestamp = Effect.map(DateTime.now, DateTime.formatIso);

      // diagnosisWithIssues gives the section of the reasons. A failure that the pull request did not cause gets the
      // open issue of its record, also when Mobius made the issue after the Diagnoser reported the failure.
      const diagnosisWithIssues = Effect.fn("Diagnosers.diagnosisWithIssues")(function* (
        repository: string,
        defaultBranch: string,
        reasons: string,
      ) {
        const sentences = new Map<string, string>();
        for (const match of reasons.matchAll(recordLine)) {
          const id = match[1];
          if (id === undefined || sentences.has(id)) {
            continue;
          }
          const record = yield* query(getOpenFailure({ id: Number(id), repository }));
          sentences.set(
            id,
            Option.isSome(record) && record.value.issue !== 0
              ? openIssueSentence(record.value.issue)
              : "",
          );
        }
        return diagnosisSection(
          reasons.replace(recordLine, (_line, id: string) => sentences.get(id) ?? ""),
          defaultBranch,
        );
      });

      const closeHarness = Effect.fn("Diagnosers.closeHarness")(function* (attempt: Attempt) {
        if (attempt.acp !== "") {
          yield* runner.close(attempt.acp);
          attempt.acp = "";
        }
        if (attempt.key !== "") {
          yield* mcpHost.closeKey(attempt.key);
          attempt.key = "";
        }
      });

      const finish = Effect.fn("Diagnosers.finish")(function* (
        spec: typeof OpenSpec.Type,
        attempt: Attempt,
        reason: string,
        error: string | undefined,
      ) {
        attempt.ended = true;
        yield* closeHarness(attempt);
        reported.delete(attempt.row);
        const request = {
          reason: error === undefined ? reason : "failed",
          keep: false,
          subject: subjectOf(spec, attempt),
          scratch: "",
          untrackId: yield* Effect.sync(() => crypto.randomUUID()),
        };
        if (error === undefined) {
          yield* sessionEnd.end(attempt.row, request);
        } else {
          yield* sessionEnd.fail(attempt.row, { ...request, error });
        }
      });

      const addQueueStep = Effect.fn("Diagnosers.addQueueStep")(function* (
        spec: typeof OpenSpec.Type,
        attempt: Attempt,
        result: string,
      ) {
        const queuedAt = yield* holds.queuedAt(attempt.row);
        const endedAt = yield* timestamp;
        yield* steps.add({
          kind: "queue",
          session: attempt.row,
          ...subjectOf(spec, attempt),
          startedAt: Option.getOrElse(queuedAt, () => endedAt),
          endedAt,
          attempt: null,
          result,
        });
      });

      const removeCopy = Effect.fn("Diagnosers.removeCopy")(function* (
        spec: typeof OpenSpec.Type,
        attempt: Attempt,
      ) {
        if (!attempt.copied) {
          return;
        }
        yield* lock.withLock(
          Effect.gen(function* () {
            if (yield* fs.exists(attempt.dir)) {
              yield* git.removeWorktree(spec.repository, attempt.dir);
            }
          }),
        );
      });

      const failedCheckRuns = Effect.fn("Diagnosers.failedCheckRuns")(function* (
        repository: Repository,
        head: string,
      ) {
        const runs: ReadonlyArray<CheckRun> = yield* checkRuns(repository, head);
        return runs.filter(
          (run) =>
            run.name !== checkRunName &&
            run.status === "completed" &&
            failedConclusion(run.conclusion),
        );
      });

      // A job log that GitHub refuses with a 4xx status gives no file.
      const writeJobLog = Effect.fn("Diagnosers.writeJobLog")(function* (
        repository: Repository,
        id: number,
        logs: string,
      ) {
        const text = yield* refusedAsEmpty(
          jobLog(repository, id).pipe(Effect.provideService(HttpClient.HttpClient, http)),
        );
        if (Option.isNone(text)) {
          return "";
        }
        const file = `${logs}/job-${id}.log`;
        yield* fs.writeFileString(file, text.value, { mode: 0o600 });
        return `  Log file: ${file}\n`;
      });

      const jobTimeLimit = Effect.fn("Diagnosers.jobTimeLimit")(function* (
        repository: Repository,
        job: Job,
      ) {
        if (job.conclusion !== "cancelled") {
          return "";
        }
        const annotations = yield* refusedAsEmpty(checkRunAnnotations(repository, Number(job.id)));
        return Option.isNone(annotations)
          ? ""
          : (annotations.value.find((annotation) => annotation.message?.startsWith(timeLimitPrefix))
              ?.message ?? "");
      });

      // breakJobs gives the failed jobs of the failed attempt of the run of the break as a prompt text, and their links,
      // one for each line.
      const breakJobs = Effect.fn("Diagnosers.breakJobs")(function* (
        repository: Repository,
        ciBreak: typeof BreakRow.Type,
        logs: string,
      ) {
        const jobs: ReadonlyArray<Job> = yield* runAttemptJobs(
          repository,
          ciBreak.runId,
          ciBreak.runAttempt,
        );
        let text = "";
        const urls: Array<string> = [];
        for (const job of jobs) {
          const timeLimit = yield* jobTimeLimit(repository, job);
          if (timeLimit === "" && !failedRunConclusion(job.conclusion)) {
            continue;
          }
          text += `- Job "${job.name}"\n  Link: ${job.html_url ?? ""}\n`;
          const step = failedBreakStep(job, timeLimit);
          if (step !== "") {
            text += `  Failed step: ${step}\n`;
          }
          if (timeLimit !== "") {
            text += `  Time limit: ${timeLimit}\n`;
          }
          text += yield* writeJobLog(repository, Number(job.id), logs);
          urls.push(job.html_url ?? "");
        }
        return { text: `${text}\n`, urls: urls.join("\n") };
      });

      // workflowJobsOfFailedRuns gives the jobs of the newest failed workflow runs of the head, by the id of the job. The
      // job of GitHub Actions has the id of its check run. A run whose jobs GitHub refuses with a 4xx status gives no
      // job.
      const workflowJobsOfFailedRuns = Effect.fn("Diagnosers.workflowJobsOfFailedRuns")(function* (
        repository: Repository,
        head: string,
      ) {
        const runs: ReadonlyArray<WorkflowRun> = yield* workflowRuns(repository, head);
        const found = new Map<number, Job>();
        for (const run of newestWorkflowRuns(runs)) {
          if (!failedWorkflowRun(run)) {
            continue;
          }
          const jobs = yield* refusedAsEmpty(
            runAttemptJobs(repository, Number(run.id), Math.max(run.run_attempt ?? 1, 1)),
          );
          for (const job of Option.getOrElse(jobs, () => [])) {
            found.set(Number(job.id), job);
          }
        }
        return found;
      });

      // failedJobs gives the failed check runs of the head as a prompt text, and their links, one for each line. The
      // full log of the job of a check run of GitHub Actions is the file job-<id>.log in logs.
      const failedJobs = Effect.fn("Diagnosers.failedJobs")(function* (
        repository: Repository,
        head: string,
        logs: string,
      ) {
        const runs = yield* failedCheckRuns(repository, head);
        const jobs = yield* workflowJobsOfFailedRuns(repository, head);
        let text = "";
        const urls: Array<string> = [];
        for (const run of runs) {
          text += `- Job "${run.name}"\n  Link: ${run.html_url ?? ""}\n`;
          const job = jobs.get(Number(run.id));
          const step = job === undefined ? "" : failedStepName(job);
          if (step !== "") {
            text += `  Failed step: ${step}\n`;
          }
          if (run.app?.slug === githubActions) {
            text += yield* writeJobLog(repository, Number(run.id), logs);
          }
          urls.push(run.html_url ?? "");
        }
        return { text: `${text}\n`, urls: urls.join("\n") };
      });

      const openFailuresSection = Effect.fn("Diagnosers.openFailuresSection")(function* (
        repository: string,
      ) {
        const records = yield* query(openFailures(repository));
        if (records.length === 0) {
          return "";
        }
        return `# Open failure records\n\n${records
          .map(
            (record) =>
              `- Record ${record.id}, ${record.places} places. Test: ${record.test}. Location: ${record.location}. Reason: ${record.reason}\n`,
          )
          .join("")}`;
      });

      // prepare makes the worktree of the Diagnoser at the head of the row, writes the logs of the failed jobs to the
      // directory logs, and gives the prompt.
      const prepare = Effect.fn("Diagnosers.prepare")(function* (
        row: typeof DiagnosisRow.Type,
        attempt: Attempt,
        logs: string,
        prompt: string,
      ) {
        const repository = yield* github.repository(row.repository);
        let ciBreak: typeof BreakRow.Type | undefined;
        let place = "";
        if (row.ciBreak === 0) {
          const found = yield* readPullRequest(repository, row.pullRequest);
          place = `# Pull request\n\n#${found.number} ${found.html_url}\nHead commit: ${row.head}\n`;
        } else {
          const found = yield* query(getBreak(row.ciBreak));
          if (Option.isNone(found)) {
            return yield* new DiagnoserFailed({
              error: `The break ${row.ciBreak} does not exist.`,
            });
          }
          ciBreak = found.value;
          place = `# Run on the default branch\n\nRun: ${ciBreak.runUrl}\nAttempt: ${ciBreak.runAttempt}\nHead commit: ${row.head}\n`;
        }
        const sections = yield* files.sections({
          repository: row.repository,
          role: "diagnoser",
          defaultBranch: repository.defaultBranch,
          fetchTimeoutMillis: 0,
        });
        attempt.copied = true;
        yield* lock.withLock(git.addDetachedWorktree(row.repository, attempt.dir, row.head));
        yield* fs.makeDirectory(logs, { recursive: true, mode: 0o750 });
        const failed =
          ciBreak === undefined
            ? yield* failedJobs(repository, row.head, logs)
            : yield* breakJobs(repository, ciBreak, logs);
        const failures = yield* openFailuresSection(row.repository);
        reported.set(attempt.row, { jobUrls: failed.urls, failures: new Set() });
        return `${prompt}\n${sections.text}${place}\n# Failed jobs\n\n${failed.text}${failures}`;
      });

      // diagnoseTurn runs the turns of the Diagnoser. The outcome "moved" tells that the Harness of the Role changed.
      const diagnoseTurn = Effect.fn("Diagnosers.diagnoseTurn")(function* (
        row: typeof DiagnosisRow.Type,
        spec: typeof OpenSpec.Type,
        attempt: Attempt,
        logs: string,
        settings: typeof DiagnoserSettings.Type,
      ) {
        const text = yield* prepare(row, attempt, logs, settings.prompt);
        const opened = yield* sessionOpen.open(attempt.row, {
          spec: { ...spec, dir: attempt.dir },
          binding: attempt.binding,
          shortCache: false,
          chrome: false,
          startReason: `starts ${program(attempt.binding.harness)}`,
          agentsAddr: settings.agentsAddr,
          dataDir: settings.dataDir,
          toolsTimeout: settings.toolsTimeout,
          startTimeout: settings.startTimeout,
          maxRestarts: settings.maxRestarts,
        });
        attempt.acp = opened.id;
        attempt.key = opened.key;
        const prompted = yield* session.prompt(
          attempt.acp,
          promptTurn(spec, attempt, settings, text),
        );
        if (prompted.outcome !== "done") {
          return prompted.outcome;
        }
        const waited = yield* session.waitBackground(attempt.acp, {
          turn: promptTurn(spec, attempt, settings, settings.wait.prompt),
          interval: settings.wait.interval,
          timeout: settings.wait.timeout,
          note: settings.wait.note,
        });
        return waited.outcome;
      });

      const newSession = Effect.fn("Diagnosers.newSession")(function* (spec: typeof OpenSpec.Type) {
        const bound = yield* sessionBinding
          .binding({
            role: spec.role,
            repository: spec.repository,
            workstreamRepository: spec.workstreamRepository,
            workstream: spec.workstream,
            issue: 0,
          })
          .pipe(
            Effect.catchTag("IssueSettingRefused", (error) =>
              Effect.fail(new SessionFailed({ error: error.error })),
            ),
          );
        const harness = yield* Schema.decodeUnknownEffect(Harness)(bound.harness).pipe(
          Effect.mapError(() => new SessionFailed({ error: `Unknown Harness ${bound.harness}` })),
        );
        const binding = {
          harness,
          model: bound.model,
          effort: bound.effort,
          context: bound.context,
        };
        const added = yield* sessionOpen.add({ spec, binding, worker: true, tracked: false });
        return { added, binding, level: bound.level };
      });

      // cleanUp removes the worktree and the logs of the attempt. It removes both, also when one removal fails.
      const cleanUp = Effect.fn("Diagnosers.cleanUp")(function* (
        spec: typeof OpenSpec.Type,
        attempt: Attempt,
        logs: string,
      ) {
        const copy = yield* removeCopy(spec, attempt).pipe(Effect.result);
        const written = yield* fs
          .remove(logs, { recursive: true, force: true })
          .pipe(Effect.result);
        if (copy._tag === "Failure") {
          return yield* new DiagnoserFailed({ error: describe(copy.failure) });
        }
        if (written._tag === "Failure") {
          return yield* new DiagnoserFailed({ error: describe(written.failure) });
        }
      });

      // A stop interrupts the Diagnoser. The session ends with the reason "stopped" and the worktree goes away.
      const stopped = (spec: typeof OpenSpec.Type, attempt: Attempt, logs: string) =>
        Effect.onInterrupt(() =>
          attempt.ended
            ? Effect.void
            : Effect.gen(function* () {
                if (attempt.waiting) {
                  yield* logged("add the queue step", addQueueStep(spec, attempt, "stopped"));
                }
                yield* closeHarness(attempt);
                yield* logged("clean up", cleanUp(spec, attempt, logs));
                yield* logged(
                  "end the stopped session",
                  finish(spec, attempt, "stopped", undefined),
                );
              }).pipe(Effect.uninterruptible),
        );

      // diagnose runs the session of a Diagnoser for row in a worktree that is detached at the head of the row. A row
      // ends after its session, also after a failed session. The outcome "moved" tells that the Harness of the Role
      // changed while the session waited for a pause, so the row needs a new session.
      const diagnose = Effect.fn("Diagnosers.diagnose")(function* (
        row: typeof DiagnosisRow.Type,
        settings: typeof DiagnoserSettings.Type,
      ) {
        const spec = {
          role: "diagnoser",
          organization: ownerOf(row.repository),
          repository: row.repository,
          workstreamRepository: "",
          workstream: 0,
          issue: null,
          parent: null,
          task: 0,
          dir: "",
        };
        const created = yield* newSession(spec);
        if (created.added.refused) {
          return yield* new DiagnoserFailed({ error: "Mobius restarts for an upgrade." });
        }
        const id = created.added.session;
        const attempt: Attempt = {
          row: id,
          binding: created.binding,
          level: created.level,
          dir: `${settings.dataDir}/worktrees/${row.repository}/diagnoser-${id}`,
          acp: "",
          key: "",
          copied: false,
          waiting: false,
          ended: false,
        };
        const logs = `${settings.dataDir}/scratch/${id}`;
        return yield* Effect.gen(function* () {
          yield* go.register({
            session: id,
            spec: { ...spec, dir: attempt.dir },
            binding: attempt.binding,
            level: attempt.level,
          });
          attempt.waiting = true;
          const waited = yield* sessionOpen
            .waitSlot(id, {
              spec,
              binding: attempt.binding,
              worker: true,
              since: yield* nanoseconds,
            })
            .pipe(
              Effect.tapError(() =>
                logged("add the queue step", addQueueStep(spec, attempt, "fail")),
              ),
            );
          attempt.waiting = false;
          if (waited.left) {
            yield* logged("add the queue step", addQueueStep(spec, attempt, "fail"));
            yield* finish(spec, attempt, "declined", undefined);
            return yield* new DiagnoserFailed({ error: "The Diagnoser left the queue." });
          }
          yield* query(setSession({ session: id, id: row.id }));
          const turn = yield* diagnoseTurn(row, spec, attempt, logs, settings).pipe(Effect.result);
          yield* closeHarness(attempt);
          const cleaned = yield* cleanUp(spec, attempt, logs).pipe(Effect.result);
          if (turn._tag === "Success" && turn.success === "moved") {
            yield* finish(spec, attempt, "moved", undefined);
            return moved;
          }
          if (turn._tag === "Success" && turn.success === "hung") {
            yield* finish(spec, attempt, "hung", undefined);
            return yield* new DiagnoserFailed({ error: hungError });
          }
          if (turn._tag === "Failure") {
            return yield* new DiagnoserFailed({ error: describe(turn.failure) });
          }
          if (cleaned._tag === "Failure") {
            return yield* cleaned.failure;
          }
          yield* finish(spec, attempt, "done", undefined);
          return ended;
        }).pipe(
          Effect.tapError((error) =>
            attempt.ended
              ? Effect.void
              : finish(spec, attempt, "failed", describe(error)).pipe(
                  Effect.catch(() => Effect.void),
                ),
          ),
          stopped(spec, attempt, logs),
        );
      });

      // diagnoseRows runs a Diagnoser for each row of repository with no end, the oldest first. A row ends after its
      // session, also after a failed session. An interrupt keeps the row open.
      const diagnoseRows = Effect.fn("Diagnosers.diagnoseRows")(function* (
        repository: string,
        settings: typeof DiagnoserSettings.Type,
      ) {
        while (true) {
          const row = yield* query(nextDiagnosis(repository));
          if (Option.isNone(row)) {
            return;
          }
          const outcome = yield* diagnose(row.value, settings).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Diagnoser failed").pipe(
                Effect.annotateLogs({
                  repository,
                  pullRequest: String(row.value.pullRequest),
                  error: describe(error),
                }),
                Effect.as(ended),
              ),
            ),
          );
          if (outcome === "ended") {
            yield* query(endDiagnosis({ endedAt: yield* timestamp, id: row.value.id }));
          }
        }
      });

      const start = Effect.fn("Diagnosers.start")(function* (request: typeof StartDiagnoser.Type) {
        const { repository, settings } = request;
        if (workers.has(repository)) {
          return;
        }
        workers.add(repository);
        yield* diagnoseRows(repository, settings).pipe(
          Effect.catch((error) =>
            Effect.logWarning("The Diagnoser worker failed").pipe(
              Effect.annotateLogs({ repository, error: describe(error) }),
            ),
          ),
          Effect.ensuring(Effect.sync(() => workers.delete(repository))),
          Effect.forkIn(scope),
        );
      });

      const pullRequestDiagnosis = Effect.fn("Diagnosers.pullRequestDiagnosis")(function* (
        request: typeof PullRequestDiagnosisRequest.Type,
      ) {
        const key = {
          repository: request.repository,
          pullRequest: request.pullRequest,
          head: request.head,
        };
        const found = yield* query(getDiagnosis(key));
        if (Option.isNone(found)) {
          yield* query(addDiagnosis({ ...key, createdAt: yield* timestamp }));
        }
        if (Option.isNone(found) || found.value.endedAt === "") {
          yield* start({ repository: request.repository, settings: request.settings });
          return { section: "", waits: true };
        }
        return {
          section: yield* diagnosisWithIssues(
            request.repository,
            request.defaultBranch,
            found.value.reasons,
          ),
          waits: false,
        };
      });

      const endedDiagnosis = Effect.fn("Diagnosers.endedDiagnosis")(function* (
        request: typeof EndedDiagnosisRequest.Type,
      ) {
        const found = yield* query(
          getDiagnosis({
            repository: request.repository,
            pullRequest: request.pullRequest,
            head: request.head,
          }),
        );
        if (Option.isNone(found) || found.value.endedAt === "") {
          return "";
        }
        return yield* diagnosisWithIssues(
          request.repository,
          request.defaultBranch,
          found.value.reasons,
        );
      });

      // failureRecord adds the place of diagnosis to the record of the failure, and gives the id of the record or the
      // refusal text.
      const failureRecord = Effect.fn("Diagnosers.failureRecord")(function* (
        diagnosis: typeof DiagnosisRow.Type,
        jobUrls: string,
        failure: typeof ReportedFailure.Type,
      ) {
        let id = 0;
        if (failure.same_record < 0) {
          return { kind: "refused" as const, text: "same_record must not be negative." };
        }
        if (failure.same_record > 0) {
          const record = yield* query(
            getOpenFailure({ id: failure.same_record, repository: diagnosis.repository }),
          );
          if (Option.isNone(record)) {
            return {
              kind: "refused" as const,
              text: `${failure.same_record} is not an open failure record of this repository.`,
            };
          }
          id = record.value.id;
        } else if (failure.test !== "" && failure.location !== "") {
          const record = yield* query(
            findOpenFailure({
              repository: diagnosis.repository,
              test: failure.test,
              location: failure.location,
            }),
          );
          id = Option.isSome(record) ? record.value.id : 0;
        }
        const createdAt = yield* timestamp;
        if (id === 0) {
          const added = yield* query(
            addFailure({
              repository: diagnosis.repository,
              reason: failure.reason.trim(),
              test: failure.test,
              location: failure.location,
              createdAt,
            }),
          );
          if (Option.isNone(added)) {
            return yield* new DiagnoserFailed({ error: "The failure record has no id." });
          }
          id = added.value.id;
        }
        const lines = failure.lines.replace(/\n+$/, "").split("\n");
        yield* query(
          addPlace({
            failure: id,
            pullRequest: diagnosis.pullRequest,
            ciBreak: diagnosis.ciBreak,
            head: diagnosis.head,
            jobUrls,
            lines: lines.slice(Math.max(0, lines.length - failureLines)).join("\n"),
            createdAt,
          }),
        );
        return { kind: "saved" as const, id };
      });

      const reportFailure = Effect.fn("Diagnosers.reportFailure")(function* (
        row: number,
        failure: typeof ReportedFailure.Type,
      ) {
        if (failure.reason.trim() === "" || failure.lines.trim() === "") {
          return refused("reason and lines must not be empty.");
        }
        const state = reported.get(row) ?? { jobUrls: "", failures: new Set<string>() };
        const key = JSON.stringify(failure);
        if (state.failures.has(key)) {
          return refused(
            "Mobius already saved this failure. Do not call report_failure again for it.",
          );
        }
        const found = yield* query(diagnosisBySession(row));
        if (Option.isNone(found)) {
          return yield* new DiagnoserFailed({ error: `The session ${row} has no diagnosis.` });
        }
        const diagnosis = found.value;
        const causedByPullRequest = failure.caused_by_pull_request && diagnosis.ciBreak === 0;
        let text = "Saved. The pull request caused the failure, so it has no record.";
        let id = 0;
        if (!causedByPullRequest) {
          const record = yield* failureRecord(diagnosis, state.jobUrls, failure);
          if (record.kind === "refused") {
            return refused(record.text);
          }
          id = record.id;
          text = `Saved in the record ${id}.`;
        }
        let reasons = `- ${failure.reason.trim()}`;
        if (failure.test !== "") {
          reasons += ` Test: ${failure.test}.`;
        }
        if (failure.location !== "") {
          reasons += ` Location: ${failure.location}.`;
        }
        reasons += causedByPullRequest ? causedSentence : `${notCausedSentence}  Record ${id}.\n`;
        yield* query(addReason({ reasons, id: diagnosis.id }));
        state.failures.add(key);
        reported.set(row, state);
        return { text, refused: "" };
      });

      return Diagnosers.of({ start, pullRequestDiagnosis, endedDiagnosis, reportFailure });
    }),
  );
}
