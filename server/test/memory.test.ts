import { BunServices } from "@effect/platform-bun";
import { SqliteClient } from "@effect/sql-sqlite-bun";
import { assert, describe, it } from "@effect/vitest";
import { Octokit } from "@octokit/core";
import { ConfigProvider, Effect, FileSystem, Layer } from "effect";
import { GitHub, UnknownRepository } from "../src/GitHub.ts";
import { GoSocket } from "../src/GoSocket.ts";
import { Memory } from "../src/Memory.ts";
import { testDatabase } from "./testDatabase.ts";

const shop = "acme/shop";

const services = Layer.unwrap(
  testDatabase.pipe(
    Effect.map(({ file }) =>
      Memory.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            SqliteClient.layer({ filename: file }),
            Layer.mock(GitHub)({
              repository: (fullName: string) =>
                fullName === shop || fullName === "acme/cafe"
                  ? Effect.succeed({
                      fullName,
                      owner: "acme",
                      name: fullName.slice(5),
                      defaultBranch: "main",
                      cloneUrl: "",
                      appId: 1,
                      appSlug: "mobius",
                      octokit: new Octokit(),
                      token: () => Effect.succeed(""),
                      readToken: () => Effect.succeed(""),
                    })
                  : Effect.fail(new UnknownRepository({ fullName })),
            }),
            Layer.mock(GoSocket)({ record: () => Effect.void }),
            ConfigProvider.layer(ConfigProvider.fromUnknown({ MOBIUS_DB: file })),
          ),
        ),
        Layer.provideMerge(BunServices.layer),
      ),
    ),
  ),
).pipe(Layer.provide(BunServices.layer));

const lines = (count: number) => "A lesson.\n".repeat(count);

