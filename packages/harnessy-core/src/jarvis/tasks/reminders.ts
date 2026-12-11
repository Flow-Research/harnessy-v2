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
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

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
/** The outcome of a send that certainly delivered nothing is recorded with at most this many tries. */
export const REMINDER_RECORD_TRIES = 3;
/** A send that started this long ago and has no outcome is taken to be lost: it may have been delivered. */
export const REMINDER_IN_FLIGHT_STALE_MS = 2 * 60 * 1000;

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
	/**
	 * The ID of the send that made the `inFlight` mark. It stays on the entry
	 * when another call closes an old mark as `unconfirmed` (`interrupted`), so
	 * that the send can replace that outcome when it returns. An entry from an
	 * older version has none.
	 */
	readonly attempt?: string;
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
	 * call. launchd uses the time zone of the machine, so the rules then use
	 * the clock of the machine in place of the Lagos clock: the slot times, the
	 * late rule and the too-late rule are the same, on the local minute of the
	 * day, and the key has the local calendar day. On a machine on Lagos time
	 * this changes nothing.
	 */
	readonly scheduled?: boolean;
	/** Minutes east of UTC of the machine, for `scheduled`. Defaults to the zone of this process at `at`. */
	readonly localOffsetMinutes?: number;
	/**
	 * The clock for the mark of a send in progress. It is read when the state
	 * lock is held, which can be long after `at` (a caller can sync between the
	 * two). Defaults to `at`.
	 */
	readonly now?: () => Date;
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

/** Minutes after 00:00 of an instant in a zone that is `offsetMinutes` east of UTC. Seconds are dropped. */
export const minuteOfDayAtOffset = (at: Date, offsetMinutes: number): number => {
	const local = new Date(at.getTime() + offsetMinutes * 60_000);
	return local.getUTCHours() * 60 + local.getUTCMinutes();
};

const KEY = /^(\d{4}-\d{2}-\d{2}):(morning|midday|evening):(desktop|push)$/u;
const CODE = /^[a-z0-9_]{1,64}$/u;
const ATTEMPT = /^[A-Za-z0-9-]{1,64}$/u;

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
 * Where a minute of the day is in a slot. Before the scheduled minute:
 * `not_due`. From the scheduled minute of the next slot: `too_late`. The
 * evening slot has no next slot, and it ends with the day. More than
 * `lateAfterMinutes` after the scheduled minute: `late`.
 */
export const reminderTimingAtMinute = (
	slot: ReminderSlot,
	minute: number,
	options: Pick<ReminderOptions, "slotMinutes" | "lateAfterMinutes"> = REMINDER_DEFAULTS,
): ReminderTiming => {
	const scheduled = options.slotMinutes[slot];
	const next = REMINDER_SLOTS[REMINDER_SLOTS.indexOf(slot) + 1];
	if (minute < scheduled) return "not_due";
	if (next !== undefined && minute >= options.slotMinutes[next]) return "too_late";
	return minute - scheduled > options.lateAfterMinutes ? "late" : "on_time";
};

/** `reminderTimingAtMinute` for an instant on the Lagos clock. */
export const reminderTiming = (
	slot: ReminderSlot,
	at: Date,
	options: Pick<ReminderOptions, "slotMinutes" | "lateAfterMinutes"> = REMINDER_DEFAULTS,
): ReminderTiming => reminderTimingAtMinute(slot, lagosMinuteOfDay(at), options);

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
	if (entry.attempt !== undefined && (typeof entry.attempt !== "string" || !ATTEMPT.test(entry.attempt))) return false;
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
	...(entry.attempt === undefined ? {} : { attempt: entry.attempt }),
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

export type ReminderViewStatus = "sent" | "unconfirmed" | "failed" | "skipped" | "retrying" | "in_progress";

/** One key as a reader sees it. It has no task text. */
export interface ReminderEntryView {
	readonly key: string;
	readonly day: string;
	readonly slot: ReminderSlot;
	readonly channel: ReminderChannel;
	readonly status: ReminderViewStatus;
	/** Why a key was skipped: `empty` or `too_late`. */
	readonly reason?: "empty" | "too_late";
	/** The code of the last failure. `interrupted` for a send that never recorded an outcome. */
	readonly code?: string;
	readonly attempts?: number;
	readonly late?: true;
	/** The time of the send, of the skip, or of the last attempt, as the status says. */
	readonly at?: string;
}

