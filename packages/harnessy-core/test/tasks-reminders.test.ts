import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
	buildFocus,
	lagosMinuteOfDay,
	type ReminderChannel,
	type ReminderMessage,
	type ReminderSender,
	type ReminderSlot,
	readReminderState,
	recentReminderEntries,
	reminderTiming,
	type SendDigestInput,
	sendDigest,
} from "../src/jarvis/tasks/index.ts";
import { storedTask, storeOf } from "./support/tasks-focus-fixture.ts";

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

const setup = (prefix = "harnessy-reminders-") => {
	const stateFile = join(mkdtempSync(join(tmpdir(), prefix)), "reminders-state.json");
	const sent: Array<{ readonly channel: ReminderChannel } & ReminderMessage> = [];
	const fail: Partial<Record<ReminderChannel, string>> = {};
	const sender =
		(channel: ReminderChannel): ReminderSender =>
		async (message) => {
			if (fail[channel] !== undefined) return { ok: false, code: fail[channel] };
			sent.push({ channel, ...message });
			return { ok: true };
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
	return { stateFile, sent, fail, run };
};

const statuses = (result: Awaited<ReturnType<typeof sendDigest>>) =>
	result.channels.map((entry) =>
		entry.status === "sent"
			? `${entry.channel}:sent${entry.late ? ":late" : ""}`
			: entry.status === "skipped"
				? `${entry.channel}:skipped:${entry.reason}`
				: `${entry.channel}:failed:${entry.code}`,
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

		// A second run on the same day sends nothing, also minutes later and with a changed store.
		const again = await h.run("morning", lagos("08:07"), {}, items.slice(0, 2));
		expect(statuses(again)).toEqual(["desktop:skipped:already_sent", "push:skipped:already_sent"]);
		expect(h.sent).toHaveLength(2);
		// The next day has its own key.
		expect(statuses(await h.run("morning", lagos("08:00", "2026-12-02")))).toEqual(["desktop:sent", "push:sent"]);
		expect(Object.keys(readReminderState(h.stateFile).entries)).toEqual([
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
	});

	it("does not send an empty midday digest, and records that so a later run stays silent", async () => {
		const h = setup();
		const nothingDue = [storedTask(1, { title: "Tidy the notes" })];
		const skipped = await h.run("midday", lagos("13:00"), {}, nothingDue);
		expect(statuses(skipped)).toEqual(["desktop:skipped:empty", "push:skipped:empty"]);
		expect(readReminderState(h.stateFile).entries["2026-12-01:midday:push"]).toEqual({
			skipped: "empty",
			skippedAt: "2026-12-01T12:00:00.000Z",
			snapshotId: skipped.snapshotId,
		});
		// An item becomes due later the same day. The midday key is used, so nothing is sent.
		expect(statuses(await h.run("midday", lagos("14:00")))).toEqual([
			"desktop:skipped:already_sent",
			"push:skipped:already_sent",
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
		expect(readReminderState(late.stateFile).entries["2026-12-01:morning:desktop"]).toMatchObject({ late: true });

		const lastMinute = setup();
		expect(statuses(await lastMinute.run("morning", lagos("12:59")))).toEqual([
			"desktop:sent:late",
			"push:sent:late",
		]);

		const over = setup();
		const result = await over.run("morning", lagos("13:00"));
		expect(statuses(result)).toEqual(["desktop:skipped:too_late", "push:skipped:too_late"]);
		expect(over.sent).toEqual([]);
		expect(readReminderState(over.stateFile).entries["2026-12-01:morning:desktop"]).toEqual({
			skipped: "too_late",
			skippedAt: "2026-12-01T12:00:00.000Z",
			snapshotId: result.snapshotId,
		});
		expect(statuses(await over.run("morning", lagos("13:05")))).toEqual([
			"desktop:skipped:already_sent",
			"push:skipped:already_sent",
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
		expect(existsSync(h.stateFile)).toBe(false);
		expect(readdirSync(join(h.stateFile, ".."))).toEqual([]);
		// One minute later the slot is due.
		expect(statuses(await h.run("morning", lagos("08:00")))).toEqual(["desktop:sent", "push:sent"]);
	});

	it("with force, sends before the time, after the slot, when empty and when already sent, and records the key", async () => {
		const h = setup();
		expect(statuses(await h.run("morning", lagos("07:00"), { force: true }))).toEqual(["desktop:sent", "push:sent"]);
		expect(readReminderState(h.stateFile).entries["2026-12-01:morning:desktop"]).toEqual({
			sentAt: "2026-12-01T06:00:00.000Z",
			snapshotId: expect.stringMatching(/^[a-f0-9]{64}$/u),
			forced: true,
		});
		// The scheduled run of that day then finds the key. It does not send a second reminder.
		expect(statuses(await h.run("morning", lagos("08:00")))).toEqual([
			"desktop:skipped:already_sent",
			"push:skipped:already_sent",
		]);
		expect(statuses(await h.run("morning", lagos("08:01"), { force: true }))).toEqual(["desktop:sent", "push:sent"]);
		expect(statuses(await h.run("morning", lagos("15:00"), { force: true }))).toEqual(["desktop:sent", "push:sent"]);
		expect(
			statuses(await h.run("midday", lagos("13:00"), { force: true }, [storedTask(1, { title: "Tidy the notes" })])),
		).toEqual(["desktop:sent", "push:sent"]);
		expect(h.sent).toHaveLength(8);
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
		h.fail.push = "ntfy_http_500";
		expect(statuses(await h.run("now", lagos("03:02")))).toEqual(["desktop:sent", "push:failed:ntfy_http_500"]);
	});

	it("keeps the other channel when one fails, records only the one that was sent, and retries on the next run", async () => {
		const h = setup();
		h.fail.desktop = "desktop_exit_1";
		expect(statuses(await h.run("morning", lagos("08:00")))).toEqual(["desktop:failed:desktop_exit_1", "push:sent"]);
		expect(Object.keys(readReminderState(h.stateFile).entries)).toEqual(["2026-12-01:morning:push"]);
		expect(h.sent.map((entry) => entry.channel)).toEqual(["push"]);
		// The next run tries only the channel that failed.
		delete h.fail.desktop;
		expect(statuses(await h.run("morning", lagos("08:05")))).toEqual(["desktop:sent", "push:skipped:already_sent"]);
		expect(h.sent.map((entry) => entry.channel)).toEqual(["push", "desktop"]);

		// The same with the push as the channel that fails, and with a sender that throws.
		const other = setup();
		other.fail.push = "ntfy_http_401";
		expect(statuses(await other.run("evening", lagos("18:30")))).toEqual([
			"desktop:sent",
			"push:failed:ntfy_http_401",
		]);
		const thrown = await other.run("evening", lagos("18:31"), {
			senders: {
				push: async () => {
					throw new Error("boom with a task title");
				},
			},
		});
		expect(statuses(thrown)).toEqual(["desktop:skipped:already_sent", "push:failed:sender_failed"]);
		expect(JSON.stringify(thrown)).not.toContain("boom");
		// A channel with no sender fails and is not recorded.
		expect(statuses(await other.run("evening", lagos("18:32"), { senders: {} }))).toEqual([
			"desktop:skipped:already_sent",
			"push:failed:channel_not_configured",
		]);
		expect(Object.keys(readReminderState(other.stateFile).entries)).toEqual(["2026-12-01:evening:desktop"]);
	});

	it("keeps 14 days of keys and drops older ones", async () => {
		const h = setup();
		const day = (n: number) => `2026-11-${String(n).padStart(2, "0")}`;
		for (let n = 10; n <= 30; n += 1) await h.run("morning", lagos("08:00", day(n)), { channels: ["desktop"] });
		await h.run("morning", lagos("08:00"), { channels: ["desktop"] });
		const days = Object.keys(readReminderState(h.stateFile).entries).map((key) => key.slice(0, 10));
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
		const before = statSync(h.stateFile).ino;
		await h.run("midday", lagos("13:00"));
		expect(statSync(h.stateFile).ino).not.toBe(before);
		expect(Object.keys(readReminderState(h.stateFile).entries)).toHaveLength(4);
	});

	it("never writes task text to the state file or to the result", async () => {
		const h = setup();
		const results = [
			await h.run("morning", lagos("08:00")),
			await h.run("midday", lagos("13:00")),
			await h.run("evening", lagos("18:30"), { force: true }),
		];
		const text = readFileSync(h.stateFile, "utf8") + JSON.stringify(results);
		for (const word of ["invoice", "board", "venue", "bank", "SOW", "Tjaart", "overdue", "Tasks"])
			expect(text).not.toContain(word);
		for (const entry of Object.values(readReminderState(h.stateFile).entries))
			expect(Object.keys(entry).every((key) => ["sentAt", "snapshotId", "late", "forced"].includes(key))).toBe(true);
	});

	it("sends nothing when the state file cannot be trusted or written", async () => {
		for (const content of [
			"{ not json",
			'{"version":2,"entries":{}}',
			'{"version":1,"entries":{"bad key":{}}}',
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
		// The state path is a directory, so it cannot be written. No reminder leaves.
		const blocked = setup();
		const inside = join(blocked.stateFile, "..", "tasks.json", "reminders-state.json");
		writeFileSync(join(blocked.stateFile, "..", "tasks.json"), "{}");
		expect(statuses(await blocked.run("morning", lagos("08:00"), { stateFile: inside }))).toEqual([
			"desktop:failed:state_unwritable",
			"push:failed:state_unwritable",
		]);
		expect(blocked.sent).toEqual([]);
	});

	it("does not send while another process holds the state lock, and takes over a stale lock", async () => {
		const h = setup();
		const lock = `${h.stateFile}.lock`;
		writeFileSync(lock, "999999\n");
		expect(statuses(await h.run("morning", lagos("08:00")))).toEqual([
			"desktop:failed:state_busy",
			"push:failed:state_busy",
		]);
		expect(h.sent).toEqual([]);
		expect(existsSync(lock)).toBe(true);
		// A lock from 3 minutes ago is from a process that died.
		const old = new Date(Date.now() - 3 * 60 * 1000);
		utimesSync(lock, old, old);
		expect(statuses(await h.run("morning", lagos("08:01")))).toEqual(["desktop:sent", "push:sent"]);
		expect(existsSync(lock)).toBe(false);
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
