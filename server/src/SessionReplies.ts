import { Context, Duration, Effect, Layer, Option, Schema } from "effect";
import { GoSocket, GoSocketError } from "./GoSocket.ts";
import { SessionTurns } from "./SessionTurns.ts";

const Update = Schema.Struct({
  update: Schema.Struct({
    sessionUpdate: Schema.optional(Schema.String),
    status: Schema.optional(Schema.String),
    content: Schema.optional(
      Schema.Union([
        Schema.Struct({ text: Schema.optional(Schema.String) }),
        Schema.Array(Schema.Json),
      ]),
    ),
  }),
});

const decodeUpdate = Schema.decodeUnknownOption(Update);

export interface ReplyChat {
  readonly organization: string;
  readonly repository: string;
  readonly workstream: number;
}

interface State {
  prompted: boolean;
  reply: string;
  message: number;
  author: string;
  chat: ReplyChat;
}

export interface ReplyReading {
  readonly text: string;
  readonly hasChat: boolean;
}

export class SessionReplies extends Context.Service<
  SessionReplies,
  {
    // begin starts a prompt: the reply text and the chat message of the turn start empty.
    readonly begin: (session: number) => Effect.Effect<void>;
    // setAuthor sets the author of the chat messages of the reply text in chat, or "" for no chat message.
    readonly setAuthor: (session: number, author: string, chat: ReplyChat) => Effect.Effect<void>;
    readonly read: (session: number) => Effect.Effect<ReplyReading>;
    // note adds the content of an agent message chunk to the reply text, and to the chat when the session has an author.
    // While the turn is limited, it adds nothing: the Transcript keeps the raw text. A tool call starts a new reply text
    // and a new chat message. The first thought or tool call of a turn delivers the message of the Owner, and an agent
    // message chunk does not. A tool_call_update with the status "failed" or "cancelled" can come late, after the final
    // text, so it keeps the reply text.
    readonly note: (
      session: number,
      params: Schema.Json,
      turn: boolean,
      limited: boolean,
    ) => Effect.Effect<void, GoSocketError>;
    // release removes the state of the session after the Go server has had time to read the reply text of the last turn,
    // which it reads after the session ends.
    readonly release: (session: number) => Effect.Effect<void>;
    // move gives the state of the session to the new session row.
    readonly move: (from: number, to: number) => Effect.Effect<void>;
  }
>()("mobius/server/SessionReplies") {
  static readonly layer = Layer.effect(
    SessionReplies,
    Effect.gen(function* () {
      const go = yield* GoSocket;
      const turns = yield* SessionTurns;
      const states = new Map<number, State>();

      const stateOf = (session: number): State => {
        const found = states.get(session);
        if (found !== undefined) {
          return found;
        }
        const created = {
          prompted: false,
          reply: "",
          message: 0,
          author: "",
          chat: { organization: "", repository: "", workstream: 0 },
        };
        states.set(session, created);
        return created;
      };

      const begin = Effect.fn("SessionReplies.begin")((session: number) =>
        Effect.sync(() => {
          const state = stateOf(session);
          state.prompted = true;
          state.message = 0;
          state.reply = "";
        }),
      );

      const setAuthor = Effect.fn("SessionReplies.setAuthor")(
        (session: number, author: string, chat: ReplyChat) =>
          Effect.sync(() => {
            const state = stateOf(session);
            state.author = author;
            state.chat = chat;
          }),
      );

      const read = Effect.fn("SessionReplies.read")((session: number) =>
        Effect.sync(() => {
          const state = states.get(session);
          return { text: state?.reply ?? "", hasChat: (state?.author ?? "") !== "" };
        }),
      );

      const note = Effect.fn("SessionReplies.note")(function* (
        session: number,
        params: Schema.Json,
        turn: boolean,
        limited: boolean,
      ) {
        const state = stateOf(session);
        const decoded = decodeUpdate(params);
        if (!state.prompted || Option.isNone(decoded)) {
          return;
        }
        const { sessionUpdate: kind, status, content } = decoded.value.update;
        if (kind === "tool_call") {
          state.message = 0;
          state.reply = "";
        }
        if (kind === "tool_call_update" && status !== "failed" && status !== "cancelled") {
          state.reply = "";
        }
        if (kind !== "agent_message_chunk" || limited) {
          if (turn && !limited && (kind === "agent_thought_chunk" || kind === "tool_call")) {
            yield* turns.deliver(session);
          }
          return;
        }
        const text = content !== undefined && "text" in content ? (content.text ?? "") : "";
        state.reply += text;
        if (state.author === "") {
          return;
        }
        if (state.message !== 0) {
          yield* go.appendReplyMessage({ id: state.message, text });
          return;
        }
        state.message = yield* go.addReplyMessage({ ...state.chat, author: state.author, text });
      });

      const move = Effect.fn("SessionReplies.move")((from: number, to: number) =>
        Effect.sync(() => {
          const state = states.get(from);
          if (state !== undefined) {
            states.delete(from);
            states.set(to, state);
          }
        }),
      );

      const release = Effect.fn("SessionReplies.release")((session: number) =>
        Effect.sleep(Duration.minutes(1)).pipe(
          Effect.andThen(
            Effect.sync(() => {
              states.delete(session);
            }),
          ),
          Effect.forkDetach,
          Effect.asVoid,
        ),
      );

      return SessionReplies.of({ begin, setAuthor, read, note, move, release });
    }),
  );
}
