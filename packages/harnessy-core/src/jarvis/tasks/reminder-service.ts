/**
 * The phone push of the hosted task service.
 *
 * A timer wakes once a minute. From the scheduled Lagos time of each slot it
 * calls `sendDigest` with the channel `push` only, for the store that the
 * service serves. `sendDigest` and its state file make sure that each slot
 * is sent once. The timer is on only when every setting below is present and
 * valid. A fault in a run is logged and never reaches the HTTP service.
 *
 * Environment:
 * - TASKS_REMINDER_SLOTS: three increasing Lagos times, for example `08:00,13:00,18:30`
 *   (morning, midday, evening).
 * - TASKS_NTFY_URL: the base URL of the ntfy service (`https:`, or `http:` only to this machine).
 * - TASKS_NTFY_ALLOW_INTERNAL_HTTP and TASKS_NTFY_INTERNAL_HOSTS (optional): with the first set to `1`,
 *   `http:` is also allowed to a host that is named in the second (a comma-separated list of exact
 *   host names or addresses) and that is one label with no dot, a loopback address or a private
 *   address. This lets ntfy stay off the public internet.
 * - TASKS_NTFY_TOPIC: the topic name (1 to 64 letters, digits, `-` or `_`).
 * - TASKS_NTFY_TOKEN_FILE: a file with the ntfy access token. The value is never logged.
 * - TASKS_OWNER_NAMES: comma-separated names that mean "me" in an owner field.
 * - TASKS_PORTAL_URL (optional): a portal URL that a phone can open. Without it a push has no click target.
 *
 * The morning push also carries the "Today" lines of the daily brief of that
 * day. The service keeps only those lines, in `brief-summary.json` next to
 * the store, from the brief that a Mac sends to `POST /v1/tasks/ingest`.
 * When no brief of the day arrived before the morning push, the push says so.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import * as Result from "effect/Result";

import { allowedPushUrl, allowedToken, type Fetch } from "../../notifications/remote.ts";
import { sendTaskContentNtfy } from "../../notifications/task-content.ts";
import { briefTodayLines, DIGEST_BRIEF_LINE_MAX, DIGEST_BRIEF_LINES_MAX } from "./digest.ts";
import { buildFocus } from "./focus.ts";
import {
	REMINDER_SLOTS,
	REMINDERS_STATE_NAME,
	type ReminderSender,
	type ReminderSlot,
	readReminderState,
	reminderEntryIsFinal,
	reminderKey,
	reminderTiming,
	sendDigest,
} from "./reminders.ts";
import { lagosCalendarDate, TasksState } from "./store.ts";
import { resolveOwnerNames } from "./sync.ts";

export const REMINDER_TIMER_INTERVAL_MS = 60_000;
/** The event name of a task reminder: the ntfy tag is `harnessy,tasks_digest`. */
export const REMINDER_EVENT = "tasks_digest";

export const BRIEF_SUMMARY_NAME = "brief-summary.json";
/** The words of the "Check:" line of a morning push when no brief of that day arrived. */
export const NO_BRIEF_CHECK = "no daily brief received";

export const briefSummaryPath = (tasksFile: string): string => join(dirname(tasksFile), BRIEF_SUMMARY_NAME);

/**
 * Keep the "Today" lines of the brief of `date` for the morning push. Only
 * these lines are kept, never the brief. A date that is not `YYYY-MM-DD`
 * writes nothing. A write fault is thrown to the caller.
 */
export const writeBriefSummary = (file: string, date: string, markdown: string): void => {
	if (!/^\d{4}-\d{2}-\d{2}$/u.test(date)) return;
	// A late send of an older brief must not replace the lines of a newer day.
	const kept = Result.getOrUndefined(Result.try(() => JSON.parse(readFileSync(file, "utf8")) as { date?: unknown }));
	if (typeof kept?.date === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(kept.date) && kept.date > date) return;
	writeFileSync(`${file}.tmp`, JSON.stringify({ date, lines: briefTodayLines(markdown) }), { mode: 0o600 });
	renameSync(`${file}.tmp`, file);
};

