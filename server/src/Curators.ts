import {
  Clock,
  Context,
  DateTime,
  Effect,
  FileSystem,
  Layer,
  Option,
  Schema,
  Scope,
  Semaphore,
} from "effect";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import { program } from "./acp/Command.ts";
import { AcpRunner } from "./AcpRunner.ts";
import { type CuratorSettings } from "./api/Curators.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import { type OpenBinding, type OpenSpec } from "./api/SessionOpen.ts";
import { Harness, type PromptTurn, SessionFailed } from "./api/Sessions.ts";
import { CuratorPrompt } from "./CuratorPrompt.ts";
import { Git } from "./Git.ts";
import { GitHub } from "./GitHub.ts";
import { GitLock } from "./GitLock.ts";
import { GoCurators } from "./GoCurators.ts";
import { IssueCreate } from "./IssueCreate.ts";
import { McpHost } from "./McpHost.ts";
import { Memory } from "./Memory.ts";
import { Session } from "./Session.ts";
import { SessionBinding } from "./SessionBinding.ts";
import { SessionEnd } from "./SessionEnd.ts";
import { SessionHolds } from "./SessionHolds.ts";
import { SessionOpen } from "./SessionOpen.ts";
import { SessionReplies } from "./SessionReplies.ts";
import { SkillProposals } from "./SkillProposals.ts";
import { Steps } from "./Steps.ts";

const role = "curator";
const skillRepositoryName = "mobius-skills";

// curatorEvery is the number of ended sessions of a repository, with no Curator session, that start a Curator.
const curatorEvery = 10;

// maintenanceIssues is the maximum number of task issues that a Curator session creates.
const maintenanceIssues = 3;

const hungError = "the agent had no activity after the last retry";

const nanoseconds = Clock.currentTimeNanos.pipe(Effect.map((nanos) => nanos.toString()));

const describe = (error: {
  readonly _tag: string;
  readonly error?: string;
  readonly message?: string;
}): string => error.error ?? error.message ?? error._tag;

const ownerOf = (repository: string) => repository.slice(0, repository.indexOf("/"));

const query = <A, R>(effect: Effect.Effect<A, SqlError.SqlError | Schema.SchemaError, R>) =>
  effect.pipe(Effect.mapError((cause) => new DatabaseError({ cause })));

class TurnFailed extends Schema.TaggedError<TurnFailed>()("TurnFailed", {
  error: Schema.String,
}) {}

const Count = Schema.Struct({ count: Schema.Int });
const Request = Schema.Struct({ id: Schema.Int, text: Schema.String });
const Id = Schema.Struct({ id: Schema.Int });
const Reason = Schema.Struct({ file: Schema.String, reason: Schema.String });

type Request = typeof Request.Type;

// The session of a Curator that holds a slot or waits for one. acp and key are empty until the Harness started.
type Attempt = {
  readonly row: number;
  readonly spec: typeof OpenSpec.Type;
  readonly binding: typeof OpenBinding.Type;
  readonly level: string;
  dir: string;
  acp: string;
  key: string;
  waiting: boolean;
  ended: boolean;
};

type Prepared = { readonly attempt: Attempt; readonly requests: ReadonlyArray<Request> };

const subjectOf = (attempt: Attempt) => ({
  task: 0,
  issue: attempt.spec.issue,
  workstream: attempt.spec.workstream,
  organization: attempt.spec.organization,
  repository: attempt.spec.repository,
  role: attempt.spec.role,
  harness: attempt.binding.harness,
  model: attempt.binding.model,
  effort: attempt.binding.effort,
});

const promptTurn = (
  attempt: Attempt,
  settings: typeof CuratorSettings.Type,
  text: string,
): typeof PromptTurn.Type => ({
  text,
  images: [],
  followsRole: attempt.level === "role",
  dir: attempt.dir,
  subject: subjectOf(attempt),
  limits: settings.limits,
  texts: settings.texts,
});

