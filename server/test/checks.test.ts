import os from "node:os";
import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import {
  ConfigProvider,
  Context,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Ref,
  type Scope,
} from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/sql";
import type { CheckRequest } from "../src/api/Checks.ts";
import { Checks, goDuration } from "../src/Checks.ts";
import { Drain } from "../src/Drain.ts";
import { GoSession } from "../src/GoSession.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { Load } from "../src/Load.ts";
import { McpHost } from "../src/McpHost.ts";
import { type CountMode, SessionHolds } from "../src/SessionHolds.ts";
import { Slots } from "../src/Slots.ts";
import { Steps } from "../src/Steps.ts";
import { TranscriptWriter } from "../src/TranscriptWriter.ts";
import { testDatabase } from "./testDatabase.ts";

const unused = Effect.die("unused");

class Recorder extends Context.Service<
  Recorder,
  {
    readonly load: Ref.Ref<number>;
    readonly draining: Ref.Ref<boolean>;
    readonly waits: Ref.Ref<ReadonlyArray<string>>;
    readonly texts: Ref.Ref<ReadonlyArray<string>>;
    readonly steps: Ref.Ref<ReadonlyArray<string>>;
    readonly events: Ref.Ref<ReadonlyArray<string>>;
    readonly records: Ref.Ref<ReadonlyArray<string>>;
    readonly modes: Ref.Ref<ReadonlyArray<string>>;
  }
>()("test/Recorder") {
  static readonly layer = Layer.effect(
    Recorder,
    Effect.gen(function* () {
      return Recorder.of({
        load: yield* Ref.make(0),
        draining: yield* Ref.make(false),
        waits: yield* Ref.make<ReadonlyArray<string>>([]),
        texts: yield* Ref.make<ReadonlyArray<string>>([]),
        steps: yield* Ref.make<ReadonlyArray<string>>([]),
        events: yield* Ref.make<ReadonlyArray<string>>([]),
        records: yield* Ref.make<ReadonlyArray<string>>([]),
        modes: yield* Ref.make<ReadonlyArray<string>>([]),
      });
    }),
  );
}

const push = (ref: Ref.Ref<ReadonlyArray<string>>, value: string) =>
  Ref.update(ref, (all) => [...all, value]);

const cores = 4;

