import { assert, describe, it } from "@effect/vitest";
import { Option } from "effect";
import { parseAuthStatus } from "../src/acp/AuthStatus.ts";
import { agentCommand } from "../src/acp/Command.ts";
import { withoutSecrets } from "../src/acp/Secrets.ts";
import { Wire } from "../src/acp/Wire.ts";

const update = (text: string) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", text } },
  });

const response = (id: number) => JSON.stringify({ jsonrpc: "2.0", id, result: {} });
const promptRequest = (id: number) =>
  `${JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params: {} })}\n`;

const lateOf = (wire: Wire, line: string) => {
  const event = wire.note(line);
  return Option.isSome(event) && event.value.type === "update" ? event.value.late : undefined;
};

describe("the wire of an agent", () => {
  it("marks the updates after the response of a prompt as late, and the updates before it as not late", () => {
    const wire = new Wire();
    wire.written(promptRequest(1));
    assert.strictEqual(lateOf(wire, update("a")), false);
    assert.strictEqual(lateOf(wire, update("b")), false);
    assert.isTrue(Option.isNone(wire.note(response(1))));
    assert.strictEqual(lateOf(wire, update("c")), true);
    assert.strictEqual(wire.responseAt, 2);
  });

  it("starts the next prompt with updates that are not late", () => {
    const wire = new Wire();
    wire.written(promptRequest(1));
    wire.note(response(1));
    assert.strictEqual(lateOf(wire, update("late")), true);
    wire.written(promptRequest(2));
    assert.strictEqual(lateOf(wire, update("fresh")), false);
    wire.note(response(2));
    assert.strictEqual(wire.responseAt, 2);
  });

  it("counts an account notification as an event and keeps the response of another request out", () => {
    const wire = new Wire();
    wire.written(promptRequest(3));
    wire.note(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "_auth/status_update",
        params: { authStatus: { kind: "account", label: "Max", detail: "" } },
      }),
    );
    wire.note(response(9));
    wire.note(response(3));
    assert.strictEqual(wire.responseAt, 1);
    assert.strictEqual(wire.events, 1);
  });

  it("gives the raw params of an update that the schemas of the SDK refuse", () => {
    const wire = new Wire();
    const event = wire.note(
      '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"sessionUpdate":"a_future_kind","x":[1, 2]}}}',
    );
    assert.isTrue(Option.isSome(event));
    assert.deepStrictEqual(Option.getOrThrow(event), {
      type: "update",
      params: { sessionId: "s", update: { sessionUpdate: "a_future_kind", x: [1, 2] } },
      late: false,
      chunk: "",
      limited: false,
    });
  });
});

describe("the account notifications", () => {
  it("read the extension notification", () => {
    const status = parseAuthStatus("_auth/status_update", {
      authStatus: { kind: "account", label: "Max", detail: "Pro" },
    });
    assert.deepStrictEqual(Option.getOrThrow(status), {
      kind: "account",
      label: "Max",
      detail: "Pro",
    });
    assert.isTrue(
      Option.isNone(parseAuthStatus("_auth/status_update", { authStatus: { kind: "" } })),
    );
  });

  it("read the standard notification: the account of Claude Code, and the logged out state", () => {
    const account = parseAuthStatus("auth/status_update", {
      state: "authenticated",
      accounts: [{ label: "Max", description: "Pro", _meta: { claudeCode: { kind: "account" } } }],
    });
    assert.deepStrictEqual(Option.getOrThrow(account), {
      kind: "account",
      label: "Max",
      detail: "Pro",
    });
    const out = parseAuthStatus("auth/status_update", { state: "unauthenticated" });
    assert.deepStrictEqual(Option.getOrThrow(out), {
      kind: "none",
      label: "Not logged in",
      detail: "",
    });
    assert.isTrue(Option.isNone(parseAuthStatus("auth/status_update", { accounts: [] })));
  });
});

