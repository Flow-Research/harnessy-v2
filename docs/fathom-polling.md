# Fathom polling and note import

V2 polls only explicitly selected accounts. Configuring a credential does not
automatically include that account in scheduled polling.

In your existing Jarvis configuration, choose labels from `fathom.accounts`:

```yaml
fathom:
  poll_accounts: [research]
  accounts:
    research:
      api_key_env_var: RESEARCH_FATHOM_API_KEY
    another_account:
      api_key_env_var: OTHER_FATHOM_API_KEY
meeting_publication:
  project: example-research
  source_path: /absolute/path/to/private/meetings
```

The environment-variable names are configuration, not credentials. Supply actual
keys through your existing protected credential setup; never commit them.

Run one bounded pass:

```sh
harnessy jarvis meeting fathom poll --target /absolute/path/to/project
```

The text output is a few count and state lines. Add `--json` for a full
receipt when you run a pass by hand. The scheduled LaunchAgent does not use
`--json`, because its log keeps the output of every run.

Repeat `--account LABEL` to override the configured polling list for that pass.
Missing, empty, unsafe or unknown selections fail before credential access or
provider requests. `default_account` is not a polling authorization, and V2 never
infers that every configured account should be polled.

The read-only status JSON reports `polling.configured`, selected accounts and
configuration issues separately from local inbox readiness (`ready`). Neither
field verifies credentials or provider connectivity. An unset polling selection
does not prevent inspecting existing inbox records or preparing an import plan.

When a meeting source directory is configured, the poll imports recent verified
pending envelopes from the selected accounts. Other account inboxes are left
alone. The poll does not overwrite an existing Markdown note. Approval and
publication are separate steps.

## Where a new note goes

The poll writes every new note to one folder: the configured
`meeting_publication.source_path` (`<private root>/flow/meetings`). The path is
`<source path>/YYYY/Mmm/DD-<title>-<id>.md`. The poll does not write notes to
other project folders.

When the inbox is at `<private root>/meeting-inbox/fathom`, the poll sets the
`Project:` line of the note from `<private root>/meeting-routes.yaml` and the
project folders in the private root:

- Each folder that has a `status.md` file or a `meetings/` folder is a project.
  Its keyword is the folder name.
- `routes` in the file add keywords to a project.
- `project_aliases` fold a project into a different project. For example,
  `garden: flow` gives Garden matches `Project: flow` and adds the tag `garden`.

The router scores the title, the participants, the summary and the action
items. It does not score the transcript. A keyword counts only as a full word,
and a keyword with more words counts more. The project with the highest score
goes in `Project:`. The note gets the configured default
(`meeting_publication.project`) when:

- no keyword matches, or
- two projects have the same score, or
- the winning project has no folder.

The router never makes a new project name.

The `Project:` line is important for privacy. Meeting publication publishes a
note only when `Project:` is the configured project (`flow`). A hiring or
client meeting that gets its own project tag stays out of the Flow publication
queue. Do not change `meeting-routes.yaml` to one rule that matches every
meeting.

The daily brief (`collect-state`) reads the project from the `Project:` line
first, so the brief shows the project although all notes are in one folder.

Inspect the result before a poll: `harnessy jarvis meeting fathom import-plan`
shows the project tag for each inbox envelope, and `(default)` when no route
decided it.

## Action items, Next Steps and follow-ups

The poll writes Fathom `action_items` to an `## Action Items` section in the
note. An item that Fathom marks as complete gets `[x]`.

For each note that the poll imports, the poll adds follow-ups to the task
store (`~/.harnessy/portal/tasks.json`, or `HARNESSY_TASKS_FILE`). Two parts
of the note give follow-ups:

1. Each open action item. The follow-up has `captureKind: "action"`.
2. Each commitment under the "Next Steps" heading of the summary. The
   follow-up has `captureKind: "summary"`.

The poll does not read the transcript.

Each follow-up has:

- `source.kind: meeting`, `source.path` set to the note, and `source.line` set
  to the line of the commitment in the note,
- `link` set to the Fathom recording,
- `project` set to the `Project:` tag of the note,
- `owner`, `status` and `due` from the rules below.

### What the poll reads under Next Steps

