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
harnessy jarvis tasks focus [--format json|text] [--at INSTANT] [--owner-names NAMES]
harnessy jarvis tasks digest [--slot morning|midday|evening|now] [--format text|json] [--at INSTANT] [--owner-names NAMES] [--send [--channels desktop,push] [--force] [--scheduled]]
harnessy jarvis tasks reminders status
harnessy jarvis tasks schedule plan|install --cli-entry PATH [--apply]
harnessy jarvis tasks health [--format json|text]
harnessy jarvis tasks ingest --brief PATH [--date YYYY-MM-DD]
harnessy jarvis tasks add --title TEXT [--owner NAME] [--due YYYY-MM-DD] [--project NAME] [--priority N] [--index N]
harnessy jarvis tasks edit --id UUID [--title TEXT] [--owner NAME] [--due YYYY-MM-DD | --clear-due] [--authority human|candidate] [--project NAME] [--link URL] [--waiting-on TEXT] [--status todo|doing|waiting] [--importance I1|I2|I3|I4|none]
harnessy jarvis tasks snooze --id UUID --until YYYY-MM-DD|tomorrow|monday
harnessy jarvis tasks snooze --id UUID --clear
harnessy jarvis tasks chased --id UUID [--snooze-days N]
harnessy jarvis tasks pin --id UUID --priority N [--days N]
harnessy jarvis tasks unpin --id UUID
harnessy jarvis tasks capture-note --note PATH [--apply] [--dry-run] [--owner-names NAMES]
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

## Focus and digest

`focus` and `digest` show which open items need you now. The two commands
sync first, like `tasks list`: the sync sends the changes that wait in the
queue and can replace the local copy. Then they read the local copy. They
change no item themselves, they do not save the rank, and they send no
notification.

```
harnessy jarvis tasks focus --format text
harnessy jarvis tasks digest --slot morning
harnessy jarvis tasks digest --slot now --format json
```

`focus` prints every group with all its rows. The default format is JSON.
`digest` prints the reminder text for one time of the day. The default slot is
`now` and the default format is text. A day is a calendar day in Africa/Lagos.

`--at` sets the time to evaluate. It must be an ISO 8601 time with a time zone
and a real date, for example `2026-12-01T08:00:00+01:00`. A value such as
`2026-02-30T09:00:00Z` is refused with `invalid_at`. The default is the
current time.

### Whose item it is

Each item is yours, another person's, or has no known owner.

- Yours: the owner is one of your names. A plain task from the daily brief,
  or one that you added, is also yours when it has no owner.
- Another person's: the owner is a different name. A follow-up with no owner
  is also another person's when it has `waitingOn` or the status `waiting`.
- Not known: all other items, for example a follow-up with no owner and no
  `waitingOn`.

Your names come from the first of these sources that gives a name. The
sources are not joined.

1. The option `--owner-names` (names with commas between them).
2. `ownerNames` in `~/.config/harnessy/tasks-sync.json` (a list of strings).
3. The environment variable `HARNESSY_TASKS_OWNER_NAMES` (names with commas
   between them).
4. Your login name (`FLOW_USER`, then `USER`).

Set `ownerNames` to your full name on each machine, for example
`"ownerNames": ["Julian Duru"]`. The login name is different on each machine,
so it is only a last resort. When the names come from the login name, or
there is no name, the result has the warning `owner_names_not_configured`
and the text has the line "Owner names are not set. Items may be sorted
under the wrong person." The result gives the source in `ownerNamesSource`:
`flag`, `config`, `env`, `login` or `none`.

An owner matches a name by these rules:

- The same text matches. Upper and lower case are the same, and extra spaces
  are ignored.
- An owner of one word matches a name that starts with that word. The owner
  `Julian` matches the name `Julian Duru`.
- A name of one word does not match an owner of two or more words. The name
  `julian` does not match the owners `Julian Okafor` or `Julian Duru`.
- An owner that names more than one person, such as `Julian and Seyi`, is
  another person's item unless the full text is one of your names.
- An owner of two words matches when one word is equal and the other is an
  initial. `Julian D`, `Julian D.` and `J. Duru` match the name `Julian
  Duru`. `Julian O.` does not.
- The owners `me`, `I`, `myself` and `self` are always you.

Before the comparison, each text gets one spelling: accents typed in two
ways become equal, a `@` in front is removed, punctuation at the start and
the end is removed, and one note in brackets at the end is removed. So
`@julian` and `Julian Duru (CEO)` match the name `Julian Duru`.

The system does not know any other spelling of your name, such as a short
name or a second language. Add each such spelling to `ownerNames`. If you do
not, your item shows as another person's item.

### The groups

Each open item that is not snoozed is in one group, and only one: the first
group whose rule it meets. Only items with the status `todo`, `doing` or
`waiting` are used.

