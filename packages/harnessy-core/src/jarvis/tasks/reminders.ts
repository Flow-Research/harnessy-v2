/**
 * Send the task reminder of one slot, at most once for each channel.
 *
 * `sendDigest` gets a focus result, the instant and the senders. It renders
 * the digest, applies the slot rules and the late rule, sends, and records
 * each result in a state file. It knows no notifier: the caller gives the
 * senders and the instant. Only the state lock uses the clock of the
 * machine. The state file holds times, snapshot IDs, attempt counts and
 * reason codes only. It never holds a title or another text of a task.
 *
 * All times are wall-clock times in Africa/Lagos, to the minute.
 */
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import * as Result from "effect/Result";

import { allowedClickUrl, isLoopbackUrl } from "../../notifications/remote.ts";
import { type DigestOptions, renderDigest } from "./digest.ts";
import type { Focus } from "./focus.ts";
import { TASKS_DIGEST_SLOT_TIMES, TASKS_DIGEST_SLOTS, type TasksDigestSlot } from "./schedule.ts";
import { lagosCalendarDate, taskDayAfter } from "./store.ts";

export type ReminderSlot = TasksDigestSlot;
export const REMINDER_SLOTS: ReadonlyArray<ReminderSlot> = TASKS_DIGEST_SLOTS;
export const REMINDER_CHANNELS = ["desktop", "push"] as const;
export type ReminderChannel = (typeof REMINDER_CHANNELS)[number];

export const REMINDERS_STATE_NAME = "reminders-state.json";
/** The state file that belongs to a task store: `reminders-state.json` in the same directory. */
export const defaultRemindersStatePath = (tasksFile: string): string => join(dirname(tasksFile), REMINDERS_STATE_NAME);

export const REMINDER_PORTAL_URL = "http://127.0.0.1:8790/#/tasks";
/** A desktop body has the summary and at most this many item lines. */
export const REMINDER_DESKTOP_LINES_MAX = 3;
/** A state lock older than this is from a process that died. */
export const REMINDER_LOCK_STALE_MS = 2 * 60 * 1000;
/** A lock with a time this far in the future is from a clock that moved back. It is stale too. */
export const REMINDER_LOCK_FUTURE_MS = 60 * 1000;
export const REMINDER_LOCK_RETRY_MS = 100;
/** A send that started this long ago and has no outcome is taken to be lost: it may have been delivered. */
export const REMINDER_IN_FLIGHT_STALE_MS = 2 * 60 * 1000;
/** Africa/Lagos is UTC+01:00 all year. */
const LAGOS_OFFSET_MINUTES = 60;

export interface ReminderOptions {
	/** The scheduled time of each slot as minutes after 00:00 in Lagos. The three must increase. */
	readonly slotMinutes: Readonly<Record<ReminderSlot, number>>;
	/** A send more than this many minutes after the scheduled time is marked "(late)". */
	readonly lateAfterMinutes: number;
	/** Keys of this many days stay in the state file, today included. */
	readonly keepDays: number;
	/** The click target of the desktop notification. */
	readonly portalUrl: string;
	/** A portal URL that a phone can open. Without one, a push has no click target. */
	readonly publicPortalUrl?: string;
	/** A key is tried at most this many times when each failure certainly delivered nothing. */
	readonly attemptsMax: number;
	/** The shortest time between two attempts of one key. */
	readonly retryGapMs: number;
	/** How long a call waits for the state lock before it gives `state_busy`. */
	readonly lockWaitMs: number;
}

const minutesOf = (slot: ReminderSlot): number =>
	TASKS_DIGEST_SLOT_TIMES[slot].hour * 60 + TASKS_DIGEST_SLOT_TIMES[slot].minute;

