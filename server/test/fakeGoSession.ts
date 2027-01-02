import { Context, Effect, Layer, Ref } from "effect";
import { GoSession } from "../src/GoSession.ts";

const unused = Effect.die("unused");

export class DrainChanges extends Context.Service<DrainChanges, Ref.Ref<number>>()(
  "test/DrainChanges",
) {
  static readonly layer = Layer.effect(DrainChanges, Ref.make(0));
}

export const fakeGoSession = Layer.effect(
  GoSession,
  Effect.gen(function* () {
    const changes = yield* DrainChanges;
    return GoSession.of({
      pauseSession: () => unused,
      movesOnPause: () => unused,
      pauseRoles: unused,
      pauseShown: () => unused,
      auth: () => unused,
      drainChanged: Ref.update(changes, (count) => count + 1),
      slotStart: () => unused,
      slotInputs: () => unused,
      slotWait: () => unused,
      slotTaken: () => unused,
      publishNode: () => unused,
      openInputs: () => unused,
      leadEvent: () => unused,
      leadEventId: () => unused,
    });
  }),
).pipe(Layer.provideMerge(DrainChanges.layer));
