import { Context, Effect, Layer } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";
import { DatabaseError } from "./api/DatabaseError.ts";
import { AddStep } from "./api/Steps.ts";

export class Steps extends Context.Service<
  Steps,
  {
    readonly add: (step: typeof AddStep.Type) => Effect.Effect<void, DatabaseError>;
  }
>()("mobius/server/Steps") {
  static readonly layer = Layer.effect(
    Steps,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const insert = SqlSchema.void({
        Request: AddStep,
        execute: (step) => sql`
          INSERT INTO step_times (kind, session, task, issue, workstream, organization, repository, role, harness,
                                  model, effort, started_at, ended_at, attempt, result)
          VALUES (${step.kind}, ${step.session}, ${step.task === 0 ? null : step.task}, ${step.issue},
                  ${step.workstream}, ${step.organization}, ${step.repository}, ${step.role}, ${step.harness},
                  ${step.model}, ${step.effort === "" ? null : step.effort}, ${step.startedAt}, ${step.endedAt},
                  ${step.attempt}, ${step.result === "" ? null : step.result})`,
      });

      const add = Effect.fn("Steps.add")((step: typeof AddStep.Type) =>
        insert(step).pipe(Effect.mapError((cause) => new DatabaseError({ cause }))),
      );

      return Steps.of({ add });
    }),
  );
}
