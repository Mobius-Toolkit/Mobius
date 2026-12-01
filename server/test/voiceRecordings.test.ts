import { assert, describe, it } from "@effect/vitest";
import { Deferred, Duration, Effect, Fiber, Queue, Ref } from "effect";
import { TestClock } from "effect/testing";
import { makeRecordings, wavFile } from "../src/voice/Recordings.ts";
import { type Converter, type Segment, WhisperFailed } from "../src/voice/Whisper.ts";

const second = 32000;

const options = {
  idleTimeout: Duration.minutes(10),
  draftTimeout: Duration.seconds(10),
  conversionTimeout: Duration.minutes(15),
  conversionRetention: Duration.hours(1),
};

const segment = (end: number, text: string): Segment => ({ end, text: ` ${text} ` });

const audio = (seconds: number) => new Uint8Array(seconds * second);

// A draft converter that gives the segments of the next run of its script for each request, and the last segments
// after the script ends. It keeps the size of the WAV file of each request. While gate is set, a run waits for it.
const makeDraft = (script: ReadonlyArray<ReadonlyArray<Segment>>) =>
  Effect.gen(function* () {
    const sizes = yield* Ref.make<ReadonlyArray<number>>([]);
    const started = yield* Queue.unbounded<void>();
    const gate = yield* Ref.make<Deferred.Deferred<void> | undefined>(undefined);
    const converter: Converter = {
      transcribe: () => Effect.succeed(""),
      segments: (wav) =>
        Effect.gen(function* () {
          const run = (yield* Ref.updateAndGet(sizes, (all) => [...all, wav.length])).length;
          yield* Queue.offer(started, undefined);
          const held = yield* Ref.get(gate);
          if (held !== undefined) {
            yield* Deferred.await(held);
          }
          return script[Math.min(run, script.length) - 1] ?? [];
        }),
    };
    return { converter, sizes, started, gate };
  });

const makeFinal = (transcribe: Converter["transcribe"]): Converter => ({
  transcribe,
  segments: () => Effect.succeed([]),
});

const bytesFinal = makeFinal((wav) => Effect.succeed(` ${wav.length} bytes `));

const recordingsOf = (draft: Converter, final: Converter = bytesFinal) =>
  makeRecordings(final, draft, "en", options);

const waitConversion = (recordings: Effect.Success<ReturnType<typeof recordingsOf>>, id: string) =>
  Effect.gen(function* () {
    while (true) {
      const conversion = yield* recordings.conversion(id);
      if (conversion.state !== "converting") {
        return conversion;
      }
      yield* Effect.yieldNow;
    }
  });

