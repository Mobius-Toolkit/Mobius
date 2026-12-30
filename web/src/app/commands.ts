import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Command } from "foldkit";
import * as Navigation from "foldkit/navigation";
import { Api } from "server/api";
import { failureOf, unavailable, unreadable } from "@/lib/apiFailure";
import { goBackOr, pushUrl, replaceUrl, settleScroll } from "@/lib/navigation";
import {
  cancelUpgrade,
  completeWorkstream,
  getDrain,
  getNetwork,
  getRelease,
  getUpgrade,
  listCIStops,
  listGitHubApps,
  listOrganizations,
  listReleaseChanges,
  login,
  setAutopilot,
  startUpgrade,
} from "@/api/api.gen";
import { startLimit } from "@/lib/events";
import { request } from "@/lib/effects";
import { showRecord } from "@/lib/notice";
import { loadWorkstreams } from "@/lib/workstreams";
import { SwitchKind } from "@/settings/schemas";
import { Message } from "./message";
import { WorkstreamAutopilot } from "./model";

export const Navigate = Command.define("Navigate", {
  args: { path: Schema.String },
  messages: [Message.CompletedNavigate],
  execute: ({ path }) => pushUrl(path).pipe(Effect.as(Message.CompletedNavigate())),
});

export const SettleScroll = Command.define("SettleScroll", {
  messages: [Message.CompletedSettleScroll],
  execute: settleScroll.pipe(Effect.as(Message.CompletedSettleScroll())),
});

export const WaitForStart = Command.define("WaitForStart", {
  messages: [Message.StartLimitReached],
  execute: Effect.sleep(startLimit).pipe(Effect.as(Message.StartLimitReached())),
});

export const ReplaceUrl = Command.define("ReplaceUrl", {
  args: { path: Schema.String },
  messages: [Message.CompletedReplaceUrl],
  execute: ({ path }) => replaceUrl(path).pipe(Effect.as(Message.CompletedReplaceUrl())),
});

export const GoBack = Command.define("GoBack", {
  args: { parent: Schema.String },
  messages: [Message.CompletedGoBack],
  execute: ({ parent }) => goBackOr(parent).pipe(Effect.as(Message.CompletedGoBack())),
});

export const LoadExternal = Command.define("LoadExternal", {
  args: { href: Schema.String },
  messages: [Message.CompletedLoadExternal],
  execute: ({ href }) => Navigation.load(href).pipe(Effect.as(Message.CompletedLoadExternal())),
});

export const Reload = Command.define("Reload", {
  messages: [Message.CompletedReload],
  execute: Effect.sync(() => window.location.reload()).pipe(Effect.as(Message.CompletedReload())),
});

export const LoadApp = Command.define("LoadApp", {
  messages: [
    Message.AppsAndOrganizationsLoaded,
    Message.ShowLogin,
    Message.LoadAppFailed,
    Message.OnlineChanged,
  ],
  execute: Effect.gen(function* () {
    const [appsRes, orgsRes] = yield* Effect.all(
      [request(() => listGitHubApps()), request(() => listOrganizations())],
      { concurrency: "unbounded" },
    );
    if (appsRes.status === 401 || orgsRes.status === 401) {
      return Message.ShowLogin();
    }
    if (appsRes.status !== 200) {
      return Message.LoadAppFailed({ error: appsRes.data.error });
    }
    if (orgsRes.status !== 200) {
      return Message.LoadAppFailed({ error: orgsRes.data.error });
    }

    return Message.AppsAndOrganizationsLoaded({
      apps: appsRes.data.data,
      organizations: orgsRes.data.data,
    });
  }).pipe(
    // The offline event can arrive after the failed request, so the Command reads the state of the browser itself.
    Effect.catchTag("RequestFailed", (error) =>
      Effect.sync(() =>
        navigator.onLine
          ? Message.LoadAppFailed({ error: error.message })
          : Message.OnlineChanged({ online: false }),
      ),
    ),
  ),
});

export const SubmitLogin = Command.define("SubmitLogin", {
  args: { password: Schema.String },
  messages: [Message.LoginSucceeded, Message.LoginFailed],
  execute: ({ password }) =>
    request(() => login({ password })).pipe(
      Effect.map((res) => {
        if (res.status === 204) {
          return Message.LoginSucceeded();
        }
        return Message.LoginFailed({ error: res.data.error });
      }),
      Effect.catchTag("RequestFailed", (error) =>
        Effect.succeed(Message.LoginFailed({ error: error.message })),
      ),
    ),
});

