import { type Cause, Context, Duration, Effect, Layer } from "effect";
import {
  type FetchRequest,
  RepositoryFilesFailed,
  type SectionsRequest,
} from "./api/RepositoryFiles.ts";
import type { DatabaseError } from "./api/DatabaseError.ts";
import { Git, type GitError } from "./Git.ts";
import { GitLock, type GitLockError } from "./GitLock.ts";
import { GitHub, type GitHubError, type UnknownRepository } from "./GitHub.ts";
import { GoSocket, type GoSocketError } from "./GoSocket.ts";

const memorySharedFile = "shared";
const memoryRoleFiles = [
  "lead",
  "implementer",
  "reviewer",
  "judge",
  "researcher",
  "diagnoser",
  "curator",
];

const serverSection = () => {
  let text = `The server runs ${process.platform}.`;
  if (process.platform === "darwin") {
    text =
      "The server runs macOS. The shell tools are the BSD tools.\n" +
      "The option -i of sed needs an argument for the suffix of the backup file. For no backup, use an empty suffix: sed -i '' 's|old|new|' file\n" +
      "The commands a, i and c of the BSD sed need a backslash and a new line before the text.";
  }
  text +=
    "\nPut each pattern for a command in quotes, for example --include='*.go'. The shell can be zsh, and zsh does not run a command with an unquoted pattern that matches no file.";
  return `# Server\n\n${text}\n\n`;
};

type Failure =
  | GitError
  | GitLockError
  | GitHubError
  | UnknownRepository
  | DatabaseError
  | GoSocketError
  | Cause.TimeoutError
  | RepositoryFilesFailed;

const failed = Effect.mapError(
  (cause: Failure) => new RepositoryFilesFailed({ error: String(cause) }),
);

export class RepositoryFiles extends Context.Service<
  RepositoryFiles,
  {
    readonly fetch: (
      request: typeof FetchRequest.Type,
    ) => Effect.Effect<void, RepositoryFilesFailed>;
    // sections gives the server section, the facts file, the instruction file of the role and the memory files as
    // prompt sections. The facts file and the instruction file come from the default branch, so a pull request cannot
    // change them for its own agents.
    readonly sections: (
      request: typeof SectionsRequest.Type,
    ) => Effect.Effect<{ readonly text: string; readonly fetched: boolean }, RepositoryFilesFailed>;
  }
>()("mobius/server/RepositoryFiles") {
  static readonly layer = Layer.effect(
    RepositoryFiles,
    Effect.gen(function* () {
      const git = yield* Git;
      const lock = yield* GitLock;
      const github = yield* GitHub;
      const go = yield* GoSocket;

      const fetch = Effect.fn("RepositoryFiles.fetch")(function* (
        request: typeof FetchRequest.Type,
      ) {
        if (request.cloneUrl !== undefined && request.token !== undefined) {
          const hasBranches = yield* lock.withLock(
            git.fetchClone(request.repository, request.cloneUrl, request.token),
          );
          if (hasBranches) {
            return;
          }
          const repository = yield* github.repository(request.repository);
          yield* lock.withLock(git.startDefaultBranch(repository, request.token));
          return;
        }
        const repository = yield* github.repository(request.repository);
        const token = yield* repository.token();
        yield* lock.withLock(git.fetch(repository, token));
      }, failed);

      const memoryText = Effect.fn("RepositoryFiles.memoryText")(function* (
        repository: string,
        file: string,
      ) {
        return (yield* go.readMemory(repository, file)).trim();
      });

      // The Curator gets each role file in the section "Memory of the roles". Each other role gets only its own file in
      // the section "Memory of the role". An empty file gives no section.
      const memorySections = Effect.fn("RepositoryFiles.memorySections")(function* (
        repository: string,
        role: string,
      ) {
        let sections = "";
        const shared = yield* memoryText(repository, memorySharedFile);
        if (shared !== "") {
          sections += `# Memory\n\n${shared}\n\n`;
        }
        if (role === "curator") {
          let roles = "";
          for (const file of memoryRoleFiles) {
            const text = yield* memoryText(repository, file);
            if (text !== "") {
              roles += `## ${file}\n\n${text}\n\n`;
            }
          }
          return roles === "" ? sections : `${sections}# Memory of the roles\n\n${roles}`;
        }
        const text = yield* memoryText(repository, role);
        return text === "" ? sections : `${sections}# Memory of the role\n\n${text}\n\n`;
      });

      const sections = Effect.fn("RepositoryFiles.sections")(function* (
        request: typeof SectionsRequest.Type,
      ) {
        const fetchAttempt =
          request.fetchError !== undefined
            ? Effect.fail(new RepositoryFilesFailed({ error: request.fetchError }))
            : fetch({
                repository: request.repository,
                cloneUrl: request.cloneUrl,
                token: request.token,
              });
        const fetchOnce =
          request.fetchTimeoutMillis > 0
            ? fetchAttempt.pipe(Effect.timeout(Duration.millis(request.fetchTimeoutMillis)))
            : fetchAttempt;
        const fetched = yield* fetchOnce.pipe(
          Effect.as(true),
          Effect.catch((cause) =>
            request.role === "lead"
              ? Effect.logWarning("The fetch for the Lead failed, use the last fetch.").pipe(
                  Effect.annotateLogs({ repository: request.repository, error: String(cause) }),
                  Effect.as(false),
                )
              : Effect.fail(new RepositoryFilesFailed({ error: String(cause) })),
          ),
        );
        let text = serverSection();
        const files = [
          { heading: "Repository facts", path: "AGENTS.md" },
          { heading: "Role instructions", path: `.mobius/roles/${request.role}.md` },
        ];
        const shown = yield* lock.withLock(
          Effect.forEach(files, (file) =>
            git.show(request.repository, request.defaultBranch, file.path),
          ),
        );
        files.forEach((file, index) => {
          const shownText = shown[index];
          if (shownText !== undefined) {
            text += `# ${file.heading}\n\n${shownText}\n\n`;
          }
        });
        text += yield* memorySections(request.repository, request.role);
        return { text, fetched };
      }, failed);

      return RepositoryFiles.of({ fetch, sections });
    }),
  );
}
