import {
  Array as Arr,
  Config,
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Order,
  Path,
  Schema,
} from "effect";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import { CuratorPromptFailed, type CuratorPromptRequest } from "./api/CuratorPrompt.ts";
import type { CuratorPromptAnswer } from "./api/CuratorPrompt.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import { eventRef } from "./DeploymentTodos.ts";

// curatorMaxText is the maximum number of characters of the text of one item in the prompt of the Curator.
const curatorMaxText = 1000;
// curatorMaxItems is the maximum number of items of each kind in the prompt of the Curator.
const curatorMaxItems = 20;
// curatorCut ends the text of an item that was cut to curatorMaxText characters.
const curatorCut = " (cut)";
// curatorRepeatedFixRounds is the number of fix rounds of a task from which the Curator gets the task.
const curatorRepeatedFixRounds = 2;
// curatorMaxRounds is the maximum number of rounds of one task in the prompt of the Curator.
const curatorMaxRounds = 6;
// curatorMaxInput is the maximum number of characters of the input of a tool call in a session file.
const curatorMaxInput = 4000;

const zeroTime = "0001-01-01T00:00:00Z";

const cut = (text: string, max: number) => {
  const characters = Array.from(text);
  return characters.length <= max ? text : characters.slice(0, max).join("") + curatorCut;
};

// clip cuts text to curatorMaxText characters and marks the cut.
export const clip = (text: string) => cut(text.trim(), curatorMaxText);

const whose = (role: string, issue: number | null) =>
  issue === null ? role : `${role}, issue #${issue}`;

const problemItem = (heading: string, text: string) => `## ${heading}\n\n${text}\n\n`;

// itemSection gives the items as a prompt section, oldest first. It keeps the newest curatorMaxItems items and tells
// how many older items it leaves out.
export const itemSection = (title: string, intro: string, items: ReadonlyArray<string>) => {
  if (items.length === 0) {
    return "";
  }
  const left = Math.max(0, items.length - curatorMaxItems);
  const leftOut = left > 0 ? `Mobius left out the ${left} oldest items.\n\n` : "";
  return `# ${title}\n\n${intro}\n\n${leftOut}${items.slice(left).join("")}`;
};

// claudeMemoryDir gives the directory of the Claude Code memory of the Lead with the directory leadDir.
export const claudeMemoryDir = (home: string, leadDir: string) =>
  `${home}/.claude/projects/${leadDir.replaceAll(/[^a-zA-Z0-9]/g, "-")}/memory`;

export const maintenanceSection = (
  repository: string,
  workstream: { readonly repository: string; readonly number: number },
) =>
  workstream.number === 0
    ? "# Maintenance Workstream\n\nThe organization has no maintenance Workstream. You have no tool to create task issues.\n\n"
    : `# Maintenance Workstream\n\nThe maintenance Workstream is ${eventRef(repository, workstream.repository, workstream.number)}. Create task issues below it.\n\n`;

export const requestsSection = (requests: ReadonlyArray<string>) =>
  requests.length === 0
    ? ""
    : `# Requests of the Owner\n\n${requests.map((text, i) => `## Request ${i + 1}\n\n${text}\n\n`).join("")}`;

const Comment = Schema.Struct({
  path: Schema.optional(Schema.String),
  line: Schema.optional(Schema.Number),
  body: Schema.optional(Schema.String),
});

const ToolCall = Schema.Union([
  Schema.Struct({
    tool: Schema.Literal("cannot_do"),
    arguments: Schema.Struct({ reason: Schema.optional(Schema.String) }),
  }),
  Schema.Struct({
    tool: Schema.Literal("submit_review"),
    arguments: Schema.Struct({
      body: Schema.optional(Schema.String),
      comments: Schema.optional(Schema.NullOr(Schema.Array(Comment))),
    }),
  }),
  Schema.Struct({
    tool: Schema.Literal("start_fix_round"),
    arguments: Schema.Struct({
      n: Schema.optional(Schema.Number),
      findings: Schema.optional(Schema.String),
    }),
  }),
]);
const decodeToolCall = Schema.decodeUnknownEffect(Schema.fromJsonString(ToolCall));