export const FetchPauses = Command.define("FetchPauses", {
  messages: [Message.PausesChanged],
  execute: HttpApiClient.make(Api).pipe(
    Effect.flatMap((client) => client.pauses.listPauses()),
    Effect.map((res) => Message.PausesChanged({ pauses: res.data })),
    Effect.catch(() => Effect.succeed(Message.PausesChanged({ pauses: [] }))),
    Effect.provide(FetchHttpClient.layer),
  ),
});

export const FetchNetwork = Command.define("FetchNetwork", {
  messages: [Message.NetworkChanged],
  execute: request(() => getNetwork()).pipe(
    Effect.map((res) => {
      if (res.status === 200) {
        return Message.NetworkChanged({ network: res.data.data });
      }
      return Message.NetworkChanged({ network: { lostAt: null } });
    }),
    Effect.catchTag("RequestFailed", () =>
      Effect.succeed(Message.NetworkChanged({ network: { lostAt: null } })),
    ),
  ),
});

export const FetchCIStops = Command.define("FetchCIStops", {
  messages: [Message.CIStopsChanged],
  execute: request(() => listCIStops()).pipe(
    Effect.map((res) => {
      if (res.status === 200) {
        return Message.CIStopsChanged({ stops: res.data.data });
      }
      return Message.CIStopsChanged({ stops: [] });
    }),
    Effect.catchTag("RequestFailed", () => Effect.succeed(Message.CIStopsChanged({ stops: [] }))),
  ),
});

export const FetchSwitches = Command.define("FetchSwitches", {
  messages: [Message.SwitchesChanged],
  execute: HttpApiClient.make(Api).pipe(
    Effect.flatMap((client) => client.switches.getSwitches()),
    Effect.map((res) => Message.SwitchesChanged({ switches: res.data })),
    Effect.catch(() =>
      Effect.succeed(
        Message.SwitchesChanged({
          switches: { start: true, merge: true, repairs: true, held: [] },
        }),
      ),
    ),
    Effect.provide(FetchHttpClient.layer),
  ),
});

