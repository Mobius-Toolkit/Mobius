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

export const MemoryControlHandlers = HttpApiBuilder.group(
  Api,
  "memoryControl",
  Effect.fn(function* (handlers) {
    const memory = yield* Memory;

    return handlers
      .handle("saveInternalMemory", ({ payload }) =>
        memory
          .save(payload.repository, payload.file, payload.author, payload.reason, payload.text)
          .pipe(Effect.as({})),
      )
      .handle("editInternalMemory", ({ payload }) => memory.curatorEdit(payload))
      .handle("memorySizes", ({ payload }) =>
        memory.sizesSection(payload.repository).pipe(Effect.map((section) => ({ section }))),
      )
      .handle("newestMemory", ({ payload }) =>
        memory.newestVersionId(payload.repository).pipe(Effect.map((id) => ({ id }))),
      )
      .handle("memoryPaths", ({ payload }) =>
        memory.paths(payload.repositories).pipe(Effect.map((paths) => ({ paths }))),
      );
  }),
);
