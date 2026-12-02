/**
 * One read-only report on the task system of this Mac: sync, the queue, the
 * service, the reminders and the scheduled jobs.
 *
 * It changes no file and it does not sync. Every path, the clock, the HTTP
 * read and the `launchctl list` runner are options, so a test gives its own.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

import * as Result from "effect/Result";

import { FATHOM_LAUNCH_AGENT_LABEL } from "../fathom/schedule.ts";
import { canonicalLifeBriefPath } from "../life-orchestrator/history.ts";
import { LIFE_LAUNCH_AGENT_LABELS } from "../life-orchestrator/schedule.ts";
import {
	calendarDayAtOffset,
	lagosMinuteOfDay,
	minuteOfDayAtOffset,
	REMINDER_SLOTS,
	type ReminderChannel,
	type ReminderEntryView,
	type ReminderSlot,
	readReminderState,
	reminderKey,
	reminderStatusView,
} from "./reminders.ts";
import {
	TASKS_DIGEST_LAUNCH_AGENT_LABELS,
	TASKS_DIGEST_SLOT_TIMES,
	TASKS_DIGEST_SLOTS,
	tasksDigestLabel,
} from "./schedule.ts";
import { lagosCalendarDate, TasksState } from "./store.ts";
import {
	capabilityOf,
	defaultQueuePath,
	defaultRejectedPath,
	lastSuccessfulSync,
	readQueue,
	readRejected,
	readSyncToken,
	recentSafetyCopies,
	TASKS_REQUEST_TIMEOUT_MS,
	type TasksSyncConfig,
} from "./sync.ts";

/** The reminder state of this many Lagos days is reported, today included. */
export const HEALTH_REMINDER_DAYS = 3;
/** The latest daily brief is looked for on this many Lagos days, today included. */
export const HEALTH_BRIEF_DAYS = 7;

export const DAILY_BRIEF_LABEL = LIFE_LAUNCH_AGENT_LABELS[1];

/** The output of `launchctl list`, or `unsupported` where launchd does not exist. */
export type LaunchctlList = () => { readonly status: number | null; readonly stdout: string } | "unsupported";

/** One GET. It must not follow a redirect and must end within its own time limit. */
export type HealthGet = (
	url: string,
	token: string | undefined,
) => Promise<{ readonly status: number; readonly body: unknown }>;

