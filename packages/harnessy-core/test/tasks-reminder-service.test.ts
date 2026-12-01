import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { startTasksHttpServer, type TasksHttpServer } from "../src/jarvis/tasks/http.ts";
import {
	ntfyReminderSender,
	readServiceReminderSetup,
	type ServiceReminderSettings,
	startReminderTimer,
} from "../src/jarvis/tasks/reminder-service.ts";
import { type ReminderMessage, type ReminderSender, readReminderState } from "../src/jarvis/tasks/reminders.ts";
import type { Fetch } from "../src/notifications/remote.ts";
import { storedTask, storeOf } from "./support/tasks-focus-fixture.ts";

const TOKEN = "tk_abcdefghijklmnopqrstuvwxyz123456";
const lagos = (time: string, day = "2026-12-01") => new Date(`${day}T${time}:00+01:00`);

const env = (root: string, over: Record<string, string | undefined> = {}) => ({
	TASKS_REMINDER_SLOTS: "08:00,13:00,18:30",
	TASKS_NTFY_URL: "https://ntfy.example.com",
	TASKS_NTFY_TOPIC: "tasks-9f2c",
	TASKS_NTFY_TOKEN_FILE: join(root, "ntfy.token"),
	TASKS_OWNER_NAMES: "Julian Duru, Julian",
	...over,
});

const items = [
	storedTask(1, { title: "Pay the cloud invoice", due: "2026-11-28" }),
	storedTask(2, { title: "Send the board note", due: "2026-12-01" }),
];

const service = (over: Record<string, string | undefined> = {}) => {
	const root = mkdtempSync(join(tmpdir(), "harnessy-reminder-service-"));
	const tasksFile = join(root, "tasks.json");
	writeFileSync(tasksFile, JSON.stringify(storeOf(items)));
	writeFileSync(join(root, "ntfy.token"), `${TOKEN}\n`, { mode: 0o600 });
	const setup = readServiceReminderSetup(env(root, over), tasksFile);
	return { root, tasksFile, setup };
};

const timers: Array<{ stop: () => void }> = [];
const servers: TasksHttpServer[] = [];
afterEach(async () => {
	for (const timer of timers.splice(0)) timer.stop();
	for (const server of servers.splice(0)) await server.close();
});

/** A timer with a clock that the test moves, and a sender that records what it got. */
const clocked = (settings: ServiceReminderSettings, push?: ReminderSender) => {
	let at = lagos("07:00");
	const sent: ReminderMessage[] = [];
	const logs: string[] = [];
	const timer = startReminderTimer({
		settings,
		now: () => at,
		push:
			push ??
			(async (message) => {
				sent.push(message);
				return { ok: true };
			}),
		log: (line) => logs.push(line),
		// The test calls tick itself. The real interval never fires in the test.
		intervalMs: 60 * 60 * 1000,
	});
	timers.push(timer);
	return {
		sent,
		logs,
		tickAt: async (time: string, day?: string) => {
			at = lagos(time, day);
			await timer.tick();
		},
	};
};

const enabled = (setup: ReturnType<typeof readServiceReminderSetup>): ServiceReminderSettings => {
	if (!setup.enabled) throw new Error(`reminders are off: ${setup.reason}`);
	return setup.settings;
};

