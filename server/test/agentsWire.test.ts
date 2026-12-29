import { SqliteClient } from "@effect/sql-sqlite-bun";
import { BunServices } from "@effect/platform-bun";
import { assert, layer } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";
import { ActiveAgents } from "../src/api/Agents.ts";
import { TestServer, testServer } from "./testServer.ts";

const started = "2026-10-04T10:00:00Z";

const Seeded = Layer.effect(
  TestServer,
  Effect.gen(function* () {
    const server = yield* testServer;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO workstreams (id, repository, number, state, title)
        VALUES (1, 'owner/shop', 12, 'open', 'Integrate loyalty plans')`;
      yield* sql`INSERT INTO issues (id, repository, number, title, body, state, author, workstream)
        VALUES (1, 'owner/shop', 41, 'Add plan model', '', 'open', 'owner', 1)`;
      yield* sql`INSERT INTO tasks (repository, workstream_repository, issue, workstream, state, dispatched_at, pull_request)
        VALUES ('owner/shop', 'owner/shop', 41, 12, 'working', ${started}, 42)`;
      yield* sql`INSERT INTO harness_pauses (harness, paused_until, reason)
        VALUES ('claude-code', '2026-10-04T12:00:00.5Z', 'limit')`;
      yield* sql`INSERT INTO sessions (id, role, harness, model, effort, organization, repository, workstream_repository, workstream, issue, parent, started_at, ended_at, queue_reason, queue_wait)
        VALUES
          (1, 'lead_chat', 'claude-code', 'opus', 'high', 'owner', 'owner/shop', 'owner/shop', 12, NULL, NULL, ${started}, NULL, NULL, NULL),
          (2, 'lead_chat', 'claude-code', 'opus', NULL, 'owner', 'owner/shop', 'owner/shop', 13, NULL, NULL, ${started}, NULL, 'waits for the end of a limit', 'paused'),
          (3, 'coordinator', 'claude-code', 'opus', NULL, 'owner', '', '', 0, NULL, NULL, ${started}, NULL, NULL, NULL),
          (4, 'triager', 'devin', 'swe', NULL, 'owner', 'owner/shop', 'owner/shop', 12, NULL, NULL, ${started}, NULL, NULL, 'slot'),
          (5, 'implementer', 'devin', 'swe', NULL, 'owner', 'owner/shop', 'owner/shop', 12, 41, 1, ${started}, NULL, NULL, 'local_check'),
          (6, 'researcher', 'devin', 'swe', NULL, 'owner', 'owner/shop', 'owner/shop', 12, NULL, NULL, ${started}, NULL, 'no free researcher slot (1/1)', 'slot'),
          (7, 'implementer', 'devin', 'swe', NULL, 'owner', 'owner/shop', 'owner/shop', 12, 41, NULL, ${started}, ${started}, NULL, NULL),
          (8, 'lead_event', 'devin', 'swe', NULL, 'owner', 'owner/shop', 'owner/shop', 12, NULL, NULL, ${started}, NULL, NULL, NULL)`;
      yield* sql`INSERT INTO kept_sessions (task_id, session, acp_session, kept_until)
        VALUES (1, 5, 'acp-5', '2026-10-04T11:00:00Z')`;
    }).pipe(Effect.provide(SqliteClient.layer({ filename: server.file })));
    server.fakeGo.setAgentsMemory({
      maxes: { lead_chat: 8, implementer: 3, researcher: 1 },
      writing: [{ organization: "owner", repository: "owner/shop", workstream: 12 }],
    });
    return server;
  }),
).pipe(Layer.provide(BunServices.layer));

const Body = Schema.Struct({ data: ActiveAgents });

// The layer waits for a real process, so it runs with the real clock.
layer(Seeded, { excludeTestServices: true })("the active agent list of the Bun process", (it) => {
  const groups = Effect.gen(function* () {
    const server = yield* TestServer;
    const response = yield* server.client.get("/api/agents");
    assert.strictEqual(response.status, 200);
    return (yield* HttpClientResponse.schemaBodyJson(Body)(response)).data.groups;
  });

  it.effect(
    "gives one group for each Role in order, with the max of Go and the open sessions",
    () =>
      Effect.gen(function* () {
        const found = yield* groups;
        assert.deepStrictEqual(
          found.map((group) => [group.name, group.count, group.max, group.agents.length]),
          [
            ["Lead", 0, 8, 2],
            ["Coordinator", 0, 0, 1],
            ["Triager", 0, 0, 1],
            ["Implementer", 0, 3, 1],
            ["Researcher", 0, 1, 1],
            ["Reviewer", 0, 0, 0],
            ["Judge", 0, 0, 0],
            ["Curator", 0, 0, 0],
            ["Diagnoser", 0, 0, 0],
            ["Operator", 0, 0, 0],
          ],
        );
      }),
  );

  it.effect("tells a chat session as working only while its chat writes and it does not wait", () =>
    Effect.gen(function* () {
      const [lead, coordinator] = (yield* groups).slice(0, 2);
      assert.deepStrictEqual(
        lead.agents.map((row) => [
          row.agent.id,
          row.agent.working,
          row.agent.name,
          row.agent.title,
        ]),
        [
          [1, true, "Lead", "chat session"],
          [2, false, "Lead", "chat session"],
        ],
      );
      assert.deepStrictEqual(
        coordinator.agents.map((row) => [row.agent.working, row.agent.name]),
        [[false, "Coordinator"]],
      );
    }),
  );

  it.effect("gives the title of the Workstream, the issue and the pull request of a row", () =>
    Effect.gen(function* () {
      const [row] = (yield* groups)[3].agents;
      assert.deepStrictEqual(
        [row.workstreamTitle, row.issueTitle, row.pullRequest, row.agent.issueTitle],
        ["Integrate loyalty plans", "Add plan model", 42, "Add plan model"],
      );
      const [researcher] = (yield* groups)[4].agents;
      assert.deepStrictEqual(
        [researcher.workstreamTitle, researcher.issueTitle, researcher.pullRequest],
        ["Integrate loyalty plans", null, null],
      );
    }),
  );

  it.effect(
    "gives the wait, the pause end, the kept time and the name of a Role with no title",
    () =>
      Effect.gen(function* () {
        const found = yield* groups;
        const waiting = found[0].agents[1].agent;
        assert.deepStrictEqual(
          [waiting.wait, waiting.queueReason, waiting.pausedUntil],
          ["paused", "waits for the end of a limit", "2026-10-04T12:00:00.5Z"],
        );
        const triager = found[2].agents[0].agent;
        assert.deepStrictEqual(
          [triager.name, triager.title, triager.working],
          ["Triager", "owner/shop", false],
        );
        const implementer = found[3].agents[0].agent;
        assert.deepStrictEqual(
          [
            implementer.name,
            implementer.title,
            implementer.working,
            implementer.keptUntil,
            implementer.parent,
            implementer.effort,
          ],
          ["implementer", "", true, "2026-10-04T11:00:00Z", 1, ""],
        );
        assert.strictEqual(found[0].agents[0].agent.effort, "high");
      }),
  );

  it.effect("gives no ended session and no session of a Role that is not in a group", () =>
    Effect.gen(function* () {
      const ids = (yield* groups).flatMap((group) => group.agents.map((row) => row.agent.id));
      assert.deepStrictEqual(
        ids.toSorted((a, b) => a - b),
        [1, 2, 3, 4, 5, 6],
      );
    }),
  );
});