describe("the secrets of the MCP servers", () => {
  const servers = [
    {
      name: "files",
      url: "",
      headers: [{ name: "Authorization", value: "Bearer s3cr3t<&>" }],
      command: "files-server",
      args: [],
      env: [{ name: "KEY", value: "env-secret" }],
    },
  ];

  it("leave no value in the text, also in its escaped forms, and name the servers", () => {
    const once = JSON.stringify("Bearer s3cr3t<&>").slice(1, -1);
    const html = once.replace(/[<>&]/g, (c) => `\\u00${c.charCodeAt(0).toString(16)}`);
    const text = `refused Bearer s3cr3t<&> and ${once} and ${html} and env-secret`;
    const clean = withoutSecrets(text, servers);
    assert.notInclude(clean, "s3cr3t");
    assert.notInclude(clean, "env-secret");
    assert.strictEqual(clean, "refused *** and *** and *** and *** (MCP servers: files)");
  });

  it("keep the text of a session with no server", () => {
    assert.strictEqual(withoutSecrets("refused", []), "refused");
  });
});

const dropped = (name: string) => /KEY|PASSWORD|SECRET|TOKEN/i.test(name) || /^DSH_/i.test(name);

describe("the command of an agent", () => {
  const input = {
    harness: "claude-code" as const,
    contextLimit: 200000,
    shortCache: true,
    dataDir: "/data",
    ghTokenUrl: "http://127.0.0.1:6363/gh-token/key",
    ghMark: "— Lead of #1",
    portUrl: "",
  };

  it("has the agent environment, the PATH, and no token of GitHub", () => {
    const command = agentCommand(input, "/data/agent-env/bin:/usr/bin", "/data/agent-env");
    assert.strictEqual(command.env["GH_CONFIG_DIR"], "/data/agent-env/gh-config");
    assert.strictEqual(command.env["GIT_CONFIG_GLOBAL"], "/data/agent-env/gitconfig");
    assert.strictEqual(command.env["GIT_TERMINAL_PROMPT"], "0");
    assert.strictEqual(command.env["PATH"], "/data/agent-env/bin:/usr/bin");
    assert.strictEqual(command.env["MOBIUS_GH_SESSION_URL"], input.ghTokenUrl);
    assert.strictEqual(command.env["MOBIUS_GH_MARK"], input.ghMark);
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "MOBIUS_PORT_URL", "MOBIUS_PROCESS_MARK"]) {
      assert.isTrue(name in command.env && command.env[name] === undefined, name);
    }
  });

  it("gives the context window and the short cache only to Claude Code", () => {
    const claude = agentCommand(input, "/bin", "/a");
    assert.strictEqual(claude.env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"], "200000");
    assert.strictEqual(claude.env["FORCE_PROMPT_CACHING_5M"], "1");
    const none = agentCommand({ ...input, contextLimit: 0, shortCache: false }, "/bin", "/a");
    assert.isUndefined(none.env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"]);
    assert.isUndefined(none.env["FORCE_PROMPT_CACHING_5M"]);
    const dsh = agentCommand({ ...input, harness: "dsh" }, "/bin", "/a");
    assert.isUndefined(dsh.env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"]);
    assert.isUndefined(dsh.env["FORCE_PROMPT_CACHING_5M"]);
  });

  it("gives dsh the ACP profile and the danger-full-access mode, and no other harness", () => {
    const dsh = agentCommand({ ...input, harness: "dsh" }, "/bin", "/a");
    assert.deepStrictEqual(dsh.args, ["--profile", "acp"]);
    assert.strictEqual(dsh.env["DSH_PERMISSION_MODE"], "danger-full-access");
    for (const harness of ["claude-code", "antigravity", "devin", "codex"] as const) {
      assert.isUndefined(
        agentCommand({ ...input, harness }, "/bin", "/a").env["DSH_PERMISSION_MODE"],
      );
    }
    assert.deepStrictEqual(agentCommand({ ...input, harness: "devin" }, "/bin", "/a").args, [
      "acp",
    ]);
    assert.strictEqual(
      agentCommand({ ...input, harness: "codex" }, "/bin", "/a").env["NO_BROWSER"],
      "1",
    );
  });

  it("passes the environment names that dsh keeps in the shell of a command", () => {
    for (const name of ["MOBIUS_PROCESS_MARK", "MOBIUS_GH_SESSION_URL", "MOBIUS_GH_MARK"]) {
      assert.isFalse(dropped(name), name);
    }
  });
});
