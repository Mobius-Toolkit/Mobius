import {
  Clock,
  Context,
  DateTime,
  Effect,
  Fiber,
  Layer,
  Option,
  Schema,
  Scope,
  Semaphore,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { program } from "./acp/Command.ts";
import { AcpRunner } from "./AcpRunner.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { ResearcherSettings } from "./api/Researchers.ts";
import { type OpenBinding, type OpenSpec } from "./api/SessionOpen.ts";
import { Harness, type PromptTurn, SessionFailed } from "./api/Sessions.ts";
import { Drain } from "./Drain.ts";
import { GitHub, issue as readIssue, issueFields } from "./GitHub.ts";
import type { GitHubError, UnknownRepository } from "./GitHub.ts";
import { GoTriagers } from "./GoTriagers.ts";
import { McpHost } from "./McpHost.ts";
import { Session } from "./Session.ts";
import { SessionBinding } from "./SessionBinding.ts";
import { SessionEnd } from "./SessionEnd.ts";
import { SessionHolds } from "./SessionHolds.ts";
import { SessionOpen } from "./SessionOpen.ts";
import { SessionReplies } from "./SessionReplies.ts";
import { Steps } from "./Steps.ts";

const role = "triager";
const bucketLabel = "mobius:bucket";

class TurnFailed extends Schema.TaggedError<TurnFailed>()("TurnFailed", {
  error: Schema.String,
}) {}

const describe = (error: {
  readonly _tag: string;
  readonly error?: string;
  readonly message?: string;
}): string => error.error ?? error.message ?? error._tag;

// The session of a Triager that holds a slot or waits for one. acp and key are empty until the Harness started.
type Attempt = {
  readonly row: number;
  readonly spec: typeof OpenSpec.Type;
  readonly binding: typeof OpenBinding.Type;
  readonly level: string;
  dir: string;
  acp: string;
  key: string;
  waiting: boolean;
  ended: boolean;
};

type Run = { fiber: Fiber.Fiber<void> | undefined };

const IssueNumber = Schema.Struct({ issue: Schema.Int });
const Pending = Schema.Struct({ number: Schema.NullOr(Schema.Int) });
const Found = Schema.Struct({ found: Schema.Int });
const RepositoryIssue = Schema.Struct({ repository: Schema.String, issue: Schema.Int });
const RepositoryNumber = Schema.Struct({ repository: Schema.String, number: Schema.Int });

const keyOf = (repository: string, number: number) => `${repository}#${number}`;

const hungError = "the agent had no activity after the last retry";

const nanoseconds = Clock.currentTimeNanos.pipe(Effect.map((nanos) => nanos.toString()));

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const logged = <A, E extends { readonly _tag: string }>(
  what: string,
  effect: Effect.Effect<A, E>,
  attempt: Attempt,
) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.logWarning(`Triager: ${what} failed`).pipe(
        Effect.annotateLogs({
          issue: keyOf(attempt.spec.repository, attempt.spec.issue ?? 0),
          error: describe(error),
        }),
      ),
    ),
  );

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
  settings: typeof ResearcherSettings.Type,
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

// A Triager reads an open issue in no Workstream that has the triage state, and it comments on the issue. The Go host keeps
// the reads of the issue, the prompt and the comment.
export class Triagers extends Context.Service<
  Triagers,
  {
    // restart stops the Triager of the issue, and starts it again. The table triager_turns keeps the turn until it ends, so
    // the turn also runs when the drain stops the start.
    readonly restart: (repository: string, number: number) => Effect.Effect<void, DatabaseError>;
    // stop stops the Triager of the issue, and ends its turn.
    readonly stop: (repository: string, number: number) => Effect.Effect<void, DatabaseError>;
    // addTurn keeps a turn of the issue that the next start of the held turns runs.
    readonly addTurn: (repository: string, number: number) => Effect.Effect<void, DatabaseError>;
    // triaging tells if the issue is open, is no bucket, and has the triage state and no Workstream in issues.
    readonly triaging: (issue: {
      readonly repository: string;
      readonly number: number;
      readonly state: string;
      readonly labels: ReadonlyArray<string>;
    }) => Effect.Effect<boolean, DatabaseError>;
    // startHeld starts each turn that did not end and does not run, when its issue is still in the triage. For another
    // issue, it ends the turn. It starts none while the drain is on. It keeps the turn of an issue that has a pending
    // outgoing change, because that change can be the report of a Researcher.
    readonly startHeld: (
      repository: string,
    ) => Effect.Effect<void, DatabaseError | GitHubError | UnknownRepository>;
  }
