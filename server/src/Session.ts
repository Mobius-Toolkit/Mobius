import { Clock, Context, Duration, Effect, Fiber, Layer, Option, Queue, Schema } from "effect";
import { AcpRunner } from "./AcpRunner.ts";
import type { DatabaseError } from "./api/DatabaseError.ts";
import type { PauseTrigger } from "./api/Pauses.ts";
import {
  SessionFailed,
  SessionNotFound,
  type BackgroundWait,
  type PromptedTurn,
  type PromptTurn,
  type SteeredTurn,
} from "./api/Sessions.ts";
import { waitBackgroundTasks } from "./BackgroundWait.ts";
import { GoSession } from "./GoSession.ts";
import { type CountMode, SessionHolds } from "./SessionHolds.ts";
import type { GoSocketError } from "./GoSocket.ts";
import { Pauses } from "./Pauses.ts";
import { SessionLimits } from "./SessionLimits.ts";
import { SessionReplies } from "./SessionReplies.ts";
import { SessionTurns, type TurnState } from "./SessionTurns.ts";
import { compact } from "./transcript/Line.ts";
import { TranscriptWriter } from "./TranscriptWriter.ts";
import { TurnUsage } from "./TurnUsage.ts";

// A Prompt ends with one of these when its caller must act on the end: the Role of the session changed its Harness while
// the session waited for a pause, the agent had no activity after the last retry, a stop ended the wait for an
// autonomous turn, or the agent called cannot_do in an autonomous turn.
class Moved extends Schema.TaggedError<Moved>()("Moved", {}) {}
class Hung extends Schema.TaggedError<Hung>()("Hung", {}) {}
class Stopped extends Schema.TaggedError<Stopped>()("Stopped", {}) {}
class CannotDone extends Schema.TaggedError<CannotDone>()("CannotDone", {}) {}

// The adapter of Claude Code ends a turn that the subscription cannot serve with this error of ACP, also when it sent no
// reply text.
const authRequiredCode = -32000;
const authRequiredMessage = "Authentication required";

const viaGo = <A>(effect: Effect.Effect<A, GoSocketError>) =>
  effect.pipe(Effect.mapError((error) => new SessionFailed({ error: error.message })));

// hint is the last reset time of a rate limit of the session in milliseconds since the epoch, or 0.
const errorTrigger = (
  error: SessionFailed | SessionNotFound,
  hint: number,
): typeof PauseTrigger.Type | undefined => {
  const acp = error instanceof SessionFailed ? error.acp : undefined;
  if (acp === undefined) {
    return undefined;
  }
  return {
    kind: "error",
    error: {
      code: acp.code,
      message: acp.message,
      data: acp.data === undefined || acp.data === null ? null : JSON.stringify(acp.data),
    },
    hint: hint === 0 ? null : BigInt(hint) * 1_000_000n,
  };
};

const incompleteStops = ["max_tokens", "max_turn_requests", "refusal"];

// The time between two checks of the wait for an autonomous turn, and between two cancels of a stop.
const quietPoll = Duration.millis(20);
const cancelResend = Duration.seconds(1);

const incompletePrompt = (reason: string) =>
  `Your previous turn ended with the stop reason \`${reason}\` before your work was complete. Read the state of your work and continue. The prompt of that turn follows.`;

const promptRow = (text: string, images: typeof PromptTurn.Type.images): string =>
  JSON.stringify({
    text,
    ...(images.length === 0
      ? {}
      : {
          images: images.map((image) => ({
            mimeType: image.mimeType,
            size: atob(image.data).length,
          })),
        }),
  });

type Sent =
  | { readonly kind: "done" }
  | { readonly kind: "incomplete"; readonly reason: string }
  | { readonly kind: "hung" }
  | { readonly kind: "failed"; readonly error: SessionFailed | SessionNotFound };

