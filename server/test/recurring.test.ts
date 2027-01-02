import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Config, ConfigProvider, DateTime, Effect, FileSystem, Layer, Path, Ref } from "effect";
import { SqlClient, type SqlError } from "effect/sql";
import { GoRoles } from "../src/GoRoles.ts";
import { GoSession } from "../src/GoSession.ts";
import { type ChatLink, GoSocket } from "../src/GoSocket.ts";
import { Recurring, type RecurringRefused } from "../src/Recurring.ts";
import { RecurringDirectories } from "../src/RecurringDirectories.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";
const hourly = "0 * * * *";
const planCheck = "Check the plans.";

// friday is a Friday at 09:00 UTC.
const friday = DateTime.makeUnsafe("2026-11-13T09:00:00Z");
const after = (minutes: number, seconds = 0) => DateTime.add(friday, { minutes, seconds });

interface Event {
  readonly id: number;
  readonly workstream: number;
  readonly kind: string;
  readonly text: string;
  readonly at: string;
  readonly links: ReadonlyArray<typeof ChatLink.Type>;
}

const clock = Ref.makeUnsafe<DateTime.Utc>(friday);
const events = Ref.makeUnsafe<ReadonlyArray<Event>>([]);
const published = Ref.makeUnsafe<ReadonlyArray<string>>([]);
// beforeNow runs once at the next read of the time, so a test can change a task in the middle of the step.
const beforeNow: { run: Effect.Effect<void, SqlError.SqlError> | undefined } = { run: undefined };

const database = Layer.unwrap(
  testDatabase.pipe(
    Effect.map(({ file }) =>
      Layer.mergeAll(
        SqliteClient.layer({ filename: file }),
        ConfigProvider.layer(ConfigProvider.fromUnknown({ MOBIUS_DB: file })),
      ),
    ),
  ),
).pipe(Layer.provideMerge(BunServices.layer));

const services = Layer.unwrap(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const mocks = Layer.mergeAll(
      Layer.mock(GoRoles)({
        now: Effect.gen(function* () {
          const hook = beforeNow.run;
          if (hook !== undefined) {
            beforeNow.run = undefined;
            yield* hook.pipe(Effect.orDie);
          }
          return yield* Ref.get(clock);
        }),
      }),
      Layer.mock(GoSession)({
        leadEvent: (event) =>
          sql`INSERT INTO lead_events (repository, workstream, kind, payload, time)
            VALUES (${event.workstreamRepository}, ${event.workstream}, ${event.kind}, ${event.text}, '')`.pipe(
            Effect.andThen(
              Ref.update(events, (all) => [
                ...all,
                { id: 0, at: "", ...event, links: [...event.links] },
              ]),
            ),
            Effect.orDie,
          ),
        leadEventId: (event) =>
          Effect.gen(function* () {
            const inserted = yield* sql<{ id: number }>`
              INSERT INTO lead_events (repository, workstream, kind, payload, time)
              VALUES (${event.workstreamRepository}, ${event.workstream}, ${event.kind}, ${event.text}, ${event.at})
              RETURNING id`;
            const id = inserted[0]?.id ?? 0;
            yield* Ref.update(events, (all) => [...all, { id, ...event, links: [...event.links] }]);
            return id;
          }).pipe(Effect.orDie),
      }),
      Layer.mock(GoSocket)({
        publishRecurringTasks: (repository, number) =>
          Ref.update(published, (all) => [...all, `${repository}#${number}`]),
      }),
    );
    return Layer.mergeAll(
      Recurring.layer.pipe(Layer.provide([mocks, RecurringDirectories.layer])),
      RecurringDirectories.layer,
    );
  }),
).pipe(Layer.provideMerge(database));

