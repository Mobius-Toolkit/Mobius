# Rules for agents

## Writing

- Write all prose in Simplified Technical English (ASD-STE100). This rule applies to docs, code comments, commit messages, pull requests, UI text and error messages.
- Use Conventional Commits for the commit subject.
- Write times in UTC. Mobius, its database and GitHub use UTC. The shell clock and the `ls` times of the machine of Mobius use Central European time (CET or CEST). Use `date -u` or the GitHub times.

## Code

- Write only the code that the task needs (YAGNI). Keep the code flat and simple (KISS).
- Do not write a comment that tells what the code does. Write a comment only for a durable fact that the code cannot show: an invariant, an external contract, a unit or a hazard.
- Do not suppress a linter. Do not use `//nolint`, `oxlint-disable`, `eslint-disable`, `@ts-ignore` or `@ts-expect-error`. Fix the finding.
- Use Bun as the package manager and the runtime. Do not use npm, yarn, pnpm or Node.
- Use Oxlint to lint the frontend (`bun run lint`). Do not add ESLint.
- Use `bun fmt` to format the frontend (`bun run format`). Do not add Prettier, Biome or oxfmt.
- Run `make fmt` before each commit. CI only checks the format. It never writes it.
- Put the body of each success response in `Envelope[T]` (`{"data": …}`). Error responses keep the Gork format. Server-sent events have no envelope.
- An Owner action route (`ownerAction`, `ownerActionNoBody`) puts its body in `ActionEnvelope[T]` (`{"data": …, "record": "…"}`), or in `RecordBody` (`{"record": "…"}`, status 200) when it has no data. The web client shows `record` as the notice.
- A new Harness records the tokens, the cost and the reported model of each turn when the Harness gives them, in `server/src/usage/Harnesses.ts`, `server/src/usage/Dsh.ts` or `server/src/usage/Antigravity.ts`, with a Bun test of the read.
- Give each `exec.CommandContext` command that reads its output a `cmd.WaitDelay`, as `git` in `internal/runner/git.go` does. A context cancel kills only the started process, and a child of that process can keep the pipe open for all time.
- A Go timer (`time.AfterFunc`, `time.After`, `time.NewTimer`) stops while the Mac of the server sleeps. For a wait that must end at a wall-clock time, store the end time and compare it with `e.timeNow()` at each poll.

## Gork

Gork (`github.com/gork-labs/gork`, the repository gork-labs/gork) has the same owner as this repository. Do not work around Gork here.

- If Gork has a defect, or does not have a feature that the task needs, stop the task.
- Fix Gork first, in a pull request to gork-labs/gork.
- Do not rename a field, move a route out of the spec, add a plain handler, or change a generated file because of Gork.
- Each merge into the main branch of Gork gets a new patch tag. After the merge, update Gork in `go.mod` to that tag. Then continue the task.

## Generated files

Do not edit these files by hand:

- `api/openapi.json` comes from the Gork handlers in `internal/api`.
- `web/src/api/api.gen.ts` comes from `api/openapi.json`. orval writes it with the settings in `web/orval.config.ts`.
- `web/src/api/schemas.gen.ts` comes from `api/openapi.json`. orval writes the Effect Schemas of the requests and the responses with the second output of `web/orval.config.ts`.
- `internal/store/*.sql.go`, `internal/store/db.go` and `internal/store/models.go` come from `sqlc.yaml`, the migrations and `internal/store/queries.sql`.

After a change to the API or to the queries, run `make generate` and commit the result. Also run it after a merge of `origin/main` that touches the migrations, `internal/store/queries.sql` or `internal/api`. A clean text merge can still leave a stale generated file.

orval does not read `contentSchema` and `itemSchema` of OpenAPI 3.2. Thus `web/orval.config.ts` changes the input of orval before it generates the client. `api/openapi.json` does not change.

- It replaces each schema that has `contentMediaType: application/json` with its `contentSchema`. Thus the generated event types have the decoded data type.
- It removes each operation that has only `text/event-stream` success responses, because the generated function waits for the full body. The components stay, so the event types stay.

## Foldkit application

The web client is one Foldkit application (`Runtime.makeApplication` in `web/src/main.ts`) with its router, frame, shell and Submodels in `web/src/app/`.

- Foldkit renders in the next animation frame. A Playwright step that comes right after another step can see the old view. Use a web-first assertion (`expect(...).toHaveText`) before the next action.
- The application reads the plain stores of `web/src/lib` (unread counts, Workstream list, drafts, voice) in Subscriptions, with `storeValues` of `web/src/live/stores.ts`. The application changes a draft only through the draft store, with a Command that calls `updateDraft`, and the Subscription gives the new draft back to the Model.
- Submodels fold into the parent Model and lift their Subscriptions with `Subscription.lift`. When a Submodel needs to communicate with the application, it returns a Message that `update` handles.
- A Mount runs when its element enters the DOM. A Mount does not run again when its arguments change, so give the element a new `h.Key` to run it again.
- A change of the dependencies of a Subscription stops the old stream and starts the new one. A stream that registers a voice input must not restart when an unrelated part of the Model changes, because the recording stops when no input has its draft key.
- To listen to `/api/events`, the application uses `liveEvents` and `liveListener` of `web/src/live/events.ts` with a Schema for the data of each event. Submodels do not open an `EventSource`. The only exception is the stream of the lines of one agent (`web/src/transcript/stream.ts`), because `/api/events` does not carry the lines.
- Write each Foldkit screen with the rules of the Brief of the move: real Schemas from `web/src/api/schemas.gen.ts`, no type cast, no `unknown` and no `any`, `Effect.tryPromise` with a `Schema.TaggedError` for each Promise that can fail (`web/src/lib/effects.ts`).

