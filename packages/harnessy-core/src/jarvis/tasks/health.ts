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
	type ReminderChannel,
	type ReminderSlot,
	type ReminderStateEntry,
	readReminderState,
	recentReminderEntries,
} from "./reminders.ts";
import { TASKS_DIGEST_LAUNCH_AGENT_LABELS } from "./schedule.ts";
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
	readonly launchctlList: LaunchctlList;
	readonly get: HealthGet;
}

export type TasksHealthProblem =
	| "sync_failing"
	| "rejected_changes"
	| "reminder_job_failed"
	| "reminders_state_unreadable";

export interface TasksHealth {
	readonly healthy: boolean;
	readonly problems: ReadonlyArray<TasksHealthProblem>;
	readonly sync: {
		readonly configured: boolean;
		/** `ok`, `failing`, or `not_configured`. */
		readonly state: "ok" | "failing" | "not_configured";
		/** A short code when the state is `failing`, for example `unreachable` or `http_401`. */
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
	} | null;
	readonly reminders: {
		readonly stateFile: string;
		/** Null when the state file cannot be read. */
		readonly entries: ReadonlyArray<
			{ readonly day: string; readonly slot: ReminderSlot; readonly channel: ReminderChannel } & ReminderStateEntry
		> | null;
		readonly plists: ReadonlyArray<string>;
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
	if (config !== undefined) {
		const health = await options.get(`${config.endpoint}/v1/health`, undefined).then(
			(response) => response,
			() => undefined,
		);
		const body = health !== undefined && health.status === 200 && isRecord(health.body) ? health.body : undefined;
		if (body === undefined) reason = health === undefined ? "unreachable" : `health_http_${health.status}`;
		const token = Result.getOrUndefined(Result.try(() => readSyncToken(config.tokenFile)));
		let revision: number | null = null;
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
	const today = lagosCalendarDate(now);
	let dailyBrief: TasksHealth["dailyBrief"] = null;
	for (let back = 0; back < HEALTH_BRIEF_DAYS && dailyBrief === null; back += 1)
		dailyBrief = modified(
			canonicalLifeBriefPath(options.briefDirectory, new Date(now.getTime() - back * 86_400_000)),
		);

	const syncFailing = reason !== null;
	const reminderJobFailed = failedJobs(jobs).some((job) => TASKS_DIGEST_LAUNCH_AGENT_LABELS.includes(job.label));
	const problems: TasksHealthProblem[] = [
		...(syncFailing ? ["sync_failing" as const] : []),
		// A rejected file that cannot be read can hide refused changes, so it counts.
		...(rejected === null || rejected > 0 ? ["rejected_changes" as const] : []),
		...(reminderJobFailed ? ["reminder_job_failed" as const] : []),
		...(Result.isFailure(state) ? ["reminders_state_unreadable" as const] : []),
	];
	return {
		healthy: problems.length === 0,
		problems,
		sync: {
			configured: config !== undefined,
			state: syncFailing ? "failing" : config === undefined ? "not_configured" : "ok",
			reason,
			lastSuccessfulSyncAt: lastSuccessfulSync(tasksFile),
			queue: queueItems?.length ?? null,
			rejected,
			heldBack: held,
			safetyCopies: recentSafetyCopies(tasksFile, now),
		},
		cache: { file: tasksFile, revision: cacheRevision },
		service,
		reminders: {
			stateFile: options.remindersStateFile,
			entries: Result.isFailure(state)
				? null
				: recentReminderEntries(state.success, today, HEALTH_REMINDER_DAYS).map(({ key: _key, ...entry }) => entry),
			plists: TASKS_DIGEST_LAUNCH_AGENT_LABELS.map((label) =>
				join(options.launchAgentsDirectory, `${label}.plist`),
			).filter((path) => existsSync(path)),
		},
		jobs,
		dailyBrief,
		fathomPollLog: modified(options.fathomLogPath),
	};
};

/** One line for each fact. */
export const renderTasksHealthText = (health: TasksHealth): string => {
	const { sync, service } = health;
	const lines = [
		`Healthy: ${health.healthy ? "yes" : `no (${health.problems.join(", ")})`}`,
		`Sync: ${sync.state}${sync.reason === null ? "" : ` (${sync.reason})`}`,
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
	if (health.reminders.entries === null) lines.push(`Reminder state: cannot be read (${health.reminders.stateFile})`);
	else if (health.reminders.entries.length === 0) lines.push("Reminder state: no entry in the last 3 days");
	else
		for (const entry of health.reminders.entries)
			lines.push(
				`Reminder ${entry.day} ${entry.slot} ${entry.channel}: ${
					entry.skipped === undefined
						? `sent ${entry.sentAt}${entry.late === true ? " (late)" : ""}`
						: `skipped (${entry.skipped})`
				}`,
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
