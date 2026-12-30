import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { GoSocket } from "../GoSocket.ts";
import { IssueBindings } from "../IssueBindings.ts";
import type { OwnerRecord } from "../IssueBindings.ts";
import { SessionBinding } from "../SessionBinding.ts";
import { Api } from "./Api.ts";
import type { IssueSetting, IssueSettingRefused } from "./IssueSettings.ts";

interface Path {
  readonly owner: string;
  readonly name: string;
  readonly number: number;
}

const emptyBinding = { harness: "", model: "", effort: "", context: 0, max: 0 };

export const IssueSettingsHandlers = HttpApiBuilder.group(
  Api,
  "issueSettings",
  Effect.fn(function* (handlers) {
    const bindings = yield* IssueBindings;
    const goSocket = yield* GoSocket;

    const answer = (record: OwnerRecord) =>
      (record.chats.length === 0 ? Effect.void : goSocket.record(record)).pipe(
        Effect.as({ record: record.text }),
      );

    const set = (role: string, path: Path, setting: typeof IssueSetting.Type) =>
      bindings
        .setSetting(role, `${path.owner}/${path.name}`, path.number, setting)
        .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.flatMap(answer));

    const clear = (role: string, path: Path) =>
      bindings
        .clearSetting(role, `${path.owner}/${path.name}`, path.number)
        .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.flatMap(answer));

    const inWorkstream = <A, E, R>(path: Path, effect: Effect.Effect<A, E, R>) =>
      bindings
        .checkOpenWorkstream(`${path.owner}/${path.name}`, path.number)
        .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.andThen(effect));

    return handlers
      .handle("setTaskImplementer", ({ params, payload }) => set("implementer", params, payload))
      .handle("clearTaskImplementer", ({ params }) => clear("implementer", params))
      .handle("setWorkstreamImplementer", ({ params, payload }) =>
        inWorkstream(params, set("implementer", params, payload)),
      )
      .handle("clearWorkstreamImplementer", ({ params }) =>
        inWorkstream(params, clear("implementer", params)),
      )
      .handle("setWorkstreamLead", ({ params, payload }) =>
        inWorkstream(params, set("lead", params, payload)),
      )
      .handle("clearWorkstreamLead", ({ params }) => inWorkstream(params, clear("lead", params)))
      .handle("setWorkstreamOperator", ({ params, payload }) =>
        inWorkstream(params, set("operator", params, payload)),
      )
      .handle("clearWorkstreamOperator", ({ params }) =>
        inWorkstream(params, clear("operator", params)),
      );
  }),
);

const refused = (error: IssueSettingRefused) => Effect.succeed({ refused: error.error });

export const IssueBindingsHandlers = HttpApiBuilder.group(
  Api,
  "issueBindings",
  Effect.fn(function* (handlers) {
    const bindings = yield* IssueBindings;
    const sessions = yield* SessionBinding;

    return handlers
      .handle("sessionBinding", ({ payload }) =>
        Effect.gen(function* () {
          const current = yield* sessions.binding(payload);
          const next =
            payload.setting === undefined
              ? emptyBinding
              : yield* sessions.next(payload, payload.setting);
          return { refused: "", ...current, next };
        }).pipe(
          Effect.catchTag("IssueSettingRefused", (error) =>
            Effect.succeed({
              refused: error.error,
              ...emptyBinding,
              level: "",
              next: emptyBinding,
            }),
          ),
        ),
      )
      .handle("nextBinding", ({ payload }) =>
        bindings.next(payload.role, payload.repository, payload.issue).pipe(
          Effect.map((binding) => ({ refused: "", ...binding })),
          Effect.catchTag("IssueSettingRefused", (error) =>
            Effect.succeed({
              refused: error.error,
              harness: "",
              model: "",
              effort: "",
              level: "",
            }),
          ),
        ),
      )
      .handle("setBinding", ({ payload }) =>
        bindings
          .set(payload.role, payload.repository, payload.issue, payload)
          .pipe(
            Effect.as({ refused: "" }),
            Effect.catchTags({ IssueSettingRefused: refused, GoSocketError: Effect.die }),
          ),
      )
      .handle("clearBinding", ({ payload }) =>
        bindings
          .clear(payload.role, payload.repository, payload.issue)
          .pipe(
            Effect.as({ refused: "" }),
            Effect.catchTags({ IssueSettingRefused: refused, GoSocketError: Effect.die }),
          ),
      );
  }),
);