const fakes = Layer.mergeAll(
  Layer.effect(
    Load,
    Effect.gen(function* () {
      const recorder = yield* Recorder;
      return Load.of({ average: Ref.get(recorder.load), cores });
    }),
  ),
  Layer.effect(
    Drain,
    Effect.gen(function* () {
      const recorder = yield* Recorder;
      return Drain.of({
        track: () => unused,
        tryTrack: () => unused,
        untrack: () => unused,
        uncount: unused,
        countAgain: unused,
        draining: Ref.get(recorder.draining),
      });
    }),
  ),
  Layer.effect(
    SessionHolds,
    Effect.gen(function* () {
      const recorder = yield* Recorder;
      return SessionHolds.of({
        add: () => unused,
        take: () => unused,
        queuedAt: () => unused,
        count: (session: number, mode: CountMode) =>
          push(recorder.modes, `${session} ${mode}`).pipe(Effect.as(mode !== "uncount")),
        uncounted: unused,
        remove: () => unused,
      });
    }),
  ),
  Layer.effect(
    Steps,
    Effect.gen(function* () {
      const recorder = yield* Recorder;
      return Steps.of({
        add: (step) =>
          push(
            recorder.steps,
            `${step.session} ${step.kind} ${step.attempt ?? "-"} ${step.result}`,
          ),
      });
    }),
  ),
  Layer.effect(
    TranscriptWriter,
    Effect.gen(function* () {
      const recorder = yield* Recorder;
      return TranscriptWriter.of({
        update: () => unused,
        add: (session, _kind, json) => push(recorder.texts, `${session} ${JSON.parse(json).text}`),
        note: () => unused,
        check: () => unused,
        forget: () => unused,
      });
    }),
  ),
  Layer.effect(
    GoSession,
    Effect.gen(function* () {
      const recorder = yield* Recorder;
      return GoSession.of({
        pauseSession: () => unused,
        movesOnPause: () => unused,
        pauseRoles: unused,
        pauseShown: () => unused,
        auth: () => unused,
        drainChanged: unused,
        slotStart: () => unused,
        slotInputs: () => unused,
        slotWait: (session, wait) => push(recorder.waits, `${session} ${wait?.kind ?? "-"}`),
        slotTaken: () => unused,
        publishNode: () => unused,
        openInputs: () => unused,
        leadEvent: (event) => push(recorder.events, `${event.kind} ${event.text}`),
        leadEventId: () => unused,
      });
    }),
  ),
  Layer.effect(
    GoSocket,
    Effect.gen(function* () {
      const recorder = yield* Recorder;
      return GoSocket.of({
        skillRepository: () => unused,
        skillNamesEver: () => unused,
        issueRepository: () => unused,
        dispatchCiTask: () => unused,
        startCiImplementer: () => unused,
        publishCIStops: Effect.void,
        sendOutgoing: () => unused,
        setCopiedIssueState: () => unused,
        applyStateLabels: () => unused,
        addStartedRecord: () => unused,
        applyLevel: () => unused,
        setLevel: () => unused,
        creatorClosed: () => unused,
        publishRecurringTasks: () => unused,
        stopWorkstream: () => unused,
        publishWorkstreams: Effect.void,
        publishPauses: Effect.void,
        publishSwitches: Effect.void,
        wakePoll: Effect.void,
        publishTranscriptRow: () => Effect.void,
        record: (record) =>
          push(recorder.records, `${record.text} ${record.chats[0]?.organization}`),
        chatMessage: () => Effect.void,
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
  ),
  Layer.succeed(
    McpHost,
    McpHost.of({
      openPorts: () => Effect.succeed("key"),
      closeKey: () => Effect.void,
      openKey: () => unused,
      setCaller: () => unused,
      waitListed: () => unused,
      handleMcp: () => unused,
      handleGhToken: () => unused,
      handlePorts: () => unused,
    }),
  ),
);

const services = Checks.layer.pipe(
  Layer.provideMerge(fakes),
  Layer.provideMerge(Slots.layer),
  Layer.provideMerge(Recorder.layer),
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(
        Effect.tap(({ file }) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`INSERT INTO sessions (id, role, harness, model, organization, repository, workstream, started_at) VALUES (1, 'implementer', 'claude', 'opus', 'owner', 'owner/shop', 12, '2026-10-05T00:00:00Z')`;
          }).pipe(Effect.provide(SqliteClient.layer({ filename: file })), Effect.orDie),
        ),
        Effect.map(({ file }) => SqliteClient.layer({ filename: file })),
      ),
    ),
  ),
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        MOBIUS_AGENT_PATH: "/usr/bin:/bin",
        MOBIUS_CHECK_GAP_SECONDS: "60",
      }),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const request = (
  dir: string,
  overrides: Partial<typeof CheckRequest.Type> = {},
): typeof CheckRequest.Type => ({
  session: 1,
  kind: "check",
  dir,
  attempt: 2,
  group: {
    task: 3,
    issue: 41,
    workstream: 12,
    organization: "owner",
    repository: "owner/shop",
    role: "implementer",
    harness: "claude-code",
    model: "opus",
    effort: "high",
  },
  ciFix: false,
  timeoutMillis: 60_000,
  maxChecks: 1,
  dataDir: dir,
  agentsAddr: "127.0.0.1:1",
  event: {
    workstreamRepository: "owner/plan",
    workstream: 12,
    repository: "owner/shop",
    issue: 41,
    name: '#41 "Add plan model"',
    link: { text: "#41", kind: "task", repository: "owner/shop", number: 41, name: "" },
  },
  ...overrides,
});

const worktree = (script?: string, kind = "check") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    if (script !== undefined) {
      yield* fs.makeDirectory(path.join(dir, ".mobius"));
      const file = path.join(dir, ".mobius", kind);
      yield* fs.writeFileString(file, `#!/bin/sh\n${script}\n`);
      yield* fs.chmod(file, 0o755);
    }
    return dir;
  });

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const settle = Effect.gen(function* () {
  for (let tick = 0; tick < 20; tick++) {
    yield* Effect.yieldNow;
  }
});

const waitsOf = Effect.gen(function* () {
  return yield* Ref.get((yield* Recorder).waits);
});

describe("goDuration", () => {
  it("writes a time as Go does", () => {
    assert.deepStrictEqual([0, 250, 1500, 59_000, 62_500, 120_000, 3_600_000].map(goDuration), [
      "0ms",
      "250ms",
      "1.5s",
      "59s",
      "1m2.5s",
      "2m0s",
      "1h0m0s",
    ]);
  });
});

