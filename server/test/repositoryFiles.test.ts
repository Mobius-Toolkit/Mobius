import { Octokit } from "@octokit/core";
import { BunServices } from "@effect/platform-bun";
import { assert, layer } from "@effect/vitest";
import {
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Ref,
} from "effect";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Git } from "../src/Git.ts";
import { GitHub, UnknownRepository } from "../src/GitHub.ts";
import { GitLock } from "../src/GitLock.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { RepositoryFiles } from "../src/RepositoryFiles.ts";

const shop = "acme/shop";
const missing = "acme/missing";

const makeDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "mobius-files-" });
  const remote = path.join(root, "remote");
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
  yield* fs.writeFileString(path.join(remote, "AGENTS.md"), "the facts\n");
  yield* fs.makeDirectory(path.join(remote, ".mobius", "roles"), { recursive: true });
  yield* fs.writeFileString(path.join(remote, ".mobius", "roles", "lead.md"), "the lead rules\n");
  yield* git(remote, "add", "-A");
  yield* git(remote, "commit", "-m", "start");
  return { root, remote, database: path.join(root, "mobius.db") };
});

class TestDirectory extends Context.Service<TestDirectory, Effect.Success<typeof makeDirectory>>()(
  "mobius/server/test/TestDirectory",
) {
  static readonly layer = Layer.effect(TestDirectory, makeDirectory);
}

const memory = new Map<string, string>([
  [`${shop}/shared`, "the shared lesson\n"],
  [`${shop}/lead`, "the lead lesson\n"],
  [`${shop}/judge`, "the judge lesson\n"],
  [`${shop}/curator`, "  \n"],
  [`${missing}/shared`, "the missing lesson\n"],
]);

const repository = (cloneUrl: string) => ({
  fullName: shop,
  owner: "acme",
  name: "shop",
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
    return RepositoryFiles.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(Git.layer, GitLock.layer)),
      Layer.provide([
        Layer.mock(GitHub)({
          repository: (fullName) =>
            fullName === shop
              ? Effect.succeed(repository(directory.remote))
              : Effect.fail(new UnknownRepository({ fullName })),
        }),
        Layer.mock(GoSocket)({
          readMemory: (name, file) => Effect.succeed(memory.get(`${name}/${file}`) ?? ""),
        }),
        ConfigProvider.layer(ConfigProvider.fromUnknown({ MOBIUS_DB: directory.database })),
      ]),
    );
  }),
).pipe(Layer.provideMerge(TestDirectory.layer), Layer.provideMerge(BunServices.layer));