export class Session extends Context.Service<
  Session,
  {
    // prompt adds text to the Transcript, sends it with images, and holds until the turn ends. While the Harness has a
    // pause, it waits for its end before it sends text, and a stop ends the wait. After a usage limit, it sends text again
    // after the end of the pause. The save prompt of a closing chat waits for no pause: it is not sent during a pause, and a
    // usage limit of it ends the prompt with no second send.
    readonly prompt: (
      id: string,
      request: typeof PromptTurn.Type,
    ) => Effect.Effect<typeof PromptedTurn.Type, SessionFailed | SessionNotFound | DatabaseError>;
    // stop asks the agent to end the turn that runs. While no turn runs, or while a prompt waits for a pause, it only marks
    // the stop, so no prompt goes out and no cancel reaches an autonomous turn.
    // waitBeforeOpen holds until the Harness has no pause, for a session row that has no agent yet.
    readonly waitBeforeOpen: (
      row: number,
      harness: string,
      role: string,
      followsRole: boolean,
    ) => Effect.Effect<"done" | "moved", SessionFailed | DatabaseError>;
    readonly stop: (
      id: string,
      action: "request" | "take",
    ) => Effect.Effect<void, SessionFailed | SessionNotFound>;
    readonly cancel: (
      id: string,
      sending: boolean,
    ) => Effect.Effect<void, SessionFailed | SessionNotFound>;
    // steer puts text into the turn that sends a prompt. It does nothing while no turn sends a prompt.
    readonly steer: (
      id: string,
      text: string,
      startTimeout: number,
    ) => Effect.Effect<typeof SteeredTurn.Type, SessionFailed | SessionNotFound>;
    // resendDetails gives the new details that wait to the turn of the ACP session id until its fiber ends, at each wake
    // and each second. With steering, it first puts the details into the running turn, and the turn continues. When a
    // steering request fails, or gives no injection, it steers no more and it sends the cancel. Only this loop sends the
    // cancel, so the cancel never reaches a later turn.
    readonly resendDetails: (
      id: string,
      row: number,
      steering: boolean,
      detailsPrefix: string,
      startTimeout: number,
    ) => Effect.Effect<never>;
    readonly delivery: (
      id: string,
      action: "set" | "deliver",
      message: number,
    ) => Effect.Effect<void, SessionFailed | SessionNotFound>;
    // cannotDo sets the reason of the cannot_do call and ends the background state, or reads the reason.
    readonly cannotDo: (
      id: string,
      action: "set" | "read",
      reason: string,
    ) => Effect.Effect<string, SessionNotFound>;
    // details changes or reads the new details that wait. A steered removes the given details from the front, when they are
    // there. It gives the details after the change, and for a take the details that it took.
    readonly details: (
      id: string,
      action: "read" | "push" | "take" | "set" | "restore" | "steered",
      text: string,
      details: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, SessionNotFound>;
    // waitWake holds until a push of details, or until timeout milliseconds pass. It gives true after a push.
    readonly waitWake: (id: string, timeout: number) => Effect.Effect<boolean, SessionNotFound>;
    readonly saving: (
      id: string,
      action: "set" | "read",
      saving: boolean,
    ) => Effect.Effect<boolean, SessionNotFound>;
    // waiting tells that a background task runs and no new details wait.
    readonly background: (
      id: string,
    ) => Effect.Effect<{ background: boolean; waiting: boolean }, SessionNotFound>;
    // waitBackground sends the prompt of wait.turn while a background task runs and no new details wait, and again each
    // wait.interval milliseconds, until no background task runs. After wait.timeout milliseconds it adds wait.note and ends.
    // New details end the wait at once.
    readonly waitBackground: (
      id: string,
      wait: typeof BackgroundWait.Type,
    ) => Effect.Effect<typeof PromptedTurn.Type, SessionFailed | SessionNotFound | DatabaseError>;
  }
>()("mobius/server/Session") {
  static readonly layer = Layer.effect(
    Session,
    Effect.gen(function* () {
      const runner = yield* AcpRunner;
      const turns = yield* SessionTurns;
      const limits = yield* SessionLimits;
      const replies = yield* SessionReplies;
      const usage = yield* TurnUsage;
      const transcript = yield* TranscriptWriter;
      const pauses = yield* Pauses;
      const go = yield* GoSession;
      const holds = yield* SessionHolds;

      const stateOf = Effect.fn("Session.stateOf")(function* (id: string) {
        const info = yield* runner.sessionInfo(id);
        const state = yield* turns.find(info.row);
        if (Option.isNone(state)) {
          return yield* new SessionNotFound({ error: `no session ${id}` });
        }
        return { info, state: state.value };
      });

      // rowState finds the turn state by the session row. The state of a row exists from its add to its end.
      const rowState = Effect.fn("Session.rowState")(function* (row: string) {
        const state = yield* turns.find(Number(row));
        if (Option.isNone(state)) {
          return yield* new SessionNotFound({ error: `no session ${row}` });
        }
        return state.value;
      });

      const clearTurn = Effect.fn("Session.clearTurn")(function* (row: number, state: TurnState) {
        state.turn = false;
        yield* limits.clear(row);
      });

      const pause = Effect.fn("Session.pause")(function* (
        row: number,
        harness: string,
        trigger: typeof PauseTrigger.Type,
      ) {
        const session = yield* viaGo(go.pauseSession(row));
        return yield* pauses
          .pause({ harness, trigger, session })
          .pipe(
            Effect.catchTag("PauseFailed", (error) =>
              Effect.fail(new SessionFailed({ error: error.error })),
            ),
          );
      });

      // waitForPause holds until the Harness has no pause. The session shows the pause in its queue reason while it
      // waits. While the drain is on, the drain does not count the session. After the end of the pause, the session counts
      // again before it goes on. After seal, it does not go on: it waits until the restart ends it.
      const waitForPause = Effect.fn("Session.waitForPause")(function* (
        row: number,
        stopped: Queue.Queue<void>,
        stopRequested: () => boolean,
        info: { readonly harness: string },
        role: string,
        followsRole: boolean,
      ) {
        let shown = false;
        let version = -1;
        let epoch = "";
        const counted = (mode: CountMode) =>
          holds
            .count(row, mode)
            .pipe(
              Effect.catchTag("GoSocketError", (error) =>
                Effect.fail(new SessionFailed({ error: error.message })),
              ),
            );
        const wait = Effect.gen(function* () {
          while (true) {
            const roles = yield* viaGo(go.pauseRoles);
            const result = yield* Effect.raceFirst(
              pauses
                .waitForPause({
                  session: row,
                  harness: info.harness,
                  role,
                  followsRole,
                  roles,
                  since: version,
                  epoch,
                })
                .pipe(Effect.map((answer) => Option.some(answer))),
              Queue.take(stopped).pipe(Effect.as(Option.none())),
            );
            if (Option.isNone(result)) {
              if (stopRequested()) {
                yield* counted("count");
                if (shown) {
                  yield* viaGo(go.pauseShown(row, null));
                }
                return yield* new Stopped();
              }
              continue;
            }
            const answer = result.value;
            version = answer.version;
            epoch = answer.epoch;
            if (answer.moved) {
              return yield* new Moved();
            }
            if (answer.pause === null) {
              if (!(yield* counted("count"))) {
                continue;
              }
              if (shown) {
                yield* viaGo(go.pauseShown(row, null));
              }
              return;
            }
            if (yield* viaGo(go.movesOnPause(row))) {
              if (!(yield* counted("count"))) {
                continue;
              }
              return yield* new Moved();
            }
            // A restart that sees the pause reason must find the session uncounted, so the count comes first.
            yield* counted("draining");
            if (!shown) {
              yield* viaGo(go.pauseShown(row, answer.pause.until));
              shown = true;
            }
          }
        });
        yield* wait.pipe(Effect.ensuring(pauses.forget(row)));
      });

      const note = Effect.fn("Session.note")(function* (row: number, text: string) {
        yield* transcript.note(row, text);
      });

      // retryHang counts a hang and gives the retry prompt. After the last retry, it adds a note and fails.
      const retryHang = Effect.fn("Session.retryHang")(function* (
        row: number,
        state: TurnState,
        request: typeof PromptTurn.Type,
      ) {
        const { limits: bounds, texts } = request;
        if (state.retries >= bounds.maxRetries) {
          yield* note(
            row,
            `The agent had no activity for ${texts.hangFor} after ${bounds.maxRetries} retries. Mobius stops the session.`,
          );
          return yield* new Hung();
        }
        state.retries += 1;
        yield* note(
          row,
          `The agent had no activity for ${texts.hangFor}. Mobius stopped the turn and sends retry ${state.retries} of ${bounds.maxRetries}.`,
        );
        return texts.retry;
      });

      // waitQuiet holds until no autonomous turn runs. When the agent has no activity for the hang timeout, the agent is
      // stuck in the autonomous turn: it sends the cancel, forgets the turn, and fails with Hung. A stop fails with Stopped.
      // A cannot_do of the agent in the autonomous turn fails with CannotDone, because the cancel of cannot_do may end that
      // turn with no autonomous end.
      const waitQuiet = Effect.fn("Session.waitQuiet")(function* (
        id: string,
        state: TurnState,
        hangTimeout: number,
      ) {
        let last = yield* Clock.currentTimeMillis;
        while (true) {
          if (state.stopRequested) {
            return yield* new Stopped();
          }
          if (state.cannotDo !== "") {
            state.autonomous = false;
            return yield* new CannotDone();
          }
          const busy = state.autonomous;
          last = Math.max(last, state.activity.last);
          const now = yield* Clock.currentTimeMillis;
          if (busy && now - last >= hangTimeout) {
            state.autonomous = false;
            yield* runner.cancel(id).pipe(Effect.ignore);
            return yield* new Hung();
          }
          if (!busy) {
            return;
          }
          // The wait ends with a failure when the session closed.
          yield* runner.sessionInfo(id);
          yield* Effect.sleep(quietPoll);
        }
      });

      // watchAbsorbed holds until an autonomous turn ended while the prompt runs and no work update came for the absorb
      // timeout. Then the CLI took the prompt into the autonomous turn and the prompt gets no response: it sends the cancel
      // and returns.
      const watchAbsorbed = Effect.fn("Session.watchAbsorbed")(function* (
        id: string,
        state: TurnState,
        absorbTimeout: number,
      ) {
        while (true) {
          yield* Queue.take(state.ended);
          while (state.autonomousEnd !== undefined) {
            const remaining =
              absorbTimeout - ((yield* Clock.currentTimeMillis) - state.autonomousEnd);
            if (remaining <= 0) {
              yield* runner.cancel(id).pipe(Effect.ignore);
              return;
            }
            yield* Effect.sleep(Duration.millis(remaining));
          }
        }
      });

      // resendStop sends the cancel again until the next turn starts, because a cancel that the agent gets before it reads
      // the prompt request does not end the turn.
      const resendStop = Effect.fn("Session.resendStop")(function* (id: string, state: TurnState) {
        while (true) {
          yield* Effect.sleep(cancelResend);
          if (state.stopping) {
            yield* runner.cancel(id).pipe(Effect.ignore);
          }
        }
      });

      // sendPrompt sends text and images and holds until the response of the agent. It watches the turn.
      const sendPrompt = Effect.fn("Session.sendPrompt")(function* (
        id: string,
        row: number,
        state: TurnState,
        request: typeof PromptTurn.Type,
        text: string,
        images: typeof PromptTurn.Type.images,
      ) {
        const { limits: bounds, texts } = request;
        yield* Queue.clear(state.ended);
        let absorbed = false;
        const watcher = yield* watchAbsorbed(id, state, bounds.absorbTimeout).pipe(
          Effect.andThen(
            Effect.sync(() => {
              absorbed = true;
            }),
          ),
          Effect.forkChild,
        );
        const resender = yield* resendStop(id, state).pipe(Effect.forkChild);
        state.sending = true;
        const result = yield* runner
          .prompt(id, {
            text,
            images,
            watch: {
              session: row,
              retries: state.retries,
              hangTimeout: bounds.hangTimeout,
              backgroundTimeout: bounds.backgroundTimeout,
              startTimeout: bounds.startTimeout,
              checkText: texts.retry,
              checkNote: `The agent had no activity for ${texts.hangFor}. Mobius asks the agent for its state and does not stop the turn.`,
              openCallNote: `The agent had no activity for ${texts.hangFor} and a tool call is open. Mobius sends no cancel until ${texts.backgroundFor} after the last activity.`,
            },
          })
          .pipe(
            Effect.result,
            Effect.ensuring(
              Effect.sync(() => {
                state.sending = false;
              }),
            ),
          );
        yield* Fiber.interrupt(resender);
        yield* Fiber.interrupt(watcher);
        const hung = result._tag === "Success" && result.success.hung;
        yield* usage
          .endTurn({
            session: row,
            subject: request.subject,
            acpSession: id,
            dir: request.dir,
            stopReason: result._tag === "Success" ? result.success.stopReason : "",
            failed: result._tag === "Failure" || hung,
            usage: result._tag === "Success" ? result.success.usage : undefined,
            meta: result._tag === "Success" ? result.success.meta : undefined,
          })
          .pipe(
            Effect.catchTag("DatabaseError", (error) =>
              Effect.logWarning("The usage row of the turn was not added").pipe(
                Effect.annotateLogs({ session: String(row), error: String(error.cause) }),
              ),
            ),
          );
        if (hung) {
          return { kind: "hung" } satisfies Sent;
        }
        if (absorbed) {
          yield* note(
            row,
            `The agent ended an autonomous turn and had no more work for ${texts.absorbFor}, so the prompt had no response. Mobius cancelled the prompt and counts the turn as complete.`,
          );
          return { kind: "done" } satisfies Sent;
        }
        if (result._tag === "Failure") {
          return { kind: "failed", error: result.failure } satisfies Sent;
        }
        if (incompleteStops.includes(result.success.stopReason)) {
          return { kind: "incomplete", reason: result.success.stopReason } satisfies Sent;
        }
        return { kind: "done" } satisfies Sent;
      });

      const loop = Effect.fn("Session.loop")(function* (
        id: string,
        request: typeof PromptTurn.Type,
      ) {
        const { info, state } = yield* stateOf(id);
        const row = info.row;
        const bounds = request.limits;
        const role = request.subject.role;
        let text = request.text;
        let images = request.images;
        let retrying = false;
        let lead = "";
        while (true) {
          if (!retrying) {
            let ended = false;
            yield* waitQuiet(id, state, bounds.hangTimeout).pipe(
              Effect.catchTags({
                Hung: () =>
                  retryHang(row, state, request).pipe(
                    Effect.map((retry) => {
                      text = `${retry}\n\n${lead}${text}`;
                      lead = "";
                    }),
                  ),
                Stopped: () =>
                  Effect.sync(() => {
                    state.stopRequested = false;
                    ended = true;
                  }),
                CannotDone: () =>
                  Effect.sync(() => {
                    ended = true;
                  }),
              }),
            );
            if (ended) {
              return;
            }
          }
          const rowJson = promptRow(lead + text, images);
          if (yield* pauses.isPaused(info.harness)) {
            if (state.saving) {
              yield* clearTurn(row, state);
              return;
            }
            state.pauseWaiting = true;
            const waited = yield* waitForPause(
              row,
              state.stopped,
              () => state.stopRequested,
              info,
              role,
              request.followsRole,
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  state.pauseWaiting = false;
                }),
              ),
              Effect.as(false),
              Effect.catchTag("Stopped", () => Effect.succeed(true)),
            );
            if (waited) {
              yield* clearTurn(row, state);
              state.stopRequested = false;
              return;
            }
          }
          if (state.stopRequested) {
            state.stopRequested = false;
            return;
          }
          state.turn = true;
          state.stopping = false;
          state.subagent = false;
          state.autonomousEnd = undefined;
          state.cannotDo = "";
          yield* replies.begin(row);
          yield* transcript
            .add(row, "prompt", rowJson, !state.prompted)
            .pipe(Effect.onError(() => Effect.sync(() => void (state.turn = false))));
          state.prompted = true;
          state.acpPrompted = true;
          yield* limits.begin(row);
          yield* usage.startTurn(row);
          const sent = yield* sendPrompt(id, row, state, request, lead + text, images);
          // While a retry runs, turn stays true, so a late update of the hung turn is no autonomous turn.
          retrying = sent.kind === "hung" && state.retries < bounds.maxRetries;
          let error = sent.kind === "failed" ? sent.error : undefined;
          let incomplete = sent.kind === "incomplete" ? sent.reason : undefined;
          const acp = error instanceof SessionFailed ? error.acp : undefined;
          const subscriptionFailed =
            info.harness === "claude-code" &&
            acp !== undefined &&
            acp.code === authRequiredCode &&
            acp.message === authRequiredMessage;
          const turn = yield* limits.end(row, subscriptionFailed, retrying);
          if ((incomplete !== undefined && turn.limited) || subscriptionFailed) {
            error = undefined;
            incomplete = undefined;
          }
          const wasLimited = (turn.limited && info.harness === "antigravity") || turn.subscription;
          if (!retrying) {
            state.turn = false;
          }
          if (error === undefined && incomplete === undefined && sent.kind !== "hung") {
            state.retries = 0;
            if (!wasLimited) {
              return;
            }
            yield* pause(row, info.harness, {
              kind: "reply",
              text: turn.limitText,
              subscription: turn.subscription,
            });
            if (state.saving) {
              return;
            }
            continue;
          }
          if (sent.kind === "hung") {
            text = yield* retryHang(row, state, request);
            images = [];
            lead = "";
            continue;
          }
          if (incomplete !== undefined) {
            if (state.retries >= bounds.maxRetries) {
              yield* note(
                row,
                `The turn ended with the stop reason ${incomplete} after ${bounds.maxRetries} retries. Mobius sends no more retries.`,
              );
              return yield* new SessionFailed({
                error: `the turn ended with the stop reason ${incomplete} after ${bounds.maxRetries} retries`,
              });
            }
            state.retries += 1;
            yield* note(
              row,
              `The turn ended with the stop reason ${incomplete} before the work was complete. Mobius sends retry ${state.retries} of ${bounds.maxRetries}.`,
            );
            lead = `${incompletePrompt(incomplete)}\n\n`;
            continue;
          }
          if (error === undefined) {
            return;
          }
          const trigger = errorTrigger(error, yield* limits.resetHint(row));
          const answer =
            trigger === undefined ? undefined : yield* pause(row, info.harness, trigger);
          if (answer === undefined || !answer.paused) {
            return yield* error;
          }
          if (state.saving) {
            return;
          }
        }
      });

      const prompt = Effect.fn("Session.prompt")(function* (
        id: string,
        request: typeof PromptTurn.Type,
      ) {
        const outcome = yield* loop(id, request).pipe(
          Effect.as("done" as const),
          Effect.catchTags({
            Moved: () => Effect.succeed("moved" as const),
            Hung: () => Effect.succeed("hung" as const),
            SessionFailed: (error) =>
              runner
                .updates(id)
                .pipe(
                  Effect.flatMap((updates) =>
                    Effect.fail(new SessionFailed({ error: error.error, acp: error.acp, updates })),
                  ),
                ),
          }),
        );
        const { state } = yield* stateOf(id);
        return { outcome, cannotDo: state.cannotDo, updates: yield* runner.updates(id) };
      });

      const waitBeforeOpen = Effect.fn("Session.waitBeforeOpen")(function* (
        row: number,
        harness: string,
        role: string,
        followsRole: boolean,
      ) {
        const stopped = yield* Queue.sliding<void>(1);
        return yield* waitForPause(row, stopped, () => false, { harness }, role, followsRole).pipe(
          Effect.as("done" as const),
          Effect.catchTags({
            Moved: () => Effect.succeed("moved" as const),
            Stopped: () => Effect.succeed("done" as const),
          }),
        );
      });

      const stop = Effect.fn("Session.stop")(function* (id: string, action: "request" | "take") {
        const { state } = yield* stateOf(id);
        if (action === "take") {
          state.stopRequested = false;
          return;
        }
        if (!state.turn || state.pauseWaiting) {
          state.stopRequested = true;
          yield* Queue.offer(state.stopped, undefined);
          return;
        }
        state.stopping = true;
        yield* runner.cancel(id);
      });

      const cancel = Effect.fn("Session.cancel")(function* (id: string, sending: boolean) {
        const { state } = yield* stateOf(id);
        if (sending && !state.sending) {
          return;
        }
        yield* runner.cancel(id);
      });

      const steer = Effect.fn("Session.steer")(function* (
        id: string,
        text: string,
        startTimeout: number,
      ) {
        const { state } = yield* stateOf(id);
        if (!state.sending) {
          return { running: false, injected: false };
        }
        const steered = yield* runner.steer(id, { text, startTimeout });
        return { running: true, injected: steered.injected };
      });

      const steerDetails = Effect.fn("Session.steerDetails")(function* (
        id: string,
        row: number,
        waiting: ReadonlyArray<string>,
        detailsPrefix: string,
        startTimeout: number,
      ) {
        const text = `${detailsPrefix}${waiting.join("\n\n")}`;
        const steered = yield* steer(id, text, startTimeout).pipe(Effect.option);
        if (Option.isNone(steered)) {
          return { running: true, injected: false };
        }
        if (!steered.value.running || !steered.value.injected) {
          return { running: steered.value.running, injected: false };
        }
        yield* details(String(row), "steered", "", waiting).pipe(Effect.ignore);
        yield* transcript.add(row, "prompt", compact({ text }), false).pipe(Effect.ignore);
        return { running: true, injected: true };
      });

      const resendDetails = Effect.fn("Session.resendDetails")(function* (
        id: string,
        row: number,
        steering: boolean,
        detailsPrefix: string,
        startTimeout: number,
      ) {
        let steerOn = steering;
        while (true) {
          yield* waitWake(String(row), 1000).pipe(
            Effect.catch(() => Effect.sleep(Duration.seconds(1))),
          );
          const waiting: ReadonlyArray<string> = yield* details(String(row), "read", "", []).pipe(
            Effect.catch(() => Effect.succeed<ReadonlyArray<string>>([])),
          );
          if (waiting.length === 0) {
            continue;
          }
          if (steerOn) {
            const steered = yield* steerDetails(id, row, waiting, detailsPrefix, startTimeout);
            if (!steered.running || steered.injected) {
              continue;
            }
            steerOn = false;
          }
          yield* cancel(id, true).pipe(Effect.ignore);
        }
      });

      const delivery = Effect.fn("Session.delivery")(function* (
        id: string,
        action: "set" | "deliver",
        message: number,
      ) {
        const { info, state } = yield* stateOf(id);
        if (action === "set") {
          state.delivery = message;
          return;
        }
        yield* viaGo(turns.deliver(info.row));
      });

      const cannotDo = Effect.fn("Session.cannotDo")(function* (
        id: string,
        action: "set" | "read",
        reason: string,
      ) {
        const { state } = yield* stateOf(id);
        if (action === "set") {
          state.cannotDo = reason;
          state.background = false;
        }
        return state.cannotDo;
      });

      const details = Effect.fn("Session.details")(function* (
        id: string,
        action: "read" | "push" | "take" | "set" | "restore" | "steered",
        text: string,
        given: ReadonlyArray<string>,
      ) {
        const state = yield* rowState(id);
        const taken = state.details;
        switch (action) {
          case "push":
            state.details = [...taken, text];
            yield* Queue.offer(state.wake, undefined);
            yield* Queue.offer(state.pushed, undefined);
            break;
          case "take":
            state.details = [];
            return taken;
          case "set":
            state.details = [...given];
            break;
          case "restore":
            state.details = [text, ...taken];
            break;
          case "steered":
            if (given.length <= taken.length && given.every((item, i) => item === taken[i])) {
              state.details = taken.slice(given.length);
            }
            break;
        }
        return state.details;
      });

      const waitWake = Effect.fn("Session.waitWake")(function* (id: string, timeout: number) {
        const state = yield* rowState(id);
        const woke = yield* Queue.take(state.wake).pipe(
          Effect.timeoutOption(Duration.millis(timeout)),
        );
        return Option.isSome(woke);
      });

      const saving = Effect.fn("Session.saving")(function* (
        id: string,
        action: "set" | "read",
        value: boolean,
      ) {
        const state = yield* rowState(id);
        if (action === "set") {
          state.saving = value;
        }
        return state.saving;
      });

      const background = Effect.fn("Session.background")(function* (id: string) {
        const state = yield* rowState(id);
        return {
          background: state.background,
          waiting: state.background && state.details.length === 0,
        };
      });

      const waitBackground = Effect.fn("Session.waitBackground")(function* (
        id: string,
        wait: typeof BackgroundWait.Type,
      ) {
        const { info, state } = yield* stateOf(id);
        const outcome = yield* waitBackgroundTasks(
          state,
          prompt(id, wait.turn).pipe(Effect.map((sent) => sent.outcome)),
          note(info.row, wait.note),
          wait.interval,
          wait.timeout,
        );
        return { outcome, cannotDo: state.cannotDo, updates: yield* runner.updates(id) };
      });

      return Session.of({
        prompt,
        waitBeforeOpen,
        stop,
        cancel,
        steer,
        resendDetails,
        delivery,
        cannotDo,
        details,
        waitWake,
        saving,
        background,
        waitBackground,
      });
    }),
  );
}
