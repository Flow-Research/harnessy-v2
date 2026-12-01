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
`{ "ok": true, "item": {...}, "mode": "remote" | "queued", "revision": N }`.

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
and adds 1 to `chaseCount`. A second `chased` on the same day does not add
again. It also snoozes the item for 2 days. Use `--snooze-days N` for a
different number of days, or `--snooze-days 0` for no snooze.

`pin` sets `manualPriority` (0 to 10000, lower numbers first) and
`pinExpiresAt`. The pin lasts 7 days, or `--days N` days. `unpin` removes both.
A pin does not change the stored `priority`.

Refusals include `nothing_to_edit`, `invalid_edit`, `invalid_title`,
`invalid_owner`, `invalid_due`, `invalid_due_authority`, `invalid_status`,
`invalid_importance`, `invalid_snooze`, `invalid_priority`, `invalid_pin`,
`task_closed`, `task_missing` and `service_too_old`.

There is no command that deletes an item. Use the `dropped` outcome. For 30
days after an item is dropped, brief ingest does not create the same item
again and does not reopen it.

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

- **Timeout.** A request to the hosted store has 10 seconds. A slower answer
  counts as "not reachable": the change is applied to the cache and queued.
- **Old service.** Before the client sends an edit, it reads `GET /v1/health`.
  The answer is `{ "ok": true, "api": 2, "build": "...", "capabilities": ["edit", "promote"] }`
  (plus `"priority-batch"` when that route is on). If the service does not list
  the capability, the command fails with `service_too_old` and a `message`
  that names the capability. The queue and the cache do not change. Deploy a
  newer task service, then run the sync again.
- **Rejected changes.** If the hosted store refuses one queued change for a
  reason that a retry cannot solve (for example `task_missing` or
  `task_closed`), the sync moves that change to `tasks-sync-rejected.json`
  next to `tasks.json` and continues with the other changes. Each entry has
  the change, the error `code`, a `message` and the time (`at`). The file has
  mode `0600`. The sync result gives the number in `rejected`. A network
  failure, a 401, a busy store or a server error does not move a change; the
  queue stays and the next sync tries again.
- **Safety copies.** A sync replaces the cache with the hosted copy. If the
  cache has changes that were never queued, the sync first copies the cache to
  `tasks.json.pre-sync-<UTC time>` (mode `0600`), for example
  `tasks.json.pre-sync-20261201T101502123Z`. The five newest copies are kept.
  If the copy cannot be written, the sync stops with `pre_sync_copy_failed`
  and does not replace the cache. The file `tasks.json.last-install.json`
  records what the last sync wrote; do not edit it.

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