/** The clock of the reader, in the zone of the keys: the calendar day, the minute of the day and the instant. */
export interface ReminderViewClock {
	readonly day: string;
	readonly minute: number;
	readonly now: Date;
	readonly slotMinutes?: Readonly<Record<ReminderSlot, number>>;
}

/**
 * The status of one entry at the time of a read. The state file is not
 * changed. Two states are worked out here, because the run that would record
 * them can be a day away or never come:
 * - attempts and no outcome, and the slot is over (the next slot started, or
 *   the day ended): `failed`;
 * - a send in progress for more than 2 minutes with no outcome: `unconfirmed`,
 *   also when an earlier attempt that failed is on record.
 */
export const reminderEntryView = (
	key: string,
	entry: ReminderStateEntry,
	clock: ReminderViewClock,
): ReminderEntryView | undefined => {
	const parts = KEY.exec(key);
	if (parts === null) return undefined;
	const day = parts[1]!;
	const slot = parts[2] as ReminderSlot;
	const base = { key, day, slot, channel: parts[3] as ReminderChannel };
	const late = entry.late === true ? { late: true as const } : {};
	const attempts = entry.attempts === undefined ? {} : { attempts: entry.attempts };
	const code = entry.lastError === undefined ? {} : { code: entry.lastError };
	if (entry.skipped === "failed") return { ...base, status: "failed", ...code, ...attempts, at: entry.skippedAt };
	if (entry.skipped !== undefined) return { ...base, status: "skipped", reason: entry.skipped, at: entry.skippedAt };
	if (entry.sentAt !== undefined)
		return {
			...base,
			status: entry.sent ?? "sent",
			...(entry.sent === undefined ? {} : code),
			...late,
			at: entry.sentAt,
		};
	const slotMinutes = clock.slotMinutes ?? REMINDER_DEFAULTS.slotMinutes;
	const next = REMINDER_SLOTS[REMINDER_SLOTS.indexOf(slot) + 1];
	const over = day < clock.day || (day === clock.day && next !== undefined && clock.minute >= slotMinutes[next]);
	const retry: ReminderEntryView = {
		...base,
		status: over ? "failed" : "retrying",
		...code,
		...attempts,
		...(entry.lastAttemptAt === undefined ? {} : { at: entry.lastAttemptAt }),
	};
	if (entry.inFlight === undefined) return retry;
	if (Math.abs(clock.now.getTime() - Date.parse(entry.inFlight)) <= REMINDER_IN_FLIGHT_STALE_MS)
		return { ...base, status: "in_progress", ...attempts, at: entry.inFlight };
	return { ...base, status: "unconfirmed", code: "interrupted", at: entry.inFlight };
};

/** The views of the keys of the last `days` days up to the day after the day of the clock, oldest key first. */
export const reminderStatusView = (
	state: ReminderState,
	clock: ReminderViewClock,
	days: number,
): ReadonlyArray<ReminderEntryView> =>
	// A key can have the day after the day of the clock when the two are in different zones.
	recentReminderEntries(state, taskDayAfter(clock.day, 1), days + 1).flatMap(
		({ key }) => reminderEntryView(key, state.entries[key]!, clock) ?? [],
	);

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
 * Remove the lock file, only when it still holds exactly `seen`. This is the
 * one way to remove a lock: the owner uses it for its own lock, and a waiter
 * uses it for a stale lock.
 *
 * A rename or a delete acts on the path, not on the text that the caller
 * read. So a call first makes a recovery lock for the token of `seen`:
 * `<lock>.recover.<token>.<ID of this call>`, with an exclusive create. Then
 * it lists the recovery locks of that token. If another one is there and is
 * not older than `REMINDER_LOCK_STALE_MS`, this call removes its own recovery
 * lock and removes nothing else (`kept`). If it is alone, it reads the lock
 * again, and only if the lock still holds `seen` it renames the lock to a
 * name made from the token and deletes it. Each call makes its recovery lock
 * before it looks, so two calls cannot both be alone.
 *
 * A recovery lock older than `REMINDER_LOCK_STALE_MS` is from a process that
 * died. It does not stop a call. The call that is alone deletes it. Each
 * recovery lock has a name of its own, so this cannot delete the recovery
 * lock of a live process.
 */
