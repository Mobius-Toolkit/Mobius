import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Option, type Schema } from "effect";
import { SqlClient } from "effect/sql";
import { skillCall } from "../src/acp/SkillUse.ts";
import { SessionSkills } from "../src/SessionSkills.ts";
import { testDatabase } from "./testDatabase.ts";

const dir = "/work/session";

const meta = (toolName: string) => ({ claudeCode: { toolName } });

const update = (fields: Schema.Json) => ({ sessionId: "s", update: fields });

const used = (
  harness: Parameters<typeof skillCall>[0],
  fields: Schema.Json,
): string | undefined => {
  const found = skillCall(harness, dir, update(fields));
  return Option.isSome(found) ? found.value.skill : undefined;
};

describe("the skill of a tool call", () => {
  it("reads the skill tool, a file read and a shell command of Claude Code", () => {
    assert.strictEqual(
      used("claude-code", {
        sessionUpdate: "tool_call",
        _meta: meta("Skill"),
        rawInput: { skill: "review" },
      }),
      "review",
    );
    assert.strictEqual(
      used("claude-code", {
        sessionUpdate: "tool_call_update",
        _meta: meta("Read"),
        rawInput: { file_path: `${dir}/.claude/skills/probe/SKILL.md` },
      }),
      "probe",
    );
    assert.strictEqual(
      used("claude-code", {
        sessionUpdate: "tool_call",
        _meta: meta("Bash"),
        rawInput: { command: "cat .claude/skills/probe/SKILL.md" },
      }),
      "probe",
    );
    assert.strictEqual(
      used("claude-code", { sessionUpdate: "agent_message_chunk", _meta: meta("Skill") }),
      undefined,
    );
  });

  it("takes a relative read path in the directory of the session", () => {
    assert.strictEqual(
      used("dsh", {
        sessionUpdate: "tool_call",
        title: "read",
        rawInput: { file_path: ".agents/skills/probe/SKILL.md" },
      }),
      "probe",
    );
    assert.strictEqual(
      used("dsh", {
        sessionUpdate: "tool_call",
        title: "read",
        rawInput: { file_path: ".agents/skills/probe/other.md" },
      }),
      undefined,
    );
  });

  it("reads a Devin skill and a DSH shell command", () => {
    assert.strictEqual(
      used("devin", {
        sessionUpdate: "tool_call",
        _meta: { "cognition.ai/inferenceToolName": "skill" },
        rawInput: { skill: "probe" },
      }),
      "probe",
    );
    assert.strictEqual(
      used("dsh", {
        sessionUpdate: "tool_call",
        title: "bash",
        rawInput: { command: `cat ${dir}/.agents/skills/probe/SKILL.md` },
      }),
      "probe",
    );
  });

  it("reads a Codex read of one file and a Codex shell command", () => {
    assert.strictEqual(
      used("codex", {
        sessionUpdate: "tool_call",
        kind: "read",
        locations: [{ path: `${dir}/.agents/skills/probe/SKILL.md` }],
      }),
      "probe",
    );
    assert.strictEqual(
      used("codex", {
        sessionUpdate: "tool_call",
        kind: "execute",
        rawInput: { command: "sed -n 1,5p ./.agents/skills/probe/SKILL.md" },
      }),
      "probe",
    );
  });

  it("reads an Antigravity view of a skill file with both names of the path field", () => {
    const inputs: ReadonlyArray<Schema.Json> = [
      { AbsolutePath: `${dir}/.agents/skills/probe/SKILL.md` },
      { absolute_path: `${dir}/.agents/skills/probe/SKILL.md` },
    ];
    for (const rawInput of inputs) {
      assert.strictEqual(
        used("antigravity", { sessionUpdate: "tool_call", title: "Running view_file", rawInput }),
        "probe",
      );
    }
    assert.strictEqual(
      used("antigravity", {
        sessionUpdate: "tool_call",
        title: "Running view_file",
        rawInput: { AbsolutePath: `${dir}/README.md` },
      }),
      undefined,
    );
  });

  it("gives no skill for a command with a glob, a longer file name or a path of another folder", () => {
    for (const command of [
      "cat .agents/skills/*/SKILL.md",
      "cat .agents/skills/probe/SKILL.md.bak",
      "cat ~/.agents/skills/probe/SKILL.md",
      "cat other/.agents/skills/probe/SKILL.md",
    ]) {
      assert.strictEqual(
        used("dsh", { sessionUpdate: "tool_call", title: "bash", rawInput: { command } }),
        undefined,
        command,
      );
    }
  });
});

const session = 4;

const services = SessionSkills.layer.pipe(
  Layer.provideMerge(
    Layer.unwrap(
      testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
    ),
  ),
  Layer.provideMerge(BunServices.layer),
);

const prepare = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* sql`INSERT INTO sessions (id, role, harness, model, organization, repository, workstream, started_at) VALUES (${session}, 'implementer', 'dsh', 'opus', 'owner', 'owner/shop', 12, '2026-10-05T00:00:00Z')`;
  yield* sql`INSERT INTO session_skills (session, organization, repository, role, harness, skill, copied_at) VALUES (${session}, 'owner', 'owner/shop', 'implementer', 'dsh', 'copied', '2026-10-05T00:00:00Z')`;
});

const call = (id: string, name: string) =>
  update({
    sessionUpdate: "tool_call",
    toolCallId: id,
    title: "skill",
    rawInput: { name },
  });

const uses = Effect.fn("uses")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly organization: string;
    readonly repository: string;
    readonly role: string;
    readonly harness: string;
    readonly skill: string;
    readonly source: string;
  }>`SELECT organization, repository, role, harness, skill, source FROM skill_uses WHERE session = ${session} ORDER BY id`;
});

describe("the skill use rows of a session", () => {
  it.effect("adds one row for each tool call, with the source of the skill", () =>
    Effect.gen(function* () {
      yield* prepare;
      const skills = yield* SessionSkills;

      yield* skills.note(session, "dsh", dir, call("c1", "copied"));
      yield* skills.note(session, "dsh", dir, call("c1", "copied"));
      yield* skills.note(session, "dsh", dir, call("c2", "own"));

      assert.deepStrictEqual(yield* uses(), [
        {
          organization: "owner",
          repository: "owner/shop",
          role: "implementer",
          harness: "dsh",
          skill: "copied",
          source: "mobius",
        },
        {
          organization: "owner",
          repository: "owner/shop",
          role: "implementer",
          harness: "dsh",
          skill: "own",
          source: "harness",
        },
      ]);
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds no row for an update that uses no skill", () =>
    Effect.gen(function* () {
      yield* prepare;
      const skills = yield* SessionSkills;

      yield* skills.note(
        session,
        "dsh",
        dir,
        update({ sessionUpdate: "tool_call", toolCallId: "c1", title: "bash", rawInput: {} }),
      );

      assert.deepStrictEqual(yield* uses(), []);
    }).pipe(Effect.provide(services)),
  );

  it.effect("adds a row again for a tool call id after the release of the session", () =>
    Effect.gen(function* () {
      yield* prepare;
      const skills = yield* SessionSkills;

      yield* skills.note(session, "dsh", dir, call("c1", "own"));
      yield* skills.release(session);
      yield* skills.note(session, "dsh", dir, call("c1", "own"));

      assert.strictEqual((yield* uses()).length, 2);
    }).pipe(Effect.provide(services)),
  );
});
