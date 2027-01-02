import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Recurring, type RecurringRefused } from "../Recurring.ts";
import { Api } from "./Api.ts";

const none = { failure: "" as const, message: "" };

// answerOf gives the answer of a refusal, with the values that the route gives when it changes nothing.
const answerOf = <D>(defaults: D, error: RecurringRefused) => ({
  ...defaults,
  failure: error.failure,
  message: error.reason,
});

export const RecurringHandlers = HttpApiBuilder.group(
  Api,
  "recurring",
  Effect.fn(function* (handlers) {
    const recurring = yield* Recurring;

    return handlers
      .handle("list", ({ payload }) =>
        recurring.list(payload.repository, payload.workstream).pipe(
          Effect.map((tasks) => ({ ...none, tasks })),
          Effect.catchTag("RecurringRefused", (error) =>
            Effect.succeed(answerOf({ tasks: [] }, error)),
          ),
          Effect.orDie,
        ),
      )
      .handle("add", ({ payload }) =>
        recurring
          .add(payload.repository, payload.workstream, payload.cron, payload.text, payload.project)
          .pipe(
            Effect.map((task) => ({ ...none, task })),
            Effect.catchTag("RecurringRefused", (error) =>
              Effect.succeed(answerOf({ task: null }, error)),
            ),
            Effect.orDie,
          ),
      )
      .handle("update", ({ payload }) =>
        recurring
          .update(
            payload.repository,
            payload.workstream,
            payload.id,
            payload.cron,
            payload.text,
            payload.project,
          )
          .pipe(
            Effect.map((task) => ({ ...none, task })),
            Effect.catchTag("RecurringRefused", (error) =>
              Effect.succeed(answerOf({ task: null }, error)),
            ),
            Effect.orDie,
          ),
      )
      .handle("remove", ({ payload }) =>
        recurring.remove(payload.repository, payload.workstream, payload.id).pipe(
          Effect.as(none),
          Effect.catchTag("RecurringRefused", (error) => Effect.succeed(answerOf({}, error))),
          Effect.orDie,
        ),
      )
      .handle("ownerSetPaused", ({ payload }) =>
        recurring
          .ownerSetPaused(payload.repository, payload.workstream, payload.id, payload.paused)
          .pipe(
            Effect.map((answer) => ({ ...none, ...answer })),
            Effect.catchTag("RecurringRefused", (error) =>
              Effect.succeed(answerOf({ task: null, record: null }, error)),
            ),
            Effect.orDie,
          ),
      )
      .handle("ownerRemove", ({ payload }) =>
        recurring.ownerRemove(payload.repository, payload.workstream, payload.id).pipe(
          Effect.map((record) => ({ ...none, record })),
          Effect.catchTag("RecurringRefused", (error) =>
            Effect.succeed(answerOf({ record: null }, error)),
          ),
          Effect.orDie,
        ),
      )
      .handle("ownerRun", ({ payload }) =>
        recurring.ownerRun(payload.repository, payload.workstream, payload.id).pipe(
          Effect.map((answer) => ({ ...none, ...answer })),
          Effect.catchTag("RecurringRefused", (error) =>
            Effect.succeed(answerOf({ task: null, record: null }, error)),
          ),
          Effect.orDie,
        ),
      )
      .handle("nextTimes", ({ payload }) =>
        recurring.nextTimes(payload.expression, payload.n).pipe(
          Effect.map((times) => ({ ...none, times })),
          Effect.catchTag("RecurringRefused", (error) =>
            Effect.succeed(answerOf({ times: [] }, error)),
          ),
          Effect.orDie,
        ),
      )
      .handle("check", ({ payload }) =>
        recurring.check(payload.cron, payload.text).pipe(
          Effect.as(none),
          Effect.catchTag("RecurringRefused", (error) => Effect.succeed(answerOf({}, error))),
          Effect.orDie,
        ),
      )
      .handle("directory", ({ payload }) =>
        recurring.directory(payload.id).pipe(
          Effect.map((text) => ({ text })),
          Effect.orDie,
        ),
      )
      .handle("run", () =>
        recurring.run.pipe(
          Effect.catch((error) =>
            Effect.logWarning("run the recurring tasks").pipe(
              Effect.annotateLogs({ error: String(error) }),
            ),
          ),
          Effect.as({}),
        ),
      );
  }),
);