/** The kept lines of the brief of `date`, or `undefined` when no brief of that date arrived or the file is unusable. */
export const readBriefSummary = (file: string, date: string): ReadonlyArray<string> | undefined => {
	const parsed = Result.getOrUndefined(Result.try(() => JSON.parse(readFileSync(file, "utf8")) as unknown));
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const { date: stored, lines } = parsed as { date?: unknown; lines?: unknown };
	if (stored !== date || !Array.isArray(lines)) return undefined;
	return lines
		.filter((line): line is string => typeof line === "string" && line.length <= DIGEST_BRIEF_LINE_MAX * 2)
		.slice(0, DIGEST_BRIEF_LINES_MAX);
};

export interface ServiceReminderSettings {
	readonly tasksFile: string;
	readonly stateFile: string;
	readonly slotMinutes: Readonly<Record<ReminderSlot, number>>;
	/** The ntfy base URL and the topic, joined. */
	readonly topicUrl: string;
	readonly tokenFile: string;
	readonly ownerNames: ReadonlyArray<string>;
	readonly portalUrl?: string;
	/** True when the topic URL is plain `http` to an internal host that `TASKS_NTFY_INTERNAL_HOSTS` names. */
	readonly internalHttp: boolean;
}

/** `reason` is fixed text with variable names only. It never repeats a value. */
export type ServiceReminderSetup =
	| { readonly enabled: true; readonly settings: ServiceReminderSettings }
	| { readonly enabled: false; readonly reason: string };

const REQUIRED = ["TASKS_REMINDER_SLOTS", "TASKS_NTFY_URL", "TASKS_NTFY_TOPIC", "TASKS_NTFY_TOKEN_FILE"] as const;

const slotMinutesOf = (value: string): Readonly<Record<ReminderSlot, number>> | undefined => {
	const minutes = value.split(",").map((entry) => {
		const parts = /^([01]\d|2[0-3]):([0-5]\d)$/u.exec(entry.trim());
		return parts === null ? Number.NaN : Number(parts[1]) * 60 + Number(parts[2]);
	});
	const [morning, midday, evening] = minutes;
	if (minutes.length !== 3 || morning === undefined || midday === undefined || evening === undefined) return undefined;
	return morning < midday && midday < evening ? { morning, midday, evening } : undefined;
};

/** A host name or address in one spelling: lower case, and an IPv6 address without its brackets. */
const bareHost = (host: string): string =>
	host
		.trim()
		.toLowerCase()
		.replace(/^\[(.*)\]$/u, "$1");

