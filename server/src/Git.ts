import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  type PlatformError,
  Schema,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { attempt, type GitHubError, type Repository } from "./GitHub.ts";

export class GitError extends Schema.TaggedError<GitError>()("GitError", {
  message: Schema.String,
}) {}

// A git transfer stops when its speed stays below 1000 bytes per second for 120 seconds. The time is long, because a
// server can send no pack data while it counts the objects of a large repository or resolves the deltas of a push.
const defaultLowSpeedLimit = 1000;
const defaultLowSpeedTime = 120;

// The id of the tree with no entry. Git knows it in each repository.
const emptyTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

const configEntries = (token: string, lowSpeedLimit: number, lowSpeedTime: number) => {
  const entries: Array<readonly [string, string]> = [
    ["http.lowSpeedLimit", String(lowSpeedLimit)],
    ["http.lowSpeedTime", String(lowSpeedTime)],
  ];
  if (token !== "") {
    const credentials = Buffer.from(`x-access-token:${token}`).toString("base64");
    entries.push(["http.extraHeader", `AUTHORIZATION: basic ${credentials}`]);
  }
  return entries;
};

const filesystem = <A>(effect: Effect.Effect<A, PlatformError.PlatformError>) =>
  effect.pipe(Effect.mapError((cause) => new GitError({ message: String(cause) })));

const read = (stream: Stream.Stream<Uint8Array, unknown>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);

export class Git extends Context.Service<
  Git,
  {
    // fetch fetches origin into the bare clone of the repository, and makes the clone first when it does not exist.
    // When the repository has no branch at all, it pushes the first commit to the default branch as the bot of the
    // App. The caller holds the git lock.
    readonly fetch: (
      repository: Repository,
      token: string,
    ) => Effect.Effect<void, GitError | GitHubError>;
    // show gives the text of path on origin/branch as the last fetch got it, and none when the file does not exist.
    readonly show: (
      repository: string,
      branch: string,
      path: string,
    ) => Effect.Effect<string | undefined, GitError>;
    // prune removes the records of the worktrees whose directories are gone from the bare clone of the repository.
    readonly prune: (repository: string) => Effect.Effect<void, GitError>;
  }