layer(services)("RepositoryFiles", (it) => {
  it.effect("the sections hold the facts, the role file and the memory files", () =>
    Effect.gen(function* () {
      const files = yield* RepositoryFiles;
      const lead = yield* files.sections({
        repository: shop,
        role: "lead",
        fetchTimeoutMillis: 0,
        defaultBranch: "main",
      });
      assert.isTrue(lead.fetched);
      assert.include(lead.text, "# Server\n\n");
      assert.include(lead.text, "# Repository facts\n\nthe facts\n\n");
      assert.include(lead.text, "# Role instructions\n\nthe lead rules\n\n");
      assert.include(lead.text, "# Memory\n\nthe shared lesson\n\n");
      assert.include(lead.text, "# Memory of the role\n\nthe lead lesson\n\n");
      const reviewer = yield* files.sections({
        repository: shop,
        role: "reviewer",
        fetchTimeoutMillis: 0,
        defaultBranch: "main",
      });
      assert.notInclude(reviewer.text, "# Role instructions");
      assert.notInclude(reviewer.text, "# Memory of the role");
    }),
  );

  it.effect("the Curator gets each role file, and an empty file gives no section", () =>
    Effect.gen(function* () {
      const files = yield* RepositoryFiles;
      const curator = yield* files.sections({
        repository: shop,
        role: "curator",
        fetchTimeoutMillis: 0,
        defaultBranch: "main",
      });
      assert.include(
        curator.text,
        "# Memory of the roles\n\n## lead\n\nthe lead lesson\n\n## judge\n\nthe judge lesson\n\n",
      );
      assert.notInclude(curator.text, "## curator");
      assert.notInclude(curator.text, "# Memory of the role\n");
    }),
  );

  it.effect("a role gets only its own memory file", () =>
    Effect.gen(function* () {
      const files = yield* RepositoryFiles;
      const judge = yield* files.sections({
        repository: shop,
        role: "judge",
        fetchTimeoutMillis: 0,
        defaultBranch: "main",
      });
      assert.include(judge.text, "# Memory of the role\n\nthe judge lesson\n\n");
      assert.notInclude(judge.text, "the lead lesson");
      const curatorOnly = yield* files.sections({
        repository: shop,
        role: "implementer",
        fetchTimeoutMillis: 0,
        defaultBranch: "main",
      });
      assert.notInclude(curatorOnly.text, "# Memory of the role");
      assert.include(curatorOnly.text, "# Memory\n\nthe shared lesson");
    }),
  );

  it.effect("a Lead uses the last fetch when the fetch fails, and another role fails", () =>
    Effect.gen(function* () {
      const directory = yield* TestDirectory;
      const fs = yield* FileSystem.FileSystem;
      const files = yield* RepositoryFiles;
      yield* files.fetch({ repository: shop });
      yield* fs.remove(directory.remote, { recursive: true });
      const lead = yield* files.sections({
        repository: shop,
        role: "lead",
        fetchTimeoutMillis: 0,
        defaultBranch: "main",
      });
      assert.isFalse(lead.fetched);
      assert.include(lead.text, "# Repository facts\n\nthe facts\n\n");
      const failure = yield* files
        .sections({
          repository: shop,
          role: "reviewer",
          fetchTimeoutMillis: 0,
          defaultBranch: "main",
        })
        .pipe(Effect.flip);
      assert.strictEqual(failure._tag, "RepositoryFilesFailed");
    }),
  );

  it.effect("sections fetch with the clone URL and token of the request when GitHub fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const files = yield* RepositoryFiles;
      const remote = yield* fs.makeTempDirectoryScoped({ prefix: "mobius-files-remote-" });
      const git = (...args: ReadonlyArray<string>) =>
        spawner
          .string(
            ChildProcess.make(
              "git",
              ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
              { cwd: remote },
            ),
          )
          .pipe(Effect.orDie);
      yield* git("init", "-b", "main");
      yield* fs.writeFileString(path.join(remote, "AGENTS.md"), "direct facts\n");
      yield* git("add", "-A");
      yield* git("commit", "-m", "start");

      const missingFailure = yield* files
        .sections({
          repository: missing,
          role: "lead",
          fetchTimeoutMillis: 0,
          defaultBranch: "main",
        })
        .pipe(Effect.flip);
      assert.strictEqual(missingFailure._tag, "RepositoryFilesFailed");

      const lead = yield* files.sections({
        repository: missing,
        role: "lead",
        fetchTimeoutMillis: 0,
        defaultBranch: "main",
        cloneUrl: remote,
        token: "cached-token",
      });
      assert.isTrue(lead.fetched);
      assert.include(lead.text, "# Repository facts\n\ndirect facts\n\n");
      assert.include(lead.text, "# Memory\n\nthe missing lesson\n\n");
    }),
  );
});

const lockServices = Layer.unwrap(
  Effect.gen(function* () {
    const directory = yield* TestDirectory;
    return GitLock.layer.pipe(
      Layer.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ MOBIUS_DB: directory.database })),
      ),
    );
  }),
).pipe(Layer.provideMerge(TestDirectory.layer), Layer.provideMerge(BunServices.layer));

layer(lockServices)("GitLock", (it) => {
  it.effect("a second holder waits until the first holder ends", () =>
    Effect.gen(function* () {
      const lock = yield* GitLock;
      const release = yield* Deferred.make<void>();
      const entered = yield* Ref.make(false);
      const first = yield* lock
        .withLock(Deferred.await(release))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.yieldNow;
      const second = yield* lock
        .withLock(Ref.set(entered, true))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("200 millis");
      assert.isFalse(yield* Ref.get(entered));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* TestClock.adjust("200 millis");
      yield* Fiber.join(second);
      assert.isTrue(yield* Ref.get(entered));
    }),
  );
});
