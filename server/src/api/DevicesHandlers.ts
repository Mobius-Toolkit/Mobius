import { Effect, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { Devices } from "../Devices.ts";
import { Api } from "./Api.ts";
import { DeviceId } from "./Devices.ts";

// The Go host sets x-mobius-device to the id of the device login of the request, and it drops an incoming copy.
export const DevicesHandlers = HttpApiBuilder.group(
  Api,
  "devices",
  Effect.fn(function* (handlers) {
    const devices = yield* Devices;

    return handlers
      .handle("devices", () =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const thisDevice = yield* Schema.decodeUnknownEffect(DeviceId)(
            request.headers["x-mobius-device"],
          ).pipe(Effect.orDie);
          const logins = yield* devices.list;
          return { data: { thisDevice, logins } };
        }),
      )
      .handle("logout", ({ params }) => devices.remove(params.id));
  }),
);
