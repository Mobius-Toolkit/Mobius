import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { ConfigProvider, Context, DateTime, Duration, Effect, Fiber, Layer, Ref } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import type { PauseRequest, PauseSession } from "../src/api/Pauses.ts";
import { GoSocket, type ChatRecord } from "../src/GoSocket.ts";
import { Pauses } from "../src/Pauses.ts";
import { RoleReads } from "../src/RoleReads.ts";
import { Slots } from "../src/Slots.ts";
import { testDatabase } from "./testDatabase.ts";

class GoCalls extends Context.Service<
  GoCalls,
  {
    readonly publishes: Ref.Ref<number>;
    readonly records: Ref.Ref<ReadonlyArray<typeof ChatRecord.Type>>;
  }
>()("mobius/server/test/PauseGoCalls") {}

const calls = Layer.effect(
  GoCalls,
  Effect.all({
    publishes: Ref.make(0),
    records: Ref.make<ReadonlyArray<typeof ChatRecord.Type>>([]),
  }),
);

const recordingGoSocket = Layer.effect(
  GoSocket,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const state = yield* GoCalls;
    return GoSocket.of({
      skillRepository: () => Effect.die("unused"),
      skillNamesEver: () => Effect.die("unused"),
      issueRepository: () => Effect.die("unused"),
      dispatchCiTask: () => Effect.die("unused"),
      startCiImplementer: () => Effect.die("unused"),
      publishCIStops: Effect.void,
      sendOutgoing: () => Effect.die("unused"),
      setCopiedIssueState: () => Effect.die("unused"),
      applyStateLabels: () => Effect.die("unused"),
      addStartedRecord: () => Effect.die("unused"),
      applyLevel: () => Effect.die("unused"),
      setLevel: () => Effect.die("unused"),
      creatorClosed: () => Effect.die("unused"),
      publishRecurringTasks: () => Effect.die("unused"),
      stopWorkstream: () => Effect.die("unused"),
      publishWorkstreams: Effect.void,
      publishPauses: Ref.update(state.publishes, (count) => count + 1),
      publishSwitches: Effect.void,
      wakePoll: Effect.void,
      publishTranscriptRow: () => Effect.void,
      record: (record) => Ref.update(state.records, (all) => [...all, record]),
      chatMessage: (message) =>
        sql`INSERT INTO chat_messages (organization, repository, workstream, author, time, text)
            VALUES (${message.organization}, ${message.repository}, ${message.workstream}, 'Mobius', '', ${message.text})`.pipe(
          Effect.asVoid,
          Effect.orDie,
        ),
      addReplyMessage: () => Effect.succeed(0),
      appendReplyMessage: () => Effect.void,
      deliver: () => Effect.void,
      sessionEnded: () => Effect.void,
      agentsMemory: Effect.succeed({ maxes: {}, writing: [] }),
      toolsList: () => Effect.succeed([]),
      toolsCall: () => Effect.succeed({ content: "", isError: false }),
      ghToken: () => Effect.succeed(""),
    });
  }),
);

const baseRoles = [
  { role: "implementer", harness: "devin", model: "swe", effort: "", context: 0, max: 1 },
  { role: "lead", harness: "claude-code", model: "opus", effort: "high", context: 0, max: 1 },
];

const services = Pauses.layer.pipe(
  Layer.provideMerge(Slots.layer),
  Layer.provideMerge(RoleReads.layer),
  Layer.provideMerge(recordingGoSocket),
  Layer.provideMerge(calls),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provide(
    ConfigProvider.layer(ConfigProvider.fromUnknown({ MOBIUS_ROLES: JSON.stringify(baseRoles) })),
  ),
  Layer.provide(BunServices.layer),
);

const chat = { organization: "owner", repository: "owner/shop", workstream: 12 };
const noSession = null;
const withChat: typeof PauseSession.Type = {
  hasChat: true,
  chat,
  subject: "Lead",
  account: "",
  moves: false,
};
const withoutChat: typeof PauseSession.Type = {
  hasChat: false,
  chat,
  subject: "Researcher",
  account: "",
  moves: false,
};

const devinLimit = (session: typeof PauseSession.Type | null): typeof PauseRequest.Type => ({
  harness: "devin",
  trigger: {
    kind: "error",
    error: {
      code: -32011,
      message: "Rate limited",
      data: JSON.stringify({ retryAfterSeconds: 600 }),
    },
    hint: null,
  },
  session,
});

const start = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse("2026-10-08T10:00:00Z"));
});

const texts = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ text: string }>`SELECT text FROM chat_messages ORDER BY id`;
  return rows.map((row) => row.text);
});

const pauseRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    harness: string;
    paused_until: string;
    reason: string;
  }>`SELECT harness, paused_until, reason FROM harness_pauses ORDER BY harness`;
});

