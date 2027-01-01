import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { Memory } from "../Memory.ts";
import { Api } from "./Api.ts";

export const MemoryHandlers = HttpApiBuilder.group(
  Api,
  "memory",
  Effect.fn(function* (handlers) {
    const memory = yield* Memory;

    return handlers
      .handle("listMemoryFiles", ({ params }) =>
        memory.files(`${params.owner}/${params.name}`).pipe(Effect.map((data) => ({ data }))),
      )
      .handle("listMemoryVersions", ({ params, query }) =>
        memory
          .versions(`${params.owner}/${params.name}`, params.file, query.before)
          .pipe(Effect.map((data) => ({ data }))),
      )
      .handle("saveMemory", ({ params, payload }) =>
        memory
          .edit(`${params.owner}/${params.name}`, params.file, payload.base_version, payload.text)
          .pipe(Effect.map((record) => ({ record }))),
      )
      .handle("revertMemory", ({ params }) =>
        memory
          .revert(`${params.owner}/${params.name}`, params.file, params.id)
          .pipe(Effect.map((record) => ({ record }))),
      );
  }),
);