## Server parts

The server moves from Go to Bun with Effect, part by part. Two processes run: the Go program `mobius` is the host, and the Bun program `mobius-bun` serves the moved routes. Go starts the Bun program on the Unix socket `<data_dir>/bun.sock`, and it sends the requests of the moved routes to that socket after the device login check (except `/mcp/{key}`, `GET /gh-token/{key}`, `POST /ports/{key}`, and the MCP OAuth client document and callback). The proxy drops an incoming `X-Mobius-Device` header, and it sets that header to the id of the device login. Go gives the Bun program the PATH of the agent environment in `MOBIUS_AGENT_PATH`, and the interval of the Housekeeper in whole seconds in `MOBIUS_HOUSEKEEPER_SECONDS`. Go serves its internal API on the Unix socket `<data_dir>/go.sock` and gives the path to the Bun program in `MOBIUS_GO_SOCKET`. The routes `/internal/publish` (the changes `Workstreams` and `Pauses`, and a `Transcript` row with its flag `folded`), `/internal/records` (the Record line of an Owner action), `/internal/chat-message` (a message of Mobius in a chat), `/internal/role-bindings`, `/internal/tools/list`, `/internal/tools/call`, `/internal/gh-token`, `/internal/messages/{id}/deliver`, `/internal/reply-messages/add`, `/internal/reply-messages/append`, and `/internal/agents/memory`, and `/internal/sessions/{id}/ended` are for the Bun program only. The temporary go.sock routes `POST /internal/sessions/{id}/pause-session`, `/moves`, `/pause-shown` and `/auth`, and `POST /internal/pause-roles`, give the prompt loop of Bun the reads and the writes of the Go roles that the wait for a pause needs. The temporary go.sock routes `POST /internal/sessions/{id}/slot-start`, `/slot-inputs`, `/slot-wait`, `/slot-taken`, `/node`, `/copy-skills` and `/open-inputs`, give the open of Bun the reads and the writes of the Go roles that the slot wait and the start of the Harness need. The go.sock route `POST /internal/drain/changed` tells Go that Bun changed the count of the drain. Go also gives the `ui_url` of the config in `MOBIUS_UI_URL`. The Bun program serves `POST /internal/operator-mcp-servers`, `POST /internal/transcript-rows`, the session process routes (the ACP runner, below), and the MCP host internal routes (`POST /internal/ports`, `DELETE /internal/ports/{key}`, `POST /internal/mcp/keys`, `POST /internal/mcp/keys/{key}/caller`, `GET /internal/mcp/keys/{key}/listed`, `DELETE /internal/mcp/keys/{key}`), the slot routes, `POST /internal/steps`, the drain routes (`POST /internal/drain/track`, `/try-track`, `/untrack`), the session open routes (`POST /internal/sessions/add`, `/internal/sessions/{id}/wait-slot` and `/internal/sessions/{id}/open`), the session end routes (`POST /internal/sessions/{id}/end` and `/fail`) and the limit route `POST /internal/limits/state` and the kept session routes (`POST /internal/kept`, `/kept/take`, `/kept/close`, `/kept/binding`, `/kept/close-stale`, `/kept/close-all`, `/kept/expire`) on `bun.sock` for Go, and the proxy sends no public request to `/internal/`. `MOBIUS_AGENT_PATH` is also the PATH of each agent process that the Bun program starts.

