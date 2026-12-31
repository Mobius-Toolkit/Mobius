import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import type { AskRequest, Withdrawn } from "./api/Notices.ts";
import { Inbox } from "./Inbox.ts";
import type { GoSocketError } from "./GoSocket.ts";

const refused = (text: string) => ({ text: "", refused: text });

const blank = (text: string) => text.trim() === "";

const refusalOf = (request: typeof AskRequest.Type) => {
  if (blank(request.text)) {
    return "text must not be empty.";
  }
  for (const question of request.questions) {
    if (blank(question.text)) {
      return "The text of a question must not be empty.";
    }
    if (question.options.length < 2) {
      return "A question needs 2 options or more.";
    }
    if (question.options.some((option) => blank(option.title))) {
      return "The title of an option must not be empty.";
    }
  }
  return "";
};

export class CoordinatorAsk extends Context.Service<
  CoordinatorAsk,
  {
    // ask replaces the open question item of the Coordinator chat of the organization with a new question item. The
    // answer of the Owner arrives later as a chat message.
    readonly ask: (
      request: typeof AskRequest.Type,
    ) => Effect.Effect<typeof Withdrawn.Type, DatabaseError | GoSocketError>;
  }
>()("mobius/server/CoordinatorAsk") {
  static readonly layer = Layer.effect(
    CoordinatorAsk,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const inbox = yield* Inbox;

      const openQuestions = SqlSchema.findAll({
        Request: Schema.String,
        Result: Schema.Struct({ id: Schema.Int }),
        execute: (organization) => sql`
          SELECT id FROM inbox_items
          WHERE kind = 'question' AND repository = '' AND issue = 0 AND organization = ${organization}
            AND dismissed_at IS NULL
          ORDER BY id`,
      });

      const ask = Effect.fn("CoordinatorAsk.ask")(function* (request: typeof AskRequest.Type) {
        const refusal = refusalOf(request);
        if (refusal !== "") {
          return refused(refusal);
        }
        for (const item of yield* openQuestions(request.organization)) {
          yield* inbox.dismiss(item.id);
        }
        const first = request.questions[0];
        const [title = ""] = (first === undefined ? request.text : first.text).trim().split("\n");
        const { id } = yield* inbox.addQuestion({
          kind: "question",
          organization: request.organization,
          repository: "",
          workstreamRepository: "",
          workstream: 0,
          issue: 0,
          pullRequest: 0,
          title,
          link: "",
          merging: 0,
          reason: "The Coordinator asks a question",
          text: request.text,
          questions:
            request.questions.length === 0
              ? ""
              : JSON.stringify(
                  request.questions.map((question) => ({
                    text: question.text,
                    multiple: question.multiple,
                    options: question.options.map((option) => ({
                      title: option.title,
                      details: option.details,
                    })),
                  })),
                ),
        });
        return {
          text: `The question waits for the Owner. Its tray row is "${title}". In the chat, name the question by these words. Its ID is ${id}, only for withdraw. The answer arrives later as a chat message.`,
          refused: "",
        };
      });

      return CoordinatorAsk.of({
        ask: (request) =>
          ask(request).pipe(
            Effect.catchTags({
              SqlError: (cause) => Effect.fail(new DatabaseError({ cause })),
              SchemaError: (cause) => Effect.fail(new DatabaseError({ cause })),
            }),
          ),
      });
    }),
  );
}
