# Hosted task store

This service is the always-on primary copy of the Harnessy task store. The
Mac keeps `~/.harnessy/portal/tasks.json` as a cache and uses
`harnessy jarvis tasks sync` to exchange changes.

The document `revision` field is the optimistic-concurrency token. It is
separate from the schema `version` field, which stays at 1. A write with a
stale revision receives HTTP 409.

## Auth

All routes except `GET /health` and `GET /v1/health` require a bearer token.
Store the token in a file with mode 0600. Do not put the token in this
repository. The Mac reads `~/.config/harnessy/tasks-sync.token`. The sync
config at `~/.config/harnessy/tasks-sync.json` holds the endpoint URL and
the token file path. It can also hold the optional list setting below.

## Show sync warnings in lists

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

## Deploy

Build the image for `linux/amd64` (the VPS architecture) from the repository root, load it on the VPS, and start this
compose file in a new directory such as `/opt/harnessy-tasks`. The compose
file attaches the container to the existing Coolify `coolify` network with
Traefik labels. It does not change the Coolify proxy or existing apps.

Copy `docker-compose.yml` and a `tasks.token` file (mode 0600) into that
directory. Before the first start, create the data directory so Docker does
not create a root-owned mount that the non-root service (uid/gid 1003) cannot
write:

```sh
sudo install -d -m 0700 -o 1003 -g 1003 ./data
```

Then start the compose project. The token is mounted into the container and is
not set as an environment variable. Keep the service non-root.

Default URL: `https://tasks.187-77-170-118.sslip.io`

## Health and capabilities

`GET /health` and `GET /v1/health` need no token. The answer is:

```json
{ "ok": true, "api": 2, "build": "dev", "capabilities": ["edit", "promote", "meeting-next-steps"] }
```

- `api` is the API generation. Generation 2 added `build` and `capabilities`.
- `build` is the value of the `TASKS_BUILD` environment variable. Set it to the
  commit of the image, for example in the compose file. The default is `dev`.
- `capabilities` always has `edit`, `promote` and `meeting-next-steps`. It also
  has `priority-batch` when `TASKS_ENABLE_PRIORITY_BATCH=1`.
- `meeting-next-steps` means that `POST /v1/followups/ingest` stores the item
  fields `captureKind`, `status`, `waitingOn`, `due` and `dueAuthority`, and
  accepts a batch of at most 80 items. A captured `due` is always stored with
  `dueAuthority: "candidate"`; the route refuses `"human"`. The route also
  refuses a `due` that is not a real day, a `waitingOn` on an item whose
  status is not `waiting`, and a `link` that is not `https://fathom.video/...`.

The Mac reads this route before it sends an edit or a promote. If the service
does not list the capability, a new edit fails with `service_too_old` and
nothing is written. A queued edit, and each change that was queued after it,
stays in the queue; the sync sends the earlier changes and reports the rest
as `heldBack`.

The Mac also reads this route before it captures a meeting note. If the
service does not list `meeting-next-steps`, the Mac captures the action items
in the earlier form, which needs no capability, and keeps the note in a
pending list until the service is new. A batch with the newer fields that is
in the queue is not sent to a service without the capability.

## Deploy order: the Mac first, then the service

Install the new release on every Mac that syncs. Then deploy the new service.

The new service sends each item with the nine optional keys, and a release
older than this one has a strict reader that cannot install such an item: its
write arrives on the service, but its own cache stays old and the command
fails. The new Mac release works with the old service for every earlier
operation; only `edit` and `promote` wait (`service_too_old`) until the
service is new. Meeting capture keeps the earlier form until the service is
new, and then adds the Next Steps follow-ups of the notes that waited.

## Error status

- 400: a refusal that the same request can never pass (a validation code such
  as `invalid_title`, `owner_required`, `task_closed`), or a request without a
  valid revision.
- 404 `task_missing`, 409 `stale_revision`, 423 `tasks_busy`.
- 500: a full or unwritable store, a fault (`failed`) and every code that is
  not in the list above.

The Mac moves a queued change to its rejected file only for the codes in
`TASK_PERMANENT_REFUSAL_CODES` (`src/jarvis/tasks/store.ts`) with a 4xx
status. For every other answer the change stays in the queue.

## Item fields and older readers

Schema `version` stays 1. An item has 18 required keys. This version adds nine
optional keys: `dueAuthority`, `snoozedUntil`, `chasedAt`, `chaseCount`,
`manualPriority`, `pinExpiresAt`, `importance`, `editedAt` and `captureKind`.

- A read fills an absent optional key with its default. A read does not write
  the file.
- Each write stores all nine keys on every item.
- A key that this version does not know is kept when its value is a string, a
  number, a boolean or null, the key and value are smaller than 256 bytes, and
  the item has at most 16 such keys.

A release older than this one has a strict reader. It refuses an item that has
one of the nine keys, from the file or from the service. The service adds the
nine keys to every item that it sends, also before the first write to the
file. See "Deploy order" above.

## Roll back to the strict reader

Use this procedure only if the service must go back to a release that has the
strict reader. It removes the nine optional keys from every item. The values
in those keys are lost, so keep the original file.

1. Stop the service.
2. Make a copy of `tasks.json`.
3. Run this command in the data directory:

   ```sh
   jq -c '.items |= map(del(.dueAuthority, .snoozedUntil, .chasedAt, .chaseCount, .manualPriority, .pinExpiresAt, .importance, .editedAt, .captureKind))' tasks.json > tasks.downgraded.json
   ```

4. Replace `tasks.json` with `tasks.downgraded.json`. Keep mode 0600 and the
   owner of the service (uid/gid 1003).
5. Start the old release.

The command does not remove keys that a later version added. If an item has
such a key, remove that key in the same way.
