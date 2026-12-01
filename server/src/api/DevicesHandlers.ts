import { Effect, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { Devices } from "../Devices.ts";
import { Api } from "./Api.ts";

// The Go host sets x-mobius-device to the id of the device login of the request, and it drops an incoming copy.
const DeviceHeader = Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int));

export const DevicesHandlers = HttpApiBuilder.group(
  Api,
  "devices",
  Effect.fn(function* (handlers) {
    const devices = yield* Devices;

    return handlers
      .handle("devices", () =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const thisDevice = yield* Schema.decodeUnknownEffect(DeviceHeader)(
            request.headers["x-mobius-device"],
          ).pipe(Effect.orDie);
          const logins = yield* devices.list;
          return { data: { thisDevice, logins } };
        }),
      )
      .handle("logout", ({ params }) => devices.remove(params.id));
  }),
);