const reset = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM recurring_task_runs`;
  yield* sql`DELETE FROM recurring_tasks`;
  yield* sql`DELETE FROM lead_events`;
  yield* sql`DELETE FROM issues`;
  yield* sql`DELETE FROM workstreams`;
  yield* sql`INSERT INTO workstreams (repository, number, state, title) VALUES (${shop}, 12, 'open', 'Loyalty')`;
  yield* sql`INSERT INTO workstreams (repository, number, state, title) VALUES (${shop}, 13, 'open', 'Other')`;
  yield* Ref.set(clock, friday);
  yield* Ref.set(events, []);
  yield* Ref.set(published, []);
  beforeNow.run = undefined;
});

const setNow = (time: DateTime.Utc) => Ref.set(clock, time);

const recurringEvents = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ id: number; payload: string; delivered: number }>`
    SELECT id, payload, delivered_at IS NOT NULL AS delivered
    FROM lead_events WHERE kind = 'recurring' ORDER BY id`;
});

const runCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ count: number }>`SELECT count(*) AS count FROM recurring_task_runs`;
  return rows[0]?.count ?? 0;
});

type Refused = Effect.Effect<unknown, RecurringRefused | { readonly _tag: string }>;

// refusal gives the kind and the reason of the refusal that an effect fails with.
const refusal = (effect: Refused) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) =>
      error._tag === "RecurringRefused" && "failure" in error && "reason" in error
        ? [error.failure, error.reason]
        : [error._tag, ""],
    ),
  );

const failure = (effect: Refused) => refusal(effect).pipe(Effect.map(([kind]) => kind));

const directoryText = (directory: string) =>
  `Directory of the recurring task: ${directory}