| Part | Where | Process |
|---|---|---|
| Usage routes (`/api/usage`, `/api/usage/times`, `/api/usage/skills`, `/api/usage/quality`) | `server/src/Usage.ts`, `server/src/api/Usage.ts` | Bun |
| Device list and logout (`/api/devices`) | `server/src/Devices.ts`, `server/src/api/Devices.ts` | Bun |
| Voice (`/api/voice`, the two whisper-server processes) | `server/src/Voice.ts`, `server/src/voice/`, `server/src/api/Voice.ts` | Bun |
| MCP server config and MCP OAuth (`/api/organizations/{organization}/mcp-servers`, `/api/workstreams/{owner}/{name}/{number}/mcp-servers`, `/api/mcp-oauth`) | `server/src/McpServers.ts`, `server/src/McpOAuth.ts`, `server/src/GoSocket.ts`, `server/src/api/McpServers.ts` | Bun |
| MCP host of the agent sessions (`/mcp/{key}`, `GET /gh-token/{key}`, `POST /ports/{key}`, `background_state`, the bun.sock routes `POST /internal/ports`, `DELETE /internal/ports/{key}`, `POST /internal/mcp/keys`, `POST /internal/mcp/keys/{key}/caller`, `GET /internal/mcp/keys/{key}/listed`, `DELETE /internal/mcp/keys/{key}`, and the go.sock routes `POST /internal/tools/list`, `POST /internal/tools/call`, `POST /internal/gh-token`) | `server/src/McpHost.ts`, `server/src/api/McpHost.ts`, `server/src/api/McpHostHandlers.ts` | Bun |
| ACP runner of the agent sessions: the Harness process, the ACP connection, the process marks, the handling of each event of the agent (the Transcript row, the limit detect, the reply text, the autonomous turn and the usage update) before the update stream gives it, and the bun.sock session process routes `POST /internal/sessions`, `POST /internal/sessions/{id}/configure`, `DELETE /internal/sessions/{id}` and `POST /internal/sessions/{id}/move` and `GET /internal/sessions/{id}/updates` (a stream with one JSON event in each line) | `server/src/AcpRunner.ts`, `server/src/acp/`, `server/src/api/Sessions.ts` | Bun |
| Prompt loop of the agent sessions: one prompt with its retries after a hang or an incomplete stop reason, the wait for a pause of the Harness and the send again after a usage limit, the wait for an autonomous turn, the absorbed prompt, the wait for the background tasks (`POST /internal/sessions/{id}/wait-background`, here `{id}` is the id of the ACP session; it sends the prompt again each check interval while a background task runs, and it adds a note after the timeout), the stop and its resend of the cancel, the cannot_do reason, and the delivery of the chat message of the turn. The state of the turn is in `SessionTurns`. Go gives the limits and the texts in the request. The turn fields of a session are in `SessionTurns` by the session row: the new details of the Owner with their wake, the background state (set from the tool calls of the updates and from `background_state` of the MCP host), the saving mark, the subagent calls and the cannot_do reason. The goroutine of the prompt in Go calls steer, details, wait-wake and cancel while a turn sends a prompt. The bun.sock routes `POST /internal/sessions/{id}/prompt`, `/steer`, `/cancel`, `/stop`, `/delivery` and `/cannot-do` (here `{id}` is the id of the ACP session), the bun.sock routes `POST /internal/sessions/{id}/details`, `/wait-wake`, `/saving` and `/background` (here `{id}` is the session row, because the turn state exists from the add of the row, before the Harness starts, and it ends with the end of the session), and `POST /internal/sessions/{id}/wait-pause` (here `{id}` is the session row, because the Judge calls it before its agent exists) | `server/src/Session.ts`, `server/src/SessionTurns.ts`, `server/src/GoSession.ts`, `server/src/api/Sessions.ts` | Bun |
| Open of the agent sessions: the row of a session, the slot wait with the Bun slots (the network wait, the queue reasons, the start of the row, the queue step), the MCP key, the start of the Harness process, the wait for the first tools/list of Claude Code with its new starts, and the configure. Go reads its state for the open through the temporary go.sock routes `POST /internal/sessions/{id}/slot-start`, `/slot-inputs`, `/slot-wait`, `/slot-taken`, `/node`, `/copy-skills` and `/open-inputs`. Go gives the spec, the binding and the limits in the request. `SessionHolds` keeps the slot ticket, the queue time and the drain count (`tracked`, `uncounted`) of each session by its row, so the end request carries none of them. The bun.sock routes `POST /internal/sessions/add`, `POST /internal/sessions/{id}/wait-slot`, `POST /internal/sessions/{id}/count`, `POST /internal/sessions/uncounted` and `POST /internal/sessions/{id}/open` (here `{id}` is the session row). Go reads the updates of the session with `attachSession` (`internal/engine/bun_session.go`, the client of the session routes) after the open | `server/src/SessionOpen.ts`, `server/src/SessionHolds.ts`, `server/src/GoSession.ts`, `server/src/api/SessionOpen.ts`, `server/src/api/SessionOpenHandlers.ts` | Bun |
| Slots and queue of the agent sessions: the counts of the running sessions, the queue order, the pull requests with work, the bun.sock routes `POST /internal/slots/wake`, `/work/replace`, `/work/add`, `/bindings/remove`, `GET /internal/slots/work` and `/state` | `server/src/Slots.ts`, `server/src/api/Slots.ts`, `server/src/api/SlotsHandlers.ts` | Bun |
| Limit and auth pauses of the Harnesses: the table `harness_pauses`, the detect of a usage limit, the message of a pause, the sessions that wait for a pause, the public routes `GET /api/pauses` and `POST /api/pauses/{harness}/resume`, and the bun.sock routes `POST /internal/pauses/pause`, `/move`, `/notify`, `/end-auth`, `/end-due`, `/has-free-binding` | `server/src/Pauses.ts`, `server/src/pauses/Limits.ts`, `server/src/api/Pauses.ts`, `server/src/api/PausesHandlers.ts` | Bun |
| Usage records of the agent turns: the read of the tokens, the cost and the reported model of each Harness, the rows of `turn_usage`, the largest context of a session, and the bun.sock routes `POST /internal/usage/continue` and `/forget` | `server/src/TurnUsage.ts`, `server/src/usage/`, `server/src/api/TurnUsage.ts`, `server/src/api/TurnUsageHandlers.ts` | Bun |
| Harness choices: the read of the models and the effort levels of each Harness with the probe of the ACP runner (`probe` of `server/src/AcpRunner.ts`), the public route `GET /api/harnesses`, and the bun.sock routes `POST /internal/harnesses/read` (Go starts the reads at its start) and `POST /internal/harnesses/check-effort` (the effort check of the Go role changes; it starts no read) | `server/src/HarnessChoices.ts`, `server/src/api/Harnesses.ts`, `server/src/api/HarnessesHandlers.ts` | Bun |
| Skill usage: the skills of the skill repository with the uses and the copies of a period, the move of the rows of `old_skill_uses` into `skill_uses`, and the bun.sock routes `POST /internal/skills/usage` (for the Curator tool `read_skill_usage` and the weekly skill review of Go) and `POST /internal/skills/move-old-uses` (the poll calls it). Bun reads the skill folders and the skill names of the history of the skill repository through the temporary go.sock routes `POST /internal/skills/read` and `POST /internal/skills/names`, because Go fetches the repository and holds the git lock | `server/src/SkillUsage.ts`, `server/src/api/SkillUsage.ts`, `server/src/api/SkillUsageHandlers.ts` | Bun |
| Active agent list (`GET /api/agents`; it reads the open sessions and the slot state, and it calls the temporary go.sock route `POST /internal/agents/memory` for the Role max and the writing chats) | `server/src/Agents.ts`, `server/src/api/Agents.ts`, `server/src/api/AgentsHandlers.ts` | Bun |
| Hang watch of the agent turns: the hang timeout, the check with a steering request, the wait for an open tool call, the cancel, and the activity of the turn from the ACP updates and the tool calls of the MCP host. Go gives the limits and the texts of the notes in the field `watch` of the session prompt route, and the Bun program adds the note rows with the Transcript writer | `server/src/Hangs.ts`, `server/src/acp/Activity.ts`, `server/src/api/Sessions.ts` | Bun |
| Drain tracking of the agent sessions: the rows of `drain_sessions` that `track`, `tryTrack` and `untrack` write, and the flags in the table `drain_state`, and the ids of the `untrack` requests in `drain_untracks`, so a repeated request ends no second count. Go writes the flags and reads both tables. The bun.sock routes `POST /internal/drain/track`, `/try-track` and `/untrack` | `server/src/Drain.ts`, `server/src/api/Drain.ts`, `server/src/api/DrainHandlers.ts` | Bun |
| End and release of the agent sessions: the usage end, the scratch directory removal, the row end of `sessions`, the release of the slot and of the count in the drain. The bun.sock routes `POST /internal/sessions/{id}/end` and `/fail`. Go closes the Harness first, and it gives the `keep` flag. The Bun program reads the slot ticket and the drain counts from `SessionHolds`. The Bun program calls the go.sock hook `POST /internal/sessions/{id}/ended`, and Go publishes the Node, runs the keep step and starts the Curator | `server/src/SessionEnd.ts`, `server/src/SessionHolds.ts`, `server/src/api/SessionEnd.ts`, `server/src/api/SessionEndHandlers.ts` | Bun |
| Kept agent sessions: the open Harness process of a done Implementer round that a later round of the task continues, its keep time of 60 minutes and its expiry, the table `kept_sessions` (the task, the row, the ACP session id and the end of the keep time; Bun writes it and clears it at its start, and Go reads it for `keptUntil` of a Node), and the bun.sock routes `POST /internal/kept`, `/internal/kept/take`, `/internal/kept/close`, `/internal/kept/binding`, `/internal/kept/close-stale`, `/internal/kept/close-all` and `/internal/kept/expire`. Go gives its clock in `now`, and the text of the round (`keptState` of `internal/engine/kept_client.go`) that Bun stores and gives back at take. Go keeps only the update reader of each kept session (`keptReaders`). The Go callers are `keepImplementer`, the start of a round, the task ends, `applyRoles`, the poll and the upgrade | `server/src/KeptSessions.ts`, `server/src/api/Kept.ts`, `server/src/api/KeptHandlers.ts` | Bun |
| Steps of the agent sessions: the rows of `step_times` and the bun.sock route `POST /internal/steps` | `server/src/Steps.ts`, `server/src/api/Steps.ts`, `server/src/api/StepsHandlers.ts` | Bun |
| Limit and subscription detect of the agent turns: the limit state of each session (`limited`, `limitText`, `subscription`, the reset hint), read from the merged chunk text and the `_claude/rateLimit` data of each update. The update event carries `limited`. The temporary bun.sock route `POST /internal/limits/state` stays for `subscription` of `internal/engine/agents.go` until #2541 | `server/src/SessionLimits.ts`, `server/src/api/SessionLimits.ts`, `server/src/api/SessionLimitsHandlers.ts` | Bun |
| Reply text and chat message of the agent sessions: the reply text of the turn after its last tool call, the chat message that it grows, and the author of that message. The Bun program adds the chat message and appends to it through the temporary go.sock routes `POST /internal/reply-messages/add` and `/append`, and it gives the message of the turn its delivery time through `POST /internal/messages/{id}/deliver`. Go sets and reads the state through the temporary bun.sock routes `POST /internal/replies/author` and `/state`. The Go callers are `addAgent` (author), the reply read of `internal/engine/agents.go` and the chat check of `internal/engine/pauses.go`, until #2565 | `server/src/SessionReplies.ts`, `server/src/api/SessionReplies.ts`, `server/src/api/SessionRepliesHandlers.ts` | Bun |
| Skill use record of the agent sessions: the `skill_uses` row of the first update of a tool call that uses a skill (the skill tool, a read of a `SKILL.md` in the skill folder of the session, or a shell command that names it), for each Harness. The source is `mobius` when `session_skills` has the skill of the session row, and `harness` if not. The ACP runner calls it for each update after the Transcript row write. Go copies the skills and writes the `session_skills` rows until P7 | `server/src/SessionSkills.ts`, `server/src/acp/SkillUse.ts` | Bun |
| Transcript row write of the agent sessions: the chunk merge, the trim of the stored updates, the rows of the ACP updates, and the bun.sock route `POST /internal/transcript-rows` for the prompt, error, check and note rows of Go. The Bun program sends each new or changed row to Go through `/internal/publish`, and the limit detect of Bun reads the text of the merged chunk, and the updates stream gives its result in the field `limited` | `server/src/TranscriptWriter.ts`, `server/src/api/TranscriptRows.ts`, `server/src/api/TranscriptRowsHandlers.ts` | Bun |
| Transcript read (`GET /api/agents/{id}/transcript`) | `server/src/Transcript.ts`, `server/src/transcript/Line.ts`, `server/src/api/Agents.ts` | Bun |
| GitHub client of the Bun server (Apps, installation tokens, repository list, ETag cache) | `server/src/GitHub.ts` | Bun |
| Housekeeper: the removal of the directories that nothing owns, the delete of the branches of merged pull requests | `server/src/Housekeeper.ts` | Bun |
| Housekeeper: `freeDisk`, the prune of the worktrees, the old outgoing and incoming changes, the missing Workstreams | `internal/engine` | Go |
| HTTP host, device login check (`POST /api/login`, `guard`), proxy to Bun | `internal/api`, `internal/auth`, `cmd/mobius` | Go |
| Transcript live stream (`GET /api/agents/{id}/transcript/events`), the formatter of a line for `publishRow` | `internal/api`, `internal/engine` | Go |
| Each other API route | `internal/api` | Go |
| Engine (poll, tasks, agents, roles, chat, Inbox, role tools) | `internal/engine` | Go |
| GitHub client, runner (the session client of the routes above, the gh mode, the check, the fetch, and a copy of the ACP client for `CheckAccess` and `mobius init`) | `internal/github`, `internal/runner` | Go |
| Store, migrations, config, setup | `internal/store`, `internal/config`, `internal/setup` | Go |

