/**
 * Send the task reminder of one slot, at most once for each channel.
 *
 * `sendDigest` gets a focus result, the instant and the senders. It renders
 * the digest, applies the slot rules and the late rule, sends, and records
 * each result in a state file. It reads no clock and it knows no notifier:
 * the caller gives both. The state file holds times, snapshot IDs and reason
 * codes only. It never holds a title or another text of a task.
 *
 * All times are wall-clock times in Africa/Lagos, to the minute.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
/** Another process that holds the state lock for longer than this is taken to be dead. */
export const REMINDER_LOCK_STALE_MS = 2 * 60 * 1000;

export interface ReminderOptions {
	/** The scheduled time of each slot as minutes after 00:00 in Lagos. The three must increase. */
	readonly slotMinutes: Readonly<Record<ReminderSlot, number>>;
	/** A send more than this many minutes after the scheduled time is marked "(late)". */
	readonly lateAfterMinutes: number;
	/** Keys of this many Lagos days stay in the state file, today included. */
	readonly keepDays: number;
	/** The click target of the desktop notification. */
	readonly portalUrl: string;
	/** A portal URL that a phone can open. Without one, a push has no click target. */
	readonly publicPortalUrl?: string;
}

const minutesOf = (slot: ReminderSlot): number =>
	TASKS_DIGEST_SLOT_TIMES[slot].hour * 60 + TASKS_DIGEST_SLOT_TIMES[slot].minute;

export const REMINDER_DEFAULTS: ReminderOptions = {
	slotMinutes: { morning: minutesOf("morning"), midday: minutesOf("midday"), evening: minutesOf("evening") },
	lateAfterMinutes: 20,
	keepDays: 14,
	portalUrl: REMINDER_PORTAL_URL,
};

/** What a sender gets. The sender cleans the text; see `notifications/task-content.ts`. */
export interface ReminderMessage {
	readonly title: string;
	readonly body: string;
	readonly url?: string;
}
export type ReminderSendOutcome = { readonly ok: true } | { readonly ok: false; readonly code: string };
export type ReminderSender = (message: ReminderMessage) => Promise<ReminderSendOutcome>;

export type ReminderSkipReason = "already_sent" | "empty" | "too_late" | "not_due";

/** One entry of the state file. It has no task text. */
export interface ReminderStateEntry {
	/** When the reminder was sent (ISO 8601, UTC). Absent on a skipped entry. */
	readonly sentAt?: string;
	/** When a skip was recorded. Absent on a sent entry. */
	readonly skippedAt?: string;
	readonly skipped?: "empty" | "too_late";
	readonly snapshotId: string;
	readonly late?: true;
	readonly forced?: true;
}

export interface ReminderState {
	readonly version: 1;
	/** Key: `<Lagos day>:<slot>:<channel>`. */
	readonly entries: Readonly<Record<string, ReminderStateEntry>>;
}

export type ReminderChannelResult =
	| {
			readonly channel: ReminderChannel;
			readonly status: "sent";
			readonly late: boolean;
			/** False when no key was written: a `now` send has no key, or the state file could not be written after the send. */
			readonly recorded: boolean;
	  }
	| { readonly channel: ReminderChannel; readonly status: "skipped"; readonly reason: ReminderSkipReason }
	| { readonly channel: ReminderChannel; readonly status: "failed"; readonly code: string };

export interface SendDigestResult {
	readonly slot: ReminderSlot | "now";
	/** The Lagos calendar day of the instant. */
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
	/** Send also when the key is recorded, the slot is not yet due, the slot is over or the midday digest is empty. */
	readonly force?: boolean;
	readonly options?: Partial<ReminderOptions>;
	/** Extra lines for the digest, for example a failed sync. */
	readonly digest?: DigestOptions;
}

export const reminderKey = (day: string, slot: ReminderSlot, channel: ReminderChannel): string =>
	`${day}:${slot}:${channel}`;

const KEY = /^(\d{4}-\d{2}-\d{2}):(morning|midday|evening):(desktop|push)$/u;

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
	if (typeof entry.snapshotId !== "string" || !/^[a-f0-9]{1,64}$/u.test(entry.snapshotId)) return false;
	return entry.skipped === undefined
		? time(entry.sentAt)
		: (entry.skipped === "empty" || entry.skipped === "too_late") && time(entry.skippedAt);
};