describe("service reminder settings", () => {
	it("is on only when every variable is set and valid, and reads the settings", () => {
		const { root, tasksFile, setup } = service({ TASKS_PORTAL_URL: "https://portal.example.com/#/tasks" });
		expect(setup).toEqual({
			enabled: true,
			settings: {
				tasksFile,
				stateFile: join(root, "reminders-state.json"),
				slotMinutes: { morning: 480, midday: 780, evening: 1110 },
				topicUrl: "https://ntfy.example.com/tasks-9f2c",
				tokenFile: join(root, "ntfy.token"),
				ownerNames: ["Julian Duru", "Julian"],
				portalUrl: "https://portal.example.com/#/tasks",
			},
		});
		expect(enabled(service({ TASKS_NTFY_URL: "https://example.com/ntfy/" }).setup).topicUrl).toBe(
			"https://example.com/ntfy/tasks-9f2c",
		);
		expect(enabled(service().setup)).not.toHaveProperty("portalUrl");
	});

	it("is off, with a reason that names no value, when a variable is missing or not valid", () => {
		const reason = (over: Record<string, string | undefined>) => {
			const { setup } = service(over);
			return setup.enabled ? "on" : setup.reason;
		};
		for (const name of ["TASKS_REMINDER_SLOTS", "TASKS_NTFY_URL", "TASKS_NTFY_TOPIC", "TASKS_NTFY_TOKEN_FILE"]) {
			expect(reason({ [name]: undefined })).toBe(`not set: ${name}`);
			expect(reason({ [name]: "  " })).toBe(`not set: ${name}`);
		}
		expect(reason({ TASKS_REMINDER_SLOTS: undefined, TASKS_NTFY_TOPIC: undefined })).toBe(
			"not set: TASKS_REMINDER_SLOTS, TASKS_NTFY_TOPIC",
		);
		for (const slots of [
			"08:00,13:00",
			"08:00,13:00,18:30,21:00",
			"13:00,08:00,18:30",
			"8:00,13:00,18:30",
			"08:00,13:00,24:00",
		])
			expect(reason({ TASKS_REMINDER_SLOTS: slots })).toMatch(
				/^TASKS_REMINDER_SLOTS must be three increasing times/u,
			);
		for (const url of ["http://ntfy.example.com", "https://user:pw@ntfy.example.com", "ntfy"])
			expect(reason({ TASKS_NTFY_URL: url })).toMatch(/^TASKS_NTFY_URL must use https/u);
		expect(reason({ TASKS_NTFY_URL: "http://127.0.0.1:2586" })).toBe("on");
		for (const topic of ["a/b", "tasks topic", "x".repeat(65), "t?x=1"])
			expect(reason({ TASKS_NTFY_TOPIC: topic })).toMatch(/^TASKS_NTFY_TOPIC must be/u);
		// The server cannot guess who the owner is.
		for (const names of [undefined, "", " , "])
			expect(reason({ TASKS_OWNER_NAMES: names })).toBe(
				"TASKS_OWNER_NAMES is not set: the server cannot guess the owner",
			);
		expect(
			JSON.stringify(service({ TASKS_NTFY_URL: "https://user:hunter2secret@ntfy.example.com" }).setup),
		).not.toContain("hunter2secret");
	});
});

