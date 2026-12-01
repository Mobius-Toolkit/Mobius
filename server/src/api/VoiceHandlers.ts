import { ByteSize, Effect, Layer } from "effect";
import { HttpIncomingMessage, HttpServerRequest } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { Voice } from "../Voice.ts";
import { unavailableText } from "../voice/Whisper.ts";
import { Api } from "./Api.ts";
import { BadRequest } from "./Usage.ts";
import {
  ConverterFailed,
  ConverterUnavailable,
  maxChunkBody,
  maxTranscriptionBody,
  RequestLimits,
} from "./Voice.ts";

const limits: Readonly<Record<string, number>> = {
  transcribe: maxTranscriptionBody,
  sendChunk: maxChunkBody,
};

export const RequestLimitsLayer = Layer.succeed(RequestLimits, (httpEffect, { endpoint }) =>
  Effect.gen(function* () {
    const limit = limits[endpoint.identifier];
    if (limit === undefined) {
      return yield* httpEffect;
    }
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (Number(request.headers["content-length"]) > limit) {
      return yield* new BadRequest({ error: "http: request body too large" });
    }
    return yield* Effect.provideService(
      httpEffect,
      HttpIncomingMessage.MaxBodySize,
      ByteSize.bytes(limit),
    );
  }),
);

export const VoiceHandlers = HttpApiBuilder.group(
  Api,
  "voice",
  Effect.fn(function* (handlers) {
    const voice = yield* Voice;

    return handlers
      .handle("transcribe", ({ payload }) =>
        voice.transcribe(payload).pipe(Effect.map((data) => ({ data }))),
      )
      .handle("getLanguage", () => voice.getLanguage.pipe(Effect.map((data) => ({ data }))))
      .handle("setLanguage", ({ payload }) =>
        voice.setLanguage(payload.language).pipe(Effect.map((data) => ({ data }))),
      )
      .handle("createRecording", () =>
        voice.createRecording.pipe(Effect.map((id) => ({ data: { id } }))),
      )
      .handle("sendChunk", ({ params, query, payload }) =>
        voice.chunk(params.id, query.sequence, payload).pipe(
          Effect.map((data) => ({ data })),
          Effect.catchTags({
            Unavailable: (error) =>
              Effect.fail(new ConverterUnavailable({ error: unavailableText(error.reason) })),
            WhisperFailed: (error) => Effect.fail(new ConverterFailed({ error: error.error })),
          }),
        ),
      )
      .handle("finishRecording", ({ params }) =>
        voice.finish(params.id).pipe(Effect.map((data) => ({ data }))),
      )
      .handle("getConversion", ({ params }) =>
        voice.conversion(params.id).pipe(Effect.map((data) => ({ data }))),
      );
  }),
);