const ToolCallUpdate = Schema.Struct({
  update: Schema.Struct({
    toolCallId: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    kind: Schema.optional(Schema.String),
    rawInput: Schema.optional(Schema.Json),
  }),
});
const decodeToolCallUpdate = Schema.decodeUnknownEffect(Schema.fromJsonString(ToolCallUpdate));

interface Call {
  title: string;
  kind: string;
  input: Schema.Json | undefined;
}

const databaseError = (cause: SqlError.SqlError | Schema.SchemaError) =>
  new DatabaseError({ cause });

const filesystemError = (error: { readonly message: string }) =>
  new CuratorPromptFailed({ error: error.message });

const byName = Order.mapInput(Order.String, (entry: { readonly name: string }) => entry.name);

export class CuratorPrompt extends Context.Service<
  CuratorPrompt,
  {
    // sections gives the prompt sections of the Curator session that Bun builds. The Curator of the skill repository
    // also gets a file of each session of the organization in its scratch directory.
    readonly sections: (
      request: typeof CuratorPromptRequest.Type,
    ) => Effect.Effect<typeof CuratorPromptAnswer.Type, DatabaseError | CuratorPromptFailed>;
  }
>()("mobius/server/CuratorPrompt") {
  static readonly layer = Layer.effect(
    CuratorPrompt,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databaseFile = yield* Config.String("MOBIUS_DB");
      const home = yield* Config.String("HOME").pipe(Config.withDefault(""));
      const dataDir = path.dirname(databaseFile);

      const findLastDoneCuratorStart = SqlSchema.findOneOption({
        Request: Schema.String,
        Result: Schema.Struct({ startedAt: Schema.String }),
        execute: (repository) => sql`
          SELECT started_at AS startedAt FROM sessions
          WHERE repository = ${repository} AND role = 'curator' AND end_reason = 'done'
          ORDER BY julianday(started_at) DESC LIMIT 1`,
      });

      const listVersions = SqlSchema.findAll({
        Request: Schema.String,
        Result: Schema.Struct({
          time: Schema.String,
          author: Schema.String,
          file: Schema.String,
          reason: Schema.String,
        }),
        execute: (repository) => sql`
          SELECT time, author, file, reason FROM memory_versions WHERE repository = ${repository}
          ORDER BY id DESC LIMIT 20`,
      });

      const listOwnerMessages = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, since: Schema.String }),
        Result: Schema.Struct({
          workstream: Schema.Int,
          time: Schema.String,
          text: Schema.String,
          leadText: Schema.String,
        }),
        execute: ({ repository, since }) => sql`
          SELECT m.workstream, m.time, m.text,
                 CAST(COALESCE((SELECT p.text FROM chat_messages p
                                WHERE p.organization = m.organization AND p.repository = m.repository AND p.workstream = m.workstream
                                  AND p.id < m.id AND p.author IN ('Lead', 'tell_owner')
                                ORDER BY p.id DESC LIMIT 1), '') AS TEXT) AS leadText
          FROM chat_messages m
          WHERE m.repository = ${repository} AND m.author = 'Owner' AND m.display_only = 0
            AND julianday(m.time) > julianday(CAST(${since} AS TEXT))
          ORDER BY m.id`,
      });

      const listToolCalls = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, since: Schema.String }),
        Result: Schema.Struct({
          role: Schema.String,
          issue: Schema.NullOr(Schema.Int),
          time: Schema.String,
          json: Schema.String,
        }),
        execute: ({ repository, since }) => sql`
          SELECT s.role, s.issue, t.time, t.json FROM transcript t
          JOIN sessions s ON s.id = t.session
          WHERE s.repository = ${repository} AND s.role <> 'curator' AND t.kind = 'mcp_call'
            AND julianday(t.time) > julianday(CAST(${since} AS TEXT))
            AND json_extract(t.json, '$.tool') IN ('cannot_do', 'submit_review', 'start_fix_round')
            AND json_extract(t.json, '$.error') IS NULL
          ORDER BY t.id`,
      });

      const listHungSessions = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, since: Schema.String }),
        Result: Schema.Struct({
          id: Schema.Int,
          role: Schema.String,
          issue: Schema.NullOr(Schema.Int),
          endedAt: Schema.NullOr(Schema.String),
        }),
        execute: ({ repository, since }) => sql`
          SELECT id, role, issue, ended_at AS endedAt FROM sessions
          WHERE repository = ${repository} AND role <> 'curator' AND end_reason = 'hung'
            AND julianday(ended_at) > julianday(CAST(${since} AS TEXT))
          ORDER BY id`,
      });

      const listRetryPrompts = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          since: Schema.String,
          prefix: Schema.String,
        }),
        Result: Schema.Struct({
          role: Schema.String,
          issue: Schema.NullOr(Schema.Int),
          time: Schema.String,
          text: Schema.String,
        }),
        execute: ({ repository, since, prefix }) => sql`
          SELECT s.role, s.issue, t.time, CAST(json_extract(t.json, '$.text') AS TEXT) AS text FROM transcript t
          JOIN sessions s ON s.id = t.session
          WHERE s.repository = ${repository} AND s.role <> 'curator' AND t.kind = 'prompt'
            AND julianday(t.time) > julianday(CAST(${since} AS TEXT))
            AND json_extract(t.json, '$.check') IS NULL
            AND substr(json_extract(t.json, '$.text'), 1, length(CAST(${prefix} AS TEXT))) = CAST(${prefix} AS TEXT)
          ORDER BY t.id`,
      });

      const listSessionsEnded = SqlSchema.findAll({
        Request: Schema.Struct({ organization: Schema.String, since: Schema.String }),
        Result: Schema.Struct({
          id: Schema.Int,
          role: Schema.String,
          repository: Schema.String,
          issue: Schema.NullOr(Schema.Int),
        }),
        execute: ({ organization, since }) => sql`
          SELECT id, role, repository, issue FROM sessions
          WHERE substr(repository, 1, length(${organization}) + 1) = ${organization} || '/'
            AND role <> 'curator' AND ended_at IS NOT NULL
            AND julianday(ended_at) > julianday(CAST(${since} AS TEXT))
          ORDER BY id`,
      });

      const listToolCallUpdates = SqlSchema.findAll({
        Request: Schema.Int,
        Result: Schema.Struct({ json: Schema.String }),
        execute: (session) => sql`
          SELECT json FROM transcript
          WHERE session = ${session} AND kind = 'update'
            AND json_extract(json, '$.update.sessionUpdate') IN ('tool_call', 'tool_call_update')
          ORDER BY id`,
      });

      const ownerItems = Effect.fn("CuratorPrompt.ownerItems")(function* (
        repository: string,
        since: string,
      ) {
        const messages = yield* listOwnerMessages({ repository, since });
        return messages.map((message) => {
          const owner = `Owner:\n${clip(message.text)}`;
          const text =
            message.leadText === "" ? owner : `Lead:\n${clip(message.leadText)}\n\n${owner}`;
          return problemItem(`Workstream ${message.workstream}, ${message.time}`, text);
        });
      });

      // toolCallItems gives the items of the cannot_do calls, of the submit_review calls, and of the tasks with
      // repeated fix rounds.
      const toolCallItems = Effect.fn("CuratorPrompt.toolCallItems")(function* (
        repository: string,
        since: string,
      ) {
        const calls = yield* listToolCalls({ repository, since });
        const cannotDos: Array<string> = [];
        const reviews: Array<string> = [];
        const roundFindings = new Map<number, Array<string>>();
        const addRound = (issue: number, findings: string) => {
          roundFindings.set(issue, [...(roundFindings.get(issue) ?? []), findings]);
        };
        for (const call of calls) {
          const row = yield* decodeToolCall(call.json);
          const heading = `${whose(call.role, call.issue)}, ${call.time}`;
          if (row.tool === "cannot_do") {
            cannotDos.push(problemItem(heading, clip(row.arguments.reason ?? "")));
          } else if (row.tool === "submit_review") {
            const comments = row.arguments.comments ?? [];
            const text =
              (row.arguments.body ?? "") +
              comments.map((c) => `\n- ${c.path ?? ""}:${c.line ?? 0}: ${c.body ?? ""}`).join("");
            reviews.push(problemItem(heading, clip(text)));
            if (call.issue !== null && comments.length > 0) {
              addRound(call.issue, `Findings of the Reviewer, ${call.time}:\n${clip(text)}`);
            }
          } else {
            addRound(
              row.arguments.n ?? 0,
              `Findings of the Lead, ${call.time}:\n${clip(row.arguments.findings ?? "")}`,
            );
          }
        }
        const fixRounds: Array<string> = [];
        for (const [issue, all] of roundFindings) {
          if (all.length < curatorRepeatedFixRounds) {
            continue;
          }
          const left = Math.max(0, all.length - curatorMaxRounds);
          const note = left > 0 ? `Mobius left out the ${left} oldest rounds.\n\n` : "";
          fixRounds.push(
            problemItem(
              `Issue #${issue}, ${all.length} fix rounds`,
              note + all.slice(left).join("\n\n"),
            ),
          );
        }
        return { cannotDos, reviews, fixRounds };
      });

      // sessionProblems gives the items that show what went wrong in the sessions of the repository after since, as
      // prompt sections. The sections of the kinds with no item are not there.
      const sessionProblems = Effect.fn("CuratorPrompt.sessionProblems")(function* (
        repository: string,
        since: string,
        retryPrefix: string,
      ) {
        const owner = yield* ownerItems(repository, since);
        const { cannotDos, reviews, fixRounds } = yield* toolCallItems(repository, since);
        const hung = (yield* listHungSessions({ repository, since })).map((session) =>
          problemItem(
            `Session ${session.id}, ${whose(session.role, session.issue)}`,
            `Ended at ${session.endedAt ?? ""}.`,
          ),
        );
        const retries = (yield* listRetryPrompts({ repository, since, prefix: retryPrefix })).map(
          (prompt) =>
            problemItem(`${whose(prompt.role, prompt.issue)}, ${prompt.time}`, clip(prompt.text)),
        );
        return (
          itemSection(
            "Messages of the Owner in the Lead chats",
            "Each item has the last reply of the Lead before the message of the Owner, and the message.",
            owner,
          ) +
          itemSection(
            "Results of cannot_do",
            "Each item has the reason of an Implementer that could not do its task.",
            cannotDos,
          ) +
          itemSection(
            "Hung sessions",
            "Each item is a session that Mobius stopped after the last retry.",
            hung,
          ) +
          itemSection(
            "Retry prompts after a hang",
            "Each item is a prompt that Mobius sent to a session with no activity.",
            retries,
          ) +
          itemSection(
            "Fix rounds that repeat",
            "Each item is a task with two or more fix rounds. It has the findings of each round, from the Lead and from the Reviewer.",
            fixRounds,
          ) +
          itemSection("Review findings", "Each item is a review of the Reviewer.", reviews)
        );
      });

      const memoryHistory = Effect.fn("CuratorPrompt.memoryHistory")(function* (
        repository: string,
      ) {
        const versions = yield* listVersions(repository);
        if (versions.length === 0) {
          return "";
        }
        const lines = versions
          .map((v) => `- ${v.time}, ${v.author}, ${v.file}: ${v.reason}\n`)
          .join("");
        return `# Last versions of the memory files\n\nThe time, the author, the file and the reason of each version, newest first.\n\n${lines}\n`;
      });

      // readNotes gives the .md files of dir as prompt subsections, in the order of their names, and tells if a file
      // was modified after since. A missing dir has no file.
      const readNotes = Effect.fn("CuratorPrompt.readNotes")(function* (
        dir: string,
        sinceMillis: number,
      ) {
        const entries = yield* fs.readDirectoryEntries(dir).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed([]),
          ),
        );
        let text = "";
        let changed = false;
        for (const entry of Arr.sort(entries, byName)) {
          if (entry.type === "Directory" || !entry.name.endsWith(".md")) {
            continue;
          }
          const file = path.join(dir, entry.name);
          const info = yield* fs.stat(file);
          changed =
            changed || Option.exists(info.mtime, (modified) => modified.getTime() > sinceMillis);
          const content = (yield* fs.readFileString(file)).trim();
          if (content !== "") {
            text += `## ${file}\n\n${content}\n\n`;
          }
        }
        return { text, changed };
      });

      // leadMemories gives the .md files of each Lead of the repository as prompt sections. A Lead has a section only
      // when one of its files changed after since.
      const leadMemories = Effect.fn("CuratorPrompt.leadMemories")(function* (
        repository: string,
        sinceMillis: number,
      ) {
        const leads = path.join(dataDir, "leads", repository);
        const entries = yield* fs.readDirectoryEntries(leads).pipe(
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed([]),
          ),
        );
        let sections = "";
        for (const entry of Arr.sort(entries, byName)) {
          if (entry.type !== "Directory") {
            continue;
          }
          const dir = path.join(leads, entry.name);
          let files = "";
          let changed = false;
          for (const notes of [dir, claudeMemoryDir(home, dir)]) {
            const read = yield* readNotes(notes, sinceMillis);
            changed = changed || read.changed;
            files += read.text;
          }
          if (changed && files !== "") {
            sections += `# Notes of the Lead of Workstream ${entry.name}\n\n${files}`;
          }
        }
        return sections;
      });

      const sessionFile = Effect.fn("CuratorPrompt.sessionFile")(function* (session: {
        readonly id: number;
        readonly role: string;
        readonly repository: string;
        readonly issue: number | null;
      }) {
        const rows = yield* listToolCallUpdates(session.id);
        const calls = new Map<string, Call>();
        for (const row of rows) {
          const { update } = yield* decodeToolCallUpdate(row.json);
          const id = update.toolCallId ?? "";
          const call = calls.get(id) ?? { title: "", kind: "", input: undefined };
          calls.set(id, {
            title: update.title ?? call.title,
            kind: update.kind ?? call.kind,
            input:
              update.rawInput === undefined || update.rawInput === null
                ? call.input
                : update.rawInput,
          });
        }
        let text = `Role: ${session.role}\nRepository: ${session.repository}\n`;
        if (session.issue !== null) {
          text += `Issue: ${session.issue}\n`;
        }
        for (const call of calls.values()) {
          const input =
            call.input === undefined ? "" : cut(JSON.stringify(call.input), curatorMaxInput);
          text += `\nTitle: ${call.title}\nKind: ${call.kind}\nInput: ${input}\n`;
        }
        return text;
      });

      // skillsSection writes the session files of the Curator session to a directory below scratch/ and gives the
      // prompt section for them.
      const skillsSection = Effect.fn("CuratorPrompt.skillsSection")(function* (
        request: typeof CuratorPromptRequest.Type,
        since: string,
      ) {
        const sessions = yield* listSessionsEnded({ organization: request.organization, since });
        const directory = path.join(dataDir, "scratch", String(request.session), "sessions");
        yield* fs.makeDirectory(directory, { recursive: true, mode: 0o750 });
        for (const session of sessions) {
          yield* fs.writeFileString(
            path.join(directory, `${session.id}.txt`),
            yield* sessionFile(session),
            { mode: 0o600 },
          );
        }
        return `${request.skillsPrompt}\nThe directory of the session files is ${directory}. It has ${sessions.length} files.\n\n`;
      });

      const sections = Effect.fn("CuratorPrompt.sections")(
        function* (request: typeof CuratorPromptRequest.Type) {
          const started = yield* findLastDoneCuratorStart(request.repository);
          const since = Option.getOrElse(
            Option.map(started, (row) => row.startedAt),
            () => zeroTime,
          );
          const sinceMillis = Option.match(started, {
            onNone: () => Number.NEGATIVE_INFINITY,
            onSome: (row) =>
              Option.match(DateTime.make(row.startedAt), {
                onNone: () => Number.NaN,
                onSome: DateTime.toEpochMillis,
              }),
          });
          if (Number.isNaN(sinceMillis)) {
            return yield* Effect.fail(
              new CuratorPromptFailed({ error: `bad time of the last Curator: ${since}` }),
            );
          }
          const leads = yield* leadMemories(request.repository, sinceMillis);
          const problems = yield* sessionProblems(request.repository, since, request.retryPrefix);
          const versions = yield* memoryHistory(request.repository);
          const skills = request.skillRepository ? yield* skillsSection(request, since) : "";
          return {
            maintenance: maintenanceSection(request.repository, request.maintenance),
            requests: requestsSection(request.requests),
            skills,
            versions,
            problems,
            leads,
          };
        },
        Effect.catchTags({
          SqlError: databaseError,
          SchemaError: databaseError,
          PlatformError: filesystemError,
        }),
      );

      return CuratorPrompt.of({ sections });
    }),
  );
}