| Group            | Rule                                                                                          |
| ---------------- | --------------------------------------------------------------------------------------------- |
| `overdue`        | Yours, with a confirmed due date before today.                                                |
| `dueToday`       | Yours, with a confirmed due date of today.                                                    |
| `chase`          | Another person's, with a due date before today. The date can be unconfirmed.                  |
| `nextUp`         | Yours and not in a group above. The 7 items with the best rank.                               |
| `needsAttention` | The item needs an owner, a date, or a confirmation of its date. See below.                    |
| `new`            | Created since the start of yesterday and not in a group above.                                |
| `waiting`        | Another person's and on track: the confirmed due date is today or later, or it is a follow-up with no date that is at most 7 days old. |
| `later`          | Yours, with a confirmed due date after today, and not in the 7 items of `nextUp`.             |

An item in `needsAttention` has a `needs` field:

- `owner`: the owner is not known. When such an item also has a confirmed due
  date before today, its reason is "Owner unknown, 11 days late" and it comes
  first in the group.
- `date`: the item has no due date, or its due date is not a real calendar
  day (for example `2026-02-30`). One of yours with no date is here when it
  is not in `nextUp`. Another person's follow-up with no date is here when it
  is older than 7 days. The system does not make a due date for you.
- `confirm-date`: the due date is unconfirmed, and the item is not in a group
  above.

A snoozed item is in no group until its `snoozedUntil` day. A `snoozedUntil`
value that is not a real calendar day does not snooze.

`counts` gives the number of rows in each group, `open` (all open items),
`snoozed`, and `unplaced`. `unplaced` is the number of open items that are
not snoozed and are in no group. It is always 0.

A row with `isNew: true` was created since the start of yesterday. A pinned
item of another person stays in its group. It comes first there, and its
reason ends with ", pinned".

`dueTomorrow` is a second list: your items with a confirmed due date of
tomorrow. Each of its rows is also in a group.

### The snapshot ID

`snapshotId` is a sha256 of the view: the day, the version of the rules, the
rows of each group in order, the IDs in `dueTomorrow`, the counts and the
warnings of the result. For each row it uses the item ID, the rank, the
reason, the title, the other person, the quadrant, the due date and the pin.
The same ID means the same groups, order, ranks, reasons, titles and
warnings. The store revision is a different field, `revision`. It is not a
part of the ID.

### The rank

The rank is the number from the priority engine. A lower number comes first.
A stored item gets these points:

| Fact                                         | Points                                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Confirmed due date, in days from today       | -7 to +1: 700. +2 to +3: 550. +4 to +7: 350. +8 to +14: 150. -14 to -8: 500. Older: 200.     |
| Unconfirmed due date                         | 0                                                                                          |
| The item is yours                            | 250. A follow-up of yours that waits on a person: 100.                                     |
| The item comes from a meeting                | 180                                                                                        |
| The item comes from the brief, or you added it | 80                                                                                       |
| Age                                          | 10 for each full week since the item was created, to a maximum of 100.                     |

Another person's item and an item with no known owner get no points. A due
date that is not a real calendar day gives no points.

The points are subtracted from the top of a range. The range is 0 to 2499
when the item is urgent and has an `importance`, 2500 to 4999 when it only has
an `importance`, 5000 to 7499 when it is only urgent, and 7500 to 10000 for
all other items. An item is urgent when it is yours and its confirmed due date
is not more than 14 days in the past and not more than 3 days in the future.

A pin (`tasks pin`) replaces the computed rank until the pin ends. The rank is
computed again on each read. It is never written to the `priority` field.

### How a date becomes confirmed

A due date is confirmed when a person set it. `add --due`, `followup add
--due` and `edit --due` store the date with `dueAuthority: "human"`. A date
that the system took from text has `dueAuthority: "candidate"`. An unconfirmed
date gives no points, does not make an item overdue, and shows as "Date
unconfirmed". To confirm it:

```
harnessy jarvis tasks edit --id UUID --authority human
```

A due date with no `dueAuthority` was stored before the field existed. It
counts as confirmed, because only a person could set a date then.

### The reason phrases

Each row has one `reason` phrase and a fixed `reasonCode`.

| Code                 | Phrase                                                          |
| -------------------- | --------------------------------------------------------------- |
| `overdue`            | "Overdue 3 days"                                                |
| `due_today`          | "Due today"                                                     |
| `due_soon`           | "Due tomorrow", "Due in 4 days"                                 |
| `other_late`         | "Seyi is 5 days late", "Seyi is 5 days late, date unconfirmed"  |
| `pinned`             | "Pinned until 8 Dec", "Pinned"                                  |
| `yours_meeting`      | "Yours, from a meeting"                                         |
| `yours_brief`        | "Yours, from the daily brief"                                   |
| `yours`              | "Yours"                                                         |
| `no_date`            | "No date for 9 days"                                            |
| `date_invalid`       | "Date is not valid"                                             |
| `owner_unknown`      | "Owner unknown"                                                 |
| `owner_unknown_late` | "Owner unknown, 11 days late"                                   |
| `date_unconfirmed`   | "Date unconfirmed"                                              |
| `waiting_dated`      | "Waiting on Seyi, due 9 Dec", "Waiting on Seyi, due today"      |
| `waiting_undated`    | "Waiting on Seyi, no date yet"                                  |
| `new`                | "Added today", "Added yesterday"                                |

