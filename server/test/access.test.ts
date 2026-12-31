import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { Octokit } from "@octokit/core";
import { assert, describe, it } from "@effect/vitest";
import { DateTime, Duration, Effect, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { Access } from "../src/Access.ts";
import { AcpRunner } from "../src/AcpRunner.ts";
import { SessionFailed } from "../src/api/Sessions.ts";
import { GitHub } from "../src/GitHub.ts";
import { GoRoles } from "../src/GoRoles.ts";
import { Inbox } from "../src/Inbox.ts";
import { Pauses } from "../src/Pauses.ts";
import { RoleReads } from "../src/RoleReads.ts";
import { Slots } from "../src/Slots.ts";
import { inboxItem } from "./inboxKit.ts";
import { testDatabase } from "./testDatabase.ts";

const key = { harness: "devin", model: "sonnet", effort: "" };
const limit = { code: -32603, message: "usage limit reached", data: "resets in 2 hours" };

const starts = Ref.makeUnsafe(0);
const failure = Ref.makeUnsafe<SessionFailed | undefined>(undefined);
const paused = Ref.makeUnsafe(false);
const pauses = Ref.makeUnsafe<ReadonlyArray<string>>([]);
const items = Ref.makeUnsafe<ReadonlyArray<{ id: number; organization: string; title: string }>>(
  [],
);
const added = Ref.makeUnsafe<
  ReadonlyArray<{ organization: string; title: string; reason: string; text: string; link: string }>
>([]);
const dismissed = Ref.makeUnsafe<ReadonlyArray<number>>([]);
const title = "Access check failed: devin sonnet";

const repository = (fullName: string) => {
  const [owner = "", name = ""] = fullName.split("/");
  return {
    fullName,
    owner,
    name,
    defaultBranch: "main",
    cloneUrl: "",
    appId: 1,
    appSlug: "mobius",
    octokit: new Octokit(),
    token: () => Effect.succeed(""),
    readToken: () => Effect.succeed(""),
  };
};
const wakes = Ref.makeUnsafe(0);
const repositoryReads = Ref.makeUnsafe(0);

const services = Access.layer.pipe(
  Layer.provide([
    Layer.mock(AcpRunner)({
      access: () =>
        Ref.update(starts, (count) => count + 1).pipe(
          Effect.andThen(Ref.get(failure)),
          Effect.flatMap((failed) => (failed === undefined ? Effect.void : Effect.fail(failed))),
        ),
    }),
    Layer.mock(GoRoles)({ now: DateTime.now }),
    Layer.mock(Inbox)({
      openOfKind: () =>
        Ref.get(items).pipe(Effect.map((all) => all.map((item) => inboxItem(item)))),
      add: (item) =>
        Ref.update(added, (all) => [
          ...all,
          {
            organization: item.organization,
            title: item.title,
            reason: item.reason,
            text: item.text,
            link: item.link,
          },
        ]).pipe(Effect.as(inboxItem(item))),
      dismiss: (id) => Ref.update(dismissed, (all) => [...all, id]),
    }),
    Layer.mock(RoleReads)({
      base: [],
      withSetting: (named) => named,
      merged: Effect.succeed([{ role: "lead", ...key, context: 0, max: 1 }]),
      moreBindings: Effect.succeed([]),
    }),
    Layer.mock(GitHub)({
      repositories: () =>
        Ref.update(repositoryReads, (count) => count + 1).pipe(
          Effect.as([repository("beta/shop"), repository("acme/shop"), repository("acme/b")]),
        ),
    }),
    Layer.mock(Pauses)({
      isPaused: () => Ref.get(paused),
      notify: Effect.void,
      pause: (request) =>
        Ref.update(pauses, (all) => [...all, request.harness]).pipe(
          Effect.andThen(
            Effect.succeed({
              paused: request.trigger.kind === "error" && request.trigger.error.code === limit.code,
              until: "2026-10-05T02:00:00Z",
            }),
          ),
        ),
    }),
    Layer.mock(Slots)({ wake: Ref.update(wakes, (count) => count + 1) }),
  ]),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const reset = Effect.gen(function* () {
  yield* Ref.set(starts, 0);
  yield* Ref.set(failure, undefined);
  yield* Ref.set(paused, false);
  yield* Ref.set(pauses, []);
  yield* Ref.set(items, []);
  yield* Ref.set(added, []);
  yield* Ref.set(dismissed, []);
  yield* Ref.set(wakes, 0);
  yield* Ref.set(repositoryReads, 0);
});

const hold = (checked = key) =>
  Effect.gen(function* () {
    const access = yield* Access;
    return yield* access.hold(checked);
  });

const waitReason = (harness: string, model: string) =>
  `waits for the access check of ${harness} ${model}`;

describe("the access check", () => {
  it.effect("give a wait hold before the check and null after it passes", () =>
    Effect.gen(function* () {
      yield* reset;
      const access = yield* Access;

      assert.deepStrictEqual(yield* hold({ harness: "devin", model: "sonnet", effort: "high" }), {
        kind: "no_access",
        reason: waitReason("devin", "sonnet"),
      });

      yield* access.checkAll;
      yield* access.checkAll;

      assert.strictEqual(yield* Ref.get(starts), 1);
      assert.isNull(yield* hold());
      assert.deepStrictEqual(yield* hold({ harness: "devin", model: "sonnet", effort: "high" }), {
        kind: "no_access",
        reason: waitReason("devin", "sonnet"),
      });
      assert.deepStrictEqual(yield* Ref.get(added), []);
      assert.isAbove(yield* Ref.get(wakes), 0);
    }).pipe(Effect.provide(services)),
  );

  it.effect("check a failed key again after one hour and not before", () =>
    Effect.gen(function* () {
      yield* reset;
      const access = yield* Access;
      yield* Ref.set(failure, new SessionFailed({ error: "devin: no key" }));
      yield* access.checkAll;
      assert.deepStrictEqual(yield* hold(), {
        kind: "no_access",
        reason: "access check failed: devin: no key",
      });

      yield* TestClock.adjust(Duration.minutes(59));
      yield* access.checkAll;
      assert.strictEqual(yield* Ref.get(starts), 1);

      yield* TestClock.adjust(Duration.minutes(1));
      yield* Ref.set(failure, undefined);
      yield* access.checkAll;
      assert.strictEqual(yield* Ref.get(starts), 2);
      assert.isNull(yield* hold());
    }).pipe(Effect.provide(services)),
  );

  it.effect("run no check for a key whose Harness has a pause", () =>
    Effect.gen(function* () {
      yield* reset;
      const access = yield* Access;
      yield* Ref.set(paused, true);

      yield* access.checkAll;

      assert.strictEqual(yield* Ref.get(starts), 0);
      assert.deepStrictEqual(yield* hold(), {
        kind: "no_access",
        reason: waitReason("devin", "sonnet"),
      });
    }).pipe(Effect.provide(services)),
  );

  it.effect("pause the Harness for a usage limit and store no result", () =>
    Effect.gen(function* () {
      yield* reset;
      const access = yield* Access;
      yield* Ref.set(failure, new SessionFailed({ error: "devin: usage limit", acp: limit }));

      yield* access.checkAll;

      assert.deepStrictEqual(yield* Ref.get(pauses), ["devin"]);
      assert.deepStrictEqual(yield* hold(), {
        kind: "no_access",
        reason: waitReason("devin", "sonnet"),
      });
    }).pipe(Effect.provide(services)),
  );

  it.effect("store the failure of an error that is no usage limit", () =>
    Effect.gen(function* () {
      yield* reset;
      const access = yield* Access;
      yield* Ref.set(
        failure,
        new SessionFailed({ error: "devin: no key", acp: { code: 1, message: "no key" } }),
      );

      yield* access.checkAll;

      assert.deepStrictEqual(yield* Ref.get(pauses), ["devin"]);
      assert.deepStrictEqual(yield* hold(), {
        kind: "no_access",
        reason: "access check failed: devin: no key",
      });
    }).pipe(Effect.provide(services)),
  );

  it.effect("add one item of a failed key in each organization with the roles that use it", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO workstreams (id, repository, number, state, title)
        VALUES (1, 'acme/shop', 12, 'open', 'Loyalty')`;
      yield* sql`INSERT INTO issue_bindings (repository, issue, role, harness, model, effort, updated_at)
        VALUES ('acme/shop', 12, 'lead', 'devin', 'sonnet', '', '2026-10-04T10:00:00Z')`;
      const access = yield* Access;
      yield* Ref.set(failure, new SessionFailed({ error: "devin: no key" }));

      yield* access.checkAll;

      assert.deepStrictEqual(yield* Ref.get(added), [
        {
          organization: "acme",
          title,
          reason: "devin: no key",
          link: "https://github.com/Mobius-Toolkit/Mobius/blob/main/docs/install.md#3-install-and-log-in-to-the-harnesses",
          text: "The Harness devin refused the access check for the model sonnet and no effort. These roles use it: lead, lead of Workstream acme/shop#12. Mobius holds the new sessions of these roles. It checks again each hour.\n\ndevin: no key",
        },
        {
          organization: "beta",
          title,
          reason: "devin: no key",
          link: "https://github.com/Mobius-Toolkit/Mobius/blob/main/docs/install.md#3-install-and-log-in-to-the-harnesses",
          text: "The Harness devin refused the access check for the model sonnet and no effort. These roles use it: lead, lead of Workstream acme/shop#12. Mobius holds the new sessions of these roles. It checks again each hour.\n\ndevin: no key",
        },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("add no second item for an open item and dismiss the item of a key that passed", () =>
    Effect.gen(function* () {
      yield* reset;
      yield* Ref.set(items, [
        { id: 7, organization: "acme", title },
        { id: 8, organization: "acme", title: "Access check failed: devin old" },
      ]);
      const access = yield* Access;
      yield* Ref.set(failure, new SessionFailed({ error: "devin: no key" }));

      yield* access.checkAll;

      assert.deepStrictEqual(
        (yield* Ref.get(added)).map((item) => item.organization),
        ["beta"],
      );
      assert.deepStrictEqual(yield* Ref.get(dismissed), [8]);

      yield* Ref.set(failure, undefined);
      yield* Ref.set(dismissed, []);
      yield* TestClock.adjust(Duration.hours(1));
      yield* access.checkAll;

      assert.deepStrictEqual(yield* Ref.get(dismissed), [7, 8]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("read no GitHub repositories when no key failed", () =>
    Effect.gen(function* () {
      yield* reset;
      const access = yield* Access;

      yield* access.checkAll;

      assert.strictEqual(yield* Ref.get(repositoryReads), 0);
    }).pipe(Effect.provide(services)),
  );
});
