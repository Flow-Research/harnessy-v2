import type * as NodeFs from "node:fs";
import {
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
	buildFocus,
	calendarDayAtOffset,
	lagosMinuteOfDay,
	minuteOfDayAtOffset,
	REMINDER_DEFAULTS,
	type ReminderChannel,
	type ReminderMessage,
	type ReminderSender,
	type ReminderSlot,
	readReminderState,
	recentReminderEntries,
	reminderStatusView,
	reminderTiming,
	reminderTimingAtMinute,
	type SendDigestInput,
	sendDigest,
} from "../src/jarvis/tasks/index.ts";
import { storedTask, storeOf } from "./support/tasks-focus-fixture.ts";

/** A test sets `afterRead` to act as another process at the moment after this process read a file. */
const fsHook = vi.hoisted(() => ({ afterRead: undefined as ((path: string) => void) | undefined }));
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof NodeFs>();
	const readFileSync = (...args: Parameters<typeof fs.readFileSync>) => {
		const result = fs.readFileSync(...args);
		fsHook.afterRead?.(String(args[0]));
		return result;
	};
	return { ...fs, readFileSync };
});

const me = ["Julian Duru"];
/** An instant on 1 December 2026 from a Lagos wall-clock time. Lagos is UTC+01:00. */
const lagos = (time: string, day = "2026-12-01") => new Date(`${day}T${time}:00+01:00`);

const items = [
	storedTask(1, { title: "Pay the cloud invoice", due: "2026-11-28" }),
	storedTask(2, { title: "Send the board note", due: "2026-12-01" }),
	storedTask(3, { title: "Book the venue", due: "2026-12-01" }),
	storedTask(4, { title: "Call the bank", due: "2026-12-01" }),
	storedTask(5, { title: "Signed SOW", kind: "followup", owner: "Tjaart", due: "2026-11-26" }),
];
const focusAt = (at: Date, slot: ReminderSlot, list = items) => buildFocus(storeOf(list), at, { ownerNames: me, slot });

type Outcome = Awaited<ReturnType<ReminderSender>>;
const none = (code: string): Outcome => ({ ok: false, code, delivery: "none" });
const unknown = (code: string): Outcome => ({ ok: false, code, delivery: "unknown" });

const setup = (prefix = "harnessy-reminders-") => {
	const stateFile = join(mkdtempSync(join(tmpdir(), prefix)), "reminders-state.json");
	const sent: Array<{ readonly channel: ReminderChannel } & ReminderMessage> = [];
	/** What each channel answers. A channel that is not here delivers and answers ok. */
	const fail: Partial<Record<ReminderChannel, Outcome>> = {};
	const calls: ReminderChannel[] = [];
	const sender =
		(channel: ReminderChannel): ReminderSender =>
		async (message) => {
			calls.push(channel);
			const outcome = fail[channel];
			// A failure with an unknown delivery is one where the reminder did arrive.
			if (outcome === undefined || (!outcome.ok && outcome.delivery === "unknown"))
				sent.push({ channel, ...message });
			return outcome ?? { ok: true };
		};
	const run = (slot: SendDigestInput["slot"], at: Date, over: Partial<SendDigestInput> = {}, list = items) =>
		sendDigest({
			slot,
			channels: ["desktop", "push"],
			focus: focusAt(at, slot === "now" ? "morning" : slot, list),
			at,
			stateFile,
			senders: { desktop: sender("desktop"), push: sender("push") },
			...over,
		});
	const entries = () => readReminderState(stateFile).entries;
	return { stateFile, sent, fail, calls, run, entries };
};

const statuses = (result: Awaited<ReturnType<typeof sendDigest>>) =>
	result.channels.map((entry) =>
		entry.status === "sent"
			? `${entry.channel}:sent${entry.late ? ":late" : ""}`
			: entry.status === "unconfirmed"
				? `${entry.channel}:unconfirmed:${entry.code}`
				: entry.status === "skipped"
					? `${entry.channel}:skipped:${entry.reason}`
					: `${entry.channel}:failed:${entry.code}${entry.final === true ? ":final" : ""}`,
	);

describe("reminder timing", () => {
	it("reads the Lagos minute of the day from an instant", () => {
		expect(lagosMinuteOfDay(new Date("2026-12-01T07:00:00Z"))).toBe(8 * 60);
		expect(lagosMinuteOfDay(new Date("2026-12-01T23:30:59Z"))).toBe(30);
	});

	it("applies the not-due, late and too-late rules at the exact minutes", () => {
		const cases: ReadonlyArray<readonly [ReminderSlot, string, string]> = [
			["morning", "07:59", "not_due"],
			["morning", "08:00", "on_time"],
			["morning", "08:20", "on_time"],
			["morning", "08:21", "late"],
			["morning", "12:59", "late"],
			["morning", "13:00", "too_late"],
			["midday", "12:59", "not_due"],
			["midday", "13:00", "on_time"],
			["midday", "13:20", "on_time"],
			["midday", "13:21", "late"],
			["midday", "18:29", "late"],
			["midday", "18:30", "too_late"],
			["evening", "18:29", "not_due"],
			["evening", "18:30", "on_time"],
			["evening", "18:50", "on_time"],
			["evening", "18:51", "late"],
			// The evening slot has no next slot. It ends with the Lagos day.
			["evening", "23:59", "late"],
			["evening", "00:00", "not_due"],
		];
		for (const [slot, time, expected] of cases)
			expect([slot, time, reminderTiming(slot, lagos(time))]).toEqual([slot, time, expected]);
		// Seconds do not count: 08:20:59 is still minute 08:20.
		expect(reminderTiming("morning", new Date("2026-12-01T08:20:59+01:00"))).toBe("on_time");
		// The times come from the options.
		const moved = { slotMinutes: { morning: 420, midday: 720, evening: 1080 }, lateAfterMinutes: 5 };
		expect(reminderTiming("morning", lagos("07:05"), moved)).toBe("on_time");
		expect(reminderTiming("morning", lagos("07:06"), moved)).toBe("late");
		expect(reminderTiming("morning", lagos("12:00"), moved)).toBe("too_late");
	});
});