For another person's item, the name is the owner. When there is no owner, the
name is the `waitingOn` text. When there is neither, the name is "Someone".

When an item has a due date that is not confirmed, the phrase ends with
", date unconfirmed", for example "Yours, from a meeting, date unconfirmed".

### What each digest slot shows

| Slot      | Content                                                                                                   |
| --------- | --------------------------------------------------------------------------------------------------------- |
| `morning` | Overdue, due today, to chase, up to 3 late items that have no owner, the first 3 of next up, the number of items in `needsAttention`, the number of new items. |
| `midday`  | Overdue items that are at most 3 days late, items due today, and chase items that are new to chase.       |
| `evening` | Overdue items, items due today, your items with a confirmed due date of tomorrow, and the chase list.     |
| `now`     | The same content as `morning`.                                                                            |

A chase item is new to chase when its due date was yesterday, or when it was
created since 08:00 today. An edit does not make an old chase item new.

The text is plain, with no Markdown. The first line gives the counts, for
example `2 overdue · 1 due today · 3 to chase · 4 waiting on others`. It says
"Nothing ..." only when each counted group of the slot is empty. The morning
line also counts the late items that have no owner.

The `waiting` and `later` groups are not listed. The morning text gives the
number of `waiting` items in the first line. Under "Next up", the line
`+N more of yours` counts each of your open items that is not snoozed and
that the text does not list: the other items of `nextUp`, the items of
`later`, and your items in `new` and `needsAttention`. `counts.mineOpen`
gives the number of your open items that are not snoozed.

A group shows at most 5 items, then `+N more`. A title longer than 80
characters is cut between whole characters. The last line gives the store
revision and the first 8 characters of the snapshot ID.

The JSON output has `slot`, `title`, `summary`, `empty`, `lines`, `text`,
`push`, `warnings` and the full `focus` result. `empty` is `true` when the
slot has no line that you must act on. A count of waiting items, new items
or items that need a date does not make a slot not empty.

`push` is for a phone notification. It has a `title` and a `body`. The body is
the first line and at most 6 item lines, in at most 900 bytes. When there is
a warning, the last line of the body is `Check: ...`, for example `Check:
owner names not set; sync failed`. Item lines are removed from the end to
make room for it. The first line always stays. The body does not carry the
`link`, `project` or source reference fields. A title or a `waitingOn` text
is free text, so it can contain a web address that you typed there. A sender
must use `push`. It must not send the `focus` result.

### Warnings

`focus` and `digest` sync before they read, as `list` does. A reminder must
not look complete when it is not, so these two commands always tell you about
a problem. The `showSyncFailure` setting does not change this.

| Problem                         | Text line before the last line                                                            | JSON                                      | Exit code |
| ------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------- | --------- |
| The sync failed                 | "Sync failed (unreachable). Showing the local copy from 1 Dec, 14:05 Lagos time."         | `syncWarning`, and `sync_failed` in `warnings` | 0    |
| The sync config is not valid    | "The sync config is not valid. Tasks were not synced. Showing the local copy."            | `sync_config_invalid` in `warnings`       | 0         |
| The owner names are not set     | "Owner names are not set. Items may be sorted under the wrong person."                    | `owner_names_not_configured` in `warnings` | 0        |
| The service refused a change    | "1 task change was refused by the task service and not saved there. Run: harnessy jarvis tasks rejected list" | `rejectedWarning`             | 0         |
| A local change was set aside    | "A local task change that was never sent to the task service was set aside before a sync replaced the local file. The copy is: PATH" | `safetyCopyWarning` | 0 |
| There is no task store file     | "No task store was found at PATH." This is the only line.                                 | `ok: false`, error `tasks_store_missing`  | 1         |

When the local copy has never synced, the line says "from an unknown time".

For a refused change, the `Check:` line of the push body says `local changes
refused`. For a change that was set aside, it says `local change set aside`
for 7 days after the copy was made.

When the sync gets the new copy but local changes still wait in the queue,
the line is "Sync incomplete: 2 local changes not yet sent." The JSON then
has `sync_incomplete` in `warnings`, and `syncWarning` has the kind `queue
pending` and the number in `pending`.

### Priority preview without an evidence file

