import { Context, DateTime, Effect, Fiber, Layer, Option, Schema, Scope, Semaphore } from "effect";
import { program } from "./acp/Command.ts";
import { AcpRunner } from "./AcpRunner.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { OperatorMessage, StartedOperator, StartOperator } from "./api/Operators.ts";
import type { OpenBinding, OpenSpec } from "./api/SessionOpen.ts";
import { Harness, type PromptTurn, SessionFailed, type SessionNotFound } from "./api/Sessions.ts";
import { GoResearchers } from "./GoResearchers.ts";
import { McpHost } from "./McpHost.ts";
import { McpOAuth } from "./McpOAuth.ts";
import { McpServers } from "./McpServers.ts";
import { describe, hungError, imagesNote, logged, nanoseconds, TurnFailed } from "./Researchers.ts";
import { Session } from "./Session.ts";
import { SessionBinding } from "./SessionBinding.ts";
import { SessionEnd } from "./SessionEnd.ts";
import { SessionHolds } from "./SessionHolds.ts";
import { SessionOpen } from "./SessionOpen.ts";
import { SessionReplies } from "./SessionReplies.ts";
import { Steps } from "./Steps.ts";

const movedError = "the Harness of the Role changed";

type Job = {
  readonly id: number;
  readonly request: typeof StartOperator.Type;
  readonly spec: typeof OpenSpec.Type;
  readonly binding: typeof OpenBinding.Type;
  readonly level: string;
};

// The session of an Operator. acp and key are empty until the Harness started.
type Attempt = {
  acp: string;
  key: string;
  waiting: boolean;
  ended: boolean;
};

type Open = {
  readonly repository: string;
  readonly workstream: number;
  fiber: Fiber.Fiber<void> | undefined;
};

const subjectOf = (job: Job) => ({
  task: 0,
  issue: null,
  workstream: job.spec.workstream,
  organization: job.spec.organization,
  repository: job.spec.repository,
  role: job.spec.role,
  harness: job.binding.harness,
  model: job.binding.model,
  effort: job.binding.effort,
});

const promptTurn = (
  job: Job,
  text: string,
  images: typeof PromptTurn.Type.images,
): typeof PromptTurn.Type => ({
  text,
  images,
  followsRole: job.level === "role",
  dir: job.spec.dir,
  subject: subjectOf(job),
  limits: job.request.settings.limits,
  texts: job.request.settings.texts,
});

// An Operator does work outside code for a Workstream in the directory of the Workstream, with the MCP servers that the
// Owner selected, and gives its report to the Lead chat. The Go host keeps the directory, the Brief with its attachments
// and the delivery of the report.
export class Operators extends Context.Service<
  Operators,
  {
    // start adds the session of an Operator and runs it in the background. The Operator stays open until it gives its
    // report or stops.
    readonly start: (
      request: typeof StartOperator.Type,
    ) => Effect.Effect<typeof StartedOperator.Type, SessionFailed | DatabaseError>;
    // stopWorkstream stops each open Operator of the Workstream with no report.
    readonly stopWorkstream: (request: {
      readonly repository: string;
      readonly workstream: number;
    }) => Effect.Effect<void>;
    // message gives the text as new details to the open Operator of the Workstream. It tells if the Operator was open.
    readonly message: (request: typeof OperatorMessage.Type) => Effect.Effect<boolean>;
  }
