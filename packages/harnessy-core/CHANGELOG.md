# Changelog

## [Unreleased]

### Changed

- The daily brief follows the working threads when the private context has a
  `threads.yaml` registry. The collector builds one packet per thread (the
  status block at the top of its `status.md`, the meetings matched in the last
  three days, and its open tasks and follow-ups). The brief has the sections
  Today, Decisions for you, Threads, Quiet threads, Not in a thread, Proposed
  new tasks and Worth Reading. The script prints each thread's task and
  follow-up lines from the task store. The brief has no "Decisions and Actions
  for You" or "Delegated or Waiting" section, so a published thread brief adds
  no tasks to the store. The prompt no longer carries the whole task list, and
  it reads the newest entries of `decisions.md`. Without `threads.yaml` the
  brief keeps its earlier format.
- The Fathom poll writes every new note to one folder,
  `meeting_publication.source_path` (`flow/meetings`). `meeting-routes.yaml`
  and the project folders set only the note's `Project:` tag, with aliases
  (for example `garden: flow` gives `Project: flow` and the tag `garden`). A
  note with no match, a tie or an unknown project gets the default project.
  Meeting publication still publishes only notes tagged with its configured
  project. Fathom action items are kept in a new `## Action Items` section.
  `import-plan` shows the project tag for each envelope.
- Open action items of each newly imported note become open follow-ups in the
  task store, with the note as source, the recording as link and no due date.
  They are queued for the VPS and replayed once per poll. Re-runs add nothing.
- A published daily brief's "Delegated or Waiting" items become follow-ups
  that wait on the person named, and the brief is queued for the VPS. The
  person is the name before a dash ("Name — action") or before "owes", "owed"
  or "owns" (at most three words, for example "Name owns the setup").
- The task store accepts a `meeting` source kind, and the tasks service adds
  `POST /v1/followups/ingest` for one note's follow-ups. Deploy the service
  before you install this version on a Mac with task sync.
- The Fathom poll LaunchAgent no longer passes `--json`, so its log keeps only
  short count lines.
- The daily brief takes the 40 most recent meetings of the last 14 days, from
  every project together and newest first, with no relevance ranking.


- `harnessy engineering benchmark` runs 32,768 iterations of the 16 cases in
  each sample of the `pure-task-operations` profile (64 before). One sample
  now runs for about one second, so process startup no longer hides the
  measured work. A sample prints one digest that covers every result. A
  calibration record of the earlier workload is refused; build a new one.
- Moved the Effect runtime/platform cohort to 4.1.3 and updated schema, CLI,
  HTTP and process interfaces. Existing Boolean flag defaults remain explicit.
- `harnessy work --revise "<notes>"` sends the latest commit back to the agent
  with the reviewer's notes, before or after the push, until the PR is merged.
  An open PR returns to draft first. The agent revises in the same worktree,
  Harnessy commits again and the run stops for review again; `--approve-push`
  then pushes the revision to the same PR with a comment naming the new
  commit; reviewer notes and revision reports stay local.
  Every run's spend counts against `--budget-usd`, and the proof reports the
  total. `--revise` cannot be combined with `--approve-push`.
- `harnessy work` marks its draft pull request ready for review once the
  pushed commit's checks pass, and leaves it a draft when they fail. Merging
  still needs a person.
