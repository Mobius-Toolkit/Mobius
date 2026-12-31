import {
  Config,
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Schema,
  Semaphore,
} from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import {
  MemoryAuthor,
  MemoryConflict,
  MemoryFileName,
  MemoryNotFound,
  MemoryTooLong,
  type MemoryFile,
  type MemoryVersionsPage,
} from "./api/Memory.ts";
import { GitHub } from "./GitHub.ts";
import { GoSocket } from "./GoSocket.ts";

const maxMemoryLines = 200;
const maxSharedMemoryBytes = 16384;
const maxRoleMemoryBytes = 4096;
const memoryPageSize = 20;

export const memorySharedFile = "shared";
export const memoryRoleFiles = [
  "lead",
  "implementer",
  "reviewer",
  "judge",
  "researcher",
  "diagnoser",
  "curator",
] as const;
export const memoryFileNames = [memorySharedFile, ...memoryRoleFiles] as const;

type FileName = typeof MemoryFileName.Type;

const maxMemoryBytes = (file: string) =>
  file === memorySharedFile ? maxSharedMemoryBytes : maxRoleMemoryBytes;

const countLines = (text: string) => {
  const trimmed = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (trimmed === "") {
    return 1;
  }
  let count = 1;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\n") {
      count++;
    }
  }
  return count;
};

const memoryByteStatus = (size: number, limit: number) =>
  size > limit
    ? `${size} of ${limit} bytes, and the file is ${size - limit} bytes above the limit`
    : `${size} of ${limit} bytes, and ${limit - size} bytes are free`;

const splitLines = (text: string): ReadonlyArray<string> => {
  if (text === "") {
    return [];
  }
  const lines: Array<string> = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) {
    lines.push(text.slice(start));
  }
  return lines;
};

const arraysEqual = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((value, index) => value === right[index]);

const countOccurrences = (text: string, needle: string) => {
  let count = 0;
  let index = 0;
  while (true) {
    const found = text.indexOf(needle, index);
    if (found < 0) {
      return count;
    }
    count++;
    index = found + needle.length;
  }
};

const VersionPageRow = Schema.Struct({
  id: Schema.Int,
  time: Schema.String,
  author: MemoryAuthor,
  reason: Schema.String,
  text: Schema.String,
});

const VersionRow = Schema.Struct({
  id: Schema.Int,
  repository: Schema.String,
  file: Schema.String,
  time: Schema.String,
  author: Schema.String,
  text: Schema.String,
});

const revertConflict = "A later version changed this part. Edit the file.";

const database = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const parseFile = (file: string): Option.Option<FileName> =>
  Schema.decodeUnknownOption(MemoryFileName)(file);

const checkFile = (file: string) =>
  Option.match(parseFile(file), {
    onNone: () => Effect.fail(new MemoryNotFound({ error: `The memory has no file ${file}.` })),
    onSome: (parsed) => Effect.succeed(parsed),
  });

