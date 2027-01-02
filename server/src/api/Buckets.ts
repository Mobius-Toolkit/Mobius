import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

export const FillBuckets = Schema.Struct({ repository: Schema.String });

export class BucketsApiGroup extends HttpApiGroup.make("buckets").add(
  HttpApiEndpoint.post("fill", "/internal/buckets/fill", {
    payload: FillBuckets,
    success: Schema.Struct({}),
  }),
) {}
