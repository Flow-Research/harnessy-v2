/**
 * `harnessy jarvis tasks` — non-interactive JSON commands for the local task
 * store. The 18:30 Africa/Lagos close-out routine can call `closeout`.
 *
 * `followup add|list|resolve` serve the 8:00, 13:00 and 18:30 check-ins.
 *
 * These commands never write brief, reminder, register or status Markdown.
 * `--write-note` is the only way a note file is appended, and only from the CLI.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import process from "node:process";

import { Console } from "effect";
import { Command, Flag as Options } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { JarvisConfigReader } from "../jarvis/config.ts";
import { readFathomNoteForCapture } from "../jarvis/fathom/host.ts";
import { FATHOM_NOTE_MAX_BYTES } from "../jarvis/fathom/import-notes.ts";
import { JarvisPathResolver } from "../jarvis/paths.ts";
import {
	appendCloseoutNote,
	applyMutation,
	type CloseoutEntry,
	captureMeetingFollowups,
	defaultTasksFile,
	type FollowupInput,
	type FollowupView,
	flushTasksQueue,
	followupsForView,
	ingestBriefFile,
	lagosCalendarDate,
	learnMeetingCapability,
	meetingOwnerNamesNotice,
	parseTaskEdit,
	planMeetingCapture,
	type ResolveEntry,
	readMeetingPendingList,
	renderMeetingNotePlan,
	resolveMeetingOwnerNames,
	resolveSyncConfig,
	snoozeDay,
	syncTasks,
	type TaskEdit,
	type TaskOutcome,
	TaskRefused,
	TasksState,
	taskDayAfter,
	tasksSyncConfigPath,
	validateCloseoutNote,
} from "../jarvis/tasks/index.ts";
import {
	archiveRejected,
	defaultQueuePath,
	defaultRejectedPath,
	describeMutation,
	lastSuccessfulSync,
	readQueue,
	readRejected,
	recentSafetyCopies,
	rejectFirstQueued,
	type TasksSyncConfig,
} from "../jarvis/tasks/sync.ts";
import { targetOption } from "./shared.ts";

import { taskPriorityCommand } from "./task-priority.ts";

const homeRootOption = Options.String("home-root").pipe(
	Options.optional,
	Options.withDescription("Home-like root that holds ~/.harnessy/portal/tasks.json. Defaults to the user home."),
);
const stateDirOption = Options.String("state-dir").pipe(
	Options.optional,
	Options.withDescription("Portal state directory containing tasks.json. Overrides the default under home-root."),
);
const tasksFileOption = Options.String("tasks-file").pipe(
	Options.optional,
	Options.withDescription("Explicit tasks.json path. Overrides --state-dir and --home-root."),
);
const endpointOption = Options.String("endpoint").pipe(
	Options.optional,
	Options.withDescription(
		"Hosted tasks URL. Defaults to HARNESSY_TASKS_ENDPOINT or ~/.config/harnessy/tasks-sync.json.",
	),
);
const tokenFileOption = Options.String("token-file").pipe(
	Options.optional,
	Options.withDescription(
		"Path of the bearer token file (mode 0600). Defaults to HARNESSY_TASKS_TOKEN_FILE or the path in the sync config.",
	),
);
const syncConfigOption = Options.String("sync-config").pipe(
	Options.optional,
	Options.withDescription("Path of the sync config JSON (endpoint and tokenFile)."),
);

const resolveFile = (
	homeRoot: Option.Option<string>,
	stateDir: Option.Option<string>,
	tasksFile: Option.Option<string>,
): string => {
	const explicit = Option.getOrUndefined(tasksFile) ?? process.env.HARNESSY_TASKS_FILE?.trim();
	if (explicit) return resolve(explicit);
	const dir = Option.getOrUndefined(stateDir);
	if (dir !== undefined) return resolve(dir, "tasks.json");
	return defaultTasksFile(resolve(Option.getOrUndefined(homeRoot) ?? homedir()));
};

const syncOptions = {
	endpoint: endpointOption,
	tokenFile: tokenFileOption,
	syncConfig: syncConfigOption,
};

const configFrom = (
	endpoint: Option.Option<string>,
	tokenFile: Option.Option<string>,
	syncConfig: Option.Option<string>,
) =>
	resolveSyncConfig({
		endpoint: Option.getOrUndefined(endpoint),
		tokenFile: Option.getOrUndefined(tokenFile),
		configFile: Option.getOrUndefined(syncConfig),
	});

const print = (value: unknown) => Console.log(JSON.stringify(value, null, 2));

const fail = (error: unknown): Effect.Effect<never> => {
	const code = error instanceof TaskRefused ? error.code : error instanceof Error ? error.message : "failed";
	// A refusal that explains itself (for example `service_too_old`) also prints its message.
	const message = error instanceof TaskRefused && error.message !== code ? { message: error.message } : {};
	return print({ ok: false, error: code, ...message }).pipe(
		Effect.flatMap(() => Effect.die(error instanceof Error ? error : new Error(code))),
	);
};

const runAsync = <T>(body: () => Promise<T>): Effect.Effect<void> =>
	Effect.tryPromise({
		try: () => body(),
		catch: (cause) => (cause instanceof Error ? cause : new Error("failed")),
	}).pipe(
		Effect.flatMap((value) => print({ ok: true, ...value })),
		Effect.catch((error) => fail(error)),
	);

type SyncFailureKind = "401" | "timeout" | "unreachable" | "queue pending" | "sync_failed";

const classifySyncFailure = (error: unknown): SyncFailureKind => {
	if (error instanceof TaskRefused) return error.code === "unauthorized" ? "401" : "sync_failed";
	// Node fetch wraps connection and timeout errors in a TypeError with a cause.
	const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
	if (!(cause instanceof Error)) return "sync_failed";
	const code = "code" in cause ? cause.code : undefined;
	if (
		cause.name === "TimeoutError" ||
		code === "ETIMEDOUT" ||
		(typeof code === "string" && /^UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT$/u.test(code))
	)
		return "timeout";
	if (
		(error instanceof TypeError && error.message === "fetch failed") ||
		(typeof code === "string" &&
			["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN"].includes(code))
	)
		return "unreachable";
	return "sync_failed";
};

const syncBeforeList = async (file: string, config: TasksSyncConfig | undefined) => {
	if (config === undefined) return {};
	const kind = await syncTasks({ tasksFile: file, config }).then(
		(result): SyncFailureKind | undefined => (result.remaining > 0 ? "queue pending" : undefined),
		classifySyncFailure,
	);
	if (kind === undefined) return {};
	const override = process.env.HARNESSY_TASKS_SHOW_SYNC_FAILURE;
	const enabled = override === "0" || override === "1" ? override === "1" : config.showSyncFailure === true;
	if (!enabled) return {};
	const pending = Result.getOrUndefined(Result.try(() => readQueue(defaultQueuePath(file)).items.length));
	if (kind === "queue pending" && pending === 0) return {};
	const hasPending = pending !== undefined && pending > 0;
	const queueMessage = hasPending ? ` ${pending} local change${pending === 1 ? "" : "s"} not yet synced.` : "";
	const status = kind === "queue pending" ? "incomplete" : "failed";
	const lastSuccessfulSyncAt = lastSuccessfulSync(file);
	console.warn(
		`Warning: task sync ${status} (${kind}). Showing local cache.${queueMessage} Last successful sync: ${lastSuccessfulSyncAt ?? "unknown"}.`,
	);
	return { syncWarning: { kind, ...(hasPending ? { pending } : {}), lastSuccessfulSyncAt } };
};

/** What a write must not hide: refused queued changes, and changes that wait for a newer service. */
const syncNotes = (applied: {
	readonly rejected: number;
	readonly heldBack?: unknown;
	readonly rejectedQuarantined?: string;
	readonly safetyCopy?: string;
}) => ({
	...(applied.rejected > 0 ? { rejected: applied.rejected } : {}),
	...(applied.heldBack === undefined ? {} : { heldBack: applied.heldBack }),
	...(applied.rejectedQuarantined === undefined ? {} : { rejectedQuarantined: applied.rejectedQuarantined }),
	...(applied.safetyCopy === undefined ? {} : { safetyCopy: applied.safetyCopy }),
});

