import { spawn } from "node:child_process";
import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Schema } from "effect";

// A fake ACP agent. It answers on stdout the JSON-RPC requests on stdin. The environment names MOBIUS_FAKE_* choose what
// it does. It writes the files of its working directory that the tests read.

const claudeOptions = [
  {
    type: "select",
    id: "model",
    name: "Model",
    category: "model",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "sonnet", name: "Sonnet" },
    ],
  },
  {
    type: "select",
    id: "effort",
    name: "Effort",
    category: "thought_level",
    currentValue: "high",
    options: [
      {
        group: "all",
        name: "All",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
      },
    ],
  },
  {
    type: "select",
    id: "mode",
    name: "Mode",
    category: "mode",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "bypassPermissions", name: "Bypass" },
      { value: "yolo", name: "Yolo" },
    ],
  },
];

const dshOptions = [
  {
    type: "select",
    id: "model",
    name: "Model",
    category: "model",
    currentValue: '["deepseek-official","deepseek-v4-flash"]',
    options: [
      {
        group: "deepseek-account",
        name: "DeepSeek Account",
        options: [
          { value: '["deepseek-account","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
          { value: '["deepseek-account","deepseek-v4-pro"]', name: "DeepSeek-V4-Pro" },
        ],
      },
    ],
  },
  {
    type: "select",
    id: "reasoning_effort",
    name: "Reasoning effort",
    category: "thought_level",
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
];

const codexOptions = [
  {
    type: "select",
    id: "mode",
    name: "Mode",
    category: "mode",
    currentValue: "agent",
    options: [
      { value: "agent", name: "Auto review" },
      { value: "agent-full-access", name: "Full access" },
    ],
  },
  {
    type: "select",
    id: "model",
    name: "Model",
    category: "model",
    currentValue: "gpt-6-luna",
    options: [
      { value: "gpt-6-luna", name: "6 Luna" },
      { value: "gpt-5.6-terra", name: "5.6 Terra" },
    ],
  },
  {
    type: "select",
    id: "reasoning_effort",
    name: "Reasoning effort",
    category: "thought_level",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
    ],
  },
];

const kind = process.env["MOBIUS_FAKE_OPTIONS"] ?? "claude";
const options = kind === "dsh" ? dshOptions : kind === "codex" ? codexOptions : claudeOptions;

const sessionId = `fake-session-${process.pid}`;

const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);

// The detached process is not a system program, because ps shows the environment of no system program on macOS.
const detachedScript = `
  const fs = require("node:fs");
  fs.writeFileSync("detached-pid", String(process.pid));
  process.on("SIGTERM", () => {
    fs.writeFileSync("detached-pid.term", "");
    process.exit(0);
  });
  setInterval(() => {}, 1000);
`;

const startDetached = () => {
  spawn(process.execPath, ["-e", detachedScript], { detached: true, stdio: "ignore" }).unref();
};

const Message = Schema.Struct({
  id: Schema.optional(Schema.Number),
  method: Schema.optional(Schema.String),
  params: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
  result: Schema.optional(
    Schema.Struct({
      outcome: Schema.optional(Schema.Struct({ optionId: Schema.optional(Schema.String) })),
    }),
  ),
});
const decodeMessage = Schema.decodeUnknownSync(Schema.fromJsonString(Message));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

let servers: Schema.Json = [];
const sets: string[] = [];
let permissionRequest: number | undefined;
let promptRequest: number | undefined;

const finishPrompt = (outcome: { optionId?: string }) => {
  const text = `mcp ${JSON.stringify(servers)}; set ${sets.join(" ")}; permission ${outcome.optionId}`;
  const argsText = kind === "dsh" ? `; args ${process.argv.slice(2).join(" ")}` : "";
  const browser = kind === "codex" ? `; NO_BROWSER=${process.env["NO_BROWSER"]}` : "";
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `${text}${argsText}${browser}` },
      },
    },
  });
  if (process.env["MOBIUS_FAKE_FUTURE"] === "1") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "a_future_kind", x: [1, 2] } },
    });
  }
  if (process.env["MOBIUS_FAKE_AUTH"] === "1") {
    send({
      jsonrpc: "2.0",
      method: "_auth/status_update",
      params: { authStatus: { kind: "account", label: "Claude Max", detail: "Pro" } },
    });
  }
  send({
    jsonrpc: "2.0",
    id: promptRequest,
    result: {
      stopReason: "end_turn",
      usage: { inputTokens: 3, outputTokens: 4 },
      _meta: { model: "fake" },
    },
  });
  if (process.env["MOBIUS_FAKE_LATE"] === "1") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "late" },
        },
      },
    });
  }
};

