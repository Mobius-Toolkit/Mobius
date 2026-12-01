import { Schema } from "effect";
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";
import { UsageApiGroup } from "./Usage.ts";

export const HealthResponse = Schema.Struct({
  data: Schema.Struct({ ok: Schema.Literal(true) }),
});

export class InternalApiGroup extends HttpApiGroup.make("internal").add(
  HttpApiEndpoint.get("health", "/internal/health", {
    success: HealthResponse,
    error: DatabaseError,
  }),
) {}

export class Api extends HttpApi.make("mobius").add(InternalApiGroup).add(UsageApiGroup) {}
