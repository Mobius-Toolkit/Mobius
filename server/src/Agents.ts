import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { type ActiveAgents, AgentWait } from "./api/Agents.ts";
import { DatabaseError } from "./api/DatabaseError.ts";
import { GoSocket, GoSocketError } from "./GoSocket.ts";
import { Slots } from "./Slots.ts";

const groups: ReadonlyArray<readonly [string, string]> = [
  ["lead_chat", "Lead"],
  ["coordinator", "Coordinator"],
  ["triager", "Triager"],
  ["implementer", "Implementer"],
  ["researcher", "Researcher"],
  ["reviewer", "Reviewer"],
  ["judge", "Judge"],
  ["curator", "Curator"],
  ["diagnoser", "Diagnoser"],
  ["operator", "Operator"],
];

const chatRoles: ReadonlySet<string> = new Set(["lead_chat", "coordinator"]);
const workingWaits: ReadonlySet<string> = new Set(["local_check", "init", "harness_start"]);

const SessionRow = Schema.Struct({
  id: Schema.Int,
  role: Schema.String,
  harness: Schema.String,
  model: Schema.String,
  effort: Schema.NullOr(Schema.String),
  organization: Schema.String,
  repository: Schema.String,
  workstreamRepository: Schema.String,
  workstream: Schema.Int,
  issue: Schema.NullOr(Schema.Int),
  parent: Schema.NullOr(Schema.Int),
  startedAt: Schema.String,
  endReason: Schema.NullOr(Schema.String),
  queueReason: Schema.NullOr(Schema.String),
  queueWait: Schema.NullOr(AgentWait),
  workstreamTitle: Schema.NullOr(Schema.String),
  rowIssueTitle: Schema.NullOr(Schema.String),
  pullRequest: Schema.NullOr(Schema.Int),
  issueTitle: Schema.NullOr(Schema.String),
  pausedUntil: Schema.NullOr(Schema.String),
  keptUntil: Schema.NullOr(Schema.String),
});

export class Agents extends Context.Service<
  Agents,
  {
    // The open sessions of all organizations in one group for each Role, with the slot counts and the limits.
    readonly active: Effect.Effect<typeof ActiveAgents.Type, DatabaseError | GoSocketError>;
  }
>()("mobius/server/Agents") {
  static readonly layer = Layer.effect(
    Agents,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const slots = yield* Slots;
      const goSocket = yield* GoSocket;

      const listOpenSessions = SqlSchema.findAll({
        Request: Schema.Void,
        Result: SessionRow,
        execute: () => sql`
          SELECT s.id, s.role, s.harness, s.model, s.effort, s.organization, s.repository,
                 s.workstream_repository AS workstreamRepository, s.workstream, s.issue, s.parent,
                 s.started_at AS startedAt, s.end_reason AS endReason, s.queue_reason AS queueReason,
                 s.queue_wait AS queueWait, w.title AS workstreamTitle, i.title AS rowIssueTitle,
                 (SELECT t.pull_request FROM tasks t
                  WHERE t.repository = s.repository AND t.issue = s.issue
                  ORDER BY t.id DESC LIMIT 1) AS pullRequest,
                 (SELECT si.title FROM issues si
                  JOIN workstreams sw ON sw.id = si.workstream
                  WHERE sw.repository = s.workstream_repository AND sw.number = s.workstream
                    AND si.number = s.issue AND si.repository = s.repository
                  LIMIT 1) AS issueTitle,
                 CASE WHEN s.queue_wait = 'paused'
                   THEN (SELECT p.paused_until FROM harness_pauses p WHERE p.harness = s.harness)
                 END AS pausedUntil,
                 (SELECT k.kept_until FROM kept_sessions k WHERE k.session = s.id) AS keptUntil
          FROM sessions s
          LEFT JOIN workstreams w ON w.repository = s.workstream_repository
            AND w.number = s.workstream AND w.state = 'open'
          LEFT JOIN issues i ON i.workstream = w.id AND i.repository = s.repository
            AND i.number = s.issue
          WHERE s.ended_at IS NULL
          ORDER BY s.id`,
      });

      const active = Effect.gen(function* () {
        const rows = yield* listOpenSessions().pipe(
          Effect.mapError((cause) => new DatabaseError({ cause })),
        );
        const state = yield* slots.state;
        const memory = yield* goSocket.agentsMemory;
        const writing = new Set(
          memory.writing.map(
            (chat) => `${chat.organization}\n${chat.repository}\n${chat.workstream}`,
          ),
        );

        const rowOf = (row: typeof SessionRow.Type) => {
          const chat = chatRoles.has(row.role);
          const wait = row.queueWait ?? "";
          const working = chat
            ? writing.has(`${row.organization}\n${row.workstreamRepository}\n${row.workstream}`) &&
              (wait === "" || wait === "harness_start")
            : wait === "" || workingWaits.has(wait);
          const name = chat
            ? row.role === "coordinator"
              ? "Coordinator"
              : "Lead"
            : row.role === "triager"
              ? "Triager"
              : row.role;
          return {
            agent: {
              id: row.id,
              role: row.role,
              name,
              title: chat ? "chat session" : row.role === "triager" ? row.repository : "",
              harness: row.harness,
              model: row.model,
              effort: row.effort ?? "",
              organization: row.organization,
              repository: row.repository,
              workstreamRepository: row.workstreamRepository,
              workstream: row.workstream,
              issue: row.issue,
              issueTitle: row.issueTitle,
              parent: row.parent,
              startedAt: row.startedAt,
              endedAt: null,
              endReason: row.endReason ?? "",
              queueReason: row.queueReason ?? "",
              pausedUntil: row.pausedUntil,
              wait,
              working,
              keptUntil: row.keptUntil,
            },
            workstreamTitle: row.workstreamTitle,
            issueTitle: row.rowIssueTitle,
            pullRequest: row.pullRequest,
          };
        };

        return {
          groups: groups.map(([role, name]) => ({
            name,
            count: state.running[role] ?? 0,
            max: memory.maxes[role] ?? 0,
            agents: rows.filter((row) => row.role === role).map(rowOf),
          })),
        };
      });

      return Agents.of({ active });
    }),
  );
}