/**
 * A safety copy holds a local change that was never sent to the service. A list
 * says so for 7 days after the copy was made, whatever the `showSyncFailure` setting.
 */
const safetyCopyWarning = (file: string) => {
	const copies = recentSafetyCopies(file);
	const newest = copies[0];
	if (newest === undefined) return {};
	const message = `A local task change that was never sent to the task service was set aside before a sync replaced the local file. ${copies.length === 1 ? "The copy is" : `There are ${copies.length} copies; the newest is`}: ${newest}`;
	console.warn(`Warning: ${message}`);
	return { safetyCopyWarning: { count: copies.length, newest, message } };
};

/**
 * Changes that the task service refused are never silent: a list always says
 * so. This warning does not depend on the `showSyncFailure` setting.
 */
const rejectedWarning = (file: string) => {
	const path = defaultRejectedPath(file);
	const count = Result.getOrUndefined(Result.try(() => readRejected(path).items.length));
	if (count === 0) return {};
	const message =
		count === undefined
			? `The file of refused task changes cannot be read: ${path}.`
			: `${count} task change${count === 1 ? " was" : "s were"} refused by the task service and not saved there. Run: harnessy jarvis tasks rejected list`;
	console.warn(`Warning: ${message}`);
	return { rejectedWarning: { count: count ?? null, file: path, message } };
};

const shared = {
	homeRoot: homeRootOption,
	stateDir: stateDirOption,
	tasksFile: tasksFileOption,
	...syncOptions,
};

export const jarvisTasksListCommand = Command.make(
	"list",
	{
		...shared,
		includeDone: Options.Boolean("include-done").pipe(
			Options.withDefault(false),
			Options.withDescription("Include done and dropped tasks."),
		),
	},
	({ homeRoot, stateDir, tasksFile, includeDone, endpoint, tokenFile, syncConfig }) =>
		runAsync(async () => {
			const file = resolveFile(homeRoot, stateDir, tasksFile);
			const config = configFrom(endpoint, tokenFile, syncConfig);
			const warning = await syncBeforeList(file, config);
			const items = new TasksState(file)
				.read()
				.items.filter((item) => includeDone || (item.status !== "done" && item.status !== "dropped"));
			return { items, ...warning, ...rejectedWarning(file), ...safetyCopyWarning(file) };
		}),
);

