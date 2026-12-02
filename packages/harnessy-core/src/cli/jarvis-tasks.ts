/**
 * `harnessy jarvis tasks` — non-interactive JSON commands for the local task
 * store. The 18:30 Africa/Lagos close-out routine can call `closeout`.
 *
 * `followup add|list|resolve` serve the 8:00, 13:00 and 18:30 check-ins.
 *
 * These commands never write brief, reminder, register or status Markdown.
 * `--write-note` is the only way a note file is appended, and only from the CLI.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";

import { Console } from "effect";
import { Command, Flag as Options } from "effect/cli";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { JarvisConfigReader } from "../jarvis/config.ts";
import { readFathomNoteForCapture } from "../jarvis/fathom/host.ts";
import { FATHOM_NOTE_MAX_BYTES } from "../jarvis/fathom/import-notes.ts";
import { FATHOM_LAUNCH_AGENT_LABEL } from "../jarvis/fathom/schedule.ts";
import { JarvisPathResolver } from "../jarvis/paths.ts";
import {
	failedJobs,
	fetchServerReminderStatus,
	type HealthGet,
	inspectTasksHealth,
	type LaunchctlList,
	liveHealthGet,
	readJobStatuses,
	renderTasksHealthText,
} from "../jarvis/tasks/health.ts";
import {
	appendCloseoutNote,
	applyMutation,
	buildFocus,
	type CloseoutEntry,
	calendarDayAtOffset,
	captureMeetingFollowups,
	defaultRemindersStatePath,
	defaultTasksFile,
	digestDocument,
	type FocusSlot,
	type FollowupInput,
	type FollowupView,
	flushTasksQueue,
	followupsForView,
	ingestBriefFile,
	installTasksDigestSchedule,
	isRealDay,
	lagosCalendarDate,
	learnMeetingCapability,
	meetingOwnerNamesNotice,
	minuteOfDayAtOffset,
	parseTaskEdit,
	planMeetingCapture,
	planTasksDigestSchedule,
	REMINDER_CHANNELS,
	type ReminderChannel,
	type ReminderChannelResult,
	type ReminderSender,
	type ResolveEntry,
	readMeetingPendingList,
	readReminderState,
	readSyncToken,
	reminderStatusView,
	renderDigest,
	renderFocusText,
	renderMeetingNotePlan,
	resolveMeetingOwnerNames,
	resolveOwnerNames,
	resolveSyncConfig,
	sendDigest,
	snoozeDay,
	syncTasks,
	TASKS_DIGEST_LOGIN_NOTE,
	TASKS_DIGEST_TIMEZONE_NOTE,
	type TaskEdit,
	type TaskOutcome,
	TaskRefused,
	TasksState,
	taskDayAfter,
	tasksSyncConfigPath,
	validateCloseoutNote,
} from "../jarvis/tasks/index.ts";
import { liveReminderSenders } from "../jarvis/tasks/reminder-senders.ts";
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

/**
 * What the reminder, schedule and health commands take from the machine. The
 * live values are below. A test gives its own, so that it sends no
 * notification, runs no `launchctl` and reads no file of the real home.
 */
export interface TasksCliDeps {
	readonly now: () => Date;
	readonly home: () => string;
	/** Minutes east of UTC of this machine at an instant. launchd starts jobs in this zone. */
	readonly utcOffsetMinutes: (at: Date) => number;
	readonly launchctlList: LaunchctlList;
	readonly senders: () => Readonly<Partial<Record<ReminderChannel, ReminderSender>>>;
	readonly get: HealthGet;
}

export const liveTasksCliDeps: TasksCliDeps = {
	now: () => new Date(),
	home: () => homedir(),
	utcOffsetMinutes: (at) => -at.getTimezoneOffset(),
	launchctlList: () => {
		if (process.platform !== "darwin") return "unsupported";
		const listed = spawnSync("/bin/launchctl", ["list"], { encoding: "utf8", timeout: 5_000, shell: false });
		return { status: listed.status, stdout: listed.stdout ?? "" };
	},
	senders: liveReminderSenders,
	get: liveHealthGet,
};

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