The poll finds a heading that says "Next Steps" or "Next Step", at any heading
level and in upper case or lower case. A plain suffix is accepted, for example
"Next Steps & Timeline", "Next Steps and Owners" or "Next Steps: owners". A
title has at most six words. A title with other words before "Next Steps" is
a different section: "Roadmap & Next Steps" starts no section. A bold line or
a bold bullet with such a title starts a section too. The section ends at the next
heading of the same or a higher level. The poll reads only the summary of the
note, not the title and not the metadata.

Each bullet in the section is one commitment. The poll removes links, bold
marks, a checkbox mark, a time at the end of the line and a prefix such as
"ACTION ITEM:". A checkbox mark closes nothing: the follow-up is open. The
poll takes at most 30 commitments from one note. A commitment has at most 300
characters. A text with fewer than 4 characters is not a commitment.

The summary text comes from Fathom, so the poll puts limits on it. The poll
reads the first 200,000 characters and the first 5,000 lines of a summary. It
does not read a line that has more than 2,000 characters. It reads at most 400
lines of one section. The poll keeps the commitments that it found before a
limit.

The poll reads the owner from these forms:

| Form in the summary | Owner |
| --- | --- |
| A bullet that is only `Name:`, with bullets below it | `Name`, for each bullet below it |
| `Name: commitment` on one line | `Name` |
| `Name to send something` or `Name will send something` | `Name`, if the word after "to" or "will" is a known action word |
| `A & B:` or `A and B:` | `A & B` or `A and B`, as one text |
| No name | No owner |

A short bullet that ends with a colon and is not a name ("Timeline:") is a
group line. The bullets below it are commitments with no owner. If there is no
bullet below it, the group line is the commitment.

The poll does not read these forms:

- A heading with other words before "Next Steps", or with "Next Steps" in a
  sentence.
- A bullet that has the words "Next Steps:" and a commitment on the same line.
- A bullet below a commitment. The poll reads it as detail of that commitment.
- A commitment in prose that names no owner.
- The second line of a commitment that is written on two lines.

The poll refuses an owner text that is a label or a possessive: "Budget",
"Project Timeline", "Open Items", "Ada's team". It also refuses the name of a
day or a month that is alone ("Friday", "May") and initials that are alone
("T. B. D."). The name of a day or a month with a second name is an owner
("Sunday Adeyemi", "May Okafor"). The commitments below a refused line have no
owner.

If the poll refuses a real name, add it to `fathom.known_names`. The poll
reads each name in this list as an owner:

```yaml
fathom:
  known_names: ["May", "Ops Desk"]
```

 A follow-up with no owner has the status `todo` and its `owner` stays
empty, so a page can show it as "owner not known" and not as yours. The poll
cannot tell all words from names. If an owner is wrong, change it with
`harnessy jarvis tasks edit --id UUID --owner NAME`.

### Owner and status

- If a commitment has no owner, the status is `todo`.
- If the owner is you, the status is `todo`.
- If the owner is a joined text that includes you ("Ada & Sam"), the status is
  `todo`.
- If the owner is the full group ("All", "Team", "Everyone"), the status is
  `todo`.
- If the owner is a different person, the status is `waiting` and `waitingOn`
  is the name of that person.

The same rule applies to action items. The owner of an action item is the
Fathom assignee.

The poll must know your names to apply this rule. The first of these sources
that gives a name is used:

1. `--owner-names "Name One,Name Two"` on the poll command.
2. `fathom.owner_names` in the Jarvis configuration.
3. `ownerNames` in the tasks sync configuration file
   (`~/.config/harnessy/tasks-sync.json`).
4. The environment variable `HARNESSY_TASKS_OWNER_NAMES` (names with commas).

```yaml
fathom:
  owner_names: ["Ada Obi"]
```

The poll can add the recorder of the meeting to these names. The recorder is
the person whose Fathom account recorded the meeting (`recorded_by`). On a
team plan, the poll also gets the meetings that a colleague recorded, so the
poll does a check of the email of the recorder:

- If the email of the recorder is the `email` of the polled account
  (`fathom.accounts.<label>.email`) or is in `fathom.owner_emails`, the
  recorder is you. The poll writes the name to the note as a `- Recorded By:`
  metadata line.
