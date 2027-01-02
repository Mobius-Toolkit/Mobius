import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

export class BlockerCyclesApiGroup extends HttpApiGroup.make("blockerCycles").add(
  HttpApiEndpoint.post("report", "/internal/blocker-cycles/report", {
    success: Schema.Struct({}),
  }),
) {}