/** A Docker service name (one label, no dot), a loopback address or a private IPv4 or IPv6 address. */
const isInternalHost = (hostname: string): boolean => {
	if (["localhost", "127.0.0.1", "[::1]"].includes(hostname)) return true;
	if (/^\[f[cd][0-9a-f]{2}:/iu.test(hostname)) return true;
	const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(hostname);
	if (v4 !== null) {
		const [a, b] = [Number(v4[1]), Number(v4[2])];
		return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
	}
	return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(hostname);
};

/**
 * The URL of an ntfy topic for task text, or why it is refused. The base URL
 * must be `https`, or `http` to this machine, with no user name or password.
 * `http` to another host is accepted only when the host is in `internalHosts`
 * (exact names or addresses) and is one label with no dot, a loopback address
 * or a private address. A name with one label can resolve through a DNS
 * search domain, so the kind of name alone is not enough: the owner names
 * each host. `internalHttp` is true for such a URL.
 */
export const ntfyTopicTarget = (input: {
	readonly url: string;
	readonly topic: string;
	readonly internalHosts?: ReadonlyArray<string>;
}):
	| { readonly ok: true; readonly topicUrl: string; readonly internalHttp: boolean }
	| { readonly ok: false; readonly fault: "url" | "topic" } => {
	const standard = allowedPushUrl(input.url);
	const parsed = URL.canParse(input.url) ? new URL(input.url) : undefined;
	const internal =
		!standard &&
		parsed !== undefined &&
		parsed.protocol === "http:" &&
		parsed.username === "" &&
		parsed.password === "" &&
		(input.internalHosts ?? []).some((host) => bareHost(host) === bareHost(parsed.hostname)) &&
		isInternalHost(parsed.hostname);
	if (parsed === undefined || (!standard && !internal)) return { ok: false, fault: "url" };
	if (!/^[A-Za-z0-9_-]{1,64}$/u.test(input.topic)) return { ok: false, fault: "topic" };
	parsed.pathname = `${parsed.pathname.replace(/\/+$/u, "")}/${input.topic}`;
	parsed.search = "";
	parsed.hash = "";
	return { ok: true, topicUrl: parsed.href, internalHttp: internal };
};

/** Read the reminder settings of the service. The state file is next to the store. */
export const readServiceReminderSetup = (
	env: Readonly<Record<string, string | undefined>>,
	tasksFile: string,
): ServiceReminderSetup => {
	const value = (name: string) => env[name]?.trim() ?? "";
	const missing = REQUIRED.filter((name) => value(name) === "");
	if (missing.length > 0) return { enabled: false, reason: `not set: ${missing.join(", ")}` };
	const slotMinutes = slotMinutesOf(value("TASKS_REMINDER_SLOTS"));
	if (slotMinutes === undefined)
		return {
			enabled: false,
			reason: "TASKS_REMINDER_SLOTS must be three increasing times, for example 08:00,13:00,18:30",
		};
	const target = ntfyTopicTarget({
		url: value("TASKS_NTFY_URL"),
		topic: value("TASKS_NTFY_TOPIC"),
		internalHosts:
			value("TASKS_NTFY_ALLOW_INTERNAL_HTTP") === "1"
				? value("TASKS_NTFY_INTERNAL_HOSTS")
						.split(",")
						.filter((host) => host.trim() !== "")
				: [],
	});
	if (!target.ok)
		return {
			enabled: false,
			reason:
				target.fault === "url"
					? "TASKS_NTFY_URL must use https, or http only to localhost, with no user name or password (http to an internal host needs TASKS_NTFY_ALLOW_INTERNAL_HTTP=1 and the host in TASKS_NTFY_INTERNAL_HOSTS)"
					: "TASKS_NTFY_TOPIC must be 1 to 64 letters, digits, - or _",
		};
	const ownerNames = resolveOwnerNames({ explicit: value("TASKS_OWNER_NAMES"), env: {} }).names;
	if (ownerNames.length === 0)
		return { enabled: false, reason: "TASKS_OWNER_NAMES is not set: the server cannot guess the owner" };
	return {
		enabled: true,
		settings: {
			tasksFile,
			stateFile: join(dirname(tasksFile), REMINDERS_STATE_NAME),
			slotMinutes,
			topicUrl: target.topicUrl,
			tokenFile: value("TASKS_NTFY_TOKEN_FILE"),
			ownerNames,
			...(value("TASKS_PORTAL_URL") === "" ? {} : { portalUrl: value("TASKS_PORTAL_URL") }),
			internalHttp: target.internalHttp,
		},
	};
};

/**
 * The push sender of the service: one ntfy publish with the bearer token from
 * the token file. The file is read for each send, so a new token needs no
 * restart. The priority is `default`.
 */
export const ntfyReminderSender =
	(deps: {
		readonly topicUrl: string;
		readonly tokenFile: string;
		readonly fetch: Fetch;
		/** The home directory, which becomes `~` in the text. The server has none to hide. */
		readonly home?: string;
	}): ReminderSender =>
	async (message) => {
		const token = Result.getOrUndefined(Result.try(() => readFileSync(deps.tokenFile, "utf8").trim()));
		// Nothing was sent, so a later run can try again when the file is repaired.
		if (token === undefined || !allowedToken(token))
			return { ok: false, code: "ntfy_token_unusable", delivery: "none" };
		return sendTaskContentNtfy(
			{ fetch: deps.fetch, url: deps.topicUrl, token, home: deps.home ?? "" },
			{ event: REMINDER_EVENT, title: message.title, body: message.body, url: message.url },
		);
	};

export interface ReminderTimerDeps {
	readonly settings: ServiceReminderSettings;
	readonly now: () => Date;
	readonly push: ReminderSender;
	/** One line for each thing that happened. A line never has task text, a URL or a token. */
	readonly log: (line: string) => void;
	readonly intervalMs?: number;
}

export interface ReminderTimer {
	/** One run. It never rejects. A run that starts while another is in progress does nothing. */
	readonly tick: () => Promise<void>;
	readonly stop: () => void;
}

/** Start the one-minute timer. `tick` is also what a test calls with its own clock. */
export const startReminderTimer = (deps: ReminderTimerDeps): ReminderTimer => {
	const { settings } = deps;
	let running = false;
	/** True while runs fail, so that a fault that repeats each minute is logged when it starts and when it ends. */
	let failing = false;
	/** The last failure code of each key, so a failure that repeats is logged once. */
	const failures = new Map<string, string>();
	const say = (line: string) => Result.try(() => deps.log(`tasks-service reminder ${line}`));

	const run = async (): Promise<void> => {
		const at = deps.now();
		const day = lagosCalendarDate(at);
		for (const slot of REMINDER_SLOTS) {
			if (reminderTiming(slot, at, { slotMinutes: settings.slotMinutes, lateAfterMinutes: 0 }) === "not_due")
				continue;
			const key = reminderKey(day, slot, "push");
			// Most runs find the outcome of the key. They must not read the store for that.
			const state = Result.getOrUndefined(Result.try(() => readReminderState(settings.stateFile)));
			if (reminderEntryIsFinal(state?.entries[key])) continue;
			const focus = buildFocus(new TasksState(settings.tasksFile).read(), at, {
				ownerNames: settings.ownerNames,
				ownerNamesSource: "env",
				slot,
			});
			// The morning push carries the brief of the day, or says that none arrived.
			const brief = slot === "morning" ? readBriefSummary(briefSummaryPath(settings.tasksFile), day) : undefined;
			const sent = await sendDigest({
				slot,
				...(slot !== "morning" ? {} : { digest: brief === undefined ? { checks: [NO_BRIEF_CHECK] } : { brief } }),
				channels: ["push"],
				focus,
				at,
				now: deps.now,
				stateFile: settings.stateFile,
				senders: { push: deps.push },
				options: {
					slotMinutes: settings.slotMinutes,
					...(settings.portalUrl === undefined ? {} : { publicPortalUrl: settings.portalUrl }),
				},
			});
			for (const result of sent.channels) {
				if (result.status === "failed") {
					const note = result.final === true ? ", gave up" : "";
					const count = result.attempts === undefined ? "" : `, attempt ${result.attempts}`;
					if (failures.get(key) !== result.code || result.final === true)
						say(`${key}: failed (${result.code}${count}${note})`);
					failures.set(key, result.code);
					continue;
				}
				failures.delete(key);
				const unwritten = "recorded" in result && !result.recorded ? ", state not written" : "";
				if (result.status === "sent") say(`${key}: sent${result.late ? " (late)" : ""}${unwritten}`);
				else if (result.status === "unconfirmed")
					say(`${key}: unconfirmed (${result.code}), not sent again${unwritten}`);
				else if (
					!["already_sent", "already_skipped", "gave_up", "retry_wait", "in_progress"].includes(result.reason)
				)
					say(`${key}: skipped (${result.reason})`);
			}
		}
	};

	const tick = async (): Promise<void> => {
		if (running) return;
		running = true;
		const ok = await Promise.resolve()
			.then(run)
			.then(
				() => true,
				() => false,
			);
		// One line when the fault starts and one when it ends, not one each minute.
		if (ok === failing) say(ok ? "run recovered" : "run failed");
		failing = !ok;
		running = false;
	};
	const timer = setInterval(() => void tick(), deps.intervalMs ?? REMINDER_TIMER_INTERVAL_MS);
	// The HTTP server keeps the process alive. The timer must not.
	timer.unref();
	return { tick, stop: () => clearInterval(timer) };
};
