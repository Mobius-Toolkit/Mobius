import { Octokit } from "@octokit/core";
import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it as plain, layer } from "@effect/vitest";
import { ConfigProvider, Context, Effect, FileSystem, Layer, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { SqlClient } from "effect/sql";
import { Git } from "../src/Git.ts";
import { GitHub } from "../src/GitHub.ts";
import { GitLock } from "../src/GitLock.ts";
import { Memory } from "../src/Memory.ts";
import { RepositoryFiles } from "../src/RepositoryFiles.ts";
import { goesTo, SkillCopy } from "../src/SkillCopy.ts";
import { testDatabase } from "./testDatabase.ts";

const skills = "acme/mobius-skills";

const skill = (roles: string) =>
  roles === ""
    ? "Probe the price.\n"
    : `---\nmetadata:\n  roles: ${roles}\n---\nProbe the price.\n`;

const makeDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const database = yield* testDatabase;
  const remote = path.join(database.directory, "remote");
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    spawner
      .string(
        ChildProcess.make(
          "git",
          ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
          { cwd },
        ),
      )
      .pipe(Effect.orDie);
  yield* fs.makeDirectory(remote);
  yield* git(remote, "init", "-b", "main");
  const files: ReadonlyArray<readonly [string, string]> = [
    ["probe/SKILL.md", skill("")],
    ["lead-only/SKILL.md", skill("lead")],
    ["pair/SKILL.md", skill("[implementer, reviewer]")],
    ["brew/SKILL.md", "General brew.\n"],
    ["repos/shop/brew/SKILL.md", "Brew the coffee.\n"],
  ];
  for (const [file, text] of files) {
    yield* fs.makeDirectory(path.dirname(path.join(remote, file)), { recursive: true });
    yield* fs.writeFileString(path.join(remote, file), text);
  }
  yield* git(remote, "add", "-A");
  yield* git(remote, "commit", "-m", "start");
  yield* git(remote, "checkout", "-b", "draft");
  yield* fs.makeDirectory(path.join(remote, "draft"));
  yield* fs.writeFileString(path.join(remote, "draft", "SKILL.md"), "Draft.\n");
  yield* git(remote, "add", "-A");
  yield* git(remote, "commit", "-m", "draft");
  yield* git(remote, "checkout", "main");
  return { ...database, remote, git };
});

class TestDirectory extends Context.Service<TestDirectory, Effect.Success<typeof makeDirectory>>()(
  "mobius/server/test/SkillTestDirectory",
) {
  static readonly layer = Layer.effect(TestDirectory, makeDirectory);
}

const repository = (cloneUrl: string) => ({
  fullName: skills,
  owner: "acme",
  name: "mobius-skills",
  defaultBranch: "main",
  cloneUrl,
  appId: 1,
  appSlug: "mobius",
  octokit: new Octokit(),
  token: () => Effect.succeed(""),
  readToken: () => Effect.succeed(""),
});

const services = Layer.unwrap(
  Effect.gen(function* () {
    const directory = yield* TestDirectory;
    const github = Layer.mock(GitHub)({
      repositories: () => Effect.succeed([repository(directory.remote)]),
      repository: () => Effect.succeed(repository(directory.remote)),
    });
    const base = Layer.mergeAll(Git.layer, GitLock.layer, github).pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            MOBIUS_DB: directory.file,
            XDG_CONFIG_HOME: `${directory.directory}/config`,
          }),
        ),
      ),
    );
    const files = RepositoryFiles.layer.pipe(
      Layer.provide(base),
      Layer.provide(Layer.mock(Memory)({ read: () => Effect.succeed("") })),
      Layer.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ MOBIUS_DB: directory.file })),
      ),
    );
    return SkillCopy.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(base, files)),
      Layer.provideMerge(SqliteClient.layer({ filename: directory.file })),
    );
  }),
).pipe(Layer.provideMerge(TestDirectory.layer), Layer.provideMerge(BunServices.layer));

const request = (dir: string, role: string, repositoryName = "") => ({
  organization: "acme",
  repository: repositoryName,
  role,
  dir,
  harness: "claude-code" as const,
});

const names = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = path.join(dir, ".claude", "skills");
    if (!(yield* fs.exists(folder))) {
      return [];
    }
    return (yield* fs.readDirectory(folder)).toSorted();
  });