describe("the local check", () => {
  const layered = {
    effect: <A, E>(
      name: string,
      body: () => Effect.Effect<
        A,
        E,
        Recorder | Checks | Slots | FileSystem.FileSystem | Path.Path | Scope.Scope
      >,
    ) => it.effect(name, () => body().pipe(Effect.provide(services))),
  };
  {
    layered.effect("a worktree with no script passes with no output and shows its phases", () =>
      Effect.gen(function* () {
        const recorder = yield* Recorder;
        const checks = yield* Checks;
        const answer = yield* checks.run(request(yield* worktree()));
        assert.deepStrictEqual(answer, { passed: true, timedOut: false, output: "" });
        const texts = yield* Ref.get(recorder.texts);
        assert.strictEqual(texts[0], "1 .mobius/check started.");
        assert.match(texts[1] ?? "", /^1 \.mobius\/check passed in \d+ms\.$/);
        assert.deepStrictEqual(yield* Ref.get(recorder.steps), ["1 check 2 pass"]);
        assert.deepStrictEqual(yield* waitsOf, ["1 local_check", "1 -"]);
      }).pipe(Effect.scoped),
    );

    layered.effect("a high load makes the check wait until the load is low", () =>
      Effect.gen(function* () {
        const recorder = yield* Recorder;
        const checks = yield* Checks;
        yield* Ref.set(recorder.load, cores + 1.5);
        const fiber = yield* Effect.forkChild(checks.run(request(yield* worktree())));
        yield* settle;
        assert.strictEqual(
          (yield* Ref.get(recorder.texts))[0],
          "1 The check waits for a low load. The 1-minute load average is 5.50, and the machine has 4 cores.",
        );
        yield* TestClock.adjust(Duration.seconds(30));
        assert.isUndefined(fiber.pollUnsafe());
        yield* Ref.set(recorder.load, 0);
        yield* TestClock.adjust(Duration.seconds(10));
        assert.isTrue((yield* Fiber.join(fiber)).passed);
        const steps = yield* Ref.get(recorder.steps);
        assert.deepStrictEqual(steps, ["1 low_load - ", "1 check 2 pass"]);
        assert.deepStrictEqual(yield* waitsOf, ["1 low_load", "1 local_check", "1 -"]);
        yield* Ref.set(recorder.load, 0);
      }).pipe(Effect.scoped),
    );

    layered.effect("a stop ends the wait for a low load with the step result stopped", () =>
      Effect.gen(function* () {
        const recorder = yield* Recorder;
        const checks = yield* Checks;
        yield* Ref.set(recorder.load, cores + 1);
        const fiber = yield* Effect.forkChild(checks.run(request(yield* worktree())));
        yield* settle;
        yield* Fiber.interrupt(fiber);
        assert.deepStrictEqual(yield* Ref.get(recorder.steps), ["1 low_load - stopped"]);
      }).pipe(Effect.scoped),
    );

    layered.effect("a long wait for a low load gives the Lead one event", () =>
      Effect.gen(function* () {
        const recorder = yield* Recorder;
        const checks = yield* Checks;
        yield* Ref.set(recorder.load, cores);
        const fiber = yield* Effect.forkChild(checks.run(request(yield* worktree())));
        yield* settle;
        yield* TestClock.adjust(Duration.minutes(31));
        yield* TestClock.adjust(Duration.minutes(31));
        const events = yield* Ref.get(recorder.events);
        assert.strictEqual(events.length, 1);
        assert.include(
          events[0],
          'long wait for a low load of #41 "Add plan model": the .mobius/check waited 30 minutes.',
        );
        assert.include(
          events[0],
          "The 1-minute load average is 4.00, and the machine has 4 cores.",
        );
        yield* Ref.set(recorder.load, 0);
        yield* TestClock.adjust(Duration.seconds(10));
        yield* Fiber.join(fiber);
      }).pipe(Effect.scoped),
    );

    layered.effect("startNow starts a check that waits for a high load at once", () =>
      Effect.gen(function* () {
        const recorder = yield* Recorder;
        const checks = yield* Checks;
        yield* Ref.set(recorder.load, cores + 1);
        const fiber = yield* Effect.forkChild(checks.run(request(yield* worktree())));
        yield* settle;
        const text = yield* checks.startNow(1);
        assert.strictEqual(text, "You started the check of session 1 now.");
        assert.deepStrictEqual(yield* Ref.get(recorder.records), [`${text} owner`]);
        assert.isTrue((yield* Fiber.join(fiber)).passed);
        const texts = yield* Ref.get(recorder.texts);
        assert.include(texts, "1 The Owner started the check at once.");
        assert.deepStrictEqual((yield* Ref.get(recorder.steps))[0], "1 low_load - ");
        yield* Ref.set(recorder.load, 0);
        const refused = yield* checks.startNow(1).pipe(Effect.flip);
        assert.strictEqual(refused._tag, "CheckNotWaiting");
        assert.strictEqual(
          refused._tag === "CheckNotWaiting" ? refused.error : "",
          "The check of session 1 does not wait for a low load.",
        );
        yield* TestClock.adjust(Duration.minutes(2));
      }).pipe(Effect.scoped),
    );

    layered.effect(
      "a check that starts less than the gap after the last start waits for the gap",
      () =>
        Effect.gen(function* () {
          const recorder = yield* Recorder;
          const checks = yield* Checks;
          yield* Ref.set(recorder.load, 0);
          yield* TestClock.adjust(Duration.minutes(2));
          const dir = yield* worktree();
          yield* checks.run(request(dir));
          const second = yield* Effect.forkChild(checks.run(request(dir, { session: 2 })));
          yield* settle;
          yield* TestClock.adjust(Duration.seconds(40));
          assert.isUndefined(second.pollUnsafe());
          yield* TestClock.adjust(Duration.seconds(20));
          assert.isTrue((yield* Fiber.join(second)).passed);
        }).pipe(Effect.scoped),
    );

    layered.effect("the check of a CI fix task starts before the check of another task", () =>
      Effect.gen(function* () {
        const recorder = yield* Recorder;
        const checks = yield* Checks;
        yield* TestClock.adjust(Duration.minutes(2));
        yield* Ref.set(recorder.load, cores + 1);
        yield* Ref.set(recorder.waits, []);
        const dir = yield* worktree();
        const plain = yield* Effect.forkChild(
          checks.run(request(dir, { session: 3, maxChecks: 2 })),
        );
        yield* settle;
        const fix = yield* Effect.forkChild(
          checks.run(request(dir, { session: 4, ciFix: true, maxChecks: 2 })),
        );
        yield* settle;
        yield* Ref.set(recorder.load, 0);
        yield* TestClock.adjust(Duration.seconds(10));
        yield* Fiber.join(fix);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* Fiber.join(plain);
        const started = (yield* waitsOf).filter((wait) => wait.endsWith("local_check"));
        assert.deepStrictEqual(started, ["4 local_check", "3 local_check"]);
      }).pipe(Effect.scoped),
    );

    layered.effect("a session that finds no free check slot waits for one", () =>
      Effect.gen(function* () {
        const recorder = yield* Recorder;
        const checks = yield* Checks;
        yield* TestClock.adjust(Duration.minutes(2));
        yield* Ref.set(recorder.load, cores + 1);
        yield* Ref.set(recorder.waits, []);
        yield* Ref.set(recorder.steps, []);
        const dir = yield* worktree();
        const first = yield* Effect.forkChild(checks.run(request(dir, { session: 5 })));
        yield* settle;
        const second = yield* Effect.forkChild(checks.run(request(dir, { session: 6 })));
        yield* settle;
        assert.include(yield* waitsOf, "6 check_slot");
        assert.notInclude(yield* waitsOf, "6 low_load");
        yield* Ref.set(recorder.load, 0);
        yield* TestClock.adjust(Duration.seconds(10));
        yield* Fiber.join(first);
        yield* TestClock.adjust(Duration.minutes(1));
        yield* Fiber.join(second);
        assert.include(yield* Ref.get(recorder.steps), "6 check_slot - ");
      }).pipe(Effect.scoped),
    );

    layered.effect(
      "with the drain on a session that waits for a slot takes no slot until the drain ends",
      () =>
        Effect.gen(function* () {
          const recorder = yield* Recorder;
          const checks = yield* Checks;
          const slots = yield* Slots;
          yield* TestClock.adjust(Duration.minutes(2));
          yield* Ref.set(recorder.load, cores + 1);
          yield* Ref.set(recorder.modes, []);
          const dir = yield* worktree();
          const first = yield* Effect.forkChild(checks.run(request(dir, { session: 7 })));
          yield* settle;
          const second = yield* Effect.forkChild(checks.run(request(dir, { session: 8 })));
          yield* settle;
          yield* Ref.set(recorder.draining, true);
          yield* slots.wake;
          yield* Ref.set(recorder.load, 0);
          yield* TestClock.adjust(Duration.seconds(10));
          yield* Fiber.join(first);
          yield* settle;
          assert.isUndefined(second.pollUnsafe());
          assert.include(yield* Ref.get(recorder.modes), "8 uncount");
          yield* Ref.set(recorder.draining, false);
          yield* slots.wake;
          yield* settle;
          yield* TestClock.adjust(Duration.minutes(1));
          assert.isTrue((yield* Fiber.join(second)).passed);
          assert.isTrue((yield* Ref.get(recorder.modes)).includes("8 count"));
        }).pipe(Effect.scoped),
    );
  }
});