describe("the live text of a recording", () => {
  it.effect(
    "keeps committed what two runs give in the same way and shows the newest text as the draft",
    () =>
      Effect.gen(function* () {
        const draft = yield* makeDraft([
          [segment(1, "Plant"), segment(2, "red")],
          [segment(1, "Plant"), segment(2, "red"), segment(3, "roses")],
          [segment(1, "roses"), segment(2, "now")],
        ]);
        const recordings = yield* recordingsOf(draft.converter);
        const id = yield* recordings.create;

        const first = yield* recordings.chunk(id, 0, audio(3));
        const next = yield* recordings.chunk(id, 1, audio(3));
        const third = yield* recordings.chunk(id, 2, audio(3));

        assert.deepStrictEqual(first, { committed: "", draft: "Plant red" });
        assert.deepStrictEqual(next, { committed: "Plant red", draft: "roses" });
        assert.deepStrictEqual(third, { committed: "Plant red roses", draft: "now" });
        // The third run gets the audio after the end of "red" (2 s): 3 s + 3 s + 3 s of audio, without the first 2 s.
        assert.deepStrictEqual(yield* Ref.get(draft.sizes), [
          44 + 3 * second,
          44 + 6 * second,
          44 + 7 * second,
        ]);
      }),
  );

  it.effect(
    "commits the first segment of the newest run when the window is longer than 15 seconds",
    () =>
      Effect.gen(function* () {
        const draft = yield* makeDraft([
          [segment(4, "one"), segment(8, "two")],
          [segment(5, "alpha"), segment(10, "beta"), segment(16, "gamma")],
          [segment(6, "beta"), segment(12, "gamma")],
        ]);
        const recordings = yield* recordingsOf(draft.converter);
        const id = yield* recordings.create;

        yield* recordings.chunk(id, 0, audio(8));
        const next = yield* recordings.chunk(id, 1, audio(8));
        yield* recordings.chunk(id, 2, audio(1));

        assert.deepStrictEqual(next, { committed: "alpha", draft: "beta gamma" });
        assert.deepStrictEqual(yield* Ref.get(draft.sizes), [
          44 + 8 * second,
          44 + 16 * second,
          44 + 12 * second,
        ]);
      }),
  );

  it.effect("never lets a window with no text grow above 15 seconds", () =>
    Effect.gen(function* () {
      const draft = yield* makeDraft([[]]);
      const recordings = yield* recordingsOf(draft.converter);
      const id = yield* recordings.create;

      for (let sequence = 0; sequence < 9; sequence++) {
        yield* recordings.chunk(id, sequence, audio(2));
      }

      assert.deepStrictEqual(
        yield* Ref.get(draft.sizes),
        [2, 4, 6, 8, 10, 12, 14, 15, 15].map((seconds) => 44 + seconds * second),
      );
    }),
  );

  it.effect("starts no second run for a chunk while a draft run goes on", () =>
    Effect.gen(function* () {
      const draft = yield* makeDraft([
        [segment(1, "red")],
        [segment(1, "red"), segment(2, "roses")],
      ]);
      const release = yield* Deferred.make<void>();
      yield* Ref.set(draft.gate, release);
      const recordings = yield* recordingsOf(draft.converter);
      const id = yield* recordings.create;
      const running = yield* Effect.forkChild(recordings.chunk(id, 0, audio(2)));
      yield* Queue.take(draft.started);

      const during = yield* recordings.chunk(id, 1, audio(2));

      assert.deepStrictEqual(during, { committed: "", draft: "" });
      assert.strictEqual((yield* Ref.get(draft.sizes)).length, 1);
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual((yield* Fiber.join(running)).draft, "red");
      yield* Ref.set(draft.gate, undefined);
      yield* recordings.chunk(id, 2, audio(2));
      assert.deepStrictEqual(yield* Ref.get(draft.sizes), [44 + 2 * second, 44 + 6 * second]);
    }),
  );

  it.effect("refuses a chunk with a wrong sequence and adds no audio", () =>
    Effect.gen(function* () {
      const draft = yield* makeDraft([[segment(1, "red")]]);
      const recordings = yield* recordingsOf(draft.converter);
      const id = yield* recordings.create;
      yield* recordings.chunk(id, 0, audio(1));

      for (const sequence of [0, 2]) {
        const error = yield* recordings.chunk(id, sequence, audio(1)).pipe(Effect.flip);
        assert.strictEqual(error._tag, "ChunkOutOfOrder", `sequence ${sequence}`);
      }

      const conversion = yield* waitConversion(recordings, yield* recordings.finish(id));
      assert.deepStrictEqual([conversion.state, conversion.text], ["done", `${44 + second} bytes`]);
    }),
  );

  it.effect("keeps the audio of a chunk when the draft run fails", () =>
    Effect.gen(function* () {
      const failing: Converter = {
        transcribe: () => Effect.succeed(""),
        segments: () =>
          Effect.fail(new WhisperFailed({ error: "whisper-server: 500 Internal Server Error" })),
      };
      const recordings = yield* recordingsOf(
        failing,
        makeFinal((wav) => Effect.succeed(String(wav.length))),
      );
      const id = yield* recordings.create;

      const error = yield* recordings.chunk(id, 0, audio(1)).pipe(Effect.flip);
      const conversion = yield* waitConversion(recordings, yield* recordings.finish(id));

      assert.strictEqual(
        error._tag === "WhisperFailed" && error.error,
        "whisper-server: 500 Internal Server Error",
      );
      assert.deepStrictEqual([conversion.state, conversion.text], ["done", String(44 + second)]);
    }),
  );
});

describe("finish", () => {
  it.effect("gives the text of the full audio and removes the recording", () =>
    Effect.gen(function* () {
      const draft = yield* makeDraft([[segment(1, "red")]]);
      const recordings = yield* recordingsOf(draft.converter);
      const id = yield* recordings.create;
      yield* recordings.chunk(id, 0, audio(2));
      yield* recordings.chunk(id, 1, audio(3));

      const conversion = yield* waitConversion(recordings, yield* recordings.finish(id));

      assert.deepStrictEqual(
        [conversion.state, conversion.text],
        ["done", `${44 + 5 * second} bytes`],
      );
      const secondFinish = yield* recordings.finish(id).pipe(Effect.flip);
      const chunk = yield* recordings.chunk(id, 2, audio(1)).pipe(Effect.flip);
      assert.deepStrictEqual(
        [secondFinish._tag, chunk._tag],
        ["UnknownRecording", "UnknownRecording"],
      );
    }),
  );
});

const finalWith = (text: Effect.Effect<string, WhisperFailed>) => makeFinal(() => text);

