import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api";
import { IncomingEvent, ReadEvents } from "../IncomingEvents.ts";
import { DatabaseError } from "./DatabaseError.ts";

const OwnWriteId = Schema.Struct({ id: Schema.Int });

const OwnWriteItem = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  kind: Schema.String,
});

export class IncomingEventsApiGroup extends HttpApiGroup.make("incomingEvents")
  .add(
    HttpApiEndpoint.post("fieldsOf", "/internal/incoming/fields", {
      payload: Schema.Struct({ events: Schema.Array(IncomingEvent) }),
      success: Schema.Struct({ fields: Schema.Array(Schema.NullOr(Schema.String)) }),
    }),
  )
  .add(
    HttpApiEndpoint.post("readEvents", "/internal/incoming/read-events", {
      payload: ReadEvents,
      success: Schema.Struct({}),
      error: DatabaseError,
    }),
  )
  .add(
    HttpApiEndpoint.post("addOwnWrite", "/internal/own-writes/add", {
      payload: Schema.Struct({
        ...OwnWriteItem.fields,
        field: Schema.String,
        label: Schema.String,
      }),
      success: OwnWriteId,
      error: DatabaseError,
    }),
  )
  .add(
    HttpApiEndpoint.post("addParentOwnWrite", "/internal/own-writes/add-parent", {
      payload: Schema.Struct({
        ...OwnWriteItem.fields,
        parentRepository: Schema.String,
        parent: Schema.Int,
      }),
      success: OwnWriteId,
      error: DatabaseError,
    }),
  )
  .add(
    HttpApiEndpoint.post("addBlockerOwnWrite", "/internal/own-writes/add-blocker", {
      payload: Schema.Struct({
        ...OwnWriteItem.fields,
        blockerRepository: Schema.String,
        blocker: Schema.Int,
      }),
      success: OwnWriteId,
      error: DatabaseError,
    }),
  ) {}
