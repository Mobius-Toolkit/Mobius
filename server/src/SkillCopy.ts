import { posix } from "node:path";
import { Context, DateTime, Effect, FileSystem, Layer, Option, Path, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { skillDirectory } from "./acp/SkillUse.ts";
import type { Harness } from "./api/Sessions.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import { Git, GitError } from "./Git.ts";
import { GitLock, type GitLockError } from "./GitLock.ts";
import { GitHub } from "./GitHub.ts";
import { RepositoryFiles } from "./RepositoryFiles.ts";

const database = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

const filesystem = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(Effect.mapError((cause) => new GitError({ message: String(cause) })));

const skillRepositoryName = "mobius-skills";

// The name of a Role in the config is its id, but for the Lead.
const configName = (role: string): string => (role === "lead_chat" ? "lead" : role);

const Frontmatter = Schema.Struct({
  metadata: Schema.optional(
    Schema.Struct({
      roles: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
    }),
  ),
});

const decodeFrontmatter = Schema.decodeUnknownOption(Frontmatter);

// goesTo tells whether the skill with the text of its SKILL.md goes to the Role with the config name role. A skill with
// no valid metadata.roles goes to each Role. metadata.roles is a comma-separated string or a list of strings.
export const goesTo = (text: string, role: string): boolean => {
  if (!text.startsWith("---\n")) {
    return true;
  }
  const rest = text.slice("---\n".length);
  const end = rest.indexOf("\n---");
  if (end < 0) {
    return true;
  }
  const parsed = Option.liftThrowable(() => Bun.YAML.parse(rest.slice(0, end)))();
  const frontmatter = Option.flatMap(parsed, decodeFrontmatter);
  if (Option.isNone(frontmatter)) {
    return true;
  }
  const roles = frontmatter.value.metadata?.roles;
  if (roles === undefined) {
    return true;
  }
  const names = (typeof roles === "string" ? roles.split(",") : roles)
    .map((name) => name.trim())
    .filter((name) => name !== "");
  return names.length === 0 || names.includes(role);
};

export interface SkillCopyRequest {
  readonly organization: string;
  readonly repository: string;
  readonly role: string;
  readonly dir: string;
  readonly harness: typeof Harness.Type;
}

export class SkillCopy extends Context.Service<
  SkillCopy,
  {
    // copy writes the skills of the default branch of the skill repository of the organization into the skill folder of the
    // Harness in the directory of the session, and adds a session_skills row for each copied skill. A skill that is only
    // on another branch never reaches the session. In a worktree, it skips a skill whose folder exists, and it excludes
    // each copied skill from the git status.
    readonly copy: (
      session: number,
      request: SkillCopyRequest,
    ) => Effect.Effect<void, GitError | GitLockError | DatabaseError>;
    // carry gives the session to the skills of the session from, for a round that continues a kept session.
    readonly carry: (from: number, to: number) => Effect.Effect<void, DatabaseError>;
  }
>()("mobius/server/SkillCopy") {
  static readonly layer = Layer.effect(
    SkillCopy,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = yield* Git;
      const lock = yield* GitLock;
      const github = yield* GitHub;
      const files = yield* RepositoryFiles;

      const addSkill = SqlSchema.void({
        Request: Schema.Struct({
          session: Schema.Int,
          organization: Schema.String,
          repository: Schema.String,
          role: Schema.String,
          harness: Schema.String,
          skill: Schema.String,
          copiedAt: Schema.String,
        }),
        execute: (row) => sql`
          INSERT INTO session_skills (session, organization, repository, role, harness, skill, copied_at)
          VALUES (${row.session}, ${row.organization}, ${row.repository}, ${row.role}, ${row.harness}, ${row.skill},
                  ${row.copiedAt})`,
      });

      const carrySkills = SqlSchema.void({
        Request: Schema.Struct({ from: Schema.Int, to: Schema.Int, copiedAt: Schema.String }),
        execute: (row) => sql`
          INSERT INTO session_skills (session, organization, repository, role, harness, skill, copied_at)
          SELECT ${row.to}, organization, repository, role, harness, skill, ${row.copiedAt}
          FROM session_skills WHERE session = ${row.from}`,
      });

      // exportSkills copies the skills into folder and gives the exclude pattern of each copied skill.
      const exportSkills = Effect.fn("SkillCopy.exportSkills")(function* (
        session: number,
        request: SkillCopyRequest,
        folder: string,
        worktree: boolean,
      ) {
        const repositories = yield* github.repositories();
        const skills = repositories.find(
          (repository) =>
            repository.owner === request.organization && repository.name === skillRepositoryName,
        );
        if (skills === undefined) {
          return [];
        }
        yield* files
          .fetch({ repository: skills.fullName })
          .pipe(
            Effect.catchTag("RepositoryFilesFailed", (error) =>
              Effect.logWarning(
                "The fetch of the skill repository failed, use the last fetch.",
              ).pipe(Effect.annotateLogs({ repository: skills.fullName, error: error.error })),
            ),
          );
        return yield* lock.withLock(
          Effect.gen(function* () {
            const branch = skills.defaultBranch;
            const general = yield* git
              .skillNames(skills.fullName, branch, "")
              .pipe(
                Effect.catchTag("GitError", (error) =>
                  Effect.logWarning("The skill repository has no skills.").pipe(
                    Effect.annotateLogs({ repository: skills.fullName, error: error.message }),
                    Effect.as(undefined),
                  ),
                ),
              );
            if (general === undefined) {
              return [];
            }
            const slash = request.repository.indexOf("/");
            const repositoryFolder =
              slash < 0 ? "" : posix.join("repos", request.repository.slice(slash + 1));
            const own =
              repositoryFolder === ""
                ? []
                : yield* git.skillNames(skills.fullName, branch, repositoryFolder);
            const role = configName(request.role);
            const excluded: Array<string> = [];
            const groups = [
              { folder: "", names: general.filter((name) => !own.includes(name)) },
              { folder: repositoryFolder, names: own },
            ];
            for (const group of groups) {
              const copied: Array<string> = [];
              for (const name of group.names) {
                const text = yield* git.show(
                  skills.fullName,
                  branch,
                  posix.join(group.folder, name, "SKILL.md"),
                );
                if (text === undefined || !goesTo(text, role)) {
                  continue;
                }
                const exists = yield* filesystem(fs.exists(path.join(request.dir, folder, name)));
                if (worktree && exists) {
                  continue;
                }
                copied.push(name);
                excluded.push(`/${posix.join(folder, name)}/`);
              }
              if (copied.length === 0) {
                continue;
              }
              yield* git.exportPaths(
                skills.fullName,
                branch,
                group.folder,
                path.join(request.dir, folder),
                copied,
              );
              for (const name of copied) {
                yield* database(
                  addSkill({
                    session,
                    organization: request.organization,
                    repository: request.repository,
                    role: request.role,
                    harness: request.harness,
                    skill: name,
                    copiedAt: DateTime.formatIso(yield* DateTime.now),
                  }),
                ).pipe(
                  Effect.catchTag("DatabaseError", (error) =>
                    Effect.logWarning("The skill row of the session was not added").pipe(
                      Effect.annotateLogs({
                        session: String(session),
                        skill: name,
                        error: String(error.cause),
                      }),
                    ),
                  ),
                );
              }
            }
            return excluded;
          }),
        );
      });

      const copy = Effect.fn("SkillCopy.copy")(function* (
        session: number,
        request: SkillCopyRequest,
      ) {
        const folder = skillDirectory(request.harness);
        const worktree = yield* filesystem(fs.exists(path.join(request.dir, ".git")));
        if (!worktree) {
          yield* filesystem(
            fs.remove(path.join(request.dir, folder), { recursive: true, force: true }),
          );
          yield* exportSkills(session, request, folder, false);
          return;
        }
        for (const pattern of yield* git.copies(request.dir)) {
          const earlier = pattern.replace(/^\/+|\/+$/g, "");
          if (yield* git.tracked(request.dir, earlier)) {
            yield* git.cleanUntracked(request.dir, earlier);
          } else {
            yield* filesystem(
              fs.remove(path.join(request.dir, earlier), { recursive: true, force: true }),
            );
          }
        }
        const excluded = yield* exportSkills(session, request, folder, true);
        yield* git.excludeFromStatus(request.dir, excluded);
      });

      const carry = Effect.fn("SkillCopy.carry")((from: number, to: number) =>
        DateTime.now.pipe(
          Effect.flatMap((time) =>
            database(carrySkills({ from, to, copiedAt: DateTime.formatIso(time) })),
          ),
        ),
      );

      return SkillCopy.of({ copy, carry });
    }),
  );
}
