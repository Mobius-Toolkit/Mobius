import {
  Cause,
  Clock,
  Context,
  DateTime,
  Effect,
  Exit,
  FileSystem,
  Fiber,
  Layer,
  Option,
  Schema,
  Scope,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { program } from "./acp/Command.ts";
import { AcpRunner } from "./AcpRunner.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { JudgeQuiet, JudgeRun, RunJudge } from "./api/Judges.ts";
import { type OpenBinding, type OpenSpec } from "./api/SessionOpen.ts";
import { Harness, SessionFailed, type PromptTurn } from "./api/Sessions.ts";
import { Git } from "./Git.ts";
import { GitLock } from "./GitLock.ts";
import { GoJudges } from "./GoJudges.ts";
import { McpHost } from "./McpHost.ts";
import { RepositoryFiles } from "./RepositoryFiles.ts";
import { Session } from "./Session.ts";
import { SessionBinding } from "./SessionBinding.ts";
import { SessionEnd } from "./SessionEnd.ts";
import { SessionHolds } from "./SessionHolds.ts";
import { SessionOpen } from "./SessionOpen.ts";
import { Steps } from "./Steps.ts";

const role = "judge";

const nanoseconds = Clock.currentTimeNanos.pipe(Effect.map((nanos) => nanos.toString()));

const describe = (error: { readonly _tag: string; readonly error?: string }) =>
  error.error ?? String(error);

class JudgeFailed extends Schema.TaggedError<JudgeFailed>()("JudgeFailed", {
  error: Schema.String,
}) {}

const LastSession = Schema.Struct({
  id: Schema.Int,
  role: Schema.String,
  parent: Schema.NullOr(Schema.Int),
  endReason: Schema.NullOr(Schema.String),
});

// The session of a Judge that holds a slot or waits for one. acp and key are empty until the Harness started.
type Attempt = {
  readonly row: number;
  readonly spec: typeof OpenSpec.Type;
  readonly binding: typeof OpenBinding.Type;
  readonly level: string;
  readonly dir: string;
  acp: string;
  key: string;
  copied: boolean;
  waiting: boolean;
  ended: boolean;
};

type Turn = "done" | "moved" | "hung";

const logged = <A, E extends { readonly _tag: string; readonly error?: string }>(
  what: string,
  effect: Effect.Effect<A, E>,
) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.logWarning(`Judge: ${what} failed`).pipe(
        Effect.annotateLogs({ error: describe(error) }),
      ),
    ),
  );

const ended = (
  attempt: Attempt,
  outcome: (typeof JudgeRun.Type)["outcome"],
  error: string,
): typeof JudgeRun.Type => ({ outcome, session: attempt.row, error });

const subjectOf = (attempt: Attempt) => ({
  task: 0,
  issue: attempt.spec.issue,
  workstream: attempt.spec.workstream,
  organization: attempt.spec.organization,
  repository: attempt.spec.repository,
  role: attempt.spec.role,
  harness: attempt.binding.harness,
  model: attempt.binding.model,
  effort: attempt.binding.effort,
});

const promptTurn = (
  attempt: Attempt,
  settings: (typeof RunJudge.Type)["settings"],
  text: string,
): typeof PromptTurn.Type => ({
  text,
  images: [],
  followsRole: attempt.level === "role",
  dir: attempt.dir,
  subject: subjectOf(attempt),
  limits: settings.limits,
  texts: settings.texts,
});

// A Judge reads the new review threads and comments of a pull request in a worktree that is detached at the head of the
// pull request, and gives its verdicts to the Go host with the tool submit_verdicts. The Go host routes the verdicts.
export class Judges extends Context.Service<
  Judges,
  {
    // run runs one session of the Judge of the task, and gives its outcome after the session ended. The outcome moved
    // tells that the Harness of the Role changed while the session waited for a pause. The caller holds a count of the
    // drain for the session, and it releases that count itself when the outcome has the session 0.
    readonly run: (request: typeof RunJudge.Type) => Effect.Effect<typeof JudgeRun.Type>;
    // stop stops the session of the Judge of the task. It tells if a session ran.
    readonly stop: (task: number) => Effect.Effect<boolean>;
    // quiet tells if the newest item of the task is older than the quiet period. The period starts when the newest item
    // changes. A null newest forgets the task.
    readonly quiet: (request: typeof JudgeQuiet.Type) => Effect.Effect<boolean>;
  }
