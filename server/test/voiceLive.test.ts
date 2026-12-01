import { assert, describe, it } from "@effect/vitest";
import { Duration, Effect, FileSystem, Option, Path } from "effect";
import { makeRecordings, wavFile } from "../src/voice/Recordings.ts";
import { type Converter, makeWhisper, type Whisper } from "../src/voice/Whisper.ts";
import {
  answers,
  fileHasLines,
  newConverter,
  timeout,
  voiceServices,
  waitForValue,
  waitUntil,
  wavBytes,
} from "./voiceKit.ts";
import { freeAddress, putFile } from "./whisperKit.ts";

const second = 32000;

const options = {
  idleTimeout: Duration.minutes(10),
  draftTimeout: Duration.seconds(10),
  conversionTimeout: Duration.minutes(15),
  conversionRetention: Duration.hours(1),
};

const redDraft: Converter = {
  transcribe: () => Effect.succeed(""),
  segments: () => Effect.succeed([{ end: 1, text: " red " }]),
};

const silentFinal: Converter = {
  transcribe: () => Effect.succeed(""),
  segments: () => Effect.succeed([]),
};

const ready = (whisper: Whisper) =>
  waitUntil(
    whisper.segments(wavBytes("RIFF"), "en").pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    ),
  );

const finished = (recordings: Effect.Success<ReturnType<typeof makeRecordings>>, id: string) =>
  waitForValue(
    recordings
      .conversion(id)
      .pipe(
        Effect.map((conversion) =>
          conversion.state === "converting" ? Option.none() : Option.some(conversion),
        ),
      ),
  );

describe("recordings with a converter process", () => {
  it.live(
    "waits while the model starts and then gives the text",
    () =>
      Effect.gen(function* () {
        const c = yield* newConverter();
        const fs = yield* FileSystem.FileSystem;
        yield* c.putModel;
        yield* fs.writeFileString(c.program + ".loading", "");
        const recordings = yield* makeRecordings(c.whisper, redDraft, "en", options);
        const id = yield* recordings.create;
        yield* recordings.chunk(id, 0, new Uint8Array(2 * second));
        const conversionId = yield* recordings.finish(id);
        yield* waitUntil(fileHasLines(c.program + ".starts", 1));

        const converting = yield* recordings.conversion(conversionId);
        yield* fs.remove(c.program + ".loading");
        const done = yield* finished(recordings, conversionId);

        assert.strictEqual(converting.state, "converting");
        assert.deepStrictEqual([done.state, done.text], ["done", `${44 + 2 * second} bytes`]);
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "keeps an invented last segment out of the live text",
    () =>
      Effect.gen(function* () {
        const c = yield* newConverter();
        const fs = yield* FileSystem.FileSystem;
        yield* c.putModel;
        yield* fs.writeFileString(c.program + ".text", "Plant red roses.\nThanks for watching!\n");
        yield* ready(c.whisper);
        const recordings = yield* makeRecordings(silentFinal, c.whisper, "en", options);
        const id = yield* recordings.create;

        const first = yield* recordings.chunk(id, 0, new Uint8Array(3 * second));
        const next = yield* recordings.chunk(id, 1, new Uint8Array(3 * second));

        assert.deepStrictEqual(first, { committed: "", draft: "Plant red roses." });
        assert.deepStrictEqual(next, { committed: "Plant red roses.", draft: "" });
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );

  it.live(
    "gives the draft converter its own PID file and stops both processes",
    () =>
      Effect.gen(function* () {
        const c = yield* newConverter();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* c.putModel;
        yield* putFile(path.join(c.dir, "ggml-small.bin"));
        const draftAddress = yield* freeAddress;
        const draft = yield* makeWhisper({
          ...c.options,
          modelName: "ggml-small.bin",
          address: draftAddress,
          pidName: "whisper-server-draft.pid",
          removesVadParts: false,
        });
        yield* c.whisper.start;
        yield* draft.start;
        yield* ready(c.whisper);
        const segments = yield* waitForValue(
          draft.segments(wavFile(new Uint8Array(second)), "en").pipe(Effect.option),
        );

        const finalPid = yield* fs.readFileString(path.join(c.dir, "whisper-server.pid"));
        const draftPid = yield* fs.readFileString(path.join(c.dir, "whisper-server-draft.pid"));
        const starts = yield* fs.readFileString(c.program + ".starts");
        assert.deepStrictEqual(
          segments.map((segment) => segment.end),
          [1],
        );
        assert.notStrictEqual(finalPid, draftPid);
        assert.isTrue(
          starts.includes("ggml-small.bin") && starts.includes("ggml-large-v3-turbo.bin"),
        );

        yield* c.whisper.stop;
        yield* draft.stop;

        for (const address of [c.options.address, draftAddress]) {
          yield* waitUntil(answers(address).pipe(Effect.map((answered) => !answered)));
        }
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );
});

describe("a conversion with a converter that is not ready", () => {
  const cases = [
    {
      name: "no whisper-server",
      message: "Install whisper.cpp: brew install whisper-cpp",
      prepare: () => newConverter({ installed: false, finishTimeout: Duration.millis(100) }),
    },
    {
      name: "the model downloads",
      message: "The speech model is still downloading",
      prepare: () =>
        Effect.gen(function* () {
          const c = yield* newConverter({ finishTimeout: Duration.millis(100) });
          yield* c.model.hold;
          return c;
        }),
    },
    {
      name: "the process is not ready",
      message: "The speech model is still starting",
      prepare: () =>
        Effect.gen(function* () {
          const c = yield* newConverter({ finishTimeout: Duration.millis(100) });
          const fs = yield* FileSystem.FileSystem;
          yield* c.putModel;
          yield* fs.writeFileString(c.program + ".loading", "");
          return c;
        }),
    },
  ];
  for (const test of cases) {
    it.live(
      `fails with the reason when ${test.name}`,
      () =>
        Effect.gen(function* () {
          const c = yield* test.prepare();
          const recordings = yield* makeRecordings(c.whisper, redDraft, "en", options);

          const id = yield* recordings.transcribe(wavBytes("RIFF"), "en");
          const done = yield* finished(recordings, id);

          assert.deepStrictEqual(done, { id, state: "failed", text: "", error: test.message });
        }).pipe(Effect.provide(voiceServices)),
      timeout,
    );
  }

  it.live(
    "fails with the error of whisper-server",
    () =>
      Effect.gen(function* () {
        const c = yield* newConverter();
        yield* c.putModel;
        yield* ready(c.whisper);
        const recordings = yield* makeRecordings(c.whisper, redDraft, "en", options);

        const id = yield* recordings.transcribe(wavBytes("not a WAV file"), "en");
        const done = yield* finished(recordings, id);

        assert.deepStrictEqual(done, {
          id,
          state: "failed",
          text: "",
          error: "whisper-server: 400 Bad Request",
        });
      }).pipe(Effect.provide(voiceServices)),
    timeout,
  );
});