const resultText = (
  session: number,
  requests: ReadonlyArray<Request>,
  reasons: ReadonlyArray<typeof Reason.Type>,
  failure: string,
  reply: string,
) => {
  let text = `Result of the Curator ${session} on the requests of the Owner:\n\n`;
  for (const request of requests) {
    text += `- ${request.text}\n`;
  }
  if (reasons.length === 0) {
    text += "\nThe Curator did not change the memory files.\n";
  } else {
    text += "\nThe Curator changed the memory files. The reasons of the changes:\n\n";
    for (const reason of reasons) {
      text += `- ${reason.file}: ${reason.reason}\n`;
    }
  }
  if (failure !== "") {
    text += `\n${failure}\n`;
  }
  if (reply.trim() !== "") {
    text += `\nReply of the Curator:\n\n${reply.trim()}`;
  }
  return text;
};

const logged = <A, E extends { readonly _tag: string }>(
  what: string,
  effect: Effect.Effect<A, E>,
  attempt: Attempt,
) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.logWarning(`Curator: ${what} failed`).pipe(
        Effect.annotateLogs({ repository: attempt.spec.repository, error: describe(error) }),
      ),
    ),
  );

const scratchOf = (attempt: Attempt, dataDir: string) => `${dataDir}/scratch/${attempt.row}`;

// A Curator reads the sessions of a repository and saves the lessons in the memory files. A start while a Curator of the
// repository runs makes one more Curator wait for the end of the running one. The table curator_requests keeps the
// requests of the Owner until the Coordinator chat gets the result, so a restart of Mobius keeps them. The Go host keeps the
// worktree, the sections of the repository, the role files and the chat message.
export class Curators extends Context.Service<
  Curators,
  {
    // start starts a Curator for the repository. refused tells that the drain is sealed, so no session was added.
    readonly start: (
      repository: string,
    ) => Effect.Effect<{ readonly refused: boolean }, SessionFailed | DatabaseError>;
    // startForRequests starts a Curator for the repository when requests of the Owner wait in curator_requests.
    readonly startForRequests: (
      repository: string,
    ) => Effect.Effect<void, SessionFailed | DatabaseError>;
    // startAfterEnds starts a Curator for the repository when curatorEvery sessions of the repository ended since the
    // last Curator session. It also starts the Curator of the skill repository of the organization when curatorEvery
    // sessions of the organization ended since the last Curator session of the skill repository.
    readonly startAfterEnds: (
      repository: string,
    ) => Effect.Effect<void, SessionFailed | DatabaseError>;
    // tell saves the request of the Owner and starts a Curator of the repository. A refused start removes the request again.
    readonly tell: (
      repository: string,
      text: string,
    ) => Effect.Effect<{ readonly refused: boolean }, SessionFailed | DatabaseError>;
    // editMemory is the tool edit_memory of the Curator session. refused is "" when the edit is saved. The same edit in the
    // same session is refused.
    readonly editMemory: (input: {
      readonly session: number;
      readonly repository: string;
      readonly file: string;
      readonly old: string;
      readonly new: string;
      readonly reason: string;
    }) => Effect.Effect<{ readonly text: string; readonly refused: string }, DatabaseError>;
    // createIssue is the tool create_issue of the Curator session: it creates an issue with the triage state below the
    // maintenance Workstream. refused is "" when it created the issue. A session creates a maximum of maintenanceIssues
    // issues, and no two with the same title.
    readonly createIssue: (input: {
      readonly session: number;
      readonly repository: string;
      readonly maintenanceRepository: string;
      readonly maintenanceNumber: number;
      readonly title: string;
      readonly body: string;
      readonly blockedBy: ReadonlyArray<number>;
    }) => Effect.Effect<
      { readonly text: string; readonly refused: string },
      SessionFailed | DatabaseError
    >;
    // reportGap is the tool report_gap of the Curator session. refused is "" when the report is posted. The same text in the
    // same session is refused.
    readonly reportGap: (input: {
      readonly session: number;
      readonly repository: string;
      readonly text: string;
    }) => Effect.Effect<{ readonly text: string; readonly refused: string }, SessionFailed>;
  }