/** The fixed fields of an entry, so that nothing else can reach the file through it. */
const cleanEntry = (entry: ReminderStateEntry): ReminderStateEntry => ({
	...(entry.sentAt === undefined ? {} : { sentAt: entry.sentAt }),
	...(entry.skippedAt === undefined ? {} : { skippedAt: entry.skippedAt }),
	...(entry.skipped === undefined ? {} : { skipped: entry.skipped }),
	snapshotId: entry.snapshotId,
	...(entry.late === true ? { late: true as const } : {}),
	...(entry.forced === true ? { forced: true as const } : {}),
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

/** The entries of the last `days` Lagos days up to `day`, oldest key first. */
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

/**
 * Hold `<stateFile>.lock` while `body` runs, so that two processes cannot
 * both read "not sent" and both send. The result is `state_busy` when another
 * process holds the lock, and `state_unwritable` when the lock cannot be
 * made. A lock older than `REMINDER_LOCK_STALE_MS` is from a process that
 * died, and is removed.
 */
const withStateLock = async <A>(
	stateFile: string,
	body: () => Promise<A>,
): Promise<{ readonly held: true; readonly value: A } | { readonly held: false; readonly code: string }> => {
	const lock = `${stateFile}.lock`;
	const take = () =>
		Result.isSuccess(
			Result.try(() => {
				mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
				writeFileSync(lock, `${process.pid}\n`, { mode: 0o600, flag: "wx" });
			}),
		);
	if (!take()) {
		const made = Result.getOrUndefined(Result.try(() => statSync(lock).mtimeMs));
		if (made === undefined) return { held: false, code: "state_unwritable" };
		if (Date.now() - made <= REMINDER_LOCK_STALE_MS) return { held: false, code: "state_busy" };
		Result.try(() => rmSync(lock, { force: true }));
		if (!take()) return { held: false, code: "state_busy" };
	}
	try {
		return { held: true, value: await body() };
	} finally {
		Result.try(() => rmSync(lock, { force: true }));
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
 * Send the digest of one slot on each channel that is due and not yet
 * recorded.
 *
 * - A key (`<Lagos day>:<slot>:<channel>`) is sent at most once.
 * - Before the scheduled time: nothing is sent or recorded (`not_due`).
 * - From the scheduled time of the next slot: nothing is sent, and the key is
 *   recorded as skipped (`too_late`).
 * - The midday digest is sent only when it is not empty. An empty one is
 *   recorded as skipped (`empty`).
 * - A send more than 20 minutes after the scheduled time has " (late)" after
 *   the title.
 * - A failed send records nothing, so the next run tries again. One channel
 *   that fails does not stop the other.
 * - If the state file cannot be read, or another process holds its lock,
 *   nothing is sent and each channel fails with `state_unreadable`,
 *   `state_unwritable` or `state_busy`.
 *
 * This function does not throw for a sender or a state fault.
 */
export const sendDigest = async (input: SendDigestInput): Promise<SendDigestResult> => {
	const options: ReminderOptions = { ...REMINDER_DEFAULTS, ...input.options };
	const { slot, focus, at } = input;
	const day = lagosCalendarDate(at);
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
		if (sender === undefined) return { ok: false, code: "channel_not_configured" };
		return Promise.resolve()
			.then(() => sender(messageFor(channel, late)))
			.catch((): ReminderSendOutcome => ({ ok: false, code: "sender_failed" }));
	};

	if (slot === "now") {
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

	const timing = reminderTiming(slot, at, options);
	// Before the slot nothing is recorded, so the state file is not needed and is not made.
	if (timing === "not_due" && input.force !== true)
		return result(channels.map((channel) => ({ channel, status: "skipped", reason: "not_due" })));

	const locked = await withStateLock(input.stateFile, async () => {
		const loaded = Result.try(() => readReminderState(input.stateFile));
		if (Result.isFailure(loaded)) return failAll("state_unreadable");
		const entries: Record<string, ReminderStateEntry> = { ...loaded.success.entries };
		const save = () =>
			Result.isSuccess(
				Result.try(() => writeReminderState(input.stateFile, { version: 1, entries }, day, options.keepDays)),
			);
		// A state file that cannot be written would let the next run send again. Find that out before a send.
		if (!save()) return failAll("state_unwritable");
		const results: ReminderChannelResult[] = [];
		for (const channel of channels) {
			const key = reminderKey(day, slot, channel);
			if (input.force !== true) {
				if (entries[key] !== undefined) {
					results.push({ channel, status: "skipped", reason: "already_sent" });
					continue;
				}
				const skipped =
					timing === "too_late" ? "too_late" : slot === "midday" && digest.empty ? "empty" : undefined;
				if (skipped !== undefined) {
					entries[key] = { skipped, skippedAt: at.toISOString(), snapshotId: focus.snapshotId };
					results.push(
						save()
							? { channel, status: "skipped", reason: skipped }
							: { channel, status: "failed", code: "state_unwritable" },
					);
					continue;
				}
			}
			const late = timing === "late";
			const outcome = await send(channel, late);
			if (!outcome.ok) {
				results.push({ channel, status: "failed", code: outcome.code });
				continue;
			}
			entries[key] = {
				sentAt: at.toISOString(),
				snapshotId: focus.snapshotId,
				...(late ? { late: true as const } : {}),
				...(input.force === true ? { forced: true as const } : {}),
			};
			results.push({ channel, status: "sent", late, recorded: save() });
		}
		return result(results);
	});
	return locked.held ? locked.value : failAll(locked.code);
};