describe("service reminder timer", () => {
	it("sends each slot once at its Lagos time, on a clock that moves one minute at a time", async () => {
		const { setup } = service();
		const settings = enabled(setup);
		const h = clocked(settings);
		const minutes: string[] = [];
		for (let minute = 7 * 60 + 55; minute <= 19 * 60; minute += 1)
			minutes.push(`${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`);
		const sentAt: string[] = [];
		for (const time of minutes) {
			const before = h.sent.length;
			await h.tickAt(time);
			if (h.sent.length > before) sentAt.push(time);
		}
		expect(sentAt).toEqual(["08:00", "13:00", "18:30"]);
		expect(h.sent.map((message) => message.title)).toEqual([
			"Tasks this morning · 1 Dec",
			"Tasks at midday · 1 Dec",
			"Tasks this evening · 1 Dec",
		]);
		expect(h.sent[0]?.body.split("\n")[0]).toBe("1 overdue · 1 due today");
		// No click target without TASKS_PORTAL_URL.
		expect(h.sent.every((message) => !("url" in message))).toBe(true);
		expect(Object.keys(readReminderState(settings.stateFile).entries)).toEqual([
			"2026-12-01:evening:push",
			"2026-12-01:midday:push",
			"2026-12-01:morning:push",
		]);
		expect(h.logs).toEqual([
			"tasks-service reminder 2026-12-01:morning:push: sent",
			"tasks-service reminder 2026-12-01:midday:push: sent",
			"tasks-service reminder 2026-12-01:evening:push: sent",
		]);
		// The next day starts again.
		await h.tickAt("07:59", "2026-12-02");
		expect(h.sent).toHaveLength(3);
		await h.tickAt("08:00", "2026-12-02");
		expect(h.sent).toHaveLength(4);
	});

	it("uses the configured slot times and adds the click target when a public portal URL is set", async () => {
		const { setup } = service({
			TASKS_REMINDER_SLOTS: "07:15,12:00,20:00",
			TASKS_PORTAL_URL: "https://portal.example.com/#/tasks",
		});
		const h = clocked(enabled(setup));
		await h.tickAt("07:14");
		expect(h.sent).toHaveLength(0);
		await h.tickAt("07:15");
		expect(h.sent).toHaveLength(1);
		expect(h.sent[0]?.url).toBe("https://portal.example.com/#/tasks");
		// 08:00 is not a slot here.
		await h.tickAt("08:00");
		expect(h.sent).toHaveLength(1);
	});

	it("after a restart, sends a late slot with the late mark and records a slot that is over", async () => {
		const { setup } = service();
		const settings = enabled(setup);
		const h = clocked(settings);
		// The service was down from before 08:00 until 14:00.
		await h.tickAt("14:00");
		expect(h.sent.map((message) => message.title)).toEqual(["Tasks at midday · 1 Dec (late)"]);
		expect(readReminderState(settings.stateFile).entries["2026-12-01:morning:push"]).toMatchObject({
			skipped: "too_late",
		});
		expect(h.logs).toEqual([
			"tasks-service reminder 2026-12-01:morning:push: skipped (too_late)",
			"tasks-service reminder 2026-12-01:midday:push: sent (late)",
		]);
		// A second timer on the same state file (a restart) sends nothing more.
		const restarted = clocked(settings);
		await restarted.tickAt("14:01");
		expect(restarted.sent).toEqual([]);
	});

	it("survives a sender that throws or fails, tries again on the next minute, and logs a repeated fault once", async () => {
		const { setup } = service();
		const settings = enabled(setup);
		let mode: "throw" | "fail" | "ok" = "throw";
		const sent: ReminderMessage[] = [];
		const h = clocked(settings, async (message) => {
			if (mode === "throw") throw new Error("ntfy exploded: Pay the cloud invoice");
			if (mode === "fail") return { ok: false, code: "ntfy_http_503" };
			sent.push(message);
			return { ok: true };
		});
		await expect(h.tickAt("08:00")).resolves.toBeUndefined();
		await h.tickAt("08:01");
		mode = "fail";
		await h.tickAt("08:02");
		await h.tickAt("08:03");
		expect(sent).toEqual([]);
		expect(readReminderState(settings.stateFile).entries).toEqual({});
		mode = "ok";
		await h.tickAt("08:04");
		expect(sent).toHaveLength(1);
		expect(h.logs).toEqual([
			"tasks-service reminder 2026-12-01:morning:push: failed (sender_failed)",
			"tasks-service reminder 2026-12-01:morning:push: failed (ntfy_http_503)",
			"tasks-service reminder 2026-12-01:morning:push: sent",
		]);
		// No log line has task text.
		expect(h.logs.join("\n")).not.toMatch(/invoice|board|exploded/u);
	});

	it("survives a store that cannot be read and a log that throws", async () => {
		const { setup, tasksFile } = service();
		const settings = enabled(setup);
		const h = clocked(settings);
		writeFileSync(tasksFile, "{ not a store");
		await expect(h.tickAt("08:00")).resolves.toBeUndefined();
		expect(h.sent).toEqual([]);
		expect(h.logs).toEqual(["tasks-service reminder run failed"]);
		// The store is repaired. The next minute sends.
		writeFileSync(tasksFile, JSON.stringify(storeOf(items)));
		await h.tickAt("08:01");
		expect(h.sent).toHaveLength(1);

		const loud = startReminderTimer({
			settings: enabled(service().setup),
			now: () => lagos("08:00"),
			push: async () => ({ ok: true }),
			log: () => {
				throw new Error("log is closed");
			},
			intervalMs: 60 * 60 * 1000,
		});
		timers.push(loud);
		await expect(loud.tick()).resolves.toBeUndefined();
	});

	it("does not start a second run while one is in progress", async () => {
		const { setup } = service();
		let release = () => {};
		let calls = 0;
		const h = clocked(enabled(setup), async () => {
			calls += 1;
			await new Promise<void>((done) => {
				release = done;
			});
			return { ok: true };
		});
		const first = h.tickAt("08:00");
		await new Promise((done) => setTimeout(done, 20));
		await h.tickAt("08:00");
		expect(calls).toBe(1);
		release();
		await first;
		await h.tickAt("08:01");
		expect(calls).toBe(1);
	});

	it("runs on its own interval", async () => {
		const { setup } = service();
		const sent: ReminderMessage[] = [];
		const timer = startReminderTimer({
			settings: enabled(setup),
			now: () => lagos("08:00"),
			push: async (message) => {
				sent.push(message);
				return { ok: true };
			},
			log: () => {},
			intervalMs: 10,
		});
		timers.push(timer);
		await new Promise((done) => setTimeout(done, 120));
		timer.stop();
		expect(sent).toHaveLength(1);
	});
});