export const jarvisTasksIngestCommand = Command.make(
	"ingest",
	{
		...shared,
		brief: Options.String("brief").pipe(Options.withDescription("Path of the daily brief Markdown to ingest.")),
		date: Options.String("date").pipe(
			Options.optional,
			Options.withDescription("Brief calendar date (YYYY-MM-DD). Defaults to today in Africa/Lagos."),
		),
	},
	({ homeRoot, stateDir, tasksFile, brief, date, endpoint, tokenFile, syncConfig }) =>
		runAsync(async () => {
			const day = Option.getOrUndefined(date) ?? lagosCalendarDate(new Date());
			const file = resolveFile(homeRoot, stateDir, tasksFile);
			const briefPath = resolve(brief);
			const markdown = readFileSync(briefPath, "utf8");
			const mutation = { op: "ingest" as const, markdown, date: day, path: briefPath, displayRef: `brief ${day}` };
			const applied = await applyMutation({
				tasksFile: file,
				config: configFrom(endpoint, tokenFile, syncConfig),
				mutation,
				applyLocal: (state) => ingestBriefFile(state, briefPath, { date: day }),
				mutationForQueue: (result) => ({
					...mutation,
					allocations: (
						(result as { items?: ReadonlyArray<{ id: string; fingerprint: string | null }> }).items ?? []
					)
						.filter((item) => item.fingerprint !== null)
						.map((item) => ({ id: item.id, fingerprint: item.fingerprint as string })),
				}),
			});
			if (applied.mode === "queued") {
				const result = applied.result as {
					created: number;
					matched: number;
					tombstoned: number;
					sidecarPath: string;
					sidecar: { items: unknown };
				};
				return {
					created: result.created,
					matched: result.matched,
					tombstoned: result.tombstoned,
					sidecarPath: result.sidecarPath,
					items: result.sidecar.items,
					mode: applied.mode,
					revision: applied.revision,
					...syncNotes(applied),
				};
			}
			// Remote ingest does not write a local sidecar; a later local ingest can.
			return {
				created: (applied.result as { created?: number }).created ?? 0,
				matched: (applied.result as { matched?: number }).matched ?? 0,
				tombstoned: (applied.result as { tombstoned?: number }).tombstoned ?? 0,
				items: (applied.result as { items?: unknown }).items ?? [],
				mode: applied.mode,
				revision: applied.revision,
				...syncNotes(applied),
			};
		}),
);

export const jarvisTasksAddCommand = Command.make(
	"add",
	{
		...shared,
		title: Options.String("title").pipe(Options.withDescription("Task title.")),
		owner: Options.String("owner").pipe(Options.optional, Options.withDescription("Optional owner name.")),
		due: Options.String("due").pipe(Options.optional, Options.withDescription("Optional due date (YYYY-MM-DD).")),
		project: Options.String("project").pipe(Options.optional, Options.withDescription("Optional project name.")),
		priority: Options.Int("priority").pipe(
			Options.optional,
			Options.withDescription("Sort priority; lower numbers come first (0–10000)."),
		),
		index: Options.Int("index").pipe(
			Options.optional,
			Options.withDescription("Insert at this 0-based position. Omit to append."),
		),
	},
	({ homeRoot, stateDir, tasksFile, title, owner, due, project, priority, index, endpoint, tokenFile, syncConfig }) =>
		runAsync(async () => {
			const file = resolveFile(homeRoot, stateDir, tasksFile);
			const fields = {
				id: randomUUID(),
				title,
				owner: Option.getOrUndefined(owner) ?? null,
				due: Option.getOrUndefined(due) ?? null,
				project: Option.getOrUndefined(project) ?? null,
				...(Option.isSome(priority) ? { priority: Option.getOrUndefined(priority) } : {}),
				...(Option.isSome(index) ? { index: Option.getOrUndefined(index) } : {}),
			};
			const applied = await applyMutation({
				tasksFile: file,
				config: configFrom(endpoint, tokenFile, syncConfig),
				mutation: { op: "add", fields },
				applyLocal: (state) => state.add(fields),
			});
			const item =
				applied.mode === "queued"
					? applied.result
					: new TasksState(file).read().items.find((row) => row.id === fields.id);
			return { item, mode: applied.mode, revision: applied.revision, ...syncNotes(applied) };
		}),
);

export const jarvisTasksOutcomeCommand = Command.make(
	"outcome",
	{
		...shared,
		id: Options.String("id").pipe(Options.withDescription("Store UUID of the task.")),
		outcome: Options.String("outcome").pipe(
			Options.withDescription("Outcome: done, carried, dropped, or delegated."),
		),
		owner: Options.String("owner").pipe(
			Options.optional,
			Options.withDescription("Required when --outcome delegated: the person now waiting."),
		),
		date: Options.String("date").pipe(
			Options.optional,
			Options.withDescription("carriedFrom date (YYYY-MM-DD). Defaults to today in Africa/Lagos."),
		),
	},
	({ homeRoot, stateDir, tasksFile, id, outcome, owner, date, endpoint, tokenFile, syncConfig }) =>
		runAsync(async () => {
			const value = outcome.trim().toLowerCase();
			if (value !== "done" && value !== "carried" && value !== "dropped" && value !== "delegated")
				throw new TaskRefused("invalid_outcome");
			const file = resolveFile(homeRoot, stateDir, tasksFile);
			const applied = await applyMutation({
				tasksFile: file,
				config: configFrom(endpoint, tokenFile, syncConfig),
				mutation: {
					op: "outcome",
					id,
					outcome: value,
					owner: Option.getOrUndefined(owner) ?? null,
					date: Option.getOrUndefined(date),
				},
				applyLocal: (state) =>
					state.applyOutcome(id, value, {
						owner: Option.getOrUndefined(owner) ?? null,
						date: Option.getOrUndefined(date),
					}),
			});
			const item =
				applied.mode === "queued" ? applied.result : new TasksState(file).read().items.find((row) => row.id === id);
			return { item, mode: applied.mode, revision: applied.revision, ...syncNotes(applied) };
		}),
);

const idOption = Options.String("id").pipe(Options.withDescription("Store UUID of the task or follow-up."));

/** Send one edit to the hosted store first. When the store is not reachable, apply it to the cache and queue it. */
const editTask = async (file: string, config: TasksSyncConfig | undefined, id: string, set: TaskEdit) => {
	const applied = await applyMutation({
		tasksFile: file,
		config,
		mutation: { op: "edit", id, set },
		applyLocal: (state) => state.edit(id, set),
	});
	const item =
		applied.mode === "queued" ? applied.result : new TasksState(file).read().items.find((row) => row.id === id);
	return { item, mode: applied.mode, revision: applied.revision, ...syncNotes(applied) };
};

