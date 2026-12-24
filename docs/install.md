# Install Mobius

This document takes you from a clean host to a Mobius server that is connected to GitHub. Mobius runs on an Apple silicon Mac, or on a Linux x86_64 server. Mobius is one program, and the web UI is in the program.

If the Rust version of Mobius (Mobius-Toolkit/Mobius-rust) runs on the host now, read [step 10](#10-switch-from-the-rust-version) first.

## 1. Prerequisites

Install these programs:

- `git`
- `curl`
- `tar`
- `gh`, the GitHub CLI
- Node 22 or later, for the Claude Code adapter
- `whisper-server`, for voice input

To install `whisper-server` on macOS, run this command:

```sh
brew install whisper-cpp
```

Mobius starts two `whisper-server` processes and keeps them running. At its first start, Mobius downloads the speech model `ggml-large-v3-turbo.bin` (about 1.5 GB) and the draft model `ggml-small.bin` (about 470 MB) to `whisper/` in the data directory. The draft model gives the live text while you speak. The large model gives the final text after you stop. Until the download ends, voice input gives the message "The speech model is still downloading".

## 2. Install Mobius

1. Download the release archive for your host. The archive has two files: the program `mobius` and the program `mobius-bun`. Mobius starts `mobius-bun` and keeps it running. Both files must stay in the same directory.

   On an Apple silicon Mac:

   ```sh
   rm -rf ~/.mobius/app && mkdir -p ~/.mobius/app
   curl -fsSL https://github.com/Mobius-Toolkit/Mobius/releases/latest/download/mobius-aarch64-apple-darwin.tar.gz \
     | tar -xz -C ~/.mobius/app
   ```

   On Linux x86_64:

   ```sh
   rm -rf ~/.mobius/app && mkdir -p ~/.mobius/app
   curl -fsSL https://github.com/Mobius-Toolkit/Mobius/releases/latest/download/mobius-x86_64-unknown-linux-gnu.tar.gz \
     | tar -xz -C ~/.mobius/app
   ```

2. Add `~/.mobius/app` to `PATH` in your shell profile:

   ```sh
   export PATH="$HOME/.mobius/app:$PATH"
   ```

3. Make sure that the program starts:

   ```sh
   mobius --help
   ```

Use `curl`, not a browser. macOS blocks an unsigned program that a browser downloads. `curl` does not mark the file.

An upgrade replaces both programs in their directory. Thus, your OS user must have write access to that directory.

## 3. Install and log in to the Harnesses

Read this caution about the Harness terms. This is not legal advice.

- Claude Code: the Agent SDK documentation says: "Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK." Mobius offers no login. It runs the unmodified adapter on your own account, only for you.
- Antigravity: the FAQ says: "Using third party software, tools, or services to access Antigravity is a violation of our Terms of Service, and severely degrades the experience for legitimate product users."
- You decide on the risk. You can bind a Role to a different Harness.

Install each Harness that you want to use, as your own OS user. Mobius needs only the Harnesses that your config uses.

### Claude Code

1. Install Node 22 or later.
2. Install the adapter. The adapter includes its own Claude Code program.

   ```sh
   npm install -g @agentclientprotocol/claude-agent-acp
   ```

3. Install the `claude` CLI, and log in with `claude`. On a headless server, open the link on another device, and paste the code that the browser shows.

Do not use `claude setup-token` with `CLAUDE_CODE_OAUTH_TOKEN`. The token is then in the environment of Mobius.

The Lead and the Coordinator on Claude Code use your Chrome through Claude in Chrome. To give them this tool, do these steps:

1. Install Google Chrome.
2. Install the Claude in Chrome extension.
3. Log in to the extension with the same Claude account as Claude Code.

Chrome must run when the Lead or the Coordinator uses the browser tools. A session also starts with no Chrome. Then a browser tool gives an error, and the agent continues with no browser.

### Devin

1. Install Devin:

   ```sh
   curl -fsSL https://cli.devin.ai/install.sh | bash
   ```

2. Log in:

   ```sh
   devin auth login
   ```

   On a headless server, add `--force-manual-token-flow`, and paste the token.

Mobius records the input, output and cache read tokens of each Devin turn from the `_meta` of `usage_update`, records no cost, and the tested version is 3000.11.92.

### DeepSeek Harness (dsh)

Mobius starts dsh with `dsh --profile acp`. The tested version is 0.2.1-rc.5.

Mobius starts dsh with `DSH_PERMISSION_MODE=danger-full-access`. Thus a dsh session has no sandbox, and it has the same file access as a Claude Code session. Git writes in the folders of the bare clone, and `go test` writes in the Go build cache, outside the worktree. A sandboxed dsh session cannot write there.

1. Install dsh:

   ```sh
   npm install -g @deepseek-ai/dsh@0.2.1-rc.5
   ```

2. Give dsh access to a model route. The route of the model value selects the access. dsh has two routes:

   - `deepseek-account`: sign in to your DeepSeek account.
     1. Run `dsh --profile web`. dsh prints a URL and opens it in the browser.
     2. Open Settings, then Account, and sign in. The browser opens the DeepSeek sign-in page.
     3. On a headless server, run `dsh --profile web --no-open` and forward the port 3080 to your computer with SSH. Open the URL with the host `localhost`. The sign-in works only on a loopback address.
   - `deepseek-official`: give dsh a DeepSeek API key. Do one of these steps:
     - Write `DEEPSEEK_API_KEY=<key>` in `~/.dsh/.env`.
     - Store the key on the Models page of the dsh web UI.

   dsh keeps the sign-in and the key in its own files in `~/.dsh`. Mobius gives dsh no key.

3. Bind a Role to dsh. The `model` is the route and the model name of dsh, with a `/` between them:

   ```toml
   researcher = { harness = "dsh", model = "deepseek-account/deepseek-v4-pro", effort = "high" }
   ```

   `mobius init` offers the values of dsh. The effort is `off`, `low`, `high` or `max`.

A model of a route with no access passes the start of the session, and it fails at the first prompt. Check each route with one prompt before you use it.

dsh sends no tokens and no cost through ACP. Mobius reads the tokens of each dsh turn from the dsh session log. The log is in `<DSH_HOME>/sessions`, with the default home `~/.dsh`. Mobius records no cost for dsh. The reader counts only the log of the ACP session itself. A log that Mobius cannot read, or a turn with no new model call, gives a usage row with no tokens.

### Codex

Mobius starts Codex through the ACP adapter `codex-acp` of the npm package `@agentclientprotocol/codex-acp`. The adapter brings its own Codex. The tested versions are 2.6.0 of the adapter and 0.166.0 of Codex.

Mobius starts each Codex session in the mode `agent-full-access`. Thus a Codex session has no sandbox, and it has the same file access as a Claude Code session. Git writes in the folders of the bare clone, and `go test` writes in the Go build cache, outside the worktree. A sandboxed Codex session cannot write there.

1. Install the adapter:

   ```sh
   npm install -g @agentclientprotocol/codex-acp@2.6.0
   ```

2. Give Codex access. Do one of these steps:

   - Use a ChatGPT sign-in. Run `npx @openai/codex login`. Codex prints a URL and opens it in the browser. On a headless server, run `npx @openai/codex login --device-auth`. Codex prints a URL and a code. Open the URL on another device, and enter the code.
   - Use an API key. Run `printenv OPENAI_API_KEY | npx @openai/codex login --with-api-key`.

   Codex keeps the sign-in and the key in `~/.codex`. Mobius gives Codex no key. Mobius starts the adapter with `NO_BROWSER=1`, so a session with no access fails and does not open a browser.

3. Bind a Role to Codex:

   ```toml
   researcher = { harness = "codex", model = "gpt-5.6-terra", effort = "high" }
   ```

   `mobius init` offers the models and the effort levels that Codex gives.

Mobius records the input, output, cache read and cache write tokens and the reported model of each Codex turn. Codex gives no cost, so Mobius records no cost for Codex.

### Antigravity

1. Download the `agy_acp_server` zip for your host from the [`antigravity-acp` entry of the ACP registry](https://github.com/agentclientprotocol/registry/tree/main/registry/antigravity-acp).
2. Put both files of the zip on `PATH`: the server as `agy_acp_server`, and `localharness_external` with its own name.
3. Log in with `mobius init` (step 4). `agy_acp_server` has no login command.

Antigravity sends no tokens and no cost through ACP. Mobius reads the tokens and the model of each turn from `~/.gemini/antigravity-acp/conversations/<ACP session id>.db`. Mobius records no cost and no cache write tokens for Antigravity. The tested version is 1.4.1.

When Antigravity is not logged in, `mobius init` starts its Google login. Antigravity writes a link to the terminal and opens a browser. Log in within 300 seconds. If the login fails, Antigravity also removes its old login.

On a headless server, the browser cannot reach the server. Nobody tested these methods:

- After the login on another device, the browser opens an address such as `http://127.0.0.1:<port>/...`, and the page fails. Copy the full address. On the server, run `curl '<address>'` before the 300 seconds end.
- Log in on a Linux machine with a browser, then copy `~/.gemini/antigravity-acp/` to the server. A copy from macOS does not work, because macOS keeps the token in the Keychain.

### Access check

Mobius checks each Role at the start of the server and at each save of a Role on the Roles page. For each Harness, model and effort level, Mobius starts the Harness and sets the model and the effort. Then it sends one short prompt. The prompt proves the access, because some Harnesses start a model with no access and fail only at the first prompt.

Roles with the same Harness, model and effort level share one check. A check does not change the sessions list, the transcripts or the usage data.

If a check fails at the start of the server:

- Mobius keeps running.
- Mobius holds each new session of the Roles that use this Harness, model and effort level. A session that already runs continues.
- The Inbox shows the item "Access check failed" with the error text of the Harness.
- Mobius checks the failed Roles again each hour. When a check passes, the held sessions start and the item goes away.

If a check fails at a save of a Role, Mobius refuses the save and shows the error text of the Harness. A change of only the maximum number of sessions needs no check.

When the program of a Harness is not on the `PATH`, the check fails with the reason `<program> is not on PATH`.

### Skill directories

Each agent loads your own skills from the user skill directory of its Harness:

| Harness | Skill directory |
| --- | --- |
| Claude Code | `~/.claude/skills/` |
| Antigravity | `~/.gemini/config/skills/` |
| Devin | `~/.agents/skills/` or `~/.config/devin/skills/` |
| dsh | `~/.agents/skills/` or `~/.dsh/skills/` |
| Codex | `~/.agents/skills/` |

Mobius also gives each agent the skills of your organization. Put them in the repository `<organization>/mobius-skills`. The name is fixed. Install the Mobius App on this repository. Mobius treats it as each other repository, so a change of a skill uses a task issue, a pull request and your approval.

A skill is a top-level folder of the default branch with a `SKILL.md` file and optional other files. At the start of each session, Mobius copies the skills of the default branch into the skill folder of the Harness in the working directory of the session:

| Harness | Skill folder |
| --- | --- |
| Claude Code | `.claude/skills/` |
| Antigravity | `.agents/skills/` |
| Devin | `.agents/skills/` |
| dsh | `.agents/skills/` |
| Codex | `.agents/skills/` |

A change of a skill reaches the agents only after it merges into the default branch. A skill on another branch never reaches a session. Mobius does not change your own skill directories.

If a worktree already has a skill folder with the same name, Mobius does not copy that skill. Git status ignores the copied skills. It also keeps the rules of your default user ignore file of git.

## 4. `mobius init`

Run:

```sh
mobius init
```

`mobius init` writes the config file:

1. It asks for the access password two times. The password must have 8 characters or more.
2. It asks for the GitHub logins of the trusted users.
3. It starts each Harness on `PATH`, and reads its models and efforts. When Antigravity is not logged in, it starts the Antigravity login of step 3 first. It writes one line for each Harness that is not on `PATH` or that fails, and skips that Harness. All Harnesses together must give 1 model or more.
4. For each Role, it asks for the Harness and the model. It asks for the effort only when the Harness gives effort levels for that model. Enter selects the value in brackets.
5. It writes `~/.mobius/config.toml`. When you set `MOBIUS_CONFIG`, it writes to that path.

Use an access password that you use nowhere else.

`mobius init` writes only a new file. If the file exists, `mobius init` stops.

## 5. The config file

The config file is a TOML file. Mobius reads it one time when it starts, so you must restart Mobius after each change. Mobius does not start when the file has an unknown key or an incorrect value.

`mobius init` writes these keys:

- `access_password`: the password of the web UI.
- `trusted_users`: the GitHub logins of the users that the agents act for.
- `roles`: the `harness`, the `model` and the `effort` of each Role (`lead`, `coordinator`, `triager`, `implementer`, `researcher`, `reviewer`, `judge`, `curator` and `diagnoser`). A Role with no `effort` uses the default effort of its Harness. `mobius init` does not ask for the Role `operator`. See the key `roles.operator` below.

You can add these keys:

| Key | Default | Value |
| --- | --- | --- |
| `trusted_bots` | `[]` | The GitHub logins of bots that Mobius trusts, as it trusts the trusted users |
| `data_dir` | `~/.mobius` | The directory of `mobius.db`, of the log file and of the work directories of the agents |
| `ui_url` | `""` | The public address of the web UI, for example `"https://mobius.example.com"`. Mobius adds a link to the Lead chat of the Workstream to each pull request and each task issue that it creates. With no `ui_url`, Mobius adds no link, so a public repository does not show the address |
| `max_checks` | `1` | The maximum number of local checks that run at the same time |
| `max_fix_rounds` | `10` | The maximum number of fix rounds of a task |
| `max_check_attempts` | `3` | The maximum number of failed local checks in one Implementer round |
| `max_worker_restarts` | `3` | The maximum number of restarts of a failed Worker. After the last restart, the task goes to a human |
| `check_timeout` | `"15m"` | The time limit of one local check |
| `review_quiet_period` | `"10m"` | The Judge starts when the reviews of a pull request have no change for this time |
| `stale_pr_age` | `"168h"` | A pull request with a conflict that is older than this time gets no conflict round |
| `lead_idle_timeout` | `"50m"` | A Lead session with no new message or event ends after this time |
| `lead_warm_timeout` | `"55m"` | A Workstream Lead session stays open this long after its save turn, and then ends with no second save turn |
| `lead_warm_limit` | `"8h"` | While a task of the Workstream is active, the warm wait of a Lead session runs a ping turn each `lead_warm_timeout`. The session ends this long after its save turn |
| `poll_interval` | `"30s"` | The time between two polls of GitHub |
| `housekeeper_interval` | `"1h"` | The time between two runs of the Housekeeper |

Mobius writes each log line to the standard error and to the file `<data_dir>/logs/mobius.log`, so `~/.mobius/logs/mobius.log` by default. When the file reaches 10 MB, Mobius starts a new file and keeps 14 old files. The oldest old file goes away. The log files use at most 150 MB.

The table `organizations` has one entry for each GitHub organization. The key `issue_repository` of an entry is the repository (`owner/name`) that holds the Workstream issues of the organization. Its owner must be the organization. The Coordinator creates and finds the Workstreams there. Each task issue stays in the repository of its code. The key is necessary when the Mobius App has more than one repository in the organization. For example:

```toml
[organizations.Mobius-Toolkit]
issue_repository = "Mobius-Toolkit/Mobius"
```

A duration is a text with a number and a unit for each part: `s`, `m` or `h`. For example, `"90s"`, `"1h30m"` or `"168h"`. Mobius does not accept a day unit or a space.

The Diagnoser reads the full log of each failed CI job of a pull request before the fix round. It gives the reason of the failure to the fix round. It has the same keys as each other Role.

The Operator does work outside code for one Workstream, for example in an external system, when the Lead starts it. The key `roles.operator` is optional. With no `harness`, no `model` and no `effort`, the Operator uses `claude-code`, the model `opus` and the effort `medium`. When you give one of these keys, give the `harness` and the `model`, as for each other Role. An old `config.toml` with no `roles.operator` loads with no change.

Each Role can also have these keys:

- `max`: the maximum number of agents of the Role that run at the same time. The default is 8 for the Lead, 4 for the Coordinator, 12 for the Triager, and 2 for each other Role.
- `context`: the largest context of a session of the Role, in tokens, from 100000 to 1000000. The Harness compacts the context before it reaches this value. Only `claude-code` has a context limit. No value means the default of the Harness.

### Scripts of a repository

A repository can have two executable files in the folder `.mobius`. Mobius runs a file in the worktree of the task, in the agent environment with the Harness commands on the `PATH`. A file has the time limit `check_timeout`. A script passes when it ends with the exit code 0.

- `.mobius/check` is the local check. Mobius runs it after each turn of an Implementer, and it sends a failed check back to the Implementer. With no file, the check passes.
- `.mobius/init` is the setup of a new worktree, for example `bun install`. Mobius runs it one time, after it makes a worktree for an Implementer and before the first prompt. It runs for a new branch, and for an existing branch whose worktree Mobius makes again. The other Roles do not run it. With no file, Mobius does nothing.

If `.mobius/init` fails or does not end in `check_timeout`, the Implementer still starts. The first prompt starts with the section "Setup failed" and the last lines of the output. The Implementer then does the setup itself. The Transcript shows the result of the script.

Mobius also reports the failure one time to the Maintenance Workstream of the organization. It creates a task issue in the repository below the Maintenance Workstream, with the label `mobius:ready`. A repository has a maximum of one open report. A failure while the report is open creates no new issue. A failure while the CI of the default branch has an open break creates no issue. The report ends when its issue is closed. With no Maintenance Workstream, Mobius creates no issue.

#### Free ports

A script that starts a server needs a free TCP port. Use the command `mobius-port` to get one. The command is on the `PATH` of each script and of each agent session.

- The optional argument is the number of ports. The default is 1.
- The command writes each port on its own line to the standard output.
- The ports are in the range 20000-32767. Mobius checks that it can bind each port on `127.0.0.1`.
- Mobius reserves each port for the run of the script or for the agent session, until it ends. Mobius gives a reserved port to no other script or session. After the end, Mobius can give the port again.
- The exit code is 2 when the count is not a positive integer. The exit code is 1 when Mobius has no free port, or when the command runs outside a script or an agent session of Mobius.

```sh
PORT=$(mobius-port)
set -- $(mobius-port 3)
```

After the second command, `$1`, `$2` and `$3` are three different ports.

## 6. Start

Run `mobius` in a terminal, as your own OS user:

```sh
mobius
```

On a server, run it in `tmux` or in your own service manager.

Caution: "Workers run in full auto as your OS user and can read all your files."

Do not run Mobius as the root user. The Claude Code adapter refuses the full auto mode for root.

Mobius does not start when a Harness of your config, `gh`, or `tar` is not on `PATH`.

If necessary, set these variables in the shell before you start Mobius:

- `IP` and `PORT` give the address. The default is `127.0.0.1:6363`. `IP` must be `127.0.0.1` or `0.0.0.0`.
- `MOBIUS_CONFIG` gives the path of the config file. The default is `~/.mobius/config.toml`.
- If your repositories use Rust, set `CARGO_TARGET_DIR` or `RUSTC_WRAPPER=sccache`. Without one of them, each worktree builds from zero.

## 7. Network and HTTPS

The session cookie of the UI is Secure. A browser keeps a Secure cookie only from an HTTPS address. Chrome also keeps it from `http://localhost`. Thus, a login from a phone or from another device works only over HTTPS.

On a laptop, open `http://localhost:6363` in Chrome.

On a server, or for a phone, use Tailscale Serve:

1. Install Tailscale on the server and on your devices, and add them to your tailnet.
2. On the server, run:

   ```sh
   tailscale serve --bg 6363
   ```

3. Open `https://<host>.<tailnet>.ts.net` on your device. Only the members of your tailnet can open the UI, and the UI has HTTPS.

Caution: "Mobius works behind each HTTPS tunnel to `127.0.0.1:6363`. Do not open the port to the internet."

## 8. Connect GitHub

1. Open the UI, and log in with the access password.
2. On the **Connect GitHub** page, type your personal account or your organization in **Account or organization**.
3. Type the **App name**. GitHub App names are unique on all of GitHub, so use a name that no other App has, for example with your account name.
4. Click **Create the App**. GitHub shows the form of the new App. Create the App within one hour.
5. On the **Connect GitHub** page, click **Install <App slug> on your repositories**, and select the repositories. When you install the App, GitHub also authorizes you as a user of the App.

Mobius polls GitHub and finds these repositories.

Caution: "The chat Lead acts on GitHub as you, through the Mobius App."

Protect the default branch of each repository. Then only a pull request can change the default branch.

## 9. Upgrade and backup

When a newer release exists, the sidebar shows the **Upgrade** button and the new version. To upgrade Mobius:

1. Click **Upgrade**. Mobius shows the changes of the new release.
2. Click **Upgrade** in the dialog. Mobius downloads the release and holds each new agent.
3. Wait. Mobius waits until no agent runs, and then it restarts with the new version. Mobius updates its database when it starts.

To stop the wait, click **Cancel upgrade**. Mobius then keeps the current version. If the upgrade fails, the sidebar shows the error and Mobius keeps the current version.

To upgrade by hand:

1. Stop Mobius.
2. Run the `rm` and `curl` lines of step 2 again. They extract both files.
3. Start Mobius. Mobius updates its database when it starts.

To make a backup, use one of these methods:

- Stop Mobius, and copy `~/.mobius`.
- While Mobius runs, use the `sqlite3` CLI: `sqlite3 ~/.mobius/mobius.db ".backup <backup file>"`.

## 10. Switch from the Rust version

This version of Mobius uses the same `~/.mobius` as the Rust version: the same config file and the same database. The database stays valid, and Mobius keeps its data.

1. Stop the Rust server. Mobius does not start while another Mobius server uses the data directory.
2. Make a backup: copy `~/.mobius`.
3. Do step 2 of this document. The `rm` line removes the Rust program and its `public` directory. The other files in `~/.mobius` stay.
4. Examine each duration in `~/.mobius/config.toml`. The Rust version accepts durations such as `"7days"` or `"1h 30m"`. Change them to the syntax of step 5, for example `"168h"` or `"1h30m"`.
5. Start `mobius`. On the first start, Mobius takes over the migration versions of the Rust database, and applies only the new migrations.
6. If you open the UI over HTTP from another device, set up HTTPS (step 7). The Rust version accepts a login over HTTP, but this version does not.

To go back to the Rust version, stop Mobius, put the backup back in `~/.mobius`, and install the Rust release again.
