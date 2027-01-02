import { Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { Api } from "server/api";
import { listNeedsHuman, type NeedsHuman } from "@/api/api.gen";
import { failureOf, unavailable, unreadable } from "./apiFailure";
import type { WaitingWorkstream, Workstream } from "@/workstreams/schemas";
import { Agent } from "@/transcript/schemas";
import { request } from "./effects";
import { onEvent, onReopen } from "./events";
import { dropMarks } from "./inbox";

const AnyRecord = Schema.Record(Schema.String, Schema.Json);
const WorkstreamRef = Schema.Struct({ repository: Schema.String, number: Schema.Number });

export type WorkstreamState = {
  list?: readonly Workstream[];
  waiting?: readonly WaitingWorkstream[];
  needsHuman: readonly NeedsHuman[];
  working: Set<string>;
  error?: string;
};

let state: WorkstreamState = { needsHuman: [], working: new Set() };
let showLogin = () => {};
const listeners = new Set<() => void>();

export function currentWorkstreams() {
  return state;
}

export function subscribeWorkstreams(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setState(change: Partial<WorkstreamState>) {
  state = { ...state, ...change };
  listeners.forEach((listener) => listener());
}

export function workstreamKey(workstream: { repository: string; number: number }) {
  return `${workstream.repository}#${workstream.number}`;
}

export function chatParams(workstream: { repository: string; number: number }) {
  const [owner, name] = workstream.repository.split("/");
  return { owner, name, number: String(workstream.number) };
}

export function organizationWorkstreams(workstreams: WorkstreamState, organization: string) {
  return workstreams.list?.filter((workstream) =>
    workstream.repository.startsWith(`${organization}/`),
  );
}

const loadWorking = HttpApiClient.make(Api).pipe(
  Effect.flatMap((client) => client.agents.listActiveAgents()),
  Effect.map((res) =>
    setState({
      working: new Set(
        res.data.groups
          .flatMap((group) => group.agents)
          .filter((row) => row.agent.working)
          .map((row) =>
            workstreamKey({
              repository: row.agent.workstreamRepository,
              number: row.agent.workstream,
            }),
          ),
      ),
    }),
  ),
  Effect.ignore,
  Effect.provide(FetchHttpClient.layer),
);

const loadList = HttpApiClient.make(Api).pipe(
  Effect.flatMap((client) => client.workstreamRoutes.listWorkstreams()),
  Effect.map((res) => setState({ list: res.data, error: undefined })),
  Effect.catchTags({
    DatabaseError: () =>
      Effect.sync(() => setState({ error: "The server cannot read the Workstreams." })),
    HttpClientError: (error) =>
      failureOf(error).pipe(
        Effect.map(({ status, error: text }) => {
          if (status === 401) {
            showLogin();
          } else {
            setState({ error: text || unavailable(status) });
          }
        }),
      ),
    SchemaError: () => Effect.sync(() => setState({ error: unreadable })),
  }),
  Effect.provide(FetchHttpClient.layer),
);

const loadWaiting = () =>
  HttpApiClient.make(Api).pipe(
    Effect.flatMap((client) => client.workstreamRoutes.listWaitingWorkstreams()),
    Effect.map((res) => setState({ waiting: res.data })),
    Effect.ignore,
    Effect.provide(FetchHttpClient.layer),
  );

const loadNeedsHuman = Effect.fnUntraced(function* () {
  const res = yield* request(() => listNeedsHuman());
  if (res.status === 200) {
    setState({ needsHuman: res.data.data });
    dropMarks(res.data.data);
  }
}, Effect.ignore);

export const loadWorkstreams = () =>
  Effect.all([loadList, loadWaiting(), loadNeedsHuman(), loadWorking], {
    concurrency: "unbounded",
  }).pipe(Effect.asVoid);

const reloadWorkstreams = () => {
  Effect.runFork(loadWorkstreams());
};

const reloadWorking = () => {
  Effect.runFork(loadWorking);
};

export function startWorkstreams(source: EventSource, onLogin: () => void) {
  showLogin = onLogin;
  // An event of the lists that comes while the connection is down is lost, so each new source and each reconnect read the lists.
  reloadWorkstreams();
  const removeReopen = onReopen(source, reloadWorkstreams);
  const removeChange = onEvent(source, "workstreams", AnyRecord, reloadWorkstreams);
  const removeCreated = onEvent(source, "workstreamCreated", WorkstreamRef, reloadWorkstreams);
  const removeAgent = onEvent(source, "agent", Agent, reloadWorking);
  return () => {
    removeReopen();
    removeChange();
    removeCreated();
    removeAgent();
  };
}