`harnessy jarvis tasks priority` scores an item that has no entry in the
evidence file from the same stored facts. An entry in the evidence file still
replaces the stored facts for its item. `--apply` still refuses to write while
an open item has no reviewed evidence.

## Reminders

A reminder is the digest of one slot, sent as a notification. The Mac shows a
desktop notification. The task service on the server sends a push to the
phone. Each reminder goes only to you. Harnessy never sends a reminder, or
any other message, to another person.

### What is sent at each slot

All times are Africa/Lagos times.

| Slot    | Time  | Content                                                              | Sent                          |
| ------- | ----- | -------------------------------------------------------------------- | ----------------------------- |
| Morning | 08:00 | Overdue, due today, to chase, late with no owner, 3 items of next up | Always                        |
| Midday  | 13:00 | Overdue for at most 3 days, due today, new to chase                  | Only when the digest has an item |
| Evening | 18:30 | Overdue, due today and still open, due tomorrow, to chase            | Always                        |

- The title is the digest title, for example "Tasks this morning · 1 Dec".
- The desktop body has the summary line and at most 3 item lines. A click
  opens the Tasks page of the portal (`http://127.0.0.1:8790/#/tasks`).
- The push body has the summary line and at most 6 item lines, in at most 900
  bytes. A push has a click target only when you set a portal URL that a
  phone can open. An address on the Mac itself is left out.
- A reminder contains task titles. A token in a known format, a long random
  string and a password inside a web address are replaced with `<redacted>`.
  Your home folder is shown as `~`. Other text of a title is not changed.

The morning digest has one more line when something is broken:
"Needs a look: 2 refused changes; daily brief job failed (exit 1)." It names
changes that the task service refused, and each scheduled job (daily brief,
Fathom poll, a reminder) whose last run did not end with status 0. It also
names a phone reminder that failed on the server today or yesterday, when the
Mac can ask the server. In a notification the same facts are in the "Check:"
line. A failed sync has its
own line in every slot. The server does not know the jobs of the Mac, so the
push from the server does not have this line.

### Sent once

Each reminder has a key: the day, the slot and the channel, for example
`2026-12-01:morning:desktop`. A key is sent at most once. The keys are in
`reminders-state.json`, next to `tasks.json`. The file has mode 0600. It holds
times, snapshot IDs, attempt counts and codes. It holds no task text. Keys
older than 14 days are removed.

Each key ends in one of these states:

| State         | Meaning                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------- |
| `sent`        | The reminder was sent and the notifier confirmed it                                       |
| `unconfirmed` | The reminder may have arrived, and no answer came. It is recorded as sent and is never sent again |
| `empty`       | The midday digest had no item. Nothing was sent                                           |
| `too_late`    | The slot was over. Nothing was sent                                                       |
| `failed`      | Every attempt was refused, or the slot ended after a refused attempt                      |

- A failure where the reminder certainly did not arrive is tried again. This
  is a refusal by ntfy (HTTP 401, 403, 404, 429 or another 4xx), a connection
  that was never made, a connect timeout, a TLS certificate that was refused,
  a missing setting, or a desktop notifier that did not start. The next attempt comes at least 1 minute later. After 10 attempts the
  key is `failed`.
- A failure where the reminder may have arrived is `unconfirmed` at once.
  This is a timeout, a network error after the request was sent, an HTTP 5xx
  answer or a redirect. One reminder that is possibly missed is better than
  the same reminder each minute.
- One channel that fails does not stop the other channel.
- If the state file cannot be read or written, nothing is sent.
- Two runs at the same time are safe. A run marks a key as "in progress"
  before it sends. A second run for the same key then sends nothing and
  reports `in_progress`. A mark that is older than 2 minutes has no result:
  that key becomes `unconfirmed`, also when it has a refused attempt on
  record. A run waits up to 15 seconds for the state file when another run
  uses it.
- The status that you see is worked out when you read it. The Mac job of a
  slot runs once a day, so no later run can close a key. A key with a refused
  attempt and no result is shown as `retrying` while its slot is open, and as
  `failed` when the next slot started or the day ended. A send in progress for
  more than 2 minutes is shown as `unconfirmed`, also after a refused attempt. A read never changes the
  state file.

### The late rule

A job can start late, for example when the Mac was asleep at 08:00.

| When the run starts                                   | Result                                         |
| ----------------------------------------------------- | ---------------------------------------------- |
| Before the time of the slot                           | Nothing is sent and nothing is recorded (`not_due`) |
| At most 20 minutes after the time of the slot         | Sent                                           |
| More than 20 minutes after, before the next slot      | Sent, with " (late)" after the title           |
| At or after the time of the next slot                 | Not sent. Recorded as `too_late`               |

The next slot of the morning is 13:00, and of midday 18:30. The evening
reminder can be sent until 23:59.

