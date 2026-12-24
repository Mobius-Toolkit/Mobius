import { Option, Schema } from "effect";
import type { SessionEvent } from "../api/Sessions.ts";
import { authStatusMethod, extensionAuthStatusMethod, parseAuthStatus } from "./AuthStatus.ts";

const Line = Schema.Struct({
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Json),
  id: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
});

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Line));

// Wire reads the lines that the agent wrote to its stdout, in their order. A session/update notification and an account
// notification that tells the account are events of the session: the session sends them to Mobius as they are, and the
// ACP connection never sees them, because the schemas of the SDK refuse the notifications that a newer agent sends. The
// order of the lines tells which events the agent wrote after the response of a prompt: they are late.
export class Wire {
  #events = 0;
  #promptId = "";
  #responded = false;
  #responseAt = 0;

  // note reads a line of the agent. It gives the event of the line, or none when the line is for the ACP connection.
  note(line: string): Option.Option<typeof SessionEvent.Type> {
    const message = decodeLine(line);
    if (Option.isNone(message)) {
      return Option.none();
    }
    const { method, params, id } = message.value;
    let event: Option.Option<typeof SessionEvent.Type> = Option.none();
    if (method === "session/update" && params !== undefined) {
      event = Option.some({
        type: "update",
        params,
        late: this.#responded,
        chunk: "",
        limited: false,
      });
    } else if (
      (method === authStatusMethod || method === extensionAuthStatusMethod) &&
      params !== undefined
    ) {
      event = parseAuthStatus(method, params).pipe(
        Option.map((status): typeof SessionEvent.Type => ({ type: "auth", ...status })),
      );
    } else if (
      method === undefined &&
      id != null &&
      String(id) === this.#promptId &&
      !this.#responded
    ) {
      this.#responded = true;
      this.#responseAt = this.#events;
    }
    if (Option.isSome(event)) {
      this.#events += 1;
    }
    return event;
  }

  // written notes the line that Mobius wrote to the stdin of the agent. The line holds one message.
  written(line: string): void {
    const message = decodeLine(line.trim());
    if (Option.isSome(message) && message.value.method === "session/prompt") {
      this.#promptId = String(message.value.id);
      this.#responded = false;
    }
  }

  // responseAt is the number of events before the response of the last prompt.
  get responseAt(): number {
    return this.#responseAt;
  }

  // events is the number of update events and auth events that note has seen.
  get events(): number {
    return this.#events;
  }
}
