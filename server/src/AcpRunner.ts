import {
  client,
  ndJsonStream,
  RequestError,
  type ClientConnection,
  type ContentBlock,
  type McpServer,
  type RequestPermissionOutcome,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import {
  Clock,
  Config,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Option,
  Queue,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";
import type { Cause } from "effect";
import { FileSystem } from "effect/FileSystem";
import { Path } from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Activity } from "./acp/Activity.ts";
import { agentCommand, findProgram, fullAutoModes, program } from "./acp/Command.ts";
import { markEnv, newMark, stopMarked } from "./acp/Marks.ts";
import { withoutSecrets } from "./acp/Secrets.ts";
import { Wire } from "./acp/Wire.ts";
import { GoSession } from "./GoSession.ts";
import { Hangs } from "./Hangs.ts";
import { SessionLimits } from "./SessionLimits.ts";
import { SessionReplies } from "./SessionReplies.ts";
import { SessionSkills } from "./SessionSkills.ts";
import { SessionTurns } from "./SessionTurns.ts";
import { TranscriptWriter } from "./TranscriptWriter.ts";
import { TurnUsage } from "./TurnUsage.ts";
import {
  SessionFailed,
  SessionNotFound,
  type ConfiguredSession,
  type ConfigureSession,
  type AgentPrompted,
  type AgentPrompt,
  type SessionEvent,
  type SessionMcpServer,
  type StartedSession,
  type StartSession,
  type AgentSteered,
  type AgentSteer,
} from "./api/Sessions.ts";

type Harness = typeof StartSession.Type.harness;
type Category = "model" | "thought_level" | "mode";

// steeringMethod is the request of claude-agent-acp that puts a message into a running turn.
const steeringMethod = "_session/steering";

const accessPrompt = "Reply with the word OK.";

const decodeJson = Schema.decodeUnknownOption(Schema.Json);
const decodePermission = Schema.decodeUnknownOption(
  Schema.Struct({
    options: Schema.Array(Schema.Struct({ kind: Schema.String, optionId: Schema.String })),
  }),
);

const Initialized = Schema.Struct({
  agentCapabilities: Schema.optional(
    Schema.Struct({
      promptCapabilities: Schema.optional(
        Schema.Struct({ image: Schema.optional(Schema.Boolean) }),
      ),
    }),
  ),
  _meta: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        steering: Schema.optional(Schema.Struct({ supported: Schema.optional(Schema.Boolean) })),
      }),
    ),
  ),
});

const Prompted = Schema.Struct({
  stopReason: Schema.String,
  usage: Schema.optional(Schema.Json),
  _meta: Schema.optional(Schema.Json),
});

const Steered = Schema.Struct({ outcome: Schema.optional(Schema.String) });

const UsageUpdateParams = Schema.Struct({ update: Schema.Json });
const decodeUsageUpdate = Schema.decodeUnknownOption(UsageUpdateParams);
const isUsageUpdate = Schema.is(Schema.Struct({ sessionUpdate: Schema.Literal("usage_update") }));

const dshModel = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]));
const decodeDshModel = Schema.decodeUnknownOption(dshModel);

// The model values of dsh are the JSON pair of a route and a model. Mobius shows route/model.
const dshRouteModel = (value: string): string =>
  Option.match(decodeDshModel(value), {
    onNone: () => value,
    onSome: ([route, model]) => `${route}/${model}`,
  });

const dshValue = (routeModel: string): string => {
  const [route = "", ...model] = routeModel.split("/");
  return JSON.stringify([route, model.join("/")]);
};

const describe = (error: RequestError): string =>
  error.data === undefined || error.data === null
    ? error.message
    : `${error.message} ${JSON.stringify(error.data)}`;

const failure = (cause: unknown, prefix = ""): SessionFailed => {
  if (cause instanceof RequestError) {
    return new SessionFailed({
      error: `${prefix}${describe(cause)}`,
      acp: {
        code: cause.code,
        message: cause.message,
        data: Option.getOrUndefined(decodeJson(cause.data)),
      },
    });
  }
  return new SessionFailed({
    error: `${prefix}${cause instanceof Error ? cause.message : String(cause)}`,
  });
};

