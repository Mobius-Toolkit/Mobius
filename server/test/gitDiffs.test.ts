import { BunServices } from "@effect/platform-bun";
import { assert, it } from "@effect/vitest";
import { ConfigProvider, Effect, FileSystem, Layer, Path } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Git } from "../src/Git.ts";

const shop = "acme/shop";

const servicesOf = (root: string) =>
  Git.layer.pipe(
    Layer.provide(BunServices.layer),
    Layer.provide(
      ConfigProvider.layer(ConfigProvider.fromUnknown({ MOBIUS_DB: `${root}/mobius.db` })),
    ),
  );

const makeRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "mobius-diffs-" });
  const source = path.join(root, "source");
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    spawner
      .string(
        ChildProcess.make(
          "git",
          ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
          { cwd },
        ),
      )
      .pipe(
        Effect.map((out) => out.trim()),
        Effect.orDie,
      );
  const write = (content: string) => fs.writeFileString(path.join(source, "a.txt"), content);
  yield* fs.makeDirectory(source);
  yield* git(source, "init", "-b", "main");
  yield* write("1\n2\n3\n4\n5\n6\n7\n8\n9\n");
  yield* git(source, "add", "-A");
  yield* git(source, "commit", "-m", "first");
  const oldMain = yield* git(source, "rev-parse", "HEAD");
  yield* git(source, "switch", "--create", "feature");
  yield* write("one\n2\n3\n4\n5\n6\n7\n8\nnine\n");
  yield* git(source, "commit", "--all", "-m", "change two lines");
  const oldHead = yield* git(source, "rev-parse", "HEAD");
  yield* git(source, "switch", "main");
  yield* write("1\n2\n3\n4\nfive\n6\n7\n8\n9\n");
  yield* git(source, "commit", "--all", "-m", "change another line");
  const middleMain = yield* git(source, "rev-parse", "HEAD");
  yield* git(source, "switch", "feature");
  yield* git(source, "merge", "--no-edit", "main");
  const middleHead = yield* git(source, "rev-parse", "HEAD");
  yield* git(source, "switch", "main");
  yield* write("one\n2\n3\n4\nfive\n6\n7\n8\n9\n");
  yield* git(source, "commit", "--all", "-m", "change a line of the pull request");
  const newMain = yield* git(source, "rev-parse", "HEAD");
  yield* git(source, "switch", "feature");
  yield* git(source, "merge", "--no-edit", "main");
  const newHead = yield* git(source, "rev-parse", "HEAD");
  yield* fs.makeDirectory(path.join(root, "repos", "acme"), { recursive: true });
  yield* git(root, "clone", "--bare", source, path.join(root, "repos", "acme", "shop.git"));
  return { root, oldMain, oldHead, middleMain, middleHead, newMain, newHead };
});

it.effect(
  "changedLines gives the lines of the pull request across a clean merge of another line",
  () =>
    Effect.gen(function* () {
      const repository = yield* makeRepository.pipe(Effect.provide(BunServices.layer));
      yield* Effect.gen(function* () {
        const git = yield* Git;
        const old = yield* git.changedLines(shop, repository.oldMain, repository.oldHead);
        const middle = yield* git.changedLines(shop, repository.middleMain, repository.middleHead);
        const updated = yield* git.changedLines(shop, repository.newMain, repository.newHead);
        const wanted = [
          { file: "a.txt", text: "-1" },
          { file: "a.txt", text: "+one" },
          { file: "a.txt", text: "-9" },
          { file: "a.txt", text: "+nine" },
        ];
        assert.deepStrictEqual(old, wanted);
        assert.deepStrictEqual(middle, wanted);
        assert.deepStrictEqual(updated, [
          { file: "a.txt", text: "-9" },
          { file: "a.txt", text: "+nine" },
        ]);
      }).pipe(Effect.provide(servicesOf(repository.root)));
    }),
);

it.effect("mergeTree and diffFiles tell that a clean merge holds no hand change", () =>
  Effect.gen(function* () {
    const repository = yield* makeRepository.pipe(Effect.provide(BunServices.layer));
    yield* Effect.gen(function* () {
      const git = yield* Git;
      const tree = yield* git.mergeTree(shop, repository.oldHead, repository.middleMain);
      assert.deepStrictEqual(yield* git.diffFiles(shop, tree, repository.middleHead), []);
      assert.deepStrictEqual(yield* git.diffFiles(shop, repository.oldMain, repository.oldHead), [
        "a.txt",
      ]);
    }).pipe(Effect.provide(servicesOf(repository.root)));
  }),
);
