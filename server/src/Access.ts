import {
  Config,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Schedule,
  Schema,
} from "effect";
import { FileSystem } from "effect/FileSystem";
import { AcpRunner } from "./AcpRunner.ts";
import type { AccessKey, AccessState } from "./api/Access.ts";
import type { DatabaseError } from "./api/DatabaseError.ts";
import { Harness, SessionFailed } from "./api/Sessions.ts";
import { Binding, GoRoles } from "./GoRoles.ts";
import type { GoSocketError } from "./GoSocket.ts";
import { Pauses } from "./Pauses.ts";
import { Slots } from "./Slots.ts";

type Key = typeof AccessKey.Type;
type RoleBinding = typeof Binding.Type;

// retry is the time after which a failed key gets a new check.
const retry = Duration.hours(1);
const startTimeout = Duration.toMillis(Duration.minutes(5));
const promptTimeout = Duration.toMillis(Duration.minutes(2));

const decodeHarness = Schema.decodeUnknownOption(Harness);

interface Result {
  readonly passed: boolean;
  readonly reason: string;
  readonly at: DateTime.Utc;
}

const keyText = (key: Key) => JSON.stringify([key.harness, key.model, key.effort]);

const keyOf = (binding: RoleBinding): Key => ({
  harness: binding.harness,
  model: binding.model,
  effort: binding.effort,
});

export class Access extends Context.Service<
  Access,
  {
    // states gives the result of the access check of each key, in the order of keys. A key with no result is in the check.
    readonly states: (
      keys: ReadonlyArray<Key>,
    ) => Effect.Effect<ReadonlyArray<typeof AccessState.Type>>;
    // check runs the access check of next when its key differs from the key of current. It gives the reason of a
    // refusal, or an empty text.
    readonly check: (current: RoleBinding, next: RoleBinding) => Effect.Effect<string>;
    // checkAll checks each key that the Go program lists and that has no result, or that failed an hour ago, one key at a
    // time. A key whose check gives a usage limit pauses its Harness and has no result. Then it tells the Go program to
    // sync the Inbox items. It fails when the Go program or the database cannot give the keys.
    readonly checkAll: Effect.Effect<void, DatabaseError | GoSocketError>;
  }
>()("mobius/server/Access") {
  static readonly layer = Layer.effect(
    Access,
    Effect.gen(function* () {
      const runner = yield* AcpRunner;
      const fs = yield* FileSystem;
      const go = yield* GoRoles;
      const pauses = yield* Pauses;
      const slots = yield* Slots;
      const results = new Map<string, Result>();

      const changed = Effect.gen(function* () {
        yield* go.applied.pipe(
          Effect.catchTag("GoSocketError", (error) =>
            Effect.logWarning("Mobius cannot wake the check slot waiters of the Go program.").pipe(
              Effect.annotateLogs({ error: error.message }),
            ),
          ),
        );
        yield* pauses.notify;
        yield* slots.wake;
      });

      const record = Effect.fn("Access.record")(function* (
        key: Key,
        reason: string | undefined,
        at: DateTime.Utc,
      ) {
        results.set(keyText(key), { passed: reason === undefined, reason: reason ?? "", at });
        yield* changed;
      });

      const remove = Effect.fn("Access.remove")(function* (key: Key) {
        results.delete(keyText(key));
        yield* changed;
      });

      const states = (keys: ReadonlyArray<Key>) =>
        Effect.sync(() =>
          keys.map((key) => {
            const result = results.get(keyText(key));
            return {
              checked: result !== undefined,
              passed: result?.passed ?? false,
              reason: result?.reason ?? "",
            };
          }),
        );

      // due tells if key has no result, or failed an hour ago or earlier, by the time now of the Go program. A key whose
      // Harness has a pause has no check due.
      const due = Effect.fn("Access.due")(function* (key: Key, now: DateTime.Utc) {
        if (yield* pauses.isPaused(key.harness)) {
          return false;
        }
        const result = results.get(keyText(key));
        if (result === undefined) {
          return true;
        }
        return (
          !result.passed &&
          Duration.isGreaterThanOrEqualTo(DateTime.distance(result.at, now), retry)
        );
      });

      // attempt sends the access prompt to the Harness of key in a new directory. It gives the failure, or nothing.
      const attempt = Effect.fn("Access.attempt")(function* (key: Key) {
        const harness = decodeHarness(key.harness);
        if (Option.isNone(harness)) {
          return new SessionFailed({ error: `${key.harness} is no Harness` });
        }
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const directory = yield* fs.makeTempDirectoryScoped({ prefix: "mobius-access-" });
            yield* runner.access({
              harness: harness.value,
              cwd: directory,
              dataDir: directory,
              model: key.model,
              effort: key.effort,
              startTimeout,
              promptTimeout,
            });
          }),
        ).pipe(
          Effect.as(undefined),
          Effect.catchTags({
            SessionFailed: (error) => Effect.succeed(error),
            PlatformError: (error) => Effect.succeed(new SessionFailed({ error: error.message })),
          }),
        );
      });

      const check = Effect.fn("Access.check")(function* (current: RoleBinding, next: RoleBinding) {
        const key = keyOf(next);
        if (keyText(key) === keyText(keyOf(current))) {
          return "";
        }
        const failed = yield* attempt(key);
        if (failed !== undefined) {
          return `access check failed: ${failed.error}`;
        }
        yield* record(key, undefined, yield* DateTime.now);
        return "";
      });

      const checkKey = Effect.fn("Access.checkKey")(function* (key: Key, now: DateTime.Utc) {
        if (!(yield* due(key, now))) {
          return;
        }
        const failed = yield* attempt(key);
        if (failed?.acp !== undefined) {
          const data = failed.acp.data;
          const paused = yield* pauses.pause({
            harness: key.harness,
            trigger: {
              kind: "error",
              error: {
                code: failed.acp.code,
                message: failed.acp.message,
                data: data === undefined || data === null ? null : JSON.stringify(data),
              },
              hint: null,
            },
            session: null,
          });
          if (paused.paused) {
            yield* remove(key);
            yield* Effect.logInfo("The access check reached a usage limit").pipe(
              Effect.annotateLogs({ harness: key.harness, until: String(paused.until) }),
            );
            return;
          }
        }
        yield* record(key, failed?.error, now);
      });

      const checkAll = Effect.gen(function* () {
        const { keys, now } = yield* go.accessKeys;
        yield* Effect.forEach(keys, (key) => checkKey(key, now), { discard: true });
        yield* go.accessSync;
      }).pipe(
        Effect.catchTags({
          PauseFailed: (error) =>
            Effect.logWarning("The access check cannot pause the Harness.").pipe(
              Effect.annotateLogs({ error: error.error }),
            ),
        }),
      );

      return Access.of({ states, check, checkAll });
    }),
  );

  // The check runs at once and then after each interval of MOBIUS_POLL_SECONDS, at least one second. A poll interval
  // under one second gives 0 seconds.
  static readonly schedule = Layer.effectDiscard(
    Effect.gen(function* () {
      const access = yield* Access;
      const interval = yield* Config.Int("MOBIUS_POLL_SECONDS").pipe(
        Config.map((seconds) => Duration.seconds(Math.max(seconds, 1))),
      );
      yield* access.checkAll.pipe(
        Effect.tapError((error) =>
          Effect.logWarning("The access check cannot read its keys.").pipe(
            Effect.annotateLogs({ error: error._tag }),
          ),
        ),
        Effect.retry(Schedule.spaced(Duration.seconds(1))),
        Effect.repeat(Schedule.spaced(interval)),
        Effect.forkScoped,
      );
    }),
  );
}
