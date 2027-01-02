import {
  Cause,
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
import { program } from "./acp/Command.ts";
import { AcpRunner } from "./AcpRunner.ts";
import type { ReviewerRun, RunReviewer } from "./api/Reviewers.ts";
import { type OpenBinding, type OpenSpec } from "./api/SessionOpen.ts";
import { Harness, SessionFailed, type PromptTurn } from "./api/Sessions.ts";
import { Git } from "./Git.ts";
import { GitLock } from "./GitLock.ts";
import { GoReviewers } from "./GoReviewers.ts";
import { McpHost } from "./McpHost.ts";
import { RepositoryFiles } from "./RepositoryFiles.ts";
import { Session } from "./Session.ts";
import { SessionBinding } from "./SessionBinding.ts";
import { SessionEnd } from "./SessionEnd.ts";
import { SessionHolds } from "./SessionHolds.ts";
import { SessionOpen } from "./SessionOpen.ts";
import { Steps } from "./Steps.ts";
import { nanoseconds } from "./Researchers.ts";

const role = "reviewer";

const describe = (error: { readonly _tag: string; readonly error?: string }) =>
  error.error ?? String(error);

class ReviewerFailed extends Schema.TaggedError<ReviewerFailed>()("ReviewerFailed", {
  error: Schema.String,
}) {}

// The session of a Reviewer that holds a slot or waits for one. acp and key are empty until the Harness started.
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

type Turn = "done" | "moved" | "hung" | "gone";

const logged = <A, E extends { readonly _tag: string; readonly error?: string }>(
  what: string,
  effect: Effect.Effect<A, E>,
) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.logWarning(`Reviewer: ${what} failed`).pipe(
        Effect.annotateLogs({ error: describe(error) }),
      ),
    ),
  );

const ended = (
  attempt: Attempt,
  outcome: (typeof ReviewerRun.Type)["outcome"],
  error: string,
): typeof ReviewerRun.Type => ({ outcome, session: attempt.row, error });

