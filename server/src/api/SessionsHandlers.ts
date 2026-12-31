import { Effect, Schema, Stream } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { HttpServerResponse } from "effect/http";
import { AcpRunner } from "../AcpRunner.ts";
import { Session } from "../Session.ts";
import { Api } from "./Api.ts";
import { SessionEvent } from "./Sessions.ts";

const encodeEvent = Schema.encodeEffect(Schema.fromJsonString(SessionEvent));

const openEvent: typeof SessionEvent.Type = { type: "open" };

export const SessionsHandlers = HttpApiBuilder.group(
  Api,
  "sessions",
  Effect.fn(function* (handlers) {
    const runner = yield* AcpRunner;
    const session = yield* Session;

    return handlers
      .handle("startSession", ({ payload }) => runner.start(payload))
      .handle("configureSession", ({ params, payload }) => runner.configure(params.id, payload))
      .handle("promptSession", ({ params, payload }) => session.prompt(params.id, payload))
      .handle("steerSession", ({ params, payload }) =>
        session.steer(params.id, payload.text, payload.startTimeout),
      )
      .handle("resendDetailsSession", ({ params, payload }) =>
        session
          .resendDetails(
            params.id,
            payload.row,
            payload.steering,
            payload.detailsPrefix,
            payload.startTimeout,
          )
          .pipe(Effect.as({})),
      )
      .handle("cancelSession", ({ params, payload }) =>
        session.cancel(params.id, payload.sending).pipe(Effect.as({})),
      )
      .handle("stopSession", ({ params, payload }) =>
        session.stop(params.id, payload.action).pipe(Effect.as({})),
      )
      .handle("deliverSession", ({ params, payload }) =>
        session.delivery(params.id, payload.action, payload.message).pipe(Effect.as({})),
      )
      .handle("waitPauseSession", ({ params, payload }) =>
        session
          .waitBeforeOpen(Number(params.id), payload.harness, payload.role, payload.followsRole)
          .pipe(Effect.map((outcome) => ({ outcome }))),
      )
      .handle("cannotDoSession", ({ params, payload }) =>
        session
          .cannotDo(params.id, payload.action, payload.reason)
          .pipe(Effect.map((reason) => ({ reason }))),
      )
      .handle("detailsSession", ({ params, payload }) =>
        session
          .details(params.id, payload.action, payload.text, payload.details)
          .pipe(Effect.map((details) => ({ details }))),
      )
      .handle("waitWakeSession", ({ params, payload }) =>
        session.waitWake(params.id, payload.timeout).pipe(Effect.map((woke) => ({ woke }))),
      )
      .handle("savingSession", ({ params, payload }) =>
        session
          .saving(params.id, payload.action, payload.saving)
          .pipe(Effect.map((saving) => ({ saving }))),
      )
      .handle("backgroundSession", ({ params }) => session.background(params.id))
      .handle("waitBackgroundSession", ({ params, payload }) =>
        session.waitBackground(params.id, payload),
      )
      .handle("moveSession", ({ params, payload }) =>
        runner.move(params.id, payload.session).pipe(Effect.as({})),
      )
      .handle("closeSession", ({ params }) => runner.close(params.id).pipe(Effect.as({})))
      .handleRaw("sessionUpdates", ({ params }) =>
        runner.events(params.id).pipe(
          Effect.map((events) =>
            HttpServerResponse.stream(
              Stream.make(openEvent).pipe(
                Stream.concat(events),
                Stream.mapEffect((event) => encodeEvent(event).pipe(Effect.orDie)),
                Stream.map((line) => `${line}\n`),
                Stream.encodeText,
              ),
              { contentType: "application/x-ndjson" },
            ),
          ),
        ),
      );
  }),
);