- A task issue of another Workstream names the owner process of the code that it changes.
- A part moves in one pull request that adds the Bun code and removes the Go code. No rule exists in two copies. A client or a pure helper is no rule.
- A part moves with its tests. The tests move to TypeScript, and the fake area that they need moves to the TypeScript test kit (`server/test/`) in the same pull request. The Go tests keep the Go fakes for the parts that stay in Go.
- Each moved route has an Effect `HttpApi` definition in `server/src/api/` that the server and the web client share. The definition imports no server code, because `web` imports it (`server/api`, `server/api/usage`, `server/api/devices`, `server/api/voice`, `server/api/agents`, `server/api/mcp-servers`, `server/api/pauses`, `server/api/harnesses`). The internal session routes are for Go only, so no web client imports them. The web client calls the route with `HttpApiClient`.
- Only Go runs the migrations until the host swap. The Bun program opens `mobius.db` and does not take `mobius.lock`.

## Effect rules of the server

These rules come from the agent guide of the pinned `effect` version (`server/node_modules/effect/AGENTS.md`) and its examples in `server/node_modules/effect/ai-docs/src/`. They apply to each file of `server/`. The Reviewer checks each rule.

The modules are in `server/node_modules/effect/dist/http-api`, `dist/http`, `dist/sql` and `dist/process`, and no `unstable` folder exists. Read only the copy of Effect and `@effect/*` in `server/node_modules` of your worktree.