export const REMINDER_DEFAULTS: ReminderOptions = {
	slotMinutes: { morning: minutesOf("morning"), midday: minutesOf("midday"), evening: minutesOf("evening") },
	lateAfterMinutes: 20,
	keepDays: 14,
	portalUrl: REMINDER_PORTAL_URL,
	attemptsMax: 10,
	retryGapMs: 60 * 1000,
	lockWaitMs: 15 * 1000,
};

/** What a sender gets. The sender cleans the text; see `notifications/task-content.ts`. */
export interface ReminderMessage {
	readonly title: string;
	readonly body: string;
	readonly url?: string;
}
/**
 * `delivery` is `none` when the reminder certainly did not arrive (the key
 * may be tried again), and `unknown` when it may have arrived (the key is
 * never tried again).
 */
export type ReminderSendOutcome =
	| { readonly ok: true }
	| { readonly ok: false; readonly code: string; readonly delivery: "none" | "unknown" };
export type ReminderSender = (message: ReminderMessage) => Promise<ReminderSendOutcome>;

export type ReminderSkipReason =
	/** The key is recorded as sent, confirmed or not. */
	| "already_sent"
	/** The key is recorded as skipped (`empty` or `too_late`). */
	| "already_skipped"
	/** The key is recorded as failed: every attempt failed, or the slot ended. */
	| "gave_up"
	| "empty"
	| "too_late"
	| "not_due"
	/** Another process sends this key now. */
	| "in_progress"
	/** The last attempt was less than the retry gap ago. */
	| "retry_wait";

/** One entry of the state file. It has no task text. */
export interface ReminderStateEntry {
	/** When the reminder was sent (ISO 8601, UTC). */
	readonly sentAt?: string;
	/** Present when the send may have been delivered and the service did not confirm it. */
	readonly sent?: "unconfirmed";
	readonly skippedAt?: string;
	/** `failed`: every allowed attempt failed, or the slot ended after a failed attempt. */
	readonly skipped?: "empty" | "too_late" | "failed";
	readonly snapshotId: string;
	readonly late?: true;
	/** The number of attempts that failed. */
	readonly attempts?: number;
	readonly lastAttemptAt?: string;
	/** The code of the last failure, for example `ntfy_http_401`. */
	readonly lastError?: string;
	/** When a send of this key started and has not yet recorded its outcome. */
	readonly inFlight?: string;
}

export interface ReminderState {
	readonly version: 1;
	/** Key: `<day>:<slot>:<channel>`. The day is the Lagos day, or the day of the machine for a `scheduled` run. */
	readonly entries: Readonly<Record<string, ReminderStateEntry>>;
}

export type ReminderChannelResult =
	| {
			readonly channel: ReminderChannel;
			readonly status: "sent";
			readonly late: boolean;
			/** False when no key was written: a `now` or forced send has no key, or the state file could not be written after the send. */
			readonly recorded: boolean;
	  }
	| {
			readonly channel: ReminderChannel;
			/** The reminder may have been delivered. The key is recorded and is never sent again. */
			readonly status: "unconfirmed";
			readonly code: string;
			readonly recorded: boolean;
	  }
	| { readonly channel: ReminderChannel; readonly status: "skipped"; readonly reason: ReminderSkipReason }
	| {
			readonly channel: ReminderChannel;
			readonly status: "failed";
			readonly code: string;
			/** The number of failed attempts of the key, when the key has one. */
			readonly attempts?: number;
			/** True when the key is now recorded as failed and will not be tried again. */
			readonly final?: boolean;
	  };

export interface SendDigestResult {
	readonly slot: ReminderSlot | "now";
	/** The day of the key. */
	readonly day: string;
	readonly snapshotId: string;
	readonly channels: ReadonlyArray<ReminderChannelResult>;
}

