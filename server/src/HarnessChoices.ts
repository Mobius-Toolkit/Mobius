import { Config, Context, Deferred, Effect, Layer, Option } from "effect";
import { FileSystem } from "effect/FileSystem";
import { Path } from "effect/Path";
import { AcpRunner } from "./AcpRunner.ts";
import { program, findProgram } from "./acp/Command.ts";
import { Harness } from "./api/Sessions.ts";
import type { EffortCheck, HarnessChoices as Choices } from "./api/Harnesses.ts";

const startTimeout = 5 * 60 * 1000;

// choice is set before done completes, and then it is final. seen tells that a request gave the error of this ended
// read. The next request reads the Harness again.
interface Read {
  readonly done: Deferred.Deferred<typeof Choices.Type>;
  choice: typeof Choices.Type | undefined;
  seen: boolean;
}

export class HarnessChoices extends Context.Service<
  HarnessChoices,
  {
    // start starts a read of the models of each Harness whose program is on the PATH of the agents. The reads run at the
    // same time, and start returns before they end.
    readonly start: Effect.Effect<void>;
    // list gives the models and the effort levels of each Harness whose program is on the PATH of the agents, in the
    // order of the Harnesses. It reads the Harnesses at the same time and keeps a successful read until the next start
    // of the server. A failed read gives its error one time, and the next request reads it again.
    readonly list: Effect.Effect<ReadonlyArray<typeof Choices.Type>>;
    // refusesEffort starts no read and waits for none. It tells whether the read of the Harness of check ended with
    // success, has the model of check, and gives no such effort for it.
    readonly refusesEffort: (check: typeof EffortCheck.Type) => Effect.Effect<boolean>;
  }
>()("mobius/server/HarnessChoices") {
  static readonly layer = Layer.effect(
    HarnessChoices,
    Effect.gen(function* () {
      const runner = yield* AcpRunner;
      const fs = yield* FileSystem;
      const agentPath = yield* Config.String("MOBIUS_AGENT_PATH");
      const services = yield* Effect.context<FileSystem | Path>();
      const reads = new Map<string, Read>();

      const readHarness = Effect.fn("HarnessChoices.readHarness")(function* (
        harness: typeof Harness.Type,
      ) {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const directory = yield* fs.makeTempDirectoryScoped({ prefix: "mobius-harness-" });
            const models = yield* runner.probe({
              harness,
              cwd: directory,
              dataDir: directory,
              startTimeout,
            });
            return { harness: String(harness), models, error: "" };
          }),
        ).pipe(
          Effect.catchTags({
            SessionFailed: (error) =>
              Effect.succeed({ harness: String(harness), models: [], error: error.error }),
            PlatformError: (error) =>
              Effect.succeed({ harness: String(harness), models: [], error: error.message }),
          }),
        );
      });

      // choose gives the read of harness. It starts a read when there is none or when a request already gave the error
      // of the last failed read. It gives the last read while it runs, when it succeeded, or when its error is not
      // given yet.
      const choose = Effect.fn("HarnessChoices.choose")(function* (harness: typeof Harness.Type) {
        const last = reads.get(harness);
        if (last !== undefined) {
          if (last.choice === undefined) {
            return last;
          }
          if (last.choice.error === "" || !last.seen) {
            last.seen = true;
            return last;
          }
        }
        const read: Read = {
          done: Deferred.makeUnsafe<typeof Choices.Type>(),
          choice: undefined,
          seen: false,
        };
        reads.set(harness, read);
        yield* Effect.forkDetach(
          readHarness(harness).pipe(
            Effect.flatMap((choice) => {
              read.choice = choice;
              return Deferred.succeed(read.done, choice);
            }),
          ),
        );
        return read;
      });

      const present = Effect.fn("HarnessChoices.present")(function* () {
        const found: Array<typeof Harness.Type> = [];
        for (const harness of Harness.literals) {
          const file = yield* findProgram(program(harness), agentPath).pipe(
            Effect.provide(services),
          );
          if (Option.isSome(file)) {
            found.push(harness);
          }
        }
        return found;
      });

      const start = Effect.gen(function* () {
        yield* Effect.forEach(yield* present(), choose, { discard: true });
      });

      const list = Effect.gen(function* () {
        const started = yield* Effect.forEach(yield* present(), choose);
        return yield* Effect.forEach(started, (read) =>
          Deferred.await(read.done).pipe(
            Effect.tap((choice) =>
              Effect.sync(() => (read.seen = read.seen || choice.error !== "")),
            ),
          ),
        );
      });

      const refusesEffort = (check: typeof EffortCheck.Type) =>
        Effect.sync(() => {
          const choice = reads.get(check.harness)?.choice;
          return (
            check.effort !== "" &&
            choice !== undefined &&
            choice.error === "" &&
            choice.models.some(
              (model) => model.model === check.model && !model.efforts.includes(check.effort),
            )
          );
        });

      return HarnessChoices.of({ start, list, refusesEffort });
    }),
  );
}
