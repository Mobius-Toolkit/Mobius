import { Effect, Predicate, Schema } from "effect";

const shortLines = 3;
const shortChars = 300;
const mobiusPrefix = "mcp__mobius__";

export const Row = Schema.Struct({
  id: Schema.Int,
  session: Schema.Int,
  time: Schema.String,
  kind: Schema.Literals(["prompt", "update", "mcp_call", "error", "check"]),
  json: Schema.String,
});

const JsonObject = Schema.Record(Schema.String, Schema.MutableJson);
const ReadonlyJsonObject = Schema.Record(Schema.String, Schema.Json);
const Content = Schema.fromJsonString(JsonObject);
const isObject: (value: Schema.MutableJson | undefined) => value is Schema.MutableJsonObject =
  Schema.is(JsonObject);
const isReadonlyObject: (value: Schema.Json | undefined) => value is Schema.JsonObject =
  Schema.is(ReadonlyJsonObject);

type Json = Schema.MutableJson | undefined;

interface Text {
  text: string;
  harnessToolName: string;
  body: string;
  error: boolean;
}

const field = (value: Json, ...path: ReadonlyArray<string>): Json => {
  let current = value;
  for (const name of path) {
    if (!isObject(current)) {
      return undefined;
    }
    current = current[name];
  }
  return current;
};

const stringField = (value: Json, ...path: ReadonlyArray<string>): string => {
  const text = field(value, ...path);
  return Predicate.isString(text) ? text : "";
};

// A text with more than `lines` lines or more than 300 characters ends with "…".
const short = (text: string, lines: number): string => {
  const trimmed = text.trimEnd();
  const result = trimmed.split("\n").slice(0, lines).join("\n");
  const characters = Array.from(result);
  const cut = characters.length > shortChars ? characters.slice(0, shortChars).join("") : result;
  return cut === trimmed ? cut : `${cut}…`;
};

// The keys of an object are in the byte order, and the text has no space.
export const compact = (value: Schema.Json | undefined): string => {
  if (Array.isArray(value)) {
    return `[${value.map(compact).join(",")}]`;
  }
  if (isReadonlyObject(value)) {
    const members = Object.keys(value)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${compact(value[key])}`);
    return `{${members.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
};

// It gives the row with the data of each image block of the update replaced by its size, or undefined when the row has
// no image data.
const dropImageData = (content: typeof JsonObject.Type) => {
  const update = content.update;
  const blocks = field(content, "update", "content");
  if (!isObject(update) || !Array.isArray(blocks)) {
    return undefined;
  }
  const replaced = blocks.map((block) => {
    const image = field(block, "content");
    if (!isObject(block) || !isObject(image) || image.type !== "image") {
      return block;
    }
    const data = image.data;
    if (!Predicate.isString(data)) {
      return block;
    }
    const size = new TextEncoder().encode(data).length;
    return { ...block, content: { ...image, data: `<${size} bytes>` } };
  });
  return replaced.some((block, index) => block !== blocks[index])
    ? { ...content, update: { ...update, content: replaced } }
    : undefined;
};

const firstLine = (text: string): Pick<Text, "text" | "body"> => {
  const first = short(text, 1);
  return { text: first, body: first === text ? "" : text };
};

// Each Harness names a Mobius tool in other fields.
const mobiusTool = (update: Json): { tool: string; name: string } | undefined => {
  const meta = field(update, "_meta");
  if (stringField(meta, "mcp", "server") === "mobius") {
    const tool = field(meta, "mcp", "tool");
    if (!Predicate.isString(tool)) {
      return undefined;
    }
    const title = field(update, "title");
    return { tool, name: Predicate.isString(title) ? title : tool };
  }
  const candidates = [
    field(update, "title"),
    field(update, "name"),
    field(meta, "claudeCode", "toolName"),
    field(meta, "cognition.ai/toolName"),
    field(meta, "cognition.ai/inferenceToolName"),
  ];
  for (const name of candidates) {
    if (Predicate.isString(name) && name.startsWith(mobiusPrefix)) {
      return { tool: name.slice(mobiusPrefix.length), name };
    }
  }
  return undefined;
};

const toolOutput = (update: Json): string => {
  const blocks = field(update, "content");
  if (!Array.isArray(blocks)) {
    return "";
  }
  return blocks
    .map((block) => field(block, "content", "text"))
    .filter(Predicate.isString)
    .join("\n");
};

const chunk = (text: string, update: Json): Pick<Text, "text" | "body"> => {
  const content = field(update, "content", "text");
  return { text, body: Predicate.isString(content) ? short(content, shortLines) : "" };
};

const update = (value: Json): Pick<Text, "text" | "harnessToolName" | "body"> => {
  const kind = stringField(value, "sessionUpdate");
  switch (kind) {
    case "agent_message_chunk":
      return { ...chunk("message", value), harnessToolName: "" };
    case "agent_thought_chunk":
      return { ...chunk("thought", value), harnessToolName: "" };
    case "tool_call":
    case "tool_call_update": {
      const label = kind.replaceAll("_", " ");
      const title = field(value, "title");
      const mobius = mobiusTool(value);
      const output = toolOutput(value);
      const body = output === "" ? "" : short(output, shortLines);
      if (mobius !== undefined) {
        return { text: `mobius · ${mobius.tool}`, harnessToolName: mobius.name, body };
      }
      return {
        text: Predicate.isString(title) ? `${label} · ${short(title, 1)}` : label,
        harnessToolName: "",
        body,
      };
    }
    default:
      return { text: kind, harnessToolName: "", body: "" };
  }
};

const mcpCall = (value: Json): Text => {
  const failed = isObject(value) && Object.hasOwn(value, "error");
  const outcome = field(value, failed ? "error" : "result");
  const args = compact(field(value, "arguments"));
  const outcomeText = Predicate.isString(outcome) ? outcome : "";
  return {
    text: `mobius · ${stringField(value, "tool")}`,
    harnessToolName: "",
    body: short(`${args} → ${outcomeText}`, shortLines),
    error: failed,
  };
};

const textOf = (kind: typeof Row.Type.kind, value: Json): Text => {
  switch (kind) {
    case "prompt":
    case "check":
      return { harnessToolName: "", error: false, ...firstLine(stringField(value, "text")) };
    case "mcp_call":
      return mcpCall(value);
    case "error":
      return { harnessToolName: "", error: true, ...firstLine(stringField(value, "message")) };
    case "update":
      return { error: false, ...update(field(value, "update")) };
  }
};

// raw is the stored text of the row, with the data of each image replaced by its size.
export const lineOf = Effect.fn("lineOf")(function* (row: typeof Row.Type, folded: boolean) {
  const content = yield* Schema.decodeEffect(Content)(row.json);
  const withoutImageData = dropImageData(content);
  return {
    id: row.id,
    session: row.session,
    time: row.time,
    kind: row.kind,
    ...textOf(row.kind, content),
    folded,
    raw: withoutImageData === undefined ? row.json : compact(withoutImageData),
  };
});