>()("mobius/server/Triagers") {
  static readonly layer = Layer.effect(
    Triagers,
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const runner = yield* AcpRunner;
      const mcpHost = yield* McpHost;
      const session = yield* Session;
      const sessionBinding = yield* SessionBinding;
      const sessionEnd = yield* SessionEnd;
      const holds = yield* SessionHolds;
      const sessionOpen = yield* SessionOpen;
      const replies = yield* SessionReplies;
      const steps = yield* Steps;
      const drain = yield* Drain;
      const go = yield* GoTriagers;

      const addTurnRow = SqlSchema.void({
        Request: RepositoryIssue,
        execute: (turn) => sql`
          INSERT INTO triager_turns (repository, issue) VALUES (${turn.repository}, ${turn.issue})
          ON CONFLICT (repository, issue) DO NOTHING`,
      });

      const endTurnRow = SqlSchema.void({
        Request: RepositoryIssue,
        execute: (turn) =>
          sql`DELETE FROM triager_turns WHERE repository = ${turn.repository} AND issue = ${turn.issue}`,
      });

      const listTurns = SqlSchema.findAll({
        Request: Schema.String,
        Result: IssueNumber,
        execute: (repository) =>
          sql`SELECT issue FROM triager_turns WHERE repository = ${repository} ORDER BY issue`,
      });

      const listPending = SqlSchema.findAll({
        Request: Schema.String,
        Result: Pending,
        execute: (repository) =>
          sql`SELECT number FROM outgoing_changes WHERE repository = ${repository} AND status = 'pending'`,
      });

      const isTriaging = SqlSchema.findAll({
        Request: RepositoryNumber,
        Result: Found,
        execute: (issue) => sql`
          SELECT 1 AS found FROM issues
          WHERE repository = ${issue.repository} AND number = ${issue.number} AND triage AND workstream IS NULL`,
      });

      const runs = new Map<string, Run>();
      const starts = new Map<string, Semaphore.Semaphore>();

      const startLock = (key: string) => {
        const found = starts.get(key);
        if (found !== undefined) {
          return found;
        }
        const made = Semaphore.makeUnsafe(1);
        starts.set(key, made);
        return made;
      };

      const untrack = drain.untrack(crypto.randomUUID(), false).pipe(Effect.ignore);

      const tryTrack = drain.tryTrack(role, true);

      const endTurn = (repository: string, number: number) =>
        database(endTurnRow({ repository, issue: number }));

      const addTurn = (repository: string, number: number) =>
        database(addTurnRow({ repository, issue: number }));

      const triaging = Effect.fn("Triagers.triaging")(function* (issue: {
        readonly repository: string;
        readonly number: number;
        readonly state: string;
        readonly labels: ReadonlyArray<string>;
      }) {
        if (issue.state !== "open" || issue.labels.includes(bucketLabel)) {
          return false;
        }
        return (yield* database(isTriaging(issue))).length > 0;
      });

      const closeHarness = Effect.fn("Triagers.closeHarness")(function* (attempt: Attempt) {
        if (attempt.acp !== "") {
          yield* runner.close(attempt.acp);
          attempt.acp = "";
        }
        if (attempt.key !== "") {
          yield* mcpHost.closeKey(attempt.key);
          attempt.key = "";
        }
      });

      const finish = Effect.fn("Triagers.finish")(function* (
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
          scratch: attempt.dir,
          untrackId: yield* Effect.sync(() => crypto.randomUUID()),
        };
        if (error === undefined) {
          yield* sessionEnd.end(attempt.row, request);
        } else {
          yield* sessionEnd.fail(attempt.row, { ...request, error });
        }
      });

      const addQueueStep = Effect.fn("Triagers.addQueueStep")(function* (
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

      // A stop interrupts the Triager. The session ends with the reason "stopped".
      const stopped = (attempt: Attempt) =>
        Effect.onInterrupt(() =>
          attempt.ended
            ? Effect.void
            : Effect.gen(function* () {
                if (attempt.waiting) {
                  yield* logged("add the queue step", addQueueStep(attempt, "stopped"), attempt);
                }
                yield* logged(
                  "end the stopped session",
                  finish(attempt, "stopped", undefined),
                  attempt,
                );
              }).pipe(Effect.uninterruptible),
        );

      const newSession = Effect.fn("Triagers.newSession")(function* (spec: typeof OpenSpec.Type) {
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

      // converse sends the prompt, and then waits for the background tasks. It gives the last reply text of the work.
      const converse = Effect.fn("Triagers.converse")(function* (
        attempt: Attempt,
        settings: typeof ResearcherSettings.Type,
        prompt: string,
      ) {
        const sent = yield* session.prompt(attempt.acp, promptTurn(attempt, settings, prompt)).pipe(
          Effect.mapError((error) => new TurnFailed({ error: describe(error) })),
          Effect.result,
        );
        let outcome = sent;
        if (sent._tag === "Success" && sent.success.outcome === "done") {
          outcome = yield* session
            .waitBackground(attempt.acp, {
              turn: promptTurn(attempt, settings, settings.wait.prompt),
              interval: settings.wait.interval,
              timeout: settings.wait.timeout,
              note: settings.wait.note,
            })
            .pipe(
              Effect.mapError((error) => new TurnFailed({ error: describe(error) })),
              Effect.result,
            );
        }
        if (outcome._tag === "Failure") {
          return { kind: "failed", error: outcome.failure.error } as const;
        }
        if (outcome.success.outcome === "moved") {
          return { kind: "moved" } as const;
        }
        if (outcome.success.outcome === "hung") {
          return { kind: "hung" } as const;
        }
        const reply = yield* replies.read(attempt.row);
        return { kind: "reported", text: reply.text } as const;
      });

      // runTurn runs one session of the Triager of the issue, and tells if the Harness of the Role changed, so a new
      // session must run the turn again. The caller holds a count of the drain for the session.
      const runTurn = Effect.fn("Triagers.runTurn")(function* (repository: string, number: number) {
        const spec = {
          role,
          organization: repository.split("/")[0] ?? "",
          repository,
          workstreamRepository: repository,
          workstream: 0,
          issue: number,
          parent: null,
          task: 0,
          dir: "",
        };
        const created = yield* newSession(spec).pipe(Effect.result);
        if (created._tag === "Failure" || created.success.added.refused) {
          yield* untrack;
          yield* Effect.logWarning("Triager: add the session failed").pipe(
            Effect.annotateLogs({
              issue: keyOf(repository, number),
              error: created._tag === "Failure" ? describe(created.failure) : "refused",
            }),
          );
          return false;
        }
        const attempt: Attempt = {
          row: created.success.added.session,
          spec,
          binding: created.success.binding,
          level: created.success.level,
          dir: "",
          acp: "",
          key: "",
          waiting: false,
          ended: false,
        };
        return yield* Effect.gen(function* () {
          const registered = yield* go.register({
            session: attempt.row,
            spec,
            binding: attempt.binding,
            level: attempt.level,
          });
          const { settings } = registered;
          attempt.dir = registered.dir;
          attempt.waiting = true;
          const waited = yield* sessionOpen.waitSlot(attempt.row, {
            spec,
            binding: attempt.binding,
            worker: false,
            since: yield* nanoseconds,
          });
          attempt.waiting = false;
          if (waited.left) {
            yield* logged("add the queue step", addQueueStep(attempt, "fail"), attempt);
            yield* finish(attempt, "declined", undefined);
            return false;
          }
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
          const prepared = yield* go.prepare({ repository, number });
          if (prepared.over) {
            yield* finish(attempt, "done", undefined);
            return false;
          }
          const result = yield* converse(attempt, settings, prepared.prompt);
          if (result.kind === "moved") {
            yield* finish(attempt, "moved", undefined);
            return true;
          }
          if (result.kind === "hung") {
            yield* Effect.logWarning("Triager: the turn failed").pipe(
              Effect.annotateLogs({ issue: keyOf(repository, number), error: hungError }),
            );
            yield* finish(attempt, "hung", undefined);
            return false;
          }
          if (result.kind === "failed") {
            yield* Effect.logWarning("Triager: the turn failed").pipe(
              Effect.annotateLogs({ issue: keyOf(repository, number), error: result.error }),
            );
            yield* finish(attempt, "failed", result.error);
            return false;
          }
          yield* finish(attempt, "done", undefined);
          yield* go.finish({ repository, number, text: result.text });
          return false;
        }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("Triager failed").pipe(
                Effect.annotateLogs({ issue: keyOf(repository, number), error: describe(error) }),
              );
              if (!attempt.ended) {
                if (attempt.waiting) {
                  yield* logged("add the queue step", addQueueStep(attempt, "fail"), attempt);
                }
                yield* logged(
                  "end the failed session",
                  finish(attempt, "failed", describe(error)),
                  attempt,
                );
              }
              return false;
            }),
          ),
          stopped(attempt),
        );
      });

      // startRun runs the Triager of the issue in the background. The caller holds a count of the drain. A turn that ends
      // with no stop ends in the table triager_turns. A turn that a stop ends stays there.
      const startRun = Effect.fn("Triagers.startRun")(function* (
        repository: string,
        number: number,
      ) {
        const key = keyOf(repository, number);
        const run: Run = { fiber: undefined };
        runs.set(key, run);
        run.fiber = yield* Effect.gen(function* () {
          let moved = true;
          while (moved) {
            moved = yield* runTurn(repository, number);
            if (moved && !(yield* tryTrack.pipe(Effect.orElseSucceed(() => false)))) {
              break;
            }
          }
          if (!moved) {
            yield* endTurn(repository, number);
          }
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Triager failed").pipe(
              Effect.annotateLogs({ issue: key, error: describe(error) }),
            ),
          ),
          Effect.onExit(() =>
            Effect.sync(() => {
              if (runs.get(key) === run) {
                runs.delete(key);
              }
            }),
          ),
          Effect.forkIn(scope),
        );
      });

      const restartLocked = Effect.fn("Triagers.restartLocked")(function* (
        repository: string,
        number: number,
      ) {
        if (!(yield* tryTrack)) {
          return yield* addTurn(repository, number);
        }
        const running = runs.get(keyOf(repository, number));
        if (running?.fiber !== undefined) {
          yield* Fiber.interrupt(running.fiber);
        }
        yield* addTurn(repository, number).pipe(Effect.onError(() => untrack));
        yield* startRun(repository, number);
      });

      const restart = Effect.fn("Triagers.restart")(function* (repository: string, number: number) {
        yield* startLock(keyOf(repository, number)).withPermits(1)(
          restartLocked(repository, number),
        );
      });

      // restartHeld starts the Triager of the held turn number. It starts none while another restart of the same issue
      // runs, because that restart starts the Triager, and none when the Triager runs or its turn ended while the caller
      // read GitHub.
      const restartHeld = Effect.fn("Triagers.restartHeld")(function* (
        repository: string,
        number: number,
      ) {
        yield* startLock(keyOf(repository, number)).withPermitsIfAvailable(1)(
          Effect.gen(function* () {
            if (runs.has(keyOf(repository, number))) {
              return;
            }
            const held = yield* database(listTurns(repository));
            if (held.some((turn) => turn.issue === number)) {
              yield* restartLocked(repository, number);
            }
          }),
        );
      });

      const stop = Effect.fn("Triagers.stop")(function* (repository: string, number: number) {
        const running = runs.get(keyOf(repository, number));
        if (running?.fiber !== undefined) {
          yield* Fiber.interrupt(running.fiber).pipe(Effect.forkIn(scope));
        }
        yield* endTurn(repository, number);
      });

      const startHeld = Effect.fn("Triagers.startHeld")(function* (repository: string) {
        if (yield* drain.draining) {
          return;
        }
        const numbers = (yield* database(listTurns(repository)))
          .map((turn) => turn.issue)
          .filter((number) => !runs.has(keyOf(repository, number)));
        const pending = (yield* database(listPending(repository))).map((change) => change.number);
        for (const number of numbers) {
          if (pending.includes(number)) {
            continue;
          }
          const read = yield* github.repository(repository);
          const found = yield* readIssue(read, number);
          const fields = Option.map(found, issueFields);
          const held =
            Option.isSome(fields) &&
            (yield* triaging({
              repository,
              number,
              state: fields.value.state,
              labels: fields.value.labels,
            }));
          if (!held) {
            yield* endTurn(repository, number);
            continue;
          }
          yield* restartHeld(repository, number);
        }
      });

      return Triagers.of({ restart, stop, addTurn, triaging, startHeld });
    }),
  );
}
