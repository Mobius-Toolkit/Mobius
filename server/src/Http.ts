import { BunHttpServer } from "@effect/platform-bun";
import { Config, Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { Database } from "./Database.ts";
import { Api, HealthResponse } from "./api/Api.ts";
import { DevicesHandlers } from "./api/DevicesHandlers.ts";
import { QueryErrorsLayer, UsageHandlers } from "./api/UsageHandlers.ts";
import { RequestLimitsLayer, VoiceHandlers } from "./api/VoiceHandlers.ts";

const InternalHandlers = HttpApiBuilder.group(
  Api,
  "internal",
  Effect.fn(function* (handlers) {
    const database = yield* Database;

    return handlers.handle("health", () =>
      database.ping.pipe(Effect.as(HealthResponse.make({ data: { ok: true } }))),
    );
  }),
);

const Routes = HttpApiBuilder.layer(Api).pipe(
  Layer.provide([InternalHandlers, UsageHandlers, DevicesHandlers, VoiceHandlers]),
  Layer.provide([QueryErrorsLayer, RequestLimitsLayer]),
);

export const HttpServerLayer = HttpRouter.serve(Routes).pipe(
  Layer.provide(BunHttpServer.layerConfig({ unix: Config.String("MOBIUS_SOCKET") })),
);
