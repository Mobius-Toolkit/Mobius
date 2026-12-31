import {
  Cause,
  Clock,
  Config,
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SqlClient, SqlSchema } from "effect/sql";
import { markEnv, newMark, stopMarked } from "./acp/Marks.ts";
import { scriptEnv } from "./acp/Command.ts";
import { type CheckAnswer, CheckFailed, CheckNotWaiting, type CheckRequest } from "./api/Checks.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import { Drain } from "./Drain.ts";
import { GoSession } from "./GoSession.ts";
import { GoSocket } from "./GoSocket.ts";
import { Load } from "./Load.ts";
import { McpHost } from "./McpHost.ts";
import { SessionHolds } from "./SessionHolds.ts";
import { Slots } from "./Slots.ts";
import { Steps } from "./Steps.ts";
import { TranscriptWriter } from "./TranscriptWriter.ts";
import { compact } from "./transcript/Line.ts";

const loadPoll = Duration.seconds(10);
const loadWaitEvent = Duration.minutes(30);
const outputGrace = Duration.seconds(5);
const defaultGap = 60;

const lowLoad = { kind: "low_load", reason: "waits for a low load" };

const seconds = (millis: number) => `${Number((millis / 1000).toFixed(3))}s`;

// goDuration writes a time as Go does: "250ms", "1.5s", "2m3.5s" and "1h0m0s".
export const goDuration = (millis: number) => {
  if (millis < 1000) {
    return `${millis}ms`;
  }
  if (millis < 60_000) {
    return seconds(millis);
  }
  const minutes = Math.floor(millis / 60_000);
  const rest = seconds(millis - minutes * 60_000);
  return minutes < 60
    ? `${minutes}m${rest}`
    : `${Math.floor(minutes / 60)}h${minutes % 60}m${rest}`;
};

const database = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const viaGo = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.mapError((error) => new CheckFailed({ error: error.message })));

const failureResult = (exit: Exit.Failure<unknown, unknown>) =>
  Cause.hasInterrupts(exit.cause) ? "stopped" : "fail";

interface LoadWait {
  readonly now: Deferred.Deferred<void>;
  readonly ciFix: boolean;
  readonly since: number;
}

// A CI fix check comes before each other check. Two CI fix checks come in the order of their wait start, then by session
// id. The other checks have no order.
const before = (session: number, wait: LoadWait, other: number, otherWait: LoadWait) => {
  if (!wait.ciFix || !otherWait.ciFix) {
    return wait.ciFix;
  }
  return wait.since !== otherWait.since ? wait.since < otherWait.since : session < other;
};

export class Checks extends Context.Service<
  Checks,
  {
    // run runs the script of the check or of the init of the worktree in a check slot. A check waits for a check slot and
    // for a low load first. It shows each phase in the queue reason and in the Transcript of the session, and it adds the
    // step rows. A worktree with no script passes.
    readonly run: (
      request: typeof CheckRequest.Type,
    ) => Effect.Effect<typeof CheckAnswer.Type, CheckFailed | DatabaseError>;
    // startNow ends the wait for a low load of the check of the session, so the check starts at once with no regard for the
    // load and for the gap. It gives the text of the Record.
    readonly startNow: (session: number) => Effect.Effect<string, CheckNotWaiting | DatabaseError>;
  }