const addSession = Effect.fn("addSession")(function* (id: number, role: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO sessions (id, role, harness, model, organization, repository, workstream, started_at) VALUES (${id}, ${role}, 'claude-code', 'opus', 'acme', 'acme/shop', 12, '2026-10-05T00:00:00Z')`;
});

const skillRows = Effect.fn("skillRows")(function* (session: number) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly skill: string;
  }>`SELECT skill FROM session_skills WHERE session = ${session} ORDER BY skill`;
  return rows.map((row) => row.skill);
});

layer(services)("SkillCopy", (it) => {
  it.effect("a session gets the skills of the default branch that go to its role", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const copy = yield* SkillCopy;
      yield* addSession(1, "implementer");
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* fs.makeDirectory(`${dir}/.claude/skills/old`, { recursive: true });
      yield* copy.copy(1, request(dir, "implementer"));
      assert.deepStrictEqual(yield* names(dir), ["brew", "pair", "probe"]);
      assert.deepStrictEqual(yield* skillRows(1), ["brew", "pair", "probe"]);
      assert.strictEqual(
        yield* fs.readFileString(`${dir}/.claude/skills/brew/SKILL.md`),
        "General brew.\n",
      );
    }),
  );

  it.effect("a skill of the repository wins over a general skill with the same name", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const copy = yield* SkillCopy;
      yield* addSession(2, "lead_chat");
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* copy.copy(2, request(dir, "lead_chat", "acme/shop"));
      assert.deepStrictEqual(yield* names(dir), ["brew", "lead-only", "probe"]);
      assert.strictEqual(
        yield* fs.readFileString(`${dir}/.claude/skills/brew/SKILL.md`),
        "Brew the coffee.\n",
      );
    }),
  );

  it.effect("a worktree keeps a skill that it has, and the git status shows no copied skill", () =>
    Effect.gen(function* () {
      const directory = yield* TestDirectory;
      const fs = yield* FileSystem.FileSystem;
      const copy = yield* SkillCopy;
      const git = yield* Git;
      yield* addSession(3, "implementer");
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* directory.git(dir, "init", "-b", "main");
      yield* fs.makeDirectory(`${dir}/.claude/skills/probe`, { recursive: true });
      yield* fs.writeFileString(`${dir}/.claude/skills/probe/SKILL.md`, "own\n");
      yield* directory.git(dir, "add", "-A");
      yield* directory.git(dir, "commit", "-m", "own");
      yield* copy.copy(3, request(dir, "implementer"));
      assert.strictEqual(yield* fs.readFileString(`${dir}/.claude/skills/probe/SKILL.md`), "own\n");
      assert.deepStrictEqual(yield* skillRows(3), ["brew", "pair"]);
      assert.deepStrictEqual(yield* git.copies(dir), [
        "/.claude/skills/brew/",
        "/.claude/skills/pair/",
      ]);
      assert.strictEqual(yield* directory.git(dir, "status", "--porcelain"), "");
    }),
  );

  it.effect("a later copy removes the earlier copies that the worktree does not track", () =>
    Effect.gen(function* () {
      const directory = yield* TestDirectory;
      const fs = yield* FileSystem.FileSystem;
      const copy = yield* SkillCopy;
      yield* addSession(4, "implementer");
      yield* addSession(5, "lead_chat");
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* directory.git(dir, "init", "-b", "main");
      yield* fs.writeFileString(`${dir}/plan.txt`, "cents\n");
      yield* directory.git(dir, "add", "-A");
      yield* directory.git(dir, "commit", "-m", "plan");
      yield* copy.copy(4, request(dir, "implementer"));
      assert.deepStrictEqual(yield* names(dir), ["brew", "pair", "probe"]);
      yield* copy.copy(5, request(dir, "lead_chat"));
      assert.deepStrictEqual(yield* names(dir), ["brew", "lead-only", "probe"]);
      assert.strictEqual(yield* directory.git(dir, "status", "--porcelain"), "");
    }),
  );

  it.effect("carry gives the skills of a session to the next round", () =>
    Effect.gen(function* () {
      const copy = yield* SkillCopy;
      yield* addSession(6, "implementer");
      yield* copy.carry(1, 6);
      assert.deepStrictEqual(yield* skillRows(6), ["brew", "pair", "probe"]);
    }),
  );
});

describe("the roles of a skill", () => {
  plain("goes to each role with no valid metadata.roles", () => {
    assert.isTrue(goesTo("no frontmatter", "lead"));
    assert.isTrue(goesTo("---\ndescription: x\n---\nbody", "lead"));
    assert.isTrue(goesTo("---\nmetadata:\n  roles: 7\n---\n", "lead"));
    assert.isTrue(goesTo("---\nmetadata:\n  roles: [1, 2]\n---\n", "lead"));
    assert.isTrue(goesTo("---\nmetadata:\n  roles: ' , '\n---\n", "lead"));
    assert.isTrue(goesTo("---\nmetadata: [\n---\n", "lead"));
  });

  plain("reads metadata.roles as a string or as a list with the same roles", () => {
    assert.isTrue(goesTo("---\nmetadata:\n  roles: lead, reviewer\n---\n", "reviewer"));
    assert.isTrue(goesTo("---\nmetadata:\n  roles: [lead, reviewer]\n---\n", "reviewer"));
    assert.isFalse(goesTo("---\nmetadata:\n  roles: lead, reviewer\n---\n", "implementer"));
    assert.isFalse(goesTo("---\nmetadata:\n  roles: [lead, reviewer]\n---\n", "implementer"));
  });
});