export const ResumePause = Command.define("ResumePause", {
  args: { harness: Schema.String },
  messages: [Message.ResumePauseSucceeded, Message.ResumePauseFailed, Message.ShowLogin],
  execute: ({ harness }) =>
    HttpApiClient.make(Api).pipe(
      Effect.flatMap((client) => client.pauses.resumePause({ params: { harness } })),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.ResumePauseSucceeded({ harness });
      }),
      Effect.catchTags({
        BadRequest: (error) =>
          Effect.succeed(Message.ResumePauseFailed({ harness, error: error.error })),
        PauseFailed: (error) =>
          Effect.succeed(Message.ResumePauseFailed({ harness, error: error.error })),
        DatabaseError: () =>
          Effect.succeed(
            Message.ResumePauseFailed({ harness, error: "The server cannot resume the Harness." }),
          ),
        HttpClientError: (error) =>
          failureOf(error).pipe(
            Effect.map(({ status, error: text }) =>
              status === 401
                ? Message.ShowLogin()
                : Message.ResumePauseFailed({ harness, error: text || unavailable(status) }),
            ),
          ),
        SchemaError: () =>
          Effect.succeed(Message.ResumePauseFailed({ harness, error: unreadable })),
      }),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const ToggleSwitch = Command.define("ToggleSwitch", {
  args: { kind: SwitchKind, on: Schema.Boolean },
  messages: [Message.ToggleSwitchSucceeded, Message.ToggleSwitchFailed, Message.ShowLogin],
  execute: ({ kind, on }) =>
    HttpApiClient.make(Api).pipe(
      Effect.flatMap((client) => client.switches.setSwitch({ params: { kind }, payload: { on } })),
      Effect.map((res) => {
        showRecord(res.record);
        return Message.ToggleSwitchSucceeded({ kind, on });
      }),
      Effect.catchTags({
        BadRequest: (error) =>
          Effect.succeed(Message.ToggleSwitchFailed({ kind, on, error: error.error })),
        DatabaseError: () =>
          Effect.succeed(
            Message.ToggleSwitchFailed({ kind, on, error: "The server cannot set the switch." }),
          ),
        HttpClientError: (error) =>
          failureOf(error).pipe(
            Effect.map(({ status, error: text }) =>
              status === 401
                ? Message.ShowLogin()
                : Message.ToggleSwitchFailed({ kind, on, error: text || unavailable(status) }),
            ),
          ),
        SchemaError: () =>
          Effect.succeed(Message.ToggleSwitchFailed({ kind, on, error: unreadable })),
      }),
      Effect.provide(FetchHttpClient.layer),
    ),
});

export const SelectAutopilot = Command.define("SelectAutopilot", {
  args: {
    owner: Schema.String,
    name: Schema.String,
    number: Schema.Number,
    from: WorkstreamAutopilot,
    to: WorkstreamAutopilot,
  },
  messages: [Message.SelectAutopilotSucceeded, Message.SelectAutopilotFailed],
  execute: ({ owner, name, number, from, to }) =>
    request(() => setAutopilot(owner, name, number, { level: to })).pipe(
      Effect.map((res) => {
        if (res.status === 200) {
          showRecord(res.data.record);
          return Message.SelectAutopilotSucceeded({
            repository: `${owner}/${name}`,
            from,
            to,
            number,
          });
        }
        return Message.SelectAutopilotFailed({
          repository: `${owner}/${name}`,
          number,
          error: res.data.error,
        });
      }),
      Effect.catchTag("RequestFailed", (error) =>
        Effect.succeed(
          Message.SelectAutopilotFailed({
            repository: `${owner}/${name}`,
            number,
            error: error.message,
          }),
        ),
      ),
      Effect.tap(() => Effect.forkDetach(loadWorkstreams())),
    ),
});

export const CloseWorkstream = Command.define("CloseWorkstream", {
  args: { owner: Schema.String, name: Schema.String, number: Schema.Number },
  messages: [Message.CloseWorkstreamSucceeded, Message.CloseWorkstreamFailed],
  execute: ({ owner, name, number }) =>
    request(() => completeWorkstream(owner, name, number)).pipe(
      Effect.map((res) => {
        if (res.status === 200) {
          showRecord(res.data.record);
          return Message.CloseWorkstreamSucceeded({ repository: `${owner}/${name}`, number });
        }
        return Message.CloseWorkstreamFailed({
          repository: `${owner}/${name}`,
          number,
          error: res.data.error,
        });
      }),
      Effect.catchTag("RequestFailed", (error) =>
        Effect.succeed(
          Message.CloseWorkstreamFailed({
            repository: `${owner}/${name}`,
            number,
            error: error.message,
          }),
        ),
      ),
    ),
});

export const CheckUpgrade = Command.define("CheckUpgrade", {
  messages: [Message.UpgradeInfoLoaded],
  execute: Effect.gen(function* () {
    const releaseRes = yield* request(() => getRelease());
    const version = releaseRes.status === 200 ? releaseRes.data.data.version : null;

    const drainRes = yield* request(() => getDrain());
    const drain = drainRes.status === 200 ? drainRes.data.data : null;

    const upgradeRes = yield* request(() => getUpgrade());
    const upgrade = upgradeRes.status === 200 ? upgradeRes.data.data : null;

    return Message.UpgradeInfoLoaded({ version, drain, upgrade });
  }).pipe(
    Effect.catchTag("RequestFailed", () =>
      Effect.succeed(Message.UpgradeInfoLoaded({ version: null, drain: null, upgrade: null })),
    ),
  ),
});

export const LoadReleaseChanges = Command.define("LoadReleaseChanges", {
  messages: [Message.ReleaseChangesLoaded, Message.ReleaseChangesFailed, Message.ShowLogin],
  execute: request(() => listReleaseChanges()).pipe(
    Effect.map((res) => {
      if (res.status === 200) {
        return Message.ReleaseChangesLoaded({ changes: res.data.data });
      }
      if (res.status === 401) {
        return Message.ShowLogin();
      }
      return Message.ReleaseChangesFailed({ error: res.data.error });
    }),
    Effect.catchTag("RequestFailed", (error) =>
      Effect.succeed(Message.ReleaseChangesFailed({ error: error.message })),
    ),
  ),
});

export const StartUpgrade = Command.define("StartUpgrade", {
  messages: [Message.StartUpgradeSucceeded, Message.StartUpgradeFailed],
  execute: request(() => startUpgrade()).pipe(
    Effect.map((res) => {
      if (res.status !== 200) {
        return Message.StartUpgradeFailed({ error: res.data.error });
      }
      showRecord(res.data.record);
      return Message.StartUpgradeSucceeded({ upgrade: res.data.data });
    }),
    Effect.catchTag("RequestFailed", (error) =>
      Effect.succeed(Message.StartUpgradeFailed({ error: error.message })),
    ),
  ),
});

export const CancelUpgrade = Command.define("CancelUpgrade", {
  messages: [Message.CancelUpgradeSucceeded, Message.CancelUpgradeFailed],
  execute: request(() => cancelUpgrade()).pipe(
    Effect.map((res) => {
      if (res.status === 200) {
        showRecord(res.data.record);
        return Message.CancelUpgradeSucceeded();
      }
      return Message.CancelUpgradeFailed({ error: res.data.error });
    }),
    Effect.catchTag("RequestFailed", (error) =>
      Effect.succeed(Message.CancelUpgradeFailed({ error: error.message })),
    ),
  ),
});