export interface SendDigestInput {
	/**
	 * A slot of the day, or `now`. `now` is a send by hand: it has no scheduled
	 * time and no key, so it always sends and records nothing.
	 */
	readonly slot: ReminderSlot | "now";
	readonly channels: ReadonlyArray<ReminderChannel>;
	readonly focus: Focus;
	readonly at: Date;
	readonly stateFile: string;
	readonly senders: Readonly<Partial<Record<ReminderChannel, ReminderSender>>>;
	/**
	 * A test by hand: only send. The state file is not read, written or
	 * pruned, so a forced send never counts as the reminder of the slot.
	 */
	readonly force?: boolean;
	/**
	 * True when a job that launchd started at the time of the slot makes this
	 * call. launchd uses the time zone of the machine. The key then has the
	 * calendar day of the machine. When the machine is not on Lagos time, the
	 * slot is due whatever the Lagos clock says, the slot is over only when the
	 * key of the next slot exists, and no "(late)" mark is added. When the
	 * machine is on Lagos time the clock rules apply as usual.
	 */
	readonly scheduled?: boolean;
	/** Minutes east of UTC of the machine, for `scheduled`. Defaults to the zone of this process at `at`. */
	readonly localOffsetMinutes?: number;
	readonly options?: Partial<ReminderOptions>;
	/** Extra lines for the digest, for example a failed sync. */
	readonly digest?: DigestOptions;
}

export const reminderKey = (day: string, slot: ReminderSlot, channel: ReminderChannel): string =>
	`${day}:${slot}:${channel}`;

/** True when the entry is an outcome: sent (confirmed or not) or skipped. An entry with only attempts or a send in progress is not. */
export const reminderEntryIsFinal = (entry: ReminderStateEntry | undefined): boolean =>
	entry !== undefined && (entry.sentAt !== undefined || entry.skipped !== undefined);

/** The calendar day of an instant in a zone that is `offsetMinutes` east of UTC. */
export const calendarDayAtOffset = (at: Date, offsetMinutes: number): string =>
	new Date(at.getTime() + offsetMinutes * 60_000).toISOString().slice(0, 10);

const KEY = /^(\d{4}-\d{2}-\d{2}):(morning|midday|evening):(desktop|push)$/u;
const CODE = /^[a-z0-9_]{1,64}$/u;

const lagosClock = new Intl.DateTimeFormat("en-GB", {
	timeZone: "Africa/Lagos",
	hour: "2-digit",
	minute: "2-digit",
	hourCycle: "h23",
});

/** Minutes after 00:00 in Africa/Lagos. Seconds are dropped. */
export const lagosMinuteOfDay = (at: Date): number => {
	const parts = lagosClock.formatToParts(at);
	const value = (type: "hour" | "minute") => Number(parts.find((part) => part.type === type)?.value ?? "0");
	return value("hour") * 60 + value("minute");
};

export type ReminderTiming = "not_due" | "on_time" | "late" | "too_late";

/**
 * Where an instant is in a slot. Before the scheduled minute: `not_due`. From
 * the scheduled minute of the next slot: `too_late`. The evening slot has no
 * next slot, and it ends with the Lagos day. More than `lateAfterMinutes`
 * after the scheduled minute: `late`.
 */
export const reminderTiming = (
	slot: ReminderSlot,
	at: Date,
	options: Pick<ReminderOptions, "slotMinutes" | "lateAfterMinutes"> = REMINDER_DEFAULTS,
): ReminderTiming => {
	const minute = lagosMinuteOfDay(at);
	const scheduled = options.slotMinutes[slot];
	const next = REMINDER_SLOTS[REMINDER_SLOTS.indexOf(slot) + 1];
	if (minute < scheduled) return "not_due";
	if (next !== undefined && minute >= options.slotMinutes[next]) return "too_late";
	return minute - scheduled > options.lateAfterMinutes ? "late" : "on_time";
};

