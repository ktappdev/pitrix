# pitrix

pitrix lets you run several [pi](https://github.com/earendil-works/pi-coding-agent) sessions at once and have them talk to each other. Each session becomes a "pitrix" with a stable name. One can be the coordinator that hands out work, and the rest are workers that build, review, explore, or test. They pass messages through durable mailboxes stored on disk, so nothing is lost when a pitrix restarts.

The point is simple: split a big task across multiple AI threads without any of them losing context or forking their own history.

## What you get

- A coordinator that delegates work and reads results, without ever writing files itself.
- Workers that self-label by name (tank-1, keymaker-2) and know their role automatically.
- A single message shape called an envelope, with replies tracked as durable "debts" so nothing falls through the cracks.
- A shared papercut log, so tool and harness friction the crew hits gets reported and fixed instead of worked around silently.
- A human command line tool to watch, steer, and message any pitrix.
- A pluggable storage backend: plain files by default, or Restate if you need to wake stopped pitrixes.

## Requirements

You need a few things installed first:

- **[pi](https://github.com/earendil-works/pi-coding-agent)**, the coding agent this extension runs on:
  ```bash
  npm install -g @earendil-works/pi-coding-agent
  ```
- **Node.js 20 or newer.**
- **An LLM provider.** At minimum an [OpenRouter](https://openrouter.ai/) key works (free models are fine). Anthropic, OpenAI, Google, and local Ollama are also supported.
  ```bash
  export OPENROUTER_API_KEY=sk-or-...
  ```
- **[Herdr](https://github.com/earendil-works/herdr)**, a terminal multiplexer, if you want the coordinator to spawn and manage workers automatically.
  ```bash
  brew install earendil-works/tap/herdr   # macOS
  ```
  Without Herdr you can still run workers manually in separate terminals. The coordinator just can't auto-spawn panes.
- **[Hypa](https://github.com/earendil-works/hypa)** (optional) — compression extension that reduces context usage for read, grep, find, and ls operations. Tank (recon) prefers it automatically when installed, keeping exploration outputs lean and fast.
  ```bash
  pi install git:github.com/earendil-works/hypa@main
  ```
- **Docker** is only needed for the optional Restate backend.

## A note on commands in this guide

The examples below use a shell alias called `pitrix` that expands to `pi --pitrix-id`. So:

```bash
pitrix morpheus
```

is the same as:

```bash
pi --pitrix-id morpheus
```

Set up the alias once in your shell config if you like:

```bash
alias pitrix='pi --pitrix-id'
```

If you would rather not, just type the full `pi --pitrix-id <name>` form everywhere you see `pitrix <name>`. Installing the extension itself still uses the `pi install` command.

## Install

```bash
pi install git:github.com/ktappdev/pitrix@main
```

Or try it without installing:

```bash
pi -e git:github.com/ktappdev/pitrix@main --pitrix-id my-pitrix
```

## Quick start

Open a few terminals. In each one, start a pitrix with a unique name:

```bash
# Terminal 1: the coordinator (Morpheus)
pitrix morpheus

# Terminal 2: recon (Tank)
pitrix tank

# Terminal 3: web infiltration (Trinity)
pitrix trinity
```

That is the whole setup. Each pitrix figures out its role from its name. A name like `tank-1` or `keymaker-a` becomes the `tank` or `keymaker` role automatically. Any name that does not match a known role becomes a generic worker.

The extension does nothing unless you pass a name. Without `--pitrix-id` (or the `pitrix` alias), there is no `.pitrix/` directory, no tools, and no prompt changes. It stays completely out of your way.

All pitrixes in the same working directory share state through `.pitrix/pitrixes/<name>/`.

## How it works

Each pi process becomes a pitrix with a stable identity. Pitrixs talk through durable per-pitrix mailboxes. One pitrix writes an envelope, and the target drains it on startup or as new messages arrive.

By default the mailbox is just files on disk. No central broker, no extra services. The storage layer is a pluggable adapter, so the exact same tools also work against Restate, a durable backend that can wake a stopped pitrix.

The protocol (called Postbox) is fully specified in [THREAD-MODEL.md](THREAD-MODEL.md).

## The message model

There is only one message shape: the envelope. Two optional fields give it meaning.

```
Envelope {
  id            its own identity, minted per send, looks like <from>/<ulid>
  from, to      sender and target pitrix names
  body          the content
  sentAt        ISO-8601 timestamp
  re?           reply correlation: settles the debt on that envelope id
  expects?      true means the sender needs a reply, tracked until one arrives
  urgency?      "high" interrupts at the next opening, "low" waits until idle
  deliverAfter? not deliverable before this instant
  expiresAt?    not deliverable after this instant
}
```

Here is how it reads in practice:

- `expects: true` makes a **request**. The receiver records an owed reply. The sender records an obligation with a deadline (15 minutes by default) and gets a one-time nudge if it is not answered in time.
- `re: <id>` makes a **reply**. It settles the debt.
- Both together is a reply that asks a follow-up, useful when you can't answer without more information.
- Neither is a plain **note**.

There are no message types on the wire and no locks. If a pitrix wants to block on a reply, it arms a barrier (with `wait=true` or `pitrix_wait`) and ends its turn. The reply wakes it. A scheduled self-wake is just an envelope to your own name with `deliverAfter`.

Messages show up as `[<kind> from <sender> #<id>]`. The kind (request, reply, reply+request, or note) is derived from the fields, and requests carry the id you should echo back as `re`.

## Tools the model can use

| Tool                | Purpose                                                                                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pitrix_send`       | Send an envelope to one name, `a,b`, `*`, or `role:<role>`. Supports `expects`, `re`, `urgency`, `deliverAfterSeconds`, `wait=true` to arm a barrier inline.                                |
| `pitrix_wait`       | Wait for all or any of several outstanding replies (a barrier). Accepts `deadlineSeconds` and an optional `message` injected on resolution.                                                 |
| `pitrix_status`     | Read this pitrix's state, obligations, owed replies, barriers, and open papercut count.                                                                                                     |
| `pitrix_list`       | List all known threads in the workspace.                                                                                                                                                    |
| `pitrix_journal`    | Shared papercut log: `action="report"` files friction, `action="list"` (default) shows open issues, `action="archive"` reads a pre-papercut work journal.                                   |
| `pitrix_suspend`    | Mark this pitrix On Hold. The inbox queues until resume.                                                                                                                                    |
| `pitrix_resume`     | Resume from On Hold and drain queued messages.                                                                                                                                              |
| `pitrix_panes`      | Survey all Herdr panes: status, role, position, reuse/cleanup suggestions. Read-only workspace surveillance.                                                                                |
| `pitrix_pane_read`  | Read a worker pane's terminal output (scrollback). Use for silent worker recovery — when a worker owes a reply but hasn't sent via pitrix_send.                                             |
| `spawn_worker`      | Spawn a new worker pane: splits, names, launches pi, waits for idle. Auto-reuses idle workers, claims empty panes, grid-aware split direction. Optional `tab` param for multi-tab spawning. |
| `pitrix_tab_create` | Open a new Herdr tab in the current workspace for spawning workers when the current tab is full. Returns `tab_id` + `root_pane_id`. Coordinator-only.                                       |
| `pitrix_tab_close`  | Close an empty or stale Herdr tab. Refuses coordinator's own tab and tabs with working panes. `force=true` to close idle/done panes too. Coordinator-only.                                  |
| `cleanup_panes`     | Close stale herdr worker panes. `dry_run=true` to preview. `pane_id="<id>"` to close one. `force=true` to close idle workers too (e.g. "close all").                                        |
| `pitrix_purge`      | Delete stale pitrix data directories. Safe — only removes threads with no pending debts.                                                                                                    |

## Slash commands for humans

| Command                    | Purpose                                                                    |
| -------------------------- | -------------------------------------------------------------------------- |
| `/pitrix-status`           | Show state, obligations, and open papercut count.                          |
| `/pitrix-list`             | List all known threads.                                                    |
| `/pitrix-send <to> <body>` | Send a high-urgency note to another pitrix.                                |
| `/pitrix-suspend`          | Mark On Hold.                                                              |
| `/pitrix-resume`           | Resume from On Hold.                                                       |
| `/pitrix-models`           | Show, set, or reset per-role worker model config.                          |
| `/pitrix-journal`          | Show, inspect, or solve papercuts (`open`, `show PC-001`, `solve PC-001`). |

## Worker roles

Each pitrix has a role that shapes its system prompt. The role is auto-detected from the name you give it.

| Role          | Subtype | Description                                                                               |
| ------------- | ------- | ----------------------------------------------------------------------------------------- |
| `coordinator` | -       | Directs workers, delegates tasks, keeps project context. Cannot write, edit, or run bash. |
| `tank`        | Worker  | Operator and recon. Full enumeration of the target surface, no guessing.                  |
| `trinity`     | Worker  | Web infiltration. Finds and verifies real web vulnerabilities, not false positives.       |
| `neo`         | Worker  | Exploitation. Turns a verified weakness into access.                                      |
| `dozer`       | Worker  | Signal interception and traffic analysis.                                                 |
| `switch`      | Worker  | Authentication bypass and password work.                                                  |
| `cypher`      | Worker  | Post-exploitation and persistence.                                                        |
| `oracle`      | Worker  | Active Directory and domain analysis.                                                     |
| `link`        | Worker  | Infrastructure and systems engineering.                                                   |
| `keymaker`    | Worker  | Software development — the crew's code specialist.                                        |
| `merovingian` | Worker  | Reverse engineering and binary analysis.                                                  |
| `worker`      | Worker  | Generic fallback for any name that matches no crew role.                                  |

Prefix matching means `tank-1`, `tank-a`, `tank_foo`, and `tank.task` all resolve to the `tank` role. Pre-Matrix names still map: `scout`/`explorer` become `tank`, `builder` becomes `keymaker`, and anything else unknown becomes a generic `worker` with base worker rules only.

### The communication contract

Workers reply to the coordinator only through `pitrix_send`. Plain text typed in a worker's pane reaches the human user, not the coordinator. If a worker answers in plain text, the coordinator never sees it and the human has to relay it. This contract is built into every worker prompt.

If a worker goes silent (no `pitrix_send` reply within about 10 minutes), the coordinator's recovery rule kicks in: read the worker's pane output, find the plain-text reply, and either accept it or resend the request while reminding the worker to use `pitrix_send`.

## Coordinator mode

When a pitrix has the `coordinator` role (auto-detected from the name `coordinator`):

- **Write, edit, and bash are disabled.** The coordinator cannot run shell commands or modify files. Quick targeted lookups (single grep, read known file path) go through [Hypa](https://github.com/earendil-works/hypa) tools when installed. Anything deeper — multi-file exploration, git operations, herdr commands — goes through workers via `spawn_worker` or `pitrix_send`.
- **Auto-spawns workers via [herdr](https://github.com/earendil-works/herdr).** A terminal multiplexer that manages panes and tabs.
- **Reuses panes.** It checks existing panes first and reuses idle or done workers instead of spawning duplicates.
- **Adaptive layout.** Workers split in the direction that keeps new panes close to square. Grid-aware splitting avoids tall stacks. Empty panes are claimed instead of splitting. The coordinator stays at 50 percent on the left and the worker area fills the right half.
- **Structured dispatch.** Tasks go out as Objective, Context, Constraints, Action Steps, Deliverables, and Prerequisites.
- **Self-improving.** When the coordinator finds a gap in its own rules, it writes the fix to a per-project prompt override file.

## Worker models

You can pick which LLM model each worker role uses with `.pitrix/models.json`:

```json
{
  "keymaker": "anthropic/claude-sonnet-4",
  "tank": "anthropic/claude-haiku-4",
  "link": "anthropic/claude-haiku-4",
  "default": "anthropic/claude-sonnet-4",
  "theme": "pitrix-matrix"
}
```

- Roles match by prefix, so a `tank` key matches `tank-1` and `tank-a`.
- It falls back to the `default` key, then to pi's default model.
- The coordinator reads this file on startup and passes the model to each spawned worker.
- You can also manage it through the slash command:

| Command                                             | Effect                                |
| --------------------------------------------------- | ------------------------------------- |
| `/pitrix-models`                                    | Show the current config.              |
| `/pitrix-models keymaker anthropic/claude-sonnet-4` | Set the model for a role.             |
| `/pitrix-models --reset`                            | Delete the file and restore defaults. |

## Customizing prompts

Each role's system prompt ships as a bundled default in `src/core/system-prompt.ts`. You can extend or replace a role's prompt with a markdown file in your project. No code changes and no reinstall needed.

Create `.pitrix/prompts/<role>.md` at your project root (the git repo root, or the cwd if you are not in a repo):

```
.pitrix/
  prompts/
    coordinator.md   # extends or replaces the coordinator rules
    tank.md          # extends or replaces the tank rules
    keymaker.md      # extends or replaces the keymaker rules
    worker.md        # catch-all for any generic worker role
```

### Extend mode (default)

Your override file is **appended after** the bundled role prompt, wrapped in a `### Project-Specific Rules (USER-ENFORCED)` section. Bundled rules stay active; your rules take precedence. This is the default — no frontmatter needed.

### Replace mode

Add frontmatter to fully swap the bundled prompt (legacy behavior):

```
---
mode: replace
---

Your custom prompt content here...
```

### Notes

- Empty files are ignored, so you get the bundled default.
- Unknown roles fall back to `worker.md`.
- Prompts are loaded once at startup. Restart the pitrix after editing.
- When a coordinator discovers a gap in its rules during operation, it writes to these override files rather than to the extension source. Those changes survive reinstalls and are safe to commit to your project.

Sample overrides to copy live in [`examples/prompts/`](examples/prompts/).

## The papercut journal

Work is not journaled automatically. What gets journaled is friction: a tool that was missing, a flag that did not do what the docs said, a harness behaviour that cost the crew time. Every pitrix writes to one shared log at `.pitrix/issues.md`, so a fix lands once for the whole project instead of each worker routing around the same wall.

- **Who reports.** Any pitrix, at the end of a work run, via `pitrix_journal(action="report", ...)`. A clean run reports nothing; a blocker escalates to the coordinator immediately instead of being logged mid-task.
- **What belongs there.** The tool, harness, or setup problem — with the command, the exact error, and the workaround used. Not task progress, not ordinary target bugs, and never secrets, tokens, or hashes.
- **Repeats.** Reusing an existing issue's title and area records another occurrence instead of opening a duplicate.
- **Solving.** Agents cannot close an issue. A human does it with `/pitrix-journal solve PC-001 [note]` or `node bin/pitrix-cli.mjs journal solve PC-001 [note]`.
- **Old work journals.** Threads from before this change keep their `journal.md`. `pitrix_journal(action="archive", id="<pitrix-id>")` still reads one; nothing writes to them any more.

| Command                               | Effect                                            |
| ------------------------------------- | ------------------------------------------------- |
| `/pitrix-journal`                     | List open issues.                                 |
| `/pitrix-journal solved` / `all`      | List solved issues, or every issue.               |
| `/pitrix-journal show PC-001`         | Full record for one issue.                        |
| `/pitrix-journal solve PC-001 [note]` | Mark solved, optionally recording the resolution. |
| `/pitrix-journal status`              | Counts and the log's path.                        |

## Human monitoring and steering

`bin/pitrix-cli.mjs` lets a human act on the pitrix system without running pi. It is a full protocol citizen working over plain files.

```bash
node bin/pitrix-cli.mjs list                      # table of all threads
node bin/pitrix-cli.mjs status link               # one pitrix's full coordination state
node bin/pitrix-cli.mjs status link --json        # same, as machine-readable JSON
node bin/pitrix-cli.mjs watch                     # live coordination board
node bin/pitrix-cli.mjs tail link                 # follow one pitrix's state and messages
node bin/pitrix-cli.mjs journal                   # open papercuts across the workspace
node bin/pitrix-cli.mjs inbox link                # pending and recent messages
node bin/pitrix-cli.mjs send link "status?" --expects       # ask, tracked
node bin/pitrix-cli.mjs send link "looks good" --re link/01ABC…  # reply, settles the debt
node bin/pitrix-cli.mjs send '*' "standup in 5"   # broadcast note
node bin/pitrix-cli.mjs delete link               # remove a pitrix (refuses if it looks live)
node bin/pitrix-cli.mjs delete --stale --yes      # prune every stopped or stale pitrix
```

## Connecting other coding agents (MCP)

`bin/postbox-mcp.mjs` is a zero-dependency MCP (Model Context Protocol) stdio server. Point any MCP-capable agent at it and that agent becomes a full Postbox pitrix over plain files, speaking the same `.pitrix/pitrixes/<id>/` layout that pi and `pitrix-cli` use. A Claude Code or Codex session can then send, receive, and settle reply debts with pi threads and each other, with no pi process required on its side.

It exposes the six protocol tools (`pitrix_send`, `pitrix_inbox`, `pitrix_wait`, `pitrix_status`, `pitrix_list`, `pitrix_journal`) and keeps the sending agent's presence and obligation ledger in `state.json`. Identity comes from environment variables: `POSTBOX_THREAD_ID` (required), `POSTBOX_DIR` (workspace root, defaults to cwd), and optional `POSTBOX_ROLE` or `POSTBOX_PARENT`.

Register it with Claude Code:

```bash
claude mcp add postbox -e POSTBOX_THREAD_ID=cc-1 -- node /path/to/pitrix/bin/postbox-mcp.mjs
```

Or with Codex, in `~/.codex/config.toml`:

```toml
[mcp_servers.postbox]
command = "node"
args = ["/path/to/pitrix/bin/postbox-mcp.mjs"]
env = { POSTBOX_THREAD_ID = "codex-1" }
```

One caveat: foreign agents are pull-delivery only. They see incoming messages when they call `pitrix_inbox` or `pitrix_wait`, not through pi's push injection into a live turn.

There is also `bin/postbox-hook.mjs`, a Claude Code hook that does push-style delivery: cold-start drain, turn-start, post-tool-use, and stop-block.

## Storage backends

**Local filesystem (default).** Zero dependencies. State lives in `.pitrix/pitrixes/<id>/state.json` and `inbox/`, with the shared papercut log in `.pitrix/issues.md` (messages are enqueued atomically with a rename, and read in FIFO order thanks to ULID-sorted filenames).

**Restate backend.** A durable backend that can wake a stopped pitrix. A `deliverAfter` envelope coming due for a stopped pitrix causes the companion service to spawn pi back up, because the mailbox and its timer live in Restate rather than in the process that armed it.

**Pluggable adapter.** The `StorageAdapter` interface means you can add a backend with a single factory registration.

### Running with the Restate adapter

The default local backend is durable enough to survive a crash, but a stopped pi process obviously cannot watch its own inbox or fire its own heartbeat while it is not running. The Restate backend trades "no dependencies" for one real capability the local backend structurally cannot offer: waking a stopped pitrix.

This backend has a real operational footprint. Three things need to be running:

1. **A self-hosted `restate-server`** (single binary or Docker), for example:
   ```bash
   docker run --rm -p 8080:8080 -p 9070:9070 docker.io/restatedev/restate:latest
   ```
2. **The companion service**, which hosts the `Pitrix` and `PitrixRegistry` virtual objects:

   ```bash
   npm run restate:serve
   ```

   It listens on port 9080 by default. Three environment variables shape how it revives a stopped pitrix:
   - `RESTATE_INGRESS_URL` is the ingress URL the spawned pi connects back to (default `http://localhost:8080`).
   - `PI_THREAD_EXTENSION` is the path to this extension's entry point, passed to the spawned pi as `--extension` (omit if your pi config already loads it).
   - `PI_BIN` is the pi executable to spawn (default `pi` from PATH; required on Windows, where the npm-installed `pi` is a `.cmd` shim that `spawn()` cannot execute).

   The revived pi runs in the pitrix's original working directory, recorded in its state.

3. **Register the deployment** with the server's admin API (one time, or after changing `src/restate/service.ts`):
   ```bash
   curl -X POST http://localhost:9070/deployments -d '{"uri":"http://localhost:9080"}'
   ```

Then start pi pointed at it:

```bash
pitrix coordinator --pitrix-storage restate --pitrix-storage-url http://localhost:8080
```

Known limitations versus the local backend: `watchInbox` polls every two seconds instead of getting an instant `fs.watch` notification (cold-start delivery at session start is unaffected either way). A future-dated envelope's delayed self-check cannot be un-armed once scheduled, since Restate has no public "cancel a delayed send" API. It no-ops if the envelope was already drained by the time it fires. The `bin/pitrix-cli.mjs` human monitoring CLI only ever reads the local filesystem layout, so it will not see threads running against the Restate backend.

## CLI flags

- `--pitrix-id <id>`: stable identity for this pitrix, for example `coordinator` or `worker-a`. This is also the opt-in trigger. Omit it and the extension does nothing.
- `--pitrix-role <role>`: role label, targetable via `pitrix_send to="role:<role>"`. Optional. Auto-detected from the id (exact match or prefix: `tank-1` becomes `tank`).
- `--pitrix-parent <id>`: parent pitrix id, the escalation target. Optional. Auto-defaults to `coordinator` for non-coordinator threads.
- `--pitrix-journal <turn|done|off>` and `--pitrix-journal-model <model>`: deprecated no-ops, kept so existing launchers keep working. Work journaling was replaced by the shared papercut log.
- `--pitrix-storage <local|restate>`: storage backend. Default is `local`.
- `--pitrix-storage-url <url>`: backend connection URL. Ignored by the local backend.

## Environment variables

| Variable                    | Default  | Purpose                                                                                                   |
| --------------------------- | -------- | --------------------------------------------------------------------------------------------------------- |
| `PITRIX_RUNTIME`            | `auto`   | `auto` detects Herdr from `HERDR_ENV` + `HERDR_PANE_ID`; `herdr` demands it. Any other value is an error. |
| `PITRIX_SITREP_INTERVAL_MS` | `600000` | How often an in-flight coordinator re-checks worker health.                                               |
| `PITRIX_SITREP_MAX_IDLE`    | `3`      | Consecutive unchanged checks before sit-reps pause themselves. `0` polls forever.                         |
| `PITRIX_THEMES_DIR`         | unset    | Directory holding bundled theme JSON, so a worker launch can pass a theme path instead of a bare name.    |
| `HERDR_LISTENER_DEBUG`      | unset    | `1` logs the Herdr event listener's socket lifecycle to stdout.                                           |

## State machine

```
IDLE -> THINKING -> WORKING -> OPEN -> DONE

OPEN -(suspend)-> ON HOLD -(resume)-> OPEN
any -(unclean exit)-> STOPPED
```

There is no waiting state. Debts and barriers are durable records rather than states, so nothing needs repair on restart beyond `done` or `stopped` going back to `idle`. Full detail is in [THREAD-MODEL.md](THREAD-MODEL.md).

## Visual identification

- **Pitrix badge and role emoji in the pane label.** Each herdr pane label is `📬 pitrix <emoji> <role>`, so a pitrix pane is distinguishable from a plain pi pane at a glance: `📬 pitrix 🟢 coordinator`, `📬 pitrix 🛰️ tank`, `📬 pitrix 🔑 keymaker`, `📬 pitrix 👤 worker`. The role stays the last word, which is what pane-role parsing reads.
- **Role in the terminal title.** The terminal title shows `pi · <emoji> <role> · <cwd>`, which is useful when you are not running inside herdr.
- **Coordination with herdr.** Herdr's pane label and the terminal title carry the same role info, so identification is consistent across surfaces.

## Developing pitrix

If you are hacking on the extension itself, you have both a local checkout at `/Users/kentaylor/developer/pitrix/` and a globally installed version at `~/.pi/agent/git/github.com/ktappdev/pitrix/`. Running pi inside the local checkout auto-loads both extensions and fails with a `Tool "X" conflicts` error.

Workaround: spawn test workers in a directory that is not a pitrix project:

```bash
mkdir -p /tmp/pitrix-cwd
cd /tmp/pitrix-cwd
pitrix tank-test
```

The worker has full access to pitrix tools (from the installed version) and can `cd /Users/kentaylor/developer/pitrix && <command>` to operate on the source tree. The local auto-load never fires because there is no `package.json` in `/tmp/pitrix-cwd`.

The same applies to the coordinator. Keep it in `/tmp/pitrix-cwd` or another non-pitrix directory while developing.

## Tests

```bash
npm run test:unit         # ~120 cases, milliseconds, no API cost, deterministic logic
npm run test:e2e          # ~10 cases, minutes, real model calls, tool discovery and process boundaries
npm run test:e2e:restate  # ~6 cases, needs Docker, no API cost, RestateAdapter against a real restate-server
npm test                  # test:unit + test:e2e
```

Three tiers, deliberately. `test:unit` drives the extension's own tool, command, inbox, and adapter logic directly against a stubbed pi (no subprocess), covering targeting, correlation, dedup, and error handling. `test:e2e` spawns a real pi process per case and is kept small, because each test there earns its place by proving something only a live model or a real subprocess boundary can. `test:e2e:restate` is separate because it needs Docker rather than API credits. See [TESTING.md](TESTING.md) before adding a new test.

## License

MIT