- If one or more of your emails are configured and the email of the recorder
  is not one of them, the recorder is a different person. The name is not
  used and is not written to the note.
- If no email is configured, the poll cannot do the check. It reads the
  recorder as you and prints one line in each pass that says so.

```yaml
fathom:
  owner_names: ["Ada Obi"]
  owner_emails: ["ada@example.org"]
```

On a team plan, set `fathom.owner_names` and one of the two email settings.
Without them, the poll can read a colleague as you.

With one or more names, an owner is you only in these two cases:

- The owner text and a name are the same. Upper case and lower case are equal.
- The owner is one word, and it is the first word of a name that has more
  words. "Ada" is you when "Ada Obi" is a name.

If there is no configured name and no recorder, the poll has only your login
name (`FLOW_USER` or `USER`). Then an owner whose first word is the login name
is you: with the login name `ada`, "Ada Obi" is you. A different person with
the same first name is then read as you, and that follow-up is `todo` and in
view. The poll prints this line one time:

```text
Owner names are not configured; using the login name.
```

Set `fathom.owner_names` to stop this line. A stored follow-up is never
changed by a later poll, so a wrong status stays until you edit it.

### Due dates

An action item gets no due date, because Fathom gives none.

A Next Steps commitment gets a due date only when its text has one of these
phrases. The poll calculates the date from the `Date:` of the meeting. `Date:`
is the UTC day on which the recording started. For a meeting between midnight
and 01:00 in Africa/Lagos, that is the day before the Lagos day.

| Phrase | Date |
| --- | --- |
| "today", "by EOD today" | The day of the meeting |
| "tomorrow", "by tomorrow" | The day after the meeting |
| "by Friday", "by Fri", "on Friday", "this Friday" | The next Friday after the meeting. A short day name counts only after "by". |
| The same at a meeting on a Friday | 7 days later. With "EOD", "COB" or "end of day" before or after the day name ("by EOD Friday", "by Friday EOD"), or with "today" in the text, the day of the meeting. |
| "next week" | The Monday after the meeting |
| "next week (Thursday)", "Thursday next week" | The Thursday of the week after the meeting |
| "by Wed 9 Dec", "on Wednesday, Dec 9" | 9 December, if that day is a Wednesday. If the day of the week does not agree, there is no date. |
| "by end of week", "EOW" | The Friday of the week of the meeting. On a Saturday or a Sunday there is no date. |
| "by Dec 5", "(Dec 5)", "due: December 5th", "Friday, Dec 5", "by 5 December" | The next such day on or after the meeting, not more than six months later. The month and day must follow "by", "on", "before", "until", "due", a colon, a comma or a bracket, or must end a clause. |
| The same with a year, "Dec 5, 2026" | That day, if it is not before the meeting |
| An ISO date, "2026-12-05" | That day, if it is not before the meeting |

All other text gives no date. Examples are "soon", "early next week", "early
next month", "Q1", "in two weeks", "the 5th", "by next Friday" and "Tuesday
next week". A day that describes a thing gives no date: "the Dec 20
conference", "on Tuesday meeting notes". If a text has two phrases that give
different days, there is no date. The poll does not guess.

There is also no date in these cases:

- A negation, or the word "after", is before the phrase in the same clause:
  "do not send on Friday", "not before Dec 5", "after the review on Friday".
  A clause ends at a comma, a semicolon or a full stop.
- The word "or" joins the phrase to a second day: "by Friday or Monday".

A date from the text is not confirmed. The follow-up stores it with
`dueAuthority: "candidate"`. The date does not count as a deadline until you
confirm it:

```sh
harnessy jarvis tasks edit --id UUID --due 2026-12-05
```

### One commitment in two places

If a Next Steps commitment and an action item of the same note say the same
thing, the poll keeps only the action item. Two texts say the same thing when:

- they are equal after the poll ignores upper case, punctuation, spaces, an
  owner name at the start and a "to" at the start, or
- the action item starts with the Next Steps text (after the owner name and a
  "to" or "will"), the Next Steps text has 20 characters or more, and its
  words end where a clause of the action item ends. "Send the list to Bola"
  is not the same as "Send the list to Bola's lawyer", "Do not send the list
  to Bola" or "Ask Sam whether to send the list to Bola".