describe("sendDigest", () => {
	it("sends each key once, with the digest title, a short desktop body and the push body", async () => {
		const h = setup();
		const first = await h.run("morning", lagos("08:00"));
		expect(statuses(first)).toEqual(["desktop:sent", "push:sent"]);
		expect(first).toMatchObject({ slot: "morning", day: "2026-12-01" });
		expect(first.snapshotId).toMatch(/^[a-f0-9]{64}$/u);
		const [desktop, push] = h.sent;
		expect(desktop).toEqual({
			channel: "desktop",
			title: "Tasks this morning · 1 Dec",
			// The summary and at most 3 item lines.
			body: [
				"1 overdue · 3 due today · 1 to chase",
				"• Pay the cloud invoice · Overdue 3 days",
				"• Send the board note · Due today",
				"• Book the venue · Due today",
			].join("\n"),
			url: "http://127.0.0.1:8790/#/tasks",
		});
		expect(push?.title).toBe("Tasks this morning · 1 Dec");
		expect(push?.body.split("\n")).toHaveLength(6);
		expect(push?.body).toContain("• Signed SOW · Tjaart is 5 days late");
		// A loopback URL is useless on a phone, so the push has no click target.
		expect(push).not.toHaveProperty("url");
		expect(h.entries()["2026-12-01:morning:desktop"]).toEqual({
			sentAt: "2026-12-01T07:00:00.000Z",
			snapshotId: first.snapshotId,
		});

		// A second run on the same day sends nothing, also minutes later and with a changed store.
		const again = await h.run("morning", lagos("08:07"), {}, items.slice(0, 2));
		expect(statuses(again)).toEqual(["desktop:skipped:already_sent", "push:skipped:already_sent"]);
		expect(h.sent).toHaveLength(2);
		// The next day has its own key.
		expect(statuses(await h.run("morning", lagos("08:00", "2026-12-02")))).toEqual(["desktop:sent", "push:sent"]);
		expect(Object.keys(h.entries())).toEqual([
			"2026-12-01:morning:desktop",
			"2026-12-01:morning:push",
			"2026-12-02:morning:desktop",
			"2026-12-02:morning:push",
		]);
	});

	it("sends only the asked channels, in a fixed order", async () => {
		const h = setup();
		expect(statuses(await h.run("evening", lagos("18:30"), { channels: ["push"] }))).toEqual(["push:sent"]);
		expect(h.sent.map((entry) => entry.channel)).toEqual(["push"]);
		expect(statuses(await h.run("evening", lagos("18:31"), { channels: ["push", "desktop"] }))).toEqual([
			"desktop:sent",
			"push:skipped:already_sent",
		]);
		expect(statuses(await h.run("evening", lagos("18:32"), { channels: [] }))).toEqual([]);
	});

	it("puts the click target on a push only for a public portal URL", async () => {
		const h = setup();
		await h.run("morning", lagos("08:00"), {
			options: { portalUrl: "http://localhost:9000/#/tasks", publicPortalUrl: "https://portal.example.com/#/tasks" },
		});
		expect(h.sent.map((entry) => entry.url)).toEqual([
			"http://localhost:9000/#/tasks",
			"https://portal.example.com/#/tasks",
		]);
		const other = setup();
		await other.run("morning", lagos("08:00"), {
			options: { portalUrl: "file:///etc/passwd", publicPortalUrl: "http://127.0.0.1:8790/#/tasks" },
		});
		expect(other.sent.map((entry) => "url" in entry)).toEqual([false, false]);
		// A public portal address that names no screen opens the focus list, not the Inbox.
		const bare = setup();
		await bare.run("morning", lagos("08:00"), { options: { publicPortalUrl: "https://portal.example.com" } });
		expect(bare.sent.map((entry) => entry.url).at(-1)).toBe("https://portal.example.com/#/tasks/focus");
		// An address that the screen would make too long is sent as it is.
		const long = `https://portal.example.com/${"a".repeat(2015)}`;
		const longest = setup();
		await longest.run("morning", lagos("08:00"), { options: { publicPortalUrl: long } });
		expect(longest.sent.map((entry) => entry.url).at(-1)).toBe(long);
	});

	it("does not send an empty midday digest, and records that so a later run stays silent", async () => {
		const h = setup();
		const nothingDue = [storedTask(1, { title: "Tidy the notes" })];
		const skipped = await h.run("midday", lagos("13:00"), {}, nothingDue);
		expect(statuses(skipped)).toEqual(["desktop:skipped:empty", "push:skipped:empty"]);
		expect(h.entries()["2026-12-01:midday:push"]).toEqual({
			skipped: "empty",
			skippedAt: "2026-12-01T12:00:00.000Z",
			snapshotId: skipped.snapshotId,
		});
		// An item becomes due later the same day. The midday key is used, so nothing is sent.
		expect(statuses(await h.run("midday", lagos("14:00")))).toEqual([
			"desktop:skipped:already_skipped",
			"push:skipped:already_skipped",
		]);
		expect(h.sent).toEqual([]);
		// A midday digest that is not empty is sent.
		const full = setup();
		expect(statuses(await full.run("midday", lagos("13:00")))).toEqual(["desktop:sent", "push:sent"]);
		expect(full.sent[0]?.title).toBe("Tasks at midday · 1 Dec");
		// Morning and evening are sent also when they are empty.
		for (const [slot, time] of [
			["morning", "08:00"],
			["evening", "18:30"],
		] as const) {
			const empty = setup();
			expect(statuses(await empty.run(slot, lagos(time), {}, nothingDue))).toEqual(["desktop:sent", "push:sent"]);
		}
	});

	it("marks a late send, and records a slot that is over without a send", async () => {
		const onTime = setup();
		await onTime.run("morning", lagos("08:20"));
		expect(onTime.sent[0]?.title).toBe("Tasks this morning · 1 Dec");

		const late = setup();
		expect(statuses(await late.run("morning", lagos("08:21")))).toEqual(["desktop:sent:late", "push:sent:late"]);
		expect(late.sent.map((entry) => entry.title)).toEqual([
			"Tasks this morning · 1 Dec (late)",
			"Tasks this morning · 1 Dec (late)",
		]);
		expect(late.entries()["2026-12-01:morning:desktop"]).toMatchObject({ late: true });

		const lastMinute = setup();
		expect(statuses(await lastMinute.run("morning", lagos("12:59")))).toEqual([
			"desktop:sent:late",
			"push:sent:late",
		]);

		const over = setup();
		const result = await over.run("morning", lagos("13:00"));
		expect(statuses(result)).toEqual(["desktop:skipped:too_late", "push:skipped:too_late"]);
		expect(over.sent).toEqual([]);
		expect(over.entries()["2026-12-01:morning:desktop"]).toEqual({
			skipped: "too_late",
			skippedAt: "2026-12-01T12:00:00.000Z",
			snapshotId: result.snapshotId,
		});
		expect(statuses(await over.run("morning", lagos("13:05")))).toEqual([
			"desktop:skipped:already_skipped",
			"push:skipped:already_skipped",
		]);

		const midday = setup();
		expect(statuses(await midday.run("midday", lagos("18:29")))).toEqual(["desktop:sent:late", "push:sent:late"]);
		const middayOver = setup();
		expect(statuses(await middayOver.run("midday", lagos("18:30")))).toEqual([
			"desktop:skipped:too_late",
			"push:skipped:too_late",
		]);
		// The evening reminder can still be sent at 23:59.
		const evening = setup();
		expect(statuses(await evening.run("evening", lagos("23:59")))).toEqual(["desktop:sent:late", "push:sent:late"]);
	});

	it("sends nothing and records nothing before the scheduled time", async () => {
		const h = setup();
		expect(statuses(await h.run("morning", lagos("07:59")))).toEqual([
			"desktop:skipped:not_due",
			"push:skipped:not_due",
		]);
		expect(statuses(await h.run("evening", lagos("00:00", "2026-12-02")))).toEqual([
			"desktop:skipped:not_due",
			"push:skipped:not_due",
		]);
		expect(h.sent).toEqual([]);
		expect(readdirSync(join(h.stateFile, ".."))).toEqual([]);
		// One minute later the slot is due.
		expect(statuses(await h.run("morning", lagos("08:00")))).toEqual(["desktop:sent", "push:sent"]);
	});

	it("with force only sends: it writes no key, so the real reminder of the slot is still sent", async () => {
		const h = setup();
		const forced = await h.run("morning", lagos("07:00"), { force: true });
		expect(forced.channels).toEqual([
			{ channel: "desktop", status: "sent", late: false, recorded: false },
			{ channel: "push", status: "sent", late: false, recorded: false },
		]);
		// No state file, no lock file, nothing at all was written.
		expect(readdirSync(join(h.stateFile, ".."))).toEqual([]);
		// The real 08:00 run sends.
		expect(statuses(await h.run("morning", lagos("08:00")))).toEqual(["desktop:sent", "push:sent"]);
		expect(h.sent).toHaveLength(4);

		// A forced send after the real one sends again and leaves the state file as it is, old keys included.
		writeFileSync(
			h.stateFile,
			JSON.stringify({
				version: 1,
				entries: {
					...h.entries(),
					"2026-10-01:morning:desktop": { sentAt: "2026-10-01T07:00:00.000Z", snapshotId: "abc123" },
				},
			}),
		);
		const before = readFileSync(h.stateFile, "utf8");
		for (const [slot, time] of [
			["morning", "08:30"],
			["morning", "15:00"],
			["evening", "09:00"],
		] as const)
			expect(statuses(await h.run(slot, lagos(time), { force: true }))).toEqual(["desktop:sent", "push:sent"]);
		// An empty midday digest and a day in the future are forced too.
		await h.run("midday", lagos("13:00", "2027-01-05"), { force: true }, [
			storedTask(1, { title: "Tidy the notes" }),
		]);
		expect(h.sent).toHaveLength(12);
		expect(readFileSync(h.stateFile, "utf8")).toBe(before);
		expect(readdirSync(join(h.stateFile, ".."))).toEqual(["reminders-state.json"]);

		// A forced send does not read the state file: it works when the file is damaged, and does not repair it.
		writeFileSync(h.stateFile, "{ broken");
		h.fail.push = none("ntfy_http_401");
		expect(statuses(await h.run("morning", lagos("08:40"), { force: true }))).toEqual([
			"desktop:sent",
			"push:failed:ntfy_http_401",
		]);
		expect(readFileSync(h.stateFile, "utf8")).toBe("{ broken");
	});

	it("sends slot now each time and records nothing", async () => {
		const h = setup();
		const first = await h.run("now", lagos("03:00"));
		expect(first.channels).toEqual([
			{ channel: "desktop", status: "sent", late: false, recorded: false },
			{ channel: "push", status: "sent", late: false, recorded: false },
		]);
		expect(h.sent[0]?.title).toBe("Tasks · 1 Dec");
		await h.run("now", lagos("03:01"));
		expect(h.sent).toHaveLength(4);
		expect(existsSync(h.stateFile)).toBe(false);
		h.fail.push = none("ntfy_http_500");
		expect(statuses(await h.run("now", lagos("03:02")))).toEqual(["desktop:sent", "push:failed:ntfy_http_500"]);
	});

	it("keeps the other channel when one fails, and tries the failed one again after the gap", async () => {
		const h = setup();
		h.fail.desktop = none("desktop_exit_1");
		const first = await h.run("morning", lagos("08:00"));
		expect(first.channels).toEqual([
			{ channel: "desktop", status: "failed", code: "desktop_exit_1", attempts: 1, final: false },
			{ channel: "push", status: "sent", late: false, recorded: true },
		]);
		expect(h.entries()).toEqual({
			"2026-12-01:morning:desktop": {
				snapshotId: first.snapshotId,
				attempts: 1,
				lastAttemptAt: "2026-12-01T07:00:00.000Z",
				lastError: "desktop_exit_1",
			},
			"2026-12-01:morning:push": { sentAt: "2026-12-01T07:00:00.000Z", snapshotId: first.snapshotId },
		});
		// 30 seconds later is too soon. Nothing is tried.
		delete h.fail.desktop;
		const soon = await h.run("morning", new Date("2026-12-01T08:00:30+01:00"));
		expect(statuses(soon)).toEqual(["desktop:skipped:retry_wait", "push:skipped:already_sent"]);
		expect(h.calls).toEqual(["desktop", "push"]);
		// One minute after the attempt the channel that failed is tried, and only that one.
		expect(statuses(await h.run("morning", lagos("08:01")))).toEqual(["desktop:sent", "push:skipped:already_sent"]);
		expect(h.sent.map((entry) => entry.channel)).toEqual(["push", "desktop"]);
		// A success after a failure is a normal entry: the attempt fields are gone.
		expect(h.entries()["2026-12-01:morning:desktop"]).toEqual({
			sentAt: "2026-12-01T07:01:00.000Z",
			snapshotId: first.snapshotId,
		});
		// A channel with no sender fails and can be tried again.
		const other = setup();
		expect(statuses(await other.run("evening", lagos("18:30"), { senders: {} }))).toEqual([
			"desktop:failed:channel_not_configured",
			"push:failed:channel_not_configured",
		]);
		expect(statuses(await other.run("evening", lagos("18:31")))).toEqual(["desktop:sent", "push:sent"]);
	});

	it("records a reminder that may have arrived as unconfirmed, at once, and never sends it again", async () => {
		const h = setup();
		h.fail.push = unknown("ntfy_timed_out");
		const first = await h.run("morning", lagos("08:00"), { channels: ["push"] });
		expect(first.channels).toEqual([
			{ channel: "push", status: "unconfirmed", code: "ntfy_timed_out", recorded: true },
		]);
		expect(h.entries()["2026-12-01:morning:push"]).toEqual({
			sentAt: "2026-12-01T07:00:00.000Z",
			sent: "unconfirmed",
			snapshotId: first.snapshotId,
			lastError: "ntfy_timed_out",
		});
		// Every minute until the next slot: the answer is still lost, and nothing more is sent.
		for (let minute = 8 * 60 + 1; minute < 13 * 60; minute += 1) {
			const time = `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
			expect(statuses(await h.run("morning", lagos(time), { channels: ["push"] }))).toEqual([
				"push:skipped:already_sent",
			]);
		}
		expect(h.calls).toEqual(["push"]);
		expect(h.sent).toHaveLength(1);

		// A sender that throws can have sent first. It is unconfirmed too.
		const thrown = setup();
		const result = await thrown.run("evening", lagos("18:30"), {
			senders: {
				desktop: async () => ({ ok: true }),
				push: async () => {
					throw new Error("boom with a task title");
				},
			},
		});
		expect(statuses(result)).toEqual(["desktop:sent", "push:unconfirmed:sender_failed"]);
		expect(JSON.stringify(result) + readFileSync(thrown.stateFile, "utf8")).not.toContain("boom");
		expect(statuses(await thrown.run("evening", lagos("18:35")))).toEqual([
			"desktop:skipped:already_sent",
			"push:skipped:already_sent",
		]);
	});

	it("tries a refused send again each minute, stops after 10 attempts and records the key as failed", async () => {
		const h = setup();
		h.fail.push = none("ntfy_http_401");
		const seen: string[] = [];
		for (let second = 0; second <= 15 * 60; second += 30) {
			const at = new Date(lagos("08:00").getTime() + second * 1000);
			seen.push(...statuses(await h.run("morning", at, { channels: ["push"] })));
		}
		// One attempt each minute, never two in one minute, and 10 in all.
		expect(h.calls).toHaveLength(10);
		expect(seen.filter((entry) => entry === "push:failed:ntfy_http_401")).toHaveLength(9);
		expect(seen.filter((entry) => entry === "push:failed:ntfy_http_401:final")).toHaveLength(1);
		expect(seen.filter((entry) => entry === "push:skipped:retry_wait")).toHaveLength(9);
		expect(seen.slice(0, 4)).toEqual([
			"push:failed:ntfy_http_401",
			"push:skipped:retry_wait",
			"push:failed:ntfy_http_401",
			"push:skipped:retry_wait",
		]);
		expect(seen.at(-1)).toBe("push:skipped:gave_up");
		expect(h.entries()["2026-12-01:morning:push"]).toEqual({
			skipped: "failed",
			skippedAt: "2026-12-01T07:09:00.000Z",
			snapshotId: expect.stringMatching(/^[a-f0-9]{64}$/u),
			attempts: 10,
			lastAttemptAt: "2026-12-01T07:09:00.000Z",
			lastError: "ntfy_http_401",
		});
		// The service works again. The key is closed, so nothing is sent for it.
		delete h.fail.push;
		expect(statuses(await h.run("morning", lagos("09:00"), { channels: ["push"] }))).toEqual([
			"push:skipped:gave_up",
		]);
		expect(h.sent).toEqual([]);

		// The limit and the gap come from the options.
		const short = setup();
		short.fail.desktop = none("no_display");
		const options = { attemptsMax: 2, retryGapMs: 5 * 60 * 1000 };
		const run = (time: string) => short.run("morning", lagos(time), { channels: ["desktop"], options });
		expect(statuses(await run("08:00"))).toEqual(["desktop:failed:no_display"]);
		expect(statuses(await run("08:04"))).toEqual(["desktop:skipped:retry_wait"]);
		expect(statuses(await run("08:05"))).toEqual(["desktop:failed:no_display:final"]);
	});

	it("measures the retry gap from the last attempt to the clock at the claim, not to the instant of the digest", async () => {
		const h = setup();
		h.fail.push = none("ntfy_http_401");
		const key = "2026-12-01:morning:push";
		// The digest of this run is from 08:00. Another run recorded a refusal at 08:05.
		const refusedAt = "2026-12-01T07:05:00.000Z";
		writeFileSync(
			h.stateFile,
			JSON.stringify({
				version: 1,
				entries: {
					[key]: { snapshotId: "abc", attempts: 1, lastAttemptAt: refusedAt, lastError: "ntfy_http_401" },
				},
			}),
		);
		const run = (now: string) => h.run("morning", lagos("08:00"), { channels: ["push"], now: () => new Date(now) });
		// Ten seconds after that refusal the gap of one minute has not passed.
		expect(statuses(await run("2026-12-01T07:05:10.000Z"))).toEqual(["push:skipped:retry_wait"]);
		expect(h.calls).toEqual([]);
		expect(h.entries()[key]).toMatchObject({ attempts: 1, lastAttemptAt: refusedAt });
		// After the full gap the key is tried again, and the attempt has the time of its claim.
		expect(statuses(await run("2026-12-01T07:06:00.000Z"))).toEqual(["push:failed:ntfy_http_401"]);
		expect(h.entries()[key]).toMatchObject({ attempts: 2, lastAttemptAt: "2026-12-01T07:06:00.000Z" });
	});

	it("records a normal entry when a send succeeds after refused attempts", async () => {
		const h = setup();
		h.fail.push = none("ntfy_http_401");
		await h.run("morning", lagos("08:00"), { channels: ["push"] });
		await h.run("morning", lagos("08:01"), { channels: ["push"] });
		expect(h.entries()["2026-12-01:morning:push"]).toMatchObject({ attempts: 2, lastError: "ntfy_http_401" });
		delete h.fail.push;
		const result = await h.run("morning", lagos("08:02"), { channels: ["push"] });
		expect(result.channels).toEqual([{ channel: "push", status: "sent", late: false, recorded: true }]);
		expect(h.entries()["2026-12-01:morning:push"]).toEqual({
			sentAt: "2026-12-01T07:02:00.000Z",
			snapshotId: result.snapshotId,
		});
		expect(h.sent).toHaveLength(1);
	});

	it("records a slot that ends after a refused attempt as failed, not as too late", async () => {
		const h = setup();
		h.fail.desktop = none("no_display");
		await h.run("morning", lagos("08:00"), { channels: ["desktop"] });
		const over = await h.run("morning", lagos("13:00"), { channels: ["desktop"] });
		expect(over.channels).toEqual([
			{ channel: "desktop", status: "failed", code: "no_display", attempts: 1, final: true },
		]);
		expect(h.entries()["2026-12-01:morning:desktop"]).toMatchObject({
			skipped: "failed",
			attempts: 1,
			lastError: "no_display",
		});
		expect(h.calls).toEqual(["desktop"]);
	});

	it("keeps 14 days of keys and drops older ones", async () => {
		const h = setup();
		const day = (n: number) => `2026-11-${String(n).padStart(2, "0")}`;
		for (let n = 10; n <= 30; n += 1) await h.run("morning", lagos("08:00", day(n)), { channels: ["desktop"] });
		await h.run("morning", lagos("08:00"), { channels: ["desktop"] });
		const days = Object.keys(h.entries()).map((key) => key.slice(0, 10));
		// 1 December and the 13 days before it.
		expect(days).toHaveLength(14);
		expect(days[0]).toBe("2026-11-18");
		expect(days.at(-1)).toBe("2026-12-01");
		expect(recentReminderEntries(readReminderState(h.stateFile), "2026-12-01", 3).map((entry) => entry.day)).toEqual([
			"2026-11-29",
			"2026-11-30",
			"2026-12-01",
		]);
	});

	it("writes the state file with mode 0600, through a temporary file, and leaves no other file", async () => {
		const h = setup();
		await h.run("morning", lagos("08:00"));
		expect(statSync(h.stateFile).mode & 0o777).toBe(0o600);
		expect(readdirSync(join(h.stateFile, ".."))).toEqual(["reminders-state.json"]);
		const text = readFileSync(h.stateFile, "utf8");
		expect(JSON.parse(text)).toMatchObject({ version: 1 });
		expect(text.endsWith("\n")).toBe(true);
		// The file is replaced by a rename: the inode changes and the old content is never cut short.
		// A second name keeps the old inode in use, so the file system cannot give its number to the new file.
		const kept = join(mkdtempSync(join(tmpdir(), "harnessy-reminders-kept-")), "before.json");
		linkSync(h.stateFile, kept);
		const before = statSync(h.stateFile).ino;
		await h.run("midday", lagos("13:00"));
		expect(statSync(h.stateFile).ino).not.toBe(before);
		expect(readFileSync(kept, "utf8")).toBe(text);
		expect(Object.keys(h.entries())).toHaveLength(4);
	});

	it("never writes task text to the state file or to the result", async () => {
		const h = setup();
		const results = [await h.run("morning", lagos("08:00")), await h.run("midday", lagos("13:00"))];
		h.fail.desktop = none("desktop_exit_1");
		h.fail.push = unknown("ntfy_http_503");
		results.push(await h.run("evening", lagos("18:30")));
		const text = readFileSync(h.stateFile, "utf8") + JSON.stringify(results);
		for (const word of ["invoice", "board", "venue", "bank", "SOW", "Tjaart", "overdue", "Tasks"])
			expect(text).not.toContain(word);
		const allowed = ["sentAt", "sent", "snapshotId", "late", "attempts", "lastAttemptAt", "lastError"];
		for (const entry of Object.values(h.entries()))
			expect(Object.keys(entry).filter((key) => !allowed.includes(key))).toEqual([]);
		// A state file cannot carry a field that is not known, or a failure code that is free text.
		writeFileSync(
			h.stateFile,
			JSON.stringify({
				version: 1,
				entries: { "2026-12-01:morning:push": { snapshotId: "abc", attempts: 1, lastError: "Pay the invoice" } },
			}),
		);
		expect(() => readReminderState(h.stateFile)).toThrow("reminders_state_invalid");
	});

	it("sends nothing when the state file cannot be trusted or written", async () => {
		for (const content of [
			"{ not json",
			'{"version":2,"entries":{}}',
			'{"version":1,"entries":{"bad key":{}}}',
			'{"version":1,"entries":{"2026-12-01:morning:push":{"snapshotId":"abc"}}}',
			"[]",
		]) {
			const h = setup();
			writeFileSync(h.stateFile, content);
			expect(statuses(await h.run("morning", lagos("08:00")))).toEqual([
				"desktop:failed:state_unreadable",
				"push:failed:state_unreadable",
			]);
			expect(h.sent).toEqual([]);
			expect(readFileSync(h.stateFile, "utf8")).toBe(content);
			expect(() => readReminderState(h.stateFile)).toThrow("reminders_state_invalid");
		}
		// The directory of the state file is a file, so nothing can be written there. No reminder leaves.
		const blocked = setup();
		const inside = join(blocked.stateFile, "..", "tasks.json", "reminders-state.json");
		writeFileSync(join(blocked.stateFile, "..", "tasks.json"), "{}");
		expect(statuses(await blocked.run("morning", lagos("08:00"), { stateFile: inside }))).toEqual([
			"desktop:failed:state_unwritable",
			"push:failed:state_unwritable",
		]);
		expect(blocked.sent).toEqual([]);
	});

	it("carries the extra digest lines into the push body and the desktop body", async () => {
		const h = setup();
		await h.run("morning", lagos("08:00"), {
			digest: { notices: ["Needs a look: 2 refused changes."], checks: ["2 refused changes"] },
		});
		expect(h.sent[0]?.body.split("\n").at(-1)).toBe("Check: 2 refused changes");
		expect(h.sent[0]?.body.split("\n")).toHaveLength(5);
		expect(h.sent[1]?.body.split("\n").at(-1)).toBe("Check: 2 refused changes");
	});
});

describe("sendDigest with two processes", () => {
	const lockOf = (stateFile: string) => `${stateFile}.lock`;
	const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

	it("waits for the state lock, and sends when the other process lets go", async () => {
		const h = setup();
		writeFileSync(lockOf(h.stateFile), `other-process ${Date.now()}\n`);
		setTimeout(() => rmSync(lockOf(h.stateFile)), 350);
		const started = Date.now();
		expect(statuses(await h.run("morning", lagos("08:00")))).toEqual(["desktop:sent", "push:sent"]);
		expect(Date.now() - started).toBeGreaterThanOrEqual(300);
		expect(existsSync(lockOf(h.stateFile))).toBe(false);
	});

	it("gives state_busy only after the wait, sends nothing, and leaves the lock of the other process", async () => {
		const h = setup();
		const content = `other-process ${Date.now()}\n`;
		writeFileSync(lockOf(h.stateFile), content);
		const started = Date.now();
		const result = await h.run("morning", lagos("08:00"), { options: { lockWaitMs: 400 } });
		expect(statuses(result)).toEqual(["desktop:failed:state_busy", "push:failed:state_busy"]);
		expect(Date.now() - started).toBeGreaterThanOrEqual(400);
		expect(h.sent).toEqual([]);
		expect(readFileSync(lockOf(h.stateFile), "utf8")).toBe(content);
		expect(REMINDER_DEFAULTS.lockWaitMs).toBe(15_000);
	});

	it("takes over a lock that is stale, or that has a time in the future, and never one that is fresh", async () => {
		for (const stamp of [Date.now() - 3 * 60 * 1000, Date.now() + 2 * 60 * 1000]) {
			const h = setup();
			writeFileSync(lockOf(h.stateFile), `dead-process ${stamp}\n`);
			expect(statuses(await h.run("morning", lagos("08:00")))).toEqual(["desktop:sent", "push:sent"]);
			// The stale lock was moved aside and removed. Only the state file is left.
			expect(readdirSync(join(h.stateFile, ".."))).toEqual(["reminders-state.json"]);
		}
		// 30 seconds in the future is an ordinary clock difference. The lock stays.
		const h = setup();
		writeFileSync(lockOf(h.stateFile), `other-process ${Date.now() + 30 * 1000}\n`);
		expect(statuses(await h.run("morning", lagos("08:00"), { options: { lockWaitMs: 200 } }))).toEqual([
			"desktop:failed:state_busy",
			"push:failed:state_busy",
		]);
	});

	it("stops after the wait when a stale lock cannot be moved, and does not block the process", async () => {
		const h = setup();
		const content = `dead-process ${Date.now() - 3 * 60 * 1000}\n`;
		writeFileSync(lockOf(h.stateFile), content);
		// The name for the stale lock is a directory that is not empty, so the rename fails each time.
		const aside = `${lockOf(h.stateFile)}.stale.dead-process`;
		mkdirSync(aside);
		writeFileSync(join(aside, "kept"), "");
		let ticks = 0;
		const timer = setInterval(() => {
			ticks += 1;
		}, 20);
		const started = Date.now();
		const result = await h.run("morning", lagos("08:00"), { options: { lockWaitMs: 300 } });
		clearInterval(timer);
		expect(statuses(result)).toEqual(["desktop:failed:state_unwritable", "push:failed:state_unwritable"]);
		expect(Date.now() - started).toBeGreaterThanOrEqual(300);
		// Other work of the process ran during the wait.
		expect(ticks).toBeGreaterThanOrEqual(3);
		expect(h.sent).toEqual([]);
		expect(readFileSync(lockOf(h.stateFile), "utf8")).toBe(content);
		expect(existsSync(h.stateFile)).toBe(false);
	});

	it("does not move the fresh lock of a process that recovered the same stale lock", async () => {
		const stale = `dead-process ${Date.now() - 3 * 60 * 1000}\n`;
		// Another process saw the same stale lock. It obeys the rule: it removes the lock only when no
		// recovery lock is there. Then it takes the lock. It acts after read number `turn` of this process.
		const race = async (turn: number) => {
			const h = setup();
			const lock = lockOf(h.stateFile);
			writeFileSync(lock, stale);
			const fresh = `other-process ${Date.now()}\n`;
			let reads = 0;
			let replaced = false;
			fsHook.afterRead = (path) => {
				if (path !== lock) return;
				reads += 1;
				if (reads !== turn) return;
				if (readdirSync(join(lock, "..")).some((name) => name.includes(".lock.recover."))) return;
				rmSync(lock);
				writeFileSync(lock, fresh);
				replaced = true;
			};
			const result = await h.run("morning", lagos("08:00"), { options: { lockWaitMs: 300 } }).finally(() => {
				fsHook.afterRead = undefined;
			});
			return { h, lock, fresh, replaced, result };
		};
		// The other process is first: this process reads the lock again under its recovery lock and moves nothing.
		const late = await race(1);
		expect(late.replaced).toBe(true);
		expect(statuses(late.result)).toEqual(["desktop:failed:state_busy", "push:failed:state_busy"]);
		expect(readFileSync(late.lock, "utf8")).toBe(late.fresh);
		expect(late.h.sent).toEqual([]);
		expect(readdirSync(join(late.lock, ".."))).toEqual(["reminders-state.json.lock"]);
		// This process read the stale lock a second time. Only its recovery lock keeps the other process out
		// from that moment. Without it, the rename would move the fresh lock and both would send.
		const early = await race(2);
		expect(early.replaced).toBe(false);
		expect(statuses(early.result)).toEqual(["desktop:sent", "push:sent"]);
		expect(readdirSync(join(early.lock, ".."))).toEqual(["reminders-state.json"]);
	});

	it("waits for a recovery lock of another process, and takes over one that is older than 2 minutes", async () => {
		const stale = `dead-process ${Date.now() - 3 * 60 * 1000}\n`;
		// Another process recovers the stale lock now.
		const busy = setup();
		const recovery = `${lockOf(busy.stateFile)}.recover.dead-process.another-call`;
		writeFileSync(lockOf(busy.stateFile), stale);
		writeFileSync(recovery, "");
		let ticks = 0;
		const timer = setInterval(() => {
			ticks += 1;
		}, 20);
		const waited = await busy.run("morning", lagos("08:00"), { options: { lockWaitMs: 300 } });
		clearInterval(timer);
		expect(statuses(waited)).toEqual(["desktop:failed:state_busy", "push:failed:state_busy"]);
		// The wait is a sleep: other work of the process ran. One callback shows it. A wait that does not
		// yield gives none, and a slow runner cannot give fewer than one.
		expect(ticks).toBeGreaterThanOrEqual(1);
		expect(busy.sent).toEqual([]);
		expect(readFileSync(lockOf(busy.stateFile), "utf8")).toBe(stale);
		expect(existsSync(recovery)).toBe(true);
		// That process died during the recovery. Its recovery lock is old now and does not block for ever.
		const old = new Date(Date.now() - 3 * 60 * 1000);
		utimesSync(recovery, old, old);
		expect(statuses(await busy.run("morning", lagos("08:00")))).toEqual(["desktop:sent", "push:sent"]);
		expect(readdirSync(join(busy.stateFile, ".."))).toEqual(["reminders-state.json"]);
	});

	it("does not hold the lock during the send, and removes only its own lock", async () => {
		const h = setup();
		const during: boolean[] = [];
		const foreign = `another-process ${Date.now()}\n`;
		const result = await h.run("morning", lagos("08:00"), {
			channels: ["desktop"],
			options: { lockWaitMs: 300 },
			senders: {
				desktop: async () => {
					during.push(existsSync(lockOf(h.stateFile)));
					// The mark of this send is in the state file while the send runs.
					expect(h.entries()["2026-12-01:morning:desktop"]).toMatchObject({
						inFlight: "2026-12-01T07:00:00.000Z",
					});
					// Another process takes the lock and keeps it.
					writeFileSync(lockOf(h.stateFile), foreign);
					return { ok: true };
				},
			},
		});
		expect(during).toEqual([false]);
		// The outcome could not be recorded, and the lock of the other process is still there.
		expect(result.channels).toEqual([{ channel: "desktop", status: "sent", late: false, recorded: false }]);
		expect(readFileSync(lockOf(h.stateFile), "utf8")).toBe(foreign);
		rmSync(lockOf(h.stateFile));
		// The mark is still there. For 2 minutes a run reports a send in progress. After that the key is unconfirmed.
		expect(statuses(await h.run("morning", lagos("08:01"), { channels: ["desktop"] }))).toEqual([
			"desktop:skipped:in_progress",
		]);
		const later = await h.run("morning", lagos("08:03"), { channels: ["desktop"] });
		expect(later.channels).toEqual([
			{ channel: "desktop", status: "unconfirmed", code: "interrupted", recorded: true },
		]);
		expect(h.entries()["2026-12-01:morning:desktop"]).toEqual({
			sentAt: "2026-12-01T07:00:00.000Z",
			sent: "unconfirmed",
			snapshotId: result.snapshotId,
			lastError: "interrupted",
			attempt: expect.any(String),
		});
		expect(statuses(await h.run("morning", lagos("08:04"), { channels: ["desktop"] }))).toEqual([
			"desktop:skipped:already_sent",
		]);
		expect(h.calls).toEqual([]);
	});

	it("sends one reminder when two calls for the same key overlap", async () => {
		const h = setup();
		let release = () => {};
		let sends = 0;
		const slow = async () => {
			sends += 1;
			await new Promise<void>((done) => {
				release = done;
			});
			return { ok: true as const };
		};
		const first = h.run("morning", lagos("08:00"), { channels: ["desktop"], senders: { desktop: slow } });
		await wait(60);
		// The second process starts while the first one sends. It does not wait for the send.
		const started = Date.now();
		const second = await h.run("morning", lagos("08:00"), { channels: ["desktop"], senders: { desktop: slow } });
		expect(statuses(second)).toEqual(["desktop:skipped:in_progress"]);
		expect(Date.now() - started).toBeLessThan(1000);
		release();
		expect(statuses(await first)).toEqual(["desktop:sent"]);
		expect(sends).toBe(1);
		expect(h.entries()["2026-12-01:morning:desktop"]).toEqual({
			sentAt: "2026-12-01T07:00:00.000Z",
			snapshotId: second.snapshotId,
		});
	});

	it("sends both reminders when two calls for different keys overlap, and records both", async () => {
		// The Mac wakes at 14:00 after it slept through two slots. launchd starts the two jobs together.
		const h = setup();
		const releases: Array<() => void> = [];
		const titles: string[] = [];
		const slow = async (message: ReminderMessage) => {
			titles.push(message.title);
			await new Promise<void>((done) => {
				releases.push(done);
			});
			return { ok: true as const };
		};
		const morning = h.run("morning", lagos("14:00"), { channels: ["desktop"], senders: { desktop: slow } });
		const midday = h.run("midday", lagos("14:00"), { channels: ["desktop"], senders: { desktop: slow } });
		await wait(400);
		for (const release of releases) release();
		// The morning slot is over. The midday reminder is not lost, and no job fails.
		expect(statuses(await morning)).toEqual(["desktop:skipped:too_late"]);
		expect(statuses(await midday)).toEqual(["desktop:sent:late"]);
		expect(titles).toEqual(["Tasks at midday · 1 Dec (late)"]);

		// Two channels of one slot, each from its own call, at the same time.
		const two = setup();
		const pending: Array<() => void> = [];
		const hold = async () => {
			await new Promise<void>((done) => {
				pending.push(done);
			});
			return { ok: true as const };
		};
		const desktop = two.run("evening", lagos("18:30"), { channels: ["desktop"], senders: { desktop: hold } });
		const push = two.run("evening", lagos("18:30"), { channels: ["push"], senders: { push: hold } });
		await wait(400);
		expect(pending).toHaveLength(2);
		for (const release of pending) release();
		expect([...statuses(await desktop), ...statuses(await push)]).toEqual(["desktop:sent", "push:sent"]);
		expect(Object.keys(two.entries())).toEqual(["2026-12-01:evening:desktop", "2026-12-01:evening:push"]);
		expect(Object.values(two.entries()).every((entry) => entry.inFlight === undefined)).toBe(true);
	});
});

describe("sendDigest from a scheduled job", () => {
	// An instant from a wall-clock time in a zone that is `offset` minutes east of UTC.
	const local = (day: string, time: string, offset: number) =>
		new Date(Date.parse(`${day}T${time}:00Z`) - offset * 60_000);
	const zones: ReadonlyArray<readonly [name: string, offset: number]> = [
		["New York", -300],
		["Dubai", 240],
		["Lagos", 60],
	];
	const scheduled = (h: ReturnType<typeof setup>, offset: number) => (slot: ReminderSlot, day: string, time: string) =>
		h.run(slot, local(day, time, offset), { channels: ["desktop"], scheduled: true, localOffsetMinutes: offset });

	it("uses the clock of the machine: the local minute of the day and the local calendar day", () => {
		expect(minuteOfDayAtOffset(new Date("2026-12-01T23:30:59Z"), -300)).toBe(18 * 60 + 30);
		expect(minuteOfDayAtOffset(new Date("2026-12-01T04:00:00Z"), 240)).toBe(8 * 60);
		expect(calendarDayAtOffset(lagos("00:30"), 60)).toBe("2026-12-01");
		expect(calendarDayAtOffset(lagos("00:30"), -300)).toBe("2026-11-30");
		expect(reminderTimingAtMinute("morning", 8 * 60 + 21)).toBe("late");
		expect(reminderTimingAtMinute("midday", 18 * 60 + 30)).toBe("too_late");
	});

	it("in each zone sends the three slots at their local times, on time, under the local day", async () => {
		for (const [name, offset] of zones) {
			const h = setup();
			const run = scheduled(h, offset);
			const results = [
				await run("morning", "2026-12-01", "08:00"),
				await run("midday", "2026-12-01", "13:00"),
				await run("evening", "2026-12-01", "18:30"),
			];
			expect([name, ...results.flatMap(statuses)]).toEqual([name, "desktop:sent", "desktop:sent", "desktop:sent"]);
			expect(results.map((result) => result.day)).toEqual(["2026-12-01", "2026-12-01", "2026-12-01"]);
			expect(Object.keys(h.entries())).toEqual([
				"2026-12-01:evening:desktop",
				"2026-12-01:midday:desktop",
				"2026-12-01:morning:desktop",
			]);
			expect(h.sent.every((entry) => !entry.title.includes("(late)"))).toBe(true);
			// A second start of a job sends nothing.
			expect(statuses(await run("evening", "2026-12-01", "18:31"))).toEqual(["desktop:skipped:already_sent"]);
		}
	});

	it("does not send a missed evening job that runs at 07:00 the next morning, and that day keeps its three reminders", async () => {
		for (const [name, offset] of zones) {
			const h = setup();
			const run = scheduled(h, offset);
			// The lid was closed before 18:30 on 1 December. It opens at 07:00 on 2 December, and launchd runs the evening job.
			const missed = await run("evening", "2026-12-02", "07:00");
			expect([name, ...statuses(missed)]).toEqual([name, "desktop:skipped:not_due"]);
			expect(h.sent).toEqual([]);
			// Nothing was recorded: no state file and no key for 2 December.
			expect(existsSync(h.stateFile)).toBe(false);
			expect([
				...statuses(await run("morning", "2026-12-02", "08:00")),
				...statuses(await run("midday", "2026-12-02", "13:00")),
				...statuses(await run("evening", "2026-12-02", "18:30")),
			]).toEqual(["desktop:sent", "desktop:sent", "desktop:sent"]);
			expect(Object.keys(h.entries())).toEqual([
				"2026-12-02:evening:desktop",
				"2026-12-02:midday:desktop",
				"2026-12-02:morning:desktop",
			]);
			expect(h.sent.map((entry) => entry.title.includes("(late)"))).toEqual([false, false, false]);
		}
	});

	it("after a wake at 14:00 local, in each zone, the morning reminder is too late and the midday one is sent late", async () => {
		for (const [name, offset] of zones) {
			// launchd can start the two missed jobs in either order.
			for (const order of [
				["morning", "midday"],
				["midday", "morning"],
			] as const) {
				const h = setup();
				const run = scheduled(h, offset);
				const seen: Record<string, string[]> = {};
				for (const slot of order) seen[slot] = statuses(await run(slot, "2026-12-01", "14:00"));
				expect([name, order[0], seen.morning, seen.midday]).toEqual([
					name,
					order[0],
					["desktop:skipped:too_late"],
					["desktop:sent:late"],
				]);
				expect(h.sent).toHaveLength(1);
				expect(h.sent[0]?.title).toContain("(late)");
				// The evening reminder of that day is still sent at its time.
				expect(statuses(await run("evening", "2026-12-01", "18:30"))).toEqual(["desktop:sent"]);
			}
		}
	});

	it("without the scheduled mark, uses the Lagos clock also on a machine in another zone", async () => {
		const h = setup();
		// 08:00 in Dubai is 05:00 in Lagos.
		expect(
			statuses(
				await h.run("morning", local("2026-12-01", "08:00", 240), {
					channels: ["desktop"],
					localOffsetMinutes: 240,
				}),
			),
		).toEqual(["desktop:skipped:not_due"]);
	});
});

describe("a send in progress", () => {
	const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

	it("is judged by the clock at the moment of the lock, in both directions", async () => {
		const h = setup();
		const mark = (inFlight: string) =>
			writeFileSync(
				h.stateFile,
				JSON.stringify({ version: 1, entries: { "2026-12-01:morning:desktop": { snapshotId: "abc", inFlight } } }),
			);
		// The instant of the digest is 08:00. The sync took 10 minutes, and another run marked the key at 08:09:30.
		mark("2026-12-01T07:09:30.000Z");
		const run = (now: string) =>
			h.run("morning", lagos("08:00"), { channels: ["desktop"], now: () => new Date(now) });
		expect(statuses(await run("2026-12-01T07:10:00.000Z"))).toEqual(["desktop:skipped:in_progress"]);
		// A mark that is a little in the future (another clock) is a send in progress too.
		expect(statuses(await run("2026-12-01T07:08:00.000Z"))).toEqual(["desktop:skipped:in_progress"]);
		expect(h.calls).toEqual([]);
		// Without the clock the old instant would call this mark stale and close the key as unconfirmed.
		expect(h.entries()["2026-12-01:morning:desktop"]).toEqual({
			snapshotId: "abc",
			inFlight: "2026-12-01T07:09:30.000Z",
		});
		// More than 2 minutes after the mark: no outcome came, so the key is unconfirmed.
		expect(statuses(await run("2026-12-01T07:12:00.000Z"))).toEqual(["desktop:unconfirmed:interrupted"]);
		// The mark of a new send has the time of the lock, not the instant of the digest.
		const fresh = setup();
		await fresh.run("morning", lagos("08:00"), {
			channels: ["desktop"],
			now: () => new Date("2026-12-01T07:10:00.000Z"),
			senders: {
				desktop: async () => {
					expect(fresh.entries()["2026-12-01:morning:desktop"]?.inFlight).toBe("2026-12-01T07:10:00.000Z");
					return { ok: true };
				},
			},
		});
		expect(fresh.entries()["2026-12-01:morning:desktop"]).toMatchObject({ sentAt: "2026-12-01T07:00:00.000Z" });
	});

	it("reports a refused send as failed when the result cannot be recorded, and never sends the key again", async () => {
		const h = setup();
		h.fail.desktop = none("no_display");
		const first = await h.run("morning", lagos("08:00"), { channels: ["desktop"] });
		expect(statuses(first)).toEqual(["desktop:failed:no_display"]);
		// The second try is refused too, and another process holds the lock when the result must be recorded.
		const lock = `${h.stateFile}.lock`;
		const blocked = await h.run("morning", lagos("08:01"), {
			channels: ["desktop"],
			options: { lockWaitMs: 150 },
			senders: {
				desktop: async () => {
					writeFileSync(lock, `another-process ${Date.now()}\n`);
					return none("no_display");
				},
			},
		});
		// The result says that the state was busy. It is a failure, not an unconfirmed send.
		expect(blocked.channels).toEqual([{ channel: "desktop", status: "failed", code: "state_busy" }]);
		rmSync(lock);
		expect(h.entries()["2026-12-01:morning:desktop"]).toMatchObject({
			attempts: 1,
			lastError: "no_display",
			inFlight: "2026-12-01T07:01:00.000Z",
		});
		// The mark is old now. The state does not show that this try was refused, so the key is closed as unconfirmed.
		delete h.fail.desktop;
		const later = await h.run("morning", lagos("08:05"), { channels: ["desktop"] });
		expect(statuses(later)).toEqual(["desktop:unconfirmed:interrupted"]);
		expect(h.sent).toEqual([]);
	});

	it("records a refused send on a second try when the state file could not be read or written for a moment", async () => {
		const h = setup();
		const lock = `${h.stateFile}.lock`;
		let locked: boolean | undefined;
		const refused = await h.run("morning", lagos("08:00"), {
			channels: ["desktop"],
			senders: {
				desktop: async () => {
					// For a moment a directory is in the place of the state file. The lock can be taken, the state cannot be used.
					const text = readFileSync(h.stateFile, "utf8");
					rmSync(h.stateFile);
					mkdirSync(h.stateFile);
					writeFileSync(join(h.stateFile, "kept"), "");
					setTimeout(() => {
						locked = existsSync(lock);
						rmSync(h.stateFile, { recursive: true });
						writeFileSync(h.stateFile, text);
					}, 30);
					return none("no_display");
				},
			},
		});
		// The first try to record failed with the lock held, and let the lock go.
		expect(locked).toBe(false);
		expect(refused.channels).toEqual([
			{ channel: "desktop", status: "failed", code: "no_display", attempts: 1, final: false },
		]);
		// The refusal is on record and the mark is gone, so the next run sends the reminder.
		expect(h.entries()["2026-12-01:morning:desktop"]).toEqual({
			snapshotId: refused.snapshotId,
			attempts: 1,
			lastAttemptAt: "2026-12-01T07:00:00.000Z",
			lastError: "no_display",
		});
		expect(statuses(await h.run("morning", lagos("08:02"), { channels: ["desktop"] }))).toEqual(["desktop:sent"]);
		expect(h.sent.map((message) => message.channel)).toEqual(["desktop"]);
	});

	it("stops after 3 tries to record a refused send, and keeps the mark", async () => {
		const h = setup();
		let text = "";
		const started = Date.now();
		const refused = await h.run("morning", lagos("08:00"), {
			channels: ["desktop"],
			senders: {
				desktop: async () => {
					text = readFileSync(h.stateFile, "utf8");
					rmSync(h.stateFile);
					mkdirSync(h.stateFile);
					writeFileSync(join(h.stateFile, "kept"), "");
					return none("no_display");
				},
			},
		});
		// Three tries, with a wait of 100 ms before the second and the third.
		const elapsed = Date.now() - started;
		expect(elapsed).toBeGreaterThanOrEqual(190);
		expect(elapsed).toBeLessThan(2000);
		expect(refused.channels).toEqual([{ channel: "desktop", status: "failed", code: "state_busy" }]);
		expect(existsSync(`${h.stateFile}.lock`)).toBe(false);
		rmSync(h.stateFile, { recursive: true });
		writeFileSync(h.stateFile, text);
		// The mark was not cleared: the state does not show the refusal, so the key is never sent again.
		expect(h.entries()["2026-12-01:morning:desktop"]).toMatchObject({ inFlight: "2026-12-01T07:00:00.000Z" });
		expect(statuses(await h.run("morning", lagos("08:05"), { channels: ["desktop"] }))).toEqual([
			"desktop:unconfirmed:interrupted",
		]);
		expect(h.sent).toEqual([]);
	});

	it("does not send again after a retry that was delivered and whose result was not recorded", async () => {
		const h = setup();
		h.fail.desktop = none("no_display");
		expect(statuses(await h.run("morning", lagos("08:00"), { channels: ["desktop"] }))).toEqual([
			"desktop:failed:no_display",
		]);
		// The retry is delivered, and another process holds the lock when the result must be recorded.
		const lock = `${h.stateFile}.lock`;
		let delivered = 0;
		const retry = await h.run("morning", lagos("08:01"), {
			channels: ["desktop"],
			options: { lockWaitMs: 150 },
			senders: {
				desktop: async () => {
					delivered += 1;
					writeFileSync(lock, `another-process ${Date.now()}\n`);
					return { ok: true };
				},
			},
		});
		expect(retry.channels).toEqual([{ channel: "desktop", status: "sent", late: false, recorded: false }]);
		rmSync(lock);
		// The entry has the earlier refusal and the mark of the retry.
		expect(h.entries()["2026-12-01:morning:desktop"]).toMatchObject({
			attempts: 1,
			inFlight: "2026-12-01T07:01:00.000Z",
		});
		// The mark is old now. The earlier refusal does not show that the retry was refused: nothing is sent.
		delete h.fail.desktop;
		const later = await h.run("morning", lagos("08:05"), { channels: ["desktop"] });
		expect(later.channels).toEqual([
			{ channel: "desktop", status: "unconfirmed", code: "interrupted", recorded: true },
		]);
		expect(h.entries()["2026-12-01:morning:desktop"]).toMatchObject({
			sentAt: "2026-12-01T07:01:00.000Z",
			sent: "unconfirmed",
			lastError: "interrupted",
			attempts: 1,
		});
		expect(statuses(await h.run("morning", lagos("08:10"), { channels: ["desktop"] }))).toEqual([
			"desktop:skipped:already_sent",
		]);
		expect(delivered).toBe(1);
		expect(h.sent).toEqual([]);
	});

	it("marks a key only when its own sender starts, and records each outcome at once", async () => {
		const h = setup();
		let release = () => {};
		const slow = () =>
			new Promise<Outcome>((done) => {
				release = () => done({ ok: true });
			});
		let pushes = 0;
		const push = async (): Promise<Outcome> => {
			pushes += 1;
			return { ok: true };
		};
		const both = h.run("morning", lagos("08:00"), { senders: { desktop: slow, push } });
		await wait(60);
		// The desktop send is not done. The push send did not start, so the push key has no mark.
		expect(Object.keys(h.entries())).toEqual(["2026-12-01:morning:desktop"]);
		// 3 minutes later the desktop send is still not done. A call for push only sends the push reminder.
		expect(statuses(await h.run("morning", lagos("08:03"), { channels: ["push"], senders: { push } }))).toEqual([
			"push:sent",
		]);
		release();
		expect(statuses(await both)).toEqual(["desktop:sent", "push:skipped:already_sent"]);
		expect(pushes).toBe(1);
		expect(h.entries()["2026-12-01:morning:push"]).toMatchObject({ sentAt: "2026-12-01T07:03:00.000Z" });
		expect(h.entries()["2026-12-01:morning:push"]?.sent).toBeUndefined();

		// The outcome of the first channel is on record while the sender of the second one runs.
		const two = setup();
		const second = two.run("morning", lagos("08:00"), { senders: { desktop: push, push: slow } });
		await wait(60);
		expect(two.entries()["2026-12-01:morning:desktop"]).toEqual({
			sentAt: "2026-12-01T07:00:00.000Z",
			snapshotId: expect.any(String),
		});
		expect(two.entries()["2026-12-01:morning:push"]).toMatchObject({ inFlight: "2026-12-01T07:00:00.000Z" });
		release();
		expect(statuses(await second)).toEqual(["desktop:sent", "push:sent"]);
	});

	it("replaces the unconfirmed that another call made from its old mark when the send returns", async () => {
		const key = "2026-12-01:morning:desktop";
		const start = () => {
			const h = setup();
			let answer: (outcome: Outcome) => void = () => {};
			const slow = () =>
				new Promise<Outcome>((done) => {
					answer = done;
				});
			const first = h.run("morning", lagos("08:00"), { channels: ["desktop"], senders: { desktop: slow } });
			return { h, first, answer: (outcome: Outcome) => answer(outcome) };
		};
		// The sender is still not done after 3 minutes. Another call closes the mark as unconfirmed.
		const refused = start();
		await wait(60);
		const mark = refused.h.entries()[key];
		expect(mark?.attempt).toEqual(expect.any(String));
		expect(statuses(await refused.h.run("morning", lagos("08:03"), { channels: ["desktop"] }))).toEqual([
			"desktop:unconfirmed:interrupted",
		]);
		expect(refused.h.entries()[key]).toMatchObject({ sent: "unconfirmed", attempt: mark?.attempt });
		// The sender then says that nothing was delivered. The key can be tried again.
		refused.answer(none("no_display"));
		const result = await refused.first;
		expect(result.channels).toEqual([
			{ channel: "desktop", status: "failed", code: "no_display", attempts: 1, final: false },
		]);
		expect(refused.h.entries()[key]).toEqual({
			snapshotId: result.snapshotId,
			attempts: 1,
			lastAttemptAt: "2026-12-01T07:00:00.000Z",
			lastError: "no_display",
		});
		expect(statuses(await refused.h.run("morning", lagos("08:05"), { channels: ["desktop"] }))).toEqual([
			"desktop:sent",
		]);
		expect(refused.h.calls).toEqual(["desktop"]);

		// A sender that delivered records that. The key is never sent again.
		const delivered = start();
		await wait(60);
		await delivered.h.run("morning", lagos("08:03"), { channels: ["desktop"] });
		delivered.answer({ ok: true });
		expect(statuses(await delivered.first)).toEqual(["desktop:sent"]);
		expect(delivered.h.entries()[key]).toEqual({
			sentAt: "2026-12-01T07:00:00.000Z",
			snapshotId: expect.any(String),
		});
		expect(statuses(await delivered.h.run("morning", lagos("08:05"), { channels: ["desktop"] }))).toEqual([
			"desktop:skipped:already_sent",
		]);
		expect(delivered.h.calls).toEqual([]);

		// A late refusal changes no entry that is not of its own send: a delivery on record, the outcome
		// of another send, or an outcome from an older version, which has no ID of a send.
		const unconfirmed = { sentAt: "2026-12-01T07:02:00.000Z", sent: "unconfirmed", snapshotId: "abc" };
		for (const entry of [
			{ sentAt: "2026-12-01T07:02:00.000Z", snapshotId: "abc" },
			{ ...unconfirmed, lastError: "interrupted", attempt: "another-send" },
			{ ...unconfirmed, lastError: "interrupted" },
		]) {
			const other = start();
			await wait(60);
			writeFileSync(other.h.stateFile, JSON.stringify({ version: 1, entries: { [key]: entry } }));
			other.answer(none("no_display"));
			expect((await other.first).channels).toEqual([{ channel: "desktop", status: "failed", code: "no_display" }]);
			expect(other.h.entries()[key]).toEqual(entry);
			expect(statuses(await other.h.run("morning", lagos("08:05"), { channels: ["desktop"] }))).toEqual([
				"desktop:skipped:already_sent",
			]);
			expect(other.h.calls).toEqual([]);
		}
	});

	it("is shown at read time as unconfirmed or failed, and the state file is not changed", () => {
		const h = setup();
		const entries = {
			// Attempts and no outcome: the Mac job runs once a day, so no later run records the failure.
			"2026-12-01:morning:desktop": {
				snapshotId: "abc",
				attempts: 1,
				lastAttemptAt: "2026-12-01T07:00:00.000Z",
				lastError: "no_display",
			},
			// A send that started and never recorded an outcome.
			"2026-12-01:midday:desktop": { snapshotId: "abc", inFlight: "2026-12-01T12:00:00.000Z" },
			// A key with a refused attempt, and a later try that never recorded an outcome.
			"2026-12-01:evening:desktop": {
				snapshotId: "abc",
				attempts: 2,
				lastError: "no_display",
				inFlight: "2026-12-01T17:31:00.000Z",
			},
			"2026-12-01:morning:push": {
				sentAt: "2026-12-01T07:00:00.000Z",
				sent: "unconfirmed",
				snapshotId: "abc",
				lastError: "ntfy_timed_out",
			},
			"2026-12-01:midday:push": { skipped: "empty", skippedAt: "2026-12-01T12:00:00.000Z", snapshotId: "abc" },
		};
		writeFileSync(h.stateFile, JSON.stringify({ version: 1, entries }));
		const before = readFileSync(h.stateFile, "utf8");
		const view = (time: string, day = "2026-12-01") => {
			const now = lagos(time, day);
			return Object.fromEntries(
				reminderStatusView(readReminderState(h.stateFile), { day, minute: lagosMinuteOfDay(now), now }, 3).map(
					(entry) => [
						`${entry.slot}:${entry.channel}`,
						`${entry.status}${entry.code === undefined ? "" : `:${entry.code}`}`,
					],
				),
			);
		};
		// 12:59: the morning slot is still open, so the key can still be tried.
		expect(view("12:59")["morning:desktop"]).toBe("retrying:no_display");
		// 13:00: the next slot started. The morning key is failed. The midday send is in progress for 1 minute.
		expect(view("13:01")).toMatchObject({
			"morning:desktop": "failed:no_display",
			"midday:desktop": "in_progress",
			"morning:push": "unconfirmed:ntfy_timed_out",
			"midday:push": "skipped",
		});
		// 13:03: more than 2 minutes with no outcome.
		expect(view("13:03")["midday:desktop"]).toBe("unconfirmed:interrupted");
		// The evening key has an attempt on record. Its old mark is still a send that may have been delivered.
		expect(view("18:32")["evening:desktop"]).toBe("in_progress");
		expect(view("23:00")["evening:desktop"]).toBe("unconfirmed:interrupted");
		expect(view("00:05", "2026-12-02")["evening:desktop"]).toBe("unconfirmed:interrupted");
		expect(readFileSync(h.stateFile, "utf8")).toBe(before);
	});
});