const isEntry = (value: unknown): value is ReminderStateEntry => {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const entry = value as Record<string, unknown>;
	const time = (field: unknown) => typeof field === "string" && Number.isFinite(Date.parse(field));
	const optionalTime = (field: unknown) => field === undefined || time(field);
	if (typeof entry.snapshotId !== "string" || !/^[a-f0-9]{1,64}$/u.test(entry.snapshotId)) return false;
	if (entry.sent !== undefined && entry.sent !== "unconfirmed") return false;
	if (entry.skipped !== undefined && !["empty", "too_late", "failed"].includes(entry.skipped as string)) return false;
	if (entry.skipped !== undefined && !time(entry.skippedAt)) return false;
	if (entry.sent !== undefined && !time(entry.sentAt)) return false;
	if (!optionalTime(entry.sentAt) || !optionalTime(entry.lastAttemptAt) || !optionalTime(entry.inFlight)) return false;
	if (
		entry.attempts !== undefined &&
		(typeof entry.attempts !== "number" ||
			!Number.isInteger(entry.attempts) ||
			entry.attempts < 0 ||
			entry.attempts > 1000)
	)
		return false;
	if (entry.lastError !== undefined && (typeof entry.lastError !== "string" || !CODE.test(entry.lastError)))
		return false;
	// An entry says at least one thing.
	return (
		entry.sentAt !== undefined ||
		entry.skipped !== undefined ||
		entry.attempts !== undefined ||
		entry.inFlight !== undefined
	);
};

/** The fixed fields of an entry, so that nothing else can reach the file through it. */
const cleanEntry = (entry: ReminderStateEntry): ReminderStateEntry => ({
	...(entry.sentAt === undefined ? {} : { sentAt: entry.sentAt }),
	...(entry.sent === undefined ? {} : { sent: entry.sent }),
	...(entry.skippedAt === undefined ? {} : { skippedAt: entry.skippedAt }),
	...(entry.skipped === undefined ? {} : { skipped: entry.skipped }),
	snapshotId: entry.snapshotId,
	...(entry.late === true ? { late: true as const } : {}),
	...(entry.attempts === undefined ? {} : { attempts: entry.attempts }),
	...(entry.lastAttemptAt === undefined ? {} : { lastAttemptAt: entry.lastAttemptAt }),
	...(entry.lastError === undefined ? {} : { lastError: CODE.test(entry.lastError) ? entry.lastError : "failed" }),
	...(entry.inFlight === undefined ? {} : { inFlight: entry.inFlight }),
});

/**
 * Read the state file. An absent file is an empty state. A file that cannot
 * be read or is not a state throws `reminders_state_invalid`: a caller must
 * then not send, because it cannot know what was sent.
 */
export const readReminderState = (file: string): ReminderState => {
	const raw = Result.try(() => readFileSync(file, "utf8"));
	if (Result.isFailure(raw)) {
		const error = raw.failure;
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")
			return { version: 1, entries: {} };
		throw new Error("reminders_state_invalid");
	}
	const parsed = Result.getOrUndefined(Result.try((): unknown => JSON.parse(raw.success)));
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		throw new Error("reminders_state_invalid");
	const { version, entries } = parsed as { version?: unknown; entries?: unknown };
	if (version !== 1 || typeof entries !== "object" || entries === null || Array.isArray(entries))
		throw new Error("reminders_state_invalid");
	const kept: Record<string, ReminderStateEntry> = {};
	for (const [key, value] of Object.entries(entries)) {
		if (!KEY.test(key) || !isEntry(value)) throw new Error("reminders_state_invalid");
		kept[key] = cleanEntry(value);
	}
	return { version: 1, entries: kept };
};

/** The entries of the last `days` days up to `day`, oldest key first. */
export const recentReminderEntries = (
	state: ReminderState,
	day: string,
	days: number,
): Array<
	{
		readonly key: string;
		readonly day: string;
		readonly slot: ReminderSlot;
		readonly channel: ReminderChannel;
	} & ReminderStateEntry
