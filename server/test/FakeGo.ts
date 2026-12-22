import { BunHttpServer } from "@effect/platform-bun";
import { Effect, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import { ChatRecord } from "../src/GoSocket.ts";

const Publish = Schema.Struct({ workstreams: Schema.Boolean });

// The internal API of the Go host on the Unix socket: it keeps the calls that the Bun server sends.
export const makeFakeGo = Effect.fn("FakeGo.make")(function* (socket: string) {
  const calls: {
    readonly records: Array<typeof ChatRecord.Type>;
    readonly publishes: Array<typeof Publish.Type>;
  } = { records: [], publishes: [] };
  const server = yield* BunHttpServer.make({ unix: socket });

  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      switch (`${request.method} ${request.url}`) {
        case "POST /internal/publish":
          calls.publishes.push(
            yield* Schema.decodeEffect(Schema.fromJsonString(Publish))(yield* request.text),
          );
          return HttpServerResponse.empty({ status: 204 });
        case "POST /internal/records":
          calls.records.push(
            yield* Schema.decodeEffect(Schema.fromJsonString(ChatRecord))(yield* request.text),
          );
          return HttpServerResponse.empty({ status: 204 });
        default:
          return HttpServerResponse.empty({ status: 404 });
      }
    }).pipe(Effect.orDie),
  );

  return { calls };
});
