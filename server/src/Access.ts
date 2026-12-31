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
import { SqlClient, SqlSchema } from "effect/sql";
import { AcpRunner } from "./AcpRunner.ts";
import type { AccessKey } from "./api/Access.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import { Harness, SessionFailed } from "./api/Sessions.ts";
import type { SlotWait } from "./api/Slots.ts";
import { GitHub } from "./GitHub.ts";
import { Binding, GoRoles } from "./GoRoles.ts";
import type { GoSocketError } from "./GoSocket.ts";
import { Inbox } from "./Inbox.ts";
import { Pauses } from "./Pauses.ts";
import { RoleReads } from "./RoleReads.ts";
import { Slots } from "./Slots.ts";

type Key = typeof AccessKey.Type;
type RoleBinding = typeof Binding.Type;

const noAccess = "no_access";

// retry is the time after which a failed key gets a new check.
const retry = Duration.hours(1);
const startTimeout = Duration.toMillis(Duration.minutes(5));
const promptTimeout = Duration.toMillis(Duration.minutes(2));

const accessDocs =
  "https://github.com/Mobius-Toolkit/Mobius/blob/main/docs/install.md#3-install-and-log-in-to-the-harnesses";

const decodeHarness = Schema.decodeUnknownOption(Harness);

interface Result {
  readonly passed: boolean;
  readonly reason: string;
  readonly at: DateTime.Utc;
}

const keyText = (key: Key) => JSON.stringify([key.harness, key.model, key.effort]);

const keyTitle = (key: Key) =>
  `Access check failed: ${key.harness} ${key.model}${key.effort === "" ? "" : ` ${key.effort}`}`;

const accessText = (key: Key, roles: ReadonlyArray<string>, reason: string) =>
  `The Harness ${key.harness} refused the access check for the model ${key.model} and ${
    key.effort === "" ? "no effort" : `the effort ${key.effort}`
  }. These roles use it: ${roles.join(", ")}. Mobius holds the new sessions of these roles. It checks again each hour.\n\n${reason}`;

const Setting = Schema.Struct({
  role: Schema.String,
  repository: Schema.String,
  issue: Schema.Int,
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  workstream: Schema.Int,
});

const keyOf = (binding: Key): Key => ({
  harness: binding.harness,
  model: binding.model,
  effort: binding.effort,
});

export class Access extends Context.Service<
  Access,
  {
    // hold gives the wait of a session with key, or null when the access check of key passed.
    readonly hold: (key: Key) => Effect.Effect<typeof SlotWait.Type | null>;
    // check runs the access check of next when its key differs from the key of current. It gives the reason of a
    // refusal, or an empty text.
    readonly check: (current: RoleBinding, next: RoleBinding) => Effect.Effect<string>;
    // checkAll checks each key of the Roles and of the settings of a task or a Workstream that has no result, or that
    // failed an hour ago, one key at a time. A key whose check gives a usage limit pauses its Harness and has no
    // result. Then it syncs the Inbox items. It fails when the Go program or the database cannot give the keys.
    readonly checkAll: Effect.Effect<void, DatabaseError | GoSocketError>;
  }
