import { Effect, Schema } from "effect";
import { type HttpClientError, HttpClientResponse } from "effect/http";

export const noNetwork = "No network connection.";
export const unreadable = "The server sent an answer that Mobius cannot read.";

export const unavailable = (status: number) => `The server is not available (${status}).`;

const ErrorBody = Schema.Struct({ error: Schema.String });

// status is 0 when no answer came. error is the text of the body {"error": message}, and it is empty when the body has
// no such text. A status that the route does not declare, for example 401 and 502 of the Go host, has this body.
export type Failure = { status: number; error: string };

export const failureOf = (error: HttpClientError.HttpClientError): Effect.Effect<Failure> => {
  const { reason } = error;
  if (reason._tag !== "DecodeError" && reason._tag !== "StatusCodeError") {
    return Effect.succeed({ status: 0, error: noNetwork });
  }
  const { response } = reason;
  if (response.status === 200) {
    return Effect.succeed({ status: 200, error: unreadable });
  }
  return HttpClientResponse.schemaBodyJson(ErrorBody)(response).pipe(
    Effect.map((body) => ({ status: response.status, error: body.error })),
    Effect.orElseSucceed(() => ({ status: response.status, error: "" })),
  );
};
