import { Effect, Option, Schema } from "effect";

export const authStatusMethod = "auth/status_update";
// The extension notification of the same account.
export const extensionAuthStatusMethod = "_auth/status_update";

// The account that Claude Code uses. kind is "account" for the Claude subscription. The other kinds are "api_key",
// "gateway", "external" and "none" (logged out). It has no email: the notification has one, and nothing reads it.
export interface AuthStatus {
  readonly kind: string;
  readonly label: string;
  readonly detail: string;
}

const text = Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("")));

const Extension = Schema.Struct({
  authStatus: Schema.Struct({ kind: text, label: text, detail: text }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({ kind: "", label: "", detail: "" })),
  ),
});

const Standard = Schema.Struct({
  state: text,
  accounts: Schema.Array(
    Schema.Struct({
      label: text,
      description: text,
      _meta: Schema.Struct({
        claudeCode: Schema.Struct({ kind: text }).pipe(
          Schema.withDecodingDefaultKey(Effect.succeed({ kind: "" })),
        ),
      }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({ claudeCode: { kind: "" } }))),
    }),
  ).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});

const decodeExtension = Schema.decodeUnknownOption(Extension);
const decodeStandard = Schema.decodeUnknownOption(Standard);

// parseAuthStatus reads the params of an auth/status_update or _auth/status_update notification. It gives none when the
// notification does not tell the account.
export const parseAuthStatus = (method: string, params: Schema.Json): Option.Option<AuthStatus> => {
  if (method === extensionAuthStatusMethod) {
    return decodeExtension(params).pipe(
      Option.map((message) => message.authStatus),
      Option.filter((status) => status.kind !== ""),
    );
  }
  return decodeStandard(params).pipe(
    Option.flatMap((message) => {
      if (message.state === "unauthenticated") {
        return Option.some({ kind: "none", label: "Not logged in", detail: "" });
      }
      const account = message.accounts[0];
      if (account === undefined || account["_meta"].claudeCode.kind === "") {
        return Option.none();
      }
      return Option.some({
        kind: account["_meta"].claudeCode.kind,
        label: account.label,
        detail: account.description,
      });
    }),
  );
};
