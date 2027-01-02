import { Config, Context, Effect, FileSystem, Layer, Path, Schema } from "effect";

export class RecurringDirectoryFailed extends Schema.TaggedError<RecurringDirectoryFailed>()(
  "RecurringDirectoryFailed",
  { cause: Schema.Defect() },
) {}

// recurringRules are the rules for each agent of a run of a recurring task. They follow the line with the directory.
const recurringRules = `Rules for each agent of the run:
1. Read NOTES.md in the directory, and use the scripts that exist.
2. When a step repeats from run to run, write a script for it in the directory.
3. Fix a script that failed, and keep NOTES.md true: what each script does, how to run it, and what the last run found.
4. Put no secret into the directory.`;

export class RecurringDirectories extends Context.Service<
  RecurringDirectories,
  {
    // text makes the directory of the recurring task and gives the text with its path and the rules.
    readonly text: (id: number) => Effect.Effect<string, RecurringDirectoryFailed>;
    // remove removes the directories of the recurring tasks. A failed removal goes to the log.
    readonly remove: (ids: ReadonlyArray<number>) => Effect.Effect<void>;
  }
>()("mobius/server/RecurringDirectories") {
  static readonly layer = Layer.effect(
    RecurringDirectories,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databaseFile = yield* Config.String("MOBIUS_DB");
      const directoryOf = (id: number) =>
        path.join(path.dirname(databaseFile), "recurring", String(id));

      const text = Effect.fn("RecurringDirectories.text")(function* (id: number) {
        const directory = directoryOf(id);
        yield* fs
          .makeDirectory(directory, { recursive: true, mode: 0o750 })
          .pipe(Effect.mapError((cause) => new RecurringDirectoryFailed({ cause })));
        return `Directory of the recurring task: ${directory}\n\n${recurringRules}`;
      });

      const remove = Effect.fn("RecurringDirectories.remove")(function* (
        ids: ReadonlyArray<number>,
      ) {
        for (const id of ids) {
          yield* fs
            .remove(directoryOf(id), { recursive: true, force: true })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("remove the directory of a recurring task").pipe(
                  Effect.annotateLogs({ id, error: String(error) }),
                ),
              ),
            );
        }
      });

      return RecurringDirectories.of({ text, remove });
    }),
  );
}