export const liveHealthGet: HealthGet = async (url, token) => {
	const response = await fetch(url, {
		headers: { accept: "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
		signal: AbortSignal.timeout(TASKS_REQUEST_TIMEOUT_MS),
		redirect: "error",
	});
	const text = await response.text();
	return { status: response.status, body: Result.getOrUndefined(Result.try((): unknown => JSON.parse(text))) };
};

/**
 * The last exit status of each label in `launchctl list` output. A line is
 * `PID<tab>Status<tab>Label`. A label that is not in the output is not loaded.
 */
export const parseLaunchctlList = (stdout: string): ReadonlyMap<string, number> => {
	const statuses = new Map<string, number>();
	for (const line of stdout.split("\n")) {
		const parts = /^\s*(?:-|\d+)\s+(-?\d{1,6})\s+(\S+)\s*$/u.exec(line);
		if (parts !== null) statuses.set(parts[2]!, Number(parts[1]));
	}
	return statuses;
};

export interface JobStatus {
	readonly label: string;
	readonly name: string;
	/** Null when launchd cannot be asked. */
	readonly loaded: boolean | null;
	/** Null when the job is not loaded or launchd cannot be asked. */
	readonly lastExit: number | null;
}

const JOB_NAMES: ReadonlyArray<readonly [label: string, name: string]> = [
	[DAILY_BRIEF_LABEL, "daily brief"],
	[FATHOM_LAUNCH_AGENT_LABEL, "Fathom poll"],
	...TASKS_DIGEST_LAUNCH_AGENT_LABELS.map((label) => [label, `${label.split(".").at(-1)} reminder`] as const),
];

/** The launchd state of the daily brief, the Fathom poll and the three reminder jobs. */
export const readJobStatuses = (list: LaunchctlList): ReadonlyArray<JobStatus> => {
	const output = Result.getOrUndefined(Result.try(list));
	const statuses =
		output === undefined || output === "unsupported" || output.status !== 0
			? undefined
			: parseLaunchctlList(output.stdout);
	return JOB_NAMES.map(([label, name]) => ({
		label,
		name,
		loaded: statuses === undefined ? null : statuses.has(label),
		lastExit: statuses?.get(label) ?? null,
	}));
};

/** The jobs whose last run ended with a status that is not 0. */
export const failedJobs = (jobs: ReadonlyArray<JobStatus>): ReadonlyArray<JobStatus> =>
	jobs.filter((job) => job.lastExit !== null && job.lastExit !== 0);

export interface TasksHealthOptions {
	readonly tasksFile: string;
	/** Undefined when sync is not set up. */
	readonly config: TasksSyncConfig | undefined;
	/** True when a sync config exists and is not valid. */
	readonly configInvalid?: boolean;
	readonly remindersStateFile: string;
	readonly launchAgentsDirectory: string;
	/** The folder of the daily briefs (`~/.agents/life`). */
	readonly briefDirectory: string;
	readonly fathomLogPath: string;
	readonly now: Date;
	/** Minutes east of UTC of this machine. launchd starts the reminder jobs in this zone. */
	readonly localOffsetMinutes: number;
	readonly launchctlList: LaunchctlList;
	readonly get: HealthGet;
}

/** A reminder job that is loaded must have an entry this many minutes after its time. */
export const HEALTH_REMINDER_GRACE_MINUTES = 30;
const LAGOS_OFFSET_MINUTES = 60;

/** Each of these makes the report unhealthy (exit code 1). */
export type TasksHealthProblem =
	/** The service did not answer its health route, refused the token, or the sync config is not valid. */
	| "service_check_failed"
	/** The rejected file has entries, or cannot be read. */
	| "rejected_changes"
	/** Queued changes wait for a newer service. */
	| "held_back_changes"
	/** The last run of a reminder job ended with a status that is not 0. */
	| "reminder_job_failed"
	/** The plist of a reminder job exists and launchd has not loaded it. */
	| "reminder_plist_not_loaded"
	/** A reminder of the last 3 days failed: every attempt was refused, or its slot ended after a refused attempt. */
	| "reminder_failed"
	/** A push of the last 3 days failed on the server. */
	| "server_reminder_failed"
	/** The server has reminders on, the Lagos time of a slot passed more than 30 minutes ago, and it has no entry. */
	| "server_reminder_missing"
	/** The server offers the capability `reminders-status`, and its status route gave no status. */
	| "server_reminder_status_unavailable"
	/** A reminder job is loaded, its time today passed more than 30 minutes ago, and it has no entry. */
	| "reminder_missing"
	| "reminders_state_unreadable";

/** Each of these is shown and does not change the exit code. */
export type TasksHealthWarning =
	/** A reminder of the last 3 days may have been delivered, and the service did not confirm it. */
	| "reminder_unconfirmed"
	/** A push of the last 3 days may have been delivered, and ntfy did not confirm it. */
	| "server_reminder_unconfirmed"
	/** The machine is not on Africa/Lagos time, so launchd starts the jobs at other Lagos times. */
	| "timezone_not_lagos";

export interface TasksHealth {
	readonly healthy: boolean;
	readonly problems: ReadonlyArray<TasksHealthProblem>;
	readonly warnings: ReadonlyArray<TasksHealthWarning>;
	readonly machine: { readonly utcOffsetMinutes: number; readonly lagosTime: boolean };
	readonly sync: {
		readonly configured: boolean;
		/**
		 * What was checked: the service answered its health route and accepted
		 * the token for one read. No sync was run. `ok`, `failing` or `not_configured`.
		 */
		readonly serviceCheck: "ok" | "failing" | "not_configured";
		/** A short code when the check is `failing`, for example `unreachable` or `http_401`. */
		readonly reason: string | null;
		readonly lastSuccessfulSyncAt: string | null;
		/** Null when the file cannot be read. */
		readonly queue: number | null;
		readonly rejected: number | null;
		/** Queued changes that wait for a newer service. Null when the service did not answer. */
		readonly heldBack: { readonly count: number; readonly missing: ReadonlyArray<string> } | null;
		readonly safetyCopies: ReadonlyArray<string>;
	};
	readonly cache: { readonly file: string; readonly revision: number | null };
	readonly service: {
		readonly reachable: boolean;
		readonly revision: number | null;
		readonly api: number | null;
		readonly build: string | null;
		readonly capabilities: ReadonlyArray<string> | null;
		readonly reminders: { readonly enabled: boolean } | null;
		/**
		 * From `GET /v1/reminders/status`: the push keys of the last 3 days on the
		 * server, and the slots of today that have no entry 30 minutes after their
		 * Lagos time. Null when the service does not offer the route or did not answer it.
		 * A route that is offered and gave no status is the problem `server_reminder_status_unavailable`.
		 */
		readonly reminderStatus: {
			readonly entries: ReadonlyArray<ReminderEntryView>;
			readonly missing: ReadonlyArray<ReminderSlot>;
		} | null;
	} | null;
	readonly reminders: {
		readonly stateFile: string;
		/**
		 * Null when the state file cannot be read. The status of each key is worked out at
		 * the time of the read: see `reminderEntryView`.
		 */
		readonly entries: ReadonlyArray<ReminderEntryView> | null;
		readonly plists: ReadonlyArray<string>;
		/** The slots of today whose job is loaded and that have no entry 30 minutes after their time. */
		readonly missing: ReadonlyArray<ReminderSlot>;
	};
	readonly jobs: ReadonlyArray<JobStatus>;
	readonly dailyBrief: { readonly path: string; readonly modifiedAt: string } | null;
	readonly fathomPollLog: { readonly path: string; readonly modifiedAt: string } | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const modified = (path: string): { readonly path: string; readonly modifiedAt: string } | null => {
	const stat = Result.getOrUndefined(Result.try(() => statSync(path)));
	return stat?.isFile() ? { path, modifiedAt: stat.mtime.toISOString() } : null;
};

const VIEW_KEY = /^(\d{4}-\d{2}-\d{2}):(morning|midday|evening):(desktop|push)$/u;
const VIEW_STATUS = ["sent", "unconfirmed", "failed", "skipped", "retrying", "in_progress"] as const;

/** The answer of `GET /v1/reminders/status`, with only the fields and the values that are known. */
export interface ServerReminderStatus {
	readonly enabled: boolean;
	/** The Lagos time of each slot on the server, as minutes after 00:00. Null when the answer has none. */
	readonly slotMinutes: Readonly<Record<ReminderSlot, number>> | null;
	readonly entries: ReadonlyArray<ReminderEntryView>;
}

/**
 * Read the body of the reminder status route. Each entry is built again from
 * checked values: a key of the fixed form, a status of the fixed list, a code
 * of lower-case letters, digits and `_`, a number and a time. No other text
 * of the answer is kept, so nothing that the server sends can reach a
 * notification or a log through this report.
 */
export const parseServerReminderStatus = (body: unknown): ServerReminderStatus | undefined => {
	if (!isRecord(body) || body.ok !== true || !Array.isArray(body.entries)) return undefined;
	const entries = body.entries.slice(0, 64).flatMap((value): ReminderEntryView[] => {
		if (!isRecord(value) || typeof value.key !== "string") return [];
		const parts = VIEW_KEY.exec(value.key);
		const status = VIEW_STATUS.find((entry) => entry === value.status);
		if (parts === null || status === undefined) return [];
		const code = typeof value.code === "string" && /^[a-z0-9_]{1,64}$/u.test(value.code) ? value.code : undefined;
		const at = typeof value.at === "string" && Number.isFinite(Date.parse(value.at)) ? value.at : undefined;
		const attempts =
			typeof value.attempts === "number" && Number.isInteger(value.attempts) && value.attempts >= 0
				? value.attempts
				: undefined;
		return [
			{
				key: value.key,
				day: parts[1]!,
				slot: parts[2] as ReminderSlot,
				channel: parts[3] as ReminderChannel,
				status,
				...(value.reason === "empty" || value.reason === "too_late" ? { reason: value.reason } : {}),
				...(code === undefined ? {} : { code }),
				...(attempts === undefined ? {} : { attempts }),
				...(value.late === true ? { late: true as const } : {}),
				...(at === undefined ? {} : { at }),
			},
		];
	});
	const slots = isRecord(body.slots) ? body.slots : {};
	const minutes = REMINDER_SLOTS.map((slot) => {
		const parts = typeof slots[slot] === "string" ? /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(slots[slot]) : null;
		return parts === null ? undefined : Number(parts[1]) * 60 + Number(parts[2]);
	});
	const [morning, midday, evening] = minutes;
	return {
		enabled: body.enabled === true,
		slotMinutes:
			morning === undefined || midday === undefined || evening === undefined ? null : { morning, midday, evening },
		entries,
	};
};

/** Ask the service for its reminder status. Undefined when it does not answer with one. */
export const fetchServerReminderStatus = (
	get: HealthGet,
	endpoint: string,
	token: string,
): Promise<ServerReminderStatus | undefined> =>
	Promise.resolve()
		.then(() => get(`${endpoint}/v1/reminders/status`, token))
		.then(
			(response) => (response.status === 200 ? parseServerReminderStatus(response.body) : undefined),
			() => undefined,
		);

/** The slots of the Lagos day of `now` that the server should have an entry for, and has none. */
export const serverRemindersMissing = (status: ServerReminderStatus, now: Date): ReadonlyArray<ReminderSlot> => {
	if (!status.enabled || status.slotMinutes === null) return [];
	const { slotMinutes } = status;
	const day = lagosCalendarDate(now);
	const minute = lagosMinuteOfDay(now);
	return REMINDER_SLOTS.filter(
		(slot) =>
			minute - slotMinutes[slot] > HEALTH_REMINDER_GRACE_MINUTES &&
			!status.entries.some((entry) => entry.key === reminderKey(day, slot, "push")),
	);
};

const count = (read: () => { readonly items: ReadonlyArray<unknown> }): number | null =>
	Result.getOrUndefined(Result.try(() => read().items.length)) ?? null;

/** Build the report. It does not throw for a file or a service that cannot be read. */
export const inspectTasksHealth = async (options: TasksHealthOptions): Promise<TasksHealth> => {
	const { tasksFile, config, now } = options;
	const queueItems = Result.getOrUndefined(Result.try(() => readQueue(defaultQueuePath(tasksFile)).items));
	const rejected = count(() => readRejected(defaultRejectedPath(tasksFile)));
	const cacheRevision = existsSync(tasksFile)
		? (Result.getOrUndefined(Result.try(() => new TasksState(tasksFile).read().revision)) ?? null)
		: null;

	let service: TasksHealth["service"] = null;
	let reason: string | null = options.configInvalid === true ? "sync_config_invalid" : null;
	let reminderStatusUnavailable = false;
	if (config !== undefined) {
		const health = await options.get(`${config.endpoint}/v1/health`, undefined).then(
			(response) => response,
			() => undefined,
		);
		const body = health !== undefined && health.status === 200 && isRecord(health.body) ? health.body : undefined;
		if (body === undefined) reason = health === undefined ? "unreachable" : `health_http_${health.status}`;
		const token = Result.getOrUndefined(Result.try(() => readSyncToken(config.tokenFile)));
		let revision: number | null = null;
		let reminderStatus: NonNullable<TasksHealth["service"]>["reminderStatus"] = null;
		if (body !== undefined && token === undefined) reason = "missing_token";
		if (body !== undefined && token !== undefined) {
			const store = await options.get(`${config.endpoint}/v1/tasks`, token).then(
				(response) => response,
				() => undefined,
			);
			if (store === undefined) reason = "unreachable";
			else if (store.status !== 200 || !isRecord(store.body) || typeof store.body.revision !== "number")
				reason = `http_${store.status}`;
			else revision = store.body.revision;
			if (Array.isArray(body.capabilities) && body.capabilities.includes("reminders-status")) {
				const status = await fetchServerReminderStatus(options.get, config.endpoint, token);
				// The service says that it has the route. No status from it is a fault of the service, for example a state file that it cannot read.
				if (status === undefined) reminderStatusUnavailable = true;
				else reminderStatus = { entries: status.entries, missing: serverRemindersMissing(status, now) };
			}
		}
		service = {
			reachable: body !== undefined,
			revision,
			api: typeof body?.api === "number" ? body.api : null,
			build: typeof body?.build === "string" ? body.build.slice(0, 64) : null,
			capabilities: Array.isArray(body?.capabilities)
				? body.capabilities.filter((entry): entry is string => typeof entry === "string").slice(0, 32)
				: null,
			reminders: isRecord(body?.reminders) ? { enabled: body.reminders.enabled === true } : null,
			reminderStatus,
		};
	}
	const offered = service?.capabilities ?? null;
	const held =
		queueItems === undefined || offered === null
			? null
			: (() => {
					const first = queueItems.findIndex((mutation) => {
						const needed = capabilityOf(mutation);
						return needed !== undefined && !offered.includes(needed);
					});
					const waiting = first === -1 ? [] : queueItems.slice(first);
					return {
						count: waiting.length,
						missing: [
							...new Set(
								waiting
									.flatMap((mutation) => capabilityOf(mutation) ?? [])
									.filter((name) => !offered.includes(name)),
							),
						],
					};
				})();

	const state = Result.try(() => readReminderState(options.remindersStateFile));
	const jobs = readJobStatuses(options.launchctlList);
	let dailyBrief: TasksHealth["dailyBrief"] = null;
	for (let back = 0; back < HEALTH_BRIEF_DAYS && dailyBrief === null; back += 1)
		dailyBrief = modified(
			canonicalLifeBriefPath(options.briefDirectory, new Date(now.getTime() - back * 86_400_000)),
		);

	const plists = TASKS_DIGEST_LAUNCH_AGENT_LABELS.map((label) =>
		join(options.launchAgentsDirectory, `${label}.plist`),
	).filter((path) => existsSync(path));
	const reminderJobs = jobs.filter((job) => TASKS_DIGEST_LAUNCH_AGENT_LABELS.includes(job.label));
	// launchd starts each job at its time in the zone of the machine, and a scheduled run keys by the day of the machine.
	const localDay = calendarDayAtOffset(now, options.localOffsetMinutes);
	const localMinute = minuteOfDayAtOffset(now, options.localOffsetMinutes);
	// The status of each key is worked out now. The state file is not changed.
	const entries = Result.isFailure(state)
		? null
		: reminderStatusView(state.success, { day: localDay, minute: localMinute, now }, HEALTH_REMINDER_DAYS);
	const missing = Result.isFailure(state)
		? []
		: TASKS_DIGEST_SLOTS.filter((slot) => {
				const job = reminderJobs.find((entry) => entry.label === tasksDigestLabel(slot));
				const time = TASKS_DIGEST_SLOT_TIMES[slot].hour * 60 + TASKS_DIGEST_SLOT_TIMES[slot].minute;
				return (
					job?.loaded === true &&
					localMinute - time > HEALTH_REMINDER_GRACE_MINUTES &&
					state.success.entries[reminderKey(localDay, slot, "desktop")] === undefined
				);
			});
	const serviceFailing = reason !== null;
	const serverReminders = service?.reminderStatus ?? null;
	const lagosTime = options.localOffsetMinutes === LAGOS_OFFSET_MINUTES;
	const problems: TasksHealthProblem[] = [
		...(serviceFailing ? ["service_check_failed" as const] : []),
		// A rejected file that cannot be read can hide refused changes, so it counts.
		...(rejected === null || rejected > 0 ? ["rejected_changes" as const] : []),
		...(held !== null && held.count > 0 ? ["held_back_changes" as const] : []),
		...(failedJobs(reminderJobs).length > 0 ? ["reminder_job_failed" as const] : []),
		...(reminderJobs.some(
			(job) => job.loaded === false && plists.includes(join(options.launchAgentsDirectory, `${job.label}.plist`)),
		)
			? ["reminder_plist_not_loaded" as const]
			: []),
		...(entries?.some((entry) => entry.status === "failed") === true ? ["reminder_failed" as const] : []),
		...(missing.length > 0 ? ["reminder_missing" as const] : []),
		...(serverReminders?.entries.some((entry) => entry.status === "failed") === true
			? ["server_reminder_failed" as const]
			: []),
		...((serverReminders?.missing.length ?? 0) > 0 ? ["server_reminder_missing" as const] : []),
		...(reminderStatusUnavailable ? ["server_reminder_status_unavailable" as const] : []),
		...(Result.isFailure(state) ? ["reminders_state_unreadable" as const] : []),
	];
	const warnings: TasksHealthWarning[] = [
		...(entries?.some((entry) => entry.status === "unconfirmed") === true ? ["reminder_unconfirmed" as const] : []),
		...(serverReminders?.entries.some((entry) => entry.status === "unconfirmed") === true
			? ["server_reminder_unconfirmed" as const]
			: []),
		...(lagosTime ? [] : ["timezone_not_lagos" as const]),
	];
	return {
		healthy: problems.length === 0,
		problems,
		warnings,
		machine: { utcOffsetMinutes: options.localOffsetMinutes, lagosTime },
		sync: {
			configured: config !== undefined,
			serviceCheck: serviceFailing ? "failing" : config === undefined ? "not_configured" : "ok",
			reason,
			lastSuccessfulSyncAt: lastSuccessfulSync(tasksFile),
			queue: queueItems?.length ?? null,
			rejected,
			heldBack: held,
			safetyCopies: recentSafetyCopies(tasksFile, now),
		},
		cache: { file: tasksFile, revision: cacheRevision },
		service,
		reminders: { stateFile: options.remindersStateFile, entries, plists, missing },
		jobs,
		dailyBrief,
		fathomPollLog: modified(options.fathomLogPath),
	};
};

/** A few words for one reminder key, with no task text. */
export const reminderEntryText = (entry: ReminderEntryView): string => {
	const code = entry.code ?? "unknown";
	const attempts = entry.attempts === undefined ? "" : `, ${entry.attempts} attempt${entry.attempts === 1 ? "" : "s"}`;
	if (entry.status === "sent") return `sent ${entry.at ?? ""}${entry.late === true ? " (late)" : ""}`.trimEnd();
	if (entry.status === "unconfirmed") return `unconfirmed ${entry.at ?? ""} (${code}), not sent again`;
	if (entry.status === "failed") return `failed (${code}${attempts})`;
	if (entry.status === "in_progress") return `in progress since ${entry.at ?? "an unknown time"}`;
	if (entry.status === "retrying") return `retrying (${code}${attempts})`;
	return `skipped (${entry.reason ?? "unknown"})`;
};

/** One line for each fact. */
export const renderTasksHealthText = (health: TasksHealth): string => {
	const { sync, service } = health;
	const lines = [
		`Healthy: ${health.healthy ? "yes" : `no (${health.problems.join(", ")})`}`,
		...health.warnings.map((warning) => `Warning: ${warning}`),
		`Service reachable and authorised: ${
			sync.serviceCheck === "ok"
				? "yes"
				: sync.serviceCheck === "not_configured"
					? "not configured"
					: `no (${sync.reason})`
		}`,
		`Last successful sync: ${sync.lastSuccessfulSyncAt ?? "unknown"}`,
		`Queue: ${sync.queue ?? "cannot be read"}`,
		`Rejected: ${sync.rejected ?? "cannot be read"}`,
		`Held back: ${sync.heldBack === null ? "unknown" : sync.heldBack.count === 0 ? "0" : `${sync.heldBack.count} (needs ${sync.heldBack.missing.join(", ")})`}`,
		`Safety copies: ${sync.safetyCopies.length}`,
		...sync.safetyCopies.map((path) => `Safety copy: ${path}`),
		`Mac cache revision: ${health.cache.revision ?? "no store"}`,
	];
	if (service === null) lines.push("Service: not configured");
	else if (!service.reachable) lines.push("Service: not reachable");
	else
		lines.push(
			`Service revision: ${service.revision ?? "unknown"}`,
			`Service api: ${service.api ?? "unknown"}`,
			`Service build: ${service.build ?? "unknown"}`,
			`Service capabilities: ${service.capabilities?.join(", ") ?? "unknown"}`,
			`Service reminders: ${service.reminders === null ? "unknown" : service.reminders.enabled ? "on" : "off"}`,
		);
	if (service?.reminderStatus !== null && service?.reminderStatus !== undefined) {
		if (service.reminderStatus.entries.length === 0) lines.push("Server reminder state: no entry in the last 3 days");
		for (const entry of service.reminderStatus.entries)
			lines.push(`Server reminder ${entry.day} ${entry.slot} ${entry.channel}: ${reminderEntryText(entry)}`);
		for (const slot of service.reminderStatus.missing) lines.push(`Server reminder missing today: ${slot}`);
	} else if (health.problems.includes("server_reminder_status_unavailable"))
		lines.push("Server reminder state: offered by this service, and the status route gave no status");
	else if (service?.reachable === true) lines.push("Server reminder state: not offered by this service");
	if (health.reminders.entries === null) lines.push(`Reminder state: cannot be read (${health.reminders.stateFile})`);
	else if (health.reminders.entries.length === 0) lines.push("Reminder state: no entry in the last 3 days");
	else
		for (const entry of health.reminders.entries)
			lines.push(`Reminder ${entry.day} ${entry.slot} ${entry.channel}: ${reminderEntryText(entry)}`);
	for (const slot of health.reminders.missing) lines.push(`Reminder missing today: ${slot}`);
	if (!health.machine.lagosTime)
		lines.push(
			`Time zone: UTC offset ${health.machine.utcOffsetMinutes} minutes, not Africa/Lagos. The jobs start at 08:00, 13:00 and 18:30 of this zone.`,
		);
	lines.push(`Reminder plists: ${health.reminders.plists.length === 0 ? "none" : health.reminders.plists.join(", ")}`);
	for (const job of health.jobs)
		lines.push(
			`Job ${job.name}: ${job.loaded === null ? "unknown" : !job.loaded ? "not loaded" : `last exit ${job.lastExit}`}`,
		);
	lines.push(
		`Daily brief: ${health.dailyBrief === null ? "not found" : `${health.dailyBrief.modifiedAt} ${health.dailyBrief.path}`}`,
		`Fathom poll log: ${health.fathomPollLog === null ? "not found" : `${health.fathomPollLog.modifiedAt} ${health.fathomPollLog.path}`}`,
	);
	return lines.join("\n");
};
