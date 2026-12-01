import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { ConfigProvider, Effect, FileSystem, Layer, Path } from "effect";
import { Voice } from "../src/Voice.ts";
import { testDatabase } from "./testDatabase.ts";
import { makeTestServer } from "./testServer.ts";
import { answers, timeout, voiceServices, waitUntil } from "./voiceKit.ts";
import { freeAddress } from "./whisperKit.ts";

const voiceAt = (file: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: "whisper-bin-" });
      const config = ConfigProvider.fromUnknown({
        MOBIUS_DB: file,
        MOBIUS_AGENT_PATH: path.join(bin, "none"),
        MOBIUS_WHISPER_ADDRESS: yield* freeAddress,
        MOBIUS_WHISPER_DRAFT_ADDRESS: yield* freeAddress,
      });
      return Voice.layer.pipe(
        Layer.provide(SqliteClient.layer({ filename: file })),
        Layer.provide(ConfigProvider.layer(config)),
      );
    }),
  );

describe("the stored voice language", () => {
  it.live(
    "stays after a new start on the same database",
    () =>
      Effect.gen(function* () {
        const { file } = yield* testDatabase;
        const { file: other } = yield* testDatabase;
        const empty = yield* Voice.pipe(
          Effect.flatMap((voice) => voice.getLanguage),
          Effect.provide(voiceAt(other)),
        );
        yield* Voice.pipe(
          Effect.flatMap((voice) => voice.setLanguage("de")),
          Effect.provide(voiceAt(file)),
        );

        const restarted = yield* Voice.pipe(
          Effect.flatMap((voice) => voice.getLanguage),
          Effect.provide(voiceAt(file)),
        );

        assert.strictEqual(empty.language, "en");
        assert.strictEqual(restarted.language, "de");
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );
});

describe("the stop of the Bun server", () => {
  it.live(
    "stops both whisper-server processes and removes the PID files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const server = yield* makeTestServer({ whisper: true });
        const { address, draftAddress, dir } = server.whisper;
        yield* waitUntil(
          Effect.all([answers(address), answers(draftAddress)]).pipe(
            Effect.map((all) => all.every(Boolean)),
          ),
        );
        const pidFiles = ["whisper-server.pid", "whisper-server-draft.pid"].map((name) =>
          path.join(dir, name),
        );
        assert.deepStrictEqual(yield* Effect.forEach(pidFiles, (file) => fs.exists(file)), [
          true,
          true,
        ]);

        yield* server.process.kill({ killSignal: "SIGTERM" });
        yield* server.process.exitCode;

        yield* waitUntil(
          Effect.all([answers(address), answers(draftAddress)]).pipe(
            Effect.map((all) => all.every((answered) => !answered)),
          ),
        );
        assert.deepStrictEqual(yield* Effect.forEach(pidFiles, (file) => fs.exists(file)), [
          false,
          false,
        ]);
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );
});