describe("the scripts", () => {
  const layered = {
    effect: <A, E>(
      name: string,
      body: () => Effect.Effect<
        A,
        E,
        Recorder | Checks | FileSystem.FileSystem | Path.Path | Scope.Scope
      >,
    ) => it.live(name, () => body().pipe(Effect.provide(services))),
  };
  {
    layered.effect(
      "the output has stdout and stderr in the order of the writes, and a failed exit fails",
      () =>
        Effect.gen(function* () {
          const checks = yield* Checks;
          const dir = yield* worktree("echo one\necho two >&2\necho three\nexit 3");
          const answer = yield* checks.run(request(dir));
          assert.deepStrictEqual(answer, {
            passed: false,
            timedOut: false,
            output: "one\ntwo\nthree\n",
          });
        }).pipe(Effect.scoped),
    );

    layered.effect("the script runs with the nice value raised by ten", () =>
      Effect.gen(function* () {
        const checks = yield* Checks;
        const dir = yield* worktree("ps -o ni= -p $$");
        const base = (yield* checks.run(request(dir))).output.trim();
        const raised = os.getPriority() + 10;
        assert.isTrue(Number(base) === raised || (raised > 19 && Number(base) >= 19));
      }).pipe(Effect.scoped),
    );

    layered.effect(
      "a script that does not end in the timeout fails with a line about the timeout",
      () =>
        Effect.gen(function* () {
          const checks = yield* Checks;
          const recorder = yield* Recorder;
          const dir = yield* worktree("echo start\nsleep 30");
          yield* Ref.set(recorder.steps, []);
          const answer = yield* checks.run(request(dir, { timeoutMillis: 500 }));
          assert.isFalse(answer.passed);
          assert.isTrue(answer.timedOut);
          assert.strictEqual(answer.output, "start\n\n.mobius/check did not end in 500ms.\n");
          assert.deepStrictEqual(yield* Ref.get(recorder.steps), ["1 check 2 timeout"]);
        }).pipe(Effect.scoped),
    );

    layered.effect("a process that the script leaves behind does not hold the output open", () =>
      Effect.gen(function* () {
        const checks = yield* Checks;
        const dir = yield* worktree("sleep 300 &\necho done");
        const answer = yield* checks.run(request(dir));
        assert.deepStrictEqual(answer, { passed: true, timedOut: false, output: "done\n" });
      }).pipe(Effect.scoped),
    );

    layered.effect("the end of the request stops a process that the script started", () =>
      Effect.gen(function* () {
        const checks = yield* Checks;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* worktree("sleep 300 &\necho $! > pid\nsleep 300");
        const fiber = yield* Effect.forkChild(checks.run(request(dir)));
        const pidFile = path.join(dir, "pid");
        for (let wait = 0; wait < 100 && !(yield* fs.exists(pidFile)); wait++) {
          yield* Effect.sleep(Duration.millis(50));
        }
        const pid = Number((yield* fs.readFileString(pidFile)).trim());
        yield* Fiber.interrupt(fiber);
        for (let wait = 0; wait < 100 && isAlive(pid); wait++) {
          yield* Effect.sleep(Duration.millis(50));
        }
        assert.isFalse(isAlive(pid));
      }).pipe(Effect.scoped),
    );

    layered.effect("the init script gives its output and its step has no attempt", () =>
      Effect.gen(function* () {
        const checks = yield* Checks;
        const recorder = yield* Recorder;
        const dir = yield* worktree("echo setup", "init");
        yield* Ref.set(recorder.steps, []);
        yield* Ref.set(recorder.texts, []);
        const answer = yield* checks.run(request(dir, { kind: "init", attempt: null }));
        assert.deepStrictEqual(answer, { passed: true, timedOut: false, output: "setup\n" });
        assert.deepStrictEqual(yield* Ref.get(recorder.steps), ["1 init - pass"]);
        assert.strictEqual((yield* Ref.get(recorder.texts))[0], "1 .mobius/init started.");
      }).pipe(Effect.scoped),
    );
  }
});
