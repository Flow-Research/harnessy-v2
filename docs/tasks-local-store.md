# Local task store

The portal Tasks page and `harnessy jarvis tasks` share a versioned file,
`~/.harnessy/portal/tasks.json` (schema version 1). Writes are atomic, mode
`0600`. Each change holds a lock (`tasks.json.lock`) from its read to its write,
so the page, these commands and brief ingest never lose each other's updates; a
writer that waits more than 5 seconds is refused with `tasks_busy`. The page and these commands never write brief, reminder, register or
project `status.md` files. An optional close-out note is written only when the
CLI is given `--write-note`.

Override the file with `--tasks-file`, `--state-dir` (uses `tasks.json` in that
directory), `--home-root`, or the `HARNESSY_TASKS_FILE` environment variable.

Every command prints one JSON object to stdout. On success the object includes
`"ok": true`. On failure it is `{"ok":false,"error":"<code>"}` and the process
exits non-zero. There is no interactive prompt: the 18:30 Africa/Lagos close-out
routine can call this as an agent.

For task and follow-up lists, set `"showSyncFailure": true` in `~/.config/harnessy/tasks-sync.json` to show sync warnings.
Only the JSON boolean `true` enables warnings in the file. Other values and an absent key keep warnings off.
For one command, `HARNESSY_TASKS_SHOW_SYNC_FAILURE=1` forces warnings on and `0` forces them off.
Other values use the file setting.

If sync fails with warnings on, the list returns cached items, prints one line to stderr, and adds `syncWarning` to stdout JSON.
Its `kind` is `unreachable`, `401`, `timeout`, or `sync_failed` for other failures.
If local changes await sync, the line and the optional `pending` field give their count.
If a pull completes with changes still waiting, stderr says `task sync incomplete` and the kind is `queue pending`.
The local file `<tasksFile>.last-sync.json` records the last complete sync in UTC even when warnings are off.
If that time is unavailable, `lastSuccessfulSyncAt` is `null` and the line says `unknown`.

## Commands

```
harnessy jarvis tasks list [--include-done] [--tasks-file FILE]
harnessy jarvis tasks ingest --brief PATH [--date YYYY-MM-DD]
harnessy jarvis tasks add --title TEXT [--owner NAME] [--due YYYY-MM-DD] [--project NAME] [--priority N] [--index N]
harnessy jarvis tasks edit --id UUID [--title TEXT] [--owner NAME] [--due YYYY-MM-DD | --clear-due] [--authority human|candidate] [--project NAME] [--link URL] [--waiting-on TEXT] [--status todo|doing|waiting] [--importance I1|I2|I3|I4|none]
harnessy jarvis tasks snooze --id UUID --until YYYY-MM-DD|tomorrow|monday
harnessy jarvis tasks snooze --id UUID --clear
harnessy jarvis tasks chased --id UUID [--snooze-days N]
harnessy jarvis tasks pin --id UUID --priority N [--days N]
harnessy jarvis tasks unpin --id UUID
harnessy jarvis tasks rejected list
harnessy jarvis tasks rejected clear --confirm
harnessy jarvis tasks queue list
harnessy jarvis tasks queue reject-first --confirm
harnessy jarvis tasks outcome --id UUID --outcome done|carried|dropped|delegated [--owner NAME] [--date YYYY-MM-DD]
harnessy jarvis tasks closeout --input FILE|- [--write-note] [--note TEXT] [--target DIR]
harnessy jarvis tasks followup add --title TEXT [--owner NAME] [--waiting-on TEXT] [--due YYYY-MM-DD] [--priority N] [--link URL] [--project NAME]
harnessy jarvis tasks followup list [--view open|overdue|resolved|all] [--today YYYY-MM-DD]
harnessy jarvis tasks followup resolve --id UUID [--note TEXT]
```

`list` returns open items (and carried items, which stay `todo`). Pass
`--include-done` to include done and dropped.

`ingest` reads a daily brief, assigns a stable UUID the first time a title is
seen, and writes a sidecar `DD-daily-brief.tasks.json` next to the brief so a
later scrape can keep the same IDs. The morning `harnessy jarvis life daily`
run does this automatically after a brief is published.

## Edit, snooze, chase and pin