1. Before you write Effect code, read `server/node_modules/effect/AGENTS.md` completely. For each area that the task touches, read its linked example: services and layers, resources, SQL, `HttpApi`, child processes, schedules and tests.
2. Keep the type rules of #1425: no type cast (`as T`), no non-null assertion (`!`), no `any`, no `Schema.Unknown` or `Schema.Any`, and no declared `unknown` except the input of a Schema decode. Decode each value with no type with a Schema, not with a check by hand.
3. Write each part as a `Context.Service` with the id `mobius/server/<path>/<Name>` and a static `layer`. Give each dependency through a Layer. Do not keep state in a module variable.
4. `server/src/main.ts` builds one application Layer and runs it with `BunRuntime.runMain` and `Layer.launch`. Call `Effect.runPromise` or `Effect.runSync` only at the edge to code that is not Effect, for example a callback of a library.
5. Write each reusable function that gives an Effect with `Effect.fn("Service.method")`, and inline code with `Effect.gen`. Do not write a function that only wraps `Effect.gen`. Give the extra combinators of `Effect.fn` as its arguments, not with `.pipe`.
6. Give each failure its own `Schema.TaggedError` class, and handle it with `Effect.catchTag` or `Effect.catchTags`. Do not throw. A defect is only for a bug.
7. Wrap each Promise call of a library that can fail (for example Octokit or the ACP SDK) with `Effect.tryPromise` and a `Schema.TaggedError`. Make each other HTTP call of Mobius code with `HttpClient`.
8. Read each environment name with the `Config` module. Do not read `process.env` or `Bun.env`.
9. Open each resource (the database, the socket server, a child process, a file watch) in a `Scope`, with `Effect.acquireRelease` or a scoped Layer. Run a background job as `Layer.effectDiscard` with `Effect.forkScoped`, and repeat it with a `Schedule`.
10. Start each child process with `ChildProcess` and `ChildProcessSpawner` of `effect/process`, with `BunChildProcessSpawner`. Do not call `Bun.spawn`.
11. Read the time with `Clock` and `DateTime`, and give each length of time as a `Duration`. Do not use `Date`, `Date.now`, `setTimeout` or `setInterval`.
12. Write each query with `effect/sql` and `SqlSchema` with Schema rows, and each transaction with `sql.withTransaction`.
13. Serve each route through `HttpApi`. Test a handler that needs no socket with `HttpApiTest`.
14. Log with `Effect.logInfo`, `Effect.logWarning` and `Effect.logError`, with annotations. Do not use `console`.
15. Use the `Predicate` module for a type guard. Do not write your own guard.
16. Write each test with `@effect/vitest`: `it.effect` for a test of an Effect, `it.layer` for a Layer that many tests share, and `TestClock` for each wait, with no real sleep. vitest runs the tests on the Bun runtime (`bunx --bun vitest run`). Do not use `bun test`.
17. Fix each finding of the Effect diagnostics (`effect-language-service diagnostics` or `effect-tsgo diagnostics`) in the code. Do not disable a diagnostic, and do not lower its severity. The only exception: the tsconfig of `server` and the `tsconfig.app.json` of `web` set `unstableApiUsage` to off. Rules 10, 12 and 13 require the modules `effect/process`, `effect/sql` and `effect/http`, and `web` calls the moved routes with `HttpApiClient` of `effect/http-api` (Decisions 19 and 20).