Rules for each agent of the run:
1. Read NOTES.md in the directory, and use the scripts that exist.
2. When a step repeats from run to run, write a script for it in the directory.
3. Fix a script that failed, and keep NOTES.md true: what each script does, how to run it, and what the last run found.
4. Put no secret into the directory.`;

const directoryOf = Effect.fn("directoryOf")(function* (id: number) {
  const path = yield* Path.Path;
  const file = yield* Config.String("MOBIUS_DB");
  return path.join(path.dirname(file), "recurring", String(id));
});

describe("Recurring", () => {
  it.effect("gives the next times of a cron expression after the engine time", () =>
    Effect.gen(function* () {
      yield* reset;
      const recurring = yield* Recurring;
      const base = new Date(2026, 10, 13, 9, 0, 0);
      yield* setNow(DateTime.makeUnsafe(base));

      const times = yield* recurring.nextTimes("0 8 * * 1-5", 3);

      assert.deepStrictEqual(
        times,
        [16, 17, 18].map((day) =>
          DateTime.formatIso(DateTime.makeUnsafe(new Date(2026, 10, day, 8, 0, 0))),
        ),
      );
      const task = yield* recurring.add(shop, 12, "0 8 * * 1-5", planCheck, 0);
      assert.strictEqual(task.next, times[0]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a wrong cron expression with the reason, and adds no task", () =>
    Effect.gen(function* () {
      yield* reset;
      const recurring = yield* Recurring;
      for (const [cron, reason] of [
        ["0 8 * *", "expected exactly 5 fields, found 4"],
        ["0 0 8 * * *", "expected exactly 5 fields, found 6"],
        ["@daily", "parser does not accept descriptors: @daily"],
        ["CRON_TZ=UTC 0 8 * * *", "the time zone is the local time zone of the server"],
      ] as const) {
        assert.deepStrictEqual(yield* refusal(recurring.nextTimes(cron, 1)), ["cron", reason]);
        assert.deepStrictEqual(yield* refusal(recurring.add(shop, 12, cron, planCheck, 0)), [
          "cron",
          reason,
        ]);
      }
      assert.strictEqual(
        yield* failure(recurring.add(shop, 12, "0 8 * * FOO", planCheck, 0)),
        "cron",
      );
      assert.deepStrictEqual(yield* recurring.list(shop, 12), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives one Lead event at its time, with the text, the links and the directory", () =>
    Effect.gen(function* () {
      yield* reset;
      const recurring = yield* Recurring;
      const task = yield* recurring.add(
        shop,
        12,
        "0 * * * *",
        "Check the plans.\nTell me what changed.",
        0,
      );

      yield* setNow(after(60, 30));
      yield* recurring.run;

      const found = yield* recurringEvents;
      assert.strictEqual(found.length, 1);
      const directory = yield* directoryOf(task.id);
      assert.strictEqual(
        found[0]?.payload,
        `2026-11-13 10:00 UTC recurring task Check the plans. \`0 * * * *\`:\n\n> Check the plans.\n> Tell me what changed.\n\nId of the recurring task: ${task.id}\n\n${directoryText(directory)}`,
      );
      const [event] = yield* Ref.get(events);
      assert.deepStrictEqual(event?.links, [
        { text: "Check the plans.", kind: "recurring", repository: "", number: task.id, name: "" },
      ]);
      const [run] = (yield* recurring.list(shop, 12))[0]?.runs ?? [];
      assert.deepStrictEqual(
        [run?.result, run?.reason, run?.time],
        ["event", "", DateTime.formatIso(after(60, 30)).replace(/\.?0+Z$/, "Z")],
      );

      yield* setNow(after(119));
      yield* recurring.run;
      assert.strictEqual((yield* recurringEvents).length, 1);
      assert.strictEqual((yield* recurring.list(shop, 12))[0]?.runs.length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("names the Project of the task in the event and the link", () =>
    Effect.gen(function* () {
      yield* reset;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO issues (repository, number, title, body, state, author, kind)
        VALUES (${shop}, 51, 'Plans', '', 'open', 'owner', 'project')`;
      const recurring = yield* Recurring;
      const task = yield* recurring.add(shop, 12, hourly, planCheck, 51);
      assert.deepStrictEqual([task.project, task.projectTitle], [51, "Plans"]);

      yield* setNow(after(60));
      yield* recurring.run;

      const [event] = yield* Ref.get(events);
      assert.include(event?.text ?? "", " `0 * * * *` in the Project #51 Plans:\n\n");
      assert.deepStrictEqual(
        event?.links.map((link) => [link.kind, link.text, link.number]),
        [
          ["recurring", "Check the plans.", task.id],
          ["task", "#51 Plans", 51],
        ],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives one event to a Mobius that missed three times", () =>
    Effect.gen(function* () {
      yield* reset;
      const recurring = yield* Recurring;
      yield* recurring.add(shop, 12, hourly, planCheck, 0);

      yield* setNow(after(3 * 60 + 30));
      yield* recurring.run;
      yield* recurring.run;

      assert.strictEqual((yield* recurringEvents).length, 1);
      assert.strictEqual((yield* recurring.list(shop, 12))[0]?.runs.length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("skips a time while the earlier event is not delivered", () =>
    Effect.gen(function* () {
      yield* reset;
      const recurring = yield* Recurring;
      const sql = yield* SqlClient.SqlClient;
      yield* recurring.add(shop, 12, hourly, planCheck, 0);
      yield* setNow(after(60));
      yield* recurring.run;

      yield* setNow(after(120));
      yield* recurring.run;

      const [newest] = (yield* recurring.list(shop, 12))[0]?.runs ?? [];
      assert.deepStrictEqual(
        [newest?.result, newest?.reason],
        ["skipped", "the earlier event is not delivered yet"],
      );
      assert.strictEqual((yield* recurringEvents).length, 1);

      yield* sql`UPDATE lead_events SET delivered_at = '2026-11-13T10:30:00Z'`;
      yield* setNow(after(180));
      yield* recurring.run;

      assert.strictEqual((yield* recurring.list(shop, 12))[0]?.runs[0]?.result, "event");
      assert.strictEqual((yield* recurringEvents).length, 2);
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives no event while paused, and a resume skips the paused times", () =>
    Effect.gen(function* () {
      yield* reset;
      const recurring = yield* Recurring;
      const task = yield* recurring.add(shop, 12, hourly, planCheck, 0);
      yield* setNow(after(30));
      yield* recurring.ownerSetPaused(shop, 12, task.id, true);

      yield* setNow(after(90));
      yield* recurring.run;
      assert.strictEqual((yield* recurringEvents).length, 0);
      const resumed = yield* recurring.ownerSetPaused(shop, 12, task.id, false);
      assert.strictEqual(resumed.task.paused, false);
      assert.strictEqual(resumed.task.next, DateTime.formatIso(after(120)));

      yield* setNow(after(100));
      yield* recurring.run;
      assert.strictEqual((yield* recurringEvents).length, 0);
      yield* setNow(after(120));
      yield* recurring.run;

      assert.strictEqual((yield* recurringEvents).length, 1);
      assert.strictEqual((yield* recurring.list(shop, 12))[0]?.runs[0]?.result, "event");
    }).pipe(Effect.provide(services)),
  );

  it.effect("keeps the newest twenty times", () =>
    Effect.gen(function* () {
      yield* reset;
      const recurring = yield* Recurring;
      const sql = yield* SqlClient.SqlClient;
      yield* recurring.add(shop, 12, hourly, planCheck, 0);

      for (let hour = 1; hour <= 21; hour++) {
        yield* sql`UPDATE lead_events SET delivered_at = '2026-11-13T00:00:00Z'`;
        yield* setNow(after(hour * 60));
        yield* recurring.run;
      }

      const runs = (yield* recurring.list(shop, 12))[0]?.runs ?? [];
      assert.strictEqual(runs.length, 20);
      assert.strictEqual(runs[19]?.time, DateTime.formatIso(after(120)).replace(/\.?0+Z$/, "Z"));
      assert.strictEqual(yield* runCount, 20);
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses an empty text, an unknown Workstream and a Workstream that is not open", () =>
    Effect.gen(function* () {
      yield* reset;
      const recurring = yield* Recurring;
      const sql = yield* SqlClient.SqlClient;

      assert.strictEqual(yield* failure(recurring.add(shop, 12, hourly, " \n", 0)), "empty_text");
      assert.strictEqual(
        yield* failure(recurring.add(shop, 99, hourly, planCheck, 0)),
        "no_workstream",
      );
      yield* sql`UPDATE workstreams SET state = 'closed' WHERE number = 12`;
      assert.strictEqual(
        yield* failure(recurring.add(shop, 12, hourly, planCheck, 0)),
        "no_workstream",
      );
      assert.deepStrictEqual(yield* recurring.list(shop, 12), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("changes the text, and moves the check only for a new cron expression", () =>
    Effect.gen(function* () {
      yield* reset;
      const recurring = yield* Recurring;
      const task = yield* recurring.add(shop, 12, hourly, planCheck, 0);

      yield* setNow(after(90));
      const changed = yield* recurring.update(shop, 12, task.id, hourly, "Check the prices.", 0);
      assert.deepStrictEqual([changed.text, changed.cron], ["Check the prices.", hourly]);
      yield* setNow(after(100));
      yield* recurring.run;
      assert.strictEqual((yield* recurring.list(shop, 12))[0]?.runs.length, 1);

      const other = yield* recurring.update(
        shop,
        12,
        task.id,
        "30 * * * *",
        "Check the prices.",
        0,
      );
      assert.strictEqual(other.next, DateTime.formatIso(after(150)));
      yield* setNow(after(130));
      yield* recurring.run;
      assert.strictEqual((yield* recurring.list(shop, 12))[0]?.runs.length, 1);

      assert.strictEqual(
        yield* failure(recurring.update(shop, 13, task.id, hourly, planCheck, 0)),
        "no_task",
      );
      assert.strictEqual(
        yield* failure(recurring.update(shop, 12, task.id, "0 8 * *", planCheck, 0)),
        "cron",
      );
      assert.strictEqual(
        yield* failure(recurring.update(shop, 12, task.id, hourly, "", 0)),
        "empty_text",
      );
      const [kept] = yield* recurring.list(shop, 12);
      assert.deepStrictEqual([kept?.cron, kept?.text], ["30 * * * *", "Check the prices."]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("deletes the task, its history and its directory only", () =>
    Effect.gen(function* () {
      yield* reset;
      const recurring = yield* Recurring;
      const fs = yield* FileSystem.FileSystem;
      const first = yield* recurring.add(shop, 12, hourly, planCheck, 0);
      const second = yield* recurring.add(shop, 12, hourly, "Check the prices.", 0);
      yield* setNow(after(60));
      yield* recurring.run;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE lead_events SET delivered_at = '2026-11-13T10:30:00Z'`;
      yield* recurring.ownerRun(shop, 12, first.id);
      const firstDirectory = yield* directoryOf(first.id);
      const secondDirectory = yield* directoryOf(second.id);
      assert.isTrue((yield* fs.exists(firstDirectory)) && (yield* fs.exists(secondDirectory)));

      assert.strictEqual(yield* failure(recurring.remove(shop, 13, first.id)), "no_task");
      yield* recurring.remove(shop, 12, first.id);

      const tasks = yield* recurring.list(shop, 12);
      assert.deepStrictEqual(
        tasks.map((task) => [task.id, task.runs.length]),
        [[second.id, 1]],
      );
      assert.isFalse(yield* fs.exists(firstDirectory));
      assert.isTrue(yield* fs.exists(secondDirectory));
      assert.strictEqual(yield* failure(recurring.remove(shop, 12, first.id)), "no_task");
      assert.include(yield* Ref.get(published), `${shop}#12`);
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives no event and no run for a task that a person changed during the step", () =>
    Effect.gen(function* () {
      yield* reset;
      const recurring = yield* Recurring;
      const sql = yield* SqlClient.SqlClient;
      const changes = [
        (id: number) => sql`UPDATE recurring_tasks SET cron = '30 10 * * *' WHERE id = ${id}`,
        (id: number) => sql`UPDATE recurring_tasks SET paused = 1 WHERE id = ${id}`,
        (id: number) => sql`DELETE FROM recurring_tasks WHERE id = ${id}`,
      ];
      for (const change of changes) {
        yield* reset;
        const task = yield* recurring.add(shop, 12, hourly, planCheck, 0);
        yield* setNow(after(60));
        beforeNow.run = change(task.id);

        yield* recurring.run;

        assert.strictEqual((yield* recurringEvents).length, 0);
        assert.strictEqual(yield* runCount, 0);
      }
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "makes the directory of a scheduled run and of a run by hand, and keeps its files",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const recurring = yield* Recurring;
        const fs = yield* FileSystem.FileSystem;
        const scheduled = yield* recurring.add(shop, 12, hourly, planCheck, 0);
        const manual = yield* recurring.add(shop, 12, "0 8 * * 1", "Check the prices.", 0);
        const scheduledDirectory = yield* directoryOf(scheduled.id);
        const manualDirectory = yield* directoryOf(manual.id);
        assert.isFalse(
          (yield* fs.exists(scheduledDirectory)) || (yield* fs.exists(manualDirectory)),
        );

        yield* setNow(after(60));
        yield* recurring.run;
        yield* recurring.ownerRun(shop, 12, manual.id);

        for (const directory of [scheduledDirectory, manualDirectory]) {
          assert.deepStrictEqual(yield* fs.readDirectory(directory), []);
        }
        const found = yield* recurringEvents;
        assert.isTrue(found[0]?.payload.endsWith(directoryText(scheduledDirectory)));
        assert.isTrue(found[1]?.payload.endsWith(directoryText(manualDirectory)));

        yield* fs.writeFileString(`${scheduledDirectory}/check.sh`, "echo checked\n");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE lead_events SET delivered_at = '2026-11-13T10:30:00Z'`;
        yield* setNow(after(120));
        yield* recurring.run;
        assert.strictEqual(
          yield* fs.readFileString(`${scheduledDirectory}/check.sh`),
          "echo checked\n",
        );
        assert.strictEqual((yield* recurringEvents).length, 3);
      }).pipe(Effect.provide(services)),
  );

  it.effect("runs a task by hand, also a paused one, and keeps its next time and its pause", () =>
    Effect.gen(function* () {
      yield* reset;
      const recurring = yield* Recurring;
      const task = yield* recurring.add(shop, 12, hourly, "Check the plans.\nTell me.", 0);
      yield* setNow(after(30));

      const ran = yield* recurring.ownerRun(shop, 12, task.id);

      const [event] = yield* Ref.get(events);
      assert.include(
        event?.text ?? "",
        `2026-11-13 09:30 UTC the Owner started the recurring task Check the plans. \`0 * * * *\` by hand:\n\n> Check the plans.\n> Tell me.\n\nId of the recurring task: ${task.id}\n\n`,
      );
      assert.deepStrictEqual(
        event?.links.map((link) => link.kind),
        ["recurring"],
      );
      assert.strictEqual(ran.record.text, "You started the recurring task Check the plans.");
      assert.deepStrictEqual(ran.record.workstream, 12);
      assert.strictEqual(ran.task.runs[0]?.result, "manual");
      assert.strictEqual(ran.task.next, DateTime.formatIso(after(60)));

      assert.strictEqual(yield* failure(recurring.ownerRun(shop, 12, task.id)), "pending");
      assert.strictEqual((yield* recurringEvents).length, 1);
      assert.strictEqual(yield* runCount, 1);
      assert.strictEqual(yield* failure(recurring.ownerRun(shop, 12, 99)), "no_task");

      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE lead_events SET delivered_at = '2026-11-13T10:30:00Z'`;
      yield* recurring.ownerSetPaused(shop, 12, task.id, true);
      const again = yield* recurring.ownerRun(shop, 12, task.id);
      assert.strictEqual(again.task.paused, true);
      assert.strictEqual((yield* recurringEvents).length, 2);
      assert.include(yield* Ref.get(published), `${shop}#12`);
    }).pipe(Effect.provide(services)),
  );

  it.effect(
    "gives the Lead the quiet event recurring_change for a pause, a resume and a delete",
    () =>
      Effect.gen(function* () {
        yield* reset;
        const recurring = yield* Recurring;
        const sql = yield* SqlClient.SqlClient;
        const task = yield* recurring.add(shop, 12, hourly, planCheck, 0);

        const paused = yield* recurring.ownerSetPaused(shop, 12, task.id, true);
        const same = yield* recurring.ownerSetPaused(shop, 12, task.id, true);
        yield* recurring.ownerSetPaused(shop, 12, task.id, false);
        const deleted = yield* recurring.ownerRemove(shop, 12, task.id);

        assert.strictEqual(paused.record?.text, "You paused the recurring task Check the plans.");
        assert.isNull(same.record);
        assert.strictEqual(deleted.text, "You deleted the recurring task Check the plans.");
        const changes = yield* sql<{ payload: string }>`
        SELECT payload FROM lead_events WHERE kind = 'recurring_change' ORDER BY id`;
        assert.deepStrictEqual(
          changes.map((change) => change.payload),
          ["paused", "resumed", "deleted"].map(
            (verb) =>
              `2026-11-13 09:00 UTC the Owner ${verb} the recurring task Check the plans. \`0 * * * *\`:\n\n> Check the plans.\n\nId of the recurring task: ${task.id}`,
          ),
        );
        assert.strictEqual(
          yield* failure(recurring.ownerSetPaused(shop, 13, task.id, true)),
          "no_task",
        );
        assert.strictEqual(yield* failure(recurring.ownerRemove(shop, 12, task.id)), "no_task");
      }).pipe(Effect.provide(services)),
  );

  it.effect("names a task by the first line of its text, cut at sixty characters", () =>
    Effect.gen(function* () {
      yield* reset;
      const recurring = yield* Recurring;
      const long = "é".repeat(61);
      const cases = [
        ["Weekly dependency check", "Weekly dependency check", "Weekly dependency check."],
        ["a".repeat(60), "a".repeat(60), `${"a".repeat(60)}.`],
        [long, `${"é".repeat(60)}…`, `${"é".repeat(60)}….`],
        ["Check the plans.\nTell me what changed.", "Check the plans.", "Check the plans."],
        ["\n  Check the plans.  \nTell me what changed.", "Check the plans.", "Check the plans."],
        [`${long}\nMore.`, `${"é".repeat(60)}…`, `${"é".repeat(60)}….`],
      ] as const;
      for (const [text, name, sentence] of cases) {
        const task = yield* recurring.add(shop, 12, hourly, text, 0);
        const paused = yield* recurring.ownerSetPaused(shop, 12, task.id, true);
        assert.strictEqual(paused.record?.text, `You paused the recurring task ${sentence}`);
        assert.strictEqual(paused.record?.links[0]?.text, name);
      }
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives the directory text of a task and removes the directories of the ids", () =>
    Effect.gen(function* () {
      yield* reset;
      const recurring = yield* Recurring;
      const directories = yield* RecurringDirectories;
      const fs = yield* FileSystem.FileSystem;

      const text = yield* recurring.directory(7);

      assert.strictEqual(text, directoryText(yield* directoryOf(7)));
      yield* directories.remove([7, 8]);
      assert.isFalse(yield* fs.exists(yield* directoryOf(7)));
    }).pipe(Effect.provide(services)),
  );
});