export class Memory extends Context.Service<
  Memory,
  {
    readonly files: (
      repository: string,
    ) => Effect.Effect<ReadonlyArray<typeof MemoryFile.Type>, MemoryNotFound | DatabaseError>;
    readonly versions: (
      repository: string,
      file: string,
      before: number | undefined,
    ) => Effect.Effect<typeof MemoryVersionsPage.Type, MemoryNotFound | DatabaseError>;
    readonly read: (repository: string, file: string) => Effect.Effect<string, DatabaseError>;
    readonly save: (
      repository: string,
      file: string,
      author: string,
      reason: string,
      text: string,
    ) => Effect.Effect<boolean, MemoryTooLong | DatabaseError>;
    readonly edit: (
      repository: string,
      file: string,
      baseVersion: number,
      text: string,
    ) => Effect.Effect<string, MemoryNotFound | MemoryConflict | MemoryTooLong | DatabaseError>;
    readonly revert: (
      repository: string,
      file: string,
      id: number,
    ) => Effect.Effect<string, MemoryNotFound | MemoryConflict | DatabaseError>;
    readonly curatorEdit: (input: {
      readonly repository: string;
      readonly file: string;
      readonly old: string;
      readonly new: string;
      readonly reason: string;
    }) => Effect.Effect<{ readonly text: string; readonly refused: string }, DatabaseError>;
    readonly sizesSection: (repository: string) => Effect.Effect<string, DatabaseError>;
    readonly newestVersionId: (repository: string) => Effect.Effect<number, DatabaseError>;
    readonly paths: (
      repositories: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, DatabaseError>;
  }
>()("mobius/server/Memory") {
  static readonly layer = Layer.effect(
    Memory,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const github = yield* GitHub;
      const goSocket = yield* GoSocket;
      const databaseFile = yield* Config.String("MOBIUS_DB");
      const dataDir = path.dirname(databaseFile);
      const mutex = yield* Semaphore.make(1);

      const memoryPath = (repository: string, file: string) =>
        file === memorySharedFile
          ? path.join(dataDir, "memory", `${repository}.md`)
          : path.join(dataDir, "memory", repository, `${file}.md`);

      const addVersion = SqlSchema.void({
        Request: Schema.Struct({
          repository: Schema.String,
          file: Schema.String,
          time: Schema.String,
          author: Schema.String,
          reason: Schema.String,
          text: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO memory_versions (repository, file, time, author, reason, text)
          VALUES (${row.repository}, ${row.file}, ${row.time}, ${row.author}, ${row.reason}, ${row.text})`,
      });

      const listVersionsPage = SqlSchema.findAll({
        Request: Schema.Struct({
          repository: Schema.String,
          file: Schema.String,
          before: Schema.Int,
          limit: Schema.Int,
        }),
        Result: VersionPageRow,
        execute: (row) => sql`
          SELECT id, time, author, reason, text FROM memory_versions
          WHERE repository = ${row.repository} AND file = ${row.file}
            AND (${row.before} = 0 OR id < ${row.before})
          ORDER BY id DESC LIMIT ${row.limit}`,
      });

      const getVersion = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: VersionRow,
        execute: (id) =>
          sql`SELECT id, repository, file, time, author, text FROM memory_versions WHERE id = ${id}`,
      });

      const getVersionBefore = SqlSchema.findOneOption({
        Request: Schema.Struct({ repository: Schema.String, file: Schema.String, id: Schema.Int }),
        Result: Schema.Struct({ text: Schema.String }),
        execute: (row) => sql`
          SELECT text FROM memory_versions
          WHERE repository = ${row.repository} AND file = ${row.file} AND id < ${row.id}
          ORDER BY id DESC LIMIT 1`,
      });

      const getNewestVersionId = SqlSchema.findOne({
        Request: Schema.Struct({ repository: Schema.String, file: Schema.String }),
        Result: Schema.Struct({ id: Schema.Int }),
        execute: (row) => sql`
          SELECT CAST(COALESCE(MAX(id), 0) AS INTEGER) AS id FROM memory_versions
          WHERE repository = ${row.repository} AND file = ${row.file}`,
      });

      const checkRepository = Effect.fn("Memory.checkRepository")(function* (repository: string) {
        yield* github.repository(repository).pipe(
          Effect.asVoid,
          Effect.catchTag("UnknownRepository", () =>
            Effect.fail(new MemoryNotFound({ error: `Mobius has no repository ${repository}.` })),
          ),
        );
      });

      const read = Effect.fn("Memory.read")(function* (repository: string, file: string) {
        const target = memoryPath(repository, file);
        return yield* fs.readFileString(target).pipe(
          Effect.catchIf(
            (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
            () => Effect.succeed(""),
          ),
          Effect.mapError((cause) => new DatabaseError({ cause })),
        );
      });

      const saveLocked = Effect.fn("Memory.saveLocked")(function* (
        repository: string,
        file: string,
        author: string,
        reason: string,
        text: string,
      ) {
        const lines = countLines(text);
        if (lines > maxMemoryLines) {
          return yield* new MemoryTooLong({
            error: `the memory file is too long: the memory file ${file} has ${lines} lines and the maximum is ${maxMemoryLines}`,
          });
        }
        const current = yield* read(repository, file);
        if (current === text) {
          return false;
        }
        const bytes = Buffer.byteLength(text, "utf8");
        const currentBytes = Buffer.byteLength(current, "utf8");
        const limit = maxMemoryBytes(file);
        if (bytes > limit && (currentBytes <= limit || bytes >= currentBytes)) {
          return yield* new MemoryTooLong({
            error: `the memory file is too long: the memory file ${file} would have ${bytes} bytes, and the limit is ${limit}. Remove at least ${bytes - limit} bytes. Remove or shorten a lesson. Do not make a line longer`,
          });
        }
        const time = DateTime.formatIso(yield* DateTime.now);
        const target = memoryPath(repository, file);
        yield* database(
          sql.withTransaction(
            addVersion({ repository, file, time, author, reason, text }).pipe(
              Effect.andThen(
                fs.makeDirectory(path.dirname(target), { recursive: true, mode: 0o750 }),
              ),
              Effect.andThen(fs.writeFileString(target, text, { mode: 0o600 })),
            ),
          ),
        );
        return true;
      });

      const save = Effect.fn("Memory.save")(function* (
        repository: string,
        file: string,
        author: string,
        reason: string,
        text: string,
      ) {
        return yield* mutex.withPermits(1)(saveLocked(repository, file, author, reason, text));
      });

      const recordChange = Effect.fn("Memory.recordChange")(function* (
        changed: boolean,
        text: string,
        repository: string,
      ) {
        if (!changed) {
          return "";
        }
        const [organization = ""] = repository.split("/");
        yield* goSocket.record({
          text,
          chats: [{ organization, repository: "", workstream: 0 }],
          links: [],
        });
        return text;
      });

      const edit = Effect.fn("Memory.edit")(function* (
        repository: string,
        file: string,
        baseVersion: number,
        text: string,
      ) {
        yield* checkRepository(repository);
        yield* checkFile(file);
        const changed = yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            const newest = yield* database(getNewestVersionId({ repository, file }));
            if (newest.id !== baseVersion) {
              return yield* new MemoryConflict({
                error:
                  "The memory file changed after the start of your edit. Copy your text, then load the file again.",
              });
            }
            return yield* saveLocked(repository, file, "owner", "", text);
          }),
        );
        return yield* recordChange(
          changed,
          `You saved the memory file ${file} of ${repository}.`,
          repository,
        );
      });

      const revertedMemory = Effect.fn("Memory.revertedMemory")(function* (
        repository: string,
        file: string,
        id: number,
      ) {
        const versionOption = yield* database(getVersion(id));
        if (Option.isNone(versionOption)) {
          return yield* new MemoryNotFound({ error: "The memory file has no such version." });
        }
        const version = versionOption.value;
        if (version.repository !== repository || version.file !== file) {
          return yield* new MemoryNotFound({ error: "The memory file has no such version." });
        }
        const beforeOption = yield* database(getVersionBefore({ repository, file, id }));
        const before = Option.match(beforeOption, {
          onNone: () => "",
          onSome: (row) => row.text,
        });
        const current = yield* read(repository, file);

        const old = splitLines(before);
        const changed = splitLines(version.text);
        const lines = splitLines(current);
        let first = 0;
        while (first < old.length && first < changed.length && old[first] === changed[first]) {
          first++;
        }
        let last = 0;
        while (
          last < old.length - first &&
          last < changed.length - first &&
          old[old.length - 1 - last] === changed[changed.length - 1 - last]
        ) {
          last++;
        }
        const removed = old.slice(first, old.length - last);
        const added = changed.slice(first, changed.length - last);
        if (removed.length === 0 && added.length === 0) {
          return yield* new MemoryConflict({ error: "The revert changes nothing." });
        }

        const above = first > 0 ? changed.slice(first - 1, first) : [];
        const below =
          last > 0 ? changed.slice(changed.length - last, changed.length - last + 1) : [];
        const block = [...above, ...added, ...below];
        let place = -1;
        for (let i = 0; i + block.length <= lines.length; i++) {
          if (arraysEqual(lines.slice(i, i + block.length), block)) {
            if (place >= 0) {
              return yield* new MemoryConflict({ error: revertConflict });
            }
            place = i;
          }
        }
        if (place < 0) {
          return yield* new MemoryConflict({ error: revertConflict });
        }
        const from = place + above.length;
        const reverted = [
          ...lines.slice(0, from),
          ...removed,
          ...lines.slice(from + added.length),
        ].join("");
        const lineCount = countLines(reverted);
        if (lineCount > maxMemoryLines) {
          return yield* new MemoryConflict({
            error: `The revert gives ${lineCount} lines and the maximum is ${maxMemoryLines}. Edit the file.`,
          });
        }
        const limit = maxMemoryBytes(file);
        const bytes = Buffer.byteLength(reverted, "utf8");
        const currentBytes = Buffer.byteLength(current, "utf8");
        if (bytes > limit && bytes >= currentBytes) {
          return yield* new MemoryConflict({
            error: `The revert gives ${bytes} bytes and the limit is ${limit}. Edit the file.`,
          });
        }
        return reverted;
      });

      const revertProblem = Effect.fn("Memory.revertProblem")(function* (
        repository: string,
        file: string,
        id: number,
      ) {
        return yield* revertedMemory(repository, file, id).pipe(
          Effect.as(""),
          Effect.catchTags({
            MemoryConflict: (error) => Effect.succeed(error.error),
            MemoryNotFound: () => Effect.succeed(""),
          }),
        );
      });

      const revert = Effect.fn("Memory.revert")(function* (
        repository: string,
        file: string,
        id: number,
      ) {
        yield* checkRepository(repository);
        yield* checkFile(file);
        const changed = yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            const text = yield* revertedMemory(repository, file, id);
            return yield* saveLocked(
              repository,
              file,
              "owner",
              `Revert of version ${id}`,
              text,
            ).pipe(
              Effect.catchTag("MemoryTooLong", (error) =>
                Effect.fail(new MemoryConflict({ error: error.error })),
              ),
            );
          }),
        );
        return yield* recordChange(
          changed,
          `You reverted version ${id} of the memory file ${file} of ${repository}.`,
          repository,
        );
      });

      const files = Effect.fn("Memory.files")(function* (repository: string) {
        yield* checkRepository(repository);
        return yield* Effect.forEach(memoryFileNames, (file) =>
          read(repository, file).pipe(
            Effect.map((text) => ({ file, lines: text === "" ? 0 : countLines(text) })),
          ),
        );
      });

      const versions = Effect.fn("Memory.versions")(function* (
        repository: string,
        file: string,
        before: number | undefined,
      ) {
        yield* checkRepository(repository);
        yield* checkFile(file);
        // One more row than the page tells if older versions exist, and gives the text before the last version.
        const rows = yield* database(
          listVersionsPage({ repository, file, before: before ?? 0, limit: memoryPageSize + 1 }),
        );
        const pageRows = rows.slice(0, memoryPageSize);
        const items = yield* Effect.forEach(pageRows, (row, index) =>
          revertProblem(repository, file, row.id).pipe(
            Effect.map((problem) => ({
              id: row.id,
              time: row.time,
              author: row.author,
              reason: row.reason,
              text: row.text,
              before: index + 1 < rows.length ? (rows[index + 1]?.text ?? "") : "",
              revertible: problem === "",
              revert_problem: problem,
            })),
          ),
        );
        return { versions: items, older: rows.length > memoryPageSize };
      });

      const curatorEdit = Effect.fn("Memory.curatorEdit")(function* (input: {
        readonly repository: string;
        readonly file: string;
        readonly old: string;
        readonly new: string;
        readonly reason: string;
      }) {
        if (Option.isNone(parseFile(input.file))) {
          return {
            refused: `There is no memory file named ${JSON.stringify(input.file)}. Use shared or the name of a role.`,
            text: "",
          };
        }
        if (input.reason.trim() === "") {
          return {
            refused: "The reason is empty. Name the type of change and the evidence.",
            text: "",
          };
        }
        return yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* read(input.repository, input.file);
            let nextText: string;
            if (input.old === "") {
              const prefix = current !== "" && !current.endsWith("\n") ? `${current}\n` : current;
              nextText = `${prefix}${input.new}`;
            } else {
              const count = countOccurrences(current, input.old);
              if (count === 0) {
                return {
                  refused: `The old text does not occur in the memory file ${input.file}.`,
                  text: "",
                };
              }
              if (count > 1) {
                return {
                  refused: `The old text occurs ${count} times in the memory file ${input.file}. Make it longer, so that it occurs one time.`,
                  text: "",
                };
              }
              const index = current.indexOf(input.old);
              nextText =
                current.slice(0, index) + input.new + current.slice(index + input.old.length);
            }
            return yield* saveLocked(
              input.repository,
              input.file,
              "curator",
              input.reason,
              nextText,
            ).pipe(
              Effect.as({
                refused: "",
                text: `Saved the memory file ${input.file}. It has ${countLines(nextText)} of ${maxMemoryLines} lines and ${memoryByteStatus(Buffer.byteLength(nextText, "utf8"), maxMemoryBytes(input.file))}.`,
              }),
              Effect.catchTag("MemoryTooLong", (error) =>
                Effect.succeed({ refused: error.error, text: "" }),
              ),
            );
          }),
        );
      });

      const sizesSection = Effect.fn("Memory.sizesSection")(function* (repository: string) {
        return yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            let section = "# Memory file sizes\n\n";
            for (const file of memoryFileNames) {
              const text = yield* read(repository, file);
              const bytes = Buffer.byteLength(text, "utf8");
              section += `- ${file}: ${memoryByteStatus(bytes, maxMemoryBytes(file))}.\n`;
            }
            section += "\n";
            return section;
          }),
        );
      });

      const newestVersionId = Effect.fn("Memory.newestVersionId")(function* (repository: string) {
        let newest = 0;
        for (const file of memoryFileNames) {
          const row = yield* database(getNewestVersionId({ repository, file }));
          newest = Math.max(newest, row.id);
        }
        return newest;
      });

      const paths = Effect.fn("Memory.paths")(function* (repositories: ReadonlyArray<string>) {
        const found: Array<string> = [];
        for (const repository of repositories) {
          for (const file of memoryFileNames) {
            const target = memoryPath(repository, file);
            if (yield* database(fs.exists(target))) {
              found.push(target);
            }
          }
        }
        return found;
      });

      return Memory.of({
        files,
        versions,
        read,
        save,
        edit,
        revert,
        curatorEdit,
        sizesSection,
        newestVersionId,
        paths,
      });
    }),
  );
}
