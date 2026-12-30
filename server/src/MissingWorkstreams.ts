import { Context, Effect, Layer, Ref, Schema, Semaphore } from "effect";
import { SqlClient, type SqlError, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { GitHub } from "./GitHub.ts";
import { GoNotices } from "./GoNotices.ts";
import type { GoSocketError } from "./GoSocket.ts";

const maintenanceKind = "missing maintenance";
const skillsKind = "missing skills";
const kinds = [maintenanceKind, skillsKind];

const maintenanceText =
  "The organization has no Maintenance Workstream. A CI failure and a CI break of the default branch get no issue. A check timeout ends with no issue. The Curator cannot create issues.";
const skillsText =
  "The organization has no Skills Workstream. The tool propose_skill refuses each skill proposal of the organization.";

const OpenWorkstream = Schema.Struct({
  repository: Schema.String,
  number: Schema.Int,
  maintenance: Schema.BooleanFromBit,
  skills: Schema.BooleanFromBit,
});

const database = (cause: SqlError.SqlError | Schema.SchemaError) =>
  Effect.fail(new DatabaseError({ cause }));

export class MissingWorkstreams extends Context.Service<
  MissingWorkstreams,
  {
    // sync gives each organization with an open Workstream one open Inbox item for each of its missing Maintenance and
    // Skills Workstreams. It dismisses each open item whose Workstream exists, and adds no item for a kind that the
    // Owner dismissed. With onlyChanged, it checks only the organizations whose open Workstreams or their settings
    // changed since their last check.
    readonly sync: (onlyChanged: boolean) => Effect.Effect<void, DatabaseError | GoSocketError>;
    // dismissed stores that the Owner dismissed the kind for the organization. It takes the lock of sync, so a check
    // cannot add an item after the Owner dismissed it.
    readonly dismissed: (organization: string, kind: string) => Effect.Effect<void, DatabaseError>;
  }
>()("mobius/server/MissingWorkstreams") {
  static readonly layer = Layer.effect(
    MissingWorkstreams,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const github = yield* GitHub;
      const go = yield* GoNotices;
      const lock = yield* Semaphore.make(1);
      const checked = yield* Ref.make<ReadonlyMap<string, string>>(new Map());

      const listOpen = SqlSchema.findAll({
        Request: Schema.String,
        Result: OpenWorkstream,
        execute: (organization) => sql`
          SELECT w.repository, CAST(w.number AS INTEGER) AS number,
                 CAST(w.maintenance AS BOOLEAN) AS maintenance, CAST(w.skills AS BOOLEAN) AS skills
          FROM workstreams w
          WHERE w.state = 'open' AND w.number IS NOT NULL
            AND substr(w.repository, 1, length(${organization}) + 1) = ${organization} || '/'
          ORDER BY w.repository, w.number`,
      });

      const hasSkills = SqlSchema.findOneOption({
        Request: Schema.String,
        Result: Schema.Struct({ number: Schema.Int }),
        execute: (organization) => sql`
          SELECT CAST(w.number AS INTEGER) AS number FROM workstreams w
          WHERE w.state = 'open' AND w.number IS NOT NULL AND w.skills
            AND substr(w.repository, 1, length(${organization}) + 1) = ${organization} || '/'
          ORDER BY w.number, w.repository
          LIMIT 1`,
      });

      const listDismissals = SqlSchema.findAll({
        Request: Schema.Void,
        Result: Schema.Struct({ organization: Schema.String, kind: Schema.String }),
        execute: () => sql`SELECT organization, kind FROM missing_workstream_dismissals`,
      });

      const addDismissal = SqlSchema.void({
        Request: Schema.Struct({ organization: Schema.String, kind: Schema.String }),
        execute: (row) => sql`
          INSERT OR IGNORE INTO missing_workstream_dismissals (organization, kind)
          VALUES (${row.organization}, ${row.kind})`,
      });

      const syncOrganization = Effect.fn("MissingWorkstreams.syncOrganization")(function* (
        organization: string,
        hasWorkstreams: boolean,
      ) {
        const missing = new Map<string, boolean>();
        if (hasWorkstreams) {
          missing.set(maintenanceKind, !(yield* go.hasMaintenance(organization)));
          missing.set(skillsKind, (yield* hasSkills(organization))._tag === "None");
        }
        const covered = new Set<string>();
        for (const kind of kinds) {
          for (const item of yield* go.openInboxItems(kind)) {
            if (item.organization !== organization) {
              continue;
            }
            if (missing.get(kind) === true) {
              covered.add(kind);
            } else {
              yield* go.dismissInboxItem(item.id);
            }
          }
        }
        for (const dismissal of yield* listDismissals()) {
          if (dismissal.organization === organization) {
            covered.add(dismissal.kind);
          }
        }
        const add = (kind: string, title: string, text: string) =>
          missing.get(kind) === true && !covered.has(kind)
            ? go.addInboxItem({
                kind,
                organization,
                repository: "",
                workstreamRepository: "",
                workstream: 0,
                issue: 0,
                pullRequest: 0,
                title,
                reason: "",
                text,
                link: "",
              })
            : Effect.void;
        yield* add(maintenanceKind, "Maintenance Workstream is missing", maintenanceText);
        yield* add(skillsKind, "Skills Workstream is missing", skillsText);
      });

      const sync = Effect.fn("MissingWorkstreams.sync")(
        function* (onlyChanged: boolean) {
          const repositories = yield* github.repositories();
          const organizations = [
            ...new Set(repositories.map((repository) => repository.owner)),
          ].toSorted();
          for (const organization of organizations) {
            const workstreams = yield* listOpen(organization);
            const text = JSON.stringify(workstreams);
            if (onlyChanged && (yield* Ref.get(checked)).get(organization) === text) {
              continue;
            }
            yield* syncOrganization(organization, workstreams.length > 0);
            yield* Ref.update(checked, (all) => new Map(all).set(organization, text));
          }
        },
        (effect) =>
          effect.pipe(
            lock.withPermits(1),
            Effect.catchTags({ SqlError: database, SchemaError: database }),
          ),
      );

      const dismissed = Effect.fn("MissingWorkstreams.dismissed")(
        function* (organization: string, kind: string) {
          yield* addDismissal({ organization, kind });
        },
        (effect) =>
          effect.pipe(
            lock.withPermits(1),
            Effect.catchTags({ SqlError: database, SchemaError: database }),
          ),
      );

      return MissingWorkstreams.of({ sync, dismissed });
    }),
  );
}