>()("mobius/server/Curators") {
  static readonly layer = Layer.effect(
    Curators,
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const sql = yield* SqlClient.SqlClient;
      const fs = yield* FileSystem.FileSystem;
      const github = yield* GitHub;
      const runner = yield* AcpRunner;
      const mcpHost = yield* McpHost;
      const session = yield* Session;
      const sessionBinding = yield* SessionBinding;
      const sessionEnd = yield* SessionEnd;
      const holds = yield* SessionHolds;
      const sessionOpen = yield* SessionOpen;
      const replies = yield* SessionReplies;
      const steps = yield* Steps;
      const memory = yield* Memory;
      const proposals = yield* SkillProposals;
      const prompt = yield* CuratorPrompt;
      const git = yield* Git;
      const lock = yield* GitLock;
      const go = yield* GoCurators;
      const issueCreate = yield* IssueCreate;

      const countEnded = SqlSchema.findOneOption({
        Request: Schema.String,
        Result: Count,
        execute: (repository) => sql`
          SELECT count(*) AS count FROM sessions s
          WHERE s.repository = ${repository} AND s.role <> 'curator' AND s.ended_at IS NOT NULL
            AND julianday(s.ended_at) > coalesce((
              SELECT max(julianday(c.started_at)) FROM sessions c
              WHERE c.repository = ${repository} AND c.role = 'curator' AND (c.ended_at IS NULL OR c.end_reason IN ('done', 'failed', 'hung'))
            ), 0)`,
      });

      const countOrganizationEnded = SqlSchema.findOneOption({
        Request: Schema.Struct({ organization: Schema.String, curatorRepository: Schema.String }),
        Result: Count,
        execute: ({ organization, curatorRepository }) => sql`
          SELECT count(*) AS count FROM sessions s
          WHERE substr(s.repository, 1, length(${organization}) + 1) = ${organization} || '/'
            AND s.role <> 'curator' AND s.ended_at IS NOT NULL
            AND julianday(s.ended_at) > coalesce((
              SELECT max(julianday(c.started_at)) FROM sessions c
              WHERE c.repository = ${curatorRepository} AND c.role = 'curator' AND (c.ended_at IS NULL OR c.end_reason IN ('done', 'failed', 'hung'))
            ), 0)`,
      });

      const listRequests = SqlSchema.findAll({
        Request: Schema.String,
        Result: Request,
        execute: (repository) =>
          sql`SELECT id, text FROM curator_requests WHERE repository = ${repository} ORDER BY id`,
      });

      const deleteRequests = SqlSchema.void({
        Request: Schema.Struct({ repository: Schema.String, id: Schema.Int }),
        execute: ({ repository, id }) =>
          sql`DELETE FROM curator_requests WHERE repository = ${repository} AND id <= ${id}`,
      });

      const addRequest = SqlSchema.findOne({
        Request: Schema.Struct({ repository: Schema.String, text: Schema.String }),
        Result: Id,
        execute: ({ repository, text }) =>
          sql`INSERT INTO curator_requests (repository, text) VALUES (${repository}, ${text}) RETURNING id`,
      });

      const deleteRequest = SqlSchema.void({
        Request: Schema.Int,
        execute: (id) => sql`DELETE FROM curator_requests WHERE id = ${id}`,
      });

      const getIssueNumber = SqlSchema.findOneOption({
        Request: Schema.Int,
        Result: Schema.Struct({ number: Schema.NullOr(Schema.Int) }),
        execute: (id) => sql`SELECT number FROM issues WHERE id = ${id}`,
      });

      const listReasonsAfter = SqlSchema.findAll({
        Request: Schema.Struct({ repository: Schema.String, id: Schema.Int }),
        Result: Reason,
        execute: ({ repository, id }) =>
          sql`SELECT file, reason FROM memory_versions WHERE repository = ${repository} AND author = 'curator' AND id > ${id} ORDER BY id`,
      });

      // running holds each repository with a Curator that runs. The value tells that one more Curator waits.
      const running = new Map<string, boolean>();
      const startLock = Semaphore.makeUnsafe(1);
      // saved holds the edits and the gap texts that the tools of each Curator session saved, by the session row.
      const saved = new Map<
        number,
        {
          readonly edits: Array<string>;
          readonly gaps: Array<string>;
          readonly titles: Array<string>;
        }
      >();
      const issueLock = Semaphore.makeUnsafe(1);
      const savedOf = (row: number) => {
        const found = saved.get(row) ?? { edits: [], gaps: [], titles: [] };
        saved.set(row, found);
        return found;
      };

      const closeHarness = Effect.fn("Curators.closeHarness")(function* (attempt: Attempt) {
        if (attempt.acp !== "") {
          yield* runner.close(attempt.acp);
          attempt.acp = "";
        }
        if (attempt.key !== "") {
          yield* mcpHost.closeKey(attempt.key);
          attempt.key = "";
        }
      });

      const finish = Effect.fn("Curators.finish")(function* (
        attempt: Attempt,
        reason: string,
        error: string | undefined,
      ) {
        attempt.ended = true;
        saved.delete(attempt.row);
        yield* closeHarness(attempt);
        const request = {
          reason: error === undefined ? reason : "failed",
          keep: false,
          subject: subjectOf(attempt),
          scratch: "",
          untrackId: yield* Effect.sync(() => crypto.randomUUID()),
        };
        if (error === undefined) {
          yield* sessionEnd.end(attempt.row, request);
        } else {
          yield* sessionEnd.fail(attempt.row, { ...request, error });
        }
      });

      const addQueueStep = Effect.fn("Curators.addQueueStep")(function* (
        attempt: Attempt,
        result: string,
      ) {
        const queuedAt = yield* holds.queuedAt(attempt.row);
        const endedAt = DateTime.formatIso(yield* DateTime.now);
        yield* steps.add({
          kind: "queue",
          session: attempt.row,
          ...subjectOf(attempt),
          startedAt: Option.getOrElse(queuedAt, () => endedAt),
          endedAt,
          attempt: null,
          result,
        });
      });

      // cleanUp removes the worktree and the scratch directory. It removes both, also when one removal fails.
      const cleanUp = Effect.fn("Curators.cleanUp")(function* (
        attempt: Attempt,
        settings: typeof CuratorSettings.Type,
      ) {
        const copy = yield* lock
          .withLock(
            Effect.gen(function* () {
              if (yield* fs.exists(attempt.dir)) {
                yield* git.removeWorktree(attempt.spec.repository, attempt.dir);
              }
            }),
          )
          .pipe(Effect.result);
        const scratch = yield* fs
          .remove(scratchOf(attempt, settings.dataDir), { recursive: true, force: true })
          .pipe(Effect.result);
        if (copy._tag === "Failure") {
          return yield* new TurnFailed({ error: describe(copy.failure) });
        }
        if (scratch._tag === "Failure") {
          return yield* new TurnFailed({ error: describe(scratch.failure) });
        }
      });

      // A stop interrupts the Curator. The session ends with the reason "stopped", and the Curator gives no result.
      const stopped = (attempt: Attempt, settings: () => typeof CuratorSettings.Type | undefined) =>
        Effect.onInterrupt(() =>
          attempt.ended
            ? Effect.void
            : Effect.gen(function* () {
                if (attempt.waiting) {
                  yield* logged("add the queue step", addQueueStep(attempt, "stopped"), attempt);
                }
                yield* closeHarness(attempt);
                const registered = settings();
                if (registered !== undefined) {
                  yield* logged("clean up", cleanUp(attempt, registered), attempt);
                }
                yield* logged(
                  "end the stopped session",
                  finish(attempt, "stopped", undefined),
                  attempt,
                );
              }).pipe(Effect.uninterruptible),
        );

      const newSession = Effect.fn("Curators.newSession")(function* (spec: typeof OpenSpec.Type) {
        const bound = yield* sessionBinding
          .binding({
            role: spec.role,
            repository: spec.repository,
            workstreamRepository: spec.workstreamRepository,
            workstream: spec.workstream,
            issue: 0,
          })
          .pipe(
            Effect.catchTag("IssueSettingRefused", (error) =>
              Effect.fail(new SessionFailed({ error: error.error })),
            ),
          );
        const harness = yield* Schema.decodeUnknownEffect(Harness)(bound.harness).pipe(
          Effect.mapError(() => new SessionFailed({ error: `Unknown Harness ${bound.harness}` })),
        );
        const binding = {
          harness,
          model: bound.model,
          effort: bound.effort,
          context: bound.context,
        };
        const added = yield* sessionOpen.add({ spec, binding, worker: true, tracked: false });
        return { added, binding, level: bound.level };
      });

      // converse sends the prompt, and then waits for the background tasks.
      const converse = Effect.fn("Curators.converse")(function* (
        attempt: Attempt,
        settings: typeof CuratorSettings.Type,
        text: string,
      ) {
        const sent = yield* session.prompt(attempt.acp, promptTurn(attempt, settings, text)).pipe(
          Effect.mapError((error) => new TurnFailed({ error: describe(error) })),
          Effect.result,
        );
        let outcome = sent;
        if (sent._tag === "Success" && sent.success.outcome === "done") {
          outcome = yield* session
            .waitBackground(attempt.acp, {
              turn: promptTurn(attempt, settings, settings.wait.prompt),
              interval: settings.wait.interval,
              timeout: settings.wait.timeout,
              note: settings.wait.note,
            })
            .pipe(
              Effect.mapError((error) => new TurnFailed({ error: describe(error) })),
              Effect.result,
            );
        }
        if (outcome._tag === "Failure") {
          return { kind: "failed", error: outcome.failure.error } as const;
        }
        return { kind: outcome.success.outcome } as const;
      });

      // curateTurn runs the turn of the Curator in the worktree that the Go host made, at the default branch.
      const curateTurn = Effect.fn("Curators.curateTurn")(function* (
        attempt: Attempt,
        requests: ReadonlyArray<Request>,
        settings: typeof CuratorSettings.Type,
      ) {
        const { repository, organization } = attempt.spec;
        const prepared = yield* go.prepare({ session: attempt.row, repository });
        const sizes = yield* memory.sizesSection(repository);
        const rejections = yield* proposals.rejectionsSection(organization);
        const hasSkillRepository = (yield* github.repositories()).some(
          (found) => found.fullName === `${organization}/${skillRepositoryName}`,
        );
        const sections = yield* prompt.sections({
          session: attempt.row,
          organization,
          repository,
          skillRepository:
            hasSkillRepository && repository === `${organization}/${skillRepositoryName}`,
          skillsPrompt: settings.skillsPrompt,
          retryPrefix: settings.retryPrefix,
          maintenance: prepared.maintenance,
          requests: requests.map((request) => request.text),
        });
        const opened = yield* sessionOpen.open(attempt.row, {
          spec: { ...attempt.spec, dir: attempt.dir },
          binding: attempt.binding,
          shortCache: true,
          chrome: false,
          startReason: `starts ${program(attempt.binding.harness)}`,
          agentsAddr: settings.agentsAddr,
          dataDir: settings.dataDir,
          toolsTimeout: settings.toolsTimeout,
          startTimeout: settings.startTimeout,
          maxRestarts: settings.maxRestarts,
        });
        attempt.acp = opened.id;
        attempt.key = opened.key;
        const text =
          `${settings.prompt}\n${sections.maintenance}${sections.requests}${prepared.roles}${sections.skills}` +
          `${rejections}${prepared.sections}${sizes}${sections.versions}${sections.problems}${sections.leads}`;
        return yield* converse(attempt, settings, text);
      });

      // answer gives the result of the session of the Curator on the requests to the Coordinator chat, and then removes the
      // requests from the store. When the delivery fails, the requests stay, so the next Curator or the next run of Mobius
      // answers them.
      const answer = Effect.fn("Curators.answer")(function* (
        attempt: Attempt,
        requests: ReadonlyArray<Request>,
        newest: number,
        failure: string,
        reply: string,
      ) {
        const last = requests.at(-1);
        if (last === undefined) {
          return;
        }
        const { repository, organization } = attempt.spec;
        const reasons = yield* query(listReasonsAfter({ repository, id: newest }));
        yield* go.deliver({
          organization,
          text: resultText(attempt.row, requests, reasons, failure, reply),
        });
        yield* query(deleteRequests({ repository, id: last.id }));
      });

      const loggedAnswer = (
        attempt: Attempt,
        requests: ReadonlyArray<Request>,
        newest: number,
        failure: string,
        reply: string,
      ) =>
        logged("answer the requests", answer(attempt, requests, newest, failure, reply), attempt);

      // runSession runs one session of the Curator, and tells if the Harness of the Role changed, so one more Curator
      // must run.
      const runSession = Effect.fn("Curators.runSession")(function* (prepared: Prepared) {
        const { attempt, requests } = prepared;
        const { repository } = attempt.spec;
        let newest = 0;
        let settings: typeof CuratorSettings.Type | undefined;
        return yield* Effect.gen(function* () {
          newest = yield* memory.newestVersionId(repository);
          const registered = yield* go.register({
            session: attempt.row,
            spec: attempt.spec,
            binding: attempt.binding,
            level: attempt.level,
          });
          settings = registered.settings;
          attempt.dir = registered.dir;
          attempt.waiting = true;
          const waited = yield* sessionOpen.waitSlot(attempt.row, {
            spec: attempt.spec,
            binding: attempt.binding,
            worker: true,
            since: yield* nanoseconds,
          });
          attempt.waiting = false;
          if (waited.left) {
            yield* logged("add the queue step", addQueueStep(attempt, "fail"), attempt);
            yield* finish(attempt, "declined", undefined);
            yield* loggedAnswer(
              attempt,
              requests,
              newest,
              "The Curator failed: the Curator left the queue.",
              "",
            );
            return false;
          }
          const turn = yield* curateTurn(attempt, requests, registered.settings).pipe(
            Effect.result,
          );
          yield* closeHarness(attempt);
          const cleaned = yield* cleanUp(attempt, registered.settings).pipe(Effect.result);
          const reply =
            turn._tag === "Success" && turn.success.kind === "done"
              ? (yield* replies.read(attempt.row)).text
              : "";
          let failure = "";
          if (turn._tag === "Success" && turn.success.kind === "moved") {
            yield* finish(attempt, "moved", undefined);
            return true;
          }
          if (turn._tag === "Success" && turn.success.kind === "hung") {
            yield* finish(attempt, "hung", undefined);
            failure = `The Curator hung: ${hungError}`;
          } else if (turn._tag === "Success" && turn.success.kind === "failed") {
            yield* finish(attempt, "failed", turn.success.error);
            failure = `The Curator failed: ${turn.success.error}`;
          } else if (turn._tag === "Failure") {
            yield* finish(attempt, "failed", describe(turn.failure));
            failure = `The Curator failed: ${describe(turn.failure)}`;
          } else if (cleaned._tag === "Failure") {
            yield* finish(attempt, "failed", describe(cleaned.failure));
            failure = `The Curator failed: ${describe(cleaned.failure)}`;
          } else {
            yield* finish(attempt, "done", undefined);
          }
          yield* loggedAnswer(attempt, requests, newest, failure, reply);
          return false;
        }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("Curator failed").pipe(
                Effect.annotateLogs({ repository, error: describe(error) }),
              );
              if (!attempt.ended) {
                if (attempt.waiting) {
                  yield* logged("add the queue step", addQueueStep(attempt, "fail"), attempt);
                }
                yield* logged(
                  "end the failed session",
                  finish(attempt, "failed", describe(error)),
                  attempt,
                );
              }
              yield* loggedAnswer(
                attempt,
                requests,
                newest,
                `The Curator failed: ${describe(error)}`,
                "",
              );
              return false;
            }),
          ),
          stopped(attempt, () => settings),
        );
      });

      // prepareLocked adds the session of a Curator of the repository and reads the requests of the Owner that wait. It
      // gives none when the drain is sealed. It removes the repository from running when it gives none or fails. The
      // caller holds startLock and has set running for the repository.
      const prepareLocked = Effect.fn("Curators.prepareLocked")(
        function* (repository: string) {
          const spec = {
            role,
            organization: ownerOf(repository),
            repository,
            workstreamRepository: "",
            workstream: 0,
            issue: null,
            parent: null,
            task: 0,
            dir: "",
          };
          const created = yield* newSession(spec);
          if (created.added.refused) {
            return Option.none<Prepared>();
          }
          const attempt: Attempt = {
            row: created.added.session,
            spec,
            binding: created.binding,
            level: created.level,
            dir: "",
            acp: "",
            key: "",
            waiting: false,
            ended: false,
          };
          const requests = yield* query(listRequests(repository)).pipe(
            Effect.tapError((error) =>
              finish(attempt, "failed", describe(error)).pipe(Effect.ignore),
            ),
          );
          return Option.some({ attempt, requests });
        },
        (effect, repository) =>
          effect.pipe(Effect.onError(() => Effect.sync(() => running.delete(repository)))),
      );

      // runLoop runs the Curators of the repository one after the other while one more Curator waits.
      const runLoop = Effect.fn("Curators.runLoop")(function* (
        repository: string,
        first: Prepared,
      ) {
        let current = first;
        while (true) {
          const moved = yield* runSession(current);
          const next = yield* startLock.withPermits(1)(
            Effect.gen(function* () {
              if (moved) {
                running.set(repository, true);
              }
              if (running.get(repository) !== true) {
                running.delete(repository);
                return Option.none<Prepared>();
              }
              running.set(repository, false);
              const found = yield* prepareLocked(repository);
              if (Option.isNone(found)) {
                running.delete(repository);
              }
              return found;
            }),
          );
          if (Option.isNone(next)) {
            return;
          }
          current = next.value;
        }
      });

      const fork = (repository: string, first: Prepared) =>
        runLoop(repository, first).pipe(
          Effect.catch((error) =>
            Effect.logWarning("The Curator worker failed").pipe(
              Effect.annotateLogs({ repository, error: describe(error) }),
              Effect.andThen(
                startLock.withPermits(1)(Effect.sync(() => running.delete(repository))),
              ),
            ),
          ),
          Effect.forkIn(scope),
        );

      const startLocked = Effect.fn("Curators.startLocked")(function* (repository: string) {
        if (running.has(repository)) {
          running.set(repository, true);
          return { refused: false };
        }
        running.set(repository, false);
        const prepared = yield* prepareLocked(repository);
        if (Option.isNone(prepared)) {
          running.delete(repository);
          return { refused: true };
        }
        yield* fork(repository, prepared.value);
        return { refused: false };
      });

      const start = Effect.fn("Curators.start")(function* (repository: string) {
        return yield* startLock.withPermits(1)(startLocked(repository));
      });

      const startForRequests = Effect.fn("Curators.startForRequests")(function* (
        repository: string,
      ) {
        yield* startLock.withPermits(1)(
          Effect.gen(function* () {
            if ((yield* query(listRequests(repository))).length > 0) {
              yield* startLocked(repository);
            }
          }),
        );
      });

      const startAfterEnds = Effect.fn("Curators.startAfterEnds")(function* (repository: string) {
        yield* startLock.withPermits(1)(
          Effect.gen(function* () {
            const ended = yield* query(countEnded(repository));
            const started: Array<string> = [];
            if (
              Option.getOrElse(
                Option.map(ended, (row) => row.count),
                () => 0,
              ) >= curatorEvery
            ) {
              started.push(repository);
              yield* startLocked(repository);
            }
            const organization = ownerOf(repository);
            const skills = `${organization}/${skillRepositoryName}`;
            const hasSkillRepository = (yield* github.repositories()).some(
              (found) => found.fullName === skills,
            );
            if (!hasSkillRepository || started.includes(skills)) {
              return;
            }
            const organizationEnded = yield* query(
              countOrganizationEnded({ organization, curatorRepository: skills }),
            );
            if (
              Option.getOrElse(
                Option.map(organizationEnded, (row) => row.count),
                () => 0,
              ) >= curatorEvery
            ) {
              yield* startLocked(skills);
            }
          }),
        );
      });

      const tell = Effect.fn("Curators.tell")(function* (repository: string, text: string) {
        const { id } = yield* addRequest({ repository, text }).pipe(
          Effect.mapError((cause) => new DatabaseError({ cause })),
        );
        const remove = query(deleteRequest(id)).pipe(Effect.ignore);
        const started = yield* start(repository).pipe(Effect.onError(() => remove));
        if (started.refused) {
          yield* remove;
        }
        return started;
      });

      const editMemory = Effect.fn("Curators.editMemory")(function* (input: {
        readonly session: number;
        readonly repository: string;
        readonly file: string;
        readonly old: string;
        readonly new: string;
        readonly reason: string;
      }) {
        const { edits } = savedOf(input.session);
        const key = JSON.stringify([input.file, input.old, input.new, input.reason]);
        if (edits.includes(key)) {
          return {
            text: "",
            refused: "Mobius already saved this edit. Do not call edit_memory again for it.",
          };
        }
        const result = yield* memory.curatorEdit(input);
        if (result.refused === "") {
          edits.push(key);
        }
        return result;
      });

      const reportGap = Effect.fn("Curators.reportGap")(function* (input: {
        readonly session: number;
        readonly repository: string;
        readonly text: string;
      }) {
        if (input.text.trim() === "") {
          return { text: "", refused: "text must not be empty." };
        }
        const { gaps } = savedOf(input.session);
        if (gaps.includes(input.text)) {
          return {
            text: "",
            refused: "Mobius already posted this gap report. Do not call report_gap again for it.",
          };
        }
        yield* go
          .deliver({
            organization: ownerOf(input.repository),
            text: `Gap of Mobius from the Curator ${input.session} of ${input.repository}:\n\n${input.text}`,
          })
          .pipe(Effect.mapError((error) => new SessionFailed({ error: error.message })));
        gaps.push(input.text);
        return { text: "Posted the gap report in the Coordinator chat.", refused: "" };
      });

      const createIssue = Effect.fn("Curators.createIssue")(function* (input: {
        readonly session: number;
        readonly repository: string;
        readonly maintenanceRepository: string;
        readonly maintenanceNumber: number;
        readonly title: string;
        readonly body: string;
        readonly blockedBy: ReadonlyArray<number>;
      }) {
        if (input.title.trim() === "") {
          return { text: "", refused: "title must not be empty." };
        }
        if (input.maintenanceNumber < 1 || input.blockedBy.some((number) => number < 1)) {
          return { text: "", refused: "parent and each blocked_by must be 1 or more." };
        }
        return yield* issueLock.withPermits(1)(
          Effect.gen(function* () {
            const { titles } = savedOf(input.session);
            if (titles.length === maintenanceIssues) {
              return {
                text: "",
                refused: `You created ${maintenanceIssues} issues in this session. This is the maximum.`,
              };
            }
            if (titles.includes(input.title)) {
              return {
                text: "",
                refused:
                  "You already created an issue with this title in this session. Do not call create_issue again for it.",
              };
            }
            const request = yield* go
              .issueRequest(input)
              .pipe(Effect.mapError((error) => new SessionFailed({ error: error.message })));
            const added = yield* issueCreate.addToCreate(request);
            yield* go
              .issueSend({
                repository: input.repository,
                issue: added.issueId,
                change: added.createId,
              })
              .pipe(Effect.mapError((error) => new SessionFailed({ error: error.message })));
            const row = yield* query(getIssueNumber(added.issueId));
            if (Option.isNone(row)) {
              return { text: "", refused: "GitHub refused the write." };
            }
            titles.push(input.title);
            if (row.value.number === null) {
              return {
                text: `Mobius creates the issue ${JSON.stringify(input.title)} on GitHub later.`,
                refused: "",
              };
            }
            const reference =
              input.repository === input.maintenanceRepository
                ? `#${row.value.number}`
                : `${input.repository}#${row.value.number}`;
            return { text: `Created ${reference}.`, refused: "" };
          }),
        );
      });

      return Curators.of({
        start,
        startForRequests,
        startAfterEnds,
        tell,
        editMemory,
        createIssue,
        reportGap,
      });
    }),
  );
}