/** Sync, and describe a failure. Undefined when the sync is complete or sync is not set up. */
const syncFailure = async (file: string, config: TasksSyncConfig | undefined) => {
	if (config === undefined) return undefined;
	const kind = await syncTasks({ tasksFile: file, config }).then(
		(result): SyncFailureKind | undefined => (result.remaining > 0 ? "queue pending" : undefined),
		classifySyncFailure,
	);
	if (kind === undefined) return undefined;
	const pending = Result.getOrUndefined(Result.try(() => readQueue(defaultQueuePath(file)).items.length));
	if (kind === "queue pending" && pending === 0) return undefined;
	const hasPending = pending !== undefined && pending > 0;
	return {
		kind,
		lastSuccessfulSyncAt: lastSuccessfulSync(file),
		...(hasPending ? { pending } : {}),
	};
};

const syncBeforeList = async (file: string, config: TasksSyncConfig | undefined) => {
	if (config === undefined) return {};
	const override = process.env.HARNESSY_TASKS_SHOW_SYNC_FAILURE;
	const enabled = override === "0" || override === "1" ? override === "1" : config.showSyncFailure === true;
	const failure = await syncFailure(file, config);
	if (failure === undefined || !enabled) return {};
	const { kind, pending, lastSuccessfulSyncAt } = failure;
	const queueMessage =
		pending === undefined ? "" : ` ${pending} local change${pending === 1 ? "" : "s"} not yet synced.`;
	const status = kind === "queue pending" ? "incomplete" : "failed";
	console.warn(
		`Warning: task sync ${status} (${kind}). Showing local cache.${queueMessage} Last successful sync: ${lastSuccessfulSyncAt ?? "unknown"}.`,
	);
	return { syncWarning: { kind, ...(pending === undefined ? {} : { pending }), lastSuccessfulSyncAt } };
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

const focusOptions = {
	...shared,
	format: Options.String("format").pipe(Options.optional, Options.withDescription("Output format: text or json.")),
	at: Options.String("at").pipe(
		Options.optional,
		Options.withDescription("The instant to evaluate, as ISO 8601 with a time zone. Defaults to now."),
	),
	ownerNames: Options.String("owner-names").pipe(
		Options.optional,
		Options.withDescription(
			'Comma-separated names that mean "me" in an owner field. The first of these that gives a name is used: this option, ownerNames in the sync config, HARNESSY_TASKS_OWNER_NAMES, the login name.',
		),
	),
};

/** A failure that the text format prints as one plain line. The exit code is not 0. */
class PlainFailure extends TaskRefused {}

const AT_FORMAT = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/u;

/** A strict ISO 8601 instant with a time zone and a real calendar day. "2026-02-30T09:00:00Z" is refused. */
const parseInstant = (value: string): Date => {
	const parts = AT_FORMAT.exec(value);
	const at = new Date(value);
	if (
		parts === null ||
		!isRealDay(parts[1]!) ||
		Number(parts[2]) > 23 ||
		Number(parts[3]) > 59 ||
		Number(parts[4] ?? 0) > 59 ||
		!Number.isFinite(at.getTime())
	)
		throw new TaskRefused(
			"invalid_at",
			"--at must be an ISO 8601 instant with a time zone and a real date, for example 2026-12-01T08:00:00+01:00.",
		);
	return at;
};

const lagosMinute = new Intl.DateTimeFormat("en-GB", {
	timeZone: "Africa/Lagos",
	day: "numeric",
	month: "short",
	hour: "2-digit",
	minute: "2-digit",
	hour12: false,
});

/**
 * Sync, then build the focus view of the cache. The sync replays the queue and can replace the cache,
 * as it does for `tasks list`. The rank is not written to the store.
 *
 * A reminder must not look complete when it is not. So, unlike `tasks list`,
 * a failed sync and a sync config that is not valid always give a warning,
 * whatever the `showSyncFailure` setting, and a missing store is a failure.
 */
const readFocus = async (
	flags: {
		readonly homeRoot: Option.Option<string>;
		readonly stateDir: Option.Option<string>;
		readonly tasksFile: Option.Option<string>;
		readonly endpoint: Option.Option<string>;
		readonly tokenFile: Option.Option<string>;
		readonly syncConfig: Option.Option<string>;
		readonly format: Option.Option<string>;
		readonly at: Option.Option<string>;
		readonly ownerNames: Option.Option<string>;
	},
	defaultFormat: "text" | "json",
	slot: FocusSlot,
	now: () => Date = () => new Date(),
) => {
	const asked = Option.getOrUndefined(flags.format)?.trim().toLowerCase() ?? defaultFormat;
	if (asked !== "text" && asked !== "json") throw new TaskRefused("invalid_format");
	const format: "text" | "json" = asked;
	const instant = Option.getOrUndefined(flags.at);
	const at = instant === undefined ? now() : parseInstant(instant.trim());
	const file = resolveFile(flags.homeRoot, flags.stateDir, flags.tasksFile);
	const codes: string[] = [];
	const notices: string[] = [];
	const checks: string[] = [];
	const resolved = Result.try(() => configFrom(flags.endpoint, flags.tokenFile, flags.syncConfig));
	const config = Result.getOrUndefined(resolved);
	if (Result.isFailure(resolved)) {
		codes.push("sync_config_invalid");
		checks.push("sync config not valid");
		notices.push("The sync config is not valid. Tasks were not synced. Showing the local copy.");
	}
	const failure = await syncFailure(file, config);
	if (failure?.kind === "queue pending") {
		// The pull succeeded and the cache is fresh. Only the local changes in the queue were not sent.
		const pending = failure.pending ?? 0;
		codes.push("sync_incomplete");
		checks.push("sync incomplete");
		notices.push(`Sync incomplete: ${pending} local change${pending === 1 ? "" : "s"} not yet sent.`);
	} else if (failure !== undefined) {
		codes.push("sync_failed");
		checks.push("sync failed");
		const last = failure.lastSuccessfulSyncAt;
		notices.push(
			`Sync failed (${failure.kind}). Showing the local copy from ${last === null ? "an unknown time" : `${lagosMinute.format(new Date(last))} Lagos time`}.`,
		);
	}
	if (!existsSync(file)) {
		const message = `No task store was found at ${file}.`;
		throw format === "text"
			? new PlainFailure("tasks_store_missing", message)
			: new TaskRefused("tasks_store_missing", message);
	}
	// A reminder that shows nothing due must still say that local changes are not in the synced store.
	const rejected = rejectedWarning(file);
	if (rejected.rejectedWarning !== undefined) {
		checks.push("local changes refused");
		notices.push(rejected.rejectedWarning.message);
	}
	const safetyCopy = safetyCopyWarning(file);
	if (safetyCopy.safetyCopyWarning !== undefined) {
		checks.push("local change set aside");
		notices.push(safetyCopy.safetyCopyWarning.message);
	}
	const owners = resolveOwnerNames({ explicit: Option.getOrUndefined(flags.ownerNames), config });
	const focus = buildFocus(new TasksState(file).read(), at, {
		ownerNames: owners.names,
		ownerNamesSource: owners.source,
		slot,
	});
	return {
		format,
		focus,
		at,
		file,
		config,
		notices,
		checks,
		extra: {
			warnings: [...focus.warnings, ...codes],
			...(failure === undefined ? {} : { syncWarning: failure }),
			...rejected,
			...safetyCopy,
		},
	};
};

/**
 * Print plain text, or the JSON object that `value` gives. With `failed`, the
 * output is printed first, the JSON says `ok: false`, and the exit code is not 0.
 */
const runTextOrJson = (
	body: () => Promise<
		({ readonly text: string } | { readonly value: Record<string, unknown> }) & { readonly failed?: string }
	>,
): Effect.Effect<void> =>
	Effect.tryPromise({
		try: () => body(),
		catch: (cause) => (cause instanceof Error ? cause : new Error("failed")),
	}).pipe(
		Effect.flatMap((out) =>
			("text" in out ? Console.log(out.text) : print({ ok: out.failed === undefined, ...out.value })).pipe(
				Effect.flatMap(() => (out.failed === undefined ? Effect.void : Effect.die(new Error(out.failed)))),
			),
		),
		Effect.catch((error) =>
			error instanceof PlainFailure
				? Console.log(error.message).pipe(Effect.flatMap(() => Effect.die(error)))
				: fail(error),
		),
	);

const DIGEST_SLOTS: ReadonlyArray<FocusSlot> = ["morning", "midday", "evening", "now"];

const parseChannels = (value: string): ReminderChannel[] => {
	const asked = value
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.filter((entry) => entry !== "");
	const channels = REMINDER_CHANNELS.filter((channel) => asked.includes(channel));
	if (channels.length === 0 || asked.some((entry) => !REMINDER_CHANNELS.some((channel) => channel === entry)))
		throw new TaskRefused("invalid_channels", "--channels must be desktop, push or desktop,push.");
	return channels;
};

/**
 * What the morning digest says when something is broken apart from sync:
 * changes that the service refused, a scheduled job (daily brief, Fathom
 * poll, a reminder) whose last run did not end with status 0, and a phone
 * reminder that failed on the server. One notice line
 * for the text, and a few words each for the "Check:" line of the push. A
 * failed sync has its own line, from `readFocus`, in every slot.
 */
const morningFaults = async (file: string, config: TasksSyncConfig | undefined, deps: TasksCliDeps) => {
	const rejected = Result.getOrUndefined(Result.try(() => readRejected(defaultRejectedPath(file)).items.length));
	// The push of the server: a failed one of today or yesterday (Lagos days), when the service can be asked.
	const token =
		config === undefined ? undefined : Result.getOrUndefined(Result.try(() => readSyncToken(config.tokenFile)));
	const server =
		config === undefined || token === undefined
			? undefined
			: await fetchServerReminderStatus(deps.get, config.endpoint, token);
	const since = taskDayAfter(lagosCalendarDate(deps.now()), -1);
	const pushFailed = server?.entries.filter((entry) => entry.status === "failed" && entry.day >= since) ?? [];
	const checks = [
		...(rejected === undefined
			? ["refused changes file not readable"]
			: rejected > 0
				? [`${rejected} refused change${rejected === 1 ? "" : "s"}`]
				: []),
		...failedJobs(readJobStatuses(deps.launchctlList)).map((job) => `${job.name} job failed (exit ${job.lastExit})`),
		...(pushFailed.length === 0
			? []
			: [
					`${pushFailed.length} phone reminder${pushFailed.length === 1 ? "" : "s"} failed on the server (${pushFailed.at(-1)?.code ?? "unknown"})`,
				]),
	];
	return { checks, notices: checks.length === 0 ? [] : [`Needs a look: ${checks.join("; ")}.`] };
};

const channelLine = (result: ReminderChannelResult): string =>
	`${result.channel}: ${
		result.status === "sent"
			? `sent${result.late ? " (late)" : ""}${result.recorded ? "" : " (not recorded)"}`
			: result.status === "unconfirmed"
				? `unconfirmed (${result.code}), not sent again`
				: result.status === "skipped"
					? `skipped (${result.reason})`
					: `failed (${result.code}${result.attempts === undefined ? "" : `, attempt ${result.attempts}`}${result.final === true ? ", gave up" : ""})`
	}`;

const portalUrlOptions = {
	portalUrl: Options.String("portal-url").pipe(
		Options.optional,
		Options.withDescription(
			"Where a click on the desktop reminder goes. Defaults to HARNESSY_TASKS_PORTAL_URL or http://127.0.0.1:8790/#/tasks.",
		),
	),
	publicPortalUrl: Options.String("public-portal-url").pipe(
		Options.optional,
		Options.withDescription(
			"A portal URL that a phone can open, for the click on a push. Defaults to HARNESSY_TASKS_PUBLIC_PORTAL_URL. Without it a push has no click target.",
		),
	),
};
const remindersStateOption = Options.String("reminders-state").pipe(
	Options.optional,
	Options.withDescription("Path of the reminder state file. Defaults to reminders-state.json next to tasks.json."),
);

export const makeJarvisTasksDigestCommand = (deps: TasksCliDeps) =>
	Command.make(
		"digest",
		{
			...focusOptions,
			...portalUrlOptions,
			remindersState: remindersStateOption,
			slot: Options.String("slot").pipe(
				Options.withDefault("now"),
				Options.withDescription("Which reminder to build: morning, midday, evening or now (the default)."),
			),
			send: Options.Boolean("send").pipe(
				Options.withDefault(false),
				Options.withDescription(
					"Send the reminder, at most once for each day, slot and channel, and print what was sent. Slot now always sends and records nothing. The push channel needs HARNESSY_TASKS_NTFY_URL, HARNESSY_TASKS_NTFY_TOPIC and HARNESSY_TASKS_NTFY_TOKEN_FILE.",
				),
			),
			channels: Options.String("channels").pipe(
				Options.withDefault("desktop"),
				Options.withDescription("With --send: desktop, push or desktop,push. The default is desktop."),
			),
			force: Options.Boolean("force").pipe(
				Options.withDefault(false),
				Options.withDescription(
					"With --send: only send, whatever the time and the state. For a test by hand; it does not count as the reminder of the slot. The state file is not read or changed.",
				),
			),
			scheduled: Options.Boolean("scheduled").pipe(
				Options.withDefault(false),
				Options.withDescription(
					"With --send: this run was started by its launchd schedule. The LaunchAgents set it. On a machine that is not on Africa/Lagos time the slot is then due at once, the key has the calendar day of the machine, and no (late) mark is added.",
				),
			),
		},
		(flags) =>
			runTextOrJson(async () => {
				const slot = DIGEST_SLOTS.find((entry) => entry === flags.slot.trim().toLowerCase());
				if (slot === undefined) throw new TaskRefused("invalid_slot");
				if (flags.send && Option.isSome(flags.at) && !flags.force)
					throw new TaskRefused(
						"at_refused_with_send",
						"--at cannot be used with --send: a reminder is sent for the real time. Add --force only for a test by hand.",
					);
				const channels = flags.send ? parseChannels(flags.channels) : [];
				const senders = flags.send ? deps.senders() : {};
				// Task text never goes to the general ntfy topic of Harnessy. The push needs its own settings.
				if (channels.includes("push") && senders.push === undefined)
					throw new TaskRefused(
						"push_not_configured",
						"The push channel needs HARNESSY_TASKS_NTFY_URL (https), HARNESSY_TASKS_NTFY_TOPIC and HARNESSY_TASKS_NTFY_TOKEN_FILE. Nothing was sent.",
					);
				const read = await readFocus(flags, "text", slot, deps.now);
				const { format, focus, extra } = read;
				const faults =
					slot === "morning" ? await morningFaults(read.file, read.config, deps) : { notices: [], checks: [] };
				const notices = [...read.notices, ...faults.notices];
				// The morning line counts the refused changes, so the general words for them are left out.
				const countsRefused = faults.checks.some((check) => check.includes("refused change"));
				const checks = [
					...read.checks.filter((check) => !(countsRefused && check === "local changes refused")),
					...faults.checks,
				];
				if (!flags.send) {
					const digest = renderDigest(focus, slot, format, { notices, checks });
					return format === "text"
						? { text: digest.text }
						: { value: { ...digestDocument(digest, focus), ...extra } };
				}
				const portalUrl = Option.getOrUndefined(flags.portalUrl) ?? process.env.HARNESSY_TASKS_PORTAL_URL?.trim();
				const publicPortalUrl =
					Option.getOrUndefined(flags.publicPortalUrl) ?? process.env.HARNESSY_TASKS_PUBLIC_PORTAL_URL?.trim();
				const result = await sendDigest({
					slot,
					channels,
					focus,
					at: read.at,
					// The sync above can take long. The mark of a send in progress uses the clock at that moment.
					now: deps.now,
					stateFile: resolve(Option.getOrUndefined(flags.remindersState) ?? defaultRemindersStatePath(read.file)),
					senders,
					force: flags.force,
					scheduled: flags.scheduled,
					localOffsetMinutes: deps.utcOffsetMinutes(read.at),
					digest: { notices, checks },
					options: {
						...(portalUrl ? { portalUrl } : {}),
						...(publicPortalUrl ? { publicPortalUrl } : {}),
					},
				});
				// A failed channel gives a non-zero exit code, so a failing reminder job shows on the Jobs page.
				const failed = result.channels.some((entry) => entry.status === "failed") ? "reminder_failed" : undefined;
				return {
					...(format === "text"
						? { text: result.channels.map(channelLine).join("\n") }
						: { value: { ...result } }),
					...(failed === undefined ? {} : { failed }),
				};
			}),
	).pipe(
		Command.withDescription(
			"Print the task reminder text for one slot of the day: overdue, due today, to chase and next up, each with a reason. It syncs first, like tasks list. The rank is not saved. Without --send it sends no notification. With --send it sends the reminder on the given channels, once for each day, slot and channel, and prints the result for each channel: sent, unconfirmed (it may have arrived and is not sent again), skipped with a reason, or failed with a code. A failed channel gives exit code 1.",
		),
	);

export const jarvisTasksDigestCommand = makeJarvisTasksDigestCommand(liveTasksCliDeps);

export const jarvisTasksFocusCommand = Command.make("focus", focusOptions, (flags) =>
	runTextOrJson(async () => {
		const { format, focus, notices, extra } = await readFocus(flags, "json", "now");
		return format === "text" ? { text: renderFocusText(focus, { notices }) } : { value: { ...focus, ...extra } };
	}),
).pipe(
	Command.withDescription(
		"Print the focus groups of the open tasks with every row: overdue, due today, chase, next up, needs attention, new, waiting and later. It syncs first, like tasks list, and sends no notification. The rank is computed on each read and is not saved.",
	),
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
				// The queue gets the brief text that the local ingest read, so the allocations match it.
				mutationForQueue: (result) => ({
					...mutation,
					markdown: (result as { markdown?: string }).markdown ?? mutation.markdown,
					path: (result as { path?: string }).path ?? mutation.path,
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
				...(moved.rejectedQuarantined === undefined ? {} : { rejectedQuarantined: moved.rejectedQuarantined }),
				...(moved.malformedArchived === undefined ? {} : { malformedArchived: moved.malformedArchived }),
			};
		}),
);

