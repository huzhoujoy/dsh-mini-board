# dsh-mini-board

<div align="center">

**English** | [简体中文](./README.zh-CN.md)

</div>

> A **Jira-like lightweight project-management and multi-agent collaboration board**
> for **DS Bot / DSH**.
> Three-state board + role assignment + one-click group creation + a closed status
> write-back loop — moving "who does what, how far along, and what the conclusion is"
> out of chat messages and onto a visual board.

A DSH bundle plugin that mounts **same-origin** under `/plugins/dsh-mini-board/`
(no extra port, no changes to the host routing table). Board tasks can be dispatched to
bots, and a group chat can be created in one click with a group notice written into it;
bots then pull their own work and report status back through the host tools
`mini_board_list` / `mini_board_update`, forming a complete
"create → dispatch → claim → write back → archive" development collaboration loop.

---

## Table of Contents

- [Key Features](#key-features)
- [Board and Status Flow](#board-and-status-flow)
- [Task Assignment and Multi-Agent Collaboration](#task-assignment-and-multi-agent-collaboration)
- [Host Tools](#host-tools)
- [HTTP API](#http-api)
- [Configuration](#configuration)
- [Installation](#installation)
- [Project Layout](#project-layout)
- [Usage Examples](#usage-examples)
- [Security Model](#security-model)
- [Maintenance Sweep (Automatic Archiving)](#maintenance-sweep-automatic-archiving)
- [Development and Testing](#development-and-testing)
- [Localization](#localization)

---

## Key Features

| Feature | Description |
| --- | --- |
| Three-state board | `todo` / `doing` / `done` columns with per-column count badges; status can be changed straight from the card dropdown |
| Role assignment | Every task can carry an **Owner**, an **RD (development) lead**, and a **QA lead** — all of them multi-select |
| One-click group creation | Creates a DS Bot group from the task and its roles, writes the **group notice**, and sends the **first goal message** |
| Closed status loop | Bots write back `doing` / `done` plus a result note via the host tools; the board picks it up on the next refresh |
| Three-tier fallback | Host API → CLI command template → fallback state (`queued` / `ready_spec`); a missing tier never blocks the flow |
| Automatic bot roster | The assignee picker and group members always use the host's **real registered bot names**, eliminating "bot not found: chief" style casing accidents |
| Auto-archive on group dissolve | The sweep detects that a task's group was dissolved and marks the task `done` with an archive conclusion |
| Auto-cleanup of stale done tasks | `done` tasks older than 7 days are removed so the board never grows without bound |
| Same-origin, zero ports | All routes are mounted under the host webServer's `/plugins/dsh-mini-board` prefix |
| Sidebar entry | Injects a "to-do" entry (clickable) and a "safe restart" button into the DS Bot web sidebar |
| Zero-build frontend | Dependency-free classic script; the page is rendered server-side with plain JS interaction |
| Graceful degradation | If webServer / tools / dsh is missing, only the matching capability degrades — the host never crashes and plugin loading never blocks |

---

## Board and Status Flow

Board page path: `/plugins/dsh-mini-board/` (same origin as DSH).

```
┌──────────── TODO ────────────┬──────────── DOING ────────────┬──────────── DONE ────────────┐
│  t_xxxx  Title               │  t_yyyy  Title                │  t_zzzz  Title                │
│  Source: ui                  │  Owner: Chief  RD: minimax    │  Completed at 2026-12-14T...  │
│  Owner: Chief                │  Result: ...                  │  QA: codex                    │
│  [status▾] [details] [delete]│  [status▾] [details] [delete] │  [status▾] [details] [delete] │
└──────────────────────────────┴───────────────────────────────┴──────────────────────────────┘
```

### State machine

```
   Create task
      │
      ▼
  ┌──────┐  start work    ┌───────┐   accepted    ┌──────┐
  │ todo │ ────────────► │ doing │ ───────────► │ done │
  └──────┘               └───────┘              └──────┘
      ▲                      │                      │
      └──── send back ────────┘                      │ doneAt stamped automatically
                                                        │ cleaned up after 7 days
```

### Key state invariants

- Entering `done` for the first time automatically stamps a `doneAt` timestamp; staying in
  `done` and editing only the note **never overwrites** an existing timestamp.
- Moving from `done` back to `todo` / `doing` **must clear** `doneAt`, otherwise the task
  could be swept away by the 7-day cleanup window.
- Auto-archiving writes a one-shot `groupArchived` flag: after a user manually drags the task
  back to `doing`, later sweeps no longer bounce it to `done`. Rebinding a new group resets
  the flag, so the new group re-enters dissolve monitoring.

---

## Task Assignment and Multi-Agent Collaboration

### 1. Creating a task

Two entry points:

- **Web UI**: the "New task" bar at the top of the board — title (required), description, and
  an assignee bot.
- **HTTP API**: `POST /plugins/dsh-mini-board/api/tasks`, accepting `roles`
  (owner / rd / qa) plus the optional `autoDispatch` / `autoCreateGroup` switches.

Task IDs look like `t_1a2b3c4d` (`t_` + 8 hex characters).

### 2. Role assignment

The `roles` field of a task carries a Jira-like role model:

| Role | Key | Meaning |
| --- | --- | --- |
| Owner | `roles.owner` | Drives the breakdown, accepts the work, decides when the task is closed out |
| RD lead | `roles.rd` | Implementation |
| QA lead | `roles.qa` | Independent verification and regression testing |

All three roles support **multiple selections**. Task members — the `assignee` plus the
three roles — are de-duplicated and become the candidate members for group creation.

### 3. One-click group creation

Click "Create task group and send goal" in the task detail modal. The plugin completes the
following steps in order (every failure is reported explicitly in the UI, never swallowed):

1. **Create the group** → calls the host's `create-room`; the group name is
   `任务 <id> · <title>`;
2. **Persist the group ID** → if persisting the group ID fails, **no message is sent**, so
   the original tab can retry safely;
3. **Write the group notice** → the host's `create-room` does not accept a notice, so after
   creation the plugin server calls `update-room` to write a fixed four-line notice
   (task ID / title / task details / collaboration requirements);
4. **Send the first goal message** → it contains the task ID, the goal, the role assignment,
   and the **status write-back contract**, so every bot in the group knows exactly which
   board task to report back;
5. **Jump to the group** → opens the new group session.

### 4. Dispatch (optional)

Dispatch uses a three-tier progressive fallback, and no unavailable tier can ever make the
flow "fake green":

| Tier | Mechanism | Persisted state |
| --- | --- | --- |
| 1 | Host API `dsh.dispatch` | `dispatchStatus = dispatched`, status advances to `doing` |
| 2 | `dispatchCommand` CLI template (detached spawn) | `dispatchStatus = dispatched` |
| 3 | Fallback | `dispatchStatus = queued` (awaiting manual or scripted pickup) |

Group creation follows the same three tiers: host `dsh.createGroup` → `createGroupCommand`
CLI template → `ready_spec`, which only produces the group-creation specification text
and **does not pretend the group was created** — the UI labels that state explicitly.

### CLI command templates

The two optional fallbacks use `spawn(file, args, { shell: false })`. The plugin
splits the template first (respecting quotes and backslash escapes), then substitutes
placeholders within each argument. A task value with spaces stays in the same
argument. The executable is fixed in the administrator's template. Unknown
placeholders and process startup failures are reported explicitly.

The plugin performs no shell expansions. Use a trusted executable that accepts task
values as data. Follow its option syntax, for example `--title={{title}}` or a
`--` separator if supported. Avoid interpreters and wrappers that evaluate arguments
as code. Existing templates that require shell features need to be rewritten.

### 5. Closed status write-back loop

The prompt dispatched to a bot carries an explicit write-back contract:

> Update the status to `doing` when you start, and to `done` when finished, writing a brief
> conclusion into the `result` field; prefer the host tool `mini_board_update`
> (in-process, no HTTP authentication required).

Once a bot writes back, the next refresh shows "Completed at <time>" together with the
result note, so the Owner and QA can close the task out.

---

## Host Tools

The plugin registers two in-process tools on the `tools` service (directly callable by
bots, **no HTTP authentication required**):

### `mini_board_list`

Queries board tasks, optionally filtered by assignee and status.

| Parameter | Type | Description |
| --- | --- | --- |
| `assignee` | string | Filter by assignee bot name; omit to return all tasks |
| `status` | string | Filter by status: `todo` / `doing` / `done` |

Returns a JSON string of the shape `{ "tasks": [...] }`.

### `mini_board_update`

Updates a task's status and conclusion.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | string | Yes | Task ID, e.g. `t_1a2b3c4d` |
| `status` | string | No | New status: `todo` / `doing` / `done` |
| `result` | string | No | Short result / conclusion recorded on the task |

Returns a JSON string of the shape `{ "task": {...} }`; when the task does not exist it
returns `{ "error": "task not found: <id>" }`.

> Both the `assignee` filter and the `status` filter match **case-insensitively**, so a
> legacy task still storing the lowercase `chief` is still found (read-only compatibility —
> historical data is never rewritten).

---

## HTTP API

Common prefix: `/plugins/dsh-mini-board`.

| Method | Path | Description |
| --- | --- | --- |
| GET | `/` | Board page (HTML) |
| GET | `/api/meta` | Returns `{ bots, statuses, basePath }` |
| GET | `/api/tasks?status=&assignee=` | Task list, with two optional filter parameters |
| POST | `/api/tasks` | Create a task (optional `autoDispatch` / `autoCreateGroup`) |
| PATCH | `/api/tasks/:id` | Update a task (status / result / roles / group / groupId / title / description / assignee, etc.) |
| DELETE | `/api/tasks/:id` | Delete a task |
| POST | `/api/tasks/:id/dispatch` | Dispatch the task to its assignee |
| POST | `/api/tasks/:id/create-group` | Create the group for the task — see [Three behaviours of `/create-group`](#three-behaviours-of-create-group) |
| POST | `/api/tasks/:id/notice` | Write the group notice (body: `{ "groupId": "..." }`) — see [The `/notice` endpoint can return 200 on failure](#the-notice-endpoint-can-return-200-on-failure) |

### Status codes

- `201` creates the task. `200` returns a result for update, dispatch, group creation, or notice.
- `400` indicates invalid input or an operation error. `404` indicates a missing task.

### Three behaviours of `/create-group`

Check `group.status` in the response:

| State | Condition | Result |
| --- | --- | --- |
| `created` | The host's `dsh.createGroup` call succeeds | The host call completed and the group metadata was saved on the task. |
| `dispatched_cli` | The host API is unavailable and `createGroupCommand` starts | The configured process started. Check its own result to confirm group creation. |
| `ready_spec` | Neither option is available | Only a group specification was recorded. No group was created. |

The browser's one-click flow uses the host's `/api/bot` calls for room creation and
the first goal message. The optional server-side CLI uses
[CLI command templates](#cli-command-templates).

### The `/notice` endpoint can return 200 on failure

Check `written` even when the HTTP response is `200`. If the host write fails,
the response includes `written: false`, `error` and `status`. The task stores the
failure reason in `group.noticeError`.

### Request body examples

```jsonc
// POST /api/tasks
{
  "title": "miniboard push to github",
  "description": "Copy the plugin into a standalone repo and expand the README",
  "assignee": "minimax",
  "roles": { "owner": ["antigravity"], "rd": ["minimax"], "qa": ["codex"] },
  "autoCreateGroup": true
}
```

```jsonc
// PATCH /api/tasks/t_1a2b3c4d
{ "status": "done", "result": "Pushed, with a completed desensitization self-check" }
```

---

## Configuration

Every field comes from the defaults declared by `Config` (schemastery) in
`src/index.mjs`. To override one, add a `config` section for this entry in the profile's
`cordis.patch.yml`.

| Field | Default | Description |
| --- | --- | --- |
| `basePath` | `/plugins/dsh-mini-board` | Common prefix parasitized under the host's routes (trailing slashes are stripped) |
| `dataFile` | `data/tasks.json` inside the plugin directory | JSON persistence file (the directory and file are created automatically when missing) |
| `dshHomeUrl` | `/` | Target of the "Back to DSH" link in the top-right corner of the board |
| `bots` | `Chief` / `antigravity` / `codex` / `minimax-pro` / `minimax` | Fallback roster used when the host roster cannot be read |
| `dispatchCommand` | empty | CLI argument template for dispatching to a single bot (placeholders `{{id}}` `{{bot}}` `{{title}}` `{{prompt}}`) |
| `createGroupCommand` | empty | CLI argument template for creating a group and setting its goal (placeholders `{{id}}` `{{name}}` `{{members}}` `{{owner}}` `{{rd}}` `{{qa}}` `{{goal}}`) |

### Bot roster resolution (the source of truth for people)

The assignee picker and the group members must use the host's **real registered bot names**
(e.g. `Chief`, not `chief`), otherwise group creation fails with "bot not found: chief".
The roster is resolved in this order:

1. the host-injected `dsh.listBots()` (if the host provides it);
2. the `bots` dictionary in the host's `<DSH_HOME>/bot/state.json` (same source as the
   host's `list_bots`, **read-only**);
3. the `bots` fallback list from the configuration.

Name matching follows the host's `findBot` convention (trim + case-insensitive): a unique
hit is normalized to the host's real name before it is persisted; zero or multiple hits raise
an **explicit error** — a genuinely non-existent bot is never silently swallowed. Legacy
spellings in stored tasks (such as lowercase `chief`) are handled read-only: historical
data is not rewritten, and names are merely aligned to the real ones when picking people
and filtering.

---

## Installation

### Option 1: DSH CLI (recommended)

```sh
dsh plugin --profile web add "link:$(pwd)"
```

Run the command from the cloned plugin directory. It adds a local link;
the profile's `dsh.profile.bundles` must also contain a `dsh-mini-board` entry.

### Option 2: pnpm

```sh
plugin_dir="$(pwd)"
(cd "${DSH_HOME:-$HOME/.dsh}/profiles/web" && pnpm add "link:$plugin_dir")
```

Run this alternative from the same plugin directory. Restart DSH after installing; the board is then reachable at
`/plugins/dsh-mini-board/`.

### Requirements

- Node.js `>= 22`
- DSH `>= 0.2.3-alpha.4 < 0.3.0-0`
- `@deepseek-ai/schemastery` is an **optional** peer dependency: when it cannot be resolved,
  `Config` degrades to `undefined` and every other capability of the plugin is unaffected.

---

## Project Layout

```
dsh-mini-board/
├── package.json          # Plugin manifest (bundle declaration, client injection, engines)
├── cordis.patch.yml      # Mount entry point (insert dsh-mini-board)
├── .gitignore            # Excludes data/, node_modules/, secrets, logs and temp files
├── README.md             # This document (English)
├── README.zh-CN.md       # Simplified Chinese translation
├── LICENSE
├── src/
│   ├── index.mjs         # Plugin entry: route registration, dispatch/group creation, maintenance sweep, host tool registration
│   ├── store.mjs         # TaskStore: atomic JSON persistence, role normalization, doneAt invariants, group reconciliation and stale cleanup
│   ├── command-args.mjs  # Safe tokenization of CLI command templates + per-argument placeholder substitution (no shell)
│   ├── host-state.mjs    # Read-only parsing of the host's state.json (bot roster / rooms dictionary, fail-safe returning null)
│   ├── ui.mjs        # Board HTML rendering + inline interaction script + protocol allowlist guard safeUrl
│   └── ui/
│       └── client.js     # Injects the web sidebar "to-do" entry and the "safe restart" button
└── test/
    ├── regression.test.mjs           # Regressions: safeUrl, group-creation fallback, strict Cordis Proxy, inline script syntax lock
    ├── bot-name-resolution.test.mjs  # Bot roster resolution and case normalization
    ├── maintenance.test.mjs          # Group dissolve reconciliation, stale done cleanup, doneAt invariants
    ├── notice-and-fix.test.mjs       # Group notice write and verbatim Host/cookie forwarding
    ├── command-injection.test.mjs  # CLI argument boundaries and startup errors
    └── one-click-notice.e2e.test.mjs # End-to-end one-click group creation
```

Runtime data lives in `data/tasks.json` inside the plugin directory. It is listed in
`.gitignore` and **never enters the repository**.

---

## Usage Examples

### Example 1: create → group → write back, all from the web UI

1. Open `/plugins/dsh-mini-board/`, fill in a title and description, pick an assignee, and
   click "New task".
2. Click the card title to open the detail modal and configure the Owner / RD / QA roles.
3. Click "Create task group and send goal" — the group is created, the group notice is
   written, the first goal message is sent, and the view jumps to the group chat.
4. Bots in the group write back `doing` → `done` plus a conclusion using
   `mini_board_update`.
5. The card then shows "Completed at <time>" together with the result note.

### Example 2: create a task from the command line (scripts / cron)

```sh
curl -sS -X POST "http://127.0.0.1:${DSH_PORT:?Set DSH_PORT}/plugins/dsh-mini-board/api/tasks" \
  -H 'content-type: application/json' \
  -b "${DSH_COOKIE:?Set DSH_COOKIE}" \
  -d '{
    "title": "Expand the README feature description",
    "description": "Base it strictly on the actual source code",
    "assignee": "minimax",
    "roles": {"owner": ["antigravity"], "rd": ["minimax"], "qa": ["codex"]},
    "autoCreateGroup": true
  }'
```

Set `DSH_PORT` to your local DSH port and `DSH_COOKIE` to your authenticated
session cookie. `autoCreateGroup` uses the server-side path described under
[/create-group](#three-behaviours-of-create-group).

### Example 3: pulling work and writing back, from the bot side

```
# List the tasks assigned to me
mini_board_list { "assignee": "minimax" }

# Start working
mini_board_update { "id": "t_1a2b3c4d", "status": "doing" }

# Finish with a conclusion
mini_board_update {
  "id": "t_1a2b3c4d",
  "status": "done",
  "result": "README now documents the features; the desensitization scan found 0 hits"
}
```

---

## Security Model

- **Every route is permanently `required`**: all of them inherit the DSH `dsh-webui-auth`
  login state, and **there is no anonymous access**. An earlier version had a
  "loopback Host → anonymous" exemption, which was shown to be bypassable under a raw TCP
  tunnel (frp): a forged `Host: 127.0.0.1` against a public entry point granted anonymous
  full CRUD. The Host header is client-controlled and the socket peer of tunneled traffic
  is always the local dialer, so neither layer offers a reliable loopback signal —
  authentication is therefore enforced uniformly by the host layer.
- **Bots should write back through the in-process tools** `mini_board_list` /
  `mini_board_update` (no HTTP authentication needed); browsing the board page or calling
  the HTTP API requires a logged-in DSH web session.
- **Protocol allowlist guard `safeUrl`**: only absolute `http(s)://` URLs and site-relative
  paths starting with a single slash are allowed; `file://`, `javascript:`, `data:` and
  protocol-relative `//evil.com` are rejected.
- **The host's files are only ever read**: `src/host-state.mjs` never writes the host's
  `state.json`; a missing file, broken JSON or unexpected structure always yields `null`
  (**never an empty object** — an empty object would read as "every group is gone" and mark
  every task done).
- **Request bodies are capped at 1 MB**; anything larger is rejected and the connection is
  destroyed.

---

## Maintenance Sweep (Automatic Archiving)

The sweep runs once at plugin startup and then every **5 minutes**; read endpoints also
trigger it as a fallback (with a 3-second minimum interval, so high-frequency reads cannot
hammer the disk).

1. **Group dissolve reconciliation** — reads the `rooms` dictionary of the host's
   `state.json`; a removed room record means the group was dissolved. To avoid false
   positives, a group that has never been observed alive is judged dissolved only after both
   "more than 5 minutes since it was created" and "two consecutive missed detections" hold,
   which avoids the race where a group was just created and the host has not yet flushed it
   to disk.
2. **Stale done cleanup** — removes `done` tasks older than **7 days**. The reference
   timestamp is `doneAt` first; legacy done tasks without `doneAt` fall back to
   `updatedAt` and then to `createdAt`; when none of them can be parsed the task is
   **skipped and reported in the log** — nothing is ever deleted blindly.

A failure in either step never affects board availability; the error is caught and written
to the plugin log.

---

## Development and Testing

```sh
# Install dependencies
pnpm install

# Run the whole test suite
node --test test/

# Syntax self-check
node --check src/index.mjs
node --check src/store.mjs
node --check src/ui.mjs
```

Every test writes to an `mkdtemp` directory under `os.tmpdir()` and **never touches the
production `data/tasks.json`**.

> `test/regression.test.mjs` tries to load the real `@deepseek-ai/schemastery` from the host
> profile to verify that `Config` is a genuinely callable Schema; when it cannot be found, it
> degrades to an in-memory callable stub. Point `SCHEMASTERY_PKG_DIR` at the package directory
> to override the location, or set `DSH_HOME` so the script can derive the default path.

---

## Localization

This repository ships two localized READMEs, kept in sync with each other and with the
source code:

- **English** — [`README.md`](./README.md) (this file)
- **简体中文** — [`README.zh-CN.md`](./README.zh-CN.md)

---

## License

MIT
