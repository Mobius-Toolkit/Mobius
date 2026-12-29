import { Option, Predicate, Schema } from "effect";
import * as posix from "node:path/posix";
import type { Harness } from "../api/Sessions.ts";

const Leaf = Schema.optional(Schema.Json);

const Update = Schema.Struct({
  update: Schema.Struct({
    sessionUpdate: Leaf,
    toolCallId: Leaf,
    title: Leaf,
    kind: Leaf,
    _meta: Leaf,
    rawInput: Leaf,
    locations: Leaf,
  }),
});

const Meta = Schema.Struct({
  claudeCode: Schema.optional(Schema.Struct({ toolName: Leaf })),
  "cognition.ai/inferenceToolName": Leaf,
});

const RawInput = Schema.Struct({
  skill: Leaf,
  file_path: Leaf,
  command: Leaf,
  name: Leaf,
  AbsolutePath: Leaf,
  absolute_path: Leaf,
});

const Locations = Schema.Array(Schema.Struct({ path: Leaf }));

const decodeUpdate = Schema.decodeUnknownOption(Update);
const decodeMeta = Schema.decodeUnknownOption(Meta);
const decodeRawInput = Schema.decodeUnknownOption(RawInput);
const decodeLocations = Schema.decodeUnknownOption(Locations);

const text = (value: Schema.Json | undefined): string => (Predicate.isString(value) ? value : "");

export const skillDirectory = (harness: typeof Harness.Type): string =>
  harness === "claude-code" ? ".claude/skills" : ".agents/skills";

// viewedSkill gives the name of the skill whose SKILL.md in the skill folder of the session directory is the file, or an
// empty text for another file.
const viewedSkill = (harness: typeof Harness.Type, dir: string, file: string): string => {
  const folder = `${posix.join(dir, skillDirectory(harness))}/`;
  const cleaned = posix.normalize(file);
  if (!cleaned.startsWith(folder)) {
    return "";
  }
  const rest = cleaned.slice(folder.length);
  const slash = rest.indexOf("/");
  if (slash < 0 || rest.slice(slash + 1) !== "SKILL.md") {
    return "";
  }
  return rest.slice(0, slash);
};

// readSkill gives the name of the skill whose SKILL.md is the file of a file-read tool, or an empty text for another
// file. A relative path is in the directory of the session.
const readSkill = (harness: typeof Harness.Type, dir: string, file: string): string => {
  if (file === "") {
    return "";
  }
  return viewedSkill(harness, dir, posix.isAbsolute(file) ? file : posix.join(dir, file));
};

// A glob, a brace list, a shell variable and a quoted part are no skill name, so a command that reads many skill files
// gives no row for such a text.
const plainSkillName = (name: string): boolean => /^[A-Za-z0-9._-]+$/.test(name);

// pathEnd tells whether command[index] ends a path, so a path with more text after SKILL.md, for example SKILL.md.bak,
// is no skill file.
const pathEnd = (command: string, index: number): boolean =>
  index >= command.length || " \t\n\"'`)]},;|&<>".includes(command.charAt(index));

// pathStart tells whether command[index] starts a word. A relative skill path must start a word, so a file below another
// directory, for example ~/.agents/skills/x/SKILL.md, is no skill file of the session.
const pathStart = (command: string, index: number): boolean =>
  index === 0 || " \t\n\"'`=([{;|&<>,".includes(command.charAt(index - 1));

// commandSkill gives the name of the first skill whose SKILL.md a shell command names, or an empty text. The path is
// either below the skill folder of the session directory, or it starts with the skill folder as a relative path. The
// command is not parsed further.
const commandSkill = (harness: typeof Harness.Type, dir: string, command: string): string => {
  const folder = `${skillDirectory(harness)}/`;
  const absolute = `${posix.join(dir, skillDirectory(harness))}/`;
  let offset = 0;
  while (offset < command.length) {
    const index = command.indexOf("SKILL.md", offset);
    if (index < 0) {
      return "";
    }
    const end = index;
    offset = end + "SKILL.md".length;
    if (end === 0 || command.charAt(end - 1) !== "/") {
      continue;
    }
    const nameStart = command.lastIndexOf("/", end - 2) + 1;
    if (nameStart >= end - 1) {
      continue;
    }
    const name = command.slice(nameStart, end - 1);
    if (!pathEnd(command, offset) || !plainSkillName(name)) {
      continue;
    }
    const before = command.slice(0, nameStart);
    if (before.endsWith(absolute)) {
      return name;
    }
    let start = nameStart - folder.length;
    if (start < 0 || !before.endsWith(folder)) {
      continue;
    }
    if (start >= 2 && command.slice(start - 2, start) === "./") {
      start -= 2;
    }
    if (pathStart(command, start)) {
      return name;
    }
  }
  return "";
};

export interface SkillCall {
  readonly call: string;
  readonly skill: string;
}

// skillCall gives the skill that the first update of a tool call uses and the id of the call, or none. A skill use is the
// skill tool, a read of a SKILL.md in the skill folder of the session, or a shell command that names such a file.
export const skillCall = (
  harness: typeof Harness.Type,
  dir: string,
  params: Schema.Json,
): Option.Option<SkillCall> => {
  const decoded = decodeUpdate(params);
  if (Option.isNone(decoded)) {
    return Option.none();
  }
  const { update } = decoded.value;
  const kind = text(update.sessionUpdate);
  const meta = decodeMeta(update["_meta"]);
  const raw = decodeRawInput(update.rawInput);
  const input = Option.getOrElse(raw, () => ({
    skill: undefined,
    file_path: undefined,
    command: undefined,
    name: undefined,
    AbsolutePath: undefined,
    absolute_path: undefined,
  }));
  const read = () => readSkill(harness, dir, text(input.file_path));
  const run = () => commandSkill(harness, dir, text(input.command));
  let skill = "";
  switch (harness) {
    case "claude-code": {
      if (kind !== "tool_call" && kind !== "tool_call_update") {
        return Option.none();
      }
      const tool = Option.isSome(meta) ? text(meta.value.claudeCode?.toolName) : "";
      skill =
        tool === "Skill"
          ? text(input.skill)
          : tool === "Read"
            ? read()
            : tool === "Bash"
              ? run()
              : "";
      break;
    }
    case "devin": {
      if (kind !== "tool_call") {
        return Option.none();
      }
      const tool = Option.isSome(meta) ? text(meta.value["cognition.ai/inferenceToolName"]) : "";
      skill =
        tool === "skill"
          ? text(input.skill)
          : tool === "read"
            ? read()
            : tool === "exec"
              ? run()
              : "";
      break;
    }
    case "dsh": {
      if (kind !== "tool_call") {
        return Option.none();
      }
      const title = text(update.title);
      skill =
        title === "skill"
          ? text(input.name)
          : title === "read"
            ? read()
            : title === "bash"
              ? run()
              : "";
      break;
    }
    case "codex": {
      if (kind !== "tool_call") {
        return Option.none();
      }
      const tool = text(update.kind);
      if (tool === "read") {
        const locations = decodeLocations(update.locations);
        if (Option.isSome(locations) && locations.value.length === 1) {
          skill = readSkill(harness, dir, text(locations.value[0]?.path));
        }
      } else if (tool === "execute") {
        skill = run();
      }
      break;
    }
    case "antigravity": {
      if (kind !== "tool_call" || text(update.title) !== "Running view_file") {
        return Option.none();
      }
      skill = viewedSkill(harness, dir, text(input.AbsolutePath) || text(input.absolute_path));
      break;
    }
  }
  const call = text(update.toolCallId);
  return skill === "" ? Option.none() : Option.some({ call, skill });
};
