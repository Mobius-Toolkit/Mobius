import { Context, DateTime, Effect, FileSystem, Layer, Path, Schema, Semaphore } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { UsageEnd, UsageSubject, UsageTurnEnd, UsageUpdate } from "./api/TurnUsage.ts";
import * as Antigravity from "./usage/Antigravity.ts";
import * as Dsh from "./usage/Dsh.ts";
import {
  claudeResult,
  claudeUpdate,
  codexModel,
  contextOf,
  costTotal,
  devinUpdate,
  emptyTurn,
  readUpdate,
  type TurnData,
} from "./usage/Harnesses.ts";

type Subject = typeof UsageSubject.Type;

// The state of the usage of one session. The cost total is the total of the Harness. costBase is the cost total at the end of
// the last row with a cost. dshRecords is the number of assistant/message records of the dsh log that the rows counted, and
// antigravityIdx is the highest gen_metadata idx that the rows counted. The ACP session, and so its log, outlives a row of a
// kept session.
interface State {
  turn: TurnData;
  costTotal: number;
  costBase: number;
  dshRecords: number;
  antigravityIdx: number;
  contextUsed: number | undefined;
  contextSize: number | undefined;
  savedUsed: number | undefined;
  savedSize: number | undefined;
}

const UsageRow = Schema.Struct({
  session: Schema.Int,
  task: Schema.NullOr(Schema.Int),
  issue: Schema.NullOr(Schema.Int),
  workstream: Schema.Int,
  organization: Schema.String,
  repository: Schema.String,
  role: Schema.String,
  harness: Schema.String,
  model: Schema.String,
  reportedModel: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(Schema.String),
  startedAt: Schema.String,
  endedAt: Schema.String,
  input: Schema.NullOr(Schema.Number),
  output: Schema.NullOr(Schema.Number),
  cacheRead: Schema.NullOr(Schema.Number),
  cacheWrite: Schema.NullOr(Schema.Number),
  cost: Schema.NullOr(Schema.Number),
});

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const fresh = (started: string): State => ({
  turn: emptyTurn(started),
  costTotal: 0,
  costBase: 0,
  dshRecords: 0,
  antigravityIdx: -1,
  contextUsed: undefined,
  contextSize: undefined,
  savedUsed: undefined,
  savedSize: undefined,
});

export class TurnUsage extends Context.Service<
  TurnUsage,
  {
    readonly startTurn: (session: number) => Effect.Effect<void>;
    readonly update: (request: typeof UsageUpdate.Type) => Effect.Effect<void>;
    readonly endTurn: (request: typeof UsageTurnEnd.Type) => Effect.Effect<void, DatabaseError>;
    readonly end: (request: typeof UsageEnd.Type) => Effect.Effect<void, DatabaseError>;
    readonly continueSession: (from: number, to: number) => Effect.Effect<void>;
    readonly forget: (session: number) => Effect.Effect<void>;
  }
