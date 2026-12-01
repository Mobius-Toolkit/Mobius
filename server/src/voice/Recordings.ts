import { Clock, Duration, Effect, Fiber, Ref, Scope } from "effect";
import { ChunkOutOfOrder, UnknownRecording } from "../api/Voice.ts";
import { type Converter, type Segment, failureText, WhisperFailed } from "./Whisper.ts";

const sampleRate = 16000;
const bytesPerSecond = sampleRate * 2;
// The size of the longest part of a recording that one draft run converts.
const maxWindow = 15 * bytesPerSecond;

export interface RecordingsOptions {
  readonly idleTimeout: Duration.Duration;
  readonly draftTimeout: Duration.Duration;
  readonly conversionTimeout: Duration.Duration;
  readonly conversionRetention: Duration.Duration;
}

export interface LiveText {
  readonly committed: string;
  readonly draft: string;
}

export interface Conversion {
  readonly id: string;
  readonly state: "converting" | "done" | "failed";
  readonly text: string;
  readonly error: string;
}

interface Recording {
  readonly language: string;
  last: number;
  sequence: number;
  pcm: Array<Uint8Array>;
  // The audio that the committed text does not cover.
  window: Uint8Array;
  committed: string;
  // The text of each segment that the newest draft run gave and that is not committed. While it is empty, the window
  // holds no words that wait for a commit, so a chunk cuts it to its last maxWindow bytes. A running draft run needs
  // the start of the window, so no cut happens then.
  previous: Array<string>;
  running: boolean;
  watcher: Fiber.Fiber<void> | undefined;
}

const join = (parts: ReadonlyArray<Uint8Array>) => {
  const joined = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
};