const subjectOf = (attempt: Attempt) => ({
  task: attempt.spec.task,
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
  settings: (typeof RunReviewer.Type)["settings"],
  text: string,
  images: typeof PromptTurn.Type.images,
): typeof PromptTurn.Type => ({
  text,
  images,
  followsRole: attempt.level === "role",
  dir: attempt.dir,
  subject: subjectOf(attempt),
  limits: settings.limits,
  texts: settings.texts,
});

// A Reviewer reads the changes of a pull request in a worktree that is detached at the head of the pull request, and
// gives its review to GitHub with the tool submit_review. The Go host keeps the comment of the review round, the prompt,
// the tools and the steps after the session.
export class Reviewers extends Context.Service<
  Reviewers,
  {
    // run runs one session of the Reviewer of the task, and gives its outcome after the session ended. The outcome moved
    // tells that the Harness of the Role changed while the session waited for a pause.
    readonly run: (request: typeof RunReviewer.Type) => Effect.Effect<typeof ReviewerRun.Type>;
    // stop stops the session of the Reviewer of the task. It tells if a session ran.
    readonly stop: (task: number) => Effect.Effect<boolean>;
  }
>()("mobius/server/Reviewers") {
  static readonly layer = Layer.effect(
    Reviewers,
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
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
      const go = yield* GoReviewers;

      const runs = new Map<number, Fiber.Fiber<typeof ReviewerRun.Type>>();

      const closeHarness = Effect.fn("Reviewers.closeHarness")(function* (attempt: Attempt) {
        if (attempt.acp !== "") {
          yield* runner.close(attempt.acp);
          attempt.acp = "";
        }
        if (attempt.key !== "") {
          yield* mcpHost.closeKey(attempt.key);
          attempt.key = "";
        }
      });

      const finish = Effect.fn("Reviewers.finish")(function* (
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

      const addQueueStep = Effect.fn("Reviewers.addQueueStep")(function* (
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

      const removeCopy = Effect.fn("Reviewers.removeCopy")(function* (attempt: Attempt) {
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

      const newSession = Effect.fn("Reviewers.newSession")(function* (spec: typeof OpenSpec.Type) {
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
        const added = yield* sessionOpen.add({ spec, binding, worker: false, tracked: false });
        return { added, binding, level: bound.level };
      });

      // turn makes the worktree, gets the prompt from the Go host, waits for a pause of the Harness, opens the Harness,
      // and runs the prompt of the Reviewer with the wait for its background tasks. A Reviewer that made no valid
      // report_deployment_needs call gets one more prompt.
      const turn = Effect.fn("Reviewers.turn")(function* (
        attempt: Attempt,
        request: typeof RunReviewer.Type,
      ) {
        const { settings } = request;
        yield* files.fetch({ repository: request.repository });
        attempt.copied = true;
        const base = yield* lock.withLock(
          Effect.gen(function* () {
            yield* git.addDetachedWorktree(request.repository, attempt.dir, request.head);
            return yield* git.mergeBase(
              request.repository,
              `origin/${request.defaultBranch}`,
              request.head,
            );
          }),
        );
        const prepared = yield* go.prepare({ task: request.task, base });
        if (prepared.gone) {
          return "gone" satisfies Turn;
        }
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
          shortCache: true,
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
        const sendsImages = opened.images || prepared.images.length === 0;
        const prompted = yield* session.prompt(
          attempt.acp,
          promptTurn(
            attempt,
            settings,
            sendsImages ? prepared.prompt : prepared.prompt + prepared.note,
            sendsImages ? prepared.images : [],
          ),
        );
        if (prompted.outcome !== "done") {
          return prompted.outcome;
        }
        const background = yield* session.waitBackground(attempt.acp, {
          turn: promptTurn(attempt, settings, settings.wait.prompt, []),
          interval: settings.wait.interval,
          timeout: settings.wait.timeout,
          note: settings.wait.note,
        });
        if (background.outcome !== "done") {
          return background.outcome;
        }
        if ((yield* go.needs({ task: request.task })).reported) {
          return "done" satisfies Turn;
        }
        const again = yield* session.prompt(
          attempt.acp,
          promptTurn(attempt, settings, request.needs.prompt, []),
        );
        if (again.outcome !== "done") {
          return again.outcome;
        }
        const waitedAgain = yield* session.waitBackground(attempt.acp, {
          turn: promptTurn(attempt, settings, request.needs.waitPrompt, []),
          interval: settings.wait.interval,
          timeout: settings.wait.timeout,
          note: settings.wait.note,
        });
        if (waitedAgain.outcome !== "done") {
          return waitedAgain.outcome;
        }
        if (!(yield* go.needs({ task: request.task })).reported) {
          return yield* new ReviewerFailed({ error: "The Reviewer gave no deployment needs." });
        }
        return "done" satisfies Turn;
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

      const attempted = Effect.fn("Reviewers.attempted")(function* (
        attempt: Attempt,
        request: typeof RunReviewer.Type,
      ) {
        yield* go.register({
          task: request.task,
          session: attempt.row,
          spec: { ...attempt.spec, dir: attempt.dir },
          binding: attempt.binding,
          level: attempt.level,
          pullRequest: request.pullRequest,
          head: request.head,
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
          return ended(attempt, "left", "");
        }
        const result = yield* turn(attempt, request).pipe(Effect.result);
        yield* closeHarness(attempt);
        const cleaned = yield* removeCopy(attempt).pipe(Effect.result);
        if (result._tag === "Success" && result.success !== "done") {
          const reason = result.success === "gone" ? "stopped" : result.success;
          yield* finish(attempt, reason, undefined);
          return ended(attempt, reason, "");
        }
        if (result._tag === "Failure") {
          return yield* new ReviewerFailed({ error: describe(result.failure) });
        }
        if (cleaned._tag === "Failure") {
          return yield* new ReviewerFailed({ error: describe(cleaned.failure) });
        }
        // The Go host ends the session after it acted on the review threads.
        return ended(attempt, "done", "");
      });

      const runSession = Effect.fn("Reviewers.runSession")(function* (
        request: typeof RunReviewer.Type,
        state: { row: number },
      ) {
        const spec = {
          role,
          organization: request.repository.split("/")[0] ?? "",
          repository: request.repository,
          workstreamRepository: request.workstreamRepository,
          workstream: request.workstream,
          issue: request.issue,
          parent: request.parent,
          task: request.task,
          dir: "",
        };
        const created = yield* newSession(spec).pipe(Effect.result);
        if (created._tag === "Failure" || created.success.added.refused) {
          return {
            outcome: "failed",
            session: 0,
            error:
              created._tag === "Failure"
                ? describe(created.failure)
                : "Mobius restarts for an upgrade.",
          } satisfies typeof ReviewerRun.Type;
        }
        state.row = created.success.added.session;
        const attempt: Attempt = {
          row: state.row,
          spec,
          binding: created.success.binding,
          level: created.success.level,
          dir: `${request.settings.dataDir}/worktrees/${request.repository}/review-${state.row}`,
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
              } satisfies typeof ReviewerRun.Type;
            }),
          ),
          stopped(attempt),
        );
      });

      const run = Effect.fn("Reviewers.run")(function* (request: typeof RunReviewer.Type) {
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
          } satisfies typeof ReviewerRun.Type;
        }
        return yield* Effect.failCause(exit.cause);
      });

      const stop = Effect.fn("Reviewers.stop")(function* (task: number) {
        const running = runs.get(task);
        if (running === undefined) {
          return false;
        }
        yield* Fiber.interrupt(running).pipe(Effect.forkIn(scope));
        return true;
      });

      return Reviewers.of({ run, stop });
    }),
  );
}