export const jarvisTasksEditCommand = Command.make(
	"edit",
	{
		...shared,
		id: idOption,
		title: Options.String("title").pipe(Options.optional, Options.withDescription("New title.")),
		owner: Options.String("owner").pipe(
			Options.optional,
			Options.withDescription('New owner name. An empty value ("") removes the owner.'),
		),
		due: Options.String("due").pipe(Options.optional, Options.withDescription("New due date (YYYY-MM-DD).")),
		clearDue: Options.Boolean("clear-due").pipe(
			Options.withDefault(false),
			Options.withDescription("Remove the due date."),
		),
		authority: Options.String("authority").pipe(
			Options.optional,
			Options.withDescription(
				"Who set the due date: human (confirmed, the default with --due) or candidate (captured, not confirmed).",
			),
		),
		project: Options.String("project").pipe(
			Options.optional,
			Options.withDescription('New project name. An empty value ("") removes it.'),
		),
		link: Options.String("link").pipe(
			Options.optional,
			Options.withDescription('New http(s) link. An empty value ("") removes it.'),
		),
		waitingOn: Options.String("waiting-on").pipe(
			Options.optional,
			Options.withDescription('What or whom the item waits on. An empty value ("") removes it.'),
		),
		status: Options.String("status").pipe(
			Options.optional,
			Options.withDescription("New open status: todo, doing or waiting. Use outcome to close an item."),
		),
		importance: Options.String("importance").pipe(
			Options.optional,
			Options.withDescription("Importance: I1, I2, I3, I4, or none to remove it."),
		),
	},
	({
		homeRoot,
		stateDir,
		tasksFile,
		id,
		title,
		owner,
		due,
		clearDue,
		authority,
		project,
		link,
		waitingOn,
		status,
		importance,
		endpoint,
		tokenFile,
		syncConfig,
	}) =>
		runAsync(async () => {
			if (clearDue && Option.isSome(due)) throw new TaskRefused("invalid_due");
			const level = Option.getOrUndefined(importance)?.trim();
			// The store validates each value. Here the flags only become the edit.
			const set = {
				...(Option.isSome(title) ? { title: title.value } : {}),
				...(Option.isSome(owner) ? { owner: owner.value } : {}),
				...(Option.isSome(due) ? { due: due.value } : clearDue ? { due: null } : {}),
				...(Option.isSome(authority) ? { dueAuthority: authority.value.trim().toLowerCase() } : {}),
				...(Option.isSome(project) ? { project: project.value } : {}),
				...(Option.isSome(link) ? { link: link.value } : {}),
				...(Option.isSome(waitingOn) ? { waitingOn: waitingOn.value } : {}),
				...(Option.isSome(status) ? { status: status.value.trim().toLowerCase() } : {}),
				...(level === undefined ? {} : { importance: level.toLowerCase() === "none" ? null : level.toUpperCase() }),
			};
			if (Object.keys(set).length === 0) throw new TaskRefused("nothing_to_edit");
			return editTask(
				resolveFile(homeRoot, stateDir, tasksFile),
				configFrom(endpoint, tokenFile, syncConfig),
				id,
				parseTaskEdit(set),
			);
		}),
);

export const jarvisTasksSnoozeCommand = Command.make(
	"snooze",
	{
		...shared,
		id: idOption,
		until: Options.String("until").pipe(
			Options.optional,
			Options.withDescription(
				"Day the snooze ends: YYYY-MM-DD, tomorrow, or monday (the next Monday). Days are in Africa/Lagos.",
			),
		),
		clear: Options.Boolean("clear").pipe(Options.withDefault(false), Options.withDescription("Remove the snooze.")),
	},
	({ homeRoot, stateDir, tasksFile, id, until, clear, endpoint, tokenFile, syncConfig }) =>
		runAsync(async () => {
			if (clear === Option.isSome(until)) throw new TaskRefused("invalid_snooze");
			const snoozedUntil = Option.isSome(until) ? snoozeDay(until.value, lagosCalendarDate(new Date())) : null;
			return editTask(resolveFile(homeRoot, stateDir, tasksFile), configFrom(endpoint, tokenFile, syncConfig), id, {
				snoozedUntil,
			});
		}),
);

export const jarvisTasksChasedCommand = Command.make(
	"chased",
	{
		...shared,
		id: idOption,
		snoozeDays: Options.Int("snooze-days").pipe(
			Options.withDefault(2),
			Options.withDescription("Snooze the item for this many days after the chase (0 to 365). 0 does not snooze."),
		),
	},
	({ homeRoot, stateDir, tasksFile, id, snoozeDays, endpoint, tokenFile, syncConfig }) =>
		runAsync(async () => {
			if (!Number.isInteger(snoozeDays) || snoozeDays < 0 || snoozeDays > 365)
				throw new TaskRefused("invalid_snooze");
			const today = lagosCalendarDate(new Date());
			return editTask(resolveFile(homeRoot, stateDir, tasksFile), configFrom(endpoint, tokenFile, syncConfig), id, {
				chased: today,
				...(snoozeDays === 0 ? {} : { snoozedUntil: taskDayAfter(today, snoozeDays) }),
			});
		}),
);

export const jarvisTasksPinCommand = Command.make(
	"pin",
	{
		...shared,
		id: idOption,
		priority: Options.Int("priority").pipe(
			Options.withDescription("Pinned rank; lower numbers come first (0–10000)."),
		),
		days: Options.Int("days").pipe(
			Options.withDefault(7),
			Options.withDescription("How many days the pin lasts (1 to 365)."),
		),
	},
	({ homeRoot, stateDir, tasksFile, id, priority, days, endpoint, tokenFile, syncConfig }) =>
		runAsync(async () => {
			if (!Number.isInteger(days) || days < 1 || days > 365) throw new TaskRefused("invalid_pin");
			return editTask(resolveFile(homeRoot, stateDir, tasksFile), configFrom(endpoint, tokenFile, syncConfig), id, {
				manualPriority: priority,
				pinExpiresAt: new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString(),
			});
		}),
);

