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
 * - TASKS_NTFY_TOPIC: the topic name (1 to 64 letters, digits, `-` or `_`).
 * - TASKS_NTFY_TOKEN_FILE: a file with the ntfy access token. The value is never logged.
 * - TASKS_OWNER_NAMES: comma-separated names that mean "me" in an owner field.
 * - TASKS_PORTAL_URL (optional): a portal URL that a phone can open. Without it a push has no click target.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import * as Result from "effect/Result";

import { allowedPushUrl, allowedToken, type Fetch } from "../../notifications/remote.ts";
import { sendTaskContentNtfy } from "../../notifications/task-content.ts";
import { buildFocus } from "./focus.ts";
import {
	REMINDER_SLOTS,
	REMINDERS_STATE_NAME,
	type ReminderSender,
	type ReminderSlot,
	readReminderState,
	reminderKey,
	reminderTiming,
	sendDigest,
} from "./reminders.ts";
import { lagosCalendarDate, TasksState } from "./store.ts";
import { resolveOwnerNames } from "./sync.ts";

export const REMINDER_TIMER_INTERVAL_MS = 60_000;
/** The event name of a task reminder: the ntfy tag is `harnessy,tasks_digest`. */
export const REMINDER_EVENT = "tasks_digest";

export interface ServiceReminderSettings {
	readonly tasksFile: string;
	readonly stateFile: string;
	readonly slotMinutes: Readonly<Record<ReminderSlot, number>>;
	/** The ntfy base URL and the topic, joined. */
	readonly topicUrl: string;
	readonly tokenFile: string;
	readonly ownerNames: ReadonlyArray<string>;
	readonly portalUrl?: string;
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
	if (!allowedPushUrl(value("TASKS_NTFY_URL")))
		return {
			enabled: false,
			reason: "TASKS_NTFY_URL must use https, or http only to localhost, with no user name or password",
		};
	if (!/^[A-Za-z0-9_-]{1,64}$/u.test(value("TASKS_NTFY_TOPIC")))
		return { enabled: false, reason: "TASKS_NTFY_TOPIC must be 1 to 64 letters, digits, - or _" };
	const ownerNames = resolveOwnerNames({ explicit: value("TASKS_OWNER_NAMES"), env: {} }).names;
	if (ownerNames.length === 0)
		return { enabled: false, reason: "TASKS_OWNER_NAMES is not set: the server cannot guess the owner" };
	const base = new URL(value("TASKS_NTFY_URL"));
	base.pathname = `${base.pathname.replace(/\/+$/u, "")}/${value("TASKS_NTFY_TOPIC")}`;
	return {
		enabled: true,
		settings: {
			tasksFile,
			stateFile: join(dirname(tasksFile), REMINDERS_STATE_NAME),
			slotMinutes,
			topicUrl: base.href,
			tokenFile: value("TASKS_NTFY_TOKEN_FILE"),
			ownerNames,
			...(value("TASKS_PORTAL_URL") === "" ? {} : { portalUrl: value("TASKS_PORTAL_URL") }),
		},
	};
};

/**
 * The push sender of the service: one ntfy publish with the bearer token from
 * the token file. The file is read for each send, so a new token needs no
 * restart. The priority is `default`.
 */
export const ntfyReminderSender =
	(deps: { readonly topicUrl: string; readonly tokenFile: string; readonly fetch: Fetch }): ReminderSender =>
	async (message) => {
		const token = Result.getOrUndefined(Result.try(() => readFileSync(deps.tokenFile, "utf8").trim()));
		if (token === undefined || !allowedToken(token)) return { ok: false, code: "ntfy_token_unusable" };
		return sendTaskContentNtfy(
			{ fetch: deps.fetch, url: deps.topicUrl, token, home: "" },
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
	/** The last failure code of each key, so a fault that repeats each minute is logged once. */
	const failures = new Map<string, string>();
	const say = (line: string) => Result.try(() => deps.log(`tasks-service reminder ${line}`));

	const run = async (): Promise<void> => {
		const at = deps.now();
		const day = lagosCalendarDate(at);
		for (const slot of REMINDER_SLOTS) {
			if (reminderTiming(slot, at, { slotMinutes: settings.slotMinutes, lateAfterMinutes: 0 }) === "not_due")
				continue;
			const key = reminderKey(day, slot, "push");
			// Most runs find the key. They must not read the store for that.
			const state = Result.getOrUndefined(Result.try(() => readReminderState(settings.stateFile)));
			if (state?.entries[key] !== undefined) continue;
			const focus = buildFocus(new TasksState(settings.tasksFile).read(), at, {
				ownerNames: settings.ownerNames,
				ownerNamesSource: "env",
				slot,
			});
			const sent = await sendDigest({
				slot,
				channels: ["push"],
				focus,
				at,
				stateFile: settings.stateFile,
				senders: { push: deps.push },
				options: {
					slotMinutes: settings.slotMinutes,
					...(settings.portalUrl === undefined ? {} : { publicPortalUrl: settings.portalUrl }),
				},
			});
			for (const result of sent.channels) {
				if (result.status === "failed") {
					if (failures.get(key) !== result.code) say(`${key}: failed (${result.code})`);
					failures.set(key, result.code);
					continue;
				}
				failures.delete(key);
				if (result.status === "sent")
					say(`${key}: sent${result.late ? " (late)" : ""}${result.recorded ? "" : ", state not written"}`);
				else if (result.reason !== "already_sent") say(`${key}: skipped (${result.reason})`);
			}
		}
	};

	const tick = async (): Promise<void> => {
		if (running) return;
		running = true;
		await Promise.resolve()
			.then(run)
			.catch(() => {
				say("run failed");
			});
		running = false;
	};
	const timer = setInterval(() => void tick(), deps.intervalMs ?? REMINDER_TIMER_INTERVAL_MS);
	// The HTTP server keeps the process alive. The timer must not.
	timer.unref();
	return { tick, stop: () => clearInterval(timer) };
};