>()("mobius/server/TurnUsage") {
  static readonly layer = Layer.effect(
    TurnUsage,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const lock = yield* Semaphore.make(1);
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
      const states = new Map<number, State>();

      const addUsage = SqlSchema.void({
        Request: UsageRow,
        execute: (row) => sql`
          INSERT INTO turn_usage (session, task, issue, workstream, organization, repository, role, harness, model,
                                  reported_model, effort, started_at, ended_at, input_tokens, output_tokens,
                                  cache_read_tokens, cache_write_tokens, cost_usd)
          VALUES (${row.session}, ${row.task}, ${row.issue}, ${row.workstream}, ${row.organization}, ${row.repository},
                  ${row.role}, ${row.harness}, ${row.model}, ${row.reportedModel}, ${row.effort}, ${row.startedAt},
                  ${row.endedAt}, ${row.input}, ${row.output}, ${row.cacheRead}, ${row.cacheWrite}, ${row.cost})`,
      });

      const setContext = SqlSchema.void({
        Request: Schema.Struct({ session: Schema.Int, used: Schema.Int, size: Schema.Int }),
        execute: (row) => sql`
          UPDATE sessions SET context_used = ${row.used}, context_size = ${row.size} WHERE id = ${row.session}`,
      });

      const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

      const stateOf = Effect.fn("TurnUsage.stateOf")(function* (session: number) {
        const known = states.get(session);
        if (known !== undefined) {
          return known;
        }
        const created = fresh(yield* now);
        states.set(session, created);
        return created;
      });

      const takeCost = (state: State) => {
        const cost =
          state.costTotal >= state.costBase ? state.costTotal - state.costBase : state.costTotal;
        state.costBase = state.costTotal;
        return cost;
      };

      const writeContext = Effect.fn("TurnUsage.writeContext")(function* (
        session: number,
        state: State,
      ) {
        const { contextUsed, contextSize } = state;
        if (contextUsed === undefined || contextSize === undefined) {
          return;
        }
        if (state.savedUsed === contextUsed && state.savedSize === contextSize) {
          return;
        }
        yield* database(setContext({ session, used: contextUsed, size: contextSize }));
        state.savedUsed = contextUsed;
        state.savedSize = contextSize;
      });

      const insertUsage = Effect.fn("TurnUsage.insertUsage")(function* (
        session: number,
        subject: Subject,
        turn: TurnData,
        cost: number | undefined,
        endedAt: string,
      ) {
        yield* database(
          addUsage({
            session,
            task: subject.task === 0 ? null : subject.task,
            issue: subject.issue,
            workstream: subject.workstream,
            organization: subject.organization,
            repository: subject.repository,
            role: subject.role,
            harness: subject.harness,
            model: subject.model,
            reportedModel: turn.model ?? null,
            effort: subject.effort === "" ? null : subject.effort,
            startedAt: turn.started,
            endedAt,
            input: turn.input ?? null,
            output: turn.output ?? null,
            cacheRead: turn.cacheRead ?? null,
            cacheWrite: turn.cacheWrite ?? null,
            cost: cost ?? null,
          }),
        );
      });

      const readDsh = Effect.fn("TurnUsage.readDsh")(function* (
        state: State,
        turn: TurnData,
        request: typeof UsageTurnEnd.Type,
      ) {
        const usage = yield* Dsh.readUsage(
          yield* Dsh.home,
          request.dir,
          request.acpSession,
          state.dshRecords,
        );
        state.dshRecords = usage.records;
        if (usage.tokens) {
          turn.input = usage.input;
          turn.output = usage.output;
          turn.cacheRead = usage.cacheRead;
          turn.cacheWrite = usage.cacheWrite;
        }
        if (usage.model !== "") {
          turn.model = usage.model;
        }
      });

      const readAntigravity = Effect.fn("TurnUsage.readAntigravity")(function* (
        state: State,
        turn: TurnData,
        request: typeof UsageTurnEnd.Type,
      ) {
        const usage = yield* Antigravity.readUsage(
          yield* Antigravity.directory,
          request.acpSession,
          state.antigravityIdx,
        );
        state.antigravityIdx = usage.highestIdx;
        if (usage.tokens) {
          turn.input = usage.input;
          turn.output = usage.output;
          turn.cacheRead = usage.cacheRead;
        }
        if (usage.model !== "") {
          turn.model = usage.model;
        }
      });

      const startTurn = Effect.fn("TurnUsage.startTurn")((session: number) =>
        lock.withPermit(
          Effect.gen(function* () {
            const state = yield* stateOf(session);
            state.turn = emptyTurn(yield* now);
          }),
        ),
      );

      const update = Effect.fn("TurnUsage.update")((request: typeof UsageUpdate.Type) =>
        lock.withPermit(
          Effect.gen(function* () {
            const parsed = readUpdate(request.update);
            if (parsed._tag === "None") {
              return;
            }
            const state = yield* stateOf(request.session);
            const context = contextOf(parsed.value);
            if (
              context !== undefined &&
              (state.contextUsed === undefined || context.used > state.contextUsed)
            ) {
              state.contextUsed = context.used;
              state.contextSize = context.size;
            }
            const total = costTotal(parsed.value);
            if (total !== undefined) {
              state.costTotal = total;
              state.turn.costSeen ||= request.turn;
            }
            if (!request.turn) {
              return;
            }
            if (request.harness === "claude-code") {
              claudeUpdate(state.turn, parsed.value);
            } else if (request.harness === "devin") {
              devinUpdate(state.turn, parsed.value);
            }
          }),
        ),
      );

      // A turn that ends with no error and no cancel always has a row, also when all the tokens and the cost are null. A turn
      // that ends with an error or a cancel has a row only if it has tokens or a cost. The cost of the turn is the difference
      // to the cost total at the end of the last row with a cost. A total that fell belongs to a new process of the session,
      // so the cost of the turn is the new total.
      const endTurn = Effect.fn("TurnUsage.endTurn")((request: typeof UsageTurnEnd.Type) =>
        lock.withPermit(
          Effect.gen(function* () {
            const state = yield* stateOf(request.session);
            const turn = { ...state.turn };
            if (request.subject.harness === "dsh" && request.acpSession !== "") {
              yield* readDsh(state, turn, request).pipe(Effect.provide(services), Effect.ignore);
            }
            if (request.subject.harness === "antigravity" && request.acpSession !== "") {
              yield* readAntigravity(state, turn, request).pipe(
                Effect.provide(services),
                Effect.ignore,
              );
            }
            if (request.subject.harness === "claude-code" || request.subject.harness === "codex") {
              claudeResult(turn, request.usage);
            }
            if (request.subject.harness === "codex") {
              codexModel(turn, request.meta);
            }
            const cost = turn.costSeen ? takeCost(state) : undefined;
            const contextWritten = yield* Effect.exit(writeContext(request.session, state));
            const hasData =
              turn.input !== undefined ||
              turn.output !== undefined ||
              turn.cacheRead !== undefined ||
              turn.cacheWrite !== undefined ||
              cost !== undefined;
            const ended = !request.failed && request.stopReason !== "cancelled";
            if (hasData || ended) {
              const endedAt = yield* now;
              state.turn = { ...emptyTurn(endedAt), model: turn.model };
              yield* insertUsage(request.session, request.subject, turn, cost, endedAt);
            }
            yield* contextWritten;
          }),
        ),
      );

      // The caller calls it when the session ends, so no more updates come.
      const end = Effect.fn("TurnUsage.end")((request: typeof UsageEnd.Type) =>
        lock.withPermit(
          Effect.gen(function* () {
            const state = yield* stateOf(request.session);
            const autonomous = state.costTotal !== state.costBase;
            const added = autonomous
              ? yield* Effect.exit(
                  Effect.gen(function* () {
                    const cost = takeCost(state);
                    yield* insertUsage(
                      request.session,
                      request.subject,
                      state.turn,
                      cost,
                      yield* now,
                    );
                  }),
                )
              : undefined;
            const written = yield* Effect.exit(writeContext(request.session, state));
            if (!request.keep) {
              states.delete(request.session);
            }
            if (added !== undefined) {
              yield* added;
            }
            yield* written;
          }),
        ),
      );

      const continueSession = Effect.fn("TurnUsage.continueSession")((from: number, to: number) =>
        lock.withPermit(
          Effect.sync(() => {
            const kept = states.get(from);
            if (kept !== undefined) {
              states.delete(from);
              states.set(to, {
                ...fresh(kept.turn.started),
                costTotal: kept.costTotal,
                costBase: kept.costBase,
                dshRecords: kept.dshRecords,
                antigravityIdx: kept.antigravityIdx,
              });
            }
          }),
        ),
      );

      const forget = Effect.fn("TurnUsage.forget")((session: number) =>
        lock.withPermit(Effect.sync(() => states.delete(session))).pipe(Effect.asVoid),
      );

      return TurnUsage.of({ startTurn, update, endTurn, end, continueSession, forget });
    }),
  );
}
