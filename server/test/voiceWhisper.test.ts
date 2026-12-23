import { BunHttpServer } from "@effect/platform-bun";
import { assert, describe, it } from "@effect/vitest";
import { Duration, Effect, Exit, FileSystem, Option, Path } from "effect";
import { HttpServerResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { makeWhisper, unavailableText, type Whisper } from "../src/voice/Whisper.ts";
import {
  answers,
  fileHasLines,
  newConverter,
  readLines,
  timeout,
  voiceServices,
  waitUntil,
  wavBytes,
} from "./voiceKit.ts";
import { freeAddress, putFile } from "./whisperKit.ts";

const riff = wavBytes("RIFF");

const briefly = (whisper: Whisper) => whisper.segments(riff, "en").pipe(Effect.flip);

const ready = (whisper: Whisper) =>
  waitUntil(
    whisper.segments(riff, "en").pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    ),
  );

const readyConverter = Effect.gen(function* () {
  const converter = yield* newConverter();
  yield* converter.putModel;
  yield* ready(converter.whisper);
  return converter;
});

const gone = (address: string) =>
  waitUntil(answers(address).pipe(Effect.map((answered) => !answered)));

describe("the final converter", () => {
  it.live(
    "without whisper-server tells to install it",
    () =>
      Effect.gen(function* () {
        const c = yield* newConverter({ installed: false });

        const error = yield* c.whisper.transcribe(riff, "en").pipe(Effect.flip);

        assert.deepStrictEqual(
          [error._tag === "Unavailable" && error.reason, yield* c.model.downloads],
          ["NotInstalled", 0],
        );
        assert.strictEqual(
          unavailableText("NotInstalled"),
          "Install whisper.cpp: brew install whisper-cpp",
        );
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "tells that the model downloads and then starts the process",
    () =>
      Effect.gen(function* () {
        const c = yield* newConverter();
        yield* c.model.hold;

        const first = yield* briefly(c.whisper);
        const second = yield* briefly(c.whisper);
        yield* c.model.release;
        const text = yield* c.whisper.transcribe(wavBytes("RIFF 12345"), "en");

        assert.deepStrictEqual(
          [first, second].map((error) => error._tag === "Unavailable" && error.reason),
          ["Downloading", "Downloading"],
        );
        assert.strictEqual(unavailableText("Downloading"), "The speech model is still downloading");
        assert.strictEqual(text, "10 bytes");
        assert.strictEqual(
          yield* c.model.downloads,
          1,
          `model requests: ${yield* c.model.requests}`,
        );
        assert.strictEqual(yield* c.vad.downloads, 1, `vad requests: ${yield* c.vad.requests}`);
        const fs = yield* FileSystem.FileSystem;
        assert.strictEqual(
          yield* fs.readFileString(c.program + ".starts"),
          c.startLine(c.modelFile, c.options.address),
        );
        assert.strictEqual(yield* fs.readFileString(c.vadFile), "model");
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "downloads the VAD model when only it is missing and then starts the process",
    () =>
      Effect.gen(function* () {
        const c = yield* newConverter();
        yield* putFile(c.modelFile);
        yield* c.vad.hold;

        const error = yield* briefly(c.whisper);
        yield* c.vad.release;
        yield* ready(c.whisper);

        assert.deepStrictEqual(error._tag === "Unavailable" && error.reason, "Downloading");
        assert.deepStrictEqual([yield* c.model.downloads, yield* c.vad.downloads], [0, 1]);
        const fs = yield* FileSystem.FileSystem;
        assert.strictEqual(yield* fs.readFileString(c.vadFile), "model");
        assert.isTrue(yield* fileHasLines(c.program + ".starts", 1));
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "shares the directory with the draft converter, and both start",
    () =>
      Effect.gen(function* () {
        const c = yield* newConverter();
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const draftAddress = yield* freeAddress;
        const draft = yield* makeWhisper({
          ...c.options,
          modelName: "ggml-small.bin",
          modelUrl: `${c.model.url}draft`,
          address: draftAddress,
          pidName: "whisper-server-draft.pid",
          removesVadParts: false,
        });
        yield* c.vad.hold;
        yield* briefly(c.whisper);
        yield* briefly(draft);
        yield* waitUntil(c.vad.downloads.pipe(Effect.map((downloads) => downloads === 2)));

        yield* c.vad.release;

        yield* ready(c.whisper);
        yield* ready(draft);
        assert.strictEqual(yield* fs.readFileString(c.vadFile), "model");
        const parts = (yield* fs.readDirectory(c.dir)).filter((name) => name.endsWith(".part"));
        assert.deepStrictEqual(parts, []);
        const starts = (yield* readLines(c.program + ".starts")).map((line) => `${line}\n`);
        assert.isTrue(starts.includes(c.startLine(c.modelFile, c.options.address)));
        assert.isTrue(
          starts.includes(c.startLine(path.join(c.dir, "ggml-small.bin"), draftAddress)),
        );
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "stops a process of an earlier program and starts one with the new arguments on start",
    () =>
      Effect.gen(function* () {
        const c = yield* readyConverter;
        const next = yield* makeWhisper(c.options);

        yield* next.start;

        yield* waitUntil(fileHasLines(c.program + ".starts", 2));
        yield* ready(next);
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "removes on start the temporary files of stopped downloads and keeps those of the draft model",
    () =>
      Effect.gen(function* () {
        const c = yield* newConverter();
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const stale = [
          "ggml-large-v3-turbo.bin.part",
          "ggml-large-v3-turbo.bin.123.part",
          "ggml-silero-v6.2.0.bin.part",
          "ggml-silero-v6.2.0.bin.456.part",
        ];
        const draftPart = path.join(c.dir, "ggml-small.bin.789.part");
        for (const name of stale) {
          yield* putFile(path.join(c.dir, name));
        }
        yield* putFile(draftPart);

        yield* c.whisper.start;

        yield* ready(c.whisper);
        for (const name of stale) {
          assert.isFalse(yield* fs.exists(path.join(c.dir, name)), name);
        }
        assert.isTrue(yield* fs.exists(draftPart));
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "tells that it is starting while the process loads the model",
    () =>
      Effect.gen(function* () {
        const c = yield* newConverter();
        const fs = yield* FileSystem.FileSystem;
        yield* c.putModel;
        yield* fs.writeFileString(c.program + ".loading", "");

        const error = yield* waitUntil(
          Effect.gen(function* () {
            const failure = yield* briefly(c.whisper);
            return (
              failure._tag === "Unavailable" &&
              failure.reason === "Starting" &&
              (yield* fileHasLines(c.program + ".starts", 1))
            );
          }),
        );
        yield* fs.remove(c.program + ".loading");
        yield* ready(c.whisper);

        assert.isTrue(error);
        assert.strictEqual(unavailableText("Starting"), "The speech model is still starting");
        assert.isTrue(yield* fileHasLines(c.program + ".starts", 1));
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "uses a process that answers on health and starts no second process",
    () =>
      Effect.gen(function* () {
        const c = yield* newConverter();
        const fs = yield* FileSystem.FileSystem;
        const [hostname = "", port = ""] = c.options.address.split(":");
        const server = yield* BunHttpServer.make({ hostname, port: Number(port) });
        yield* server.serve(
          Effect.succeed(HttpServerResponse.jsonUnsafe({ text: " from the old process" })),
        );

        const text = yield* c.whisper.transcribe(riff, "en");

        assert.strictEqual(text, "from the old process");
        assert.isFalse(yield* fs.exists(c.program + ".starts"));
        assert.strictEqual(yield* c.model.downloads, 0);
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "leaves no model file after a stopped download",
    () =>
      Effect.gen(function* () {
        const c = yield* newConverter();
        const fs = yield* FileSystem.FileSystem;
        yield* c.model.setBroken(true);

        const first = yield* briefly(c.whisper);
        yield* waitUntil(
          Effect.gen(function* () {
            yield* briefly(c.whisper);
            return (yield* c.model.downloads) >= 2;
          }),
        );
        yield* waitUntil(c.whisper.isDownloading.pipe(Effect.map((downloading) => !downloading)));

        assert.deepStrictEqual(first._tag === "Unavailable" && first.reason, "Downloading");
        assert.isFalse(yield* fs.exists(c.modelFile));
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "ends a download that gets no bytes and starts it again at the next request",
    () =>
      Effect.gen(function* () {
        const c = yield* newConverter({ stallTimeout: Duration.millis(100) });
        const fs = yield* FileSystem.FileSystem;
        yield* c.model.setStalled(true);

        const first = yield* briefly(c.whisper);
        yield* waitUntil(
          Effect.gen(function* () {
            yield* briefly(c.whisper);
            return (yield* c.model.downloads) >= 2;
          }),
        );
        yield* waitUntil(c.whisper.isDownloading.pipe(Effect.map((downloading) => !downloading)));

        assert.deepStrictEqual(first._tag === "Unavailable" && first.reason, "Downloading");
        assert.isFalse(yield* fs.exists(c.modelFile));
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "stops the process that the converter started",
    () =>
      Effect.gen(function* () {
        const c = yield* readyConverter;

        yield* c.whisper.stop;

        yield* gone(c.options.address);
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "stops a process that an earlier converter started",
    () =>
      Effect.gen(function* () {
        const c = yield* readyConverter;
        const next = yield* makeWhisper(c.options);
        yield* next.transcribe(riff, "en");

        yield* next.stop;

        yield* gone(c.options.address);
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "kills no process that only has the PID of an ended converter",
    () =>
      Effect.gen(function* () {
        const c = yield* newConverter();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const other = yield* spawner.spawn(ChildProcess.make("sleep", ["60"]));
        yield* fs.makeDirectory(c.dir, { recursive: true });
        const pidFile = path.join(c.dir, "whisper-server.pid");
        yield* fs.writeFileString(pidFile, String(other.pid));

        yield* c.whisper.stop;

        assert.isTrue(yield* other.isRunning);
        assert.isFalse(yield* fs.exists(pidFile));
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "gives an error of whisper-server that is no unavailable error",
    () =>
      Effect.gen(function* () {
        const c = yield* readyConverter;

        const error = yield* c.whisper
          .transcribe(wavBytes("not a WAV file"), "en")
          .pipe(Effect.flip);

        assert.strictEqual(error._tag, "WhisperFailed");
        assert.isTrue(error._tag === "WhisperFailed" && error.error.includes("whisper-server"));
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "removes the invented lines at the end of the text and keeps the other text",
    () =>
      Effect.gen(function* () {
        const c = yield* readyConverter;
        const fs = yield* FileSystem.FileSystem;
        const cases: ReadonlyArray<readonly [string, string, string]> = [
          ["a line at the end", "Open the file.\nThank you.\n", "Open the file."],
          ["only an invented line", " Thank you.\n", ""],
          ["a marker", "[BLANK_AUDIO]\n", ""],
          ["a credit", "Titulky vytvořil JohnyX\n", ""],
          [
            "a credit of other case",
            "Open the file.\nSUBTITLES BY the community\n",
            "Open the file.",
          ],
          [
            "two invented lines",
            "Open the file.\nThank you.\nThanks for watching!\n",
            "Open the file.",
          ],
          [
            "an invented line in a sentence",
            "Thank you. Now open the file.\n",
            "Thank you. Now open the file.",
          ],
          [
            "an invented line not at the end",
            "Thank you.\nOpen the file.\n",
            "Thank you.\nOpen the file.",
          ],
        ];
        for (const [name, text, want] of cases) {
          yield* fs.writeFileString(c.program + ".text", text);

          const got = yield* c.whisper.transcribe(riff, "en").pipe(Effect.exit);

          assert.deepStrictEqual(
            Exit.isSuccess(got) ? Option.some(got.value) : Option.none(),
            Option.some(want),
            name,
          );
        }
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );
});
