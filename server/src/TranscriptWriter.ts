import { Context, DateTime, Effect, Layer, Predicate, Schema, Semaphore } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { GoSocket } from "./GoSocket.ts";
import { compact, Row } from "./transcript/Line.ts";

const JsonObject = Schema.Record(Schema.String, Schema.Json);
const isObject: (value: Schema.Json | undefined) => value is Schema.JsonObject =
  Schema.is(JsonObject);

const chunkKinds = ["agent_message_chunk", "agent_thought_chunk"];

interface Chunk {
  readonly id: number;
  readonly kind: string;
  readonly notification: Schema.JsonObject;
  readonly text: string;
}

const objectAt = (value: Schema.Json | undefined, key: string): Schema.JsonObject | undefined => {
  const found = isObject(value) ? value[key] : undefined;
  return isObject(found) ? found : undefined;
};

const stringAt = (value: Schema.JsonObject | undefined, key: string): string | undefined => {
  const found = value?.[key];
  return Predicate.isString(found) ? found : undefined;
};

const omit = (value: Schema.JsonObject, key: string): Schema.JsonObject =>
  Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));

// A tool_call_update keeps its output only in "content", and an available_commands_update has no list of commands.
// Each other update keeps the key order and the numbers that the agent sent.
const storedUpdate = (
  params: Schema.Json,
  notification: Schema.JsonObject,
  update: Schema.JsonObject | undefined,
  kind: string,
): string => {
  if (
    update === undefined ||
    (kind !== "available_commands_update" && kind !== "tool_call_update")
  ) {
    return JSON.stringify(params);
  }
  if (kind === "available_commands_update") {
    return compact({ ...notification, update: omit(update, "availableCommands") });
  }
  const meta = objectAt(update, "_meta");
  const claudeCode = objectAt(meta, "claudeCode");
  const stripped = omit(update, "rawOutput");
  return compact({
    ...notification,
    update:
      meta === undefined || claudeCode === undefined
        ? stripped
        : {
            ...stripped,
            _meta: { ...meta, claudeCode: omit(claudeCode, "toolResponse") },
          },
  });
};

const withText = (notification: Schema.JsonObject, text: string): Schema.JsonObject => {
  const update = objectAt(notification, "update") ?? {};
  const content = objectAt(update, "content") ?? {};
  return { ...notification, update: { ...update, content: { ...content, text } } };
};

export class TranscriptWriter extends Context.Service<
  TranscriptWriter,
  {
    // update adds the session/update of the session to the Transcript. A message chunk or a thought chunk that follows
    // a chunk of the same kind joins the row of that chunk. It gives the text of the row of the chunk after the update,
    // or "" when the update is no chunk.
    readonly update: (session: number, params: Schema.Json) => Effect.Effect<string, DatabaseError>;
    // add adds a row. folded tells that the row is the first prompt of the session. A prompt row ends the chunk.
    readonly add: (
      session: number,
      kind: typeof Row.Type.kind,
      json: string,
      folded: boolean,
    ) => Effect.Effect<void, DatabaseError>;
    readonly note: (session: number, text: string) => Effect.Effect<void, DatabaseError>;
    // check adds the note of a check and the prompt row with its text. The prompt row has the field check, so the list
    // of retry prompts of the Curator does not show it.
    readonly check: (
      session: number,
      note: string,
      text: string,
    ) => Effect.Effect<void, DatabaseError>;
    readonly forget: (session: number) => Effect.Effect<void>;
  }
>()("mobius/server/TranscriptWriter") {
  static readonly layer = Layer.effect(
    TranscriptWriter,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const goSocket = yield* GoSocket;
      const chunks = new Map<number, Chunk>();
      const lock = Semaphore.makeUnsafe(1);

      const insert = SqlSchema.findOne({
        Request: Schema.Struct({
          session: Schema.Int,
          time: Schema.String,
          kind: Row.fields.kind,
          json: Schema.String,
        }),
        Result: Row,
        execute: (row) =>
          sql`INSERT INTO transcript (session, time, kind, json) VALUES (${row.session}, ${row.time}, ${row.kind}, ${row.json}) RETURNING *`,
      });

      const replaceJson = SqlSchema.findOne({
        Request: Schema.Struct({ id: Schema.Int, json: Schema.String }),
        Result: Row,
        execute: (row) =>
          sql`UPDATE transcript SET json = ${row.json} WHERE id = ${row.id} RETURNING *`,
      });

      const insertRow = Effect.fn("TranscriptWriter.insertRow")(function* (
        session: number,
        kind: typeof Row.Type.kind,
        json: string,
      ) {
        const time = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
        return yield* insert({ session, time, kind, json });
      });

      const update = Effect.fn("TranscriptWriter.update")(
        function* (session: number, params: Schema.Json) {
          const notification = isObject(params) ? params : {};
          const body = objectAt(notification, "update");
          const kind = stringAt(body, "sessionUpdate") ?? "";
          const text = stringAt(objectAt(body, "content"), "text");
          const chunkText = chunkKinds.includes(kind) ? text : undefined;
          const previous = chunks.get(session);
          if (chunkText !== undefined && previous?.kind === kind) {
            const joined = previous.text + chunkText;
            const merged = withText(previous.notification, joined);
            const row = yield* replaceJson({ id: previous.id, json: compact(merged) });
            chunks.set(session, { ...previous, notification: merged, text: joined });
            yield* goSocket.publishTranscriptRow(row, false);
            return joined;
          }
          const row = yield* insertRow(
            session,
            "update",
            storedUpdate(params, notification, body, kind),
          );
          chunks.delete(session);
          if (chunkText !== undefined) {
            chunks.set(session, { id: row.id, kind, notification, text: chunkText });
          }
          yield* goSocket.publishTranscriptRow(row, false);
          return chunkText ?? "";
        },
        lock.withPermits(1),
        Effect.mapError((cause) => new DatabaseError({ cause })),
      );

      const addRow = Effect.fnUntraced(function* (
        session: number,
        kind: typeof Row.Type.kind,
        json: string,
        folded: boolean,
      ) {
        const row = yield* insertRow(session, kind, json);
        if (kind === "prompt") {
          chunks.delete(session);
        }
        yield* goSocket.publishTranscriptRow(row, folded);
      });

      const add = Effect.fn("TranscriptWriter.add")(
        function* (session: number, kind: typeof Row.Type.kind, json: string, folded: boolean) {
          yield* addRow(session, kind, json, folded);
        },
        lock.withPermits(1),
        Effect.mapError((cause) => new DatabaseError({ cause })),
      );

      const note = Effect.fn("TranscriptWriter.note")(
        function* (session: number, text: string) {
          yield* addRow(session, "check", compact({ text }), false);
        },
        lock.withPermits(1),
        Effect.mapError((cause) => new DatabaseError({ cause })),
      );

      const check = Effect.fn("TranscriptWriter.check")(
        function* (session: number, noteText: string, text: string) {
          yield* addRow(session, "check", compact({ text: noteText }), false);
          yield* addRow(session, "prompt", compact({ text, check: true }), false);
        },
        lock.withPermits(1),
        Effect.mapError((cause) => new DatabaseError({ cause })),
      );

      const forget = (session: number) =>
        Effect.sync(() => {
          chunks.delete(session);
        });

      return TranscriptWriter.of({ update, add, note, check, forget });
    }),
  );
}
