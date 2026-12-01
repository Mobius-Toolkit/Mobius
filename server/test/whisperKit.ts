import { createServer } from "node:net";
import { Effect, FileSystem, Path, Schema } from "effect";

export class WhisperKitError extends Schema.TaggedError<WhisperKitError>()("WhisperKitError", {
  cause: Schema.Defect(),
}) {}

// A local address "127.0.0.1:<port>" that no program listens on now.
export const freeAddress = Effect.callback<string, WhisperKitError>((resume) => {
  const server = createServer();
  server.once("error", (cause) => resume(Effect.fail(new WhisperKitError({ cause }))));
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    server.close(() =>
      resume(
        typeof address === "object" && address !== null
          ? Effect.succeed(`127.0.0.1:${address.port}`)
          : Effect.fail(new WhisperKitError({ cause: "The server has no address." })),
      ),
    );
  });
});

export const modelNames = ["ggml-large-v3-turbo.bin", "ggml-small.bin", "ggml-silero-v6.2.0.bin"];

// Makes a directory with the program whisper-server of the tests. It gives the path of the program.
export const installFakeWhisper = Effect.fn("installFakeWhisper")(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(directory, { recursive: true });
  const program = path.join(directory, "whisper-server");
  const fake = path.resolve(import.meta.dirname, "fakeWhisper.ts");
  yield* fs.writeFileString(
    program,
    `#!/bin/sh\nexec '${process.execPath}' '${fake}' "$0" "$@"\n`,
    { mode: 0o755 },
  );
  return program;
});

export const putFile = Effect.fn("putFile")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true });
  yield* fs.writeFileString(file, "model");
});