>()("mobius/server/Access") {
  static readonly layer = Layer.effect(
    Access,
    Effect.gen(function* () {
      const runner = yield* AcpRunner;
      const fs = yield* FileSystem;
      const go = yield* GoRoles;
      const inbox = yield* Inbox;
      const sql = yield* SqlClient.SqlClient;
      const reads = yield* RoleReads;
      const github = yield* GitHub;
      const pauses = yield* Pauses;
      const slots = yield* Slots;
      const findSettings = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Setting,
        execute: () => sql`
          SELECT b.role, b.repository, b.issue, b.harness, b.model, b.effort,
            EXISTS (SELECT 1 FROM workstreams w WHERE w.repository = b.repository COLLATE NOCASE
              AND w.number = b.issue AND w.state = 'open') AS workstream
          FROM issue_bindings b
          WHERE EXISTS (SELECT 1 FROM workstreams w WHERE b.repository = w.repository AND w.number = b.issue AND w.state = 'open')
            OR EXISTS (SELECT 1 FROM issues i WHERE i.number = b.issue AND i.state = 'open' AND i.workstream IS NOT NULL AND i.repository = b.repository)
          ORDER BY b.repository, b.issue, b.role`,
      });

      const results = new Map<string, Result>();

      const changed = Effect.gen(function* () {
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

      const stateOf = (key: Key) => {
        const result = results.get(keyText(key));
        return {
          checked: result !== undefined,
          passed: result?.passed ?? false,
          reason: result?.reason ?? "",
        };
      };

      const hold = (key: Key) =>
        Effect.sync(() => {
          const result = results.get(keyText(key));
          if (result === undefined) {
            return {
              kind: noAccess,
              reason: `waits for the access check of ${key.harness} ${key.model}`,
            };
          }
          if (!result.passed) {
            return {
              kind: noAccess,
              reason: `access check failed: ${result.reason}`,
            };
          }
          return null;
        });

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

      // uses gives the users of each access key in the order of their first user. A user is a Role, or the open task issue
      // or the Workstream issue that has a setting.
      const uses = Effect.gen(function* () {
        const found = new Map<string, { readonly key: Key; readonly users: Array<string> }>();
        const use = (key: Key, user: string) => {
          const entry = found.get(keyText(key)) ?? { key, users: [] };
          found.set(keyText(key), entry);
          if (!entry.users.includes(user)) {
            entry.users.push(user);
          }
        };
        for (const named of yield* reads.merged) {
          use(keyOf(named), named.role);
        }
        for (const binding of yield* reads.moreBindings) {
          use(keyOf(binding), "implementer");
        }
        const settings = yield* Effect.mapError(
          findSettings(),
          (cause) => new DatabaseError({ cause }),
        );
        for (const setting of settings) {
          use(
            keyOf(setting),
            `${setting.role} of ${setting.workstream === 0 ? "" : "Workstream "}${setting.repository}#${setting.issue}`,
          );
        }
        return [...found.values()];
      });

      // sync gives each failed key of used one open Inbox item in each organization, and dismisses each open item whose
      // key passed or is not in used.
      const sync = Effect.fn("Access.sync")(function* (
        used: ReadonlyArray<{ readonly key: Key; readonly users: ReadonlyArray<string> }>,
      ) {
        const items = yield* inbox.openOfKind("access check");
        const known = used.map((entry) => stateOf(entry.key));
        const titles = new Map(used.map((entry, index) => [keyTitle(entry.key), index]));
        const open = new Set<string>();
        for (const item of items) {
          const index = titles.get(item.title);
          const state = index === undefined ? undefined : known[index];
          if (state === undefined || (state.checked && state.passed)) {
            yield* inbox.dismiss(item.id);
            continue;
          }
          open.add(JSON.stringify([item.organization, item.title]));
        }
        const failed = used
          .flatMap((entry, index) => {
            const state = known[index];
            return state !== undefined && state.checked && !state.passed
              ? [{ entry, reason: state.reason }]
              : [];
          })
          .toSorted((a, b) => keyTitle(a.entry.key).localeCompare(keyTitle(b.entry.key)));
        if (failed.length === 0) {
          return;
        }
        const organizations = [
          ...new Set((yield* github.repositories()).map((repository) => repository.owner)),
        ].toSorted();
        for (const { entry, reason } of failed) {
          for (const organization of organizations) {
            const title = keyTitle(entry.key);
            if (!open.has(JSON.stringify([organization, title]))) {
              yield* inbox.add({
                kind: "access check",
                organization,
                repository: "",
                workstreamRepository: "",
                workstream: 0,
                issue: 0,
                pullRequest: 0,
                title,
                reason,
                text: accessText(entry.key, entry.users, reason),
                link: accessDocs,
                merging: 0,
                questions: "",
              });
            }
          }
        }
      });

      const checkAll = Effect.gen(function* () {
        const used = yield* uses;
        const now = yield* go.now;
        yield* Effect.forEach(used, (entry) => checkKey(entry.key, now), { discard: true });
        yield* sync(used);
      }).pipe(
        Effect.catchTags({
          PauseFailed: (error) =>
            Effect.logWarning("The access check cannot pause the Harness.").pipe(
              Effect.annotateLogs({ error: error.error }),
            ),
        }),
      );

      return Access.of({ hold, check, checkAll });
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
