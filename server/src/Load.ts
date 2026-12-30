import { Config, Context, Effect, Layer, Option } from "effect";
import os from "node:os";

export class Load extends Context.Service<
  Load,
  {
    // average gives the 1-minute load average of the machine.
    readonly average: Effect.Effect<number>;
    readonly cores: number;
  }
>()("mobius/server/Load") {
  // MOBIUS_LOAD_AVERAGE fixes the load average, for a test of the programs that run checks.
  static readonly layer = Layer.effect(
    Load,
    Effect.gen(function* () {
      const fixed = yield* Config.option(Config.Number("MOBIUS_LOAD_AVERAGE"));
      return Load.of({
        average: Effect.sync(() => Option.getOrElse(fixed, () => os.loadavg()[0] ?? 0)),
        cores: os.availableParallelism(),
      });
    }),
  );
}
