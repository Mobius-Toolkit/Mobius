import { BunServices } from "@effect/platform-bun";
import {
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schedule,
  Schema,
} from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { makeFakeModel } from "./FakeModel.ts";
import { makeWhisper, type WhisperOptions } from "../src/voice/Whisper.ts";
import { freeAddress, installFakeWhisper, putFile } from "./whisperKit.ts";

export const voiceServices = Layer.mergeAll(BunServices.layer, FetchHttpClient.layer);

// The tests wait for real processes and real sockets, so they run with the real clock.
export const timeout = 60_000;

export class NotYet extends Schema.TaggedError<NotYet>()("NotYet", {
  seen: Schema.String,
}) {}

export const retryNotYet = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.retry({
      schedule: Schedule.spaced(Duration.millis(25)),
      times: 2000,
      while: (error) => Predicate.isTagged(error, "NotYet"),
    }),
  );

export const waitForValue = <A, E, R>(attempt: Effect.Effect<Option.Option<A>, E, R>) =>
  attempt.pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new NotYet({ seen: "" })),
        onSome: Effect.succeed,
      }),
    ),
    retryNotYet,
  );

export const waitUntil = <E, R>(check: Effect.Effect<boolean, E, R>) =>
  waitForValue(check.pipe(Effect.map((done) => (done ? Option.some(true) : Option.none()))));

export const answers = (address: string) =>
  HttpClient.get(`http://${address}/health`).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );

export const makeFinalOptions = Effect.gen(function* () {
  const path = yield* Path.Path;
  const model = yield* makeFakeModel;
  const vad = yield* makeFakeModel;
  const fs = yield* FileSystem.FileSystem;
  const bin = yield* fs.makeTempDirectoryScoped({ prefix: "whisper-bin-" });
  const data = yield* fs.makeTempDirectoryScoped({ prefix: "whisper-data-" });
  const dir = path.join(data, "whisper");
  const program = yield* installFakeWhisper(bin);
  const options: WhisperOptions = {
    dir,
    path: bin,
    modelName: "ggml-large-v3-turbo.bin",
    modelUrl: `${model.url}final`,
    vadName: "ggml-silero-v6.2.0.bin",
    vadUrl: `${vad.url}vad`,
    address: yield* freeAddress,
    pidName: "whisper-server.pid",
    stallTimeout: Duration.minutes(1),
    finishTimeout: Duration.minutes(5),
    removesVadParts: true,
  };
  return { options, model, vad, bin, dir, program };
});

// A converter with a fake model server, a fake VAD model server and a free address. The program whisper-server is the
// fake one.
export const newConverter = Effect.fn("newConverter")(function* (
  settings: {
    readonly installed?: boolean;
    readonly stallTimeout?: Duration.Duration;
    readonly finishTimeout?: Duration.Duration;
  } = {},
) {
  const kit = yield* makeFinalOptions;
  const fs = yield* FileSystem.FileSystem;
  if (settings.installed === false) {
    yield* fs.remove(kit.program);
  }
  const whisper = yield* makeWhisper({
    ...kit.options,
    stallTimeout: settings.stallTimeout ?? kit.options.stallTimeout,
    finishTimeout: settings.finishTimeout ?? kit.options.finishTimeout,
  });
  const path = yield* Path.Path;
  const modelFile = path.join(kit.dir, "ggml-large-v3-turbo.bin");
  const vadFile = path.join(kit.dir, "ggml-silero-v6.2.0.bin");
  const putModel = Effect.all([putFile(modelFile), putFile(vadFile)], { discard: true });
  const startLine = (model: string, address: string) =>
    `-m ${model} --host 127.0.0.1 --port ${address.split(":")[1]} -l en -t 4 --vad -vm ${vadFile} -sns -mc 0\n`;
  return { ...kit, whisper, modelFile, vadFile, putModel, startLine };
});

export const readLines = Effect.fn("readLines")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs.readFileString(file)).split("\n").filter((line) => line !== "");
});

export const fileHasLines = (file: string, lines: number) =>
  readLines(file).pipe(
    Effect.map((content) => content.length === lines),
    Effect.catch(() => Effect.succeed(false)),
  );

export const wavBytes = (text: string) => new TextEncoder().encode(text);
