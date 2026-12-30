import {
  Context,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Layer,
  Option,
  Schema,
  Semaphore,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import {
  PauseFailed,
  type FreeBindingRequest,
  type Pause,
  type PauseAnswer,
  type PauseRequest,
  type PauseUser,
  type PauseWait,
  type RoleHarnesses,
  type WaitForPause,
} from "./api/Pauses.ts";
import { GoSocket } from "./GoSocket.ts";
import {
  detect,
  noTimeWait,
  pauseText,
  reasonOf,
  resetIn,
  type PauseCause,
} from "./pauses/Limits.ts";
import { implementerList, RoleReads } from "./RoleReads.ts";
import { Slots } from "./Slots.ts";

type User = typeof PauseUser.Type;

const mobiusAuthor = "Mobius";
const pausedWait = "paused";
const subscriptionReason = "subscription";

// How long after the end of a pause a new usage limit of the same Harness still counts as a retry that failed again.
const retryWindow = Duration.minutes(5);

const PauseRow = Schema.Struct({
  harness: Schema.String,
  pausedUntil: Schema.String,
  reason: Schema.String,
});
type PauseRow = typeof PauseRow.Type;

const WorkstreamUserRow = Schema.Struct({
  harness: Schema.String,
  role: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
  title: Schema.String,
});

const TaskUserRow = Schema.Struct({
  harness: Schema.String,
  role: Schema.String,
  repository: Schema.String,
  number: Schema.Int,
  title: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  workstreamTitle: Schema.String,
});

const WaitingRow = Schema.Struct({
  harness: Schema.String,
  role: Schema.String,
  repository: Schema.String,
  issue: Schema.NullOr(Schema.Int),
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  workstreamTitle: Schema.NullOr(Schema.String),
  issueTitle: Schema.NullOr(Schema.String),
});

const ChatKey = Schema.Struct({
  organization: Schema.String,
  repository: Schema.String,
  workstream: Schema.Int,
});

interface Waiter {
  readonly harness: string;
  readonly role: string;
  readonly followsRole: boolean;
  moved: boolean;
}

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const unix = (value: bigint) => DateTime.makeUnsafe(Number(value / 1_000_000n));

const sameUser = (a: User, b: User) =>
  a.kind === b.kind &&
  a.role === b.role &&
  a.binding === b.binding &&
  a.repository === b.repository &&
  a.number === b.number &&
  a.title === b.title &&
  a.workstreamRepository === b.workstreamRepository &&
  a.workstream === b.workstream &&
  a.workstreamTitle === b.workstreamTitle;

const blank = {
  binding: "",
  repository: "",
  number: 0,
  title: "",
  workstreamRepository: "",
  workstream: 0,
  workstreamTitle: "",
} as const;

export class Pauses extends Context.Service<
  Pauses,
  {
    readonly list: Effect.Effect<ReadonlyArray<typeof Pause.Type>, DatabaseError>;
    readonly resume: (harness: string) => Effect.Effect<string, DatabaseError>;
    readonly pause: (
      request: typeof PauseRequest.Type,
    ) => Effect.Effect<typeof PauseAnswer.Type, PauseFailed | DatabaseError>;
    readonly waitForPause: (
      request: typeof WaitForPause.Type,
    ) => Effect.Effect<typeof PauseWait.Type, DatabaseError>;
    readonly forget: (session: number) => Effect.Effect<void>;
    readonly move: (roles: ReadonlyArray<typeof RoleHarnesses.Type>) => Effect.Effect<void>;
    readonly notify: Effect.Effect<void>;
    readonly endAuthPause: Effect.Effect<void, DatabaseError>;
    readonly hasFreeBinding: (
      request: typeof FreeBindingRequest.Type,
    ) => Effect.Effect<boolean, DatabaseError>;
    readonly endDue: (now: DateTime.Utc) => Effect.Effect<void, DatabaseError>;
    readonly isPaused: (harness: string) => Effect.Effect<boolean, DatabaseError>;
  }
>()("mobius/server/Pauses") {
  static readonly layer = Layer.effect(
    Pauses,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const goSocket = yield* GoSocket;
      const roleReads = yield* RoleReads;
      const slots = yield* Slots;
      const lock = yield* Semaphore.make(1);

      const epoch = crypto.randomUUID();
      const waiters = new Map<number, Waiter>();
      const gates = new Set<Deferred.Deferred<void>>();
      let version = 0;
      let authPause: PauseRow | undefined;

      const getPause = SqlSchema.findOneOption({
        Request: Schema.String,
        Result: PauseRow,
        execute: (harness) => sql`
          SELECT harness, paused_until AS pausedUntil, reason
          FROM harness_pauses WHERE harness = ${harness}`,
      });

      const listPauses = SqlSchema.findAll({
        Request: Schema.Void,
        Result: PauseRow,
        execute: () => sql`
          SELECT harness, paused_until AS pausedUntil, reason
          FROM harness_pauses ORDER BY harness`,
      });

      const setPause = SqlSchema.void({
        Request: PauseRow,
        execute: (row) => sql`
          INSERT INTO harness_pauses (harness, paused_until, reason)
          VALUES (${row.harness}, ${row.pausedUntil}, ${row.reason})
          ON CONFLICT (harness) DO UPDATE
          SET paused_until = excluded.paused_until, reason = excluded.reason`,
      });

      const deletePause = SqlSchema.void({
        Request: Schema.String,
        execute: (harness) => sql`DELETE FROM harness_pauses WHERE harness = ${harness}`,
      });

      const getPauseEnd = SqlSchema.findOneOption({
        Request: Schema.String,
        Result: Schema.Struct({ endedAt: Schema.String }),
        execute: (harness) => sql`
          SELECT ended_at AS endedAt FROM harness_pause_ends WHERE harness = ${harness}`,
      });

      const setPauseEnd = SqlSchema.void({
        Request: Schema.Struct({ harness: Schema.String, endedAt: Schema.String }),
        execute: (row) => sql`
          INSERT INTO harness_pause_ends (harness, ended_at) VALUES (${row.harness}, ${row.endedAt})
          ON CONFLICT (harness) DO UPDATE SET ended_at = excluded.ended_at`,
      });

      const lastMobiusMessage = SqlSchema.findOneOption({
        Request: ChatKey,
        Result: Schema.Struct({ text: Schema.String }),
        execute: (chat) => sql`
          SELECT text FROM chat_messages
          WHERE organization = ${chat.organization} AND repository = ${chat.repository}
            AND workstream = ${chat.workstream} AND author = ${mobiusAuthor}
          ORDER BY id DESC LIMIT 1`,
      });

      const listWorkstreamUsers = SqlSchema.findAll({
        Request: Schema.Void,
        Result: WorkstreamUserRow,
        execute: () => sql`
          SELECT b.harness, b.role, w.repository, b.issue AS number, w.title
          FROM issue_bindings b
          JOIN workstreams w ON b.repository = w.repository AND b.issue = w.number AND w.state = 'open'
          ORDER BY w.repository, b.issue, b.role`,
      });

      const listTaskUsers = SqlSchema.findAll({
        Request: Schema.Void,
        Result: TaskUserRow,
        execute: () => sql`
          SELECT b.harness, b.role, b.repository, CAST(i.number AS INTEGER) AS number, i.title,
                 w.repository AS workstreamRepository, CAST(w.number AS INTEGER) AS workstream,
                 w.title AS workstreamTitle
          FROM issue_bindings b
          JOIN issues i ON i.number = b.issue AND i.state = 'open' AND i.repository = b.repository
          JOIN workstreams w ON w.id = i.workstream AND w.state = 'open'
          ORDER BY b.repository, b.issue, b.role`,
      });

      const listWaiting = SqlSchema.findAll({
        Request: Schema.Void,
        Result: WaitingRow,
        execute: () => sql`
          SELECT s.harness, s.role, s.repository, s.issue,
                 s.workstream_repository AS workstreamRepository, s.workstream,
                 w.title AS workstreamTitle, i.title AS issueTitle
          FROM sessions s
          LEFT JOIN workstreams w ON w.repository = s.workstream_repository
            AND w.number = s.workstream AND w.state = 'open'
          LEFT JOIN issues i ON i.workstream = w.id AND i.repository = s.repository
            AND i.number = s.issue
          WHERE s.ended_at IS NULL AND s.queue_wait = ${pausedWait}
          ORDER BY s.id`,
      });

      const notify = Effect.gen(function* () {
        version += 1;
        const open = [...gates];
        gates.clear();
        for (const gate of open) {
          yield* Deferred.succeed(gate, undefined);
        }
      });

      const parseEnd = (row: PauseRow) =>
        Option.match(DateTime.make(row.pausedUntil), {
          onNone: () =>
            Effect.fail(
              new DatabaseError({ cause: `the pause of ${row.harness} has no valid end` }),
            ),
          onSome: (end) => Effect.succeed(DateTime.toUtc(end)),
        });

      const endPause = Effect.fn("Pauses.endPause")(function* (row: PauseRow) {
        const now = yield* DateTime.now;
        yield* database(setPauseEnd({ harness: row.harness, endedAt: DateTime.formatIso(now) }));
        yield* database(deletePause(row.harness));
        yield* goSocket.publishPauses;
        yield* notify;
        yield* slots.wake;
      });

      // A pause that is new or different started while the prompt ran, so it stays.
      const endPauseSince = Effect.fn("Pauses.endPauseSince")(function* (before: PauseRow) {
        const current = yield* database(getPause(before.harness));
        if (
          Option.isSome(current) &&
          current.value.pausedUntil === before.pausedUntil &&
          current.value.reason === before.reason
        ) {
          yield* endPause(current.value);
        }
      });

      const pauseQuiet = Effect.fn("Pauses.pauseQuiet")(function* (
        harness: string,
        until: DateTime.Utc,
        reason: string,
      ) {
        const current = yield* database(getPause(harness));
        if (Option.isSome(current)) {
          return yield* parseEnd(current.value);
        }
        yield* database(setPause({ harness, pausedUntil: DateTime.formatIso(until), reason }));
        yield* goSocket.publishPauses;
        return until;
      });

      const chatMessage = (chat: typeof ChatKey.Type, text: string) =>
        goSocket
          .chatMessage({ ...chat, text })
          .pipe(Effect.mapError((error) => new PauseFailed({ error: error.message })));

      // The first pause also adds a message in the chat of the Workstream. A retry that fails again within retryWindow adds
      // the message only for a session with a chat. A session with a chat gets the message in its chat for each usage limit
      // that it hits, also for a pause that another session started.
      const pauseWithChat = Effect.fn("Pauses.pauseWithChat")(function* (
        harness: string,
        until: DateTime.Utc,
        cause: PauseCause,
        session: NonNullable<typeof PauseRequest.Type.session>,
      ) {
        const current = yield* database(getPause(harness));
        if (Option.isSome(current)) {
          if (!session.hasChat) {
            return;
          }
          const currentEnd = yield* parseEnd(current.value);
          const text = pauseText(harness, session, currentEnd, cause);
          const last = yield* database(lastMobiusMessage(session.chat));
          if (Option.isSome(last) && last.value.text === text) {
            return;
          }
          yield* chatMessage(session.chat, text);
          return;
        }
        const ended = yield* database(getPauseEnd(harness));
        const now = yield* DateTime.now;
        const retry =
          Option.isSome(ended) &&
          Option.match(DateTime.make(ended.value.endedAt), {
            onNone: () => false,
            onSome: (at) =>
              DateTime.toEpochMillis(now) - DateTime.toEpochMillis(at) <=
              Duration.toMillis(retryWindow),
          });
        if (!retry || session.hasChat) {
          yield* chatMessage(session.chat, pauseText(harness, session, until, cause));
        }
        yield* database(
          setPause({
            harness,
            pausedUntil: DateTime.formatIso(until),
            reason: reasonOf(cause),
          }),
        );
        yield* goSocket.publishPauses;
      });

      const pause = Effect.fn("Pauses.pause")(function* (request: typeof PauseRequest.Type) {
        const { harness, trigger, session } = request;
        const now = yield* DateTime.now;
        let until: DateTime.Utc;
        let cause: PauseCause = "usageLimit";
        if (trigger.kind === "error") {
          let hint = Option.map(Option.fromNullishOr(trigger.hint), unix);
          const reported = Option.map(hint, DateTime.formatIso);
          // A reset time that is not later than now is an old hint.
          const old = Option.isSome(hint) && !DateTime.isGreaterThan(hint.value, now);
          if (old) {
            hint = Option.none();
          }
          const detected = detect(harness, trigger.error, hint, now);
          if (Option.isNone(detected)) {
            return { paused: false, until: null };
          }
          until = detected.value;
          yield* Effect.logInfo("The Harness reached a usage limit").pipe(
            Effect.annotateLogs({
              harness,
              resetTimeOfUsageUpdate: Option.getOrElse(reported, () => "none"),
              hint: Option.isSome(hint) ? "used" : old ? "too old" : "missing",
              until: DateTime.formatIso(until),
            }),
          );
        } else if (trigger.kind === "reply") {
          cause = trigger.subscription ? "subscriptionError" : "usageLimit";
          until = trigger.subscription
            ? DateTime.addDuration(now, noTimeWait)
            : Option.getOrElse(resetIn(trigger.text, now), () =>
                DateTime.addDuration(now, noTimeWait),
              );
          yield* Effect.logInfo("The Harness reached a usage limit in the reply text").pipe(
            Effect.annotateLogs({ harness, until: DateTime.formatIso(until) }),
          );
        } else {
          cause = "accountNotice";
          until = DateTime.addDuration(now, noTimeWait);
          yield* Effect.logInfo("The account of the Harness is not the Claude subscription").pipe(
            Effect.annotateLogs({ harness, until: DateTime.formatIso(until) }),
          );
        }
        const end = yield* lock.withPermits(1)(
          Effect.gen(function* () {
            const ended =
              session === null
                ? yield* pauseQuiet(harness, until, reasonOf(cause))
                : yield* pauseWithChat(harness, until, cause, session).pipe(Effect.as(until));
            if (cause === "accountNotice") {
              const current = yield* database(getPause(harness));
              if (
                Option.isSome(current) &&
                current.value.pausedUntil === DateTime.formatIso(until) &&
                current.value.reason === subscriptionReason
              ) {
                authPause = current.value;
              }
            }
            return ended;
          }),
        );
        return { paused: true, until: DateTime.formatIso(end) };
      });

      const endAuthPause = Effect.gen(function* () {
        const before = yield* lock.withPermits(1)(
          Effect.sync(() => {
            const kept = authPause;
            authPause = undefined;
            return kept;
          }),
        );
        if (before !== undefined) {
          yield* endPauseSince(before);
        }
      });

      const endDue = Effect.fn("Pauses.endDue")(function* (now: DateTime.Utc) {
        const pauses = yield* database(listPauses());
        for (const row of pauses) {
          const end = DateTime.make(row.pausedUntil);
          if (Option.isNone(end)) {
            yield* Effect.logWarning("The pause has no valid end").pipe(
              Effect.annotateLogs({ harness: row.harness }),
            );
          } else if (!DateTime.isGreaterThan(end.value, now)) {
            yield* endPauseSince(row);
          }
        }
      });

      const resume = Effect.fn("Pauses.resume")(function* (harness: string) {
        const found = yield* database(getPause(harness));
        if (Option.isNone(found)) {
          return "";
        }
        yield* endPause(found.value);
        const text = `You resumed the Harness ${harness}.`;
        yield* goSocket.record({
          text,
          chats: [],
          allOrganizations: true,
          links: [{ text: harness, kind: "role", repository: "", number: 0, name: "" }],
        });
        return text;
      });

      const list = Effect.gen(function* () {
        const pauses = yield* database(listPauses());
        if (pauses.length === 0) {
          return [];
        }
        const roles = yield* roleReads.merged;
        const implementers = implementerList(roles, yield* roleReads.moreBindings);
        const workstreams = yield* database(listWorkstreamUsers());
        const tasks = yield* database(listTaskUsers());
        const waiting = yield* database(listWaiting());
        return pauses.map((row): typeof Pause.Type => {
          const users: Array<User> = [];
          for (const named of roles) {
            const bindings = named.role === "implementer" ? implementers : [named];
            for (const binding of bindings) {
              if (binding.harness !== row.harness) {
                continue;
              }
              users.push({
                ...blank,
                kind: "role",
                role: named.role,
                binding:
                  named.role === "implementer" && bindings.length > 1
                    ? `${binding.harness} · ${binding.model}`
                    : "",
              });
            }
          }
          for (const user of workstreams) {
            if (user.harness === row.harness) {
              users.push({
                ...blank,
                kind: "workstream",
                role: user.role,
                repository: user.repository,
                number: user.number,
                title: user.title,
                workstreamRepository: user.repository,
                workstream: user.number,
                workstreamTitle: user.title,
              });
            }
          }
          for (const user of tasks) {
            if (user.harness === row.harness) {
              users.push({
                kind: "task",
                role: user.role,
                binding: "",
                repository: user.repository,
                number: user.number,
                title: user.title,
                workstreamRepository: user.workstreamRepository,
                workstream: user.workstream,
                workstreamTitle: user.workstreamTitle,
              });
            }
          }
          for (const user of waiting) {
            if (user.harness !== row.harness) {
              continue;
            }
            const session: User =
              user.workstream === 0
                ? { ...blank, kind: "session", role: user.role }
                : {
                    kind: "session",
                    role: user.role,
                    binding: "",
                    repository: user.issue === null ? user.workstreamRepository : user.repository,
                    number: user.issue === null ? user.workstream : user.issue,
                    title:
                      user.issue === null ? (user.workstreamTitle ?? "") : (user.issueTitle ?? ""),
                    workstreamRepository: user.workstreamRepository,
                    workstream: user.workstream,
                    workstreamTitle: user.workstreamTitle ?? "",
                  };
            if (!users.some((known) => sameUser(known, session))) {
              users.push(session);
            }
          }
          return {
            harness: row.harness,
            pausedUntil: row.pausedUntil,
            reason: row.reason,
            users,
          };
        });
      });

      // A session that got its binding from a setting of its task or Workstream never moves.
      const applyRoles = Effect.fn("Pauses.applyRoles")(function* (
        roles: ReadonlyArray<typeof RoleHarnesses.Type>,
      ) {
        let changed = false;
        for (const waiter of waiters.values()) {
          const named = roles.find((candidate) => candidate.role === waiter.role);
          if (
            waiter.moved ||
            !waiter.followsRole ||
            named === undefined ||
            named.harnesses.includes(waiter.harness)
          ) {
            continue;
          }
          waiter.moved = true;
          changed = true;
        }
        if (changed) {
          yield* notify;
        }
      });

      const waitForPause = Effect.fn("Pauses.waitForPause")(function* (
        request: typeof WaitForPause.Type,
      ) {
        const waiter = waiters.get(request.session) ?? {
          harness: request.harness,
          role: request.role,
          followsRole: request.followsRole,
          moved: false,
        };
        waiters.set(request.session, waiter);
        yield* applyRoles(request.roles);
        if (!waiter.moved && request.epoch === epoch && version <= request.since) {
          const gate = yield* Deferred.make<void>();
          gates.add(gate);
          yield* Deferred.await(gate).pipe(
            Effect.onExit(() => Effect.sync(() => gates.delete(gate))),
          );
        }
        const seen = version;
        const current = yield* database(getPause(request.harness));
        return {
          version: seen,
          epoch,
          moved: waiter.moved,
          pause: Option.match(current, {
            onNone: () => null,
            onSome: (row) => ({ until: row.pausedUntil, reason: row.reason }),
          }),
        };
      });

      const hasFreeBinding = Effect.fn("Pauses.hasFreeBinding")(function* (
        request: typeof FreeBindingRequest.Type,
      ) {
        for (const binding of request.bindings) {
          if (binding.harness === request.harness || binding.held) {
            continue;
          }
          const paused = yield* database(getPause(binding.harness));
          if (Option.isNone(paused)) {
            return true;
          }
        }
        return false;
      });

      return Pauses.of({
        list,
        resume,
        pause,
        waitForPause,
        forget: (session) => Effect.sync(() => waiters.delete(session)).pipe(Effect.asVoid),
        move: (roles) => applyRoles(roles).pipe(Effect.andThen(notify)),
        notify,
        endAuthPause,
        hasFreeBinding,
        endDue,
        isPaused: (harness) => database(getPause(harness)).pipe(Effect.map(Option.isSome)),
      });
    }),
  );
}
