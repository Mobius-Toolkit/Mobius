import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { IncomingEvents } from "../IncomingEvents.ts";
import { Api } from "./Api.ts";

export const IncomingEventsHandlers = HttpApiBuilder.group(
  Api,
  "incomingEvents",
  Effect.fn(function* (handlers) {
    const incoming = yield* IncomingEvents;

    return handlers
      .handle("fieldsOf", ({ payload }) =>
        incoming.fieldsOf(payload.events).pipe(Effect.map((fields) => ({ fields }))),
      )
      .handle("readEvents", ({ payload }) => incoming.readEvents(payload).pipe(Effect.as({})))
      .handle("addOwnWrite", ({ payload }) =>
        incoming
          .addOwnWrite(
            payload.repository,
            payload.number,
            payload.field,
            payload.label,
            payload.kind,
          )
          .pipe(Effect.map((id) => ({ id }))),
      )
      .handle("addParentOwnWrite", ({ payload }) =>
        incoming
          .addParentOwnWrite(
            payload.repository,
            payload.number,
            payload.parentRepository,
            payload.parent,
            payload.kind,
          )
          .pipe(Effect.map((id) => ({ id }))),
      )
      .handle("addBlockerOwnWrite", ({ payload }) =>
        incoming
          .addBlockerOwnWrite(
            payload.repository,
            payload.number,
            payload.blockerRepository,
            payload.blocker,
            payload.kind,
          )
          .pipe(Effect.map((id) => ({ id }))),
      );
  }),
);