A Next Steps text that contains the action item and has more words is kept,
because the added words can be a second commitment ("... and book the call").
Two texts are never the same when they have different numbers, different
month names or two different owners. One action item replaces at most one
Next Steps commitment. If the poll is not sure, it keeps the two follow-ups.

If the action item has no owner and the Next Steps text names one, the
follow-up of the action item gets that owner. If the Next Steps text has a
date, the follow-up of the action item gets that date, as an unconfirmed date.

### Identity, and what the poll never does

The identity of a follow-up is the note fingerprint, the normalized text and
the part of the note (action item or Next Steps). A second poll adds nothing.
A follow-up that you resolved or dropped is not created again.

The poll does not close a follow-up. If Fathom marks an action item complete
and the store has an open follow-up for the same text from the same note, the
poll output shows a count of such follow-ups and the `--json` receipt lists
them in `followups.suggestions`. The follow-up stays open until you close it.

Limits:

- The poll reads a note only one time, when it writes the note. It does not
  read older notes again. Thus, the poll does not see an action item that
  Fathom marks complete after the import.
- A suggestion is in the output of that poll pass only. The task store does
  not keep it.
- There is no automatic capture for notes that are already imported. Use
  `capture-note` (below) for one note.
- If the task store refuses the follow-ups of a note (the output shows
  `failed`), the next poll does not try again, because the note is written.
  Use `capture-note --apply` for that note.

### Dry run

```sh
harnessy jarvis meeting fathom poll --target /absolute/path/to/project --dry-run
```

A dry run gets the meetings from Fathom and calculates the follow-ups. It
writes nothing: no inbox file, no poll state, no note, no task and no queue
entry. For each new note it prints one line for each follow-up, with the kind,
the owner, the status, the due date and the date phrase (`dueText`):

```text
note 2026-12-01 Example review: 2 to create, 0 stored already, 0 same as an action item
  + summary | owner Ada | todo | due 2026-12-02 unconfirmed | dueText "by tomorrow" | Send the report by tomorrow.
  + summary | owner Sam | waiting | due none | dueText none | Book the room.
```

`+` is a new follow-up. `=` is in the store already. `~` is a Next Steps
commitment that an action item replaces. `?` is an open follow-up that Fathom
marks complete. A dry run prints titles, so do not use `--dry-run` in the
scheduled job.

### Capture one existing note

```sh
harnessy jarvis tasks capture-note --note /absolute/path/to/note.md
harnessy jarvis tasks capture-note --note /absolute/path/to/note.md --apply
```

`capture-note` reads one note that the poll wrote before. Without `--apply`,
it prints the follow-ups and writes nothing. With `--apply`, it stores them
and sends them to the task service or to the queue, as the poll does. The
command uses the `Fingerprint:` line of the note, so the identities are the
same as in the poll and a second run adds nothing.

The command reads the same settings as the poll: `fathom.owner_names`,
`fathom.next_steps`, the other name sources and the `Recorded By:` line of the
note. Use `--target` to name the project of the Jarvis configuration.

The command does not trust the file. It refuses a file that:

- is larger than 2 MB (`note_too_large`),
- has no `## Metadata` section before `## Executive Summary`,
- has no `Date:` line, or no `Fingerprint:` line of the form
  `fathom:<digits>:<ISO time>`, in that section (`note_without_fingerprint`).

The link of the follow-ups comes from the `- Recording:` metadata line
(`none` means no link). A note from before that line gets the first summary
link that is exactly a Fathom share address. The title line is never read for a link. The action items are
read only from the `## Action Items` section at the end of the note.

### Turn Next Steps capture off

```yaml
fathom:
  next_steps: false
```

With `next_steps: false`, the poll captures as it did before this feature:
only open action items, each with the status `todo`, no `captureKind` and no
date. The default is `true`.

### Sync and the task service

When task sync is configured (`~/.config/harnessy/tasks-sync.json` or
`HARNESSY_TASKS_*`), the poll adds each change to the offline queue and then
replays the queue once through `POST /v1/followups/ingest`. If the VPS is not
available, the queue keeps the changes for the next poll or for
`harnessy jarvis tasks sync`.