export const jarvisTasksUnpinCommand = Command.make(
	"unpin",
	{ ...shared, id: idOption },
	({ homeRoot, stateDir, tasksFile, id, endpoint, tokenFile, syncConfig }) =>
		runAsync(async () =>
			editTask(resolveFile(homeRoot, stateDir, tasksFile), configFrom(endpoint, tokenFile, syncConfig), id, {
				manualPriority: null,
			}),
		),
);

const readCloseoutInput = (
	input: string,
): {
	readonly date?: string;
	readonly outcomes: CloseoutEntry[];
	readonly followups: FollowupInput[];
	readonly resolve: ResolveEntry[];
	readonly note?: string;
} => {
	const raw = input === "-" ? readFileSync(0, "utf8") : readFileSync(resolve(input), "utf8");
	const value: unknown = JSON.parse(raw);
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new TaskRefused("invalid_body");
	const body = value as Record<string, unknown>;
	if (body.date !== undefined && (typeof body.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(body.date)))
		throw new TaskRefused("invalid_due");
	if (body.outcomes === undefined && (body.followups !== undefined || body.resolve !== undefined)) body.outcomes = [];
	if (!Array.isArray(body.outcomes)) throw new TaskRefused("invalid_body");
	if (body.followups !== undefined && !Array.isArray(body.followups)) throw new TaskRefused("invalid_body");
	if (body.resolve !== undefined && !Array.isArray(body.resolve)) throw new TaskRefused("invalid_body");
	const text = (row: Record<string, unknown>, key: string): string | null | undefined => {
		const value = row[key];
		if (value === undefined || value === null) return value;
		if (typeof value !== "string") throw new TaskRefused("invalid_body");
		return value;
	};
	const rowOf = (entry: unknown): Record<string, unknown> => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new TaskRefused("invalid_body");
		return entry as Record<string, unknown>;
	};
	const followups: Array<FollowupInput & { id: string }> = ((body.followups ?? []) as unknown[]).map((entry) => {
		const row = rowOf(entry);
		const title = text(row, "title");
		if (typeof title !== "string") throw new TaskRefused("invalid_title");
		if (row.priority !== undefined && !Number.isInteger(row.priority)) throw new TaskRefused("invalid_priority");
		return {
			title,
			id: typeof row.id === "string" ? row.id : randomUUID(),
			owner: text(row, "owner") ?? null,
			waitingOn: text(row, "waitingOn") ?? null,
			due: text(row, "due") ?? null,
			link: text(row, "link") ?? null,
			project: text(row, "project") ?? null,
			...(row.priority === undefined ? {} : { priority: row.priority as number }),
		};
	});
	const resolveEntries: ResolveEntry[] = ((body.resolve ?? []) as unknown[]).map((entry) => {
		const row = rowOf(entry);
		if (typeof row.id !== "string") throw new TaskRefused("invalid_body");
		return { id: row.id, note: text(row, "note") ?? null };
	});
	const outcomes: CloseoutEntry[] = body.outcomes.map((entry) => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new TaskRefused("invalid_body");
		const row = entry as Record<string, unknown>;
		if (typeof row.id !== "string" || typeof row.outcome !== "string") throw new TaskRefused("invalid_body");
		const outcome = row.outcome as TaskOutcome;
		if (outcome !== "done" && outcome !== "carried" && outcome !== "dropped" && outcome !== "delegated")
			throw new TaskRefused("invalid_outcome");
		return {
			id: row.id,
			outcome,
			...(typeof row.owner === "string" ? { owner: row.owner } : {}),
		};
	});
	return {
		outcomes,
		followups,
		resolve: resolveEntries,
		...(typeof body.date === "string" ? { date: body.date } : {}),
		...(typeof body.note === "string" ? { note: body.note } : {}),
	};
};

export const jarvisTasksCloseoutCommand = Command.make(
	"closeout",
	{
		...shared,
		input: Options.String("input").pipe(
			Options.withDescription(
				'JSON file of { "outcomes": [...], "followups"?: [...], "resolve"?: [...], "date"?, "note"? }. Use - to read stdin.',
			),
		),
		writeNote: Options.Boolean("write-note").pipe(
			Options.withDefault(false),
			Options.withDescription("Append options.note (or the JSON note) as a jarvis followup note. Off by default."),
		),
		note: Options.String("note").pipe(
			Options.optional,
			Options.withDescription("Optional narrative. Used only with --write-note."),
		),
		target: targetOption,
	},
	({ homeRoot, stateDir, tasksFile, input, writeNote, note, target, endpoint, tokenFile, syncConfig }) =>
		runAsync(async () => {
			const payload = readCloseoutInput(input);
			const narrative = Option.getOrUndefined(note) ?? payload.note;
			let noteBody: string | undefined;
			if (writeNote) {
				const validated = Result.try(() => validateCloseoutNote(narrative ?? ""));
				if (Result.isFailure(validated)) {
					const error = validated.failure;
					const code = error instanceof Error && error.message === "empty_note" ? "empty_note" : "invalid_note";
					throw new TaskRefused(code);
				}
				noteBody = validated.success;
			}
			const file = resolveFile(homeRoot, stateDir, tasksFile);
			const applied = await applyMutation({
				tasksFile: file,
				config: configFrom(endpoint, tokenFile, syncConfig),
				mutation: {
					op: "closeout",
					outcomes: payload.outcomes,
					followups: payload.followups,
					resolve: payload.resolve,
					date: payload.date,
				},
				applyLocal: (state) =>
					state.closeout(payload.outcomes, payload.date, {
						followups: payload.followups,
						resolve: payload.resolve,
					}),
			});
			const result =
				applied.mode === "queued"
					? (applied.result as {
							readonly updated: unknown;
							readonly unchanged: number;
							readonly created: unknown;
						})
					: {
							updated: (applied.result as { updated?: unknown }).updated ?? [],
							unchanged: (applied.result as { unchanged?: number }).unchanged ?? 0,
							created: (applied.result as { created?: unknown }).created ?? [],
						};
			// Outcomes are already committed here, so a note failure is reported beside
			// them (ok stays true) rather than as a failed command a retry would hide.
			let notePath: string | undefined;
			let noteError: string | undefined;
			if (writeNote && noteBody !== undefined) {
				const user = process.env.FLOW_USER ?? process.env.USER ?? "default";
				const body = noteBody;
				const appended = Result.try(() => appendCloseoutNote(resolve(target, ".jarvis/context"), user, body));
				if (Result.isSuccess(appended)) notePath = appended.success;
				else noteError = "note_unwritable";
			}
			return {
				updated: result.updated,
				unchanged: result.unchanged,
				created: result.created,
				...syncNotes(applied),
				...(notePath === undefined ? {} : { notePath }),
				...(noteError === undefined ? {} : { noteError }),
			};
		}),
);