const removeStateLock = (lock: string, seen: string): "removed" | "kept" | "stuck" => {
	const owner = (seen.trim().split(" ")[0] ?? "").replace(/[^A-Za-z0-9-]/gu, "").slice(0, 64) || "unknown";
	const directory = dirname(lock);
	const all = `${basename(lock)}.recover.`;
	const mine = `${all}${owner}.${randomUUID()}`;
	if (Result.isFailure(Result.try(() => writeFileSync(join(directory, mine), "", { mode: 0o600, flag: "wx" }))))
		return "kept";
	const dead: string[] = [];
	try {
		const names = Result.getOrUndefined(Result.try(() => readdirSync(directory)));
		// The directory cannot be listed, so this call cannot know that it is alone.
		if (names === undefined) return "kept";
		for (const name of names) {
			if (name === mine || !name.startsWith(all)) continue;
			const made = Result.getOrUndefined(Result.try(() => statSync(join(directory, name)).mtimeMs));
			// A recovery lock that is gone was removed by its owner.
			if (made === undefined) continue;
			if (Math.abs(Date.now() - made) > REMINDER_LOCK_STALE_MS) dead.push(name);
			else if (name.startsWith(`${all}${owner}.`)) return "kept";
		}
		if (Result.getOrUndefined(Result.try(() => readFileSync(lock, "utf8"))) !== seen) return "kept";
		const aside = `${lock}.stale.${owner}`;
		if (Result.isFailure(Result.try(() => renameSync(lock, aside)))) return "stuck";
		Result.try(() => unlinkSync(aside));
		for (const name of dead) Result.try(() => unlinkSync(join(directory, name)));
		return "removed";
	} finally {
		Result.try(() => unlinkSync(join(directory, mine)));
	}
};

/**
 * Hold `<stateFile>.lock` while `body` runs. `body` only reads and writes the
 * state file: a send never happens under the lock. A call waits for the lock,
 * with a new try each 100 ms, for at most `waitMs`. The result is then
 * `state_busy`, or `state_unwritable` when the lock file cannot be made or a
 * stale lock cannot be moved.
 *
 * The lock is made only with an exclusive create. The file holds a token of
 * this call and the time. A lock older than `REMINDER_LOCK_STALE_MS`, or with
 * a time more than a minute in the future (the clock moved back), is from a
 * process that died. A lock is removed only by `removeStateLock`: by its
 * owner after `body`, or by a call that found it stale. Only after a stale
 * lock was removed does a call try the exclusive create again at once. In
 * each other case (another process recovers the lock, the lock changed, or
 * it cannot be moved) the call waits and tries again like any other waiter.
 * A lock is never put back.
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
		let stuck = false;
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
				const removed = removeStateLock(lock, seen);
				if (removed === "removed") continue;
				// The same stale lock is still there: it cannot be moved. Without the wait below this loop would not end.
				stuck = removed === "stuck";
			}
		}
		if (Date.now() >= deadline) return { held: false, code: stuck ? "state_unwritable" : "state_busy" };
		await sleep(REMINDER_LOCK_RETRY_MS);
	}
	try {
		return { held: true, value: body() };
	} finally {
		const mine = read();
		if (mine?.startsWith(`${token} `) === true) removeStateLock(lock, mine);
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
 *   an attempt, with the time at which the call claimed the key. A later run
 *   tries again, not sooner than `retryGapMs` after that time by the clock at
 *   its own claim, and at most `attemptsMax` times. Then the key is recorded as
 *   skipped (`failed`).
 * - A failure that may have delivered the reminder (`delivery: "unknown"`, or
 *   a sender that throws) records the key at once as sent and `unconfirmed`.
 *   It is never sent again: one missed reminder is better than the same
 *   reminder many times.
 * - One channel that fails does not stop the other.
 *
 * The state lock is held only while the state file is read and written. The
 * channels are done one after the other. For each channel a call takes the
 * lock, decides, marks the key as `inFlight` with the ID of this send when it
 * will send, and releases the lock. It sends. It takes the lock again and
 * records the outcome. So a key has a mark only while its own sender runs. A
 * second call that finds a mark younger than 2 minutes gives `in_progress`
 * and sends nothing. A mark older than that has no outcome: the send may have
 * been delivered, so the key becomes `unconfirmed`, and keeps the ID of the
 * send. That is also true for a key with an attempt that failed on record: an
 * earlier refusal does not show that the interrupted try was refused too.
 *
 * A send that returns after its mark was closed in that way records its real
 * outcome in place of that `unconfirmed`. For a send that certainly delivered
 * nothing, the key can then be tried again. A send changes an entry in this
 * way only when the entry has the ID of that send. A delivery that is on
 * record is never cleared.
 *
 * If the state file cannot be read or written, or the lock stays held, when
 * a channel is decided, that channel and each later one are not sent and
 * fail with `state_unreadable`, `state_unwritable` or `state_busy`.
 *
 * This function does not throw for a sender or a state fault.
 */
