import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Schema,
  Scope,
  Semaphore,
} from "effect";
import { program } from "./acp/Command.ts";
import { AcpRunner } from "./AcpRunner.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import {
  type ResearcherId,
  type ResearcherMessage,
  type StartedResearcher,
  type StartResearcher,
} from "./api/Researchers.ts";
import { type OpenBinding, type OpenSpec } from "./api/SessionOpen.ts";
import { Harness, type PromptTurn, SessionFailed, type SessionNotFound } from "./api/Sessions.ts";
import { GoResearchers } from "./GoResearchers.ts";
import { McpHost } from "./McpHost.ts";
import { Session } from "./Session.ts";
import { SessionBinding } from "./SessionBinding.ts";
import { SessionEnd } from "./SessionEnd.ts";
import { SessionHolds } from "./SessionHolds.ts";
import { SessionOpen } from "./SessionOpen.ts";
import { SessionReplies } from "./SessionReplies.ts";
import { Steps } from "./Steps.ts";
import { compact } from "./transcript/Line.ts";
import { TranscriptWriter } from "./TranscriptWriter.ts";

const cancelResend = Duration.seconds(1);

const failedPrefix = "The Researcher failed: ";

class TurnFailed extends Schema.TaggedError<TurnFailed>()("TurnFailed", {
  error: Schema.String,
}) {}

type Job = {
  readonly id: number;
  readonly request: typeof StartResearcher.Type;
  readonly spec: typeof OpenSpec.Type;
};

// The session of a Researcher that holds a slot or waits for one. acp and key are empty until the Harness started.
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

type Open = {
  readonly workstreamRepository: string;
  readonly workstream: number;
  row: number;
  fiber: Fiber.Fiber<void> | undefined;
};

const describe = (error: {
  readonly _tag: string;
  readonly error?: string;
  readonly message?: string;
  readonly cause?: unknown;
}): string => error.error ?? error.message ?? String(error.cause);

const imagesText = (count: number) => (count === 1 ? "1 image" : `${count} images`);

const imagesNote = (text: string, count: number) => {
  const note = `[The Owner attached ${imagesText(count)}. This agent cannot read images.]`;
  return text === "" ? note : `\n\n${note}`;
};

const subjectOf = (job: Job, binding: typeof OpenBinding.Type, row: number) => ({
  row,
  subject: {
    task: 0,
    issue: job.spec.issue,
    workstream: job.spec.workstream,
    organization: job.spec.organization,
    repository: job.spec.repository,
    role: job.spec.role,
    harness: binding.harness,
    model: binding.model,
    effort: binding.effort,
  },
});

const logged = <A, E extends { readonly _tag: string }>(
  what: string,
  effect: Effect.Effect<A, E>,
) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.logWarning(`Researcher: ${what} failed`).pipe(
        Effect.annotateLogs({ error: describe(error) }),
      ),
    ),
  );

const attemptOf = (
  job: Job,
  row: number,
  binding: typeof OpenBinding.Type,
  level: string,
): Attempt => ({
  row,
  binding,
  level,
  dir: `${job.request.settings.dataDir}/worktrees/${job.spec.repository}/research-${row}`,
  acp: "",
  key: "",
  copied: false,
  waiting: false,
  ended: false,
});

const promptTurn = (
  job: Job,
  attempt: Attempt,
  text: string,
  images: typeof PromptTurn.Type.images,
): typeof PromptTurn.Type => ({
  text,
  images,
  followsRole: attempt.level === "role",
  dir: attempt.dir,
  subject: subjectOf(job, attempt.binding, attempt.row).subject,
  limits: job.request.settings.limits,
  texts: job.request.settings.texts,
});

const hungError = "the agent had no activity after the last retry";

const nanoseconds = Clock.currentTimeNanos.pipe(Effect.map((nanos) => nanos.toString()));