const FOLLOWUP_VIEWS: ReadonlyArray<FollowupView> = ["open", "overdue", "resolved", "all"];

export const jarvisFollowupAddCommand = Command.make(
	"add",
	{
		...shared,
		title: Options.String("title").pipe(Options.withDescription("What is owed, by or to whom.")),
		owner: Options.String("owner").pipe(
			Options.optional,
			Options.withDescription("Counterparty: the person this follow-up is with."),
		),
		waitingOn: Options.String("waiting-on").pipe(
			Options.optional,
			Options.withDescription("What or whom it is waiting on. Set, the follow-up starts as waiting."),
		),
		due: Options.String("due").pipe(Options.optional, Options.withDescription("Due date (YYYY-MM-DD).")),
		priority: Options.Int("priority").pipe(
			Options.optional,
			Options.withDescription("Sort priority; lower numbers come first (0–10000). Default 100."),
		),
		link: Options.String("link").pipe(
			Options.optional,
			Options.withDescription("http(s) link to the source (thread, doc, ticket)."),
		),
		project: Options.String("project").pipe(Options.optional, Options.withDescription("Optional project name.")),
	},
	({
		homeRoot,
		stateDir,
		tasksFile,
		title,
		owner,
		waitingOn,
		due,
		priority,
		link,
		project,
		endpoint,
		tokenFile,
		syncConfig,
	}) =>
		runAsync(async () => {
			const file = resolveFile(homeRoot, stateDir, tasksFile);
			const fields = {
				id: randomUUID(),
				title,
				owner: Option.getOrUndefined(owner) ?? null,
				waitingOn: Option.getOrUndefined(waitingOn) ?? null,
				due: Option.getOrUndefined(due) ?? null,
				link: Option.getOrUndefined(link) ?? null,
				project: Option.getOrUndefined(project) ?? null,
				...(Option.isSome(priority) ? { priority: Option.getOrUndefined(priority) } : {}),
			};
			const applied = await applyMutation({
				tasksFile: file,
				config: configFrom(endpoint, tokenFile, syncConfig),
				mutation: { op: "addFollowup", fields },
				applyLocal: (state) => state.addFollowup(fields),
			});
			const item =
				applied.mode === "queued"
					? applied.result
					: new TasksState(file).read().items.find((row) => row.id === fields.id);
			return { item, mode: applied.mode, revision: applied.revision, ...syncNotes(applied) };
		}),
);

export const jarvisFollowupListCommand = Command.make(
	"list",
	{
		...shared,
		view: Options.String("view").pipe(
			Options.withDefault("open"),
			Options.withDescription("open (default), overdue, resolved, or all. Open views sort by priority, then due."),
		),
		today: Options.String("today").pipe(
			Options.optional,
			Options.withDescription("Today for the overdue check (YYYY-MM-DD). Defaults to today in Africa/Lagos."),
		),
	},
	({ homeRoot, stateDir, tasksFile, view, today, endpoint, tokenFile, syncConfig }) =>
		runAsync(async () => {
			const chosen = FOLLOWUP_VIEWS.find((entry) => entry === view.trim().toLowerCase());
			if (chosen === undefined) throw new TaskRefused("invalid_view");
			const day = Option.getOrUndefined(today) ?? lagosCalendarDate(new Date());
			if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) throw new TaskRefused("invalid_due");
			const file = resolveFile(homeRoot, stateDir, tasksFile);
			const config = configFrom(endpoint, tokenFile, syncConfig);
			const warning = await syncBeforeList(file, config);
			const items = followupsForView(new TasksState(file).read().items, chosen, day);
			const overdue = items.filter(
				(item) => item.status !== "done" && item.status !== "dropped" && item.due !== null && item.due < day,
			).length;
			return {
				view: chosen,
				today: day,
				count: items.length,
				overdue,
				items,
				...warning,
				...rejectedWarning(file),
				...safetyCopyWarning(file),
			};
		}),
);