>()("mobius/server/Operators") {
  static readonly layer = Layer.effect(
    Operators,
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const runner = yield* AcpRunner;
      const mcpHost = yield* McpHost;
      const mcpServers = yield* McpServers;
      const oauth = yield* McpOAuth;
      const session = yield* Session;
      const sessionBinding = yield* SessionBinding;
      const sessionEnd = yield* SessionEnd;
      const holds = yield* SessionHolds;
      const sessionOpen = yield* SessionOpen;
      const replies = yield* SessionReplies;
      const steps = yield* Steps;
      const go = yield* GoResearchers;

      const open = new Map<number, Open>();
      const detailsLock = yield* Semaphore.make(1);

      const closeHarness = Effect.fn("Operators.closeHarness")(function* (attempt: Attempt) {
        if (attempt.acp !== "") {
          yield* runner.close(attempt.acp);
          attempt.acp = "";
        }
        if (attempt.key !== "") {
          yield* mcpHost.closeKey(attempt.key);
          attempt.key = "";
        }
      });

      const finish = Effect.fn("Operators.finish")(function* (
        job: Job,
        attempt: Attempt,
        reason: string,
        error: string | undefined,
      ) {
        attempt.ended = true;
        yield* closeHarness(attempt);
        const request = {
          reason: error === undefined ? reason : "failed",
          keep: false,
          subject: subjectOf(job),
          scratch: "",
          untrackId: yield* Effect.sync(() => crypto.randomUUID()),
        };
        if (error === undefined) {
          yield* sessionEnd.end(job.id, request);
        } else {
          yield* sessionEnd.fail(job.id, { ...request, error });
        }
      });

      const addQueueStep = Effect.fn("Operators.addQueueStep")(function* (
        job: Job,
        result: string,
      ) {
        const queuedAt = yield* holds.queuedAt(job.id);
        const endedAt = DateTime.formatIso(yield* DateTime.now);
        yield* steps.add({
          kind: "queue",
          session: job.id,
          ...subjectOf(job),
          startedAt: Option.getOrElse(queuedAt, () => endedAt),
          endedAt,
          attempt: null,
          result,
        });
      });

      // A stop interrupts the Operator. The session ends with the reason "stopped".
      const stopped = (job: Job, attempt: Attempt) =>
        Effect.onInterrupt(() =>
          attempt.ended
            ? Effect.void
            : Effect.gen(function* () {
                if (attempt.waiting) {
                  yield* logged("add the queue step", addQueueStep(job, "stopped"));
                }
                yield* logged(
                  "end the stopped session",
                  finish(job, attempt, "stopped", undefined),
                );
              }).pipe(Effect.uninterruptible),
        );

      const waitForSlot = Effect.fn("Operators.waitForSlot")(function* (
        job: Job,
        attempt: Attempt,
      ) {
        yield* go.registerOperator({
          session: job.id,
          spec: job.spec,
          binding: job.binding,
          level: job.level,
        });
        attempt.waiting = true;
        const waited = yield* sessionOpen.waitSlot(job.id, {
          spec: job.spec,
          binding: job.binding,
          worker: true,
          since: yield* nanoseconds,
        });
        attempt.waiting = false;
        return waited.left;
      });

      const sendTurn = Effect.fn("Operators.sendTurn")(function* (
        job: Job,
        attempt: Attempt,
        steering: boolean,
        send: Effect.Effect<
          { readonly outcome: "done" | "moved" | "hung" },
          SessionFailed | DatabaseError | SessionNotFound
        >,
      ) {
        const resender = yield* session
          .resendDetails(
            attempt.acp,
            job.id,
            steering,
            job.request.settings.detailsPrefix,
            job.request.settings.startTimeout,
          )
          .pipe(Effect.forkChild);
        const sent = yield* send.pipe(
          Effect.mapError((error) => new TurnFailed({ error: describe(error) })),
          Effect.ensuring(Fiber.interrupt(resender)),
        );
        return sent.outcome;
      });

      // takeDetails gives the new details that wait, joined, and clears them. With no details, the Operator leaves in the
      // same step, so a later message finds no open Operator.
      const takeDetails = (job: Job) =>
        detailsLock.withPermits(1)(
          Effect.gen(function* () {
            const details = yield* session
              .details(String(job.id), "take", "", [])
              .pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<string>>([])));
            if (details.length === 0) {
              open.delete(job.id);
            }
            return details.join("\n\n");
          }),
        );

      const leave = (job: Job) =>
        detailsLock.withPermits(1)(Effect.sync(() => open.delete(job.id)));

      // operateTurn runs the turns of the Operator. It gives the report: the reply text after the last tool call.
      const operateTurn = Effect.fn("Operators.operateTurn")(function* (
        job: Job,
        attempt: Attempt,
      ) {
        const { settings } = job.request;
        const servers = yield* mcpServers
          .selected(job.spec.repository, job.spec.workstream)
          .pipe(Effect.flatMap(oauth.withTokens));
        const prepared = yield* go.prepareOperator({
          session: job.id,
          directory: job.request.directory,
          text: job.request.text,
        });
        const opened = yield* sessionOpen.open(job.id, {
          spec: job.spec,
          binding: job.binding,
          shortCache: false,
          chrome: false,
          servers: servers.map((server) => ({
            name: server.name,
            url: server.url,
            headers: server.headers,
            command: server.command,
            args: server.args,
            env: server.env,
          })),
          startReason: `starts ${program(job.binding.harness)}`,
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
        while (true) {
          let outcome = yield* sendTurn(
            job,
            attempt,
            opened.steering,
            session.prompt(attempt.acp, promptTurn(job, text, images)),
          ).pipe(Effect.result);
          images = [];
          if (outcome._tag === "Success" && outcome.success === "done") {
            outcome = yield* sendTurn(
              job,
              attempt,
              opened.steering,
              session.waitBackground(attempt.acp, {
                turn: promptTurn(job, settings.wait.prompt, []),
                interval: settings.wait.interval,
                timeout: settings.wait.timeout,
                note: settings.wait.note,
              }),
            ).pipe(Effect.result);
          }
          const taken = yield* takeDetails(job);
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
          if (outcome.success === "moved") {
            return { kind: "failed", error: movedError, hung: false } as const;
          }
          const reply = yield* replies.read(job.id);
          return { kind: "reported", report: reply.text } as const;
        }
      });

      const deliver = (job: Job, text: string) =>
        go.deliverOperator({
          repository: job.request.caller.repository,
          workstream: job.request.caller.workstream,
          text,
        });

      // operate runs the session of the Operator. The report goes to the chat before the session ends, because the end
      // frees the count of the drain, and the chat refuses a message after the seal of an upgrade.
      const operate = Effect.fn("Operators.operate")(function* (job: Job) {
        const attempt: Attempt = { acp: "", key: "", waiting: false, ended: false };
        yield* Effect.gen(function* () {
          const left = yield* waitForSlot(job, attempt).pipe(
            Effect.tapError((error) =>
              logged("add the queue step", addQueueStep(job, "fail")).pipe(
                Effect.andThen(
                  finish(job, attempt, "failed", describe(error)).pipe(
                    Effect.catch(() => Effect.void),
                  ),
                ),
              ),
            ),
          );
          if (left) {
            yield* logged("add the queue step", addQueueStep(job, "fail"));
            yield* finish(job, attempt, "declined", undefined);
            yield* leave(job);
            return;
          }
          const turn = yield* operateTurn(job, attempt).pipe(
            Effect.catch((error) =>
              Effect.succeed({ kind: "failed", error: describe(error), hung: false } as const),
            ),
          );
          yield* closeHarness(attempt);
          yield* leave(job);
          const report =
            turn.kind === "failed" ? `The Operator ${job.id} failed: ${turn.error}` : turn.report;
          yield* logged(
            "deliver the report",
            deliver(job, `Report of the Operator ${job.id}:\n\n${report}`),
          );
          if (turn.kind === "failed" && turn.hung) {
            yield* finish(job, attempt, "hung", undefined);
          } else if (turn.kind === "failed") {
            yield* finish(job, attempt, "failed", turn.error);
          } else {
            yield* finish(job, attempt, "done", undefined);
          }
        }).pipe(stopped(job, attempt));
      });

      const start = Effect.fn("Operators.start")(function* (request: typeof StartOperator.Type) {
        const { caller, settings } = request;
        const spec = {
          role: "operator",
          organization: caller.organization,
          repository: caller.repository,
          workstreamRepository: caller.repository,
          workstream: caller.workstream,
          issue: null,
          parent: caller.parent,
          task: 0,
          dir: `${settings.dataDir}/operators/${caller.repository}/${caller.workstream}`,
        };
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
        if (added.refused) {
          return { refused: true, id: 0 };
        }
        const id = added.session;
        const entry: Open = {
          repository: caller.repository,
          workstream: caller.workstream,
          fiber: undefined,
        };
        open.set(id, entry);
        const job: Job = { id, request, spec, binding, level: bound.level };
        entry.fiber = yield* operate(job).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Operator failed").pipe(
              Effect.annotateLogs({
                operator: String(id),
                workstream: `${caller.repository}#${caller.workstream}`,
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
        request: { readonly repository: string; readonly workstream: number },
      ) =>
        entry !== undefined &&
        entry.repository === request.repository &&
        entry.workstream === request.workstream
          ? entry
          : undefined;

      const stopWorkstream = Effect.fn("Operators.stopWorkstream")(function* (request: {
        readonly repository: string;
        readonly workstream: number;
      }) {
        const entries = yield* detailsLock.withPermits(1)(
          Effect.sync(() => {
            const found = [...open.entries()].filter(
              ([, entry]) => ownedBy(entry, request) !== undefined,
            );
            for (const [id] of found) {
              open.delete(id);
            }
            return found.map(([, entry]) => entry);
          }),
        );
        yield* Effect.forEach(
          entries,
          (entry) => (entry.fiber === undefined ? Effect.void : Fiber.interrupt(entry.fiber)),
          { discard: true },
        ).pipe(Effect.forkIn(scope));
      });

      const message = Effect.fn("Operators.message")(function* (
        request: typeof OperatorMessage.Type,
      ) {
        return yield* detailsLock.withPermits(1)(
          Effect.gen(function* () {
            if (ownedBy(open.get(request.id), request) === undefined) {
              return false;
            }
            const pushed = yield* session
              .details(String(request.id), "push", request.text, [])
              .pipe(Effect.result);
            return pushed._tag === "Success";
          }),
        );
      });

      return Operators.of({ start, stopWorkstream, message });
    }),
  );
}