describe("Memory", () => {
  it.effect("adds one version for a save and none for the same text", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;
      assert.isTrue(yield* memory.save(shop, "shared", "curator", "", "One.\n"));
      assert.isFalse(yield* memory.save(shop, "shared", "curator", "", "One.\n"));
      assert.strictEqual(yield* memory.read(shop, "shared"), "One.\n");
      const page = yield* memory.versions(shop, "shared", undefined);
      assert.strictEqual(page.versions.length, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("reads an empty text for a file that does not exist", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;
      assert.strictEqual(yield* memory.read(shop, "lead"), "");
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a text of 201 lines and keeps a role file apart from the shared file", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;
      const error = yield* memory.save(shop, "shared", "owner", "", lines(201)).pipe(Effect.flip);
      assert.strictEqual(error._tag, "MemoryTooLong");
      yield* memory.save(shop, "implementer", "owner", "", "Only line.\n");
      const files = yield* memory.files(shop);
      assert.deepStrictEqual(
        files.filter((item) => item.lines > 0),
        [{ file: "implementer", lines: 1 }],
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a text above the byte limit of a role file", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;
      const error = yield* memory
        .save(shop, "reviewer", "owner", "", "A".repeat(4097))
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "MemoryTooLong");
      assert.isTrue(yield* memory.save(shop, "shared", "owner", "", "A".repeat(4097)));
    }).pipe(Effect.provide(services)),
  );

  it.effect("saves only one of two edits from the same version", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;
      yield* memory.save(shop, "shared", "curator", "", "One.\n");
      const base = (yield* memory.versions(shop, "shared", undefined)).versions[0]?.id ?? 0;
      const record = yield* memory.edit(shop, "shared", base, "Two.\n");
      assert.strictEqual(record, `You saved the memory file shared of ${shop}.`);
      const error = yield* memory.edit(shop, "shared", base, "Three.\n").pipe(Effect.flip);
      assert.strictEqual(error._tag, "MemoryConflict");
      assert.strictEqual(yield* memory.read(shop, "shared"), "Two.\n");
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives the 20 newest versions and the page before a version", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;
      for (let i = 1; i <= 25; i++) {
        yield* memory.save(shop, "shared", "curator", `Add ${i}`, `Version ${i}.\n`);
      }
      const first = yield* memory.versions(shop, "shared", undefined);
      assert.strictEqual(first.versions.length, 20);
      assert.isTrue(first.older);
      assert.strictEqual(first.versions[0]?.text, "Version 25.\n");
      assert.strictEqual(first.versions[0]?.reason, "Add 25");
      const last = first.versions[19]?.id ?? 0;
      const second = yield* memory.versions(shop, "shared", last);
      assert.strictEqual(second.versions.length, 5);
      assert.isFalse(second.older);
    }).pipe(Effect.provide(services)),
  );

  it.effect("reverts only the change of a version and keeps the later changes", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;
      yield* memory.save(shop, "shared", "curator", "", "One.\nTwo.\n");
      yield* memory.save(shop, "shared", "curator", "", "One.\nTwo.\nThree.\n");
      yield* memory.save(shop, "shared", "curator", "", "One.\nTwo.\nThree.\nFour.\n");
      const versions = (yield* memory.versions(shop, "shared", undefined)).versions;
      const second = versions[1]?.id ?? 0;
      const record = yield* memory.revert(shop, "shared", second);
      assert.strictEqual(
        record,
        `You reverted version ${second} of the memory file shared of ${shop}.`,
      );
      assert.strictEqual(yield* memory.read(shop, "shared"), "One.\nTwo.\nFour.\n");
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives a conflict when a later version changed the same block", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;
      yield* memory.save(shop, "shared", "curator", "", "One.\nTwo.\nThree.\n");
      yield* memory.save(shop, "shared", "curator", "", "One.\nZwei.\nThree.\n");
      yield* memory.save(shop, "shared", "curator", "", "One.\nDeux.\nThree.\n");
      const versions = (yield* memory.versions(shop, "shared", undefined)).versions;
      const error = yield* memory.revert(shop, "shared", versions[1]?.id ?? 0).pipe(Effect.flip);
      assert.strictEqual(error._tag, "MemoryConflict");
      assert.strictEqual(versions[1]?.revertible, false);
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives not found for an unknown version, repository and file", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;
      yield* memory.save(shop, "shared", "curator", "", "One.\n");
      const version = (yield* memory.versions(shop, "shared", undefined)).versions[0]?.id ?? 0;
      const unknownVersion = yield* memory.revert(shop, "shared", 9999).pipe(Effect.flip);
      assert.strictEqual(unknownVersion._tag, "MemoryNotFound");
      const otherFile = yield* memory.revert(shop, "lead", version).pipe(Effect.flip);
      assert.strictEqual(otherFile._tag, "MemoryNotFound");
      const otherRepository = yield* memory
        .revert("acme/cafe", "shared", version)
        .pipe(Effect.flip);
      assert.strictEqual(otherRepository._tag, "MemoryNotFound");
      const unknownRepository = yield* memory.files("acme/none").pipe(Effect.flip);
      assert.strictEqual(unknownRepository._tag, "MemoryNotFound");
      const unknownFile = yield* memory.versions(shop, "nobody", undefined).pipe(Effect.flip);
      assert.strictEqual(unknownFile._tag, "MemoryNotFound");
    }).pipe(Effect.provide(services)),
  );

  it.effect("edits for the Curator and refuses a wrong edit", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;
      const added = yield* memory.curatorEdit({
        repository: shop,
        file: "shared",
        old: "",
        new: "One.\n",
        reason: "Add: a lesson",
      });
      assert.strictEqual(added.refused, "");
      assert.include(added.text, "Saved the memory file shared. It has 1 of 200 lines");
      const missing = yield* memory.curatorEdit({
        repository: shop,
        file: "shared",
        old: "Nine.",
        new: "x",
        reason: "Fix",
      });
      assert.include(missing.refused, "does not occur");
      const noReason = yield* memory.curatorEdit({
        repository: shop,
        file: "shared",
        old: "",
        new: "x",
        reason: " ",
      });
      assert.include(noReason.refused, "The reason is empty");
    }).pipe(Effect.provide(services)),
  );

  it.effect("gives the sizes, the newest version and the paths", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;
      assert.strictEqual(yield* memory.newestVersionId(shop), 0);
      yield* memory.save(shop, "implementer", "owner", "", "B".repeat(100));
      assert.isAbove(yield* memory.newestVersionId(shop), 0);
      const section = yield* memory.sizesSection(shop);
      assert.include(section, "- implementer: 100 of 4096 bytes, and 3996 bytes are free.");
      const paths = yield* memory.paths([shop]);
      assert.strictEqual(paths.length, 1);
      assert.isTrue(paths[0]?.endsWith("memory/acme/shop/implementer.md"));
    }).pipe(Effect.provide(services)),
  );
});

const edit = (file: string, old: string, text: string, reason = "Add: issue 41.") => ({
  repository: shop,
  file,
  old,
  new: text,
  reason,
});

