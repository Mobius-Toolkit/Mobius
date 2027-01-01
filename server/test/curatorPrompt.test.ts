import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Config, ConfigProvider, Effect, FileSystem, Layer, Path } from "effect";
import { SqlClient } from "effect/sql";
import type { CuratorPromptRequest } from "../src/api/CuratorPrompt.ts";
import {
  claudeMemoryDir,
  clip,
  CuratorPrompt,
  itemSection,
  maintenanceSection,
  requestsSection,
} from "../src/CuratorPrompt.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";
const retryPrefix = "You had no activity for 15 minutes. Tell Mobius your state.";

const services = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { file } = yield* testDatabase;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "mobius-home-" });
    return CuratorPrompt.layer.pipe(
      Layer.provideMerge(SqliteClient.layer({ filename: file })),
      Layer.provideMerge(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ MOBIUS_DB: file, HOME: home })),
      ),
      Layer.provideMerge(BunServices.layer),
    );
  }),
).pipe(Layer.provide(BunServices.layer));

const request = (over: Partial<typeof CuratorPromptRequest.Type> = {}) => ({
  session: 5,
  organization: "acme",
  repository: shop,
  skillRepository: false,
  skillsPrompt: "# Session files\n",
  retryPrefix,
  maintenance: { repository: shop, number: 0 },
  requests: [],
  ...over,
});

const old = "2026-10-01T00:00:00.000000000Z";
const at = (second: number) => `2026-10-02T00:00:${String(second).padStart(2, "0")}Z`;

const addSession = (role: string, issue: number | null, startedAt: string, reason: string | null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ id: number }>`
      INSERT INTO sessions (role, harness, model, organization, repository, workstream_repository, workstream, issue,
                            started_at, ended_at, end_reason)
      VALUES (${role}, 'fake', 'fake', 'acme', ${shop}, ${shop}, 12, ${issue}, ${startedAt},
              ${reason === null ? null : at(59)}, ${reason})
      RETURNING id`;
    return rows[0]?.id ?? 0;
  });

const addTranscript = (session: number, time: string, kind: string, row: object) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO transcript (session, time, kind, json) VALUES (${session}, ${time}, ${kind}, ${JSON.stringify(row)})`;
  });

const addChat = (author: string, text: string, time: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO chat_messages (organization, repository, workstream, author, time, text)
               VALUES ('acme', ${shop}, 12, ${author}, ${time}, ${text})`;
  });

const update = (sessionUpdate: string, fields: object) => ({
  update: { sessionUpdate, toolCallId: "c1", ...fields },
});

const addCall = (session: number, time: string, tool: string, args: object) =>
  addTranscript(session, time, "mcp_call", { tool, arguments: args, result: "ok" });

describe("the pure parts of CuratorPrompt", () => {
  it("replaces each character that is not a letter or a digit in the directory of the Claude Code memory", () => {
    assert.strictEqual(
      claudeMemoryDir("/Users/a", "/Users/a/.mobius/leads/O/R/230"),
      "/Users/a/.claude/projects/-Users-a--mobius-leads-O-R-230/memory",
    );
    assert.strictEqual(
      claudeMemoryDir("/home/john_doe", "/home/john_doe/my data/leads/O/my_repo/12"),
      "/home/john_doe/.claude/projects/-home-john-doe-my-data-leads-O-my-repo-12/memory",
    );
  });

  it("cuts a text of more than 1000 characters and marks the cut", () => {
    assert.strictEqual(clip(`  ${"a".repeat(1000)}  `), "a".repeat(1000));
    assert.strictEqual(clip("b".repeat(1001)), `${"b".repeat(1000)} (cut)`);
  });

  it("keeps the newest 20 items and tells how many it leaves out", () => {
    const items = Array.from({ length: 23 }, (_, i) => `item ${i}\n`);
    const section = itemSection("Title", "Intro.", items);
    assert.isTrue(
      section.startsWith("# Title\n\nIntro.\n\nMobius left out the 3 oldest items.\n\nitem 3\n"),
    );
    assert.isFalse(section.includes("item 2\n"));
    assert.strictEqual(itemSection("Title", "Intro.", []), "");
  });

  it("names the maintenance Workstream, and tells when the organization has none", () => {
    assert.strictEqual(
      maintenanceSection(shop, { repository: shop, number: 3 }),
      "# Maintenance Workstream\n\nThe maintenance Workstream is #3. Create task issues below it.\n\n",
    );
    assert.include(
      maintenanceSection(shop, { repository: "acme/other", number: 3 }),
      "is acme/other#3.",
    );
    assert.include(
      maintenanceSection(shop, { repository: "", number: 0 }),
      "The organization has no maintenance Workstream.",
    );
  });

  it("numbers the requests of the Owner", () => {
    assert.strictEqual(requestsSection([]), "");
    assert.strictEqual(
      requestsSection(["One.", "Two."]),
      "# Requests of the Owner\n\n## Request 1\n\nOne.\n\n## Request 2\n\nTwo.\n\n",
    );
  });
});