export const jarvisTasksQueueCommand = Command.make("queue").pipe(
	Command.withDescription(
		"List the changes that wait for the task service, or move the first one to the rejected file when it blocks the queue.",
	),
	Command.withSubcommands([jarvisTasksQueueListCommand, jarvisTasksQueueRejectFirstCommand] as const),
);

const remindersStatusCommand = (deps: TasksCliDeps) =>
	Command.make(
		"status",
		{
			...shared,
			remindersState: remindersStateOption,
			server: Options.Boolean("server").pipe(
				Options.withDefault(false),
				Options.withDescription(
					"Print the phone reminders of the task service in place of the reminders of this Mac. It needs the sync endpoint and token.",
				),
			),
		},
		({ homeRoot, stateDir, tasksFile, remindersState, server, endpoint, tokenFile, syncConfig }) =>
			runAsync(async () => {
				const now = deps.now();
				if (server) {
					const config = configFrom(endpoint, tokenFile, syncConfig);
					if (config === undefined) throw new TaskRefused("sync_unconfigured");
					const status = await fetchServerReminderStatus(
						deps.get,
						config.endpoint,
						readSyncToken(config.tokenFile),
					);
					if (status === undefined)
						throw new TaskRefused(
							"server_reminders_unavailable",
							"The task service did not answer GET /v1/reminders/status. It is not reachable, refused the token, or is older than this command.",
						);
					return {
						source: "server",
						enabled: status.enabled,
						day: lagosCalendarDate(now),
						entries: status.entries,
					};
				}
				const file = resolve(
					Option.getOrUndefined(remindersState) ??
						defaultRemindersStatePath(resolveFile(homeRoot, stateDir, tasksFile)),
				);
				// The keys of a scheduled run have the day of this machine, so the clock of this machine reads them.
				const offset = deps.utcOffsetMinutes(now);
				const day = calendarDayAtOffset(now, offset);
				const entries = reminderStatusView(
					readReminderState(file),
					{ day, minute: minuteOfDayAtOffset(now, offset), now },
					3,
				);
				return { source: "mac", file, day, entries };
			}),
	).pipe(
		Command.withDescription(
			"Print the reminder state of the last 3 days. Each day, slot and channel has a status: sent, unconfirmed (it may have arrived and is not sent again), failed, skipped (empty or too_late), retrying or in_progress. The status is worked out at the time of the read: attempts with no result after the slot ended are failed, and a send that never recorded a result is unconfirmed. With --server it prints the phone reminders of the task service.",
		),
	);

