import {
  Config,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Path,
  Ref,
  Schema,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { ChunkOutOfOrder, UnknownLanguage, UnknownRecording } from "./api/Voice.ts";
import { defaultLanguage, isLanguage, languages } from "./voice/Languages.ts";
import {
  type Conversion,
  type LiveText,
  makeRecordings,
  type RecordingsOptions,
} from "./voice/Recordings.ts";
import { makeWhisper, type Unavailable, type WhisperFailed } from "./voice/Whisper.ts";

export interface VoiceLanguage {
  readonly language: string;
  readonly languages: ReadonlyArray<{ readonly code: string; readonly name: string }>;
}

export class Voice extends Context.Service<
  Voice,
  {
    readonly transcribe: (wav: Uint8Array) => Effect.Effect<Conversion>;
    readonly createRecording: Effect.Effect<string>;
    readonly chunk: (
      id: string,
      sequence: number,
      pcm: Uint8Array,
    ) => Effect.Effect<LiveText, UnknownRecording | ChunkOutOfOrder | Unavailable | WhisperFailed>;
    readonly finish: (id: string) => Effect.Effect<Conversion, UnknownRecording>;
    readonly conversion: (id: string) => Effect.Effect<Conversion, UnknownRecording>;
    readonly getLanguage: Effect.Effect<VoiceLanguage>;
    readonly setLanguage: (
      code: string,
    ) => Effect.Effect<VoiceLanguage, UnknownLanguage | DatabaseError>;
  }
>()("mobius/server/Voice") {
  static readonly layer = Layer.effect(
    Voice,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const path = yield* Path.Path;
      const database = yield* Config.String("MOBIUS_DB");
      const agentPath = yield* Config.String("MOBIUS_AGENT_PATH");
      const modelsUrl = yield* Config.String("MOBIUS_WHISPER_MODELS_URL").pipe(
        Config.withDefault("https://huggingface.co/ggerganov/whisper.cpp/resolve/main/"),
      );
      const vadUrl = yield* Config.String("MOBIUS_WHISPER_VAD_URL").pipe(
        Config.withDefault(
          "https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v6.2.0.bin",
        ),
      );
      const address = yield* Config.String("MOBIUS_WHISPER_ADDRESS").pipe(
        Config.withDefault("127.0.0.1:6365"),
      );
      const draftAddress = yield* Config.String("MOBIUS_WHISPER_DRAFT_ADDRESS").pipe(
        Config.withDefault("127.0.0.1:6366"),
      );
      const stallTimeout = yield* Config.Duration("MOBIUS_WHISPER_STALL_TIMEOUT").pipe(
        Config.withDefault(Duration.minutes(1)),
      );

      const common = {
        // The data directory is the directory of the database.
        dir: path.join(path.dirname(database), "whisper"),
        path: agentPath,
        vadName: "ggml-silero-v6.2.0.bin",
        vadUrl,
        stallTimeout,
        finishTimeout: Duration.minutes(5),
      };
      const final = yield* makeWhisper({
        ...common,
        modelName: "ggml-large-v3-turbo.bin",
        modelUrl: `${modelsUrl}ggml-large-v3-turbo.bin`,
        address,
        pidName: "whisper-server.pid",
        removesVadParts: true,
      });
      const draft = yield* makeWhisper({
        ...common,
        modelName: "ggml-small.bin",
        modelUrl: `${modelsUrl}ggml-small.bin`,
        address: draftAddress,
        pidName: "whisper-server-draft.pid",
        removesVadParts: false,
      });

      const storedLanguage = yield* SqlSchema.findOneOption({
        Request: Schema.Void,
        Result: Schema.Struct({ language: Schema.String }),
        execute: () => sql`SELECT language FROM voice_language WHERE id = 1`,
      })().pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

      const saveLanguage = SqlSchema.void({
        Request: Schema.Struct({ language: Schema.String, updatedAt: Schema.String }),
        execute: ({ language, updatedAt }) =>
          sql`INSERT INTO voice_language (id, language, updated_at) VALUES (1, ${language}, ${updatedAt})
            ON CONFLICT (id) DO UPDATE SET language = excluded.language, updated_at = excluded.updated_at`,
      });

      const options: RecordingsOptions = {
        idleTimeout: Duration.minutes(10),
        draftTimeout: Duration.seconds(10),
        conversionTimeout: Duration.minutes(15),
        conversionRetention: Duration.hours(1),
      };
      const recordings = yield* makeRecordings(
        final,
        draft,
        Option.match(storedLanguage, {
          onNone: () => defaultLanguage,
          onSome: (row) => row.language,
        }),
        options,
      );

      // The final converter starts before the draft converter, so only it removes the temporary files of the shared
      // VAD model before a download of this program can write one.
      yield* final.start;
      yield* draft.start;

      const getLanguage = Ref.get(recordings.language).pipe(
        Effect.map((language) => ({ language, languages })),
      );

      const setLanguage = Effect.fn("Voice.setLanguage")(function* (code: string) {
        if (!isLanguage(code)) {
          return yield* new UnknownLanguage({ error: `The language ${code} does not exist.` });
        }
        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        yield* saveLanguage({ language: code, updatedAt }).pipe(
          Effect.mapError((cause) => new DatabaseError({ cause })),
        );
        yield* Ref.set(recordings.language, code);
        return yield* getLanguage;
      });

      const transcribe = Effect.fn("Voice.transcribe")(function* (wav: Uint8Array) {
        const language = yield* Ref.get(recordings.language);
        const id = yield* recordings.transcribe(wav, language);
        return { id, state: "converting", text: "", error: "" } satisfies Conversion;
      });

      const finish = Effect.fn("Voice.finish")(function* (id: string) {
        const conversion = yield* recordings.finish(id);
        return { id: conversion, state: "converting", text: "", error: "" } satisfies Conversion;
      });

      return Voice.of({
        transcribe,
        createRecording: recordings.create,
        chunk: recordings.chunk,
        finish,
        conversion: recordings.conversion,
        getLanguage,
        setLanguage,
      });
    }),
  );
}
