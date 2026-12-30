import { Context, DateTime, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";

const Question = Schema.Struct({
  id: Schema.Int,
  repository: Schema.String,
  issue: Schema.Int,
  title: Schema.String,
  time: Schema.String,
});

const Action = Schema.Struct({
  id: Schema.Int,
  tool: Schema.String,
  title: Schema.String,
  time: Schema.String,
});

const Key = Schema.Struct({
  organization: Schema.String,
  repository: Schema.String,
  workstream: Schema.Int,
});

interface Request {
  readonly id: number;
  readonly text: string;
  readonly title: string;
  readonly time: string;
}

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

export class OpenRequests extends Context.Service<
  OpenRequests,
  {
    // section gives the section of a first prompt with the open requests of the chat key: the open questions and the
    // pending actions that withdraw can close. The Lead chat also has its open questions on GitHub.
    readonly section: (key: typeof Key.Type) => Effect.Effect<string, DatabaseError>;
  }
>()("mobius/server/OpenRequests") {
  static readonly layer = Layer.effect(
    OpenRequests,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const coordinatorQuestions = SqlSchema.findAll({
        Request: Schema.String,
        Result: Question,
        execute: (organization) => sql`
          SELECT id, repository, issue, title, time FROM inbox_items
          WHERE kind = 'question' AND organization = ${organization} AND repository = '' AND issue = 0
            AND dismissed_at IS NULL
          ORDER BY id`,
      });

      const leadQuestions = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, workstream: Schema.Int }),
        Result: Question,
        execute: (key) => sql`
          SELECT id, repository, issue, title, time FROM inbox_items
          WHERE kind = 'question' AND workstream_repository = ${key.repository}
            AND workstream = ${key.workstream} AND issue <> 0 AND dismissed_at IS NULL
          ORDER BY id`,
      });

      const actions = SqlSchema.findAll({
        Request: Schema.Struct({ role: Schema.String, ...Key.fields }),
        Result: Action,
        execute: (key) => sql`
          SELECT inbox_items.id, pending_actions.tool, inbox_items.title, inbox_items.time
          FROM pending_actions
          JOIN inbox_items ON inbox_items.id = pending_actions.inbox_item
          WHERE pending_actions.role = ${key.role} AND pending_actions.organization = ${key.organization}
            AND pending_actions.repository = ${key.repository}
            AND pending_actions.workstream = ${key.workstream}
            AND pending_actions.state = 'pending' AND pending_actions.running = 0
            AND inbox_items.dismissed_at IS NULL
          ORDER BY inbox_items.id`,
      });

      const formatTime = Effect.fn("OpenRequests.formatTime")(function* (time: string) {
        const iso = DateTime.formatIso(
          yield* Schema.decodeEffect(Schema.DateTimeUtcFromString)(time),
        );
        return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
      });

      const section = Effect.fn("OpenRequests.section")(function* (key: typeof Key.Type) {
        const lead = key.workstream !== 0;
        const questions = yield* lead ? leadQuestions(key) : coordinatorQuestions(key.organization);
        const found: Array<Request> = questions.map((item) => ({
          id: item.id,
          text:
            item.issue === 0
              ? "question"
              : `question on ${item.repository === key.repository ? "" : item.repository}#${item.issue}`,
          title: item.title,
          time: item.time,
        }));
        for (const action of yield* actions({ role: lead ? "lead" : "coordinator", ...key })) {
          found.push({
            id: action.id,
            text: `action ${action.tool}`,
            title: action.title,
            time: action.time,
          });
        }
        found.sort((a, b) => a.id - b.id);
        let text = "# Open requests\n\n";
        if (found.length === 0) {
          text += "You have no open request.\n\n";
        }
        for (const request of found) {
          text += `- ${request.id} ${request.text} (${yield* formatTime(request.time)}): ${request.title}\n`;
        }
        return found.length > 0 ? `${text}\n` : text;
      });

      return OpenRequests.of({
        section: (key) => database(section(key)),
      });
    }),
  );
}