const selectValues = (option: SessionConfigOption): ReadonlyArray<string> => {
  if (option.type !== "select") {
    return [];
  }
  return option.options.flatMap((choice) =>
    "options" in choice ? choice.options.map((inner) => inner.value) : [choice.value],
  );
};

const permission = (
  options: ReadonlyArray<{ kind: string; optionId: string }>,
): RequestPermissionOutcome => {
  const allowed = options.find(
    (option) => option.kind === "allow_once" || option.kind === "allow_always",
  );
  return allowed === undefined
    ? { outcome: "cancelled" }
    : { outcome: "selected", optionId: allowed.optionId };
};

const acpServer = (server: typeof SessionMcpServer.Type): McpServer =>
  server.command !== ""
    ? { name: server.name, command: server.command, args: [...server.args], env: [...server.env] }
    : { type: "http", name: server.name, url: server.url, headers: [...server.headers] };

interface Live {
  readonly id: string;
  // row is the id of the sessions row that the Transcript rows of the updates have.
  readonly row: Ref.Ref<number>;
  readonly harness: Harness;
  readonly cwd: string;
  readonly scope: Scope.Closeable;
  readonly connection: ClientConnection;
  // incoming has the events that the agent wrote. A fiber of the session handles each of them, and then it adds it to
  // events.
  readonly incoming: Queue.Queue<typeof SessionEvent.Type, Cause.Done>;
  readonly events: Queue.Queue<typeof SessionEvent.Type, Cause.Done>;
  // handled is the number of update events and auth events that the fiber has handled. changed gets a value at each
  // change of handled and at the end of the fiber.
  readonly handled: Ref.Ref<number>;
  readonly changed: Queue.Queue<void>;
  readonly finished: Ref.Ref<boolean>;
  readonly wire: Wire;
  readonly activity: Activity;
  readonly options: Ref.Ref<ReadonlyArray<SessionConfigOption>>;
  readonly mark: string;
  readonly images: boolean;
  readonly steering: boolean;
}

export class AcpRunner extends Context.Service<
  AcpRunner,
  {
    start(
      request: typeof StartSession.Type,
    ): Effect.Effect<typeof StartedSession.Type, SessionFailed>;
    configure(
      id: string,
      request: typeof ConfigureSession.Type,
    ): Effect.Effect<typeof ConfiguredSession.Type, SessionFailed | SessionNotFound>;
    prompt(
      id: string,
      request: typeof AgentPrompt.Type,
    ): Effect.Effect<typeof AgentPrompted.Type, SessionFailed | SessionNotFound>;
    steer(
      id: string,
      request: typeof AgentSteer.Type,
    ): Effect.Effect<typeof AgentSteered.Type, SessionFailed | SessionNotFound>;
    cancel(id: string): Effect.Effect<void, SessionFailed | SessionNotFound>;
    // probe starts the Harness with no MCP server, reads each model with its effort levels, and ends the process. The
    // effort list follows the model, so probe sets each model and reads the list that the Harness gives after the set.
    probe(request: {
      readonly harness: Harness;
      readonly cwd: string;
      readonly dataDir: string;
      readonly startTimeout: number;
    }): Effect.Effect<
      ReadonlyArray<{ readonly model: string; readonly efforts: ReadonlyArray<string> }>,
      SessionFailed
    >;
    // access starts the Harness in cwd with no MCP server, sets the model and the effort, and sends one short prompt. The
    // access of the Harness to the model is good when the turn ends with no error, because a model without access
    // passes the start and the set. The error holds the error text of the Harness.
    access(request: {
      readonly harness: Harness;
      readonly cwd: string;
      readonly dataDir: string;
      readonly model: string;
      readonly effort: string;
      readonly startTimeout: number;
      readonly promptTimeout: number;
    }): Effect.Effect<void, SessionFailed>;
    // sessionInfo gives the sessions row of the session, the Harness, and what the agent supports.
    // updates gives the number of update events and auth events that the session handled.
    updates(id: string): Effect.Effect<number, SessionNotFound>;
    sessionInfo(id: string): Effect.Effect<
      {
        readonly row: number;
        readonly harness: Harness;
        readonly images: boolean;
        readonly steering: boolean;
        readonly activity: Activity;
      },
      SessionNotFound
    >;
    // move makes the Transcript rows of the later updates belong to the sessions row session, for a kept session that a
    // new row continues.
    move(id: string, session: number): Effect.Effect<void, SessionNotFound>;
    // close ends the Harness process and each process that it started. It does nothing for an unknown id.
    close(id: string): Effect.Effect<void>;
    // alive tells if the Harness process of the session runs.
    alive(id: string): Effect.Effect<boolean>;
    // events gives the events of the session. They wait in a queue until a client reads them.
    events(id: string): Effect.Effect<Stream.Stream<typeof SessionEvent.Type>, SessionNotFound>;
  }