describe("a conversion", () => {
  it.effect("starts at once and gives the text", () =>
    Effect.gen(function* () {
      const draft = yield* makeDraft([[]]);
      const release = yield* Deferred.make<void>();
      const recordings = yield* recordingsOf(
        draft.converter,
        finalWith(Deferred.await(release).pipe(Effect.as(" red roses "))),
      );

      const id = yield* recordings.transcribe(wavFile(new Uint8Array()), "en");
      const converting = yield* recordings.conversion(id);
      yield* Deferred.succeed(release, undefined);
      const done = yield* waitConversion(recordings, id);

      assert.deepStrictEqual(converting, { id, state: "converting", text: "", error: "" });
      assert.deepStrictEqual(done, { id, state: "done", text: "red roses", error: "" });
    }),
  );

  it.effect("fails with the error of the converter", () =>
    Effect.gen(function* () {
      const draft = yield* makeDraft([[]]);
      const recordings = yield* recordingsOf(
        draft.converter,
        finalWith(
          Effect.fail(new WhisperFailed({ error: "whisper-server: 500 Internal Server Error" })),
        ),
      );

      const id = yield* recordings.transcribe(wavFile(new Uint8Array()), "en");

      assert.deepStrictEqual(yield* waitConversion(recordings, id), {
        id,
        state: "failed",
        text: "",
        error: "whisper-server: 500 Internal Server Error",
      });
    }),
  );

  it.effect("is unknown for an id that no conversion has", () =>
    Effect.gen(function* () {
      const draft = yield* makeDraft([[]]);
      const recordings = yield* recordingsOf(draft.converter);

      const error = yield* recordings.conversion("unknown").pipe(Effect.flip);

      assert.strictEqual(error._tag, "UnknownRecording");
    }),
  );

  it.effect("goes on when the fiber that starts it ends", () =>
    Effect.gen(function* () {
      const draft = yield* makeDraft([[]]);
      const release = yield* Deferred.make<void>();
      const recordings = yield* recordingsOf(
        draft.converter,
        finalWith(Deferred.await(release).pipe(Effect.as("red roses"))),
      );

      const starter = yield* Effect.forkChild(
        recordings.transcribe(wavFile(new Uint8Array()), "en"),
      );
      const id = yield* Fiber.join(starter);
      yield* Deferred.succeed(release, undefined);

      const done = yield* waitConversion(recordings, id);
      assert.deepStrictEqual([done.state, done.text], ["done", "red roses"]);
    }),
  );

  it.effect("fails when it does not end within the conversion timeout", () =>
    Effect.gen(function* () {
      const draft = yield* makeDraft([[]]);
      const recordings = yield* recordingsOf(draft.converter, finalWith(Effect.never));
      const id = yield* recordings.transcribe(wavFile(new Uint8Array()), "en");

      yield* TestClock.adjust(options.conversionTimeout);

      const conversion = yield* waitConversion(recordings, id);
      assert.deepStrictEqual(
        [conversion.state, conversion.error],
        ["failed", "The conversion took too long."],
      );
    }),
  );

  it.effect("is gone after the conversion retention", () =>
    Effect.gen(function* () {
      const draft = yield* makeDraft([[]]);
      const recordings = yield* recordingsOf(
        draft.converter,
        finalWith(Effect.succeed("red roses")),
      );
      const id = yield* recordings.transcribe(wavFile(new Uint8Array()), "en");
      assert.strictEqual((yield* waitConversion(recordings, id)).state, "done");

      yield* TestClock.adjust(Duration.minutes(59));
      assert.strictEqual((yield* recordings.conversion(id)).state, "done");
      yield* TestClock.adjust(Duration.minutes(1));

      const error = yield* recordings.conversion(id).pipe(Effect.flip);
      assert.strictEqual(error._tag, "UnknownRecording");
    }),
  );
});

describe("the idle timeout", () => {
  it.effect("ends a recording with no chunk", () =>
    Effect.gen(function* () {
      const draft = yield* makeDraft([[]]);
      const recordings = yield* recordingsOf(draft.converter);
      const id = yield* recordings.create;

      yield* TestClock.adjust(options.idleTimeout);

      const error = yield* recordings.chunk(id, 0, audio(1)).pipe(Effect.flip);
      assert.strictEqual(error._tag, "UnknownRecording");
    }),
  );

  it.effect("starts again at each chunk", () =>
    Effect.gen(function* () {
      const draft = yield* makeDraft([[]]);
      const recordings = yield* recordingsOf(draft.converter);
      const id = yield* recordings.create;

      yield* TestClock.adjust(Duration.minutes(9));
      yield* recordings.chunk(id, 0, audio(1));
      yield* TestClock.adjust(Duration.minutes(9));
      yield* recordings.chunk(id, 1, audio(1));
      yield* TestClock.adjust(options.idleTimeout);

      const error = yield* recordings.chunk(id, 2, audio(1)).pipe(Effect.flip);
      assert.strictEqual(error._tag, "UnknownRecording");
    }),
  );
});