const scheduleOptions = {
	homeRoot: homeRootOption,
	cliEntry: Options.String("cli-entry").pipe(
		Options.withDescription("Absolute path of the installed V2 dist/cli.js entry."),
	),
	nodePath: Options.String("node-path").pipe(
		Options.withDefault(process.execPath),
		Options.withDescription("Absolute path of the Node.js program for the LaunchAgents."),
	),
	launchAgentsDirectory: Options.String("launch-agents-directory").pipe(
		Options.optional,
		Options.withDescription("LaunchAgents directory. Defaults to ~/Library/LaunchAgents."),
	),
	format: Options.String("format").pipe(Options.optional, Options.withDescription("Output format: text or json.")),
};

const scheduleCommand = (deps: TasksCliDeps, name: "plan" | "install") =>
	Command.make(
		name,
		{
			...scheduleOptions,
			apply: Options.Boolean("apply").pipe(
				Options.withDefault(false),
				Options.withDescription(
					name === "install"
						? "Write the three plist files, with a backup of each file that exists. Without it, install only prints the plan."
						: "Not used by plan. plan never writes.",
				),
			),
		},
		({ homeRoot, cliEntry, nodePath, launchAgentsDirectory, format, apply }) =>
			runTextOrJson(async () => {
				const asked = Option.getOrUndefined(format)?.trim().toLowerCase() ?? "text";
				if (asked !== "text" && asked !== "json") throw new TaskRefused("invalid_format");
				const home = resolve(Option.getOrUndefined(homeRoot) ?? deps.home());
				const options = {
					nodePath: resolve(nodePath),
					cliPath: resolve(cliEntry),
					homeRoot: home,
					launchAgentsDirectory: resolve(
						Option.getOrUndefined(launchAgentsDirectory) ?? join(home, "Library", "LaunchAgents"),
					),
					now: deps.now(),
				};
				const planned = Result.try(() =>
					name === "install" && apply
						? installTasksDigestSchedule(options)
						: { applied: false, backupDirectory: null, backedUp: [], files: planTasksDigestSchedule(options) },
				);
				if (Result.isFailure(planned))
					throw new TaskRefused(
						"schedule_refused",
						planned.failure instanceof Error ? planned.failure.message : "The schedule cannot be planned.",
					);
				const result = planned.success;
				const next = result.applied
					? `The files are written. The jobs are not loaded. Load each job by hand with launchctl. ${TASKS_DIGEST_LOGIN_NOTE}`
					: name === "install"
						? "Nothing was written. Add --apply to write the files."
						: "Nothing was written.";
				if (asked === "json")
					return { value: { ...result, loaded: false, timezoneNote: TASKS_DIGEST_TIMEZONE_NOTE, next } };
				return {
					text: [
						`${result.applied ? "Installed" : "Planned"} ${result.files.length} task reminder LaunchAgents.`,
						...result.files.map((file) => `${file.label} at ${file.time}: ${file.path} (log: ${file.logPath})`),
						...(result.backupDirectory === null ? [] : [`Backup: ${result.backupDirectory}`]),
						TASKS_DIGEST_TIMEZONE_NOTE,
						next,
						...(result.applied
							? []
							: result.files.flatMap((file) => ["", `# ${file.path}`, file.content.trimEnd()])),
					].join("\n"),
				};
			}),
	).pipe(
		Command.withDescription(
			name === "plan"
				? "Print the three reminder LaunchAgent plists (08:00, 13:00, 18:30) and where they go. It changes nothing."
				: "With --apply, write the three reminder LaunchAgent plists and make a backup of each file that exists. It never loads a job: load each one by hand with launchctl.",
		),
	);