These commands change one stored item. Each command sends the change to the
hosted store first. If the hosted store is not reachable, the command applies
the change to the local cache and puts it in the sync queue. The output is
`{ "ok": true, "item": {...}, "mode": "remote" | "queued" | "local", "revision": N }`.
`mode` is `local` when no sync is set up: the change is in the local file only.
If the token file is absent or empty, the command fails with `missing_token`
and writes nothing.

`edit` changes the fields that you give.

- `--due` sets the due date and records that you set it (`dueAuthority` is
  `human`). Use `--authority candidate` for a date that is not confirmed.
- `--clear-due` removes the due date and its authority.
- `--status` accepts `todo`, `doing` and `waiting`. Use `outcome` or
  `followup resolve` to close an item.
- `--importance none` removes the importance.
- An empty value (`--owner ""`) removes the owner, project, link or waiting-on text.
- A new title sets `editedAt`. After that, brief ingest keeps your title.
- An edit that changes nothing does not change the revision.
- A done or dropped item accepts `--title` and `--link` only. Other flags give
  `task_closed`.
- The limits are the limits of `add`: title 300 characters, owner 64,
  waiting-on 120, link `http://` or `https://`.

`snooze` sets `snoozedUntil`. `tomorrow` and `monday` use the calendar of
Africa/Lagos. `monday` is the next Monday after today. `--clear` removes the snooze.

`chased` records that you chased the item today. It sets `chasedAt` to today
and adds 1 to `chaseCount`. Only a later day counts: a second `chased` on the
same day, or a replay of an earlier day, changes nothing. A day later than
tomorrow (Africa/Lagos) is refused with `invalid_chased`. The command sends
today; the one day of tolerance is for two clocks that differ at midnight. It also snoozes the item for 2 days. Use `--snooze-days N` for a
different number of days, or `--snooze-days 0` for no snooze.

`pin` sets `manualPriority` (0 to 10000, lower numbers first) and
`pinExpiresAt`. The pin lasts 7 days, or `--days N` days. `unpin` removes both.
A pin does not change the stored `priority`. A `pinExpiresAt` in the past is
refused with `invalid_pin`.

An edit cannot remove the owner of a delegated item (`owner_required`).

Refusals include `nothing_to_edit`, `invalid_edit`, `invalid_title`,
`invalid_owner`, `invalid_due`, `invalid_due_authority`, `invalid_status`,
`invalid_importance`, `invalid_snooze`, `invalid_priority`, `invalid_pin`,
`invalid_chased`, `owner_required`, `task_closed`, `task_missing` and
`service_too_old`.

There is no command that deletes an item. Use the `dropped` outcome. For 14
days after the drop, ingest does not create the same item again and does not
reopen it. `ingest` gives the number of such items in `tombstoned`. The 14
days start at the drop: a later title, link or priority change on the dropped
item keeps its `updatedAt` and does not extend them.

## Item fields added for reminders

Each item has these fields in addition to the earlier fields. The file stays
at schema version 1. An item written by an earlier version reads with the
default values, and a read does not change the file.

| Field            | Meaning                                                              | Default |
| ---------------- | -------------------------------------------------------------------- | ------- |
| `dueAuthority`   | Who set `due`: `human` (confirmed) or `candidate` (taken from text). | `null`  |
| `snoozedUntil`   | Reminders are silent until this day.                                 | `null`  |
| `chasedAt`       | The last day you chased the item.                                    | `null`  |
| `chaseCount`     | The number of days on which you chased it.                           | `0`     |
| `manualPriority` | The pinned rank.                                                     | `null`  |
| `pinExpiresAt`   | The time at which the pin ends.                                      | `null`  |
| `importance`     | `I1` to `I4`.                                                        | `null`  |
| `editedAt`       | The time of your last title edit.                                    | `null`  |
| `captureKind`    | `action`, `summary` or `transcript` for a meeting item.              | `null`  |

`add` and `followup add` store a `--due` date with `dueAuthority: "human"`.
A due date that ingest takes from a brief is stored as `candidate`.

The reader keeps an item key that it does not know when the value is a string,
a number, a boolean or null, the key and value are smaller than 256 bytes, and
the item has at most 16 such keys. A larger or nested value makes the store
unreadable, as before.

## Sync, old services and local copies

`harnessy jarvis tasks sync` prints
`{ "ok": true, "revision", "replayed", "remaining", "pulled", "rejected" }`.
It adds `heldBack` and `rejectedQuarantined` in the cases below.