export const jarvisFollowupResolveCommand = Command.make(
	"resolve",
	{
		...shared,
		id: Options.String("id").pipe(Options.withDescription("Store UUID of the follow-up.")),
		note: Options.String("note").pipe(
			Options.optional,
			Options.withDescription("Resolution note, up to 500 characters."),
		),
	},
	({ homeRoot, stateDir, tasksFile, id, note, endpoint, tokenFile, syncConfig }) =>
		runAsync(async () => {
			const file = resolveFile(homeRoot, stateDir, tasksFile);
			const applied = await applyMutation({
				tasksFile: file,
				config: configFrom(endpoint, tokenFile, syncConfig),
				mutation: { op: "resolve", id, note: Option.getOrUndefined(note) ?? null },
				applyLocal: (state) => state.resolve(id, Option.getOrUndefined(note) ?? null),
			});
			const item =
				applied.mode === "queued" ? applied.result : new TasksState(file).read().items.find((row) => row.id === id);
			return { item, mode: applied.mode, revision: applied.revision, ...syncNotes(applied) };
		}),
);

export const jarvisFollowupCommand = Command.make("followup").pipe(
	Command.withDescription("Add, list (open, overdue, resolved) and resolve follow-ups in the local task store."),
	Command.withSubcommands([
		jarvisFollowupAddCommand,
		jarvisFollowupListCommand,
		jarvisFollowupResolveCommand,
	] as const),
);

export const jarvisTasksSyncCommand = Command.make(
	"sync",
	{ ...shared },
	({ homeRoot, stateDir, tasksFile, endpoint, tokenFile, syncConfig }) =>
		runAsync(async () => {
			const file = resolveFile(homeRoot, stateDir, tasksFile);
			const config = configFrom(endpoint, tokenFile, syncConfig);
			if (config === undefined) throw new TaskRefused("sync_unconfigured");
			return syncTasks({ tasksFile: file, config });
		}),
);

const ownerNamesOption = Options.String("owner-names").pipe(
	Options.optional,
	Options.withDescription(
		'Comma-separated names that mean "me" in an owner field. Default: fathom.owner_names, then ownerNames in the tasks sync configuration, then HARNESSY_TASKS_OWNER_NAMES. The recorder of the meeting is added. The login name is used only when there is no other name.',
	),
);

/**
 * Capture the follow-ups of one existing meeting note: its action items and
 * the commitments under "Next Steps". The ids come from the note's own
 * `Fingerprint:` line, as in the poll, so a second run creates nothing. The
 * command reads `fathom.owner_names` and `fathom.next_steps` as the poll does.
 */
export const jarvisTasksCaptureNoteCommand = Command.make(
	"capture-note",
	{
		...shared,
		target: targetOption,
		note: Options.String("note").pipe(
			Options.withDescription("Path of one meeting note that the Fathom import wrote."),
		),
		apply: Options.Boolean("apply").pipe(
			Options.withDefault(false),
			Options.withDescription("Store the follow-ups. Without this option the command only prints them."),
		),
		dryRun: Options.Boolean("dry-run").pipe(
			Options.withDefault(false),
			Options.withDescription(
				"Print the follow-ups and store nothing. This is the default, and it wins over --apply.",
			),
		),
		ownerNames: ownerNamesOption,
	},
	({ homeRoot, stateDir, tasksFile, endpoint, tokenFile, syncConfig, target, note, apply, dryRun, ownerNames }) =>
		Effect.gen(function* () {
			// The Fathom settings of the Jarvis configuration, when this process can read it.
			const resolver = yield* Effect.serviceOption(JarvisPathResolver);
			const reader = yield* Effect.serviceOption(JarvisConfigReader);
			const fathom =
				Option.isSome(resolver) && Option.isSome(reader)
					? yield* resolver.value.resolve(target).pipe(
							Effect.flatMap((paths) => reader.value.loadResolved(paths)),
							Effect.map((config) => config.fathom),
							Effect.orElseSucceed(() => undefined),
						)
					: undefined;
			yield* runAsync(async () => {
				const file = resolveFile(homeRoot, stateDir, tasksFile);
				const path = resolve(note);
				const size = Result.getOrUndefined(Result.try(() => statSync(path).size));
				if (size === undefined) throw new TaskRefused("note_unreadable");
				if (size > FATHOM_NOTE_MAX_BYTES)
					throw new TaskRefused(
						"note_too_large",
						"The file is larger than 2 MB. It is not a note that the Fathom import wrote.",
					);
				const followupNote = readFathomNoteForCapture(path, { knownNames: fathom?.knownNames });
				// Without the metadata and the fingerprint the ids of the poll cannot be derived, so nothing is captured.
				if (followupNote === null)
					throw new TaskRefused(
						"note_without_fingerprint",
						"The file has no Metadata section with a Date line and a Fingerprint line of the form fathom:<digits>:<time>. Only notes that the Fathom import wrote can be captured.",
					);
				const names = resolveMeetingOwnerNames({
					explicit: (Option.getOrUndefined(ownerNames) ?? "").split(","),
					configured: fathom?.ownerNames,
					// The same path as the poll reads: the option, then the trimmed environment value, then the default.
					syncConfigFile: Option.getOrUndefined(syncConfig)?.trim() || tasksSyncConfigPath(),
				});
				const config = configFrom(endpoint, tokenFile, syncConfig);
				const store = { tasksFile: file, ...(config === undefined ? {} : { syncConfig: config }) };
				const nextSteps = fathom?.nextSteps !== false;
				const writes = apply && !dryRun;
				// A service that cannot store Next Steps gets the older batch shape, and the note goes to the pending list.
				const serviceCapable = nextSteps
					? (await learnMeetingCapability({ ...store, persist: writes })).capable
					: true;
				const capture = { nextSteps, ownerNames: names.ownerNames, loginName: names.loginName, serviceCapable };
				const [plan] = planMeetingCapture([followupNote], { tasksFile: file, ...capture });
				const notice = meetingOwnerNamesNotice([plan!.ownerNamesSource]);
				const report = {
					note: {
						path,
						title: followupNote.title,
						date: followupNote.date,
						fingerprint: followupNote.fingerprint,
						recorder: followupNote.recorder ?? null,
					},
					ownerNames: names.ownerNames,
					ownerNamesSource: names.source,
					...(notice === null ? {} : { notice }),
					nextSteps,
					serviceCapable,
					lines: renderMeetingNotePlan(plan!),
					items: plan!.items.map(({ item, dueText, state }) => ({
						state,
						id: item.id,
						kind: item.captureKind ?? "action",
						title: item.title,
						owner: item.owner,
						status: item.status ?? "todo",
						due: item.due ?? null,
						dueAuthority: item.dueAuthority ?? null,
						dueText,
					})),
					duplicates: plan!.duplicates,
					suggestions: plan!.suggestions,
				};
				if (!writes) return { mode: "dry-run", ...report };
				const result = captureMeetingFollowups([followupNote], { ...store, ...capture });
				const tasksSync = await flushTasksQueue(store);
				const listed = readMeetingPendingList(file);
				return {
					mode: "applied",
					...report,
					result,
					tasksSync,
					pendingNotes: listed.items.length,
					stuckNotes: listed.stuck.length,
				};
			});
		}),
).pipe(
	Command.withDescription(
		"Capture the follow-ups of one existing meeting note (action items and Next Steps). Prints by default; --apply stores them. Closes nothing.",
	),
);

