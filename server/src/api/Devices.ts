import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { BadRequestBody, QueryErrors } from "./Usage.ts";
import { DatabaseError } from "./DatabaseError.ts";
import { Envelope } from "./Wire.ts";

export const DeviceLogin = Schema.Struct({
  id: Schema.Int,
  userAgent: Schema.String,
  createdAt: Schema.String,
});

export const Devices = Schema.Struct({
  thisDevice: Schema.Int,
  logins: Schema.Array(DeviceLogin),
});

export const DeviceId = Schema.NumberFromString.pipe(Schema.decodeTo(Schema.Int));

const errors = [BadRequestBody, DatabaseError];

export class DevicesApiGroup extends HttpApiGroup.make("devices")
  .add(
    HttpApiEndpoint.get("devices", "/api/devices", {
      success: Envelope(Devices),
      error: errors,
    }),
    HttpApiEndpoint.delete("logout", "/api/devices/:id", {
      params: { id: DeviceId },
      success: HttpApiSchema.NoContent,
      error: errors,
    }),
  )
  .middleware(QueryErrors) {}
