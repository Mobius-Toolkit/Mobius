import { dlopen, FFIType } from "bun:ffi";
import { closeSync, openSync } from "node:fs";
import { Config, Context, Duration, Effect, Layer, Path, Schedule, Schema } from "effect";

export class GitLockError extends Schema.TaggedError<GitLockError>()("GitLockError", {
  cause: Schema.Defect(),
}) {}

const exclusive = 2;
const nonBlocking = 4;
const pollInterval = Duration.millis(20);

// The Go host takes the same flock on <data_dir>/git.lock around its git commands that write a bare clone. Two git
// commands that write the refs of a clone at the same time can fail on a ref lock. The kernel releases the lock when
// the descriptor closes, also when the process ends.
export class GitLock extends Context.Service<
  GitLock,
  {
    readonly withLock: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | GitLockError, R>;
  }
>()("mobius/server/GitLock") {
  static readonly layer = Layer.effect(
    GitLock,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const database = yield* Config.String("MOBIUS_DB");
      const file = path.join(path.dirname(database), "git.lock");
      const libc = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
        flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      });

      const open = Effect.try({
        try: () => openSync(file, "a"),
        catch: (cause) => new GitLockError({ cause }),
      });

      const lock = (descriptor: number) =>
        Effect.sync(() => libc.symbols.flock(descriptor, exclusive | nonBlocking) === 0).pipe(
          Effect.repeat({ schedule: Schedule.spaced(pollInterval), until: (locked) => locked }),
        );

      const withLock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          open,
          (descriptor) => lock(descriptor).pipe(Effect.andThen(effect)),
          (descriptor) => Effect.sync(() => closeSync(descriptor)),
        );

      return GitLock.of({ withLock });
    }),
  );
}