describe("service ntfy sender", () => {
	const message = {
		title: "Tasks this morning · 1 Dec",
		body: "1 overdue · 1 due today\n• Pay the cloud invoice · Overdue 3 days",
	};
	const fake = () => {
		const posted: Array<{ url: string; headers: Readonly<Record<string, string>>; body: string; redirect: string }> =
			[];
		const fetch: Fetch = async (url, init) => {
			posted.push({ url, headers: init.headers, body: init.body, redirect: init.redirect });
			return { status: 200 };
		};
		return { posted, fetch };
	};

	it("publishes with the bearer token from the token file, default priority and no click target", async () => {
		const settings = enabled(service().setup);
		const { posted, fetch } = fake();
		const push = ntfyReminderSender({ topicUrl: settings.topicUrl, tokenFile: settings.tokenFile, fetch });
		expect(await push(message)).toEqual({ ok: true });
		expect(posted).toHaveLength(1);
		expect(posted[0]).toMatchObject({
			url: "https://ntfy.example.com/tasks-9f2c",
			body: message.body,
			redirect: "error",
		});
		const headers = posted[0]!.headers;
		expect(Object.keys(headers).sort()).toEqual(["Authorization", "Content-Type", "Priority", "Tags", "Title"]);
		expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
		expect(headers.Priority).toBe("default");
		expect(headers.Tags).toBe("harnessy,tasks_digest");
		expect(Buffer.from(headers.Title!.slice(10, -2), "base64").toString("utf8")).toBe(message.title);
		// The token is in no other place.
		expect(posted[0]!.url + posted[0]!.body + headers.Title + headers.Tags).not.toContain(TOKEN);
		await push({ ...message, url: "https://portal.example.com/#/tasks" });
		expect(posted[1]?.headers.Click).toBe("https://portal.example.com/#/tasks");
	});

	it("sends nothing when the token file is absent, empty or not one word", async () => {
		const { root, setup } = service();
		const settings = enabled(setup);
		const { posted, fetch } = fake();
		const push = ntfyReminderSender({ topicUrl: settings.topicUrl, tokenFile: settings.tokenFile, fetch });
		for (const content of ["", "short", "two words in a token\n"]) {
			writeFileSync(join(root, "ntfy.token"), content);
			expect(await push(message)).toEqual({ ok: false, code: "ntfy_token_unusable" });
		}
		const missing = ntfyReminderSender({ topicUrl: settings.topicUrl, tokenFile: join(root, "none"), fetch });
		expect(await missing(message)).toEqual({ ok: false, code: "ntfy_token_unusable" });
		expect(posted).toEqual([]);
	});
});

describe("service health", () => {
	it("shows only whether reminders are on, and the capability when they are", async () => {
		const dir = mkdtempSync(join(tmpdir(), "harnessy-reminder-health-"));
		const token = "test-token-not-a-secret-for-unit-tests";
		const on = await startTasksHttpServer({ file: join(dir, "a.json"), token, remindersEnabled: true });
		const off = await startTasksHttpServer({ file: join(dir, "b.json"), token });
		servers.push(on, off);
		const health = async (server: TasksHttpServer) => (await fetch(`${server.url}/v1/health`)).json();
		expect(await health(on)).toEqual({
			ok: true,
			api: 2,
			build: "dev",
			capabilities: ["edit", "promote", "reminders"],
			reminders: { enabled: true },
		});
		expect(await health(off)).toEqual({
			ok: true,
			api: 2,
			build: "dev",
			capabilities: ["edit", "promote"],
			reminders: { enabled: false },
		});
	});

	it("logs at start whether reminders are on, and never the topic, the URL or the token path", () => {
		const source = readFileSync(new URL("../src/jarvis/tasks/service-main.ts", import.meta.url), "utf8");
		expect(source).toContain('console.log("tasks-service reminders: on")');
		expect(source).toMatch(/console\.log\(`tasks-service reminders: off \(\$\{reminders\.reason\}\)`\)/u);
		expect(source).not.toMatch(/console\.log\([^)]*(topicUrl|tokenFile|TASKS_NTFY)/u);
	});
});
