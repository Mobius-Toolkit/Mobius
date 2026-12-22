import { FileSystem, Path } from "effect";
import { Effect } from "effect";

export const harnessPrograms = ["claude-agent-acp", "agy_acp_server", "devin", "dsh", "codex-acp"];

// Makes the Harness commands in directory run the fake agent of the tests.
export const installFakeAgents = Effect.fn("installFakeAgents")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(directory, { recursive: true });
  const fake = path.resolve(import.meta.dirname, "fakeAgent.ts");
  yield* Effect.forEach(
    harnessPrograms,
    (program) =>
      fs.writeFileString(
        path.join(directory, program),
        `#!/bin/sh\nexec '${process.execPath}' '${fake}' "$@"\n`,
        { mode: 0o755 },
      ),
    { discard: true },
  );
});
