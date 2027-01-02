import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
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

const filesystem = <A, R>(effect: Effect.Effect<A, PlatformError.PlatformError, R>) =>
  effect.pipe(Effect.mapError((cause) => new GitError({ message: String(cause) })));

const read = (stream: Stream.Stream<Uint8Array, unknown>) =>
  stream.pipe(Stream.decodeText(), Stream.mkString);

// ChangedLine is a line that a diff adds or removes. The text keeps the first character, + or -.
export interface ChangedLine {
  readonly file: string;
  readonly text: string;
}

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
    // fetchClone fetches origin into the bare clone using cloneUrl and token, and tells if any remote branch exists.
    // The caller holds the git lock.
    readonly fetchClone: (
      repository: string,
      cloneUrl: string,
      token: string,
    ) => Effect.Effect<boolean, GitError>;
    // startDefaultBranch pushes the first commit to the default branch when no remote branch exists. The caller holds
    // the git lock.
    readonly startDefaultBranch: (
      repository: Repository,
      token: string,
    ) => Effect.Effect<void, GitError | GitHubError>;
    // show gives the text of path on origin/branch as the last fetch got it, and none when the file does not exist.
    readonly show: (
      repository: string,
      branch: string,
      path: string,
    ) => Effect.Effect<string | undefined, GitError>;
    // skillNames gives the names of the folders directly below folder on origin/branch that have a SKILL.md file. An
    // empty folder is the root.
    readonly skillNames: (
      repository: string,
      branch: string,
      folder: string,
    ) => Effect.Effect<ReadonlyArray<string>, GitError>;
    // exportPaths writes the paths below folder of origin/branch into the directory dir, with no .git and no folder
    // prefix. An empty folder is the root.
    readonly exportPaths: (
      repository: string,
      branch: string,
      folder: string,
      dir: string,
      paths: ReadonlyArray<string>,
    ) => Effect.Effect<void, GitError>;
    // tracked tells if the worktree tracks a file in folder.
    readonly tracked: (worktree: string, folder: string) => Effect.Effect<boolean, GitError>;
    // cleanUntracked removes the untracked and the ignored files in folder of the worktree.
    readonly cleanUntracked: (worktree: string, folder: string) => Effect.Effect<void, GitError>;
    // copies gives the exclude patterns that excludeFromStatus wrote for the worktree.
    readonly copies: (worktree: string) => Effect.Effect<ReadonlyArray<string>, GitError>;
    // excludeFromStatus makes git status and git add -A of the worktree ignore the patterns, which are in the format of a
    // .gitignore file. core.excludesFile of the worktree replaces the default user ignore file of git, so the file also
    // has the lines of that file.
    readonly excludeFromStatus: (
      worktree: string,
      patterns: ReadonlyArray<string>,
    ) => Effect.Effect<void, GitError>;
    // prune removes the records of the worktrees whose directories are gone from the bare clone of the repository.
    readonly prune: (repository: string) => Effect.Effect<void, GitError>;
    // addDetachedWorktree makes the worktree dir of the bare clone of the repository, detached at commit. The caller holds
    // the git lock.
    readonly addDetachedWorktree: (
      repository: string,
      dir: string,
      commit: string,
    ) => Effect.Effect<void, GitError>;
    // removeWorktree removes the worktree dir of the bare clone of the repository, with its changes. It also removes a
    // worktree that a killed "git worktree add" left: git cannot remove it, and "git worktree prune" keeps its record
    // because the record is locked. Thus the fallback deletes the record that points to dir, so a new worktree can use dir
    // again. The caller holds the git lock.
    readonly removeWorktree: (repository: string, dir: string) => Effect.Effect<void, GitError>;
    // mergeBase gives the best common ancestor of the commits one and other in the bare clone of the repository.
    readonly mergeBase: (
      repository: string,
      one: string,
      other: string,
    ) => Effect.Effect<string, GitError>;
    // mergeTree gives the tree of the automatic merge of the commits first and second in the bare clone of the
    // repository. A merge with a conflict exits with status 1 and still writes the tree, so it gives that tree.
    readonly mergeTree: (
      repository: string,
      first: string,
      second: string,
    ) => Effect.Effect<string, GitError>;
    // diffFiles gives the names of the files that differ between the trees or commits from and to in the bare clone of
    // the repository.
    readonly diffFiles: (
      repository: string,
      from: string,
      to: string,
    ) => Effect.Effect<ReadonlyArray<string>, GitError>;
    // changedLines gives the lines of git diff base...head in the bare clone of the repository that start with + or -,
    // with the file of each line, in the order of the diff. A rename counts as a removed and an added file.
    readonly changedLines: (
      repository: string,
      base: string,
      head: string,
    ) => Effect.Effect<ReadonlyArray<ChangedLine>, GitError>;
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
      const runProgram = Effect.fn("Git.runProgram")(function* (
        program: string,
        cwd: string,
        token: string,
        args: ReadonlyArray<string>,
        env: Record<string, string> = {},
        okCodes: ReadonlyArray<number> = [0],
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
        const command = ChildProcess.make(program, args, {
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
        if (!okCodes.includes(code)) {
          return yield* new GitError({
            message: `${program} ${args.join(" ")}: exit status ${code}: ${err.trim()}`,
          });
        }
        return out.trim();
      });

      const run = (
        cwd: string,
        token: string,
        args: ReadonlyArray<string>,
        env: Record<string, string> = {},
        okCodes: ReadonlyArray<number> = [0],
      ) => runProgram("git", cwd, token, ["-c", "core.hooksPath=/dev/null", ...args], env, okCodes);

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
        repository: { readonly fullName: string; readonly cloneUrl: string },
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

      const startDefaultBranch = Effect.fn("Git.startDefaultBranch")(function* (
        repository: Repository,
        token: string,
      ) {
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

      const fetchClone = Effect.fn("Git.fetchClone")(function* (
        repository: string,
        cloneUrl: string,
        token: string,
      ) {
        yield* fetchBare({ fullName: repository, cloneUrl }, token);
        return yield* hasRemoteBranches(bareDirectory(repository));
      });

      const fetch = Effect.fn("Git.fetch")(function* (repository: Repository, token: string) {
        yield* fetchBare(repository, token);
        yield* startDefaultBranch(repository, token);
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

      const addDetachedWorktree = Effect.fn("Git.addDetachedWorktree")(function* (
        repository: string,
        dir: string,
        commit: string,
      ) {
        yield* run(bareDirectory(repository), "", ["worktree", "add", "--detach", dir, commit]);
      });

      const mergeBase = Effect.fn("Git.mergeBase")(function* (
        repository: string,
        one: string,
        other: string,
      ) {
        return yield* run(bareDirectory(repository), "", ["merge-base", one, other]);
      });

      const mergeTree = Effect.fn("Git.mergeTree")(function* (
        repository: string,
        first: string,
        second: string,
      ) {
        const out = yield* run(
          bareDirectory(repository),
          "",
          ["merge-tree", "--write-tree", first, second],
          {},
          [0, 1],
        );
        return out.split("\n")[0] ?? "";
      });

      const diffFiles = Effect.fn("Git.diffFiles")(function* (
        repository: string,
        from: string,
        to: string,
      ) {
        const out = yield* run(bareDirectory(repository), "", ["diff", "--name-only", from, to]);
        return out.split(/\s+/).filter((name) => name !== "");
      });

      const changedLines = Effect.fn("Git.changedLines")(function* (
        repository: string,
        base: string,
        head: string,
      ) {
        const out = yield* run(bareDirectory(repository), "", [
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--no-renames",
          "--no-prefix",
          "-U0",
          `${base}...${head}`,
        ]);
        const lines: Array<ChangedLine> = [];
        let file = "";
        let inHeader = false;
        for (const line of out.split("\n")) {
          if (line.startsWith("diff --git ")) {
            inHeader = true;
          } else if (line.startsWith("@@")) {
            inHeader = false;
          } else if (inHeader && line.startsWith("--- ")) {
            file = line.slice(4);
          } else if (inHeader && line.startsWith("+++ ")) {
            const name = line.slice(4);
            if (name !== "/dev/null") {
              file = name;
            }
          } else if (!inHeader && (line.startsWith("+") || line.startsWith("-"))) {
            lines.push({ file, text: line });
          }
        }
        return lines;
      });

      const removeWorktree = Effect.fn("Git.removeWorktree")(function* (
        repository: string,
        dir: string,
      ) {
        const bare = bareDirectory(repository);
        const removed = yield* run(bare, "", [
          "worktree",
          "remove",
          "--force",
          "--force",
          dir,
        ]).pipe(Effect.result);
        if (removed._tag === "Success") {
          return;
        }
        yield* filesystem(fs.remove(dir, { recursive: true, force: true }));
        const parent = yield* filesystem(fs.realPath(path.dirname(dir)));
        const records = path.join(bare, "worktrees");
        if (yield* filesystem(fs.exists(records))) {
          const expected = path.join(parent, path.basename(dir), ".git");
          for (const name of yield* filesystem(fs.readDirectory(records))) {
            const gitdir = path.join(records, name, "gitdir");
            if (
              (yield* filesystem(fs.exists(gitdir))) &&
              (yield* filesystem(fs.readFileString(gitdir))).trim() === expected
            ) {
              yield* filesystem(fs.remove(path.join(records, name), { recursive: true }));
            }
          }
        }
        yield* run(bare, "", ["worktree", "prune"]);
      });

      const skillNames = Effect.fn("Git.skillNames")(function* (
        repository: string,
        branch: string,
        folder: string,
      ) {
        const files = yield* run(bareDirectory(repository), "", [
          "ls-tree",
          "-r",
          "--name-only",
          `origin/${branch}`,
        ]);
        const names: Array<string> = [];
        for (const file of files.split("\n")) {
          const below =
            folder === ""
              ? file
              : file.startsWith(`${folder}/`)
                ? file.slice(folder.length + 1)
                : "";
          if (below.endsWith("/SKILL.md")) {
            const name = below.slice(0, -"/SKILL.md".length);
            if (name !== "" && !name.includes("/")) {
              names.push(name);
            }
          }
        }
        return names;
      });

      const exportPaths = Effect.fn("Git.exportPaths")(function* (
        repository: string,
        branch: string,
        folder: string,
        dir: string,
        paths: ReadonlyArray<string>,
      ) {
        yield* filesystem(fs.makeDirectory(dir, { recursive: true, mode: 0o750 }));
        const tree = folder === "" ? `origin/${branch}` : `origin/${branch}:${folder}`;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const temporary = yield* filesystem(fs.makeTempDirectoryScoped());
            const tarball = path.join(temporary, "skills.tar");
            yield* run(bareDirectory(repository), "", [
              "archive",
              "--format=tar",
              `--output=${tarball}`,
              tree,
              "--",
              ...paths,
            ]);
            yield* runProgram("tar", dir, "", ["-x", "-f", tarball]);
          }),
        );
      });

      const gitDirFile = Effect.fn("Git.gitDirFile")(function* (worktree: string, name: string) {
        const gitDirectory = yield* run(worktree, "", ["rev-parse", "--absolute-git-dir"]);
        return path.join(gitDirectory, name);
      });

      const tracked = Effect.fn("Git.tracked")(function* (worktree: string, folder: string) {
        return (yield* run(worktree, "", ["ls-files", "--", folder])) !== "";
      });

      const cleanUntracked = Effect.fn("Git.cleanUntracked")(function* (
        worktree: string,
        folder: string,
      ) {
        yield* run(worktree, "", ["clean", "-fdx", "--", folder]);
      });

      const copies = Effect.fn("Git.copies")(function* (worktree: string) {
        const file = yield* gitDirFile(worktree, "mobius-copies");
        if (!(yield* filesystem(fs.exists(file)))) {
          return [];
        }
        const content = yield* filesystem(fs.readFileString(file));
        return content.split("\n").filter((line) => line !== "");
      });

      const userIgnoreLines = Effect.fn("Git.userIgnoreLines")(function* () {
        const configHome = yield* Config.String("XDG_CONFIG_HOME").pipe(Config.option);
        const home = yield* Config.String("HOME").pipe(Config.withDefault(""));
        const file = Option.isSome(configHome)
          ? path.join(configHome.value, "git", "ignore")
          : path.join(home, ".config", "git", "ignore");
        if (!(yield* filesystem(fs.exists(file)))) {
          return "";
        }
        return yield* filesystem(fs.readFileString(file));
      });

      const excludeFromStatus = Effect.fn("Git.excludeFromStatus")(function* (
        worktree: string,
        patterns: ReadonlyArray<string>,
      ) {
        const user = yield* userIgnoreLines().pipe(
          Effect.mapError((cause) => new GitError({ message: String(cause) })),
        );
        const list = `${patterns.join("\n")}\n`;
        const copiesFile = yield* gitDirFile(worktree, "mobius-copies");
        yield* filesystem(fs.writeFileString(copiesFile, list, { mode: 0o600 }));
        const excludeFile = yield* gitDirFile(worktree, "mobius-exclude");
        yield* filesystem(
          fs.writeFileString(excludeFile, `${user.replace(/\n+$/, "")}\n${list}`, {
            mode: 0o600,
          }),
        );
        yield* run(worktree, "", ["config", "--worktree", "core.excludesFile", excludeFile]);
      });

      return Git.of({
        fetch,
        fetchClone,
        startDefaultBranch,
        show,
        skillNames,
        exportPaths,
        tracked,
        cleanUntracked,
        copies,
        excludeFromStatus,
        prune,
        addDetachedWorktree,
        removeWorktree,
        mergeBase,
        mergeTree,
        diffFiles,
        changedLines,
      });
    }),
  );
}
