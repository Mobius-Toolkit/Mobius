import { Context, DateTime, Duration, Effect, Exit, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { AcpRunner } from "./AcpRunner.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import type {
  AddedSession,
  AddSession,
  OpenedSession,
  OpenSession,
  SlotWaited,
  WaitSlot,
} from "./api/SessionOpen.ts";
import { SessionFailed } from "./api/Sessions.ts";
import type { SlotWait } from "./api/Slots.ts";
import { Activity } from "./acp/Activity.ts";
import { Drain } from "./Drain.ts";
import { GoSession } from "./GoSession.ts";
import type { GoSocketError } from "./GoSocket.ts";
import { GoSocket } from "./GoSocket.ts";
import { McpHost } from "./McpHost.ts";
import { type CountMode, SessionHolds } from "./SessionHolds.ts";
import { SessionTurns } from "./SessionTurns.ts";
import { SkillCopy } from "./SkillCopy.ts";
import { Slots } from "./Slots.ts";
import { Steps } from "./Steps.ts";
import { TranscriptWriter } from "./TranscriptWriter.ts";
import { compact } from "./transcript/Line.ts";

const noTools = "the session sent no tools/list, so it has no Mobius tools";

const viaGo = <A>(effect: Effect.Effect<A, GoSocketError>) =>
  effect.pipe(Effect.mapError((error) => new SessionFailed({ error: error.message })));

const database = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const sameWait = (a: typeof SlotWait.Type | null, b: typeof SlotWait.Type | null) =>
  a?.kind === b?.kind && a?.reason === b?.reason;

export class SessionOpen extends Context.Service<
  SessionOpen,
  {
    // add adds the row of a session. The drain counts a session that is not a Worker and has no count from its caller.
    readonly add: (
      request: typeof AddSession.Type,
    ) => Effect.Effect<typeof AddedSession.Type, SessionFailed | DatabaseError>;
    // waitSlot holds until the network has no pause and the session of the row gets a slot of its Role. It shows the reason
    // of each wait in the queue reason of the session, and it starts the session when it holds its slot and the Harness has
    // no pause.
    readonly waitSlot: (
      row: number,
      request: typeof WaitSlot.Type,
    ) => Effect.Effect<typeof SlotWaited.Type, SessionFailed | DatabaseError>;
    // count changes the count of the session in the drain. It gives false when the session must count again after seal.
    readonly count: (
      row: number,
      mode: CountMode,
    ) => Effect.Effect<boolean, SessionFailed | DatabaseError>;
    // uncounted gives the sessions that wait for the end of a pause, so the Go host can close their Harness.
    readonly uncounted: Effect.Effect<ReadonlyArray<number>>;
    // open copies the skills, starts the Harness of the session with its MCP key, and configures it. A Claude Code session
    // with no tools/list in the tools timeout has no Mobius tools (Mobius-rust#254), so open starts its Harness again, at
    // most maxRestarts times. A failed open closes the Harness and the key.
    readonly open: (
      row: number,
      request: typeof OpenSession.Type,
    ) => Effect.Effect<typeof OpenedSession.Type, SessionFailed | DatabaseError>;
  }