## Migrations

`internal/store/migrations/` holds the migrations. Do not change a migration file after it merges. To change the schema, add a new file in the same format. A migration file is plain SQL with only an up step. Its only goose annotation is an optional first line `-- +goose NO TRANSACTION`. Do not write a down step. A store test that needs the state before a migration opens the database with `openBefore` in `internal/store/store_test.go`.

## Tests

- Use the fakes of `internal/testkit` for GitHub and for the agents. To add an endpoint to the fake GitHub, add its route in `routes`, its handler next to the handlers of the same area, and its state as a field of `FakeGitHub`.
- A test package that installs a fake Harness (`testkit.InstallFakeHarness` or `testkit.InstallFakeAgent`) calls `testkit.Main(m)` from its `TestMain`.
- The gh of the agent environment is a link to the test binary. Thus a test package whose agents run gh calls `runner.GH` from its `TestMain` when the program name is gh, as `internal/engine` does.
- A test of `internal/engine` calls `t.Parallel()` as its first line. A test stays serial in two cases: it changes a package variable or the environment (for example with `t.Setenv`), or it needs an action to finish before a short timer fires (for example a restart delay, a quiet period or an idle timeout). A short timer that only delays an action is safe in parallel. A serial test with a comment "Serial:" has a known hazard: keep it serial. Go runs the serial tests first, so they never run at the same time as a parallel test.
- Before a push, run these checks for each kind of change.

  | Change | Checks |
  |---|---|
  | `*.go` in package `P` | `go test ./P -run <names>`. Do not run the full `internal/engine` package. |
  | An MCP tool of a role | Run the tool list tests. The command is below the table. |
  | `internal/store/migrations/`, `internal/store/queries.sql` | `make generate`, then `go test ./internal/store`. Search the store tests for a fixed migration version. |
  | `internal/api/` | `make generate`. Commit `api/openapi.json`, `web/src/api/api.gen.ts` and `web/src/api/schemas.gen.ts`. |
  | `web/src/` | In `web`, `bun run e2e e2e/<changed>.spec.ts e2e/screenshots.spec.ts`. Then read the `-desktop` and `-phone` image of each changed screen in `web/screenshots`. |
  | A new test | It must fail on the base commit and pass on the commit of the change. |
  | Each change | `make fmt` before each commit. Mobius runs `.mobius/check` after each turn. |

  The command of the tool list tests: `go test ./internal/engine -run 'TestTheLeadGetsTheMobiusURLAndOnlyTheLeadTools|TestEachRoleGetsOnlyItsOwnTools'`

  Follow these steps for the row "A new test":

  1. Commit the fix and the new tests first.
  2. Take as `<base>` the commit before the fix: `$(git merge-base HEAD origin/main)` in the first round, and `origin/$(git branch --show-current)` in a fix round. In a fix round, the branch base also removes the changes of the earlier rounds, and the test can then fail for another cause.
  3. Run `git diff <base> HEAD -- <files> | git apply -R`, where `<files>` are the source files of the fix with no `_test.go` file. Then run only the new tests with `-run`. Then restore with `git checkout HEAD -- <files>`, and check that `git status --short` shows no file of `<files>`.
  4. Do not use `git checkout <base> -- <files>` for this step, because it keeps each new file of the fix. Do not use `git stash`, because all worktrees share one stash.
  5. A compile error of the new test on the base also counts as a failure.

