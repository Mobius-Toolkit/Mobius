import { BunServices } from "@effect/platform-bun";
import { assert, describe, it, layer } from "@effect/vitest";
import {
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Ref,
} from "effect";
import { AcpRunner } from "../src/AcpRunner.ts";
import { SessionFailed } from "../src/api/Sessions.ts";
import { HarnessChoices } from "../src/HarnessChoices.ts";
import { agentServer, workDirectory } from "./sessionKit.ts";
import { TestServer } from "./testServer.ts";

const unused = Effect.die("unused");

type Probe = typeof AcpRunner.Service.probe;

// A runner whose probe is the effect that the test sets in the Ref. Each call of the probe adds its Harness to calls.
const runner = (probe: Ref.Ref<Probe>, calls: Ref.Ref<ReadonlyArray<string>>) =>
  Layer.succeed(
    AcpRunner,
    AcpRunner.of({
      start: () => unused,
      configure: () => unused,
      prompt: () => unused,
      steer: () => unused,
      cancel: () => unused,
      access: () => unused,
      probe: (request) =>
        Ref.update(calls, (all) => [...all, request.harness]).pipe(
          Effect.andThen(Ref.get(probe)),
          Effect.flatMap((run) => run(request)),
        ),
      sessionInfo: () => unused,
      updates: () => unused,
      move: () => unused,
      events: () => unused,
      close: () => unused,
      alive: () => unused,
    }),
  );

const choices = [
  { model: "sonnet", efforts: ["low", "medium"] },
  { model: "opus", efforts: ["low", "high", "max"] },
];

// The PATH of the agents has the programs of claude-code and codex only.
const withService = Effect.fn("withService")(function* (probe: Probe) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bin = yield* fs.makeTempDirectoryScoped();
  for (const program of ["claude-agent-acp", "codex-acp"]) {
    yield* fs.writeFileString(path.join(bin, program), "#!/bin/sh\n", { mode: 0o755 });
  }
  const probeRef = yield* Ref.make(probe);
  const calls = yield* Ref.make<ReadonlyArray<string>>([]);
  const context = yield* Layer.build(
    HarnessChoices.layer.pipe(
      Layer.provide(runner(probeRef, calls)),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ MOBIUS_AGENT_PATH: bin }))),
      Layer.provide(BunServices.layer),
    ),
  );
  return { service: Context.get(context, HarnessChoices), probeRef, calls };
});

describe("the models of the Harnesses", () => {
  it.effect("are read for each Harness on the PATH, in the order of the Harnesses", () =>
    Effect.gen(function* () {
      const { service, calls } = yield* withService(() => Effect.succeed(choices));
      const listed = yield* service.list;
      assert.deepStrictEqual(
        listed.map((choice) => [choice.harness, choice.error, choice.models.length]),
        [
          ["claude-code", "", 2],
          ["codex", "", 2],
        ],
      );
      assert.deepStrictEqual(listed[0]?.models, choices);
      assert.deepStrictEqual((yield* Ref.get(calls)).toSorted(), ["claude-code", "codex"]);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("keep a successful read until the next start", () =>
    Effect.gen(function* () {
      const { service, calls } = yield* withService(() => Effect.succeed(choices));
      yield* service.list;
      yield* service.list;
      assert.strictEqual((yield* Ref.get(calls)).length, 2);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect(
    "read the Harnesses at the same time and start no second read for a waiting request",
    () =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const running = yield* Ref.make(0);
        const { service, calls } = yield* withService(() =>
          Ref.updateAndGet(running, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 2 ? Deferred.succeed(started, undefined) : Effect.void,
            ),
            Effect.andThen(Deferred.await(release)),
            Effect.as(choices),
          ),
        );
        yield* service.start;
        yield* Deferred.await(started);
        const waiting = yield* Effect.forkChild(service.list);
        yield* Deferred.succeed(release, undefined);
        const listed = yield* Fiber.join(waiting);
        assert.strictEqual(listed.length, 2);
        assert.strictEqual((yield* Ref.get(calls)).length, 2);
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("give the error of a failed read one time, and the next request reads again", () =>
    Effect.gen(function* () {
      const { service, probeRef, calls } = yield* withService(() =>
        Effect.fail(new SessionFailed({ error: "claude-agent-acp gave no model option" })),
      );
      const first = yield* service.list;
      assert.deepStrictEqual(
        first.map((choice) => [choice.error, choice.models.length]),
        [
          ["claude-agent-acp gave no model option", 0],
          ["claude-agent-acp gave no model option", 0],
        ],
      );
      yield* Ref.set(probeRef, () => Effect.succeed(choices));
      const second = yield* service.list;
      assert.deepStrictEqual(
        second.map((choice) => choice.error),
        ["", ""],
      );
      assert.strictEqual((yield* Ref.get(calls)).length, 4);
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect(
    "refuse an effort only after a successful read that has the model and not the effort",
    () =>
      Effect.gen(function* () {
        const { service } = yield* withService(() => Effect.succeed(choices));
        const check = (model: string, effort: string) =>
          service.refusesEffort({ harness: "claude-code", model, effort });
        assert.isFalse(yield* check("sonnet", "high"));
        yield* service.list;
        assert.isTrue(yield* check("sonnet", "high"));
        assert.isFalse(yield* check("sonnet", "medium"));
        assert.isFalse(yield* check("sonnet", ""));
        assert.isFalse(yield* check("other", "high"));
        assert.isFalse(
          yield* service.refusesEffort({ harness: "devin", model: "sonnet", effort: "high" }),
        );
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuse no effort after a failed read", () =>
    Effect.gen(function* () {
      const { service } = yield* withService(() => Effect.fail(new SessionFailed({ error: "x" })));
      yield* service.list;
      assert.isFalse(
        yield* service.refusesEffort({ harness: "claude-code", model: "sonnet", effort: "high" }),
      );
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});

layer(agentServer(), { excludeTestServices: true })(
  "the Harness routes of the Bun process",
  (wired) => {
    wired.effect("GET /api/harnesses gives the models of the fake agent of each Harness", () =>
      Effect.gen(function* () {
        yield* workDirectory;
        const server = yield* TestServer;
        const response = yield* server.client.get("/api/harnesses");
        const body = yield* response.json;
        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(body, {
          data: ["claude-code", "antigravity", "devin", "dsh", "codex"].map((harness) => ({
            harness,
            error: "",
            models: [
              { model: "default", efforts: ["low", "high"] },
              { model: "sonnet", efforts: ["low", "high"] },
            ],
          })),
        });
      }),
    );
  },
);