const login = "login";
const foundNoLogin = "found-no-login";

const answer = async (id: number, method: string, params: Record<string, Schema.Json>) => {
  switch (method) {
    case "initialize": {
      if (process.env["MOBIUS_FAKE_KEYCHAIN"] === "1") {
        if (!existsSync(login)) {
          writeFileSync(foundNoLogin, "");
          return;
        }
        rmSync(login);
        for (let tries = 0; tries < 100 && !existsSync(foundNoLogin); tries += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        writeFileSync(login, "");
      }
      if (process.env["MOBIUS_FAKE_DETACHED"] === "1") {
        startDetached();
      }
      if (process.env["MOBIUS_FAKE_HANG"] === "1") {
        writeFileSync("pid", String(process.pid));
        return;
      }
      const steering = process.env["MOBIUS_FAKE_STEERING"] !== undefined;
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { promptCapabilities: { image: true } },
          ...(steering ? { _meta: { steering: { supported: true } } } : {}),
        },
      });
      if (process.env["MOBIUS_FAKE_AUTH_AT_START"] === "1") {
        send({
          jsonrpc: "2.0",
          method: "auth/status_update",
          params: {
            state: "authenticated",
            accounts: [
              { label: "Max", description: "Pro", _meta: { claudeCode: { kind: "account" } } },
            ],
          },
        });
      }
      return;
    }
    case "session/new": {
      servers = params["mcpServers"] ?? [];
      const errorData = process.env["MOBIUS_FAKE_ERROR_DATA"];
      if (errorData !== undefined) {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: "Internal error", data: decodeJson(errorData) },
        });
        return;
      }
      if (process.env["MOBIUS_FAKE_REFUSE"] === "1") {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: `refused ${JSON.stringify(servers)}` },
        });
        return;
      }
      if (process.env["MOBIUS_FAKE_REFUSE"] === "quoted") {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32603, message: `refused ${JSON.stringify(JSON.stringify(servers))}` },
        });
        return;
      }
      writeFileSync("servers.json", JSON.stringify(servers));
      writeFileSync("meta.json", JSON.stringify(params["_meta"] ?? null));
      send({ jsonrpc: "2.0", id, result: { sessionId, configOptions: options } });
      return;
    }
    case "session/set_config_option":
      sets.push(`${String(params["configId"])}=${String(params["value"])}`);
      if (process.env["MOBIUS_FAKE_CONFIG_UPDATE"] === "1") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "config_option_update", configOptions: options },
          },
        });
      }
      send({ jsonrpc: "2.0", id, result: { configOptions: options } });
      return;
    case "_session/steering":
      writeFileSync("steering.json", JSON.stringify(params));
      send({
        jsonrpc: "2.0",
        id,
        result: { outcome: process.env["MOBIUS_FAKE_STEERING"] },
      });
      return;
    case "session/prompt": {
      promptRequest = id;
      writeFileSync("prompt.json", JSON.stringify(params["prompt"]));
      if (process.env["MOBIUS_FAKE_PROMPT_HANG"] === "1") {
        return;
      }
      permissionRequest = 1000 + id;
      const dsh = kind === "dsh";
      send({
        jsonrpc: "2.0",
        id: permissionRequest,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "call-1" },
          options: dsh
            ? [
                { optionId: "reject-once", name: "Reject once", kind: "reject_once" },
                { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
              ]
            : [
                { optionId: "reject", name: "Reject", kind: "reject_once" },
                { optionId: "always", name: "Always", kind: "allow_always" },
              ],
        },
      });
      return;
    }
  }
  send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
};

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = decodeMessage(line);
  if (message.method === undefined && message.id === permissionRequest) {
    finishPrompt({ optionId: message.result?.outcome?.optionId });
    return;
  }
  if (message.method === "session/cancel") {
    appendFileSync("cancel", "cancelled\n");
    return;
  }
  if (message.id !== undefined && message.method !== undefined) {
    void answer(message.id, message.method, message.params ?? {});
  }
});