- For a small package, `go test ./<package>` is also correct. Do not run `go test ./...` on the machine of Mobius. Do not run a measurement run (for example `go test -json ./internal/engine`). Do not write a loop that waits for a low load and then starts such a run. Take measurements from the CI logs.
- Run the tests of a change one time. Run them again only after a code change. The tests use the CPU of the machine of the Owner, so each extra run makes the local checks of other tasks slow or gives them a timeout.
- Do not run a test or a command in a loop to check a behavior. If one run does not prove the behavior, write a test that proves it, or write the doubt in the result.
- Do not run load tests or stress tests. Do not use `-count` with a value above 1, a `-race` loop, a shell loop, a `-cpu` list, parallel `go test` processes or a load program. CI finds a flaky test. Find its cause from the CI logs and the code. Do not ask for such a run in an issue body or a Done list.
- If a test fails one time and passes in the next run, write its name in the result. Do not run it more times.
- Do not start a background process that stays after the command (for example `yes >/dev/null &`). Each Bash call has a new shell, so a later `kill` cannot find the process.
- Parallel sessions on the machine of Mobius share `/tmp`. Make a temporary file or directory with `mktemp`. Do not use a fixed name such as `/tmp/e2e.out`.
- Do not put a command with a pipe `|` in a Markdown table cell. The escape `\|` stays in a copied command, and `go test -run 'A\|B'` matches no test. Put the command below the table.
- Wait for a condition with `testkit.WaitFor`. Do not sleep for a fixed time. Before a test changes an issue, wait for the first poll of its repository (`WaitForFirstPoll`).
- A test server runs only fake agents: it takes no directory with a Harness command from the PATH of the test. It also starts the Bun program that runs the agent processes: the file in `MOBIUS_BUN`, or else `bun run server/src/main.ts`. The Bun tests of the runner use the fake agent `server/test/fakeAgent.ts`. To check that something does not happen, wait for more polls (`waitForPolls` in `internal/engine`).
- Reach the start state and each change that the Done list names through the engine and the fake GitHub. Do not set them with SQL, because a test that sets the result with SQL passes also when the engine path is wrong. When a test must insert a row with SQL, give the row each field and each fake GitHub item of the cause of its state, and give a `lead_events` row the kind and the payload that the engine writes. For a held Lead event, let the fake agent call `hold_event` (the script entry `holdEvent` in `internal/engine/lead_chat_test.go`).
- The Playwright tests in `web/e2e` test the UI. The command `bun run e2e` builds the UI and `bin/mobius-bun`, and it sets `MOBIUS_BUN` to that file. `TestServer` starts the Bun program with `testserver.StartWith`. Playwright starts `TestServer` of `web/e2e` with a fake GitHub, on a free port or on the port in `MOBIUS_E2E_PORT`. The tests write a desktop and a phone screenshot of each screen to `web/screenshots`.
- With no `MOBIUS_E2E_GROUP`, `bun run e2e` starts four servers. With `MOBIUS_E2E_GROUP` set to `screenshots`, `a`, `b` or `c`, it runs only the projects of that group and starts only the server of that group. The project `screenshots` uses the server that has no GitHub Apps, because that test creates the Apps in the UI. Each group `a`, `b` and `c` has its own server. It runs with `MOBIUS_E2E_APPS=1`, so it has both Apps from its start, on a free port or on the port in `MOBIUS_E2E_PORT_A`, `MOBIUS_E2E_PORT_B` or `MOBIUS_E2E_PORT_C`. Playwright waits for `GET /e2e/ready` of each of these servers, which answers 200 only after the full fixture exists. Two groups do not share a server, because a spec changes the global state of its server (the Start switch, the role limits, the Lead sessions that wait).
- The projects form four groups: `screenshots`, `a`, `b` and `c`. `web/playwright.config.ts` gives the group of each spec. Each group runs alone: `MOBIUS_E2E_GROUP=<group> bun run e2e`. A link between two groups is not allowed, and the group of a spec gives its server.
- Put a new spec in one group. It must not need data that another group or the test `screenshots` changes. A link (`dependencies`) between two projects of one group has a comment with its data order.
- Each server of a group starts with a drain, as the server of `screenshots` does, so the poll starts no task and the Leads do not run. A spec that needs a running task or Lead calls `cancelDrain` of `web/e2e/upgrade.ts` after its login.
- Before the first run of the Playwright tests, install the browser: `bunx --bun playwright install chromium`.
- When a job `e2e (<group>)` fails, CI uploads `web/test-results` as the artifact `test-results-<group>`. It has a `trace.zip` file for each failed test. To open the file, run `bunx --bun playwright show-trace <file>`.
- Each run must give the same screenshots, so a pull request with no UI change shows no changed screen. `TestServer` gives a fixed time to each time that the UI shows (`fixTimes`). Before each screenshot, `web/e2e/screenshots.spec.ts` waits for the data that the page loads (`frame` and `ready`). When the UI shows a new time or new data, add it there.
- `TestServer` of `web/e2e` has fixtures with fixed past dates, so a new step that compares a stored time with `e.timeNow()` also acts on them. Fix the time with `SetClock`, as `web/e2e/server_test.go` does.
- A fake program of a test (for example the `gh` of the agent environment) is a shell script that runs the system program by its full path, as `stubGH` in `internal/engine/lead_writes_test.go` does. Do not make it a link to the system program. The coreutils of the CI runner are multi-call binaries that refuse to run under another name. To change a fake program, write a new file and move it with `mv`, because a write in place can fail with `ETXTBSY`.
- A test does not read the real network or a port of the running Mobius (whisper-server on `6365` and `6366`). When a change adds a call to an external service, give each test that reaches the call a fake server or a free address (`testkit.FreeAddress` in Go tests, the Bun tests of voice use a free address). This includes the existing tests of the package and `TestServer` of `web/e2e`.
- Before an e2e test types into the chat composer, wait for `toBeEditable()`. The composer (`web/src/chat/composer.ts`) is read-only until it loads the draft (`draftLoaded`).

