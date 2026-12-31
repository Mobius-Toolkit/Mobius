import { Effect, Option } from "effect";
import { FileSystem } from "effect/FileSystem";
import { Path } from "effect/Path";
import { markEnv } from "./Marks.ts";

type Harness = "claude-code" | "antigravity" | "devin" | "dsh" | "codex";

export const program = (harness: Harness): string => {
  switch (harness) {
    case "antigravity":
      return "agy_acp_server";
    case "devin":
      return "devin";
    case "dsh":
      return "dsh";
    case "codex":
      return "codex-acp";
    case "claude-code":
      return "claude-agent-acp";
  }
};

// The modes that run each tool with no permission request. Devin and dsh have no mode option.
export const fullAutoModes: Partial<Record<Harness, string>> = {
  "claude-code": "bypassPermissions",
  antigravity: "yolo",
  codex: "agent-full-access",
};

export const ghUrlEnv = "MOBIUS_GH_SESSION_URL";
export const ghMarkEnv = "MOBIUS_GH_MARK";
export const portUrlEnv = "MOBIUS_PORT_URL";
const contextWindowEnv = "CLAUDE_CODE_AUTO_COMPACT_WINDOW";
const shortCacheEnv = "FORCE_PROMPT_CACHING_5M";

// The names that a session never inherits from Mobius.
const dropped = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  ghUrlEnv,
  ghMarkEnv,
  portUrlEnv,
  contextWindowEnv,
  shortCacheEnv,
  markEnv,
];

export interface CommandInput {
  readonly harness: Harness;
  readonly contextLimit: number;
  readonly shortCache: boolean;
  readonly dataDir: string;
  readonly ghTokenUrl: string;
  readonly ghMark: string;
  readonly portUrl: string;
}

export interface AgentCommand {
  readonly args: ReadonlyArray<string>;
  // A value of undefined removes the name from the environment of Mobius.
  readonly env: Record<string, string | undefined>;
}

// scriptEnv gives the environment of a process that an agent session starts: the names that it never inherits, the
// agent environment, and the URLs of the session. Its PATH is path.
export const scriptEnv = (
  input: Pick<CommandInput, "ghTokenUrl" | "ghMark" | "portUrl">,
  path: string,
  agentEnv: string,
) => {
  const env: Record<string, string | undefined> = Object.fromEntries(
    dropped.map((name) => [name, undefined]),
  );
  env["GH_CONFIG_DIR"] = `${agentEnv}/gh-config`;
  env["GIT_CONFIG_GLOBAL"] = `${agentEnv}/gitconfig`;
  env["GIT_TERMINAL_PROMPT"] = "0";
  env["PATH"] = path;
  if (input.ghTokenUrl !== "") {
    env[ghUrlEnv] = input.ghTokenUrl;
  }
  if (input.ghMark !== "") {
    env[ghMarkEnv] = input.ghMark;
  }
  if (input.portUrl !== "") {
    env[portUrlEnv] = input.portUrl;
  }
  return env;
};

// agentCommand gives the arguments and the environment of the Harness process. Its PATH is path.
export const agentCommand = (input: CommandInput, path: string, agentEnv: string): AgentCommand => {
  const env = scriptEnv(input, path, agentEnv);
  const args: string[] = [];
  switch (input.harness) {
    case "devin":
      args.push("acp");
      break;
    case "dsh":
      args.push("--profile", "acp");
      // Mobius cannot know the folders that a session must write, so the shell of dsh has no sandbox.
      env["DSH_PERMISSION_MODE"] = "danger-full-access";
      break;
    case "codex":
      env["NO_BROWSER"] = "1";
      break;
  }
  if (input.harness === "claude-code") {
    if (input.contextLimit > 0) {
      env[contextWindowEnv] = String(input.contextLimit);
    }
    if (input.shortCache) {
      env[shortCacheEnv] = "1";
    }
  }
  return { args, env };
};

// findProgram gives the first executable file of name on path.
export const findProgram = Effect.fn("Command.findProgram")(function* (name: string, path: string) {
  const fs = yield* FileSystem;
  const paths = yield* Path;
  for (const dir of path.split(":")) {
    const file = paths.join(dir, name);
    const info = yield* fs.stat(file).pipe(Effect.option);
    if (Option.isSome(info) && info.value.type === "File" && (info.value.mode & 0o111) !== 0) {
      return Option.some(file);
    }
  }
  return Option.none<string>();
});