// A Researcher answers a question about the code of a repository in a worktree at its default branch, and gives its
// report to the chat of the Workstream or to the issue of the Triager. The Go host keeps the worktree, the Brief with its
// attachments and the delivery of the report.
export class Researchers extends Context.Service<
  Researchers,
  {
    // start adds the session of a Researcher and runs it in the background. The Researcher stays open until it gives its
    // report or stops.
    readonly start: (
      request: typeof StartResearcher.Type,
    ) => Effect.Effect<typeof StartedResearcher.Type, SessionFailed | DatabaseError>;
    // stop stops the open Researcher of the Workstream with no report. It tells if the Researcher was open.
    readonly stop: (request: typeof ResearcherId.Type) => Effect.Effect<boolean>;
    // stopWorkstream stops each open Researcher of the Workstream with no report.
    readonly stopWorkstream: (request: {
      readonly workstreamRepository: string;
      readonly workstream: number;
    }) => Effect.Effect<void>;
    // message gives the text as new details to the open Researcher of the Workstream. It tells if the Researcher was open.
    readonly message: (request: typeof ResearcherMessage.Type) => Effect.Effect<boolean>;
  }
>()("mobius/server/Researchers") {
  static readonly layer = Layer.effect(
    Researchers,
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const runner = yield* AcpRunner;
      const mcpHost = yield* McpHost;
      const session = yield* Session;
      const sessionBinding = yield* SessionBinding;
      const sessionEnd = yield* SessionEnd;
      const holds = yield* SessionHolds;
      const sessionOpen = yield* SessionOpen;
      const replies = yield* SessionReplies;
      const steps = yield* Steps;
      const transcript = yield* TranscriptWriter;
      const go = yield* GoResearchers;

      const open = new Map<number, Open>();
      const detailsLock = yield* Semaphore.make(1);

      const closeHarness = Effect.fn("Researchers.closeHarness")(function* (attempt: Attempt) {
        if (attempt.acp !== "") {
          yield* runner.close(attempt.acp);
          attempt.acp = "";
        }
        if (attempt.key !== "") {
          yield* mcpHost.closeKey(attempt.key);
          attempt.key = "";
        }
      });

      const removeCopy = Effect.fn("Researchers.removeCopy")(function* (
        job: Job,
        attempt: Attempt,
      ) {
        if (attempt.copied) {
          yield* go.removeCopy({ repository: job.spec.repository, dir: attempt.dir });
        }
      });

      const finish = Effect.fn("Researchers.finish")(function* (
        job: Job,
        attempt: Attempt,
        reason: string,
        error: string | undefined,
      ) {
        attempt.ended = true;
        yield* closeHarness(attempt);
        const { subject } = subjectOf(job, attempt.binding, attempt.row);
        const request = {
          reason: error === undefined ? reason : "failed",
          keep: false,
          subject,
          scratch: "",
          untrackId: yield* Effect.sync(() => crypto.randomUUID()),
        };
        if (error === undefined) {
          yield* sessionEnd.end(attempt.row, request);
        } else {
          yield* sessionEnd.fail(attempt.row, { ...request, error });
        }
      });

      // A stop interrupts the Researcher. The session ends with the reason "stopped" and the worktree goes away.
      const stopped = (job: Job, attempt: Attempt) =>
        Effect.onInterrupt(() =>
          attempt.ended
            ? Effect.void
            : Effect.gen(function* () {
                if (attempt.waiting) {
                  yield* logged("add the queue step", addQueueStep(job, attempt, "stopped"));
                }
                yield* closeHarness(attempt);
                yield* logged("remove the worktree", removeCopy(job, attempt));
                yield* logged(
                  "end the stopped session",
                  finish(job, attempt, "stopped", undefined),
                );
              }).pipe(Effect.uninterruptible),
        );

      const addQueueStep = Effect.fn("Researchers.addQueueStep")(function* (
        job: Job,
        attempt: Attempt,
        result: string,
      ) {
        const queuedAt = yield* holds.queuedAt(attempt.row);
        const { subject } = subjectOf(job, attempt.binding, attempt.row);
        const endedAt = DateTime.formatIso(yield* DateTime.now);
        yield* steps.add({
          kind: "queue",
          session: attempt.row,
          ...subject,
          startedAt: Option.getOrElse(queuedAt, () => endedAt),
          endedAt,
          attempt: null,
          result,
        });
      });

      const newSession = Effect.fn("Researchers.newSession")(function* (
        spec: typeof OpenSpec.Type,
      ) {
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
        const added = yield* sessionOpen.add({
          spec,
          binding,
          worker: true,
          tracked: false,
        });
        return { added, binding, level: bound.level };
      });

      const waitForSlot = Effect.fn("Researchers.waitForSlot")(function* (
        job: Job,
        attempt: Attempt,
      ) {
        yield* go.register({
          session: attempt.row,
          spec: { ...job.spec, dir: attempt.dir },
          binding: attempt.binding,
          level: attempt.level,
        });
        attempt.waiting = true;
        const waited = yield* sessionOpen.waitSlot(attempt.row, {
          spec: job.spec,
          binding: attempt.binding,
          worker: true,
          since: yield* nanoseconds,
        });
        attempt.waiting = false;
        return waited.left;
      });

      const steerDetails = Effect.fn("Researchers.steerDetails")(function* (
        job: Job,
        attempt: Attempt,
        details: ReadonlyArray<string>,
      ) {
        const text = `${job.request.settings.detailsPrefix}${details.join("\n\n")}`;
        const steered = yield* session
          .steer(attempt.acp, text, job.request.settings.startTimeout)
          .pipe(Effect.option);
        if (Option.isNone(steered)) {
          return { running: true, injected: false };
        }
        if (!steered.value.running || !steered.value.injected) {
          return { running: steered.value.running, injected: false };
        }
        yield* logged(
          "remove the steered details",
          session.details(String(attempt.row), "steered", "", details),
        );
        yield* logged(
          "add the details row",
          transcript.add(attempt.row, "prompt", compact({ text }), false),
        );
        return { running: true, injected: true };
      });

      // resendDetails gives the new details that wait to the agent, at each wake and each cancelResend. When the Harness
      // has steering, it first puts the details into the running turn. When a steering request fails, or gives no
      // injection, it sends no more steering request, and it sends the cancel.
      const resendDetails = Effect.fn("Researchers.resendDetails")(function* (
        job: Job,
        attempt: Attempt,
        steering: boolean,
      ) {
        let steer = steering;
        while (true) {
          yield* session
            .waitWake(String(attempt.row), Duration.toMillis(cancelResend))
            .pipe(Effect.catch(() => Effect.sleep(cancelResend)));
          const waiting = yield* session
            .details(String(attempt.row), "read", "", [])
            .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<string>)));
          if (waiting.length === 0) {
            continue;
          }
          if (steer) {
            const steered = yield* steerDetails(job, attempt, waiting);
            if (!steered.running || steered.injected) {
              continue;
            }
            steer = false;
          }
          yield* session.cancel(attempt.acp, true).pipe(Effect.ignore);
        }
      });

      // The outcome "moved" tells that the Role of the session changed its Harness while the session waited for a pause.
      const sendTurn = Effect.fn("Researchers.sendTurn")(function* (
        job: Job,
        attempt: Attempt,
        steering: boolean,
        send: Effect.Effect<
          { readonly outcome: "done" | "moved" | "hung" },
          SessionFailed | DatabaseError | SessionNotFound
        >,
      ) {
        const resender = yield* resendDetails(job, attempt, steering).pipe(Effect.forkChild);
        const sent = yield* send.pipe(
          Effect.mapError((error) => new TurnFailed({ error: describe(error) })),
          Effect.ensuring(Fiber.interrupt(resender)),
        );
        return sent.outcome;
      });

      // takeDetails gives the new details that wait, joined, and clears them. With last, and no details, the Researcher
      // leaves in the same step, so a later message finds no open Researcher.
      const takeDetails = (job: Job, attempt: Attempt, last: boolean) =>
        detailsLock.withPermits(1)(
          Effect.gen(function* () {
            const details = yield* session
              .details(String(attempt.row), "take", "", [])
              .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<string>)));
            if (last && details.length === 0) {
              open.delete(job.id);
            }
            return details.join("\n\n");
          }),
        );

      const leave = (job: Job) =>
        detailsLock.withPermits(1)(Effect.sync(() => open.delete(job.id)));

      // researchTurn runs the turns of the Researcher. It gives the report: the reply text after the last tool call, and
      // the outcome "moved" when the Harness of the Role changed.
      const researchTurn = Effect.fn("Researchers.researchTurn")(function* (
        job: Job,
        attempt: Attempt,
      ) {
        const { settings } = job.request;
        attempt.copied = true;
        const prepared = yield* go.prepare({
          session: attempt.row,
          repository: job.spec.repository,
          dir: attempt.dir,
          question: job.request.question,
        });
        const opened = yield* sessionOpen.open(attempt.row, {
          spec: { ...job.spec, dir: attempt.dir },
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
        let text = prepared.prompt;
        let images = prepared.images;
        if (images.length > 0 && !opened.images) {
          text += imagesNote(text, images.length);
          images = [];
        }
        let taken = "";
        while (true) {
          let outcome = yield* sendTurn(
            job,
            attempt,
            opened.steering,
            session.prompt(attempt.acp, promptTurn(job, attempt, text, images)),
          ).pipe(Effect.result);
          images = [];
          if (outcome._tag === "Success" && outcome.success === "done") {
            outcome = yield* sendTurn(
              job,
              attempt,
              opened.steering,
              session.waitBackground(attempt.acp, {
                turn: promptTurn(job, attempt, settings.wait.prompt, []),
                interval: settings.wait.interval,
                timeout: settings.wait.timeout,
                note: settings.wait.note,
              }),
            ).pipe(Effect.result);
          }
          if (outcome._tag === "Success" && outcome.success === "moved") {
            if (taken !== "") {
              yield* logged(
                "restore the details",
                session.details(String(attempt.row), "restore", taken, []),
              );
            }
            return { kind: "moved" } as const;
          }
          taken = yield* takeDetails(job, attempt, true);
          if (taken !== "") {
            text = `${settings.detailsPrefix}${taken}`;
            continue;
          }
          if (outcome._tag === "Failure") {
            return { kind: "failed", error: outcome.failure.error, hung: false } as const;
          }
          if (outcome.success === "hung") {
            return { kind: "failed", error: hungError, hung: true } as const;
          }
          const reply = yield* replies.read(attempt.row);
          return { kind: "reported", report: reply.text } as const;
        }
      });

      // moveResearcher adds a new session for the Researcher before the session old ends with the reason "moved". The
      // new session gets the details that wait for old. It gives none when the new session cannot start.
      const moveResearcher = Effect.fn("Researchers.moveResearcher")(function* (
        job: Job,
        old: Attempt,
      ) {
        const created = yield* newSession(job.spec).pipe(Effect.result);
        if (created._tag === "Failure") {
          yield* leave(job);
          yield* logged(
            "deliver the report",
            deliver(job, `${failedPrefix}${describe(created.failure)}`),
          );
          return Option.none<Attempt>();
        }
        if (created.success.added.refused) {
          yield* leave(job);
          return Option.none<Attempt>();
        }
        const next = attemptOf(
          job,
          created.success.added.session,
          created.success.binding,
          created.success.level,
        );
        const gave = yield* detailsLock
          .withPermits(1)(
            Effect.gen(function* () {
              const entry = open.get(job.id);
              if (entry === undefined) {
                return false;
              }
              const details = yield* session
                .details(String(old.row), "take", "", [])
                .pipe(Effect.catch(() => Effect.succeed([] as ReadonlyArray<string>)));
              yield* logged(
                "set the details",
                session.details(String(next.row), "set", "", details),
              );
              entry.row = next.row;
              return true;
            }),
          )
          .pipe(Effect.uninterruptible);
        if (!gave) {
          yield* logged("end the stopped session", finish(job, next, "stopped", undefined));
          return Option.none<Attempt>();
        }
        return Option.some(next);
      });

      const deliver = (job: Job, report: string) => {
        const { caller } = job.request;
        return go.deliver({
          role: caller.role,
          organization: caller.organization,
          workstreamRepository: caller.workstreamRepository,
          workstream: caller.workstream,
          issue: caller.issue,
          repository: job.spec.repository,
          id: job.id,
          question: job.request.question,
          report,
        });
      };

      // research runs the session of the attempt. The report goes to the chat before the session ends, because the end
      // frees the count of the drain, and the chat refuses a message after the seal of an upgrade. When the Harness of
      // the Role changes while the session waits for a pause, it ends with the reason "moved", and a new session with the
      // same question and details runs under the same id.
      const research = Effect.fn("Researchers.research")(function* (job: Job, first: Attempt) {
        let attempt = first;
        while (true) {
          const current = attempt;
          const next = yield* Effect.gen(function* () {
            const left = yield* waitForSlot(job, current).pipe(
              Effect.tapError((error) =>
                logged("add the queue step", addQueueStep(job, current, "fail")).pipe(
                  Effect.andThen(
                    finish(job, current, "failed", describe(error)).pipe(
                      Effect.catch(() => Effect.void),
                    ),
                  ),
                ),
              ),
            );
            if (left) {
              yield* logged("add the queue step", addQueueStep(job, current, "fail"));
              yield* finish(job, current, "declined", undefined);
              yield* leave(job);
              return Option.none<Attempt>();
            }
            const turn = yield* researchTurn(job, current).pipe(
              Effect.catch((error) =>
                Effect.succeed({ kind: "failed", error: describe(error), hung: false } as const),
              ),
            );
            if (turn.kind === "moved") {
              const moved = yield* moveResearcher(job, current);
              yield* logged("remove the worktree", removeCopy(job, current));
              yield* finish(job, current, "moved", undefined);
              return moved;
            }
            yield* closeHarness(current);
            const report = turn.kind === "failed" ? `${failedPrefix}${turn.error}` : turn.report;
            yield* leave(job);
            const delivery = yield* deliver(job, report).pipe(Effect.result);
            if (delivery._tag === "Failure") {
              yield* Effect.logWarning("Researcher: deliver the report failed").pipe(
                Effect.annotateLogs({ error: describe(delivery.failure) }),
              );
            }
            yield* logged("remove the worktree", removeCopy(job, current));
            if (turn.kind === "failed" && turn.hung) {
              yield* finish(job, current, "hung", undefined);
            } else if (turn.kind === "failed") {
              yield* finish(job, current, "failed", turn.error);
            } else {
              yield* finish(job, current, "done", undefined);
            }
            return Option.none<Attempt>();
          }).pipe(stopped(job, current));
          if (Option.isNone(next)) {
            return;
          }
          attempt = next.value;
        }
      });

      const start = Effect.fn("Researchers.start")(function* (
        request: typeof StartResearcher.Type,
      ) {
        const { caller } = request;
        const spec = {
          role: "researcher",
          organization: caller.organization,
          repository: request.repository,
          workstreamRepository:
            caller.workstreamRepository === "" ? request.repository : caller.workstreamRepository,
          workstream: caller.workstream,
          issue: caller.issue,
          parent: caller.parent,
          task: 0,
          dir: "",
        };
        const created = yield* newSession(spec);
        if (created.added.refused) {
          return { refused: true, id: 0 };
        }
        const id = created.added.session;
        const entry: Open = {
          workstreamRepository: spec.workstreamRepository,
          workstream: caller.workstream,
          row: id,
          fiber: undefined,
        };
        open.set(id, entry);
        const running: Job = { id, request, spec };
        const attempt = attemptOf(running, id, created.binding, created.level);
        entry.fiber = yield* research(running, attempt).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Researcher failed").pipe(
              Effect.annotateLogs({
                researcher: String(id),
                workstream: `${caller.workstreamRepository}#${caller.workstream}`,
                error: describe(error),
              }),
            ),
          ),
          Effect.forkIn(scope),
        );
        return { refused: false, id };
      });

      const ownedBy = (
        entry: Open | undefined,
        request: { readonly workstreamRepository: string; readonly workstream: number },
      ) =>
        entry !== undefined &&
        entry.workstreamRepository === request.workstreamRepository &&
        entry.workstream === request.workstream
          ? entry
          : undefined;

      const stop = Effect.fn("Researchers.stop")(function* (request: typeof ResearcherId.Type) {
        const entry = yield* detailsLock.withPermits(1)(
          Effect.sync(() => {
            const found = ownedBy(open.get(request.id), request);
            if (found !== undefined) {
              open.delete(request.id);
            }
            return found;
          }),
        );
        if (entry === undefined) {
          return false;
        }
        if (entry.fiber !== undefined) {
          yield* Fiber.interrupt(entry.fiber);
        }
        return true;
      });

      const stopWorkstream = Effect.fn("Researchers.stopWorkstream")(function* (request: {
        readonly workstreamRepository: string;
        readonly workstream: number;
      }) {
        const ids = [...open.entries()]
          .filter(([, entry]) => ownedBy(entry, request) !== undefined)
          .map(([id]) => id);
        yield* Effect.forEach(ids, (id) => stop({ ...request, id }).pipe(Effect.forkIn(scope)), {
          discard: true,
        });
      });

      const message = Effect.fn("Researchers.message")(function* (
        request: typeof ResearcherMessage.Type,
      ) {
        return yield* detailsLock.withPermits(1)(
          Effect.gen(function* () {
            const entry = ownedBy(open.get(request.id), request);
            if (entry === undefined) {
              return false;
            }
            const pushed = yield* session
              .details(String(entry.row), "push", request.text, [])
              .pipe(Effect.result);
            return pushed._tag === "Success";
          }),
        );
      });

      return Researchers.of({ start, stop, stopWorkstream, message });
    }),
  );
}