## Before a push

Before the first run of `make fmt`, install golangci-lint. Use the golangci-lint version of the `version` input of `golangci-lint-action` in `.github/workflows/ci.yml`:

```
curl -sSfL https://golangci-lint.run/install.sh | sh -s -- -b $(go env GOPATH)/bin v2.15.0
```

- Mobius takes the end of a turn as the end of the work. Before the local check, Mobius waits for the background tasks of the session. Then it pushes only the commits.
- Commit all work before the turn ends. Wait for the result of each test run in the same turn.
- Mobius runs `.mobius/init` one time in a new worktree of an Implementer, before the first prompt. It runs the file in the same way as `.mobius/check`, with the time limit `check_timeout`. The other roles do not run it. When it fails, the first prompt starts with the section "Setup failed". Then do the setup yourself before you run tests or lint.
- Give each long command (`bun run e2e`, a Go test of `internal/engine`) the Bash `timeout` 600000. With the default limit, the Bash tool moves the command to the background.
- A script or a command of an agent session that needs a free port of the machine gets it from `mobius-port` (`mobius-port 3` gives three ports). Mobius reserves each port for the script or the agent session, until it ends. `mobius-port` fails outside Mobius, so a Go test keeps `testkit.FreeAddress`.
- Mobius runs git with `core.hooksPath=/dev/null` (`internal/runner/git.go`), so a git hook never runs for agent work. Do not put a check or a format step in a git hook.

## Commands

- `bun run format` in `web` formats the frontend files with `bun fmt`. `bun run format:check` fails on an unformatted file.
- `bun run test` in `web` runs the `bun test` tests of the Foldkit code: the Story tests of each `update` and the tests of the Markdown view. The script uses `--isolate`, so a `mock.module` of one test file does not reach another file. A test file that mocks a module that its subject loads (`mock.module`) loads the subject with `await import` after the mock.
- `bun test` has no `vi.stubGlobal`. A test that changes a global uses `stubGlobal` and `unstubAllGlobals` of `web/src/testing/globals.ts`.
- `bun run test` in `server` runs the Vitest tests with `@effect/vitest`. `bun run lint` runs Oxlint and the Effect diagnostics. `bun run format` formats the files with `bun fmt`. Do not use `bun test` in `server`.
- `make generate` writes the sqlc code, the spec and the TypeScript client.
- `make fmt` formats the Go code with golangci-lint, and the frontend files and the server files with `bun fmt`.