### A Mac in another time zone

launchd starts each job at 08:00, 13:00 and 18:30 in the time zone of the
Mac. The jobs run with `--scheduled`, which tells the command that its
schedule started it. The command then uses the clock of the Mac in place of
the Lagos clock, with the same rules:

- The slot times are 08:00, 13:00 and 18:30 on the clock of the Mac.
- The late rule and the too-late rule above apply to that clock.
- The key has the calendar day of the Mac.

On a Mac on Africa/Lagos time this is the Lagos clock, so nothing changes.

Example: the lid is closed before 18:30 and opens at 07:00 the next morning.
launchd then runs the missed evening job. 07:00 is before 18:30 of the new
day, so the job sends nothing and records nothing (`not_due`). The morning,
midday and evening reminders of the new day are sent at their times.

The dates inside the digest ("overdue", "due today") are always Lagos days.
The phone push from the server always uses Lagos time.

`tasks health` shows a warning (`timezone_not_lagos`) while the Mac is not on
Lagos time.

### Commands

```
harnessy jarvis tasks digest --slot morning|midday|evening --send [--channels desktop,push] [--force] [--scheduled]
harnessy jarvis tasks digest --send
harnessy jarvis tasks reminders status [--server]
harnessy jarvis tasks health [--format json|text]
harnessy jarvis tasks schedule plan --cli-entry PATH
harnessy jarvis tasks schedule install --cli-entry PATH [--apply]
```

- Without `--send`, `digest` only prints. It sends nothing.
- With `--send`, `digest` sends the reminder and prints one result for each
  channel: `sent`, `unconfirmed` with a code, `skipped` with a reason, or
  `failed` with a code. The default channel is `desktop`. `--format json`
  prints the result object. If a channel is `failed`, the exit code is 1.
- The skip reasons are `already_sent`, `already_skipped`, `gave_up` (the key
  is `failed`), `empty`, `too_late`, `not_due`, `in_progress` and
  `retry_wait` (the last attempt was less than 1 minute ago).
- `--force` is for a test by hand. It only sends. It does not count as the
  reminder of the slot: it does not read, write or clean the state file, so
  the real reminder is still sent at its time.
- `--send` with the slot `now` (the default slot) also only sends and records
  nothing. Use it to see a notification at once.
- `--at` with `--send` is refused unless you add `--force`. A real reminder
  always uses the real time.
- The desktop channel obeys the Harnessy notification mode. `NO_NOTIFY` or
  `HSY_NOTIFY=off` turns it off; the result is then `failed
  (notifications_off)`.
- The `push` channel on the Mac needs its own three settings:
  `HARNESSY_TASKS_NTFY_URL` (`https`, with no user name or password),
  `HARNESSY_TASKS_NTFY_TOPIC` and `HARNESSY_TASKS_NTFY_TOKEN_FILE`. Without
  them the command is refused with `push_not_configured` and nothing is sent.
  The general ntfy settings of Harnessy (`HSY_NOTIFY_NTFY_URL` and the
  settings file) are never used for task text.
- Use the `push` channel on the Mac only for a test. The server is the one
  sender of the scheduled push. The Mac and the server have separate state
  files, so the two together can send the same push twice.
- `--portal-url` or `HARNESSY_TASKS_PORTAL_URL` sets the click target of the
  desktop reminder. `--public-portal-url` or
  `HARNESSY_TASKS_PUBLIC_PORTAL_URL` sets the click target of a push. A click
  target must use `https`, or `http` to this machine only.

`reminders status` prints the keys of the last 3 days of this Mac. Each one
has a `status`: `sent`, `unconfirmed`, `failed`, `skipped` (with the reason
`empty` or `too_late`), `retrying` or `in_progress`, with one time, the
number of attempts and the last code.

`reminders status --server` prints the phone reminders of the task service
in the same form. It needs the sync endpoint and the token. It fails with
`server_reminders_unavailable` when the service does not answer or is too
old.

### Health

`harnessy jarvis tasks health` prints one report and changes nothing. It does
not run a sync. It checks that the task service answers and accepts the
token. It shows: that check, the last successful sync, the number of queued
and refused changes, the changes that wait for a newer service, recent safety
copies, the revision of the Mac cache, the revision, `api`, `build`,
`capabilities` and `reminders.enabled` of the service, the reminder keys of
the last 3 days of this Mac, the phone reminder keys of the last 3 days of
the service (when the service has the capability `reminders-status`), the
reminder plist files that exist, the last exit status of
each job, the time zone of the Mac, and when the latest daily brief and the
Fathom poll log changed.

The exit code is 1 when the report has one of these problems:

| Problem                      | Meaning                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------ |
| `service_check_failed`       | The service does not answer, refuses the token, or the sync config is not valid |
| `rejected_changes`           | The service refused a change, or the file of refused changes cannot be read    |
| `held_back_changes`          | Queued changes wait for a newer service                                        |
| `reminder_job_failed`        | The last run of a reminder job did not end with status 0                       |
| `reminder_plist_not_loaded`  | The plist file of a reminder job exists and launchd has not loaded it          |
| `reminder_failed`            | A reminder of the last 3 days is `failed`                                      |
| `server_reminder_failed`     | A phone reminder of the last 3 days is `failed` on the service                 |
| `server_reminder_missing`    | The service has reminders on, the Lagos time of a slot passed more than 30 minutes ago, and it has no key |
| `server_reminder_status_unavailable` | The service has the capability `reminders-status`, and `GET /v1/reminders/status` gives no status (for example HTTP 500 when the service cannot read its reminder state) |
| `reminder_missing`           | A reminder job is loaded, its time today (time of the Mac) passed more than 30 minutes ago, and it has no key |
| `reminders_state_unreadable` | The reminder state file cannot be read                                         |

A warning does not change the exit code: `reminder_unconfirmed` (a reminder
of the last 3 days is `unconfirmed`), `server_reminder_unconfirmed` (the same
for a phone reminder of the service) and `timezone_not_lagos`.

### Install the three jobs on the Mac

The three jobs are LaunchAgents: `com.flow-harness.tasks-digest.morning`
(08:00), `.midday` (13:00) and `.evening` (18:30). Each one runs
`harnessy jarvis tasks digest --slot <slot> --send --scheduled --channels desktop`.

1. Print the plan. This step writes nothing.

   ```sh
   harnessy jarvis tasks schedule plan --cli-entry /path/to/dist/cli.js
   ```

2. Write the three files. A file that exists is first copied to
   `~/.harnessy/jarvis/backups/<time>/LaunchAgents/`.

   ```sh
   harnessy jarvis tasks schedule install --cli-entry /path/to/dist/cli.js --apply
   ```

   The files go to `~/Library/LaunchAgents`. This command does not load a
   job. But macOS loads every file of that folder at the next login, also
   when you do not run `launchctl`. To keep the jobs out of launchd, add
   `--launch-agents-directory DIR` and copy the files later. The command
   prints this note.

3. Load each job by hand.

   ```sh
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.flow-harness.tasks-digest.morning.plist
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.flow-harness.tasks-digest.midday.plist
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.flow-harness.tasks-digest.evening.plist
   ```

4. To remove a job, run `launchctl bootout gui/$(id -u)/<label>` and delete
   its file.

The log of each job is `~/.harnessy/jarvis/logs/<label>.log`. A log has
result lines only, with no task text.

The Jobs page of the portal lists the three jobs. Before you install them,
each row says "not installed" and is not an error. A plist file that exists
and is not loaded is an error. A job whose last run failed is an error.

The click on a desktop reminder works with `terminal-notifier`
(`brew install terminal-notifier`). Without it, macOS shows the reminder
through `osascript`, and a click opens nothing.

### The push from the server

The task service sends the push. A timer in the service wakes each minute. At
or after the time of each slot it sends the digest of that slot to an ntfy
topic, once. Its state file is `reminders-state.json` in the data directory.
The same slot rules, late rule and failure rules apply.

The timer is on only when all these variables are set and valid:

| Variable                | Value                                                                   |
| ----------------------- | ----------------------------------------------------------------------- |
| `TASKS_REMINDER_SLOTS`  | Three increasing Lagos times: `08:00,13:00,18:30`                       |
| `TASKS_NTFY_URL`        | The base URL of the ntfy service. `https`, or `http` to the same machine only |
| `TASKS_NTFY_TOPIC`      | The topic name: 1 to 64 letters, digits, `-` or `_`                     |
| `TASKS_NTFY_TOKEN_FILE` | A file that holds the ntfy access token (mode 0600)                     |
| `TASKS_OWNER_NAMES`     | The names that mean "me", with commas between them                      |
| `TASKS_PORTAL_URL`      | Optional. A portal URL that a phone can open, for the click on a push   |
| `TASKS_NTFY_ALLOW_INTERNAL_HTTP` | Optional. Only `1` allows plain `http` to an internal ntfy host |
| `TASKS_NTFY_INTERNAL_HOSTS` | Optional. The internal ntfy hosts that plain `http` may use, with commas between them |

- If `TASKS_OWNER_NAMES` is not set, the server sends nothing. The server
  cannot guess who the owner is.
- The token is read from the file for each send and goes only in the
  `Authorization` header. It is never logged.
