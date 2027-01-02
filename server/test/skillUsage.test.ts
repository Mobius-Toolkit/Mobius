import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { GoSocket, GoSocketError, type SkillRepository } from "../src/GoSocket.ts";
import { SkillUsage } from "../src/SkillUsage.ts";
import { testDatabase } from "./testDatabase.ts";

const skillRepository: typeof SkillRepository.Type = {
  found: true,
  folders: [
    {
      folder: "probe",
      description: "Probe the price.",
      roles: "implementer, reviewer",
      problems: [],
    },
    {
      folder: "repos/shop/probe",
      description: "Probe the shop.",
      roles: "reviewer",
      problems: ["the file has no frontmatter"],
    },
    { folder: "shared", description: "Share it.", roles: "all roles", problems: [] },
    { folder: "unused", description: "Nobody uses it.", roles: "all roles", problems: [] },
  ],
};

const names: Record<string, ReadonlyArray<string>> = { owner: ["old-skill", "repo-skill"] };

const fakeGoSocket = (found: boolean) =>
  Layer.succeed(
    GoSocket,
    GoSocket.of({
      skillRepository: () =>
        Effect.succeed(found ? skillRepository : { found: false, folders: [] }),
      skillNamesEver: (organization) =>
        names[organization] === undefined
          ? Effect.fail(new GoSocketError({ message: "no skill repository" }))
          : Effect.succeed(names[organization]),
      sendOutgoing: () => Effect.die("unused"),
      setCopiedIssueState: () => Effect.die("unused"),
      issueRepository: () => Effect.die("unused"),
      dispatchCiTask: () => Effect.die("unused"),
      startCiImplementer: () => Effect.die("unused"),
      publishCIStops: Effect.void,
      applyStateLabels: () => Effect.die("unused"),
      addStartedRecord: () => Effect.die("unused"),
      applyLevel: () => Effect.die("unused"),
      setLevel: () => Effect.die("unused"),
      creatorClosed: () => Effect.die("unused"),
      publishRecurringTasks: () => Effect.die("unused"),
      stopWorkstream: () => Effect.die("unused"),
      publishWorkstreams: Effect.void,
      publishPauses: Effect.void,
      publishSwitches: Effect.void,
      wakePoll: Effect.void,
      publishTranscriptRow: () => Effect.void,
      record: () => Effect.void,
      chatMessage: () => Effect.void,
      addReplyMessage: () => Effect.succeed(0),
      appendReplyMessage: () => Effect.void,
      deliver: () => Effect.void,
      sessionEnded: () => Effect.void,
      agentsMemory: Effect.succeed({ maxes: {}, writing: [] }),
      toolsList: () => Effect.succeed([]),
      toolsCall: () => Effect.succeed({ content: "", isError: false }),
      ghToken: () => Effect.succeed(""),
    }),
  );

const services = (found: boolean) =>
  SkillUsage.layer.pipe(
    Layer.provideMerge(fakeGoSocket(found)),
    Layer.provideMerge(
      Layer.unwrap(
        testDatabase.pipe(Effect.map(({ file }) => SqliteClient.layer({ filename: file }))),
      ),
    ),
    Layer.provideMerge(BunServices.layer),
  );

const day = 24 * 60 * 60 * 1000;
const now = Date.parse("2027-02-01T12:00:00Z");
const at = (offset: number) => new Date(now + offset).toISOString();

const seedSessions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forEach(
    [1, 2, 3],
    (id) =>
      sql`INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at, organization)
          VALUES (${id}, 'implementer', 'claude-code', 'opus', 'owner/shop', 12, '2027-01-01T00:00:00Z', 'owner')`,
    { discard: true },
  );
});

const copy = (
  session: number,
  organization: string,
  repository: string,
  role: string,
  harness: string,
  skill: string,
  time: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO session_skills (session, organization, repository, role, harness, skill, copied_at)
               VALUES (${session}, ${organization}, ${repository}, ${role}, ${harness}, ${skill}, ${time})`;
  });

const use = (
  session: number,
  repository: string,
  role: string,
  harness: string,
  skill: string,
  source: string,
  time: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO skill_uses (session, organization, repository, role, harness, skill, source, used_at)
               VALUES (${session}, 'owner', ${repository}, ${role}, ${harness}, ${skill}, ${source}, ${time})`;
  });

const request = {
  organization: "owner",
  from: at(-30 * day),
  to: at(0),
  unrecorded: [] as ReadonlyArray<string>,
};