const publishes = Effect.gen(function* () {
  return yield* Ref.get((yield* GoCalls).publishes);
});

describe("the pauses of the Bun process", () => {
  it.effect("a usage limit with no session pauses the Harness with no chat message", () =>
    Effect.gen(function* () {
      yield* start;
      const pauses = yield* Pauses;
      const answer = yield* pauses.pause(devinLimit(noSession));
      assert.deepStrictEqual(answer, { paused: true, until: "2026-10-08T10:10:00.000Z" });
      assert.deepStrictEqual(yield* pauseRows, [
        { harness: "devin", paused_until: "2026-10-08T10:10:00.000Z", reason: "" },
      ]);
      assert.deepStrictEqual(yield* texts, []);
      assert.strictEqual(yield* publishes, 1);
      const again = yield* pauses.pause({
        ...devinLimit(noSession),
        trigger: { kind: "reply", text: "", subscription: true },
      });
      assert.strictEqual(again.until, "2026-10-08T10:10:00.000Z");
      assert.strictEqual(yield* publishes, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("an error that is no usage limit pauses nothing", () =>
    Effect.gen(function* () {
      yield* start;
      const pauses = yield* Pauses;
      const answer = yield* pauses.pause({
        ...devinLimit(withChat),
        trigger: {
          kind: "error",
          error: { code: -32603, message: "Internal error", data: null },
          hint: null,
        },
      });
      assert.deepStrictEqual(answer, { paused: false, until: null });
      assert.deepStrictEqual(yield* pauseRows, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("a usage limit of a session with a chat adds the message of its pause", () =>
    Effect.gen(function* () {
      yield* start;
      const pauses = yield* Pauses;
      yield* pauses.pause(devinLimit(withChat));
      assert.deepStrictEqual(yield* texts, [
        "devin reached a usage limit. Mobius sends the prompt again at 2026-10-08 10:10 UTC.",
      ]);
      yield* pauses.pause(devinLimit(withChat));
      assert.lengthOf(yield* texts, 1);
      yield* pauses.pause(devinLimit(withoutChat));
      assert.lengthOf(yield* texts, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("a retry that fails again adds a message only for a session with a chat", () =>
    Effect.gen(function* () {
      yield* start;
      const sql = yield* SqlClient.SqlClient;
      const pauses = yield* Pauses;
      yield* pauses.pause(devinLimit(withoutChat));
      assert.deepStrictEqual(yield* texts, [
        "The Researcher reached a usage limit of devin. Mobius sends the prompt again at 2026-10-08 10:10 UTC.",
      ]);
      yield* sql`DELETE FROM chat_messages`;
      yield* pauses.resume("devin");
      yield* TestClock.adjust(Duration.minutes(1));
      yield* pauses.pause(devinLimit(withoutChat));
      assert.deepStrictEqual(yield* texts, []);
      yield* sql`DELETE FROM harness_pauses`;
      yield* pauses.pause(devinLimit(withChat));
      assert.lengthOf(yield* texts, 1);
      yield* sql`DELETE FROM harness_pauses`;
      yield* TestClock.adjust(Duration.minutes(10));
      yield* sql`UPDATE harness_pause_ends SET ended_at = '2026-10-08T10:00:00.000Z'`;
      yield* pauses.pause(devinLimit(withoutChat));
      assert.lengthOf(yield* texts, 2);
    }).pipe(Effect.provide(services)),
  );

  it.effect("the reset time of the usage update ends the pause of Claude Code", () =>
    Effect.gen(function* () {
      yield* start;
      const pauses = yield* Pauses;
      const hint = BigInt(Date.parse("2026-10-08T13:00:00Z")) * 1_000_000n;
      const answer = yield* pauses.pause({
        harness: "claude-code",
        trigger: {
          kind: "error",
          error: {
            code: -32603,
            message: "You've hit your session limit · resets 5:10pm (Europe/Warsaw)",
            data: JSON.stringify({ errorKind: "rate_limit" }),
          },
          hint,
        },
        session: noSession,
      });
      assert.strictEqual(answer.until, "2026-10-08T13:00:00.000Z");
    }).pipe(Effect.provide(services)),
  );

  it.effect("the end of the due pauses ends only the pauses whose time came", () =>
    Effect.gen(function* () {
      yield* start;
      const pauses = yield* Pauses;
      yield* pauses.pause(devinLimit(noSession));
      yield* pauses.endDue(yield* DateTime.now);
      assert.lengthOf(yield* pauseRows, 1);
      yield* TestClock.adjust(Duration.minutes(10));
      const before = yield* publishes;
      yield* pauses.endDue(yield* DateTime.now);
      assert.deepStrictEqual(yield* pauseRows, []);
      assert.strictEqual(yield* publishes, before + 1);
      const sql = yield* SqlClient.SqlClient;
      const ends = yield* sql<{ ended_at: string }>`SELECT ended_at FROM harness_pause_ends`;
      assert.deepStrictEqual(ends, [{ ended_at: "2026-10-08T10:10:00.000Z" }]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("a resume of a Harness with no pause gives an empty record and posts nothing", () =>
    Effect.gen(function* () {
      yield* start;
      const pauses = yield* Pauses;
      assert.strictEqual(yield* pauses.resume("devin"), "");
      assert.deepStrictEqual(yield* Ref.get((yield* GoCalls).records), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("a resume ends the pause and posts the record for each organization", () =>
    Effect.gen(function* () {
      yield* start;
      const pauses = yield* Pauses;
      yield* pauses.pause(devinLimit(noSession));
      assert.strictEqual(yield* pauses.resume("devin"), "You resumed the Harness devin.");
      assert.deepStrictEqual(yield* pauseRows, []);
      assert.deepStrictEqual(yield* Ref.get((yield* GoCalls).records), [
        {
          text: "You resumed the Harness devin.",
          chats: [],
          allOrganizations: true,
          links: [{ text: "devin", kind: "role", repository: "", number: 0, name: "" }],
        },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("the end of the pause of an account notice follows the Claude subscription", () =>
    Effect.gen(function* () {
      yield* start;
      const pauses = yield* Pauses;
      const account = { ...devinLimit(noSession), harness: "claude-code" };
      yield* pauses.pause({ ...account, trigger: { kind: "account" } });
      assert.deepStrictEqual(yield* pauseRows, [
        {
          harness: "claude-code",
          paused_until: "2026-10-08T10:30:00.000Z",
          reason: "subscription",
        },
      ]);
      yield* pauses.endAuthPause;
      assert.deepStrictEqual(yield* pauseRows, []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("the end of the pause of an account notice keeps a pause that replaced it", () =>
    Effect.gen(function* () {
      yield* start;
      const sql = yield* SqlClient.SqlClient;
      const pauses = yield* Pauses;
      const account = { ...devinLimit(noSession), harness: "claude-code" };
      yield* pauses.pause({ ...account, trigger: { kind: "account" } });
      yield* sql`UPDATE harness_pauses SET paused_until = '2026-10-08T12:00:00.000Z', reason = ''`;
      yield* pauses.endAuthPause;
      assert.lengthOf(yield* pauseRows, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("a pause that was there before an account notice is not kept as its pause", () =>
    Effect.gen(function* () {
      yield* start;
      const pauses = yield* Pauses;
      const account = { ...devinLimit(noSession), harness: "claude-code" };
      yield* pauses.pause({
        ...account,
        trigger: { kind: "reply", text: "", subscription: false },
      });
      yield* TestClock.adjust(Duration.minutes(1));
      yield* pauses.pause({ ...account, trigger: { kind: "account" } });
      yield* pauses.endAuthPause;
      assert.lengthOf(yield* pauseRows, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("the wait for a pause answers at once, and then when the pauses change", () =>
    Effect.gen(function* () {
      yield* start;
      const pauses = yield* Pauses;
      const request = {
        session: 7,
        harness: "devin",
        role: "implementer",
        followsRole: true,
        roles: [],
        since: -1,
        epoch: "",
      };
      const first = yield* pauses.waitForPause(request);
      assert.isFalse(first.moved);
      assert.isNull(first.pause);
      const fiber = yield* pauses
        .waitForPause({ ...request, since: first.version, epoch: first.epoch })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      assert.isUndefined(fiber.pollUnsafe());
      yield* pauses.pause(devinLimit(noSession));
      yield* pauses.notify;
      const second = yield* Fiber.join(fiber);
      assert.isAbove(second.version, first.version);
      assert.deepStrictEqual(second.pause, { until: "2026-10-08T10:10:00.000Z", reason: "" });
    }).pipe(Effect.provide(services)),
  );

  it.effect("a session whose Harness is not the Harness of its Role moves", () =>
    Effect.gen(function* () {
      yield* start;
      const pauses = yield* Pauses;
      const request = {
        session: 7,
        harness: "devin",
        role: "implementer",
        followsRole: true,
        roles: [{ role: "implementer", harnesses: ["devin"] }],
        since: -1,
        epoch: "",
      };
      const first = yield* pauses.waitForPause(request);
      const fiber = yield* pauses
        .waitForPause({ ...request, since: first.version, epoch: first.epoch })
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* pauses.move([{ role: "implementer", harnesses: ["claude-code"] }]);
      assert.isTrue((yield* Fiber.join(fiber)).moved);
    }).pipe(Effect.provide(services)),
  );

  it.effect("a session with a setting of its own and a Role that is not moving never moves", () =>
    Effect.gen(function* () {
      yield* start;
      const pauses = yield* Pauses;
      const roles = [{ role: "implementer", harnesses: ["claude-code"] }];
      const own = yield* pauses.waitForPause({
        session: 1,
        harness: "devin",
        role: "implementer",
        followsRole: false,
        roles,
        since: -1,
        epoch: "",
      });
      const operator = yield* pauses.waitForPause({
        session: 2,
        harness: "devin",
        role: "operator",
        followsRole: true,
        roles,
        since: -1,
        epoch: "",
      });
      assert.isFalse(own.moved);
      assert.isFalse(operator.moved);
    }).pipe(Effect.provide(services)),
  );

  it.effect("a waiter that forgot leaves the list of waiters", () =>
    Effect.gen(function* () {
      yield* start;
      const pauses = yield* Pauses;
      const request = {
        session: 7,
        harness: "devin",
        role: "implementer",
        followsRole: true,
        roles: [],
        since: -1,
        epoch: "",
      };
      yield* pauses.waitForPause(request);
      yield* pauses.forget(7);
      yield* pauses.move([{ role: "implementer", harnesses: ["claude-code"] }]);
      const again = yield* pauses.waitForPause(request);
      assert.isFalse(again.moved);
    }).pipe(Effect.provide(services)),
  );

  it.effect("a binding with another Harness, no pause and no hold is a free binding", () =>
    Effect.gen(function* () {
      yield* start;
      const pauses = yield* Pauses;
      const bindings = [
        { harness: "devin", held: false },
        { harness: "claude-code", held: false },
      ];
      assert.isTrue(yield* pauses.hasFreeBinding({ harness: "devin", bindings }));
      assert.isFalse(
        yield* pauses.hasFreeBinding({
          harness: "devin",
          bindings: [bindings[0]!, { harness: "claude-code", held: true }],
        }),
      );
      yield* pauses.pause({
        harness: "claude-code",
        trigger: { kind: "reply", text: "", subscription: false },
        session: noSession,
      });
      assert.isFalse(yield* pauses.hasFreeBinding({ harness: "devin", bindings }));
    }).pipe(Effect.provide(services)),
  );

  it.effect("a pause has the users that the Roles and the settings give", () =>
    Effect.gen(function* () {
      yield* start;
      const sql = yield* SqlClient.SqlClient;
      const pauses = yield* Pauses;
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* sql`INSERT INTO workstreams (repository, number, state, title) VALUES ('owner/shop', 12, 'open', 'Shop')`;
      yield* sql`INSERT INTO issue_bindings (repository, issue, role, harness, model, effort, updated_at)
        VALUES ('owner/shop', 12, 'lead', 'devin', 'swe', 'high', '')`;
      assert.deepStrictEqual(yield* pauses.list, []);
      yield* pauses.pause(devinLimit(noSession));
      const [pause] = yield* pauses.list;
      assert.deepStrictEqual(
        pause?.users.map((user) => [
          user.kind,
          user.role,
          user.binding,
          user.repository,
          user.number,
        ]),
        [
          ["role", "implementer", "", "", 0],
          ["workstream", "lead", "", "owner/shop", 12],
        ],
      );
      assert.strictEqual(pause?.harness, "devin");
      assert.strictEqual(
        DateTime.formatIso(DateTime.makeUnsafe(pause?.pausedUntil ?? "")),
        "2026-10-08T10:10:00.000Z",
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("a pause reads Role overrides and multiple Implementer bindings from the store", () =>
    Effect.gen(function* () {
      yield* start;
      const sql = yield* SqlClient.SqlClient;
      const pauses = yield* Pauses;
      yield* sql`INSERT INTO role_settings (role, harness, model, effort, context, max, updated_at)
        VALUES ('lead', 'devin', 'swe', '', NULL, NULL, '2026-10-08T10:00:00.000Z')`;
      yield* sql`INSERT INTO implementer_bindings (harness, model, effort, context, max, updated_at)
        VALUES ('devin', 'sonnet', '', 0, 1, '2026-10-08T10:00:00.000Z'),
               ('claude-code', 'haiku', '', 0, 1, '2026-10-08T10:00:00.000Z')`;
      yield* pauses.pause(devinLimit(noSession));
      const [pause] = yield* pauses.list;
      assert.deepStrictEqual(
        pause?.users.map((user) => [user.kind, user.role, user.binding]),
        [
          ["role", "implementer", "devin · swe"],
          ["role", "implementer", "devin · sonnet"],
          ["role", "lead", ""],
        ],
      );
    }).pipe(Effect.provide(services)),
  );
});