>()("mobius/server/SessionOpen") {
  static readonly layer = Layer.effect(
    SessionOpen,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const slots = yield* Slots;
      const drain = yield* Drain;
      const holds = yield* SessionHolds;
      const turns = yield* SessionTurns;
      const steps = yield* Steps;
      const mcpHost = yield* McpHost;
      const runner = yield* AcpRunner;
      const transcript = yield* TranscriptWriter;
      const go = yield* GoSession;
      const goSocket = yield* GoSocket;
      const skillCopy = yield* SkillCopy;

      const insertRow = SqlSchema.findAll({
        Request: Schema.Struct({
          role: Schema.String,
          harness: Schema.String,
          model: Schema.String,
          effort: Schema.NullOr(Schema.String),
          organization: Schema.String,
          repository: Schema.String,
          workstreamRepository: Schema.String,
          workstream: Schema.Int,
          issue: Schema.NullOr(Schema.Int),
          parent: Schema.NullOr(Schema.Int),
          startedAt: Schema.String,
        }),
        Result: Schema.Struct({ id: Schema.Int }),
        execute: (row) => sql`
          INSERT INTO sessions (role, harness, model, effort, organization, repository, workstream_repository,
                                workstream, issue, parent, started_at)
          VALUES (${row.role}, ${row.harness}, ${row.model}, ${row.effort}, ${row.organization}, ${row.repository},
                  ${row.workstreamRepository}, ${row.workstream}, ${row.issue}, ${row.parent}, ${row.startedAt})
          RETURNING id`,
      });

      const readWait = SqlSchema.findAll({
        Request: Schema.Int,
        Result: Schema.Struct({ queueWait: Schema.NullOr(Schema.String) }),
        execute: (session) =>
          sql`SELECT queue_wait AS queueWait FROM sessions WHERE id = ${session}`,
      });

      const startRow = SqlSchema.void({
        Request: Schema.Struct({ session: Schema.Int, startedAt: Schema.String }),
        execute: (row) => sql`
          UPDATE sessions SET started_at = ${row.startedAt}, queue_reason = NULL, queue_wait = NULL
          WHERE id = ${row.session}`,
      });

      const setAcpSession = SqlSchema.void({
        Request: Schema.Struct({ session: Schema.Int, acpSession: Schema.String }),
        execute: (row) =>
          sql`UPDATE sessions SET acp_session_id = ${row.acpSession} WHERE id = ${row.session}`,
      });

      const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

      const add = Effect.fn("SessionOpen.add")(function* (request: typeof AddSession.Type) {
        const { spec, binding } = request;
        const counted = !request.worker && !request.tracked;
        if (counted && !(yield* drain.track(spec.role, true))) {
          return { refused: true, session: 0 };
        }
        const queuedAt = yield* now;
        const inserted = yield* database(
          insertRow({
            role: spec.role,
            harness: binding.harness,
            model: binding.model,
            effort: binding.effort === "" ? null : binding.effort,
            organization: spec.organization,
            repository: spec.repository,
            workstreamRepository: spec.workstreamRepository,
            workstream: spec.workstream,
            issue: spec.issue,
            parent: spec.parent,
            startedAt: queuedAt,
          }),
        ).pipe(
          Effect.tapError(() =>
            counted ? drain.untrack(crypto.randomUUID(), false).pipe(Effect.ignore) : Effect.void,
          ),
        );
        const session = inserted[0]?.id ?? 0;
        yield* holds.add(session, queuedAt, !request.worker);
        yield* turns.open(session, new Activity());
        yield* viaGo(go.publishNode(session));
        return { refused: false, session };
      });

      const count = (row: number, mode: CountMode) =>
        holds
          .count(row, mode)
          .pipe(
            Effect.catchTag("GoSocketError", (error) =>
              Effect.fail(new SessionFailed({ error: error.message })),
            ),
          );

      const waitSlot = Effect.fn("SessionOpen.waitSlot")(function* (
        row: number,
        request: typeof WaitSlot.Type,
      ) {
        const { spec, worker } = request;
        const { task, role } = spec;
        const queuedAt = yield* holds.queuedAt(row).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(new SessionFailed({ error: `The session ${row} is not open.` })),
              onSome: Effect.succeed,
            }),
          ),
        );
        const started = yield* viaGo(go.slotStart(row));
        let ci = started.ci;
        const { since } = request;
        yield* slots.enter({ task, session: row, role, since, ci, held: false });
        let shown: typeof SlotWait.Type | null = null;
        let seen = -1;
        const taken = yield* Effect.gen(function* () {
          while (true) {
            seen = (yield* slots.wait(seen)).version;
            const inputs = yield* viaGo(go.slotInputs(row, ci));
            ci = inputs.ci;
            let noAccess = inputs.noAccess;
            if (!worker) {
              if (noAccess !== null) {
                yield* count(row, "uncount");
              } else if (!(yield* count(row, "count"))) {
                noAccess = inputs.drain;
              }
            }
            const answer = yield* slots.take({
              task,
              session: row,
              role,
              ci,
              followsRole: inputs.followsRole,
              worker,
              draining: inputs.draining,
              startOff: inputs.startOff,
              paused: inputs.paused,
              noAccess,
              queue: inputs.queue,
              maxes: inputs.maxes,
              slots: inputs.slots,
            });
            if (!answer.inQueue) {
              return Option.none();
            }
            let reason = answer.reason;
            if (reason === null && worker && !(yield* drain.tryTrack(role, true))) {
              // The drain can start after the check of the inputs.
              yield* slots.release(answer.ticket);
              yield* slots.enter({ task, session: row, role, since, ci, held: true });
              reason = inputs.drain;
            }
            if (reason === null) {
              return Option.some(answer);
            }
            if (!sameWait(reason, shown)) {
              yield* viaGo(
                go.slotWait(row, reason, reason.kind === "paused" || shown?.kind === "paused"),
              );
              shown = reason;
            }
          }
        }).pipe(Effect.ensuring(slots.leave(task, row)));
        if (Option.isNone(taken)) {
          return { left: true };
        }
        const held = yield* viaGo(go.slotTaken(row, taken.value.binding)).pipe(
          Effect.tapError(() => slots.release(taken.value.ticket)),
        );
        yield* holds.take(row, taken.value.ticket, worker);
        if (!held.inQueue) {
          return { left: true };
        }
        const startedAt = yield* now;
        const waited = (yield* database(readWait(row))).some((wait) => wait.queueWait === "paused");
        yield* database(startRow({ session: row, startedAt }));
        yield* viaGo(go.publishNode(row));
        if (waited) {
          yield* goSocket.publishPauses;
        }
        yield* steps
          .add({
            kind: "queue",
            session: row,
            task,
            issue: spec.issue,
            workstream: spec.workstream,
            organization: spec.organization,
            repository: spec.repository,
            role,
            harness: held.harness,
            model: held.model,
            effort: held.effort,
            startedAt: queuedAt,
            endedAt: startedAt,
            attempt: null,
            result: "",
          })
          .pipe(
            Effect.catchTag("DatabaseError", (error) =>
              Effect.logWarning("The queue wait of the session was not added").pipe(
                Effect.annotateLogs({ session: String(row), error: String(error.cause) }),
              ),
            ),
          );
        return { left: false };
      });

      const open = Effect.fn("SessionOpen.open")(function* (
        row: number,
        request: typeof OpenSession.Type,
      ) {
        const { spec, binding } = request;
        let acp: string | undefined;
        let key: string | undefined;
        const closeHarness = Effect.gen(function* () {
          if (acp !== undefined) {
            yield* runner.close(acp);
            acp = undefined;
          }
          if (key !== undefined) {
            yield* mcpHost.closeKey(key);
            key = undefined;
          }
        });
        const clearWait = viaGo(go.slotWait(row, null, false));
        return yield* Effect.gen(function* () {
          yield* skillCopy
            .copy(row, {
              organization: spec.organization,
              repository: spec.repository,
              role: spec.role,
              dir: spec.dir,
              harness: binding.harness,
            })
            .pipe(Effect.mapError((error) => new SessionFailed({ error: String(error) })));
          for (let restart = 0; ; restart++) {
            const inputs = yield* viaGo(go.openInputs(row));
            const opened = yield* mcpHost
              .openKey({ session: String(row), role: spec.role, hasGhToken: true })
              .pipe(Effect.mapError((error) => new SessionFailed({ error: error.error })));
            key = opened;
            const base = `http://${request.agentsAddr}`;
            yield* viaGo(
              go.slotWait(row, { kind: "harness_start", reason: request.startReason }, false),
            );
            const started = yield* runner
              .start({
                session: row,
                harness: binding.harness,
                contextLimit: binding.context,
                shortCache: request.shortCache,
                chrome: request.chrome,
                cwd: spec.dir,
                dataDir: request.dataDir,
                mcpUrl: `${base}/mcp/${opened}`,
                servers: inputs.servers,
                ghTokenUrl: `${base}/gh-token/${opened}`,
                ghMark: inputs.ghMark,
                portUrl: `${base}/ports/${opened}`,
                startTimeout: request.startTimeout,
              })
              .pipe(Effect.ensuring(clearWait.pipe(Effect.ignore)));
            acp = started.id;
            yield* database(setAcpSession({ session: row, acpSession: started.id }));
            const listed =
              binding.harness !== "claude-code" ||
              (yield* mcpHost.waitListed(opened).pipe(
                Effect.timeoutOption(Duration.millis(request.toolsTimeout)),
                Effect.map(Option.isSome),
                Effect.catchTag("McpKeyNotFound", () => Effect.succeed(false)),
              ));
            yield* Effect.logInfo("The wait for the first tools/list ended").pipe(
              Effect.annotateLogs({
                session: String(row),
                harness: binding.harness,
                listed: String(listed),
              }),
            );
            if (listed) {
              const configured = yield* runner
                .configure(started.id, {
                  model: binding.model,
                  effort: binding.effort,
                  startTimeout: request.startTimeout,
                })
                .pipe(
                  Effect.catchTag("SessionNotFound", (error) =>
                    Effect.fail(new SessionFailed({ error: error.error })),
                  ),
                );
              return {
                id: started.id,
                key: opened,
                images: started.images,
                steering: started.steering,
                updates: configured.updates,
              };
            }
            if (restart === request.maxRestarts) {
              return yield* new SessionFailed({ error: noTools });
            }
            yield* closeHarness;
            yield* transcript.add(
              row,
              "error",
              compact({
                message:
                  "The session sent no tools/list, so it has no Mobius tools. Mobius starts the session again.",
              }),
              false,
            );
          }
        }).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? closeHarness : Effect.void)));
      });

      return SessionOpen.of({ add, waitSlot, count, uncounted: holds.uncounted, open });
    }),
  );
}
