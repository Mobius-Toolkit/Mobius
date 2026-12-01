import { STATUS_CODES } from "node:http";
import {
  Duration,
  Effect,
  Exit,
  FileSystem,
  Option,
  Path,
  Predicate,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { withoutInventedLines, withoutInventedSegments } from "./Invented.ts";

const program = "whisper-server";

const reasonTexts = {
  NotInstalled: "Install whisper.cpp: brew install whisper-cpp",
  Downloading: "The speech model is still downloading",
  Starting: "The speech model is still starting",
} as const;

// The reason why the converter cannot convert now.
export class Unavailable extends Schema.TaggedError<Unavailable>()("Unavailable", {
  reason: Schema.Literals(["NotInstalled", "Downloading", "Starting"]),
}) {}

export const unavailableText = (reason: Unavailable["reason"]) => reasonTexts[reason];

export class WhisperFailed extends Schema.TaggedError<WhisperFailed>()("WhisperFailed", {
  error: Schema.String,
}) {}

export const failureText = (error: Unavailable | WhisperFailed) =>
  error._tag === "Unavailable" ? unavailableText(error.reason) : error.error;

export const Segment = Schema.Struct({ end: Schema.Number, text: Schema.String });
export type Segment = typeof Segment.Type;

const Answer = Schema.Struct({
  text: Schema.optionalKey(Schema.String),
  segments: Schema.optionalKey(Schema.Array(Segment)),
  error: Schema.optionalKey(Schema.String),
});

export interface Converter {
  readonly transcribe: (
    wav: Uint8Array,
    language: string,
  ) => Effect.Effect<string, Unavailable | WhisperFailed>;
  readonly segments: (
    wav: Uint8Array,
    language: string,
  ) => Effect.Effect<ReadonlyArray<Segment>, Unavailable | WhisperFailed>;
}

export interface Whisper extends Converter {
  readonly start: Effect.Effect<void>;
  readonly stop: Effect.Effect<void>;
  readonly isDownloading: Effect.Effect<boolean>;
}

export interface WhisperOptions {
  readonly dir: string;
  readonly path: string;
  readonly modelName: string;
  readonly modelUrl: string;
  readonly vadName: string;
  readonly vadUrl: string;
  readonly address: string;
  readonly pidName: string;
  readonly stallTimeout: Duration.Input;
  // The time that transcribe waits for the converter and converts.
  readonly finishTimeout: Duration.Input;
  readonly removesVadParts: boolean;
}

const healthTimeout = Duration.seconds(2);
const readyInterval = Duration.seconds(1);
const portWaits = 100;
const portInterval = Duration.millis(100);

const describe = (cause: unknown) => (Predicate.isError(cause) ? cause.message : String(cause));

const failed = (cause: unknown) => new WhisperFailed({ error: `${program}: ${describe(cause)}` });

// A running process has its own scope. The end of the scope stops the process.
interface Running {
  readonly scope: Scope.Closeable;
}

export const makeWhisper = Effect.fn("Whisper.make")(function* (options: WhisperOptions) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const client = yield* HttpClient.HttpClient;
  const scope = yield* Scope.Scope;
  const lock = yield* Semaphore.make(1);
  const downloading = yield* Ref.make(false);
  const running = yield* Ref.make(Option.none<Running>());

  const model = path.join(options.dir, options.modelName);
  const vadModel = path.join(options.dir, options.vadName);
  const pidFile = path.join(options.dir, options.pidName);
  const files = [
    { url: options.modelUrl, path: model },
    { url: options.vadUrl, path: vadModel },
  ];

  const health = client.get(`http://${options.address}/health`).pipe(
    Effect.map((response) => Option.some(response.status)),
    Effect.timeout(healthTimeout),
    Effect.catch(() => Effect.succeed(Option.none<number>())),
  );

  const removePidFile = fs.remove(pidFile, { force: true }).pipe(Effect.ignore);

  const find = Effect.gen(function* () {
    for (const dir of options.path.split(":")) {
      const file = path.join(dir, program);
      const info = yield* fs.stat(file).pipe(Effect.option);
      if (Option.isSome(info) && info.value.type === "File" && (info.value.mode & 0o111) !== 0) {
        return Option.some(file);
      }
    }
    return Option.none<string>();
  });

  const fetchFile = Effect.fn("Whisper.fetch")(function* (file: (typeof files)[number]) {
    yield* fs.makeDirectory(options.dir, { recursive: true, mode: 0o750 });
    const response = yield* client.get(file.url).pipe(Effect.timeout(options.stallTimeout));
    if (response.status !== 200) {
      return yield* new WhisperFailed({
        error: `${file.url}: ${response.status} ${STATUS_CODES[response.status] ?? ""}`,
      });
    }
    const part = yield* fs.makeTempFile({
      directory: options.dir,
      prefix: `${path.basename(file.path)}.`,
      suffix: ".part",
    });
    yield* response.stream.pipe(
      Stream.timeoutOrElse({
        duration: options.stallTimeout,
        orElse: () => Stream.fail(new WhisperFailed({ error: `${file.url}: no bytes` })),
      }),
      Stream.run(fs.sink(part)),
      Effect.onError(() => fs.remove(part, { force: true }).pipe(Effect.ignore)),
    );
    yield* fs.rename(part, file.path);
  });

  const fetchMissing = Effect.forEach(
    files,
    (file) =>
      fs
        .exists(file.path)
        .pipe(Effect.flatMap((exists) => (exists ? Effect.void : fetchFile(file)))),
    { discard: true },
  );

  const spawn = Effect.fn("Whisper.spawn")(function* (file: string) {
    const [host = "", port = ""] = options.address.split(":");
    const processScope = yield* Scope.fork(scope);
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(
          file,
          ["-m", model, "--host", host, "--port", port, "-l", "en", "-t", "4"].concat([
            "--vad",
            "-vm",
            vadModel,
            "-sns",
            "-mc",
            "0",
          ]),
          { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
        ),
      )
      .pipe(Scope.provide(processScope));
    yield* fs
      .writeFileString(pidFile, String(handle.pid), { mode: 0o600 })
      .pipe(Effect.onError(() => Scope.close(processScope, Exit.void)));
    const started = { scope: processScope };
    yield* Ref.set(running, Option.some(started));
    yield* handle.exitCode.pipe(
      Effect.ignore,
      Effect.andThen(
        lock.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* Ref.get(running);
            if (Option.isSome(current) && current.value === started) {
              yield* Ref.set(running, Option.none());
              yield* removePidFile;
              yield* Scope.close(processScope, Exit.void);
            }
          }),
        ),
      ),
      Effect.forkIn(scope),
    );
  });

  const download = Effect.gen(function* () {
    const result = yield* fetchMissing.pipe(Effect.mapError(failed), Effect.exit);
    yield* lock.withPermits(1)(Ref.set(downloading, false));
    if (Exit.isFailure(result)) {
      yield* Effect.logWarning("download the speech model").pipe(
        Effect.annotateLogs({ cause: String(result.cause) }),
      );
      return;
    }
    yield* ensureUnlocked.pipe(Effect.ignore);
  });

  // The caller holds no lock.
  const ensureUnlocked: Effect.Effect<void, Unavailable | WhisperFailed> = Effect.suspend(() =>
    lock.withPermits(1)(ensureLocked),
  );

  const ensureLocked = Effect.gen(function* () {
    const status = yield* health;
    if (Option.isSome(status)) {
      return status.value === 200 ? undefined : yield* new Unavailable({ reason: "Starting" });
    }
    const current = yield* Ref.get(running);
    if (Option.isNone(current)) {
      yield* removePidFile;
    }
    const file = yield* find;
    if (Option.isNone(file)) {
      return yield* new Unavailable({ reason: "NotInstalled" });
    }
    if (yield* Ref.get(downloading)) {
      return yield* new Unavailable({ reason: "Downloading" });
    }
    for (const modelFile of files) {
      const exists = yield* fs.exists(modelFile.path).pipe(Effect.mapError(failed));
      if (!exists) {
        yield* Ref.set(downloading, true);
        yield* Effect.forkIn(download, scope);
        return yield* new Unavailable({ reason: "Downloading" });
      }
    }
    if (Option.isSome(current)) {
      return yield* new Unavailable({ reason: "Starting" });
    }
    yield* spawn(file.value).pipe(Effect.mapError(failed));
    return yield* new Unavailable({ reason: "Starting" });
  });

  const killEarlier = Effect.gen(function* () {
    const content = yield* fs.readFileString(pidFile);
    const status = yield* health;
    if (Option.isNone(status)) {
      return;
    }
    const pid = Number.parseInt(content.trim(), 10);
    if (Number.isInteger(pid)) {
      yield* Effect.try(() => process.kill(pid, "SIGKILL"));
    }
  }).pipe(Effect.ignore);

  const stop = lock.withPermits(1)(
    Effect.gen(function* () {
      const current = yield* Ref.get(running);
      if (Option.isSome(current)) {
        yield* Ref.set(running, Option.none());
        yield* Scope.close(current.value.scope, Exit.void);
      } else {
        yield* killEarlier;
      }
    }).pipe(Effect.ensuring(removePidFile)),
  );

  const removeParts = (name: string) =>
    fs.readDirectory(options.dir).pipe(
      Effect.flatMap((names) =>
        Effect.forEach(
          names.filter((entry) => entry.startsWith(name) && entry.endsWith(".part")),
          (entry) => fs.remove(path.join(options.dir, entry), { force: true }),
          { discard: true },
        ),
      ),
      Effect.ignore,
    );

  const waitForFreeAddress = Effect.gen(function* () {
    for (let wait = 0; wait < portWaits; wait++) {
      if (Option.isNone(yield* health)) {
        return;
      }
      yield* Effect.sleep(portInterval);
    }
  });

  const start = Effect.gen(function* () {
    yield* stop;
    yield* removeParts(options.modelName);
    if (options.removesVadParts) {
      yield* removeParts(options.vadName);
    }
    yield* waitForFreeAddress.pipe(
      Effect.andThen(ensureUnlocked),
      Effect.ignore,
      Effect.forkIn(scope),
    );
  });

  const infer = Effect.fn("Whisper.infer")(function* (
    wav: Uint8Array,
    format: string,
    language: string,
  ) {
    yield* ensureUnlocked;
    const form = new FormData();
    form.append("file", new Blob([wav]), "voice.wav");
    form.append("response_format", format);
    form.append("language", language);
    const response = yield* client
      .execute(
        HttpClientRequest.post(`http://${options.address}/inference`).pipe(
          HttpClientRequest.bodyFormData(form),
        ),
      )
      .pipe(Effect.mapError(failed));
    if (response.status !== 200) {
      return yield* new WhisperFailed({
        error: `${program}: ${response.status} ${STATUS_CODES[response.status] ?? ""}`,
      });
    }
    const answer = yield* HttpClientResponse.schemaBodyJson(Answer)(response).pipe(
      Effect.mapError(failed),
    );
    if (answer.error !== undefined && answer.error !== "") {
      return yield* new WhisperFailed({ error: `${program}: ${answer.error}` });
    }
    return answer;
  });

  const transcribe = Effect.fn("Whisper.transcribe")(function* (wav: Uint8Array, language: string) {
    const last = yield* Ref.make(Option.none<Unavailable>());
    const ready: Effect.Effect<void, Unavailable | WhisperFailed> = ensureUnlocked.pipe(
      Effect.tap(() => Ref.set(last, Option.none())),
      Effect.catchTag("Unavailable", (error) =>
        error.reason === "NotInstalled"
          ? Effect.fail(error)
          : Ref.set(last, Option.some(error)).pipe(
              Effect.andThen(Effect.sleep(readyInterval)),
              Effect.andThen(ready),
            ),
      ),
    );
    const finished = yield* ready.pipe(
      Effect.andThen(infer(wav, "json", language)),
      Effect.timeoutOption(options.finishTimeout),
    );
    if (Option.isNone(finished)) {
      const unavailable = yield* Ref.get(last);
      return yield* Option.isSome(unavailable)
        ? Effect.fail(unavailable.value)
        : Effect.fail(new WhisperFailed({ error: `${program}: timed out` }));
    }
    return withoutInventedLines(finished.value.text ?? "");
  });

  const segments = Effect.fn("Whisper.segments")(function* (wav: Uint8Array, language: string) {
    const answer = yield* infer(wav, "verbose_json", language);
    return withoutInventedSegments(answer.segments ?? []);
  });

  yield* Effect.addFinalizer(() => stop);

  return {
    start,
    stop,
    transcribe,
    segments,
    isDownloading: Ref.get(downloading),
  } satisfies Whisper;
});