Install order: install a new release on the Mac first, then deploy the task
service. The new Mac release works with the old service for every earlier
operation. An old Mac release cannot install the items that the new service
sends, so its commands fail after the write has arrived on the service.

- **Timeout.** A request to the hosted store has 10 seconds. A slower answer
  counts as "not reachable": the change is applied to the cache and queued.
- **Old service.** Before the client sends an edit, it reads `GET /v1/health`.
  The answer is `{ "ok": true, "api": 2, "build": "...", "capabilities": ["edit", "promote"] }`
  (plus `"priority-batch"` when that route is on). If the service does not list
  the capability, a new `edit` fails with `service_too_old` and a `message`
  that names the capability. Nothing is written. An edit that is already in
  the queue does not block other work: a sync sends the changes before it,
  keeps the edit and every change after it in the queue (the order is kept),
  and reports `"heldBack": { "count": N, "missing": ["edit"] }`. A new change
  of another kind is then applied to the cache and queued behind them, and
  its output also has `heldBack`. Deploy a newer task service, then run the
  sync again.
- **Rejected changes.** If the hosted store refuses one queued change with a
  code that means "this change can never succeed" (a validation code such as
  `invalid_title`, or `task_missing`, `task_closed`, `owner_required`,
  `duplicate_id`), the sync moves that change to `tasks-sync-rejected.json`
  next to `tasks.json` and continues with the other changes. Each entry has
  the change, the error `code`, a `message` and the time (`at`). The file has
  mode `0600`. Every other failure keeps the queue for the next sync: a
  network failure, a proxy error page, a 401, a busy or full store, a server
  error and a code that this version does not know.
  - Each write command and `sync` give the number in `rejected`.
  - `tasks list` and `followup list` always add `rejectedWarning` and print
    one line to stderr while the file has entries. The `showSyncFailure`
    setting does not turn this off.
  - `harnessy jarvis tasks rejected list` prints each entry: `op`, a short
    `description`, `code`, `message` and `at`.
  - `harnessy jarvis tasks rejected clear --confirm` moves the file to
    `tasks-sync-rejected.<UTC time>.json`. It deletes nothing.
  - If a change in the file later succeeds, the sync removes its entry.
  - An entry with `task_closed` for an item that is already closed can be a
    harmless repeat of a change that the service already has.
  - `harnessy jarvis tasks queue list` prints the waiting changes in order:
    `position`, `op`, a short `description` and `queuedAt` (always `null`: the
    queue does not record the time).
  - If the service refuses the first waiting change again and again with a
    failure that is not on the list (for example `tasks_full`), it blocks the
    queue. `harnessy jarvis tasks queue reject-first --confirm` moves that one
    change to the rejected file with code `moved_by_user`. It deletes nothing.
  - If the file is damaged, the sync moves it to
    `tasks-sync-rejected.damaged-<UTC time>.json`, starts a new file and
    gives the path in `rejectedQuarantined`.
- **Items that the service already has.** A change that was queued offline can
  create an item that the service already holds under another id. The service
  then returns its own item. The sync sends each later queued change for that
  item with the id of the service, and a change that stays in the queue is
  rewritten with that id. After the sync the cache has only the item of the
  service.
- **Safety copies.** A sync replaces the cache with the hosted copy. If the
  cache has changes that were never queued, also when the queue holds other
  changes, the sync first copies the cache to
  `tasks.json.pre-sync-<UTC time>` (mode `0600`), for example
  `tasks.json.pre-sync-20261201T101502123Z`. The five newest copies are kept.
  If the copy cannot be written, the sync stops with `pre_sync_copy_failed`
  and does not replace the cache. The file `tasks.json.last-install.json`
  records the cache as the last sync or the last queued change left it; do
  not edit it. A sync of queued changes only makes no copy.
  - `sync` and each write command give the path of a new copy in `safetyCopy`.
  - For 7 days after a copy, `tasks list` and `followup list` add
    `safetyCopyWarning` (`count`, `newest`, `message`) and print one line to
    stderr. The `showSyncFailure` setting does not turn this off.
- **Priority changes in the portal while changes wait.** The portal refuses a
  priority or order change with `sync_pending_edits_first` while the sync
  queue has any entry, also an entry that waits for a newer service. The
  priority request must name the exact revision and order of the service, and
  the cache is ahead of the service while changes wait. Deploy the newer
  service and sync, or move the waiting change with `queue reject-first`.