>()("mobius/server/AcpRunner") {
  static readonly layer = Layer.effect(
    AcpRunner,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const agentPath = yield* Config.String("MOBIUS_AGENT_PATH");
      const hangs = yield* Hangs;
      const transcript = yield* TranscriptWriter;
      const limits = yield* SessionLimits;
      const replies = yield* SessionReplies;
      const skills = yield* SessionSkills;
      const turns = yield* SessionTurns;
      const goSession = yield* GoSession;
      const usage = yield* TurnUsage;
      const clock = yield* Clock.Clock;
      const services = yield* Effect.context<
        FileSystem | Path | ChildProcessSpawner.ChildProcessSpawner
      >();
      // Each start of Antigravity refreshes its Google login and replaces the login in the macOS keychain with a delete
      // and then an add. A process that reads the keychain between the two finds no login and waits for a browser
      // login, so the start never answers. Thus the starts of Antigravity run one after the other.
      const antigravityStart = yield* Semaphore.make(1);
      const sessions = new Map<string, Live>();

      const find = Effect.fn("AcpRunner.find")(function* (id: string) {
        const live = sessions.get(id);
        if (live === undefined) {
          return yield* new SessionNotFound({ error: `no session ${id}` });
        }
        return live;
      });

      const limited = Effect.fn("AcpRunner.limited")(function* <A, E>(
        live: Pick<Live, "harness">,
        limit: number,
        request: Effect.Effect<A, E>,
      ) {
        return yield* request.pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(limit),
            orElse: () =>
              Effect.fail(
                new SessionFailed({
                  error: `${program(live.harness)}: the start took longer than ${Duration.format(Duration.millis(limit))}`,
                }),
              ),
          }),
        );
      });

      const stop = Effect.fn("AcpRunner.stop")(function* (scope: Scope.Closeable, mark: string) {
        yield* Scope.close(scope, Exit.void);
        yield* stopMarked(mark).pipe(Effect.provide(services));
      });

      const open = Effect.fn("AcpRunner.open")(function* (
        request: typeof StartSession.Type,
        scope: Scope.Closeable,
        mark: string,
      ) {
        const name = program(request.harness);
        const file = yield* findProgram(name, agentPath).pipe(Effect.provide(services));
        if (Option.isNone(file)) {
          return yield* new SessionFailed({ error: `${name} is not on PATH` });
        }
        const command = agentCommand(request, agentPath, `${request.dataDir}/agent-env`);
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(file.value, command.args, {
              cwd: request.cwd,
              env: { ...command.env, [markEnv]: mark },
              extendEnv: true,
              stdin: "pipe",
              stdout: "pipe",
              stderr: "ignore",
              killSignal: "SIGKILL",
            }),
          )
          .pipe(
            Scope.provide(scope),
            Effect.mapError((cause) => failure(cause, `${name}: `)),
          );

        yield* Effect.logInfo("The Harness process started").pipe(
          Effect.annotateLogs({ session: String(request.session), harness: name }),
        );
        const wire = new Wire();
        const activity = new Activity();
        const incoming = yield* Queue.unbounded<typeof SessionEvent.Type, Cause.Done>();
        const events = yield* Queue.unbounded<typeof SessionEvent.Type, Cause.Done>();
        const outgoing = yield* Queue.unbounded<Uint8Array>();
        yield* Stream.fromQueue(outgoing).pipe(
          Stream.run(handle.stdin),
          Effect.ignore,
          Effect.forkIn(scope),
        );
        const text = new TextDecoder();
        const input = handle.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.filter((line) => {
            const event = wire.note(line);
            if (Option.isSome(event)) {
              if (event.value.type === "update") {
                activity.note(event.value.params, clock.currentTimeMillisUnsafe());
              }
              Queue.offerUnsafe(incoming, event.value);
            }
            return Option.isNone(event);
          }),
          Stream.map((line) => `${line}\n`),
          Stream.encodeText,
          Stream.toReadableStream(),
        );
        const output = new WritableStream<Uint8Array>({
          write: (chunk) => {
            wire.written(text.decode(chunk));
            Queue.offerUnsafe(outgoing, chunk);
          },
        });

        // The handler gets the raw params, because an agent can send params that the schemas of the SDK refuse.
        const app = client({ name: "mobius" }).onRequest("*", ({ method, params }) => {
          const asked = decodePermission(params);
          if (method !== "session/request_permission" || Option.isNone(asked)) {
            throw RequestError.methodNotFound(method);
          }
          return { outcome: permission(asked.value.options) };
        });
        const endEvents = () => {
          Queue.offerUnsafe(incoming, { type: "end" });
          Queue.endUnsafe(incoming);
        };
        const connection = app.connect(ndJsonStream(output, input));
        yield* Effect.promise(() => connection.closed).pipe(
          Effect.andThen(Effect.sync(endEvents)),
          Effect.forkIn(scope),
        );
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            connection.close();
            endEvents();
          }),
        );

        const initialized = yield* Effect.tryPromise({
          try: () =>
            connection.agent.request<unknown, unknown>("initialize", { protocolVersion: 1 }),
          catch: (cause) => failure(cause),
        }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(Initialized)),
          Effect.mapError((cause) => (cause instanceof SessionFailed ? cause : failure(cause))),
        );
        yield* Effect.logInfo("The Harness answered initialize").pipe(
          Effect.annotateLogs({ session: String(request.session), harness: name }),
        );
        const servers: McpServer[] = [];
        if (request.mcpUrl !== "") {
          servers.push({ type: "http", name: "mobius", url: request.mcpUrl, headers: [] });
        }
        servers.push(...request.servers.map(acpServer));
        const created = yield* Effect.tryPromise({
          try: () =>
            connection.agent.request("session/new", {
              cwd: request.cwd,
              mcpServers: servers,
              ...(request.harness === "claude-code"
                ? {
                    _meta: {
                      claudeCode: {
                        options: {
                          // The flag settings tier replaces remoteControlAtStartup in the user settings and keeps all other
                          // user settings.
                          settings: { remoteControlAtStartup: false },
                          // The adapter gives extraArgs to the SDK, which turns a null value into a flag with no value.
                          ...(request.chrome ? { extraArgs: { chrome: null } } : {}),
                        },
                      },
                    },
                  }
                : {}),
            }),
          catch: (cause) => failure(cause),
        });
        yield* Effect.logInfo("The Harness answered session/new").pipe(
          Effect.annotateLogs({ session: String(request.session), harness: name }),
        );
        const options = yield* Ref.make<ReadonlyArray<SessionConfigOption>>(
          created.configOptions ?? [],
        );
        const live: Live = {
          id: created.sessionId,
          row: yield* Ref.make(request.session),
          harness: request.harness,
          cwd: request.cwd,
          scope,
          connection,
          incoming,
          events,
          handled: yield* Ref.make(0),
          changed: yield* Queue.sliding<void>(1),
          finished: yield* Ref.make(false),
          wire,
          activity,
          options,
          mark,
          images: initialized.agentCapabilities?.promptCapabilities?.image === true,
          steering: initialized["_meta"]?.steering?.supported === true,
        };
        return live;
      });

      const launch = Effect.fn("AcpRunner.launch")(function* (
        request: typeof StartSession.Type,
        scope: Scope.Closeable,
        mark: string,
      ) {
        const run = open(request, scope, mark).pipe(
          Effect.mapError((error) =>
            error.acp === undefined || request.servers.length === 0
              ? error
              : new SessionFailed({
                  error: withoutSecrets(error.error, request.servers),
                  acp: error.acp,
                }),
          ),
        );
        const guarded = limited(request, request.startTimeout, run).pipe(
          Effect.mapError((error) =>
            error.error.includes("the start took longer than") ||
            error.error === `${program(request.harness)} is not on PATH`
              ? error
              : new SessionFailed({
                  error: `${program(request.harness)}: ${withoutSecrets(error.error, request.servers)}`,
                  acp: error.acp,
                }),
          ),
          Effect.onError(() => stop(scope, mark)),
        );
        return yield* request.harness === "antigravity"
          ? antigravityStart.withPermits(1)(guarded)
          : guarded;
      });

      const start = Effect.fn("AcpRunner.start")(function* (request: typeof StartSession.Type) {
        const mark = yield* newMark;
        const scope = yield* Scope.make();
        const live = yield* launch(request, scope, mark);
        yield* turns.open(request.session, live.activity);
        yield* Effect.forkDetach(pump(live));
        sessions.set(live.id, live);
        return { id: live.id, images: live.images, steering: live.steering };
      });

      const option = Effect.fn("AcpRunner.option")(function* (live: Live, category: Category) {
        const options = yield* Ref.get(live.options);
        return options.find(
          (candidate) => candidate.type === "select" && candidate.category === category,
        );
      });

      const choices = Effect.fn("AcpRunner.choices")(function* (live: Live, category: Category) {
        const found = yield* option(live, category);
        if (found === undefined) {
          return [];
        }
        const values = selectValues(found);
        return live.harness === "dsh" && category === "model" ? values.map(dshRouteModel) : values;
      });

      const set = Effect.fn("AcpRunner.set")(function* (
        live: Live,
        category: Category,
        name: string,
        value: string,
      ) {
        const found = yield* option(live, category);
        if (found === undefined) {
          return yield* new SessionFailed({
            error: `${program(live.harness)} has no ${name} option`,
          });
        }
        const values = yield* choices(live, category);
        const refused = `${program(live.harness)} refuses ${name} ${JSON.stringify(value)}, it has: ${values.join(", ")}`;
        if (!values.includes(value)) {
          return yield* new SessionFailed({ error: refused });
        }
        const sent = live.harness === "dsh" && category === "model" ? dshValue(value) : value;
        const response = yield* Effect.tryPromise({
          try: () =>
            live.connection.agent.request("session/set_config_option", {
              sessionId: live.id,
              configId: found.id,
              value: sent,
            }),
          catch: (cause) => failure(cause, `${refused}: `),
        });
        yield* Ref.set(live.options, response.configOptions);
      });

      const applyConfig = Effect.fn("AcpRunner.applyConfig")(function* (
        live: Live,
        request: { readonly model: string; readonly effort: string; readonly startTimeout: number },
      ) {
        yield* limited(
          live,
          request.startTimeout,
          Effect.gen(function* () {
            yield* set(live, "model", "model", request.model);
            if (request.effort !== "") {
              yield* set(live, "thought_level", "thought_level", request.effort);
            }
            const mode = fullAutoModes[live.harness];
            if (mode !== undefined) {
              yield* set(live, "mode", "mode", mode);
            }
          }),
        );
      });

      const configure = Effect.fn("AcpRunner.configure")(function* (
        id: string,
        request: typeof ConfigureSession.Type,
      ) {
        const live = yield* find(id);
        yield* applyConfig(live, request).pipe(
          Effect.mapError(
            (error) =>
              new SessionFailed({
                error: error.error,
                acp: error.acp,
                updates: live.wire.events,
              }),
          ),
        );
        return { updates: live.wire.events };
      });

      const access = Effect.fn("AcpRunner.access")(function* (request: {
        readonly harness: Harness;
        readonly cwd: string;
        readonly dataDir: string;
        readonly model: string;
        readonly effort: string;
        readonly startTimeout: number;
        readonly promptTimeout: number;
      }) {
        const mark = yield* newMark;
        const scope = yield* Scope.make();
        const live = yield* launch(
          {
            harness: request.harness,
            cwd: request.cwd,
            dataDir: request.dataDir,
            startTimeout: request.startTimeout,
            session: 0,
            contextLimit: 0,
            shortCache: false,
            chrome: false,
            mcpUrl: "",
            servers: [],
            ghTokenUrl: "",
            ghMark: "",
            portUrl: "",
          },
          scope,
          mark,
        );
        return yield* applyConfig(live, request).pipe(
          Effect.andThen(
            Effect.tryPromise({
              try: () =>
                live.connection.agent.request("session/prompt", {
                  sessionId: live.id,
                  prompt: [{ type: "text", text: accessPrompt }],
                }),
              catch: (cause) => failure(cause, `${program(live.harness)}: `),
            }).pipe(
              Effect.timeoutOrElse({
                duration: Duration.millis(request.promptTimeout),
                orElse: () =>
                  Effect.fail(
                    new SessionFailed({
                      error: `${program(live.harness)}: no answer to the prompt in ${Duration.format(Duration.millis(request.promptTimeout))}`,
                    }),
                  ),
              }),
            ),
          ),
          Effect.asVoid,
          Effect.ensuring(stop(scope, mark)),
        );
      });

      const probe = Effect.fn("AcpRunner.probe")(function* (request: {
        readonly harness: Harness;
        readonly cwd: string;
        readonly dataDir: string;
        readonly startTimeout: number;
      }) {
        const mark = yield* newMark;
        const scope = yield* Scope.make();
        const live = yield* launch(
          {
            ...request,
            session: 0,
            contextLimit: 0,
            shortCache: false,
            chrome: false,
            mcpUrl: "",
            servers: [],
            ghTokenUrl: "",
            ghMark: "",
            portUrl: "",
          },
          scope,
          mark,
        );
        return yield* Effect.gen(function* () {
          const models = yield* choices(live, "model");
          if (models.length === 0) {
            return yield* new SessionFailed({
              error: `${program(live.harness)} gave no model option`,
            });
          }
          return yield* Effect.forEach(models, (model) =>
            limited(
              live,
              request.startTimeout,
              set(live, "model", "model", model).pipe(
                Effect.andThen(choices(live, "thought_level")),
              ),
            ).pipe(Effect.map((efforts) => ({ model, efforts }))),
          );
        }).pipe(Effect.ensuring(stop(scope, mark)));
      });

      const steerLive = Effect.fn("AcpRunner.steerLive")(function* (
        live: Live,
        request: typeof AgentSteer.Type,
      ) {
        const response = yield* limited(
          live,
          request.startTimeout,
          Effect.tryPromise({
            try: () =>
              live.connection.agent.request<unknown, unknown>(steeringMethod, {
                sessionId: live.id,
                prompt: [{ type: "text", text: request.text }],
                _meta: { steering: { idleBehavior: "promptRequired" } },
              }),
            catch: (cause) => failure(cause),
          }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Steered)),
            Effect.mapError((cause) => (cause instanceof SessionFailed ? cause : failure(cause))),
          ),
        );
        return { injected: response.outcome === "injected" };
      });

      const steer = Effect.fn("AcpRunner.steer")(function* (
        id: string,
        request: typeof AgentSteer.Type,
      ) {
        return yield* steerLive(yield* find(id), request);
      });

      const cancelLive = (live: Live) =>
        Effect.tryPromise({
          try: () => live.connection.agent.notify("session/cancel", { sessionId: live.id }),
          catch: (cause) => failure(cause),
        });

      const cancel = Effect.fn("AcpRunner.cancel")(function* (id: string) {
        yield* cancelLive(yield* find(id));
      });

      const prompt = Effect.fn("AcpRunner.prompt")(function* (
        id: string,
        request: typeof AgentPrompt.Type,
      ) {
        const live = yield* find(id);
        const text: ContentBlock[] =
          request.text === "" ? [] : [{ type: "text", text: request.text }];
        const blocks = text.concat(
          request.images.map((image): ContentBlock => ({
            type: "image",
            data: image.data,
            mimeType: image.mimeType,
          })),
        );
        const send = Effect.tryPromise({
          try: () =>
            live.connection.agent.request<unknown, unknown>("session/prompt", {
              sessionId: live.id,
              prompt: blocks,
            }),
          catch: (cause) => failure(cause),
        });
        const { watch } = request;
        const sent =
          watch === undefined
            ? send.pipe(Effect.map(Option.some))
            : hangs.guard(
                {
                  watch,
                  activity: live.activity,
                  steering: live.steering,
                  steer: (question) =>
                    steerLive(live, { text: question, startTimeout: watch.startTimeout }).pipe(
                      Effect.map((steered) => steered.injected),
                      Effect.catchTag("SessionFailed", (error) =>
                        Effect.logWarning("The steering request of the check failed").pipe(
                          Effect.annotateLogs({
                            session: String(watch.session),
                            error: error.error,
                          }),
                          Effect.as(false),
                        ),
                      ),
                    ),
                  cancel: cancelLive(live).pipe(Effect.ignore),
                },
                send,
              );
        const response = yield* sent.pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeed(Option.none<typeof Prompted.Type>()),
              onSome: (raw) =>
                Schema.decodeUnknownEffect(Prompted)(raw).pipe(Effect.map(Option.some)),
            }),
          ),
          Effect.mapError((cause) => {
            const error = cause instanceof SessionFailed ? cause : failure(cause);
            return new SessionFailed({
              error: error.error,
              acp: error.acp,
              updates: live.wire.responseAt,
            });
          }),
          Effect.tapError((error) => handled(live, error.updates ?? 0)),
        );
        if (Option.isNone(response)) {
          yield* handled(live, live.wire.events);
          return { hung: true, stopReason: "" };
        }
        yield* handled(live, live.wire.responseAt);
        return {
          hung: false,
          stopReason: response.value.stopReason,
          usage: response.value.usage,
          meta: response.value["_meta"],
        };
      });

      const close = Effect.fn("AcpRunner.close")(function* (id: string) {
        const live = sessions.get(id);
        if (live !== undefined) {
          sessions.delete(id);
          yield* stop(live.scope, live.mark);
          const row = yield* Ref.get(live.row);
          yield* transcript.forget(row);
          yield* limits.release(row);
          yield* replies.release(row);
          yield* skills.release(row);
          yield* turns.release(row);
        }
      });

      const alive = Effect.fn("AcpRunner.alive")(function* (id: string) {
        const live = sessions.get(id);
        return live !== undefined && !(yield* Ref.get(live.finished));
      });

      const handleUpdate = Effect.fn("AcpRunner.handleUpdate")(function* (
        live: Live,
        event: Extract<typeof SessionEvent.Type, { type: "update" }>,
      ) {
        const row = yield* Ref.get(live.row);
        // The turn state comes first: a reader of the Transcript row must see the autonomous turn.
        yield* turns.note(row, event.params, event.late, yield* Clock.currentTimeMillis);
        const chunk = yield* transcript
          .update(row, event.params)
          .pipe(
            Effect.catchTag("DatabaseError", (error) =>
              Effect.logWarning("The Transcript row of an update was not written").pipe(
                Effect.annotateLogs({ session: String(row), error: String(error.cause) }),
                Effect.as(""),
              ),
            ),
          );
        const turnLimited = yield* limits.note(row, live.harness, event.params, chunk);
        const turn = yield* limits.turn(row);
        yield* replies
          .note(row, event.params, turn, turnLimited)
          .pipe(
            Effect.catchTag("GoSocketError", (error) =>
              Effect.logWarning("The reply text of an update was not written").pipe(
                Effect.annotateLogs({ session: String(row), error: error.message }),
              ),
            ),
          );
        yield* skills
          .note(row, live.harness, live.cwd, event.params)
          .pipe(
            Effect.catchTag("DatabaseError", (error) =>
              Effect.logWarning("The skill use of an update was not written").pipe(
                Effect.annotateLogs({ session: String(row), error: String(error.cause) }),
              ),
            ),
          );
        const state = yield* turns.find(row);
        const usageUpdate = decodeUsageUpdate(event.params);
        if (Option.isSome(usageUpdate) && isUsageUpdate(usageUpdate.value.update)) {
          yield* usage.update({
            session: row,
            harness: live.harness,
            turn: Option.isSome(state) && state.value.turn,
            update: usageUpdate.value.update,
          });
        }
        return { ...event, limited: turnLimited };
      });

      // pump gives each event of the agent its effects in order, and then adds it to the events that a client reads. It ends
      // with the incoming events.
      const pump = Effect.fn("AcpRunner.pump")(function* (live: Live) {
        yield* Stream.fromQueue(live.incoming).pipe(
          Stream.runForEach(
            Effect.fn(function* (event) {
              if (event.type === "auth") {
                yield* goSession
                  .auth(yield* Ref.get(live.row), event)
                  .pipe(
                    Effect.catchTag("GoSocketError", (error) =>
                      Effect.logWarning("The account notification was not handled").pipe(
                        Effect.annotateLogs({ error: error.message }),
                      ),
                    ),
                  );
              }
              const handled = event.type === "update" ? yield* handleUpdate(live, event) : event;
              yield* Queue.offer(live.events, handled);
              if (event.type !== "end") {
                yield* Ref.update(live.handled, (count) => count + 1);
                yield* Queue.offer(live.changed, undefined);
              }
            }),
          ),
          Effect.ensuring(
            Ref.set(live.finished, true).pipe(
              Effect.andThen(Queue.offer(live.changed, undefined)),
              Effect.andThen(Queue.end(live.events)),
            ),
          ),
        );
      });

      // handled holds until the fiber of the session has handled count update events and auth events, or ended.
      const handled = Effect.fn("AcpRunner.handled")(function* (live: Live, count: number) {
        while (!(yield* Ref.get(live.finished)) && (yield* Ref.get(live.handled)) < count) {
          yield* Queue.take(live.changed);
        }
      });

      const updates = Effect.fn("AcpRunner.updates")(function* (id: string) {
        return yield* Ref.get((yield* find(id)).handled);
      });

      const events = Effect.fn("AcpRunner.events")(function* (id: string) {
        const live = yield* find(id);
        return Stream.fromQueue(live.events);
      });

      const sessionInfo = Effect.fn("AcpRunner.sessionInfo")(function* (id: string) {
        const live = yield* find(id);
        return {
          row: yield* Ref.get(live.row),
          harness: live.harness,
          images: live.images,
          steering: live.steering,
          activity: live.activity,
        };
      });

      const move = Effect.fn("AcpRunner.move")(function* (id: string, session: number) {
        const live = yield* find(id);
        const row = yield* Ref.get(live.row);
        yield* transcript.forget(row);
        yield* limits.release(row);
        yield* skills.release(row);
        yield* replies.move(row, session);
        yield* turns.move(row, session);
        yield* Ref.set(live.row, session);
      });

      return AcpRunner.of({
        start,
        configure,
        prompt,
        steer,
        cancel,
        probe,
        access,
        sessionInfo,
        updates,
        close,
        alive,
        move,
        events,
      });
    }),
  );
}