describe("CuratorPrompt", () => {
  it.effect("gives each kind of item of the sessions of the repository", () =>
    Effect.gen(function* () {
      const prompt = yield* CuratorPrompt;
      yield* addChat("Lead", "Lead reply alpha", at(1));
      yield* addChat("Owner", "Owner correction alpha", at(2));
      const implementer = yield* addSession("implementer", 41, at(0), "hung");
      yield* addCall(implementer, at(3), "cannot_do", { reason: "Cannot do alpha" });
      yield* addTranscript(implementer, at(4), "prompt", { text: `${retryPrefix}\n\nRetry alpha` });
      yield* addTranscript(implementer, at(5), "prompt", {
        text: `${retryPrefix}\n\nCheck beta`,
        check: true,
      });
      const lead = yield* addSession("lead", null, at(0), "done");
      yield* addCall(lead, at(6), "start_fix_round", { n: 41, findings: "Fix round alpha" });
      const reviewer = yield* addSession("reviewer", 41, at(0), "done");
      yield* addCall(reviewer, at(7), "submit_review", {
        body: "Review summary alpha",
        comments: [{ path: "plan.go", line: 7, body: "Finding alpha" }],
      });

      const { problems } = yield* prompt.sections(request());

      for (const part of [
        "# Messages of the Owner in the Lead chats",
        "Lead:\nLead reply alpha\n\nOwner:\nOwner correction alpha",
        "# Results of cannot_do",
        `## implementer, issue #41, ${at(3)}\n\nCannot do alpha`,
        "# Hung sessions",
        `, implementer, issue #41\n\nEnded at ${at(59)}.`,
        "# Retry prompts after a hang",
        "Retry alpha",
        "# Fix rounds that repeat",
        "## Issue #41, 2 fix rounds",
        `Findings of the Lead, ${at(6)}:\nFix round alpha`,
        `Findings of the Reviewer, ${at(7)}:\nReview summary alpha\n- plan.go:7: Finding alpha`,
        "# Review findings",
        "Review summary alpha\n- plan.go:7: Finding alpha",
      ]) {
        assert.include(problems, part);
      }
      assert.notInclude(problems, "Check beta");
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives no item of a session before the last done Curator", () =>
    Effect.gen(function* () {
      const prompt = yield* CuratorPrompt;
      const implementer = yield* addSession("implementer", 41, old, "hung");
      yield* addCall(implementer, old, "cannot_do", { reason: "Cannot do before" });
      yield* addSession("curator", null, "2026-10-01T12:00:00Z", "done");
      const later = yield* addSession("implementer", 42, at(0), "done");
      yield* addCall(later, at(1), "cannot_do", { reason: "Cannot do after" });

      const { problems } = yield* prompt.sections(request());

      assert.include(problems, "Cannot do after");
      assert.notInclude(problems, "Cannot do before");
    }).pipe(Effect.provide(services)),
  );

  it.effect("cuts a long text and leaves out the oldest items and the oldest fix rounds", () =>
    Effect.gen(function* () {
      const prompt = yield* CuratorPrompt;
      const implementer = yield* addSession("implementer", 41, at(0), "done");
      for (let i = 0; i < 22; i++) {
        yield* addCall(implementer, at(i), "cannot_do", {
          reason: i === 21 ? "x".repeat(1200) : `Reason ${i}`,
        });
      }
      const lead = yield* addSession("lead", null, at(0), "done");
      for (let i = 0; i < 8; i++) {
        yield* addCall(lead, at(i), "start_fix_round", { n: 7, findings: `Round ${i}` });
      }

      const { problems } = yield* prompt.sections(request());

      assert.include(problems, "Mobius left out the 2 oldest items.");
      assert.notInclude(problems, "Reason 1\n");
      assert.include(problems, `${"x".repeat(1000)} (cut)`);
      assert.include(problems, "## Issue #7, 8 fix rounds\n\nMobius left out the 2 oldest rounds.");
      assert.notInclude(problems, "Round 1\n");
      assert.include(problems, "Round 2\n");
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives the last 20 versions of the memory files, newest first", () =>
    Effect.gen(function* () {
      const prompt = yield* CuratorPrompt;
      const sql = yield* SqlClient.SqlClient;
      assert.strictEqual((yield* prompt.sections(request())).versions, "");
      yield* sql`INSERT INTO memory_versions (repository, file, time, author, reason, text)
                 VALUES (${shop}, 'shared', ${at(1)}, 'owner', '', 'A\n'),
                        (${shop}, 'shared', ${at(2)}, 'curator', 'Add: issue 41.', 'B\n')`;

      const { versions } = yield* prompt.sections(request());

      assert.strictEqual(
        versions,
        `# Last versions of the memory files\n\nThe time, the author, the file and the reason of each version, newest first.\n\n- ${at(2)}, curator, shared: Add: issue 41.\n- ${at(1)}, owner, shared: \n\n`,
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives the notes of the Leads that changed after the last done Curator", () =>
    Effect.gen(function* () {
      const prompt = yield* CuratorPrompt;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dataDir = path.dirname(yield* Config.String("MOBIUS_DB"));
      const twelve = path.join(dataDir, "leads", "acme", "shop", "12");
      yield* fs.makeDirectory(twelve, { recursive: true });
      yield* fs.writeFileString(path.join(twelve, "MEMORY.md"), "- Index of twelve.");
      yield* fs.writeFileString(path.join(twelve, "ignored.txt"), "- Not a note.");

      const { leads } = yield* prompt.sections(request());

      assert.strictEqual(
        leads,
        `# Notes of the Lead of Workstream 12\n\n## ${path.join(twelve, "MEMORY.md")}\n\n- Index of twelve.\n\n`,
      );

      yield* addSession("curator", null, "2099-01-01T00:00:00Z", "done");
      assert.strictEqual((yield* prompt.sections(request())).leads, "");
    }).pipe(Effect.provide(services)),
  );

  it.effect("writes a file of each session of the organization for the skill repository", () =>
    Effect.gen(function* () {
      const prompt = yield* CuratorPrompt;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const session = yield* addSession("implementer", 41, at(0), "done");
      yield* addTranscript(
        session,
        at(1),
        "update",
        update("tool_call", { title: "Run", kind: "execute", rawInput: { command: "make  fmt" } }),
      );
      yield* addTranscript(
        session,
        at(2),
        "update",
        update("tool_call_update", { rawInput: { command: "z".repeat(5000) } }),
      );
      yield* addTranscript(session, at(3), "update", update("agent_message_chunk", {}));

      const answer = yield* prompt.sections(request({ skillRepository: true }));

      const directory = path.join(
        path.dirname(yield* Config.String("MOBIUS_DB")),
        "scratch",
        "5",
        "sessions",
      );
      assert.strictEqual(
        answer.skills,
        `# Session files\n\nThe directory of the session files is ${directory}. It has 1 files.\n\n`,
      );
      const text = yield* fs.readFileString(path.join(directory, `${session}.txt`));
      assert.strictEqual(
        text,
        `Role: implementer\nRepository: ${shop}\nIssue: 41\n\nTitle: Run\nKind: execute\nInput: ${`{"command":"${"z".repeat(5000)}"}`.slice(0, 4000)} (cut)\n`,
      );
      assert.strictEqual((yield* prompt.sections(request())).skills, "");
    }).pipe(Effect.provide(services)),
  );
});