describe("Memory edits of the Curator", () => {
  it.effect("refuses an old text that does not occur one time and a result of over 200 lines", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;
      yield* memory.save(shop, "shared", "owner", "", `Same.\nSame.\n${"A lesson.\n".repeat(198)}`);

      const missing = yield* memory.curatorEdit(edit("shared", "Nine.", "x"));
      const repeated = yield* memory.curatorEdit(edit("shared", "Same.", "x"));
      const long = yield* memory.curatorEdit(edit("shared", "", "One more.\n"));

      assert.strictEqual(missing.refused, "The old text does not occur in the memory file shared.");
      assert.strictEqual(
        repeated.refused,
        "The old text occurs 2 times in the memory file shared. Make it longer, so that it occurs one time.",
      );
      assert.strictEqual(
        long.refused,
        "the memory file is too long: the memory file shared has 201 lines and the maximum is 200",
      );
      const versions = yield* memory.versions(shop, "shared", undefined);
      assert.lengthOf(versions.versions, 1);
    }).pipe(Effect.provide(services)),
  );

  it.effect("changes only the selected file", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;

      const shared = yield* memory.curatorEdit(edit("shared", "", "Shared lesson.\n"));
      const role = yield* memory.curatorEdit(edit("implementer", "", "Implementer lesson.\n"));

      assert.strictEqual(
        shared.text,
        "Saved the memory file shared. It has 1 of 200 lines and 15 of 16384 bytes, and 16369 bytes are free.",
      );
      assert.strictEqual(
        role.text,
        "Saved the memory file implementer. It has 1 of 200 lines and 20 of 4096 bytes, and 4076 bytes are free.",
      );
      assert.strictEqual(yield* memory.read(shop, "shared"), "Shared lesson.\n");
      assert.strictEqual(yield* memory.read(shop, "implementer"), "Implementer lesson.\n");
      assert.strictEqual(yield* memory.read(shop, "reviewer"), "");
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses an unknown file", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;

      const result = yield* memory.curatorEdit(edit("other", "", "x"));

      assert.strictEqual(
        result.refused,
        'There is no memory file named "other". Use shared or the name of a role.',
      );
    }).pipe(Effect.provide(services)),
  );

  it.effect("refuses a text above the byte limit of the file", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;

      const shared = yield* memory.curatorEdit(edit("shared", "", "A".repeat(16385)));
      const role = yield* memory.curatorEdit(edit("implementer", "", "B".repeat(4097)));

      assert.strictEqual(
        shared.refused,
        "the memory file is too long: the memory file shared would have 16385 bytes, and the limit is 16384. Remove at least 1 bytes. Remove or shorten a lesson. Do not make a line longer",
      );
      assert.strictEqual(
        role.refused,
        "the memory file is too long: the memory file implementer would have 4097 bytes, and the limit is 4096. Remove at least 1 bytes. Remove or shorten a lesson. Do not make a line longer",
      );
      assert.strictEqual(yield* memory.read(shop, "shared"), "");
      assert.strictEqual(yield* memory.read(shop, "implementer"), "");
    }).pipe(Effect.provide(services)),
  );

  it.effect("accepts only a shorter text for a file above its byte limit", () =>
    Effect.gen(function* () {
      const memory = yield* Memory;
      const marker = "REMOVE_ME_NOW\n";
      const fs = yield* FileSystem.FileSystem;
      yield* memory.save(shop, "shared", "owner", "", "x");
      const sharedPath = (yield* memory.paths([shop])).find((path) =>
        path.endsWith("acme/shop.md"),
      );
      assert.isDefined(sharedPath);
      yield* fs.writeFileString(sharedPath ?? "", marker + "A".repeat(20000 - marker.length));

      const shorter = yield* memory.curatorEdit(edit("shared", marker, ""));
      const longer = yield* memory.curatorEdit(edit("shared", "", "ADD_EXTRA_BYTES\n"));

      const length = 20000 - marker.length;
      assert.strictEqual(
        shorter.text,
        `Saved the memory file shared. It has 1 of 200 lines and ${length} of 16384 bytes, and the file is ${length - 16384} bytes above the limit.`,
      );
      assert.strictEqual(
        longer.refused,
        "the memory file is too long: the memory file shared would have 20003 bytes, and the limit is 16384. Remove at least 3619 bytes. Remove or shorten a lesson. Do not make a line longer",
      );
      assert.strictEqual((yield* memory.read(shop, "shared")).length, length);
    }).pipe(Effect.provide(services)),
  );
});
