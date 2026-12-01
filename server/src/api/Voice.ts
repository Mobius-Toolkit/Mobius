import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { BadRequestBody, QueryErrors } from "./Usage.ts";
import { Envelope, errorBody } from "./Wire.ts";

export class UnknownRecording extends Schema.TaggedError<UnknownRecording>()("UnknownRecording", {
  error: Schema.String,
}) {}
export const UnknownRecordingBody = errorBody("UnknownRecording", UnknownRecording, 404);

export class ChunkOutOfOrder extends Schema.TaggedError<ChunkOutOfOrder>()("ChunkOutOfOrder", {
  error: Schema.String,
}) {}
export const ChunkOutOfOrderBody = errorBody("ChunkOutOfOrder", ChunkOutOfOrder, 409);

export class UnknownLanguage extends Schema.TaggedError<UnknownLanguage>()("UnknownLanguage", {
  error: Schema.String,
}) {}
export const UnknownLanguageBody = errorBody("UnknownLanguage", UnknownLanguage, 422);

export class ConverterFailed extends Schema.TaggedError<ConverterFailed>()("ConverterFailed", {
  error: Schema.String,
}) {}
export const ConverterFailedBody = errorBody("ConverterFailed", ConverterFailed, 502);

export class ConverterUnavailable extends Schema.TaggedError<ConverterUnavailable>()(
  "ConverterUnavailable",
  { error: Schema.String },
) {}
export const ConverterUnavailableBody = errorBody(
  "ConverterUnavailable",
  ConverterUnavailable,
  503,
);

// The most bytes of a request body, by the name of the endpoint. A larger body gets a BadRequest before the server
// reads it.
export class RequestLimits extends HttpApiMiddleware.Service<RequestLimits>()(
  "mobius/server/api/Voice/RequestLimits",
  { error: BadRequestBody },
) {}

export const maxTranscriptionBody = 20 * 1024 * 1024;
export const maxChunkBody = 1024 * 1024;

export const Conversion = Schema.Struct({
  id: Schema.String,
  state: Schema.Literals(["converting", "done", "failed"]),
  text: Schema.String,
  error: Schema.String,
});

export const Recording = Schema.Struct({ id: Schema.String });

export const LiveText = Schema.Struct({ committed: Schema.String, draft: Schema.String });

export const VoiceLanguage = Schema.Struct({
  language: Schema.String,
  languages: Schema.Array(Schema.Struct({ code: Schema.String, name: Schema.String })),
});

const wav = Schema.Uint8Array.pipe(HttpApiSchema.asUint8Array({ contentType: "audio/wav" }));
const samples = Schema.Uint8Array.pipe(
  HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
);

export class VoiceApiGroup extends HttpApiGroup.make("voice")
  .add(
    HttpApiEndpoint.post("transcribe", "/api/voice/transcriptions", {
      payload: wav,
      success: Envelope(Conversion),
      error: [BadRequestBody],
    }).middleware(RequestLimits),
    HttpApiEndpoint.get("getLanguage", "/api/voice/language", {
      success: Envelope(VoiceLanguage),
    }),
    HttpApiEndpoint.put("setLanguage", "/api/voice/language", {
      payload: Schema.Struct({ language: Schema.String }),
      success: Envelope(VoiceLanguage),
      error: [BadRequestBody, UnknownLanguageBody, DatabaseError],
    }),
    HttpApiEndpoint.post("createRecording", "/api/voice/recordings", {
      success: Envelope(Recording),
    }),
    HttpApiEndpoint.post("sendChunk", "/api/voice/recordings/:id/chunks", {
      params: { id: Schema.String },
      query: { sequence: Schema.NumberFromString },
      payload: samples,
      success: Envelope(LiveText),
      error: [
        BadRequestBody,
        UnknownRecordingBody,
        ChunkOutOfOrderBody,
        ConverterFailedBody,
        ConverterUnavailableBody,
      ],
    }).middleware(RequestLimits),
    HttpApiEndpoint.post("finishRecording", "/api/voice/recordings/:id/finish", {
      params: { id: Schema.String },
      success: Envelope(Conversion),
      error: [UnknownRecordingBody],
    }),
    HttpApiEndpoint.get("getConversion", "/api/voice/conversions/:id", {
      params: { id: Schema.String },
      success: Envelope(Conversion),
      error: [UnknownRecordingBody],
    }),
  )
  .middleware(QueryErrors) {}