>()("mobius/server/Judges") {
  static readonly layer = Layer.effect(
    Judges,
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const runner = yield* AcpRunner;
      const mcpHost = yield* McpHost;
      const session = yield* Session;
      const sessionBinding = yield* SessionBinding;
      const sessionEnd = yield* SessionEnd;
      const holds = yield* SessionHolds;
      const sessionOpen = yield* SessionOpen;
      const steps = yield* Steps;
      const files = yield* RepositoryFiles;
      const git = yield* Git;
      const lock = yield* GitLock;
      const go = yield* GoJudges;

      const runs = new Map<number, Fiber.Fiber<typeof JudgeRun.Type>>();
      const seen = new Map<number, { readonly newest: string; readonly since: number }>();

      const newestSession = SqlSchema.findOneOption({
        Request: Schema.Struct({
          organization: Schema.String,
          workstreamRepository: Schema.String,
          workstream: Schema.Int,
          repository: Schema.String,
          issue: Schema.Int,
        }),
        Result: LastSession,
        execute: (request) => sql`
          SELECT id, role, parent, end_reason AS endReason FROM sessions
          WHERE organization = ${request.organization}
            AND workstream_repository = ${request.workstreamRepository}
            AND workstream = ${request.workstream}
            AND repository = ${request.repository}
            AND issue = ${request.issue}
          ORDER BY id DESC LIMIT 1`,
      });

      // parentOf gives the parent of a new Judge of the task: the parent of the Judge that a restart of the server ended,
      // or the newest session of the issue.
      const parentOf = Effect.fn("Judges.parentOf")(function* (spec: typeof OpenSpec.Type) {
        const last = yield* newestSession({
          organization: spec.organization,
          workstreamRepository: spec.workstreamRepository,
          workstream: spec.workstream,
          repository: spec.repository,
          issue: spec.issue ?? 0,
        }).pipe(Effect.mapError((cause) => new DatabaseError({ cause })));
        if (Option.isNone(last)) {
          return null;
        }
        return last.value.role === role && last.value.endReason === "restart"
          ? last.value.parent
          : last.value.id;
      });

      const closeHarness = Effect.fn("Judges.closeHarness")(function* (attempt: Attempt) {
        if (attempt.acp !== "") {
          yield* runner.close(attempt.acp);
          attempt.acp = "";
        }
        if (attempt.key !== "") {
          yield* mcpHost.closeKey(attempt.key);
          attempt.key = "";
        }
      });

      const finish = Effect.fn("Judges.finish")(function* (
        attempt: Attempt,
        reason: string,
        error: string | undefined,
      ) {
        attempt.ended = true;
        yield* closeHarness(attempt);
        const request = {
          reason: error === undefined ? reason : "failed",
          keep: false,
          subject: subjectOf(attempt),
          scratch: "",
          untrackId: yield* Effect.sync(() => crypto.randomUUID()),
        };
        if (error === undefined) {
          yield* sessionEnd.end(attempt.row, request);
        } else {
          yield* sessionEnd.fail(attempt.row, { ...request, error });
        }
      });

      const addQueueStep = Effect.fn("Judges.addQueueStep")(function* (
        attempt: Attempt,
        result: string,
      ) {
        const queuedAt = yield* holds.queuedAt(attempt.row);
        const endedAt = DateTime.formatIso(yield* DateTime.now);
        yield* steps.add({
          kind: "queue",
          session: attempt.row,
          ...subjectOf(attempt),
          startedAt: Option.getOrElse(queuedAt, () => endedAt),
          endedAt,
          attempt: null,
          result,
        });
      });

      const removeCopy = Effect.fn("Judges.removeCopy")(function* (attempt: Attempt) {
        if (!attempt.copied) {
          return;
        }
        yield* lock.withLock(
          Effect.gen(function* () {
            if (yield* fs.exists(attempt.dir)) {
              yield* git.removeWorktree(attempt.spec.repository, attempt.dir);
            }
          }),
        );
        attempt.copied = false;
      });

      const newSession = Effect.fn("Judges.newSession")(function* (spec: typeof OpenSpec.Type) {
        const bound = yield* sessionBinding
          .binding({
            role: spec.role,
            repository: spec.repository,
            workstreamRepository: spec.workstreamRepository,
            workstream: spec.workstream,
            issue: spec.issue ?? 0,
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
        const added = yield* sessionOpen.add({ spec, binding, worker: false, tracked: true });
        return { added, binding, level: bound.level };
      });

      // turn makes the worktree, waits for a pause of the Harness, opens the Harness, and runs the prompt of the Judge
      // with the wait for its background tasks.
      const turn = Effect.fn("Judges.turn")(function* (
        attempt: Attempt,
        request: typeof RunJudge.Type,
      ) {
        const { settings } = request;
        yield* files.fetch({ repository: request.repository });
        attempt.copied = true;
        yield* lock.withLock(
          git.addDetachedWorktree(request.repository, attempt.dir, request.head),
        );
        const waited = yield* session.waitBeforeOpen(
          attempt.row,
          attempt.binding.harness,
          role,
          attempt.level === "role",
        );
        if (waited === "moved") {
          return "moved" satisfies Turn;
        }
        const opened = yield* sessionOpen.open(attempt.row, {
          spec: { ...attempt.spec, dir: attempt.dir },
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
        const prepared = yield* go.prepare({ task: request.task });
        const prompted = yield* session.prompt(
          attempt.acp,
          promptTurn(attempt, settings, prepared.prompt),
        );
        if (prompted.outcome !== "done") {
          return prompted.outcome;
        }
        const background = yield* session.waitBackground(attempt.acp, {
          turn: promptTurn(attempt, settings, settings.wait.prompt),
          interval: settings.wait.interval,
          timeout: settings.wait.timeout,
          note: settings.wait.note,
        });
        return background.outcome;
      });

      // A stop interrupts the session. It ends with the reason "stopped", and the worktree goes away.
      const stopped = (attempt: Attempt) =>
        Effect.onInterrupt(() =>
          attempt.ended
            ? Effect.void
            : Effect.gen(function* () {
                if (attempt.waiting) {
                  yield* logged("add the queue step", addQueueStep(attempt, "stopped"));
                }
                yield* closeHarness(attempt);
                yield* logged("remove the worktree", removeCopy(attempt));
                yield* logged("end the stopped session", finish(attempt, "stopped", undefined));
              }).pipe(Effect.uninterruptible),
        );

      const attempted = Effect.fn("Judges.attempted")(function* (
        attempt: Attempt,
        request: typeof RunJudge.Type,
      ) {
        yield* go.register({
          task: request.task,
          session: attempt.row,
          spec: { ...attempt.spec, dir: attempt.dir },
          binding: attempt.binding,
          level: attempt.level,
        });
        attempt.waiting = true;
        const waited = yield* sessionOpen.waitSlot(attempt.row, {
          spec: attempt.spec,
          binding: attempt.binding,
          worker: false,
          since: yield* nanoseconds,
        });
        attempt.waiting = false;
        if (waited.left) {
          yield* logged("add the queue step", addQueueStep(attempt, "fail"));
          yield* finish(attempt, "declined", undefined);
          return ended(attempt, "failed", "The Judge left the queue.");
        }
        const result = yield* turn(attempt, request).pipe(Effect.result);
        yield* closeHarness(attempt);
        const cleaned = yield* removeCopy(attempt).pipe(Effect.result);
        if (result._tag === "Success" && result.success !== "done") {
          yield* finish(attempt, result.success, undefined);
          return ended(attempt, result.success, "");
        }
        if (result._tag === "Failure") {
          return yield* new JudgeFailed({ error: describe(result.failure) });
        }
        if (cleaned._tag === "Failure") {
          return yield* new JudgeFailed({ error: describe(cleaned.failure) });
        }
        yield* finish(attempt, "done", undefined);
        return ended(attempt, "done", "");
      });

      const runSession = Effect.fn("Judges.runSession")(function* (
        request: typeof RunJudge.Type,
        state: { row: number },
      ) {
        const spec = {
          role,
          organization: request.repository.split("/")[0] ?? "",
          repository: request.repository,
          workstreamRepository: request.workstreamRepository,
          workstream: request.workstream,
          issue: request.issue,
          parent: null,
          task: 0,
          dir: "",
        };
        const created = yield* Effect.gen(function* () {
          const opened = { ...spec, parent: yield* parentOf(spec) };
          return { ...(yield* newSession(opened)), spec: opened };
        }).pipe(Effect.result);
        if (created._tag === "Failure" || created.success.added.refused) {
          return {
            outcome: "failed",
            session: 0,
            error:
              created._tag === "Failure"
                ? describe(created.failure)
                : "Mobius restarts for an upgrade.",
          } satisfies typeof JudgeRun.Type;
        }
        state.row = created.success.added.session;
        const attempt: Attempt = {
          row: state.row,
          spec: created.success.spec,
          binding: created.success.binding,
          level: created.success.level,
          dir: `${request.settings.dataDir}/worktrees/${request.repository}/judge-${state.row}`,
          acp: "",
          key: "",
          copied: false,
          waiting: false,
          ended: false,
        };
        return yield* attempted(attempt, request).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              const text = describe(error);
              if (!attempt.ended) {
                if (attempt.waiting) {
                  yield* logged("add the queue step", addQueueStep(attempt, "fail"));
                }
                yield* closeHarness(attempt);
                yield* logged("remove the worktree", removeCopy(attempt));
                yield* logged("end the failed session", finish(attempt, "failed", text));
              }
              return {
                outcome: "failed",
                session: attempt.row,
                error: text,
              } satisfies typeof JudgeRun.Type;
            }),
          ),
          stopped(attempt),
        );
      });

      const run = Effect.fn("Judges.run")(function* (request: typeof RunJudge.Type) {
        const state = { row: 0 };
        const fiber = yield* runSession(request, state).pipe(Effect.forkIn(scope));
        runs.set(request.task, fiber);
        const exit = yield* Fiber.await(fiber).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (runs.get(request.task) === fiber) {
                runs.delete(request.task);
              }
            }),
          ),
        );
        if (Exit.isSuccess(exit)) {
          return exit.value;
        }
        if (Cause.hasInterruptsOnly(exit.cause)) {
          return {
            outcome: "stopped",
            session: state.row,
            error: "",
          } satisfies typeof JudgeRun.Type;
        }
        return yield* Effect.failCause(exit.cause);
      });

      const stop = Effect.fn("Judges.stop")(function* (task: number) {
        const running = runs.get(task);
        if (running === undefined) {
          return false;
        }
        yield* Fiber.interrupt(running).pipe(Effect.forkIn(scope));
        return true;
      });

      const quiet = Effect.fn("Judges.quiet")(function* (request: typeof JudgeQuiet.Type) {
        if (request.newest === null) {
          seen.delete(request.task);
          return false;
        }
        const now = yield* Clock.currentTimeMillis;
        const found = seen.get(request.task);
        const current =
          found !== undefined && found.newest === request.newest
            ? found
            : { newest: request.newest, since: now };
        seen.set(request.task, current);
        return now - current.since >= request.period;
      });

      return Judges.of({ run, stop, quiet });
    }),
  );
}