- `harnessy work` builds the pull request body from the base branch's
  `PULL_REQUEST_TEMPLATE.md`, filling the sections it can answer and keeping
  the rest for the reviewer, so the PR template check passes
  ([#154](https://github.com/Flow-Research/harnessy-v2/issues/154)).
- `harnessy jarvis tasks priority` scores a task that has no reviewed evidence
  from its stored owner, due date, importance, source and age, and applies its
  stored pin. Before, each such task got rank 10000 with an unknown owner.
  Reviewed evidence still replaces the stored facts for its task, and
  `--apply` still refuses to write while an open task has no reviewed
  evidence. `--owner-names` gives the names that mean "me".
- The task store reader accepts an item without the nine optional fields and
  keeps small primitive keys that it does not know. A read does not rewrite
  the file. The tasks service sends the nine fields on every item, so a
  release older than this one cannot install what the new service sends: its
  write arrives, but its cache stays old and the command fails. Install this
  version on each Mac that syncs first, then deploy the tasks service. The
  new Mac release works with the old service for every earlier operation.
- `GET /health` of the tasks service returns
  `{ ok, api: 2, build, capabilities }`. `build` comes from `TASKS_BUILD`.
  The sync client reads it before it sends an edit or a promote. A new edit
  fails with `service_too_old` when the service does not offer the capability.
  A queued edit, and each change queued after it, stays in the queue while
  the sync sends the earlier changes and reports `heldBack`.
- A task write with no sync set up reports `mode: "local"` (it was `remote`).
  An absent token file gives `missing_token` with no local write, as an empty
  one does (it was applied locally and queued).
- When the service answers a queued promote, or a brief ingest with minted
  ids, with an item that it already holds under another id, the sync sends
  the later queued changes for that item with the id of the service.
- The tasks service answers 500, not 400, for a fault that is not a refusal
  and for a code that it does not know.
- A request to the tasks service times out after 10 seconds. A timeout counts
  as "not reachable", so the change is applied locally and queued.
- Brief ingest keeps a title that the user edited. For 14 days after a drop
  it does not create again, and does not reopen, the dropped item, and it
  reports the number as `tombstoned`. A title, link or priority change on a
  dropped item keeps its `updatedAt`. An ingest that changes nothing does not
  write the store. A due date
  that ingest takes from a source is stored as `dueAuthority: "candidate"`; a
  date given to `add`, `followup add` or `edit` is stored as `human`.
- `tasks sync`, each task write and the Fathom poll line give the path of a
  new safety copy (`safetyCopy`). For 7 days `tasks list` and `followup list`
  add `safetyCopyWarning`. A task write also gives `rejectedQuarantined`.
- A sync removes one queue entry for each replayed change. An equal change
  later in the queue stays.
- An empty proxy error (a 5xx with no error code, or a failure with an empty
  body) counts as "not reachable".
- The tasks service accepts a `chased` day up to tomorrow (Africa/Lagos). A
  brief ingest that names an id of another item gets a new id for its item
  and is not refused.
- A stored meeting follow-up is in the primary group of the portal Tasks
  page, so the Mine and Waiting tabs show it without "Other sources".
- The Tasks page shows "me" for a brief or list item with no owner, and
  "unknown" for an item from another source with no owner.
- The answer of a task action in the portal has `mode`: `remote` (saved on the
  hosted store), `queued` (saved locally, waits for the hosted store) or
  `local` (task sync is not set up). It has `rejected`, and `heldBack`,
  `rejectedQuarantined` and `safetyCopy` when they apply. A change that is
  queued behind a change for a newer task service is a success. A refused
  action can have a `message`.
- The portal runs task writes and syncs one after another, so writes that
  arrive together do not get `stale_revision`.
- The portal server option `prioritySync` is now `tasksSync`.
- The Fathom poll gives a follow-up with another owner the status `waiting`
  and sets `waitingOn` to that owner. A follow-up with no owner, or with the
  user as owner, stays `todo`. Follow-ups from action items get
  `captureKind: "action"`. The user's names come from `--owner-names`,
  `fathom.owner_names`, `ownerNames` in the tasks sync configuration or
  `HARNESSY_TASKS_OWNER_NAMES`, plus the recorder of the meeting. With only
  the login name, an owner whose first word is that name is the user, and the
  poll says so one time.
- New meeting notes have two more metadata lines, `- Recording:` (the link, or
  `none`) and `- Recorded By:` (only when the recorder is the user). The
  title, the participant names and the fingerprint are written as one line
  each. An action item with no owner whose text ends with "(owner: …)" gets
  the mark ` (owner: )`, so the note reads back as the same items.
- The recorder of a meeting counts as the user only when the recorder's email
  is the account email or is in the new `fathom.owner_emails`. With no email
  configured the poll says once that it reads the recorder as the user.
  `fathom.known_names` lists names that are always read as an owner.
- Next Steps follow-ups and the item fields `captureKind`, `status`,
  `waitingOn`, `due` and `dueAuthority` need the tasks service capability
  `meeting-next-steps`. Install order stays Mac first, then the service:
  against a service without the capability the poll captures action items as
  before, keeps the note in `meeting-capture-pending.json` and captures its
  Next Steps after the service is deployed. `POST /v1/followups/ingest`
  accepts at most 80 items (50 before) and refuses a date that does not
  exist, a `waitingOn` without the status `waiting`, and a link that is not a
  `fathom.video` address.

### Added

- `harnessy jarvis calendar import` reads the primary Google Calendar of each
  consented gws account, read-only, for the window from 1 day back to 8 days
  ahead. An account is read only when its primary calendar matches the
  identity approved at consent, and only through a native gws binary that
  matches the SHA-256 given with `--google-executable-sha256`. The importer
  stores only opaque HMAC keys, derived flags and timestamps under
  `~/.harnessy/calendar-import/` (0700 folder, 0600 files). Account folder
  names, titles, descriptions and marker values are never stored or printed.
  `--dry-run` prints counts and writes nothing. `--account` is allowed only
  with `--dry-run`. `import-consent` records per-account consent without
  an identity, and an unbound account is never read. `import-enroll` takes the
  intended primary calendar ID from an owner-only file or standard input (never
  argv), compares it in memory with the ID from one metadata call, and binds
  consent to its keyed hash only on equality. Every import compares that hash
  exactly. Consent is now version 3. A version 2 binding, which predates the
  enrollment comparison, is read as unbound until `import-enroll` runs, so it
  lists no events. Negated preparation cues such as "no preparation required"
  do not count as preparation. The free-text classifier normalises quotes and
  contractions, splits the text into clauses and judges each instruction with
  its own negation and subject: an affirmative instruction for Julian gives
  preparation, an exemption gives agenda, and an exemption scoped to other
  people cancels nothing. A named person other than Julian is not Julian,
  and ", but" or "and" before a new subject starts a new clause. A
  `Jarvis-Relation: preparation|agenda` marker on an event Julian organised
  overrides the free text; contradictory values are a conflict worth 0, and
  that conflict holds for every copy of the meeting occurrence. The provider
  gathers all explicit relation evidence (markers, `Jarvis-Relation`
  declarations and accepted decisions) from every copy of an occurrence before
  it chooses a signal: both relations give a conflict worth 0, and matching
  evidence gives one signal, whatever the copy or account order. All copies of
  an occurrence are merged in one place with a fixed precedence: a closure
  suppresses the occurrence, a rejection opposed by a link or acceptance is a
  conflict, opposing relations are a conflict, and otherwise a link is
  verified. The same merge settles the schedule: Julian's own (organizer)
  copy decides the current start and cancellation; without it, copies that
  disagree on the start give a conflict; a decline on an attendee copy stays
  local to that copy. One-time copies are grouped by their stable calendar UID,
  so a moved meeting keeps one group; recurring occurrences add the original
  start. The list call asks for cancellation records (`showDeleted`), and a
  sparse cancellation without times is kept as opaque cancellation evidence
  and matched to its series. Attendance needs a confirmed copy that Julian
  accepted. Stored observations are version 3; an older store is read but
  gives `unavailable` until the next import replaces it. Event IDs are per
  calendar, so a sparse cancellation is matched only to its series in the
  same calendar or, through the previous import, to the same identity-scoped
  event key; otherwise it is stored as unresolved and the provider withholds
  every verified link it could cancel (conflict, 0 points). Event, series and copy keys come from the verified identity, so a
  decision survives a change of folder. A task marker shared by several actions
  gives only candidates until an action marker or an accepted decision picks one. Action descriptors
  come from the owner-only `actions.json` in the state folder, for manual and
  scheduled runs alike. gws receives only the environment entries it needs,
  and the importer refuses to start it when Node child-process debugging is
  enabled. `import-schedule` prints a launchd job definition without writing or
  loading it. The calendar provider gives the task priority engine only
  explicitly linked or human-accepted, confirmed, accepted and future events,
  with one signal per meeting copy.
- The engineering loop raises a durable intervention for a remote run when
  provider admission pauses an acknowledged run or when the run needs
  reconciliation. It delivers the intervention to Garden through the signed
  host transport and retries the same bytes after a lost reply. An answer
  from Garden must name the exact delivered intervention, run, grant and
  operator before the grant expires. `resume` only lets the existing
  admission checks run again, and `stop` only requests cancellation. An
  answer cannot approve a job or extend a grant. The host contract adds the
  `intervention` operation, the `intervention_recorded` receipt and the
  `answer` command. Command oracle manifest: reviewed revision r7.
- `harnessy engineering` inspects and runs the bounded engineering loop for
  one owner machine: `status`, `events`, `approve`, `cancel`, `revoke`,
  `digests`, `confirm-extra-usage-off`, `tick`, `serve` and `benchmark`.
  `tick` and `serve` can start one worker for an approved job through
  `harnessy work`, only on the included Claude subscription allowance. A
  metered key in the environment, a missing sign-in, another account, a
  missing owner confirmation that extra usage is off, or a recorded limit
  reply pauses the loop. There is no metered fallback.
- `harnessy engineering collect` reads Garden or WorkStream work into
  registered metrics with GET requests only. It observes
  `tests.required_scenario_coverage` and `tests.skipped` from the required
  checks on the exact head of one pull request, `defects.reopened` from
  issues with a declared defect label in the last 30 days, and
  `behavior.task_acceptance` from the caller's decided submissions on a
  loopback WorkStream API. Each value carries its requests and response
  digests. Missing, malformed, pending or incomplete input gives `failed`,
  `inconclusive`, `unavailable` or `unsupported` with no value, and the
  other 93 registered metrics are `unsupported`. `collectionGate` fails every
  required metric that is not observed.
- A Garden or WorkStream host profile can name `requiredMetrics`. Each entry
  is `tests.required_scenario_coverage` (at least a ratio) or
  `tests.skipped` (at most a count). After the host commands pass, candidate
  verification collects these metrics from the exact pull request head. A
  metric that is not observed, a value outside the limit, or a pull request
  head other than the candidate, a base other than the profile base, or a
  pull request that is not open rejects the run. Candidate verification now
  also rejects a pull request whose base is not the profile base, for every
  profile. The record is kept with the
  run, and the field is part of the evaluator digest. A profile without the
  field is verified as before.
- `harnessy work --github-app <slug>` (or `github.app` in the settings file)
  pushes and calls `gh` as a GitHub App installation instead of the
  operator's account, so the operator can approve the PR. Each run mints an
  installation token limited to the task's repository and mints a fresh one
  before any GitHub step with less than ten minutes left. The token reaches
  only the `git push` and `gh` children, through their environment; the agent
  never sees it or the key, and it is redacted from logs, reports and errors.
  Harnessy's commit is authored by `Claude Code agent (operated by
  <operator>)` with the app bot's noreply address, and the commit and PR body
  carry `Agent:`, `Operator:` and `WorkStream-Task:` lines. A token that
  cannot be minted stops the run with `github_app_auth_failed` before the
  step, never falling back to the operator's account. The key comes from the
  macOS keychain or `HSY_GITHUB_APP_KEY_FILE`.
- Added `harnessy work`, which runs one WorkStream task end to end: tool
  preflight, claim and start, an isolated git worktree, a budgeted Claude Code
  run in a herdr pane, a stop rule, a Harnessy-made commit held for local
  review until `--approve-push`, a draft pull request, a wait for review and
  merge, a `proof.json`/`proof.zip` record built from GitHub and git, and
  WorkStream preparation and submission. Resume state lives in a private
  directory outside the agent's worktree and is bound to the task, repository,
  branch, base, WorkStream CLI and actor.
- `harnessy work --agent-allow` now runs the agent's Bash commands in Claude
  Code's OS sandbox (Claude Code 2.1.304 or newer; macOS, or Linux with
  bubblewrap and socat). Writes are limited to the worktree and Claude Code's
  per-user temp directory. The worktree's `.git` file, its `.claude/`
  directory, the whole source checkout and its shared git directory are
  denied. There is no network, and common credential stores cannot be read.
  `failIfUnavailable` and `allowUnsandboxedCommands: false` mean a command
  never runs unsandboxed. Preflight refuses `--agent-allow` where the sandbox
  cannot run, or when the source checkout, the worktrees or Harnessy's state
  lie under Claude Code's always-writable `/tmp/claude` prefix. Every git
  command Harnessy runs, in the worktree and in the source checkout, now
  disables hooks and fsmonitor, skips submodules and switches off the filter
  drivers defined in git config. Sandboxed commands can still write Claude
  Code's shared per-user temp directory `/tmp/claude-<uid>`, which settings
  cannot narrow. On 22 October Julian accepted this for Flow repositories he
  controls while he is the only operator. Do not use `--agent-allow` on
  repositories with untrusted contributors until Claude Code allows moving
  that directory.
- `harnessy work --agent-deps clone` gives the agent's worktree its own
  copy-on-write copy of the source checkout's ignored `node_modules` and
  `dist` directories before the agent runs, so the tests and formatter that
  `--agent-allow` permits can run, for example `--agent-allow
  'Bash(node_modules/.bin/vitest run *),Bash(node_modules/.bin/biome check *),Bash(node_modules/.bin/biome format --write *)'`.
  Off by default. Each copy is staged outside the worktree with `cp -P`, has
  files that may hold secrets (`.env*`, `.npmrc`, `.yarnrc*`, `*.pem`,
  `*.key`, `node_modules/.cache`) removed, and is renamed into place. It is
  then audited, and git must have nothing to stage under it, before the agent
  runs and again before Harnessy commits. The copies are recorded, so a
  resume does not copy again. The agent prompt now asks it to run the
  allowed formatter and linter too and report the results.
- Added `harnessy attest`, which signs a TEST certificate ("Flow verified this
  work") for each accepted WorkStream contribution, in the Ethereum
  Attestation Service off-chain format (version 2) under the
  `workstream.contribution.v1` schema. `attest key init` creates a private
  TEST signing key and prints only its address; `attest run` reads
  `workstream contributions` and writes one deterministic certificate per new
  contribution, never replacing a different one; `attest verify` checks a
  certificate's signature, signer and schema. Certificates name Base Sepolia
  (chain 84532) and carry `"test": true`. Adds the pinned dependencies
  `@noble/curves` 2.2.0 and `@noble/hashes` 2.2.0. See
  `docs/attest-test-certificates.md`.
- Added built-in notifications (`@harnessy/core/notifications`) on macOS,
  Linux and Windows: terminal-notifier or `osascript`, `notify-send` with a
  display, or a Windows toast through PowerShell. Without a display (SSH,
  containers) Harnessy prints one `[harnessy] ...` line on stderr instead, and
  `CI` turns the default mode off. Optional ntfy and generic webhook pushes
  are off until a URL is set. Text is sanitized (home paths become `~`, other
  absolute paths and token-like strings are redacted), and a notifier failure
  only logs a warning. `harnessy work` uses it for review before the push,
  blocked, over budget and other handoffs, PR ready to merge, and the
  WorkStream outcome; `--notify auto|off|desktop|terminal` overrides
  `HSY_NOTIFY`, `NO_NOTIFY` and the `notifications` key in
  `~/.hsy/agent/settings.json`. See "Notifications" in the README.
- `harnessy work` now waits up to `--outcome-wait-hours` (default 1) after
  submitting for WorkStream to accept, reject or return the submission. It
  reports `accepted` (exit 0), or `rejected` or `needs_revision` (exit 2),
  records the decision so a re-run neither asks again nor notifies again, and
  reports `submitted` as before while the review is open.
- `harnessy jarvis tasks focus` prints the open stored tasks in eight ranked
  groups: overdue, due today, chase, next up, needs attention, new, waiting
  and later. Each open item that is not snoozed is in one group. Each row has
  a fixed reason code and a short reason phrase. `harnessy jarvis tasks
  digest --slot morning|midday|evening|now` prints the reminder text for one
  time of the day, as plain text or JSON, with a `push` title and body for a
  later phone notification. The two commands sync first, like `tasks list`,
  and send no notification. They always report a failed sync, a sync config
  that is not valid and owner names that are not set, and they fail when
  there is no task store. The names that mean "me" come from the first of `--owner-names`,
  `ownerNames` in the task sync config, `HARNESSY_TASKS_OWNER_NAMES` and the
  login name. See "Focus and digest" in `docs/tasks-local-store.md`.
- `harnessy jarvis tasks edit`, `snooze`, `chased`, `pin` and `unpin` change
  one stored task. They write to the hosted store first and queue the change
  when it is not reachable. The tasks service adds `POST /v1/tasks/edit` and
  `POST /v1/tasks/promote`.
- Task items have nine optional fields: `dueAuthority`, `snoozedUntil`,
  `chasedAt`, `chaseCount`, `manualPriority`, `pinExpiresAt`, `importance`,
  `editedAt` and `captureKind`. The store schema stays at version 1.
- A task sync moves a queued change that the service refuses for good to
  `tasks-sync-rejected.json` and continues with the rest of the queue. Only a
  listed refusal code moves a change; every other failure keeps the queue.
  Write commands and the Fathom poll report the number. `tasks list` and
  `followup list` always warn while the file has entries.
  `tasks rejected list` shows the entries and `tasks rejected clear --confirm`
  moves the file to `tasks-sync-rejected.<UTC time>.json`.
- Before a task sync replaces a cache that has changes that were never queued,
  it copies the cache to `tasks.json.pre-sync-<UTC time>` and keeps the five
  newest copies. This also applies when the queue holds other changes.
- `tasks-service/README.md` has a `jq` command that removes the nine optional
  fields, for a rollback to a release with the strict reader.
- `tasks queue list` shows the changes that wait for the tasks service.
  `tasks queue reject-first --confirm` moves the first one to the rejected
  file with code `moved_by_user`, for a change that blocks the queue.
- The portal Tasks page shows the sync state in its header: "Synced 2 min
  ago", "3 waiting to sync", "N changes wait for a service update", "Sync
  failed: ...", "Not syncing (local only)" and "Saving…" during a write. It
  shows the number of rejected changes and "A local change was set aside" for
  a safety copy of the last 7 days, each with the command that gives the
  details, and it has a "Sync now" control. The tasks tile of `GET /v1/tasks`
  has a `sync` object: `configured`, `lastSyncedAt`, `pending`, `rejected`,
  `heldBack`, `safetyCopies`, `lastError` and `revision`.
- The detail of a stored task on the Tasks page edits the title, the owner,
  the waiting-on text and the due date (Today, Tomorrow, Friday, Next week, a
  date picker and Clear). A due-date choice also saves the text that is typed
  in the other fields. `POST /v1/tasks/action` accepts the new actions `edit`
  (`{ id, set }`) and `sync`.
- The `add` and `insert` actions of the portal accept an `id` (a UUID). The
  Tasks page makes one id for each entry and sends it again when you submit
  the entry again after a failure, so the store keeps one item.
- Each stored row of the tasks tile has `createdAt` and the nine optional
  task fields.
- The portal Tasks page opens on a new Focus tab. It shows the stored items
  in the groups of `buildFocus`, in its order: Overdue, Due today, Chase, Next
  up, Needs a date or an owner and New since yesterday, with Waiting on others
  and Later closed below them. The header shows four counts (Overdue, Due
  today, To chase, Open for me). A row shows the owner, the due date ("late" or
  "unconfirmed" in words), the age, the source and the reason. The old tabs
  are unchanged.
- A Focus row can be marked done or dropped, snoozed until tomorrow or
  Monday, dated, delegated and marked as chased. One click confirms a captured
  date. The detail also pins an item to the top for 7 days and sets its
  importance (I1 to I4). Each action uses the existing `complete`, `outcome`
  and `edit` actions of the portal.
- Done and Drop on the Focus tab are sent after 6 seconds. Undo in that time
  sends nothing. Another change, a sync, another tab or screen, and a hidden
  or closed page send the waiting change immediately. The row stays hidden
  until the page shows the list that it read after the change. The key `z`
  is Undo while the notice shows.
- The Focus tab has keys: `j`/`k` or the arrow keys, Enter, `x`, `s` then `t`
  or `m`, `d`, `a`, `c`, `#`, `e`, `n` and `?`. They are off while a field has
  the focus. An action key runs one time for each press and needs a cursor
  that you put on a row. Below 760 px the rows are cards, each group can
  close, and the detail opens as a sheet.
- The tasks tile of the portal has an optional `focus` object (`FocusSchema`
  in the read model). Rows that exist only in Markdown files are not in it;
  `otherSources` counts those that are yours, open and not waiting. The portal reads a cached tasks response again
  when the store file or the Lagos calendar day changes.
- The Fathom poll captures the commitments under "Next Steps" in a meeting
  summary as follow-ups in the task store (`captureKind: "summary"`), with the
  owner that the summary names and the recording as link. A date phrase such
  as "by tomorrow", "by Friday", "next week" or "Dec 5" gives a due date with
  `dueAuthority: "candidate"`, which the user confirms. A commitment that an
  action item of the same note states is not added again. The transcript is
  not read, and nothing is closed: an action item that Fathom marks complete
  is reported as a suggestion in the poll output. `fathom.next_steps: false`
  restores the earlier capture.
- `harnessy jarvis meeting fathom poll --dry-run` fetches and extracts, writes
  nothing, and prints the follow-ups of each new note with kind, owner,
  status, due date and date phrase.
- `harnessy jarvis tasks capture-note --note PATH [--apply]` captures the
  follow-ups of one imported note. It prints by default, stores with
  `--apply`, and creates nothing on a second run. It reads the same settings
  as the poll and refuses a file that is not an imported Fathom note.
- A notification can have a click target (`url`). terminal-notifier opens it,
  ntfy gets the `Click` header and a webhook gets the `url` field. Only an
  `https` URL, or an `http` URL to this machine, is accepted.
- `harnessy jarvis tasks digest --send [--channels desktop,push]` sends the
  task reminder of a slot, once for each day, slot and channel. The midday
  reminder is sent only when it has an item. A reminder that starts more than
  20 minutes late is marked "(late)", and one that starts after the next slot
  is not sent. A send that was refused is tried again one minute later, at
  most 10 times; a send that may have arrived is recorded as `unconfirmed`
  and is never sent again. `--force` only sends and does not count as the
  reminder of the slot. `--at` with `--send` needs `--force`. `--scheduled`
  is for the LaunchAgents: the rules then use the clock and the calendar day
  of the Mac, so a Mac that is not on Lagos time sends at its local times. The push channel on the Mac needs
  `HARNESSY_TASKS_NTFY_URL`, `HARNESSY_TASKS_NTFY_TOPIC` and
  `HARNESSY_TASKS_NTFY_TOKEN_FILE`. `tasks reminders status` prints the last
  3 days of `reminders-state.json`, and with `--server` the phone reminders
  of the tasks service. See "Reminders" in
  `docs/tasks-local-store.md`.
- `harnessy jarvis tasks schedule plan` prints three LaunchAgents
  (`com.flow-harness.tasks-digest.morning`, `.midday`, `.evening`) and
  `schedule install --apply` writes them with a backup. Neither loads a job.
  The portal Jobs page lists the three jobs, as "not installed" until their
  plist files exist.
- The tasks service can send the reminder to a phone through ntfy when
  `TASKS_REMINDER_SLOTS`, `TASKS_NTFY_URL`, `TASKS_NTFY_TOPIC`,
  `TASKS_NTFY_TOKEN_FILE` and `TASKS_OWNER_NAMES` are set. It is off by
  default. `TASKS_NTFY_ALLOW_INTERNAL_HTTP=1` with the host in
  `TASKS_NTFY_INTERNAL_HOSTS` allows plain `http` to an ntfy host on the
  internal network. `GET /health` adds `reminders: { enabled }` and the
  capabilities `reminders` and `reminders-status`. `GET /v1/reminders/status`
  returns the status of the phone reminders of the last 3 days, with no task
  text.
- `harnessy jarvis tasks health` prints one report on the task service, the
  queue, the reminders and the scheduled jobs. Its exit code is 1 when the
  service does not answer or refuses the token, a change was refused or is
  held back, or a reminder failed, is missing, or its job failed or is not
  loaded. It also reads the phone reminders of the service and reports one
  that failed or is missing.
- The morning task digest has a "Needs a look:" line when a change was
  refused or the last run of a scheduled job failed.

### Fixed

- The portal sent add, insert, complete, outcome and resolve actions, and the
  first action on a row from a Markdown file, only to the local cache. The next
  sync replaced the cache with the hosted copy and erased them. The portal now
  sends each of these changes to the hosted store first, and queues it when
  that store is not reachable, as the CLI does. A row from a Markdown file is
  stored on the hosted store with its source, one time only.
- `harnessy engineering tick` admits a proof-only job whose pinned source is an
  ancestor of the current base. Before, merging the reviewed pull request moved
  the base, and the controller refused every proof-only successor that pinned
  the original source, which the runner requires.
- Skill registration preserves unrelated entries and rejects conflicting names.
  Skill replacement requires a matching Harnessy ownership record, even with
  `--force`. Unmarked older installations must be inspected and moved explicitly
  before replacement. Malformed agent settings are preserved and reported.
- Keep the macOS meeting service running with persistent launchd startup, crash
  recovery and stable boot-session and volume identities. Recovery preserves
  publication leases and refuses uncertain delivery. The community worker retries
  an operation that expires before it acquires a publication lease.

- Review and cockpit buttons in `harnessy open` now use the authenticated local
  openers. The portal shows progress and launch errors. Meeting and community
  code exchange establish a local document before opening the clean inbox,
  which preserves Strict cookies and the origin needed by review forms.
- `harnessy work` sent two notifications when it stopped for review before
  the push; it now sends one.
- `harnessy work` no longer commits raw bytes for paths that a configured git
  filter driver (for example `filter=lfs`) should clean. Harnessy keeps filter
  drivers off on its own git commands, so before `git add --all` it asks
  `git check-attr -z filter` about every path the commit would include, both
  the paths it would stage and the ones already staged. When a path
  names a driver defined in git config, the run hands off with
  `filter_driver_paths` and commits nothing. The handoff tells the reviewer to
  restage those paths with the filter enabled (`git add --renormalize`) and
  check the staged content before committing.
- `harnessy work` now tells the agent exactly which commands it can run. With
  `--agent-allow`, the prompt lists the allowed command patterns (for example
  `node_modules/.bin/vitest run <args>`). It says that other runners such as
  `npx`, `pnpm`, `npm`, `yarn` and `bun` are blocked unless listed, and that
  commands run from the worktree root, so a monorepo package needs
  `--root <package dir>` or a test path. Without `--agent-allow`, the prompt
  says there is no shell. Run 3's agent had tried `pnpm exec vitest` and
  `npx vitest`, was denied, and never ran the allowed form.
- Release installs and the workspace retain the `toml@5.0.1` override, the first
  release that fixes three quadratic or unbounded parsing denial-of-service
  advisories (GHSA-4qx8-w7c3-pj3p, GHSA-9j65-hcg3-gc64, GHSA-9qmh-m7c6-f92p).
  Earlier Effect beta.85 declared `toml@^4.1.1`; Effect 4.1.3 no longer installs
  that parser. `install.mjs` and local release installs retain the safe override
  for any dependency that requests it. TOML integers beyond
  `Number.MAX_SAFE_INTEGER` now fail to parse instead of losing precision. The
  workspace also moves `ip-address` to 10.7.4 (GHSA-rxp7-6hxx-x8q5), and the
  Executor moves `dompurify` to 3.4.17 (GHSA-cg2g-xh64-v4q7,
  GHSA-mrv2-3pqr-j5jr, GHSA-c6gr-qvv4-5v3f).
- The Tasks page showed the list of a read that started before a change for
  up to 30 seconds. The read after a change now waits for a read that is in
  progress and then reads again, and the page stays busy until that list is
  shown.