>()("mobius/server/Checks") {
  static readonly layer = Layer.effect(
    Checks,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const slots = yield* Slots;
      const drain = yield* Drain;
      const holds = yield* SessionHolds;
      const steps = yield* Steps;
      const transcript = yield* TranscriptWriter;
      const go = yield* GoSession;
      const goSocket = yield* GoSocket;
      const load = yield* Load;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const services = yield* Effect.context<
        FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
      >();
      const agentPath = yield* Config.String("MOBIUS_AGENT_PATH");
      const gap = Duration.seconds(
        yield* Config.Int("MOBIUS_CHECK_GAP_SECONDS").pipe(Config.withDefault(defaultGap)),
      );

      let running = 0;
      let version = 0;
      const gates = new Set<Deferred.Deferred<void>>();
      let lastStart: number | null = null;
      const waits = new Map<number, LoadWait>();

      const notify = Effect.gen(function* () {
        version += 1;
        const open = [...gates];
        gates.clear();
        for (const gate of open) {
          yield* Deferred.succeed(gate, undefined);
        }
      });

      const changed = Effect.fn("Checks.changed")(function* (since: number) {
        if (version > since) {
          return;
        }
        const gate = yield* Deferred.make<void>();
        gates.add(gate);
        yield* Deferred.await(gate).pipe(
          Effect.onExit(() => Effect.sync(() => gates.delete(gate))),
        );
      });

      const readOrganization = SqlSchema.findAll({
        Request: Schema.Int,
        Result: Schema.Struct({ organization: Schema.String }),
        execute: (session) => sql`SELECT organization FROM sessions WHERE id = ${session}`,
      });

      const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
      const mcpHost = yield* McpHost;

      const addStep = Effect.fn("Checks.addStep")(function* (
        request: typeof CheckRequest.Type,
        kind: string,
        startedAt: string,
        endedAt: string,
        attempt: number | null,
        result: string,
      ) {
        yield* steps
          .add({
            kind,
            session: request.session,
            ...request.group,
            startedAt,
            endedAt,
            attempt,
            result,
          })
          .pipe(
            Effect.catchTag("DatabaseError", (error) =>
              Effect.logWarning("The step was not added").pipe(
                Effect.annotateLogs({
                  session: String(request.session),
                  kind,
                  error: String(error.cause),
                }),
              ),
            ),
          );
      });

      // A wait that ends with an error or an interrupt adds its step row with the result fail or stopped.
      const stepOf = <A, E, R>(
        request: typeof CheckRequest.Type,
        kind: string,
        attempt: number | null,
        effect: Effect.Effect<A, E, R>,
      ) =>
        Effect.gen(function* () {
          const startedAt = yield* now;
          return yield* effect.pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                const result = Exit.isSuccess(exit) ? "" : failureResult(exit);
                yield* addStep(request, kind, startedAt, yield* now, attempt, result);
              }),
            ),
          );
        });

      // The script of a run that ends with an error or an interrupt adds its step row with the result fail or stopped.
      const failedStep = <A, E, R>(
        request: typeof CheckRequest.Type,
        kind: string,
        attempt: number | null,
        startedAt: string,
        effect: Effect.Effect<A, E, R>,
      ) =>
        effect.pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit)
              ? Effect.gen(function* () {
                  yield* addStep(
                    request,
                    kind,
                    startedAt,
                    yield* now,
                    attempt,
                    failureResult(exit),
                  );
                })
              : Effect.void,
          ),
        );

      const phase = Effect.fn("Checks.phase")(function* (
        session: number,
        wait: { readonly kind: string; readonly reason: string } | null,
        text: string,
      ) {
        yield* viaGo(go.slotWait(session, wait, false));
        yield* transcript.add(session, "check", compact({ text }), false);
      });

      const tryTake = (maxChecks: number) =>
        Effect.sync(() => {
          if (running < maxChecks) {
            running += 1;
            return true;
          }
          return false;
        });

      // While the drain is on, the drain does not count the session, and the session takes no slot. After the end of the
      // drain, the session counts again before it takes a slot. After seal, it takes no slot until the restart ends it.
      const waitForSlot = Effect.fn("Checks.waitForSlot")(function* (
        request: typeof CheckRequest.Type,
      ) {
        while (true) {
          const slotVersion = (yield* slots.wait(-1)).version;
          const ownVersion = version;
          const draining = yield* drain.draining;
          const counted = yield* holds
            .count(request.session, draining ? "uncount" : "count")
            .pipe(
              Effect.catchTag("GoSocketError", (error) =>
                Effect.fail(new CheckFailed({ error: error.message })),
              ),
            );
          if (counted && !draining && (yield* tryTake(request.maxChecks))) {
            return;
          }
          yield* Effect.raceFirst(slots.wait(slotVersion), changed(ownVersion));
        }
      });

      const startCheck = Effect.fn("Checks.startCheck")(function* (session: number, own: LoadWait) {
        const average = yield* load.average;
        const time = yield* Clock.currentTimeMillis;
        return yield* Effect.sync(() => {
          if (average >= load.cores) {
            return { average, ready: false };
          }
          for (const [other, wait] of waits) {
            if (other !== session && before(other, wait, session, own)) {
              return { average, ready: false };
            }
          }
          if (lastStart !== null && time - lastStart < Duration.toMillis(gap)) {
            return { average, ready: false };
          }
          lastStart = time;
          waits.delete(session);
          return { average, ready: true };
        });
      });

      // The wait for a low load: the check of a CI fix task starts before each other check. After loadWaitEvent of one wait,
      // the Lead gets one event.
      const waitForLowLoad = Effect.fn("Checks.waitForLowLoad")(function* (
        request: typeof CheckRequest.Type,
      ) {
        const session = request.session;
        const start = yield* Clock.currentTimeMillis;
        const wait: LoadWait = {
          now: yield* Deferred.make<void>(),
          ciFix: request.ciFix,
          since: start,
        };
        let state = yield* startCheck(session, wait);
        if (state.ready) {
          return;
        }
        yield* stepOf(
          request,
          "low_load",
          null,
          Effect.gen(function* () {
            yield* Effect.sync(() => waits.set(session, wait));
            yield* phase(
              session,
              lowLoad,
              `The check waits for a low load. The 1-minute load average is ${state.average.toFixed(2)}, and the machine has ${load.cores} cores.`,
            ).pipe(Effect.onError(() => Effect.sync(() => waits.delete(session))));
            let reported = false;
            while (true) {
              const started = yield* Effect.raceFirst(
                Deferred.await(wait.now).pipe(Effect.as(false)),
                Effect.sleep(loadPoll).pipe(Effect.as(true)),
              );
              if (!started) {
                lastStart = yield* Clock.currentTimeMillis;
                yield* Effect.sync(() => waits.delete(session));
                yield* phase(session, lowLoad, "The Owner started the check at once.");
                return;
              }
              state = yield* startCheck(session, wait);
              if (state.ready) {
                return;
              }
              if (
                !reported &&
                (yield* Clock.currentTimeMillis) - start >= Duration.toMillis(loadWaitEvent)
              ) {
                reported = true;
                const { event } = request;
                const time = yield* now;
                const stamp = `${time.slice(0, 10)} ${time.slice(11, 16)} UTC`;
                yield* viaGo(
                  go.leadEvent({
                    workstreamRepository: event.workstreamRepository,
                    workstream: event.workstream,
                    repository: event.repository,
                    issue: event.issue,
                    kind: "load_wait",
                    text: `${stamp} long wait for a low load of ${event.name}: the .mobius/check waited ${Duration.toMinutes(loadWaitEvent)} minutes. The 1-minute load average is ${state.average.toFixed(2)}, and the machine has ${load.cores} cores.`,
                    links: [event.link],
                  }),
                );
              }
            }
          }).pipe(Effect.ensuring(Effect.sync(() => waits.delete(session)))),
        );
      });

      const scriptOutput = Effect.fn("Checks.scriptOutput")(function* (
        request: typeof CheckRequest.Type,
        portUrl: string,
      ) {
        const script = path.join(request.dir, ".mobius", request.kind);
        const exists = yield* fs.exists(script).pipe(Effect.orElseSucceed(() => false));
        if (!exists) {
          return { passed: true, timedOut: false, output: "" };
        }
        const mark = yield* newMark;
        const command = ChildProcess.make(
          "/bin/sh",
          ["-c", `exec nice -n 10 ./.mobius/${request.kind} 2>&1`],
          {
            cwd: request.dir,
            env: {
              ...scriptEnv(
                { ghTokenUrl: "", ghMark: "", portUrl },
                agentPath,
                `${request.dataDir}/agent-env`,
              ),
              [markEnv]: mark,
            },
            extendEnv: true,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "ignore",
            killSignal: "SIGKILL",
          },
        );
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(command);
            const output = yield* Ref.make("");
            const reader = yield* handle.stdout.pipe(
              Stream.decodeText(),
              Stream.runForEach((chunk) => Ref.update(output, (text) => text + chunk)),
              Effect.forkScoped,
            );
            const exit = yield* handle.exitCode.pipe(
              Effect.timeoutOption(Duration.millis(request.timeoutMillis)),
            );
            // The mark finds each process that the script started. Until then, such a process can hold the pipe open.
            yield* handle.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore);
            yield* stopMarked(mark).pipe(Effect.provide(services));
            yield* Fiber.join(reader).pipe(Effect.timeoutOption(outputGrace));
            const text = yield* Ref.get(output);
            if (Option.isNone(exit)) {
              return {
                passed: false,
                timedOut: true,
                output: `${text}\n.mobius/${request.kind} did not end in ${goDuration(request.timeoutMillis)}.\n`,
              };
            }
            return { passed: exit.value === 0, timedOut: false, output: text };
          }),
        ).pipe(
          Effect.onInterrupt(() => stopMarked(mark).pipe(Effect.provide(services))),
          Effect.mapError(
            (cause) => new CheckFailed({ error: `.mobius/${request.kind}: ${String(cause)}` }),
          ),
        );
      });

      const withPorts = <A, E, R>(
        request: typeof CheckRequest.Type,
        use: (portUrl: string) => Effect.Effect<A, E, R>,
      ) =>
        Effect.acquireUseRelease(
          mcpHost.openPorts(),
          (key) => use(`http://${request.agentsAddr}/ports/${key}`),
          (key) => mcpHost.closeKey(key),
        );

      const runInit = Effect.fn("Checks.runInit")(function* (request: typeof CheckRequest.Type) {
        const { session } = request;
        yield* phase(
          session,
          { kind: "init", reason: "runs .mobius/init" },
          ".mobius/init started.",
        );
        const started = yield* Clock.currentTimeMillis;
        const startedAt = yield* now;
        const answer = yield* failedStep(
          request,
          "init",
          null,
          startedAt,
          withPorts(request, (portUrl) => scriptOutput(request, portUrl)),
        );
        const endedAt = yield* now;
        const elapsed = goDuration((yield* Clock.currentTimeMillis) - started);
        const [text, result] = answer.passed
          ? [`.mobius/init passed in ${elapsed}.`, "pass"]
          : answer.timedOut
            ? [`.mobius/init did not end in ${goDuration(request.timeoutMillis)}.`, "timeout"]
            : [`.mobius/init failed in ${elapsed}.`, "fail"];
        yield* addStep(request, "init", startedAt, endedAt, null, result);
        yield* phase(session, null, text);
        return answer;
      });

      const runCheck = Effect.fn("Checks.runCheck")(function* (request: typeof CheckRequest.Type) {
        const { session } = request;
        let held = false;
        return yield* Effect.gen(function* () {
          if (yield* tryTake(request.maxChecks)) {
            held = true;
          } else {
            yield* stepOf(
              request,
              "check_slot",
              null,
              Effect.gen(function* () {
                yield* phase(
                  session,
                  { kind: "check_slot", reason: "waits for a check slot" },
                  "The session waits for a check slot.",
                );
                yield* waitForSlot(request);
                held = true;
              }),
            );
          }
          yield* waitForLowLoad(request);
          const started = yield* Clock.currentTimeMillis;
          yield* phase(
            session,
            { kind: "local_check", reason: "runs .mobius/check" },
            ".mobius/check started.",
          );
          const startedAt = yield* now;
          const answer = yield* failedStep(
            request,
            "check",
            request.attempt,
            startedAt,
            withPorts(request, (portUrl) => scriptOutput(request, portUrl)),
          );
          const endedAt = yield* now;
          const elapsed = goDuration((yield* Clock.currentTimeMillis) - started);
          const [text, result] = answer.passed
            ? [`.mobius/check passed in ${elapsed}.`, "pass"]
            : answer.timedOut
              ? [`.mobius/check did not end in ${goDuration(request.timeoutMillis)}.`, "timeout"]
              : [`.mobius/check failed in ${elapsed}.`, "fail"];
          yield* addStep(request, "check", startedAt, endedAt, request.attempt, result);
          yield* phase(session, null, text);
          return answer;
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              if (held) {
                held = false;
                running -= 1;
                yield* notify;
              }
            }),
          ),
        );
      });

      const run = (request: typeof CheckRequest.Type) =>
        request.kind === "init" ? runInit(request) : runCheck(request);

      const startNow = Effect.fn("Checks.startNow")(function* (session: number) {
        const wait = waits.get(session);
        if (wait === undefined) {
          return yield* new CheckNotWaiting({
            error: `The check of session ${session} does not wait for a low load.`,
          });
        }
        const rows = yield* database(readOrganization(session));
        yield* Deferred.succeed(wait.now, undefined);
        const text = `You started the check of session ${session} now.`;
        yield* goSocket.record({
          text,
          chats: [{ organization: rows[0]?.organization ?? "", repository: "", workstream: 0 }],
          links: [],
        });
        return text;
      });

      return Checks.of({ run, startNow });
    }),
  );
}