> => {
	const first = taskDayAfter(day, 1 - days);
	return Object.keys(state.entries)
		.sort()
		.flatMap((key) => {
			const parts = KEY.exec(key);
			if (parts === null || parts[1]! < first || parts[1]! > day) return [];
			return [
				{
					key,
					day: parts[1]!,
					slot: parts[2] as ReminderSlot,
					channel: parts[3] as ReminderChannel,
					...state.entries[key]!,
				},
			];
		});
};

/** One word for an entry: `sent`, `unconfirmed`, `failed`, `empty`, `too_late`, `in_progress` or `retrying`. */
export const reminderEntryStatus = (
	entry: ReminderStateEntry,
): "sent" | "unconfirmed" | "failed" | "empty" | "too_late" | "in_progress" | "retrying" =>
	entry.skipped !== undefined
		? entry.skipped
		: entry.sentAt !== undefined
			? (entry.sent ?? "sent")
			: entry.inFlight !== undefined
				? "in_progress"
				: "retrying";

/** Write the state through a temporary file and a rename, with mode 0600. Keys older than `keepDays` are dropped. */
const writeReminderState = (file: string, state: ReminderState, day: string, keepDays: number): void => {
	const first = taskDayAfter(day, 1 - keepDays);
	const entries = Object.fromEntries(
		Object.keys(state.entries)
			.filter((key) => key.slice(0, 10) >= first)
			.sort()
			.map((key) => [key, cleanEntry(state.entries[key]!)]),
	);
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${randomUUID()}.tmp`;
	const written = Result.try(() => {
		writeFileSync(temporary, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
		renameSync(temporary, file);
	});
	Result.try(() => unlinkSync(temporary));
	if (Result.isFailure(written)) throw written.failure;
};

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/**
 * Hold `<stateFile>.lock` while `body` runs. `body` only reads and writes the
 * state file: a send never happens under the lock. A call waits for the lock,
 * with a new try each 100 ms, for at most `waitMs`. The result is then
 * `state_busy`, or `state_unwritable` when the lock file cannot be made.
 *
 * The lock file holds a token of this call and the time. The lock is removed
 * only when it still holds that token. A lock older than
 * `REMINDER_LOCK_STALE_MS`, or with a time more than a minute in the future
 * (the clock moved back), is from a process that died. Such a lock is moved
 * aside with one rename, so only one process takes it over. If the file that
 * was moved is not the stale one that was seen, it is a new lock of another
 * process, and it is put back.
 */
const withStateLock = async <A>(
	stateFile: string,
	waitMs: number,
	body: () => A,
): Promise<{ readonly held: true; readonly value: A } | { readonly held: false; readonly code: string }> => {
	const lock = `${stateFile}.lock`;
	const token = randomUUID();
	const read = () => Result.getOrUndefined(Result.try(() => readFileSync(lock, "utf8")));
	const take = () =>
		Result.isSuccess(
			Result.try(() => {
				mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
				writeFileSync(lock, `${token} ${Date.now()}\n`, { mode: 0o600, flag: "wx" });
			}),
		);
	const deadline = Date.now() + waitMs;
	for (;;) {
		if (take()) break;
		const seen = read();
		if (seen === undefined) {
			// No lock file is there and none can be made: the directory cannot be written.
			if (!Result.isSuccess(Result.try(() => statSync(lock)))) {
				if (take()) break;
				if (read() === undefined) return { held: false, code: "state_unwritable" };
			}
		} else {
			const stamp = Number(seen.trim().split(" ")[1]);
			const made = Number.isFinite(stamp)
				? stamp
				: (Result.getOrUndefined(Result.try(() => statSync(lock).mtimeMs)) ?? 0);
			const now = Date.now();
			if (now - made > REMINDER_LOCK_STALE_MS || made - now > REMINDER_LOCK_FUTURE_MS) {
				const aside = `${lock}.stale.${randomUUID()}`;
				if (Result.isSuccess(Result.try(() => renameSync(lock, aside)))) {
					const moved = Result.getOrUndefined(Result.try(() => readFileSync(aside, "utf8")));
					// `link` fails when a lock exists, so it cannot replace the lock of a third process.
					if (moved !== seen) Result.try(() => linkSync(aside, lock));
					Result.try(() => unlinkSync(aside));
				}
				continue;
			}
		}
		if (Date.now() >= deadline) return { held: false, code: "state_busy" };
		await sleep(REMINDER_LOCK_RETRY_MS);
	}
	try {
		return { held: true, value: body() };
	} finally {
		if (read()?.startsWith(`${token} `) === true) Result.try(() => unlinkSync(lock));
	}
};

/** The desktop body: the summary, at most 3 item lines and the "Check:" line when the push body has one. */
const desktopBody = (summary: string, lines: ReadonlyArray<string>, pushBody: string): string => {
	const check = pushBody.split("\n").filter((line, index) => index > 0 && line.startsWith("Check: "));
	return [
		summary,
		...lines.filter((line) => line.startsWith("• ")).slice(0, REMINDER_DESKTOP_LINES_MAX),
		...check.slice(-1),
	].join("\n");
};

/**
 * Send the digest of one slot on each channel that is due and has no outcome.
 *
 * - A key (`<day>:<slot>:<channel>`) is sent at most once.
 * - Before the scheduled time: nothing is sent or recorded (`not_due`).
 * - From the scheduled time of the next slot: nothing is sent, and the key is
 *   recorded as skipped (`too_late`).
 * - The midday digest is sent only when it is not empty. An empty one is
 *   recorded as skipped (`empty`).
 * - A send more than 20 minutes after the scheduled time has " (late)" after
 *   the title.
 * - A failure that certainly delivered nothing (`delivery: "none"`) records
 *   an attempt. A later run tries again, not sooner than `retryGapMs` after
 *   the attempt, and at most `attemptsMax` times. Then the key is recorded as
 *   skipped (`failed`).
 * - A failure that may have delivered the reminder (`delivery: "unknown"`, or
 *   a sender that throws) records the key at once as sent and `unconfirmed`.
 *   It is never sent again: one missed reminder is better than the same
 *   reminder many times.
 * - One channel that fails does not stop the other.
 *
 * The state lock is held only while the state file is read and written. A
 * call takes the lock, decides, marks each key that it will send as
 * `inFlight`, and releases the lock. It sends. It takes the lock again and
 * records the outcome. A second call that finds a mark younger than 2 minutes
 * gives `in_progress` and sends nothing. A mark older than that has no
 * outcome: the send may have been delivered, so the key becomes `unconfirmed`.
 *
 * If the state file cannot be read or written, or the lock stays held,
 * nothing is sent and each channel fails with `state_unreadable`,
 * `state_unwritable` or `state_busy`.
 *
 * This function does not throw for a sender or a state fault.
 */
export const sendDigest = async (input: SendDigestInput): Promise<SendDigestResult> => {
	const options: ReminderOptions = { ...REMINDER_DEFAULTS, ...input.options };
	const { slot, focus, at } = input;
	const localOffset = input.localOffsetMinutes ?? -at.getTimezoneOffset();
	const day = input.scheduled === true ? calendarDayAtOffset(at, localOffset) : lagosCalendarDate(at);
	// A job that launchd started in another time zone cannot be judged by the Lagos clock.
	const byKeys = input.scheduled === true && localOffset !== LAGOS_OFFSET_MINUTES;
	const channels = REMINDER_CHANNELS.filter((channel) => input.channels.includes(channel));
	const digest = renderDigest(focus, slot, "text", input.digest);
	const result = (results: ReadonlyArray<ReminderChannelResult>): SendDigestResult => ({
		slot,
		day,
		snapshotId: focus.snapshotId,
		channels: results,
	});
	const failAll = (code: string) => result(channels.map((channel) => ({ channel, status: "failed", code })));
	const publicUrl = allowedClickUrl(options.publicPortalUrl);
	const messageFor = (channel: ReminderChannel, late: boolean): ReminderMessage => {
		const title = `${digest.push.title}${late ? " (late)" : ""}`;
		if (channel === "desktop") {
			const url = allowedClickUrl(options.portalUrl);
			return {
				title,
				body: desktopBody(digest.summary, digest.lines, digest.push.body),
				...(url === undefined ? {} : { url }),
			};
		}
		// A loopback URL opens nothing on a phone, so a push carries a click target only for a public portal.
		return {
			title,
			body: digest.push.body,
			...(publicUrl === undefined || isLoopbackUrl(publicUrl) ? {} : { url: publicUrl }),
		};
	};
	const send = async (channel: ReminderChannel, late: boolean): Promise<ReminderSendOutcome> => {
		const sender = input.senders[channel];
		if (sender === undefined) return { ok: false, code: "channel_not_configured", delivery: "none" };
		return (
			Promise.resolve()
				.then(() => sender(messageFor(channel, late)))
				// A sender that throws can have sent the reminder first.
				.catch((): ReminderSendOutcome => ({ ok: false, code: "sender_failed", delivery: "unknown" }))
		);
	};

	// A send by hand: slot `now`, or `force`. It only sends. It reads and writes no state.
	if (slot === "now" || input.force === true) {
		const results: ReminderChannelResult[] = [];
		for (const channel of channels) {
			const outcome = await send(channel, false);
			results.push(
				outcome.ok
					? { channel, status: "sent", late: false, recorded: false }
					: { channel, status: "failed", code: outcome.code },
			);
		}
		return result(results);
	}

	const timing = byKeys ? "on_time" : reminderTiming(slot, at, options);
	// Before the slot nothing is recorded, so the state file is not needed and is not made.
	if (timing === "not_due")
		return result(channels.map((channel) => ({ channel, status: "skipped", reason: "not_due" })));
	const late = timing === "late";
	const now = at.toISOString();
	const nextSlot = REMINDER_SLOTS[REMINDER_SLOTS.indexOf(slot) + 1];
	const load = () => Result.try(() => readReminderState(input.stateFile));
	const save = (entries: Readonly<Record<string, ReminderStateEntry>>) =>
		Result.isSuccess(
			Result.try(() => writeReminderState(input.stateFile, { version: 1, entries }, day, options.keepDays)),
		);

	// Step 1, under the lock: decide for each channel, and mark each key that will be sent.
	const decided = await withStateLock(input.stateFile, options.lockWaitMs, () => {
		const loaded = load();
		if (Result.isFailure(loaded)) return "state_unreadable" as const;
		const entries: Record<string, ReminderStateEntry> = { ...loaded.success.entries };
		const results = new Map<ReminderChannel, ReminderChannelResult>();
		const toSend: ReminderChannel[] = [];
		for (const channel of channels) {
			const key = reminderKey(day, slot, channel);
			const entry = entries[key];
			const skip = (reason: ReminderSkipReason) => results.set(channel, { channel, status: "skipped", reason });
			if (entry?.sentAt !== undefined) {
				skip("already_sent");
				continue;
			}
			if (entry?.skipped !== undefined) {
				skip(entry.skipped === "failed" ? "gave_up" : "already_skipped");
				continue;
			}
			if (entry?.inFlight !== undefined) {
				const age = at.getTime() - Date.parse(entry.inFlight);
				if (age >= 0 && age <= REMINDER_IN_FLIGHT_STALE_MS) {
					skip("in_progress");
					continue;
				}
				// The send started and never recorded an outcome. It may have been delivered.
				const { inFlight, ...rest } = entry;
				entries[key] = { ...rest, sentAt: inFlight, sent: "unconfirmed", lastError: "interrupted" };
				results.set(channel, { channel, status: "unconfirmed", code: "interrupted", recorded: true });
				continue;
			}
			const over = byKeys
				? nextSlot !== undefined && entries[reminderKey(day, nextSlot, channel)] !== undefined
				: timing === "too_late";
			const skipped = over ? "too_late" : slot === "midday" && digest.empty ? "empty" : undefined;
			if (skipped !== undefined) {
				// A slot that ends after a failed attempt is a failed reminder, not a late one.
				const failed = skipped === "too_late" && (entry?.attempts ?? 0) > 0;
				entries[key] = {
					...entry,
					skipped: failed ? "failed" : skipped,
					skippedAt: now,
					snapshotId: focus.snapshotId,
				};
				if (failed)
					results.set(channel, {
						channel,
						status: "failed",
						code: entry?.lastError ?? "failed",
						attempts: entry?.attempts,
						final: true,
					});
				else skip(skipped);
				continue;
			}
			if (
				entry?.lastAttemptAt !== undefined &&
				Math.abs(at.getTime() - Date.parse(entry.lastAttemptAt)) < options.retryGapMs
			) {
				skip("retry_wait");
				continue;
			}
			entries[key] = { ...entry, snapshotId: focus.snapshotId, inFlight: now };
			toSend.push(channel);
		}
		// A state file that cannot be written would let the next run send again. Find that out before a send.
		if (!save(entries)) return "state_unwritable" as const;
		return { results, toSend };
	});
	if (!decided.held) return failAll(decided.code);
	if (typeof decided.value === "string") return failAll(decided.value);
	const { results, toSend } = decided.value;

	// Step 2, with no lock: send.
	const outcomes = new Map<ReminderChannel, ReminderSendOutcome>();
	for (const channel of toSend) outcomes.set(channel, await send(channel, late));

	// Step 3, under the lock again: record each outcome.
	if (toSend.length > 0) {
		const recorded = await withStateLock(input.stateFile, options.lockWaitMs, () => {
			const loaded = load();
			if (Result.isFailure(loaded)) return undefined;
			const entries: Record<string, ReminderStateEntry> = { ...loaded.success.entries };
			const finals = new Map<ReminderChannel, { readonly attempts: number; readonly final: boolean }>();
			for (const channel of toSend) {
				const key = reminderKey(day, slot, channel);
				const outcome = outcomes.get(channel)!;
				const { inFlight: _inFlight, ...previous } = entries[key] ?? { snapshotId: focus.snapshotId };
				const mark = late ? { late: true as const } : {};
				if (outcome.ok) {
					entries[key] = { sentAt: now, snapshotId: focus.snapshotId, ...mark };
				} else if (outcome.delivery === "unknown") {
					entries[key] = {
						...previous,
						sentAt: now,
						sent: "unconfirmed",
						snapshotId: focus.snapshotId,
						lastError: outcome.code,
						...mark,
					};
				} else {
					const attempts = (previous.attempts ?? 0) + 1;
					const final = attempts >= options.attemptsMax;
					entries[key] = {
						...previous,
						snapshotId: focus.snapshotId,
						attempts,
						lastAttemptAt: now,
						lastError: outcome.code,
						...(final ? { skipped: "failed" as const, skippedAt: now } : {}),
					};
					finals.set(channel, { attempts, final });
				}
			}
			return save(entries) ? finals : undefined;
		});
		const finals = recorded.held ? recorded.value : undefined;
		for (const channel of toSend) {
			const outcome = outcomes.get(channel)!;
			if (outcome.ok) results.set(channel, { channel, status: "sent", late, recorded: finals !== undefined });
			else if (outcome.delivery === "unknown")
				results.set(channel, {
					channel,
					status: "unconfirmed",
					code: outcome.code,
					recorded: finals !== undefined,
				});
			else
				results.set(channel, {
					channel,
					status: "failed",
					code: outcome.code,
					...finals?.get(channel),
				});
		}
	}
	return result(channels.flatMap((channel) => results.get(channel) ?? []));
};
