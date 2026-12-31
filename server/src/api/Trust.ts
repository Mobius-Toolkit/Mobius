import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

export const TrustedAuthorsRequest = Schema.Struct({
  appSlug: Schema.String,
  logins: Schema.Array(Schema.String),
});

export const TrustedAuthorsResponse = Schema.Struct({
  trusted: Schema.Array(Schema.String),
});

export class TrustApiGroup extends HttpApiGroup.make("trust").add(
  HttpApiEndpoint.post("trustedAuthors", "/internal/trust/authors", {
    payload: TrustedAuthorsRequest,
    success: TrustedAuthorsResponse,
  }),
) {}