The order of an upgrade is: install the new release on the Mac first, then
deploy the task service. Follow-ups with Next Steps, or with the fields
`captureKind`, `status`, `waitingOn`, `due` or `dueAuthority`, need a task
service that lists the capability `meeting-next-steps` in `GET /v1/health`.
An older service does not store these fields. The poll handles the time
between the two steps:

1. Before capture, the poll reads `GET /v1/health` one time. It does this only
   when there is a note to capture. If the service gives no answer that the
   poll can use (no connection, a proxy page, no JSON), the poll acts as for
   an older service in this pass. It does not use an earlier answer. The last
   answer is kept in `tasks.json.service-capabilities.json` only as a record.
2. If the service does not list the capability, the poll captures as the
   release before this one did: open action items only, each with the status
   `todo` and no newer field. Thus, the queue holds nothing that the service
   cannot take, and all other task changes continue to sync.
3. The poll adds the note to `meeting-capture-pending.json`, which is next to
   `tasks.json` and has mode `0600`. For each note the file holds the path,
   the fingerprint, the time of the first pass and the number of failed
   passes. It holds no meeting text. The poll prints the number of pending
   notes.
4. When a later poll finds that the service lists the capability, it first
   captures the pending notes from their files, as `capture-note --apply`
   does, and removes each note from the list after its capture. The action
   items from step 2 keep their rows, because the identities are the same.
   The Next Steps follow-ups are added.

No manual step is necessary for a note whose file is in its place.

A pending note cannot be captured if its file is gone or holds a different
fingerprint. Such a note becomes "stuck" when passes on 3 different days
failed, or when the note is 7 days in the list. The poll then moves the entry
to the `stuck` list in the same file and prints its path one time. A stuck
entry is not deleted, and it does not start a health read. The poll output
and the `--json` receipt (`stuckNotes`) show the number of stuck entries. The
`stuck` list keeps the newest 200 entries and counts the others in
`stuckDropped`. To capture a stuck note, run `capture-note --apply` on its
file; that removes the entry.

The poll reports each problem with the pending list. It does not drop a note
silently:

| Code in `followups.failures` | Meaning | What the poll did |
| --- | --- | --- |
| `pending_full` | The list has 500 notes. | It stored the action items and did not add the note. No older entry was removed. |
| `pending_unwritable` | The list file cannot be written. | It stored the action items and did not add the note. |
| `fingerprint_not_standard` | The fingerprint of the note is not `fathom:<digits>:<ISO time>`, so the note file cannot be read again. | It stored the action items and did not add the note. |

For these notes the Next Steps are not captured by a later poll. The poll
does not read a note that is written again. Run `capture-note --apply` on the
note after the service is deployed (not possible for the third code). If the
list file is damaged, the poll moves it to
`meeting-capture-pending.json.damaged-<number>`, starts a new list and prints
the path of the moved file.

If a batch with the newer fields is in the queue and the service does not
list the capability (for example after a service rollback), the sync does not
send it. That batch and all later changes stay in the queue, in their order,
and the sync result shows `heldBack`.

When the daily brief is published, its "Delegated or Waiting" items become
follow-ups that wait on the person named before the dash ("Name — action") or
before "owes", "owed" or "owns" ("Name owns the setup"). Its "Decisions and
Actions for You" items stay tasks. A brief item that the previous brief already
had does not make a new follow-up.

## Upgrading an existing installation

Before installing a candidate with explicit polling selection, record the exact
currently approved account labels in `fathom.poll_accounts`, or retain explicit
`--account` arguments in its scheduler. Review the selection against existing
configuration rather than copying example labels. Do not add excluded accounts.

The schedule interval remains five minutes. The schedule command writes a planned
or applied LaunchAgent file; OS loading is a separate operation. Account selection
does not change credentials, authorize publication or activate a scheduler.

The LaunchAgent runs the poll without `--json`. A log written by an earlier
LaunchAgent can contain full JSON receipts. After you install the new
LaunchAgent, move the old log to `~/.harnessy/jarvis/logs/archive/` with mode
`0600`, start an empty log, and do a check that the next poll adds only short
count lines. Do not put the old log in git or in project context.