## The portal Tasks page

The Tasks page sends each change to `POST /v1/tasks/action` of the portal. The
portal uses the same sync settings as the CLI (`HARNESSY_TASKS_ENDPOINT` and
`HARNESSY_TASKS_TOKEN_FILE`, or `~/.config/harnessy/tasks-sync.json`).

The actions are `add`, `insert`, `complete`, `outcome`, `resolve`, `edit`,
`setPriority`, `reorder` and `sync`. The answer of a change has `mode`:

| `mode`   | Meaning                                                                  |
| -------- | ------------------------------------------------------------------------ |
| `remote` | The hosted store saved the change. The cache holds the hosted copy.      |
| `queued` | The hosted store was not reachable. The cache has the change, and the queue holds it for the next sync. |
| `local`  | Task sync is not set up. The change is in the local store only.           |

- `add` and `insert` accept an `id` (a UUID). The Tasks page makes one ID for
  each entry. If a submission fails, the page keeps the entry and sends the
  same ID again, so the store keeps one item. If the request has no `id`, the
  portal makes one. A replay of the queue cannot make a second item.
  `insert` sends the position in the same change as the item.
- When you act on a row that comes from a Markdown file, the portal first
  stores that row on the hosted store with its source (a `promote` change).
  Then it applies your action to the stored item. A second action on the same
  row uses the stored item. If the hosted store was not reachable for the
  `promote` change, the portal queues your action immediately and does not
  try the network again in that request.
- The portal runs changes and syncs one after another. Requests that arrive
  together wait for their turn.
- `edit` has `{ "action": "edit", "id": "...", "set": { ... } }`. `set` has the
  fields of `harnessy jarvis tasks edit`.
- `sync` runs a sync and answers
  `{ "ok": true, "pulled", "replayed", "rejected", "remaining", "revision", "heldBack", "rejectedQuarantined", "safetyCopy" }`.
  `heldBack` is `{ "count", "missing" }` or `null`. `rejectedQuarantined` is
  the path of a damaged rejected file that the sync moved, or `null`.
  `safetyCopy` is the path of the copy that this sync made, or `null`. The
  answer of a change has `rejectedQuarantined` and `safetyCopy` only when
  they apply.
- The answer of a change also has `rejected` (the number of queued changes
  that the hosted store refused during this change). It has `heldBack` when
  the change is queued behind a change that waits for a newer task service.
  That answer is a success.
- `setPriority` and `reorder` are saved only on the hosted store. They are
  refused when the hosted store is not reachable or when changes are queued.

If the hosted store refuses a change, the answer is an HTTP 4xx status with the
error code, and nothing is queued. `service_too_old` and `sync_unauthorized`
(the hosted store refused the token) have the status 409 and a `message`. An
`edit` gets `service_too_old` only when the hosted store cannot take that
edit. If the hosted store has an error, a sync cannot reach it, or the token
file is absent or empty (`missing_token`), the status is 503.

The tasks tile of `GET /v1/tasks` has a `sync` object:

| Field          | Meaning                                                                 |
| -------------- | ----------------------------------------------------------------------- |
| `configured`   | `false` when task sync is not set up.                                    |
| `lastSyncedAt` | The time of the last complete sync, from `<tasksFile>.last-sync.json`, or `null`. |
| `pending`      | The number of changes in the queue.                                      |
| `rejected`     | The number of changes in `tasks-sync-rejected.json`. `harnessy jarvis tasks rejected list` shows them. |
| `heldBack`     | `{ "count", "missing" }` for queued changes that wait for a newer task service, or `null`. |
| `safetyCopies` | `{ "count", "newest" }` for the safety copies of the last 7 days, or `null`. `newest` is the time in the file name. |
| `lastError`    | `{ "code", "at" }` for the last failed write or sync of the portal, or `null`. |
| `revision`     | The revision of the local store.                                         |

The portal keeps `lastError` and `heldBack` in memory. A change or a sync that
reaches the hosted store clears `lastError` and sets `heldBack` again. A
restart of the portal clears both, so `heldBack` is `null` until the next
change or sync. The code of `lastError` is `unreachable` when a change was
queued because the hosted store did not answer.

## Follow-ups

A follow-up is a store item with `kind: "followup"`: something you are waiting
on from someone, or owe someone. Besides the task fields (`owner` is the
counterparty, `due`, `priority`, `project`) it has:

| Field        | Meaning                                                        |
| ------------ | -------------------------------------------------------------- |
| `waitingOn`  | What or whom it waits on (up to 120 characters).               |
| `link`       | An `http://` or `https://` link to the thread, doc or ticket.  |
| `resolvedAt` | When it was resolved (ISO time), or `null`.                    |
| `resolution` | The note left when resolving (up to 500 characters), or `null`. |

Items written before follow-ups read as `kind: "task"` with these fields
`null`; the file stays at schema version 1. A follow-up added with
`--waiting-on` starts as `waiting`, otherwise `todo`. Lines under Current
Follow-Ups in reminders are shown as follow-ups too.

`followup list` prints `{ "view", "today", "count", "overdue", "items" }`:

- `open` (default): open follow-ups by priority (lower first), then due date
  (undated last), then list order.
- `overdue`: open follow-ups whose due date is before `today` (default: today
  in Africa/Lagos), in the same order.
- `resolved`: done or dropped follow-ups, most recently resolved first.
- `all`: every follow-up.

`followup resolve` marks it `done` with `resolvedAt` and the optional note. A
follow-up closed as done or dropped by an outcome also records `resolvedAt`
(the first time is kept).
Resolving again with the same note changes nothing. Carrying or delegating a
resolved item reopens it and clears the resolution. Refusals include
`invalid_link`, `invalid_waiting_on`, `invalid_resolution`, `invalid_view` and
`task_missing`.

For the 08:00 and 13:00 check-ins, `followup list --view overdue` gives the
chase list and `followup list` the full open list, both as JSON.

## Close-out (for the 18:30 routine)

Outcomes map as follows:

| Outcome     | Store status | Other fields                          |
| ----------- | ------------ | ------------------------------------- |
| `done`      | `done`       |                                       |
| `carried`   | `todo`       | `outcome=carried`, `carriedFrom=date` |
| `dropped`   | `dropped`    |                                       |
| `delegated` | `waiting`    | `owner` (required)                    |

The input is JSON, a file path or `-` for stdin. The batch is all-or-nothing
and refuses a duplicate id in one payload. Already-recorded matching outcomes
are left unchanged (idempotent).

```
harnessy jarvis tasks closeout --input outcomes.json
```

```
harnessy jarvis tasks closeout --input - --write-note <<'JSON'
{
  "date": "2026-11-27",
  "outcomes": [
    { "id": "<uuid>", "outcome": "done" },
    { "id": "<uuid>", "outcome": "carried" },
    { "id": "<uuid>", "outcome": "dropped" },
    { "id": "<uuid>", "outcome": "delegated", "owner": "Seyi" }
  ],
  "followups": [
    { "title": "Signed SOW", "owner": "Tjaart", "waitingOn": "signature", "due": "2026-11-30", "priority": 10, "link": "https://mail.example.com/thread/1" }
  ],
  "resolve": [
    { "id": "<uuid>", "note": "Paid on 27 Nov." }
  ],
  "note": "Optional narrative for the followup note."
}
JSON
```

`followups` (create) and `resolve` are optional and go in the same
all-or-nothing write as `outcomes`; `outcomes` may be left out when only these
are given. An id may appear once across `outcomes` and `resolve`. Replaying a
payload is safe: a follow-up with the same title and counterparty that is still
open, or was created on that close-out date, is not added again and counts in
`unchanged`.

`--write-note` appends the `note` field (or `--note`) under
`{target}/.jarvis/context/private/{FLOW_USER|USER}/notes/YYYY/Mon/DD.md` in the
same shape as `jarvis note -c followup`. `{target}` defaults to the current
directory. The Tasks page never writes that file.

A successful close-out looks like:

```json
{
  "ok": true,
  "updated": [ { "id": "...", "status": "done", "outcome": "done" } ],
  "unchanged": 0,
  "created": [ { "id": "...", "kind": "followup", "status": "waiting" } ],
  "notePath": "/Users/julian/Code/.jarvis/context/private/julian/notes/2026/Nov/27.md"
}
```

`notePath` is present only when `--write-note` was passed. If the outcomes were saved but the note could not be written, the command still returns `ok: true` with the outcomes and adds `"noteError": "note_unwritable"`; fix the note location and add the note by hand rather than re-running the close-out. Use `--tasks-file`
when the routine should not rely on the default path.