export const wavFile = (pcm: Uint8Array) => {
  const header = new DataView(new ArrayBuffer(44));
  const text = new TextEncoder();
  const write = (offset: number, value: string) =>
    new Uint8Array(header.buffer).set(text.encode(value), offset);
  write(0, "RIFF");
  header.setUint32(4, 36 + pcm.length, true);
  write(8, "WAVEfmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, bytesPerSecond, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  write(36, "data");
  header.setUint32(40, pcm.length, true);
  return join([new Uint8Array(header.buffer), pcm]);
};

const liveText = (recording: Recording): LiveText => ({
  committed: recording.committed,
  draft: recording.previous.join(" "),
});

// The number of bytes of the window up to the end of the segment before commit.
const cutAt = (commit: number, ends: ReadonlyArray<number>, window: number) =>
  commit === 0 ? 0 : Math.min(Math.trunc((ends[commit - 1] ?? 0) * sampleRate) * 2, window);

// Commits the segments that the newest run and the run before it give in the same way (LocalAgreement-2). When the
// window is still longer than maxWindow, it also commits the first segment that is left.
const apply = (recording: Recording, segments: ReadonlyArray<Segment>) => {
  const texts: Array<string> = [];
  const ends: Array<number> = [];
  for (const segment of segments) {
    const text = segment.text.trim();
    if (text !== "") {
      texts.push(text);
      ends.push(segment.end);
    }
  }
  let commit = 0;
  while (
    commit < texts.length &&
    commit < recording.previous.length &&
    texts[commit] === recording.previous[commit]
  ) {
    commit++;
  }
  let cut = cutAt(commit, ends, recording.window.length);
  if (recording.window.length - cut > maxWindow && commit < texts.length) {
    commit++;
    cut = cutAt(commit, ends, recording.window.length);
  }
  recording.committed = `${recording.committed} ${texts.slice(0, commit).join(" ")}`.trim();
  recording.window = recording.window.slice(cut);
  recording.previous = texts.slice(commit);
};

const newId = Effect.sync(() =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join(""),
);

export const makeRecordings = Effect.fn("Recordings.make")(function* (
  final: Converter,
  draft: Converter,
  initialLanguage: string,
  options: RecordingsOptions,
) {
  const scope = yield* Scope.Scope;
  const language = yield* Ref.make(initialLanguage);
  const recordings = new Map<string, Recording>();
  const conversions = new Map<string, Conversion>();
  const idleMillis = Duration.toMillis(options.idleTimeout);

  const watch = (id: string, recording: Recording) =>
    Effect.gen(function* () {
      while (true) {
        const now = yield* Clock.currentTimeMillis;
        const remaining = recording.last + idleMillis - now;
        if (remaining <= 0) {
          if (recordings.get(id) === recording) {
            recordings.delete(id);
          }
          return;
        }
        yield* Effect.sleep(remaining);
      }
    });

  const create = Effect.gen(function* () {
    const id = yield* newId;
    const recording: Recording = {
      language: yield* Ref.get(language),
      last: yield* Clock.currentTimeMillis,
      sequence: 0,
      pcm: [],
      window: new Uint8Array(),
      committed: "",
      previous: [],
      running: false,
      watcher: undefined,
    };
    recordings.set(id, recording);
    recording.watcher = yield* Effect.forkIn(watch(id, recording), scope);
    return id;
  });

  const chunk = Effect.fn("Recordings.chunk")(function* (
    id: string,
    sequence: number,
    pcm: Uint8Array,
  ) {
    const recording = recordings.get(id);
    if (recording === undefined) {
      return yield* new UnknownRecording({ error: "unknown recording" });
    }
    recording.last = yield* Clock.currentTimeMillis;
    if (sequence !== recording.sequence) {
      return yield* new ChunkOutOfOrder({ error: "the chunk is not the next one" });
    }
    recording.sequence++;
    recording.pcm.push(pcm);
    recording.window = join([recording.window, pcm]);
    if (
      !recording.running &&
      recording.previous.length === 0 &&
      recording.window.length > maxWindow
    ) {
      recording.window = recording.window.slice(recording.window.length - maxWindow);
    }
    if (recording.running) {
      return liveText(recording);
    }
    recording.running = true;
    const segments = yield* draft.segments(wavFile(recording.window), recording.language).pipe(
      Effect.timeoutOption(options.draftTimeout),
      Effect.flatMap((result) =>
        result._tag === "Some"
          ? Effect.succeed(result.value)
          : Effect.fail(new WhisperFailed({ error: "whisper-server: timed out" })),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          recording.running = false;
        }),
      ),
    );
    apply(recording, segments);
    return liveText(recording);
  });

  const run = (id: string, wav: Uint8Array, conversionLanguage: string) =>
    Effect.gen(function* () {
      const outcome = yield* final.transcribe(wav, conversionLanguage).pipe(
        Effect.timeoutOption(options.conversionTimeout),
        Effect.flatMap((text) =>
          text._tag === "Some"
            ? Effect.succeed(text.value)
            : Effect.fail(new WhisperFailed({ error: "The conversion took too long." })),
        ),
        Effect.map((text): Conversion => ({ id, state: "done", text: text.trim(), error: "" })),
        Effect.catch((error) =>
          Effect.succeed<Conversion>({ id, state: "failed", text: "", error: failureText(error) }),
        ),
      );
      conversions.set(id, outcome);
      yield* Effect.sleep(options.conversionRetention);
      conversions.delete(id);
    });

  const transcribe = Effect.fn("Recordings.transcribe")(function* (
    wav: Uint8Array,
    conversionLanguage: string,
  ) {
    const id = yield* newId;
    conversions.set(id, { id, state: "converting", text: "", error: "" });
    yield* Effect.forkIn(run(id, wav, conversionLanguage), scope);
    return id;
  });

  const finish = Effect.fn("Recordings.finish")(function* (id: string) {
    const recording = recordings.get(id);
    if (recording === undefined) {
      return yield* new UnknownRecording({ error: "unknown recording" });
    }
    recordings.delete(id);
    if (recording.watcher !== undefined) {
      yield* Fiber.interrupt(recording.watcher);
    }
    return yield* transcribe(wavFile(join(recording.pcm)), recording.language);
  });

  const conversion = Effect.fn("Recordings.conversion")(function* (id: string) {
    const found = conversions.get(id);
    if (found === undefined) {
      return yield* new UnknownRecording({ error: "unknown recording" });
    }
    return found;
  });

  return {
    language,
    create,
    chunk,
    transcribe,
    finish,
    conversion,
  };
});