const healthCommand = (deps: TasksCliDeps) =>
	Command.make(
		"health",
		{
			...shared,
			remindersState: remindersStateOption,
			launchAgentsDirectory: scheduleOptions.launchAgentsDirectory,
			briefDirectory: Options.String("brief-directory").pipe(
				Options.optional,
				Options.withDescription("The folder of the daily briefs. Defaults to ~/.agents/life."),
			),
			fathomLog: Options.String("fathom-log").pipe(
				Options.optional,
				Options.withDescription(
					"The log of the Fathom poll job. Defaults to ~/.harnessy/jarvis/logs/com.flow-harness.meeting-fathom-poll.log.",
				),
			),
			format: Options.String("format").pipe(
				Options.optional,
				Options.withDescription("Output format: json or text."),
			),
		},
		(flags) =>
			runTextOrJson(async () => {
				const asked = Option.getOrUndefined(flags.format)?.trim().toLowerCase() ?? "json";
				if (asked !== "text" && asked !== "json") throw new TaskRefused("invalid_format");
				const home = resolve(Option.getOrUndefined(flags.homeRoot) ?? deps.home());
				const file = resolveFile(flags.homeRoot, flags.stateDir, flags.tasksFile);
				const config = Result.try(() => configFrom(flags.endpoint, flags.tokenFile, flags.syncConfig));
				const health = await inspectTasksHealth({
					tasksFile: file,
					config: Result.getOrUndefined(config),
					configInvalid: Result.isFailure(config),
					remindersStateFile: resolve(
						Option.getOrUndefined(flags.remindersState) ?? defaultRemindersStatePath(file),
					),
					launchAgentsDirectory: resolve(
						Option.getOrUndefined(flags.launchAgentsDirectory) ?? join(home, "Library", "LaunchAgents"),
					),
					briefDirectory: resolve(Option.getOrUndefined(flags.briefDirectory) ?? join(home, ".agents", "life")),
					fathomLogPath: resolve(
						Option.getOrUndefined(flags.fathomLog) ??
							join(home, ".harnessy", "jarvis", "logs", `${FATHOM_LAUNCH_AGENT_LABEL}.log`),
					),
					now: deps.now(),
					localOffsetMinutes: deps.utcOffsetMinutes(deps.now()),
					launchctlList: deps.launchctlList,
					get: deps.get,
				});
				return {
					...(asked === "text" ? { text: renderTasksHealthText(health) } : { value: { ...health } }),
					...(health.healthy ? {} : { failed: "tasks_unhealthy" }),
				};
			}),
	).pipe(
		Command.withDescription(
			"Print one report on the task service, the queue, the reminders and the scheduled jobs. It changes nothing and does not sync: it checks that the service answers and accepts the token. The exit code is 1 for each of these problems: service_check_failed (the service does not answer, refuses the token, or the sync config is not valid), rejected_changes, held_back_changes, reminder_job_failed (last exit not 0), reminder_plist_not_loaded, reminder_failed (a reminder of the last 3 days failed), reminder_missing (a loaded job has no entry 30 minutes after its time), server_reminder_failed (a phone reminder failed on the service), server_reminder_missing (the service has reminders on and a slot has no entry 30 minutes after its Lagos time), server_reminder_status_unavailable (the service offers reminders-status and its status route gives no status), reminders_state_unreadable. Warnings do not change the exit code: reminder_unconfirmed, server_reminder_unconfirmed, timezone_not_lagos.",
		),
	);

export const makeJarvisTasksCommand = (deps: TasksCliDeps) =>
	Command.make("tasks").pipe(
		Command.withDescription(
			"List, focus, digest, remind, ingest, add, edit, snooze, pin and close out local portal tasks (JSON in/out), and sync them with a hosted primary. Never writes source Markdown.",
		),
		Command.withSubcommands([
			jarvisTasksListCommand,
			jarvisTasksFocusCommand,
			makeJarvisTasksDigestCommand(deps),
			Command.make("reminders").pipe(
				Command.withDescription("Show what the task reminders sent."),
				Command.withSubcommands([remindersStatusCommand(deps)] as const),
			),
			Command.make("schedule").pipe(
				Command.withDescription("Plan or write the three task reminder LaunchAgents. It never loads a job."),
				Command.withSubcommands([scheduleCommand(deps, "plan"), scheduleCommand(deps, "install")] as const),
			),
			healthCommand(deps),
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

export const jarvisTasksCommand = makeJarvisTasksCommand(liveTasksCliDeps);
