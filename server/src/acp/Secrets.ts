import type { SessionMcpServer } from "../api/Sessions.ts";

// The number of JSON escapes that withoutSecrets removes from a value. An agent that quotes the request in its error
// escapes the value once, and the error text of Mobius escapes it again.
const escapeDepth = 3;

const escapeOnce = (form: string, html: boolean): string => {
  const plain = JSON.stringify(form)
    .slice(1, -1)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  return html
    ? plain.replace(/[<>&]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
    : plain;
};

// escapedForms gives value and its forms after one to escapeDepth JSON escapes. Each escape can be with or with no
// escape of <, > and &, because the agent and Mobius can be of different languages.
const escapedForms = (value: string): string[] => {
  const forms = [value];
  let level = [value];
  for (let depth = 0; depth < escapeDepth; depth += 1) {
    level = level.flatMap((form) => [escapeOnce(form, true), escapeOnce(form, false)]);
    forms.push(...level);
  }
  return forms;
};

// withoutSecrets gives text with each header value and each environment value of servers removed, also in the
// JSON-escaped forms. With servers, the text names them by their names.
export const withoutSecrets = (
  text: string,
  servers: ReadonlyArray<typeof SessionMcpServer.Type>,
): string => {
  if (servers.length === 0) {
    return text;
  }
  const secrets = servers
    .flatMap((server) => [...server.headers, ...server.env])
    .filter((pair) => pair.value !== "")
    .flatMap((pair) => escapedForms(pair.value))
    .toSorted((a, b) => b.length - a.length);
  const clean = secrets.reduce((result, secret) => result.replaceAll(secret, "***"), text);
  return `${clean} (MCP servers: ${servers.map((server) => server.name).join(", ")})`;
};