describe("the skill usage", () => {
  it.effect("gives each skill with the stats of the period", () =>
    Effect.gen(function* () {
      yield* seedSessions;
      yield* copy(1, "owner", "owner/garden", "implementer", "claude-code", "probe", at(-2 * day));
      yield* copy(2, "owner", "owner/garden", "implementer", "claude-code", "probe", at(-3 * day));
      yield* copy(3, "owner", "owner/garden", "reviewer", "devin", "probe", at(-3 * day));
      yield* use(
        1,
        "owner/garden",
        "implementer",
        "claude-code",
        "probe",
        "mobius",
        at(-2 * day + 3600_000),
      );
      yield* use(1, "owner/garden", "implementer", "claude-code", "probe", "mobius", at(-day));
      yield* copy(3, "owner", "owner/shop", "reviewer", "devin", "probe", at(-2 * day));
      yield* use(3, "owner/shop", "reviewer", "devin", "probe", "mobius", at(-day));
      yield* copy(1, "owner", "owner/shop", "lead_chat", "claude-code", "shared", at(-4 * day));
      yield* copy(2, "owner", "owner/shop", "lead_chat", "claude-code", "shared", at(-40 * day));
      yield* use(2, "owner/shop", "lead_chat", "claude-code", "shared", "mobius", at(-40 * day));
      yield* copy(1, "other", "other/shop", "implementer", "claude-code", "unused", at(-day));
      yield* use(
        1,
        "owner/shop",
        "lead_chat",
        "claude-code",
        "frontend-design",
        "harness",
        at(-5 * day),
      );
      yield* use(
        2,
        "owner/shop",
        "lead_chat",
        "claude-code",
        "frontend-design",
        "harness",
        at(-6 * day),
      );

      const skills = yield* SkillUsage;
      const answer = yield* skills.usage(request);

      const time = (offset: number) => `${at(offset).slice(0, 19)}Z`;
      assert.strictEqual(
        answer.text,
        `Skill usage from ${time(-30 * day)} to ${time(0)} (UTC).

## probe

Folder: probe/
Description: Probe the price.
Roles: implementer, reviewer

| Harness | Role | Had | Used | Uses | Last use |
|---|---|---|---|---|---|
| claude-code | implementer | 2 | 1 | 2 | ${time(-day)} |
| devin | reviewer | 1 | 0 | 0 | none |

## probe

Folder: repos/shop/probe/
Description: Probe the shop.
Roles: reviewer

| Harness | Role | Had | Used | Uses | Last use |
|---|---|---|---|---|---|
| devin | reviewer | 1 | 1 | 1 | ${time(-day)} |

## shared

Folder: shared/
Description: Share it.
Roles: all roles

| Harness | Role | Had | Used | Uses | Last use |
|---|---|---|---|---|---|
| claude-code | lead | 1 | 0 | 0 | none |

## unused

Folder: unused/
Description: Nobody uses it.
Roles: all roles

No copy and no use

## Skills of the source harness

| Skill | Harness | Role | Used | Uses | Last use |
|---|---|---|---|---|---|
| frontend-design | claude-code | lead | 2 | 2 | ${time(-5 * day)} |
`,
      );
      assert.deepStrictEqual(answer.folders, [
        { folder: "probe", problems: [] },
        { folder: "repos/shop/probe", problems: ["the file has no frontmatter"] },
        { folder: "shared", problems: [] },
        { folder: "unused", problems: [] },
      ]);
      assert.deepStrictEqual(
        answer.roles.filter((role) => role.skill === "repos/shop/probe"),
        [
          {
            skill: "repos/shop/probe",
            harness: "devin",
            role: "reviewer",
            source: "copied",
            had: 1,
            used: 1,
          },
        ],
      );
    }).pipe(Effect.provide(services(true))),
  );

  it.effect("names the Harnesses with no skill use record in the text", () =>
    Effect.gen(function* () {
      const skills = yield* SkillUsage;
      const answer = yield* skills.usage({ ...request, unrecorded: ["devin", "dsh"] });
      assert.include(answer.text, "\nMobius records no skill use for: devin, dsh.\n");
    }).pipe(Effect.provide(services(true))),
  );

  it.effect("says that the organization has no skill repository", () =>
    Effect.gen(function* () {
      const skills = yield* SkillUsage;
      const answer = yield* skills.usage(request);
      assert.deepStrictEqual(answer, { found: false, text: "", folders: [], roles: [] });
    }).pipe(Effect.provide(services(false))),
  );
});

const seedOldUses = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO sessions (id, role, harness, model, repository, workstream, started_at, organization)
             VALUES (1000, 'implementer', 'claude-code', 'opus', 'owner/shop', 12, '2026-10-01T10:00:00Z', 'owner')`;
  yield* Effect.forEach(
    [
      ["owner", "old-skill"],
      ["owner", "frontend-design"],
      ["other", "repo-skill"],
      ["owner", "repo-skill"],
    ],
    ([organization, skill], index) =>
      sql`INSERT INTO old_skill_uses (session, organization, repository, role, harness, skill, used_at)
          VALUES (1000, ${organization}, 'owner/shop', 'implementer', 'claude-code', ${skill}, ${`2026-10-01T10:00:0${index}Z`})`,
    { discard: true },
  );
  yield* sql`DELETE FROM skill_uses`;
});

describe("the old skill uses", () => {
  it.effect("move with the source of the history of the skill repository", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedOldUses;
      const skills = yield* SkillUsage;

      yield* skills.moveOld;

      assert.deepStrictEqual(
        yield* sql<{
          skill: string;
          source: string;
        }>`SELECT skill, source FROM skill_uses ORDER BY id`,
        [
          { skill: "old-skill", source: "mobius" },
          { skill: "frontend-design", source: "harness" },
          { skill: "repo-skill", source: "mobius" },
        ],
      );
      assert.deepStrictEqual(
        yield* sql<{
          organization: string;
          skill: string;
        }>`SELECT organization, skill FROM old_skill_uses`,
        [{ organization: "other", skill: "repo-skill" }],
      );
    }).pipe(Effect.provide(services(true))),
  );

  it.effect("stay for the next call when the names of their organization are unreadable", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedOldUses;
      const skills = yield* SkillUsage;

      yield* skills.moveOld;
      yield* skills.moveOld;

      const left = yield* sql<{ count: number }>`SELECT count(*) AS count FROM old_skill_uses`;
      const moved = yield* sql<{ count: number }>`SELECT count(*) AS count FROM skill_uses`;
      assert.deepStrictEqual([left[0]?.count, moved[0]?.count], [1, 3]);
    }).pipe(Effect.provide(services(true))),
  );
});