export const sendDigest = async (input: SendDigestInput): Promise<SendDigestResult> => {
	const options: ReminderOptions = { ...REMINDER_DEFAULTS, ...input.options };
	const { slot, focus, at } = input;
	const localOffset = input.localOffsetMinutes ?? -at.getTimezoneOffset();
	// launchd starts a job by the clock of the machine. A scheduled run is judged by that clock, with the same rules.
	const day = input.scheduled === true ? calendarDayAtOffset(at, localOffset) : lagosCalendarDate(at);
	const minute = input.scheduled === true ? minuteOfDayAtOffset(at, localOffset) : lagosMinuteOfDay(at);
	const clock = input.now ?? (() => at);
	const channels = REMINDER_CHANNELS.filter((channel) => input.channels.includes(channel));
	const digest = renderDigest(focus, slot, "text", input.digest);
	const result = (results: ReadonlyArray<ReminderChannelResult>): SendDigestResult => ({
		slot,
		day,
		snapshotId: focus.snapshotId,
		channels: results,
	});
	// A portal address with no screen opens the Inbox. A tap on a task digest must open the focus list.
	const publicPortal = allowedClickUrl(options.publicPortalUrl);
	// An address that is too long with the screen keeps its own form.
	const publicUrl =
		publicPortal === undefined || new URL(publicPortal).hash !== ""
			? publicPortal
			: (allowedClickUrl(`${publicPortal}#/tasks/focus`) ?? publicPortal);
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

	const timing = reminderTimingAtMinute(slot, minute, options);
	// Before the slot nothing is recorded, so the state file is not needed and is not made.
	if (timing === "not_due")
		return result(channels.map((channel) => ({ channel, status: "skipped", reason: "not_due" })));
	const late = timing === "late";
	const now = at.toISOString();
	const load = () => Result.try(() => readReminderState(input.stateFile));
	const save = (entries: Readonly<Record<string, ReminderStateEntry>>) =>
		Result.isSuccess(
			Result.try(() => writeReminderState(input.stateFile, { version: 1, entries }, day, options.keepDays)),
		);

	const results = new Map<ReminderChannel, ReminderChannelResult>();
	let fault: string | undefined;
	for (const channel of channels) {
		// The state could not be used for an earlier channel. When in doubt, nothing more is sent.
		if (fault !== undefined) {
			results.set(channel, { channel, status: "failed", code: fault });
			continue;
		}
		const key = reminderKey(day, slot, channel);
		const attempt = randomUUID();
		/** When this call claimed the key for its send: the clock at that moment, which `at` can be minutes before. */
		let claimedAt = now;
		const skip = (reason: ReminderSkipReason): ReminderChannelResult => ({ channel, status: "skipped", reason });

		// Step 1, under the lock: decide for this channel, and mark the key when it will be sent.
		const decided = await withStateLock(input.stateFile, options.lockWaitMs, () => {
			const loaded = load();
			if (Result.isFailure(loaded)) return "state_unreadable" as const;
			const entries: Record<string, ReminderStateEntry> = { ...loaded.success.entries };
			const entry = entries[key];
			/** The result of a channel that is not sent. `undefined`: the key has the mark of this send. */
			const decide = (): ReminderChannelResult | undefined => {
				if (entry?.sentAt !== undefined) return skip("already_sent");
				if (entry?.skipped !== undefined) return skip(entry.skipped === "failed" ? "gave_up" : "already_skipped");
				if (entry?.inFlight !== undefined) {
					// The clock is read now, with the lock held: `at` can be minutes old.
					const age = Math.abs(clock().getTime() - Date.parse(entry.inFlight));
					if (age <= REMINDER_IN_FLIGHT_STALE_MS) return skip("in_progress");
					// The send started and never recorded an outcome. It may have been delivered, also when an
					// earlier attempt of the key was refused: that refusal says nothing about this try. The ID
					// of the send stays, so that the send can still record its real outcome.
					const { inFlight, ...rest } = entry;
					entries[key] = { ...rest, sentAt: inFlight, sent: "unconfirmed", lastError: "interrupted" };
					return { channel, status: "unconfirmed", code: "interrupted", recorded: true };
				}
				const skipped =
					timing === "too_late" ? "too_late" : slot === "midday" && digest.empty ? "empty" : undefined;
				if (skipped !== undefined) {
					// A slot that ends after a failed attempt is a failed reminder, not a late one.
					const failed = skipped === "too_late" && (entry?.attempts ?? 0) > 0;
					entries[key] = {
						...entry,
						skipped: failed ? "failed" : skipped,
						skippedAt: now,
						snapshotId: focus.snapshotId,
					};
					return failed
						? {
								channel,
								status: "failed",
								code: entry?.lastError ?? "failed",
								attempts: entry?.attempts,
								final: true,
							}
						: skip(skipped);
				}
				// The gap is from the last attempt to this moment. Another run can have made that attempt after `at`.
				const claim = clock();
				if (
					entry?.lastAttemptAt !== undefined &&
					Math.abs(claim.getTime() - Date.parse(entry.lastAttemptAt)) < options.retryGapMs
				)
					return skip("retry_wait");
				claimedAt = claim.toISOString();
				entries[key] = { ...entry, snapshotId: focus.snapshotId, inFlight: claimedAt, attempt };
				return undefined;
			};
			const unsent = decide();
			// A state file that cannot be written would let the next run send again. Find that out before a send.
			if (!save(entries)) return "state_unwritable" as const;
			return { unsent };
		});
		const decision = decided.held ? decided.value : decided.code;
		if (typeof decision === "string") {
			fault = decision;
			results.set(channel, { channel, status: "failed", code: decision });
			continue;
		}
		if (decision.unsent !== undefined) {
			results.set(channel, decision.unsent);
			continue;
		}

		// Step 2, with no lock: send.
		const outcome = await send(channel, late);

		// Step 3, under the lock again: record the outcome.
		const record = () =>
			withStateLock(input.stateFile, options.lockWaitMs, () => {
				const loaded = load();
				if (Result.isFailure(loaded)) return undefined;
				const entries: Record<string, ReminderStateEntry> = { ...loaded.success.entries };
				const current = entries[key];
				// The entry has the mark of this send, or the `unconfirmed` that another call made from that mark.
				const own = current?.attempt === attempt;
				const { inFlight: _inFlight, attempt: _attempt, ...previous } = current ?? { snapshotId: focus.snapshotId };
				const mark = late ? { late: true as const } : {};
				if (outcome.ok) {
					entries[key] = { sentAt: now, snapshotId: focus.snapshotId, ...mark };
				} else if (outcome.delivery === "unknown") {
					// An outcome that is not of this send stays.
					if (own || !reminderEntryIsFinal(current))
						entries[key] = {
							...previous,
							sentAt: now,
							sent: "unconfirmed",
							snapshotId: focus.snapshotId,
							lastError: outcome.code,
							...mark,
						};
				} else if (own) {
					// This send certainly delivered nothing. An `unconfirmed` that another call made from the
					// old mark of this send said only that the outcome was not known: it goes.
					const { sentAt: _sentAt, sent: _sent, ...kept } = previous;
					const attempts = (kept.attempts ?? 0) + 1;
					const final = attempts >= options.attemptsMax;
					entries[key] = {
						...kept,
						snapshotId: focus.snapshotId,
						attempts,
						lastAttemptAt: claimedAt,
						lastError: outcome.code,
						...(final ? { skipped: "failed" as const, skippedAt: now } : {}),
					};
					return save(entries) ? { attempts, final } : undefined;
				}
				// A refused send whose mark is gone changes nothing: the entry is of another send, or of none.
				return save(entries) ? {} : undefined;
			});
		let recorded = await record();
		// A mark that stays would later count as "may have been delivered". For a send that certainly
		// delivered nothing that would lose the reminder, so the record step is tried again when the lock
		// stayed held or the state could not be read or written. The mark is never cleared in another way.
		const refused = !outcome.ok && outcome.delivery === "none";
		for (let tries = 1; refused && tries < REMINDER_RECORD_TRIES; tries += 1) {
			if (recorded.held) {
				if (recorded.value !== undefined) break;
				// A lock that stayed held was waited for already. A state fault gets a short wait here.
				await sleep(REMINDER_LOCK_RETRY_MS);
			}
			recorded = await record();
		}
		const written = recorded.held ? recorded.value : undefined;
		if (outcome.ok) results.set(channel, { channel, status: "sent", late, recorded: written !== undefined });
		else if (outcome.delivery === "unknown")
			results.set(channel, {
				channel,
				status: "unconfirmed",
				code: outcome.code,
				recorded: written !== undefined,
			});
		else
			results.set(channel, {
				channel,
				status: "failed",
				// The attempt could not be recorded. The code says so, and the next run can try again.
				code: written === undefined ? "state_busy" : outcome.code,
				...written,
			});
	}
	return result(channels.flatMap((channel) => results.get(channel) ?? []));
};