- Plain `http` to an internal ntfy host needs three things together:
  `TASKS_NTFY_ALLOW_INTERNAL_HTTP=1`; the exact host name or address in
  `TASKS_NTFY_INTERNAL_HOSTS` (for example `ntfy`); and a host that is a name
  with no dot (for example `http://ntfy:80`), or a private address (10.x,
  172.16 to 172.31, 192.168.x, or an IPv6 address that starts with `fc` or
  `fd`). The name must be the name of a container on the same Docker network
  as the task service. A name with no dot that is not such a container can
  resolve to another machine through a DNS search domain; that is why you
  must list the host. The push service can then stay off the public internet.
  The token then travels without encryption inside that network. `http` to a
  public host is always refused. The service logs one line at start when this
  mode is in use.
- At start the service logs one line: `tasks-service reminders: on`, or
  `tasks-service reminders: off (<reason>)`. The reason names variables and
  never a value.
- `GET /health` shows `"reminders": { "enabled": true }` and the capability
  `reminders`. It does not show the topic or the URL.
- `GET /v1/reminders/status` needs the token. It returns the keys of the last
  3 days with a status, a code, the number of attempts and one time each. It
  has no task text, no topic, no URL and no token. `tasks health` and
  `tasks reminders status --server` read it, so a wrong ntfy token or an
  expired certificate on the server is visible on the Mac.
- A push that ntfy refused is tried again in the next minute, at most 10
  times. A push that may have arrived is recorded as `unconfirmed` and is not
  sent again.
- A fault in the timer does not stop the HTTP service. The log has one line
  when a fault starts and one line when it ends.

## Sync, old services and local copies

`harnessy jarvis tasks sync` prints
`{ "ok": true, "revision", "replayed", "remaining", "pulled", "rejected" }`.
It adds `heldBack` and `rejectedQuarantined` in the cases below.

Install order: install a new release on the Mac first, then deploy the task
service. The new Mac release works with the old service for every earlier
operation. An old Mac release cannot install the items that the new service
sends, so its commands fail after the write has arrived on the service.
Meeting follow-ups use the same order. Until the service is new, the poll
captures action items as before and keeps the notes in a pending list (see
"Meeting follow-ups").

- **Timeout.** A request to the hosted store has 10 seconds. A slower answer
  counts as "not reachable": the change is applied to the cache and queued.
- **Old service.** Before the client sends an edit, it reads `GET /v1/health`.
  The answer is `{ "ok": true, "api": 2, "build": "...", "capabilities": ["edit", "promote", "meeting-next-steps"] }`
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

### The Focus tab

The Tasks page opens on the Focus tab. The tab shows the stored items in the
groups and the order of `buildFocus`, which is the function that
`harnessy jarvis tasks focus` and the digest use (see "Focus and digest"). The
page does not sort or filter the rows again. The other tabs keep their own
rules.

- The tasks response has an optional `focus` object in the tasks tile:
  `snapshotId`, `revision`, `day`, `policyVersion`, `evaluatedAt`,
  `ownerNamesSource`, `warnings`, `groups`, `counts` and `otherSources`. It is
  absent when the portal has no task store or when the store cannot be read.
  The page then opens on Mine.
- The portal reads the owner names as the digest does: `ownerNames` of the sync
  settings, then `HARNESSY_TASKS_OWNER_NAMES`, then the login name. With the
  login name or no name, `warnings` contains `owner_names_not_configured` and
  the tab shows one notice.
- Only stored items are in a group. A row that exists only as a line in a
  Markdown file is not ranked. `otherSources` is the number of such rows that
  are yours, open and not waiting on another person. This is the filter of the
  Mine tab. The footer of the tab says "N of your items are in other sources"
  and links to Mine with Other sources on (`#/tasks/mine/other`), which shows
  those rows together with your stored items.
- The portal caches the tasks response for a short time. A change of the store
  file or of the Lagos calendar day makes the next request read it again.

Each action of a row uses an action that the page already had:

| Action on the row | Portal action |
| --- | --- |
| Done | `complete` |
| Drop | `outcome` with `dropped` |
| Undo, after Done or Drop | Nothing is sent (see below). |
| Undo, after Snooze | `edit` with the `snoozedUntil` that the item had before |
| Snooze (Tomorrow, Monday) | `edit` with `snoozedUntil` |
| Set date | `edit` with `due` and `dueAuthority: "human"`. Clear sends `due: null`. |
| Confirm date | `edit` with the same `due` and `dueAuthority: "human"` |
| Delegate | `outcome` with `delegated` and `owner` |
| Chased | `edit` with `chased` (today in Lagos) and `snoozedUntil` (two days later) |
| Pin to top, Unpin | `edit` with `manualPriority: 1` and `pinExpiresAt` 7 days ahead, or both `null` |
| Importance | `edit` with `importance` (`I1` to `I4`, or `null`) |

Done and Drop are delayed. The row leaves the list immediately and a notice
with Undo shows for 6 seconds. The portal action is sent when the 6 seconds
end. Undo cancels it, so the store never records a change that you took back.
Only one such change waits at a time. The page sends the waiting change
immediately in these cases:

- You start another Done or Drop, or any other change (the waiting change is
  sent first, and the other change is not sent if the waiting one is refused).
- You start a sync.
- You open another tab of the Tasks page.
- You open another screen, or the page is hidden or closed
  (`visibilitychange` to hidden, `pagehide`). This request uses `keepalive`, so
  the browser completes it after the page is gone.

The row stays out of every tab and every count from the moment you press Done
or Drop until the change has an answer and the page shows the list that it
read after the change. Thus you cannot act a second time on a row that the old
list still has. If the portal refuses the change, the row comes back
immediately and the error shows on the tab that you are on. This also applies
to a change that was sent while the page was hidden. If another change of
yours was waiting behind the refused one, the error ends with "Your other
change was not sent."

If the portal stores the change but the page cannot read the list again, the
row stays out of every tab and every count. The page shows "Your change is
saved, but the list could not be read again." with a Read again button. The
row and the message stay until a read gives the new list: the button starts
one, and the page also reads the list every 30 seconds.

The page stays busy after each change until it shows the list that it read
after the change. That read never uses the answer of a read that started
before the change.

An action key runs one time for each key press. A key that is held down does
not repeat an action. After a row leaves the list, no row has the cursor, and
the action keys do nothing until you move the cursor (`j`, `k`, an arrow key,
a click on a row, or keyboard focus in a row). The action keys are also off
while a change is in progress and while the detail, the list of keys or the
add form is open.

Keys of the Focus tab (off while a field has the focus): `j`/`k` or the arrow
keys move the cursor, Enter opens the detail, `x` done, `s` then `t` or `m`
snooze until tomorrow or Monday, `d` set a date, `a` delegate, `c` chased,
`#` drop, `e` edit, `n` add a task, `z` undo while the Undo notice shows,
`?` shows the list of keys.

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

## Meeting follow-ups

The Fathom poll adds follow-ups from each new meeting note. The full rules are
in [Fathom polling](fathom-polling.md).

- An open Fathom action item gives a follow-up with `captureKind: "action"`.
- A commitment under "Next Steps" in the summary gives a follow-up with
  `captureKind: "summary"`.
- The transcript is not read.
- If a different person owns the commitment, the status is `waiting` and
  `waitingOn` is the name of that person. If you own it, or it has no owner,
  the status is `todo`.
- A date from the text ("by tomorrow", "by Friday", "Dec 5") is stored with
  `dueAuthority: "candidate"`. It is not confirmed. Confirm it with
  `harnessy jarvis tasks edit --id UUID --due YYYY-MM-DD`.
- Nothing is closed automatically. If Fathom marks an action item complete,
  the poll output shows the open follow-up as a suggestion and you close it.
  The store does not keep the suggestion.
- A follow-up that you resolved or dropped is not created again.

`capture-note` does the same for one note that is already imported:

```
harnessy jarvis tasks capture-note --note PATH             # print only
harnessy jarvis tasks capture-note --note PATH --apply     # store and sync
```

Without `--apply` the command prints `mode: "dry-run"`, the `lines` of the
plan and the `items`, and writes nothing. With `--apply` it stores the new
follow-ups, queues them when sync is configured, replays the queue one time
and prints `result` and `tasksSync`. A second run creates nothing, because
the identities come from the `Fingerprint:` line of the note. Refusals are
`note_unreadable` and `note_without_fingerprint`. There is no command that
captures all older notes. Other refusals are `note_too_large` (more than 2
MB). The command reads `fathom.owner_names` and `fathom.next_steps` from the
Jarvis configuration of `--target`.

Next Steps follow-ups and the newer fields need the service capability
`meeting-next-steps`. The poll and `capture-note --apply` read
`GET /v1/health` before capture. If the service does not list the capability,
or gives no answer that can be used, they capture the action items as the
earlier release did and add the note to `meeting-capture-pending.json` (next
to `tasks.json`, mode `0600`). A later poll captures the pending notes when
the service lists the capability. No change waits in the queue for this
reason, so other task changes continue to sync. `fathom.next_steps: false`
turns Next Steps capture off.

The pending file has two lists. `items` holds the notes that wait, each with
`path`, `fingerprint`, `firstSeenAt`, `attempts` and `lastFailedDay`. `stuck`
holds the notes whose file is gone or changed after passes on 3 different
days or after 7 days; they are kept, and `capture-note --apply` on the note
removes its entry. The file holds no meeting text. The capture result lists a
note that could not be added in `failures` (`pending_full`,
`pending_unwritable`, `fingerprint_not_standard`).

The poll keeps the last capabilities of the service in
`tasks.json.service-capabilities.json`. This file is a record only; a pass
does not use it to decide.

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
