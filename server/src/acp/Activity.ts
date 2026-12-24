import { Option, Schema } from "effect";

const Update = Schema.Struct({
  update: Schema.Struct({
    sessionUpdate: Schema.String,
    toolCallId: Schema.optional(Schema.String),
    status: Schema.optional(Schema.String),
  }),
});

const decodeUpdate = Schema.decodeUnknownOption(Update);

const workUpdates = [
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
];

// Activity is the time of the last work of the agent in the turn of a prompt, in milliseconds, and the tool calls that
// no update has ended. An update that is no work, for example a usage update, is no activity.
export class Activity {
  #last = 0;
  #open = new Set<string>();

  // begin starts the turn of a prompt at now.
  begin(now: number): void {
    this.#last = now;
    this.#open.clear();
  }

  touch(now: number): void {
    this.#last = now;
  }

  // note reads the params of a session/update notification that came at now.
  note(params: Schema.Json, now: number): void {
    const decoded = decodeUpdate(params);
    if (Option.isNone(decoded) || !workUpdates.includes(decoded.value.update.sessionUpdate)) {
      return;
    }
    const { sessionUpdate, toolCallId = "", status } = decoded.value.update;
    this.#last = now;
    if (sessionUpdate !== "tool_call" && sessionUpdate !== "tool_call_update") {
      return;
    }
    if (status === "completed" || status === "failed") {
      this.#open.delete(toolCallId);
    } else if (sessionUpdate === "tool_call") {
      this.#open.add(toolCallId);
    }
  }

  get last(): number {
    return this.#last;
  }

  get hasOpenCalls(): boolean {
    return this.#open.size > 0;
  }
}