>()("mobius/server/Git") {
  static readonly layer = Layer.effect(
    Git,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const database = yield* Config.String("MOBIUS_DB");
      const lowSpeedLimit = yield* Config.Int("MOBIUS_GIT_LOW_SPEED_LIMIT").pipe(
        Config.withDefault(defaultLowSpeedLimit),
      );
      const lowSpeedTime = yield* Config.Int("MOBIUS_GIT_LOW_SPEED_TIME").pipe(
        Config.withDefault(defaultLowSpeedTime),
      );
      const dataDirectory = path.dirname(database);
      const bareDirectory = (repository: string) =>
        path.join(dataDirectory, "repos", `${repository}.git`);

      // The token goes to git only in the environment of the process, so no file and no process list shows it. No hook
      // runs, so no code of the repository gets that environment.
      const run = Effect.fn("Git.run")(function* (
        cwd: string,
        token: string,
        args: ReadonlyArray<string>,
        env: Record<string, string> = {},
      ) {
        const entries = configEntries(token, lowSpeedLimit, lowSpeedTime);
        const settings: Record<string, string> = {
          GIT_CONFIG_GLOBAL: path.join(dataDirectory, "agent-env", "gitconfig"),
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_COUNT: String(entries.length),
          ...env,
        };
        entries.forEach(([key, value], index) => {
          settings[`GIT_CONFIG_KEY_${index}`] = key;
          settings[`GIT_CONFIG_VALUE_${index}`] = value;
        });
        const command = ChildProcess.make("git", ["-c", "core.hooksPath=/dev/null", ...args], {
          cwd,
          env: settings,
          extendEnv: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const [out, err, code] = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(command);
            return yield* Effect.all([read(handle.stdout), read(handle.stderr), handle.exitCode], {
              concurrency: 3,
            });
          }),
        ).pipe(Effect.mapError((cause) => new GitError({ message: String(cause) })));
        if (code !== 0) {
          return yield* new GitError({
            message: `git ${args.join(" ")}: exit status ${code}: ${err.trim()}`,
          });
        }
        return out.trim();
      });

      // core.bare moves from the shared config of the bare clone to the config of the clone itself. With
      // extensions.worktreeConfig, a worktree of the clone then does not read core.bare.
      const worktreeConfig = Effect.fn("Git.worktreeConfig")(function* (bare: string) {
        const shared = yield* run(bare, "", [
          "config",
          "--file",
          "config",
          "--default=",
          "--get",
          "core.bare",
        ]);
        if (shared === "") {
          return;
        }
        for (const args of [
          ["config", "extensions.worktreeConfig", "true"],
          ["config", "--worktree", "core.bare", "true"],
          ["config", "--file", "config", "--unset", "core.bare"],
        ]) {
          yield* run(bare, "", args);
        }
      });

      const fetchBare = Effect.fn("Git.fetchBare")(function* (
        repository: Repository,
        token: string,
      ) {
        const bare = bareDirectory(repository.fullName);
        const exists = yield* filesystem(fs.exists(bare));
        if (!exists) {
          // The clone gets its config in a temporary directory, so a failed start leaves no bare clone with part of
          // its config.
          const temporary = `${bare.slice(0, -".git".length)}.new`;
          yield* filesystem(fs.remove(temporary, { recursive: true, force: true }));
          yield* filesystem(
            fs.makeDirectory(path.dirname(temporary), { recursive: true, mode: 0o750 }),
          );
          yield* run(dataDirectory, token, ["clone", "--bare", repository.cloneUrl, temporary]);
          yield* run(temporary, "", [
            "config",
            "remote.origin.fetch",
            "+refs/heads/*:refs/remotes/origin/*",
          ]);
          yield* filesystem(fs.rename(temporary, bare));
        }
        yield* worktreeConfig(bare);
        yield* run(bare, token, ["fetch", "--prune", "origin"]);
      });

      const hasRemoteBranches = Effect.fn("Git.hasRemoteBranches")(function* (bare: string) {
        const refs = yield* run(bare, "", [
          "for-each-ref",
          "--format=%(refname)",
          "refs/remotes/origin",
        ]);
        return refs.split(/\s+/).some((ref) => ref !== "" && ref !== "refs/remotes/origin/HEAD");
      });

      // A failed push is no error when origin/branch exists after the fetch.
      const startBranch = Effect.fn("Git.startBranch")(function* (
        repository: Repository,
        token: string,
        name: string,
        email: string,
      ) {
        const bare = bareDirectory(repository.fullName);
        const id = yield* run(bare, "", ["commit-tree", emptyTree, "-m", "Start"], {
          GIT_AUTHOR_NAME: name,
          GIT_AUTHOR_EMAIL: email,
          GIT_COMMITTER_NAME: name,
          GIT_COMMITTER_EMAIL: email,
        });
        const pushed = yield* run(bare, token, [
          "push",
          "origin",
          `${id}:refs/heads/${repository.defaultBranch}`,
        ]).pipe(Effect.result);
        yield* fetchBare(repository, token);
        if (pushed._tag === "Success") {
          return;
        }
        const exists = yield* run(bare, "", [
          "for-each-ref",
          "--format=%(refname)",
          `refs/remotes/origin/${repository.defaultBranch}`,
        ]);
        if (exists === "") {
          return yield* pushed.failure;
        }
      });

      const fetch = Effect.fn("Git.fetch")(function* (repository: Repository, token: string) {
        yield* fetchBare(repository, token);
        if (yield* hasRemoteBranches(bareDirectory(repository.fullName))) {
          return;
        }
        const login = `${repository.appSlug}[bot]`;
        const user = yield* attempt(() =>
          repository.octokit.request("GET /users/{username}", { username: login }),
        );
        const email = `${user.data.id}+${login}@users.noreply.github.com`;
        yield* startBranch(repository, token, login, email);
      });

      const show = Effect.fn("Git.show")(function* (
        repository: string,
        branch: string,
        file: string,
      ) {
        const bare = bareDirectory(repository);
        const name = `origin/${branch}`;
        const found = yield* run(bare, "", ["ls-tree", "--name-only", name, "--", file]);
        if (found === "") {
          return undefined;
        }
        return yield* run(bare, "", ["show", `${name}:${file}`]);
      });

      const prune = Effect.fn("Git.prune")(function* (repository: string) {
        const bare = bareDirectory(repository);
        const exists = yield* filesystem(fs.exists(bare));
        if (exists) {
          yield* run(bare, "", ["worktree", "prune"]);
        }
      });

      return Git.of({ fetch, show, prune });
    }),
  );
}
