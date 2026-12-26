import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { DatabaseError } from "./DatabaseError.ts";

export const TrackSession = Schema.Struct({ role: Schema.String });

// id is the id of one untrack request. A repeated request with the same id ends no second count.
// uncounted tells that the request ends the count of a session that the drain does not count.
export const Untrack = Schema.Struct({
  id: Schema.String,
  uncounted: Schema.optional(Schema.Boolean),
});

// counted is false when the drain refuses the session: a drain that is on refuses a tryTrack, and a sealed drain
// refuses a track.
export const Tracked = Schema.Struct({ counted: Schema.Boolean });

export class DrainApiGroup extends HttpApiGroup.make("drain")
  .add(
    HttpApiEndpoint.post("track", "/internal/drain/track", {
      payload: TrackSession,
      success: Tracked,
      error: DatabaseError,
    }),
  )
  .add(
    HttpApiEndpoint.post("tryTrack", "/internal/drain/try-track", {
      payload: TrackSession,
      success: Tracked,
      error: DatabaseError,
    }),
  )
  .add(
    HttpApiEndpoint.post("untrack", "/internal/drain/untrack", {
      payload: Untrack,
      success: Schema.Struct({}),
      error: DatabaseError,
    }),
  ) {}
