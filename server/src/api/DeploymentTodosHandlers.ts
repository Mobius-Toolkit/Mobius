import { Effect } from "effect";
import { HttpApiBuilder } from "effect/http-api";
import { DeploymentTodos } from "../DeploymentTodos.ts";
import { Api } from "./Api.ts";

export const DeploymentTodosHandlers = HttpApiBuilder.group(
  Api,
  "deploymentTodos",
  Effect.fn(function* (handlers) {
    const todos = yield* DeploymentTodos;

    return handlers
      .handle("blockingTodoItems", ({ payload }) =>
        todos.blockingItems(payload.task).pipe(Effect.map((items) => ({ items }))),
      )
      .handle("blockingTodosOfItem", ({ payload }) =>
        todos.blockingOfItem(payload).pipe(Effect.map((items) => ({ items }))),
      )
      .handle("todoMarks", ({ payload }) => todos.marks(payload))
      .handle("addDeploymentTodos", ({ payload }) =>
        todos.addTodos(payload.task, payload.pullRequest),
      )
      .handle("writeDeploymentTodos", ({ payload }) =>
        todos.writeTodos(payload.task, payload.repository, payload.pullRequest).pipe(Effect.as({})),
      )
      .handle("openTodosSection", ({ payload }) =>
        todos
          .openSection(payload.workstreamRepository, payload.workstream)
          .pipe(Effect.map((section) => ({ section }))),
      )
      .handle("doneTodo", ({ payload }) =>
        todos.doneTodo(payload.id, payload.note).pipe(Effect.catchTag("GoSocketError", Effect.die)),
      )
      .handle("dismissTodo", ({ payload }) =>
        todos.dismissTodo(payload.id).pipe(Effect.catchTag("GoSocketError", Effect.die)),
      )
      .handle("closeTodoTool", ({ payload }) =>
        todos.closeTodoTool(payload).pipe(Effect.catchTag("GoSocketError", Effect.die)),
      )
      .handle("clearBlockReason", ({ payload }) =>
        todos
          .clearBlockReason(payload.repository, payload.issue)
          .pipe(Effect.catchTag("GoSocketError", Effect.die), Effect.as({})),
      );
  }),
);
