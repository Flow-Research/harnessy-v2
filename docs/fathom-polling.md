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

The poll finds a heading that says "Next Steps", at any heading level and in
upper case or lower case. A short title that starts or ends with these words
is accepted too, for example "Next Steps & Timeline", "Next Step" or
"Recommended Next Steps". A title has at most six words. A bold line or a bold
bullet with such a title starts a section too. The section ends at the next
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

- A heading where "Next Steps" is in the middle of a sentence.
- A bullet that has the words "Next Steps:" and a commitment on the same line.
- A bullet below a commitment. The poll reads it as detail of that commitment.
- A commitment in prose that names no owner.
- The second line of a commitment that is written on two lines.

The poll cannot always tell a name from a different word. "Budget: send the
numbers" gives the owner "Budget", and the follow-up waits on "Budget". Change
the owner with `harnessy jarvis tasks edit --id UUID --owner NAME`.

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

The poll must know your names to apply this rule. It uses the first of these
that gives a name:

1. `--owner-names "Name One,Name Two"` on the poll command.
2. `fathom.owner_names` in the Jarvis configuration.
3. The environment variable `HARNESSY_TASKS_OWNER_NAMES` (names with commas).
4. Your login name (`FLOW_USER` or `USER`).

```yaml
fathom:
  owner_names: ["Ada Obi"]
```

An owner is you only in these two cases:

- The owner text and a configured name are the same. Upper case and lower case
  are equal.
- The owner is one word, and it is the first word of a configured name that
  has more words. "Ada" is you when "Ada Obi" is configured.

Thus, if only your login name `ada` is known, the owner "Ada Obi" is not you
and its follow-up has the status `waiting`. Set `fathom.owner_names` to the
full name that Fathom shows for you.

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
| "by Friday", "by Fri", "on Friday", "this Friday" | The next Friday after the meeting. If the meeting is on a Friday, the date is 7 days later. A short day name counts only after "by". |
| "next week" | The Monday after the meeting |
| "by end of week", "EOW" | The Friday of the week of the meeting. On a Saturday or a Sunday there is no date. |
| "by Dec 5", "(Dec 5)", "due: December 5th", "Friday, Dec 5", "by 5 December" | The next such day on or after the meeting, not more than six months later. The month and day must follow "by", "on", "before", "until", "due", a colon, a comma or a bracket, or must end a clause. |
| The same with a year, "Dec 5, 2026" | That day, if it is not before the meeting |
| An ISO date, "2026-12-05" | That day, if it is not before the meeting |

All other text gives no date. Examples are "soon", "early next week", "early
next month", "Q1", "in two weeks", "the 5th", "by next Friday" and "Tuesday
next week". A day that describes a thing gives no date: "the Dec 20
conference", "on Tuesday meeting notes". If a text has two phrases that give
different days, there is no date. The poll does not guess.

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
- the action item contains the Next Steps text as full words, and the Next
  Steps text has 20 characters or more.

A Next Steps text that contains the action item and has more words is kept,
because the added words can be a second commitment ("... and book the call").
Two texts are never the same when they have different numbers, different
month names or two different owners. One action item replaces at most one
Next Steps commitment. If the poll is not sure, it keeps the two follow-ups.

If the action item has no owner and the Next Steps text names one, the
follow-up of the action item gets that owner.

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
same as in the poll and a second run adds nothing. A file with no
`Fingerprint:` line is refused. Use `--owner-names` or
`HARNESSY_TASKS_OWNER_NAMES` to give your names; this command does not read
`fathom.owner_names`.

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

A batch with Next Steps commitments, or with the fields `captureKind`,
`status`, `waitingOn`, `due` or `dueAuthority`, needs a task service that
lists the capability `meeting-next-steps` in `GET /v1/health`. An older
service does not store these fields. If the service does not list the
capability, the sync does not send the batch. The batch and all later changes
stay in the queue, in their order, and the sync result shows `heldBack`.
Changes that are before the batch in the queue are sent. The follow-ups are in
the local store during this time. After you deploy the newer service, the
next sync sends the queue.

Thus, deploy the task service before you install this version on a Mac with
task sync, or set `fathom.next_steps: false` until the service is deployed. A
batch in the earlier form (action items only, `next_steps: false`) needs no
capability and works with an older service.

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