export const jarvisTasksRejectedListCommand = Command.make(
	"list",
	{ homeRoot: homeRootOption, stateDir: stateDirOption, tasksFile: tasksFileOption },
	({ homeRoot, stateDir, tasksFile }) =>
		runAsync(async () => {
			const file = defaultRejectedPath(resolveFile(homeRoot, stateDir, tasksFile));
			const items = readRejected(file).items.map((entry) => ({
				op: entry.mutation.op,
				description: describeMutation(entry.mutation),
				code: entry.code,
				message: entry.message,
				at: entry.at,
			}));
			return { count: items.length, file, items };
		}),
);

export const jarvisTasksRejectedClearCommand = Command.make(
	"clear",
	{
		homeRoot: homeRootOption,
		stateDir: stateDirOption,
		tasksFile: tasksFileOption,
		confirm: Options.Boolean("confirm").pipe(
			Options.withDefault(false),
			Options.withDescription("Required. The file is moved to tasks-sync-rejected.<UTC time>.json, not deleted."),
		),
	},
	({ homeRoot, stateDir, tasksFile, confirm }) =>
		runAsync(async () => {
			if (!confirm) throw new TaskRefused("confirm_required");
			return archiveRejected(resolveFile(homeRoot, stateDir, tasksFile));
		}),
);

export const jarvisTasksRejectedCommand = Command.make("rejected").pipe(
	Command.withDescription(
		"List the changes that the task service refused, or move the list aside after you have read it. An entry with task_closed for an item that is already closed can be a harmless repeat of a change that the service has.",
	),
	Command.withSubcommands([jarvisTasksRejectedListCommand, jarvisTasksRejectedClearCommand] as const),
);

export const jarvisTasksQueueListCommand = Command.make(
	"list",
	{ homeRoot: homeRootOption, stateDir: stateDirOption, tasksFile: tasksFileOption },
	({ homeRoot, stateDir, tasksFile }) =>
		runAsync(async () => {
			const file = defaultQueuePath(resolveFile(homeRoot, stateDir, tasksFile));
			// The queue file does not record when a change was queued, so `queuedAt` is null.
			const items = readQueue(file).items.map((mutation, index) => ({
				position: index + 1,
				op: mutation.op,
				description: describeMutation(mutation),
				queuedAt: null,
			}));
			return { count: items.length, file, items };
		}),
);

export const jarvisTasksQueueRejectFirstCommand = Command.make(
	"reject-first",
	{
		homeRoot: homeRootOption,
		stateDir: stateDirOption,
		tasksFile: tasksFileOption,
		confirm: Options.Boolean("confirm").pipe(
			Options.withDefault(false),
			Options.withDescription(
				"Required. The first queued change moves to the rejected file with code moved_by_user. It is not deleted.",
			),
		),
	},
	({ homeRoot, stateDir, tasksFile, confirm }) =>
		runAsync(async () => {
			if (!confirm) throw new TaskRefused("confirm_required");
			const moved = rejectFirstQueued(resolveFile(homeRoot, stateDir, tasksFile));
			return {
				moved: moved.moved,
				remaining: moved.remaining,
				...(moved.entry === undefined
					? {}
					: { op: moved.entry.mutation.op, description: describeMutation(moved.entry.mutation) }),
			};
		}),
);

export const jarvisTasksQueueCommand = Command.make("queue").pipe(
	Command.withDescription(
		"List the changes that wait for the task service, or move the first one to the rejected file when it blocks the queue.",
	),
	Command.withSubcommands([jarvisTasksQueueListCommand, jarvisTasksQueueRejectFirstCommand] as const),
);

export const jarvisTasksCommand = Command.make("tasks").pipe(
	Command.withDescription(
		"List, ingest, add, edit, snooze, pin and close out local portal tasks (JSON in/out), and sync them with a hosted primary. Never writes source Markdown.",
	),
	Command.withSubcommands([
		jarvisTasksListCommand,
		jarvisTasksIngestCommand,
		jarvisTasksAddCommand,
		jarvisTasksEditCommand,
		jarvisTasksSnoozeCommand,
		jarvisTasksChasedCommand,
		jarvisTasksPinCommand,
		jarvisTasksUnpinCommand,
		jarvisTasksOutcomeCommand,
		jarvisTasksCloseoutCommand,
		jarvisFollowupCommand,
		jarvisTasksSyncCommand,
		jarvisTasksCaptureNoteCommand,
		jarvisTasksRejectedCommand,
		jarvisTasksQueueCommand,
		taskPriorityCommand,
	] as const),
);
