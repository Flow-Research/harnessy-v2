import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { startTasksHttpServer, type TasksHttpServer } from "../src/jarvis/tasks/http.ts";
import {
	briefSummaryPath,
	ntfyReminderSender,
	readBriefSummary,
	readServiceReminderSetup,
	type ServiceReminderSettings,
	startReminderTimer,
	writeBriefSummary,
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
				internalHttp: false,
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
		// A Docker service name over plain http is refused unless the owner allows it.
		expect(reason({ TASKS_NTFY_URL: "http://ntfy:80" })).toMatch(/TASKS_NTFY_ALLOW_INTERNAL_HTTP=1/u);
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

describe("internal http to ntfy", () => {
	const setupOf = (url: string, hosts: string | undefined, allow = "1") =>
		service({ TASKS_NTFY_URL: url, TASKS_NTFY_ALLOW_INTERNAL_HTTP: allow, TASKS_NTFY_INTERNAL_HOSTS: hosts }).setup;

	it("is allowed only with the flag, the host in the list, and a host that is internal", () => {
		for (const [url, hosts, topicUrl] of [
			["http://ntfy:80", "ntfy", "http://ntfy/tasks-9f2c"],
			["http://ntfy-server:2586/", "other, NTFY-Server ", "http://ntfy-server:2586/tasks-9f2c"],
			["http://10.0.3.7:8080", "10.0.3.7", "http://10.0.3.7:8080/tasks-9f2c"],
			["http://172.18.0.5", "172.18.0.5", "http://172.18.0.5/tasks-9f2c"],
			["http://192.168.1.20/ntfy", "192.168.1.20", "http://192.168.1.20/ntfy/tasks-9f2c"],
			["http://[fd12:3456::1]:80", "fd12:3456::1", "http://[fd12:3456::1]/tasks-9f2c"],
			["http://[fd12:3456::1]:80", "[fd12:3456::1]", "http://[fd12:3456::1]/tasks-9f2c"],
		] as const) {
			const setup = setupOf(url, hosts);
			expect([url, setup.enabled && setup.settings.topicUrl, setup.enabled && setup.settings.internalHttp]).toEqual([
				url,
				topicUrl,
				true,
			]);
		}
		// https and loopback http need no flag and no list, and are not marked as internal http.
		expect(enabled(setupOf("https://ntfy.example.com", undefined, "0")).internalHttp).toBe(false);
		expect(enabled(setupOf("http://localhost:2586", undefined, "0")).internalHttp).toBe(false);
	});

	it("refuses a one-label name that is not in the list, also with the flag", () => {
		// A name with one label can resolve through a DNS search domain. The kind of name alone is not enough.
		for (const hosts of [undefined, "", "other", "ntfy.internal", "ntfy2", "nt"])
			expect([hosts, setupOf("http://ntfy:80", hosts).enabled]).toEqual([hosts, false]);
		// The list alone is not enough either: the flag must be exactly 1.
		for (const flag of ["0", "true", "yes", ""])
			expect([flag, setupOf("http://ntfy:80", "ntfy", flag).enabled]).toEqual([flag, false]);
	});

	it("refuses a host that is in the list and is not internal, and credentials", () => {
		for (const [url, hosts] of [
			["http://ntfy.example.com", "ntfy.example.com"],
			["http://ntfy.internal", "ntfy.internal"],
			["http://8.8.8.8", "8.8.8.8"],
			["http://172.32.0.1", "172.32.0.1"],
			["http://193.168.1.1", "193.168.1.1"],
			["http://user:pw@ntfy:80", "ntfy"],
			["ftp://ntfy", "ntfy"],
			["http://[2001:db8::1]", "2001:db8::1"],
		] as const)
			expect([url, setupOf(url, hosts).enabled]).toEqual([url, false]);
		const reason = setupOf("http://ntfy:80", undefined);
		expect(reason.enabled ? "" : reason.reason).toContain("TASKS_NTFY_INTERNAL_HOSTS");
	});

	it("logs one line at start when the mode is on", () => {
		const source = readFileSync(new URL("../src/jarvis/tasks/service-main.ts", import.meta.url), "utf8");
		expect(source).toMatch(
			/if \(reminders\.settings\.internalHttp\)\s+console\.log\("tasks-service reminders: plain http to an internal ntfy host is allowed"\)/u,
		);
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

	it("sends exactly one push when the push arrives and the answer is lost, from 07:59 to 13:00", async () => {
		const { setup } = service();
		const settings = enabled(setup);
		const delivered: ReminderMessage[] = [];
		// ntfy takes the message, and then the answer never comes back.
		const h = clocked(settings, async (message) => {
			delivered.push(message);
			return { ok: false, code: "ntfy_timed_out", delivery: "unknown" };
		});
		for (let minute = 7 * 60 + 59; minute < 13 * 60; minute += 1)
			await h.tickAt(`${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`);
		expect(delivered).toHaveLength(1);
		expect(readReminderState(settings.stateFile).entries).toEqual({
			"2026-12-01:morning:push": {
				sentAt: "2026-12-01T07:00:00.000Z",
				sent: "unconfirmed",
				snapshotId: expect.stringMatching(/^[a-f0-9]{64}$/u),
				lastError: "ntfy_timed_out",
			},
		});
		expect(h.logs).toEqual([
			"tasks-service reminder 2026-12-01:morning:push: unconfirmed (ntfy_timed_out), not sent again",
		]);
		// At 13:00 the midday slot is its own key and has its own single send.
		await h.tickAt("13:00");
		await h.tickAt("13:01");
		expect(delivered).toHaveLength(2);
	});

	it("survives a sender that throws, and does not send that slot again", async () => {
		const { setup } = service();
		const settings = enabled(setup);
		let calls = 0;
		const h = clocked(settings, async () => {
			calls += 1;
			throw new Error("ntfy exploded: Pay the cloud invoice");
		});
		await expect(h.tickAt("08:00")).resolves.toBeUndefined();
		await h.tickAt("08:01");
		await h.tickAt("08:02");
		expect(calls).toBe(1);
		expect(h.logs).toEqual([
			"tasks-service reminder 2026-12-01:morning:push: unconfirmed (sender_failed), not sent again",
		]);
		expect(h.logs.join("\n")).not.toMatch(/invoice|exploded/u);
	});

	it("tries a refused push again each minute, logs a repeated failure once, and records a later success", async () => {
		const { setup } = service();
		const settings = enabled(setup);
		let code: string | undefined = "ntfy_http_401";
		const sent: ReminderMessage[] = [];
		let calls = 0;
		const h = clocked(settings, async (message) => {
			calls += 1;
			if (code !== undefined) return { ok: false, code, delivery: "none" };
			sent.push(message);
			return { ok: true };
		});
		await h.tickAt("08:00");
		await h.tickAt("08:01");
		code = "ntfy_not_connected";
		await h.tickAt("08:02");
		await h.tickAt("08:03");
		expect(calls).toBe(4);
		expect(readReminderState(settings.stateFile).entries["2026-12-01:morning:push"]).toMatchObject({
			attempts: 4,
			lastError: "ntfy_not_connected",
		});
		code = undefined;
		await h.tickAt("08:04");
		await h.tickAt("08:05");
		expect(sent).toHaveLength(1);
		expect(calls).toBe(5);
		expect(readReminderState(settings.stateFile).entries["2026-12-01:morning:push"]).toEqual({
			sentAt: "2026-12-01T07:04:00.000Z",
			snapshotId: expect.stringMatching(/^[a-f0-9]{64}$/u),
		});
		expect(h.logs).toEqual([
			"tasks-service reminder 2026-12-01:morning:push: failed (ntfy_http_401, attempt 1)",
			"tasks-service reminder 2026-12-01:morning:push: failed (ntfy_not_connected, attempt 3)",
			"tasks-service reminder 2026-12-01:morning:push: sent",
		]);
	});

	it("stops after 10 refused attempts and records the slot as failed", async () => {
		const { setup } = service();
		const settings = enabled(setup);
		let calls = 0;
		const h = clocked(settings, async () => {
			calls += 1;
			return { ok: false, code: "ntfy_http_403", delivery: "none" };
		});
		for (let minute = 0; minute < 40; minute += 1) await h.tickAt(`08:${String(minute).padStart(2, "0")}`);
		expect(calls).toBe(10);
		expect(readReminderState(settings.stateFile).entries["2026-12-01:morning:push"]).toMatchObject({
			skipped: "failed",
			attempts: 10,
			lastError: "ntfy_http_403",
		});
		expect(h.logs).toEqual([
			"tasks-service reminder 2026-12-01:morning:push: failed (ntfy_http_403, attempt 1)",
			"tasks-service reminder 2026-12-01:morning:push: failed (ntfy_http_403, attempt 10, gave up)",
		]);
	});

	it("survives a store that cannot be read, and logs the fault when it starts and when it ends", async () => {
		const { setup, tasksFile } = service();
		const settings = enabled(setup);
		const h = clocked(settings);
		writeFileSync(tasksFile, "{ not a store");
		for (const time of ["08:00", "08:01", "08:02", "08:03"]) await expect(h.tickAt(time)).resolves.toBeUndefined();
		expect(h.sent).toEqual([]);
		// One line for four failed runs.
		expect(h.logs).toEqual(["tasks-service reminder run failed"]);
		// The store is repaired. The next minute sends, and one line says that the fault is over.
		writeFileSync(tasksFile, JSON.stringify(storeOf(items)));
		await h.tickAt("08:04");
		await h.tickAt("08:05");
		expect(h.sent).toHaveLength(1);
		expect(h.logs).toEqual([
			"tasks-service reminder run failed",
			"tasks-service reminder 2026-12-01:morning:push: sent",
			"tasks-service reminder run recovered",
		]);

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
			expect(await push(message)).toEqual({ ok: false, code: "ntfy_token_unusable", delivery: "none" });
		}
		const missing = ntfyReminderSender({ topicUrl: settings.topicUrl, tokenFile: join(root, "none"), fetch });
		expect(await missing(message)).toEqual({ ok: false, code: "ntfy_token_unusable", delivery: "none" });
		expect(posted).toEqual([]);
	});
});

describe("service health", () => {
	it("shows only whether reminders are on, and the capability when they are", async () => {
		const dir = mkdtempSync(join(tmpdir(), "harnessy-reminder-health-"));
		const token = "test-token-not-a-secret-for-unit-tests";
		const on = await startTasksHttpServer({ file: join(dir, "a.json"), token, reminders: { enabled: true } });
		const off = await startTasksHttpServer({ file: join(dir, "b.json"), token });
		servers.push(on, off);
		const health = async (server: TasksHttpServer) => (await fetch(`${server.url}/v1/health`)).json();
		expect(await health(on)).toEqual({
			ok: true,
			api: 2,
			build: "dev",
			capabilities: ["edit", "promote", "meeting-next-steps", "reminders", "reminders-status"],
			reminders: { enabled: true },
		});
		expect(await health(off)).toEqual({
			ok: true,
			api: 2,
			build: "dev",
			capabilities: ["edit", "promote", "meeting-next-steps", "reminders-status"],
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

describe("GET /v1/reminders/status", () => {
	const token = "test-token-not-a-secret-for-unit-tests";
	const get = async (server: TasksHttpServer, auth: string | null = token) => {
		const response = await fetch(`${server.url}/v1/reminders/status`, {
			headers: auth === null ? {} : { authorization: `Bearer ${auth}` },
		});
		return { status: response.status, text: await response.text() };
	};

	it("needs the token, and gives the keys of the last 3 days with a status and no task text", async () => {
		const { setup, tasksFile, root } = service({ TASKS_REMINDER_SLOTS: "08:00,13:00,18:30" });
		const settings = enabled(setup);
		let at = lagos("08:00", "2026-11-27");
		const sent: ReminderMessage[] = [];
		let outcome: Awaited<ReturnType<ReminderSender>> = { ok: true };
		const timer = startReminderTimer({
			settings,
			now: () => at,
			push: async (message) => {
				sent.push(message);
				return outcome;
			},
			log: () => {},
			intervalMs: 60 * 60 * 1000,
		});
		timers.push(timer);
		const tick = async (time: string, day: string) => {
			at = lagos(time, day);
			await timer.tick();
		};
		// An old day, then the last 3 days with each kind of outcome.
		await tick("08:00", "2026-11-27");
		await tick("08:00", "2026-11-29");
		outcome = { ok: false, code: "ntfy_timed_out", delivery: "unknown" };
		await tick("13:00", "2026-11-29");
		outcome = { ok: false, code: "ntfy_http_401", delivery: "none" };
		for (let minute = 30; minute < 45; minute += 1) await tick(`18:${minute}`, "2026-11-29");
		await tick("08:00", "2026-11-30");
		await tick("08:00", "2026-12-01");
		await tick("08:01", "2026-12-01");
		at = lagos("08:02");
		const server = await startTasksHttpServer({
			file: tasksFile,
			token,
			reminders: { enabled: true, stateFile: settings.stateFile, slotMinutes: settings.slotMinutes },
			now: () => at,
		});
		servers.push(server);
		expect((await get(server, null)).status).toBe(401);
		expect((await get(server, "wrong-token-of-the-same-length-xxxxxxxx")).status).toBe(401);
		const answer = await get(server);
		expect(answer.status).toBe(200);
		const body = JSON.parse(answer.text) as { entries: Array<Record<string, unknown>> };
		expect(body).toMatchObject({
			ok: true,
			enabled: true,
			day: "2026-12-01",
			slots: { morning: "08:00", midday: "13:00", evening: "18:30" },
		});
		expect(body.entries).toEqual([
			{
				key: "2026-11-29:evening:push",
				day: "2026-11-29",
				slot: "evening",
				channel: "push",
				status: "failed",
				code: "ntfy_http_401",
				attempts: 10,
				at: "2026-11-29T17:39:00.000Z",
			},
			{
				key: "2026-11-29:midday:push",
				day: "2026-11-29",
				slot: "midday",
				channel: "push",
				status: "unconfirmed",
				code: "ntfy_timed_out",
				at: "2026-11-29T12:00:00.000Z",
			},
			{
				key: "2026-11-29:morning:push",
				day: "2026-11-29",
				slot: "morning",
				channel: "push",
				status: "sent",
				at: "2026-11-29T07:00:00.000Z",
			},
			// One refused attempt on 30 November, and no later run of that slot: the slot is over, so it is failed.
			{
				key: "2026-11-30:morning:push",
				day: "2026-11-30",
				slot: "morning",
				channel: "push",
				status: "failed",
				code: "ntfy_http_401",
				attempts: 1,
				at: "2026-11-30T07:00:00.000Z",
			},
			// Today: two refused attempts, and the slot is still open.
			{
				key: "2026-12-01:morning:push",
				day: "2026-12-01",
				slot: "morning",
				channel: "push",
				status: "retrying",
				code: "ntfy_http_401",
				attempts: 2,
				at: "2026-12-01T07:01:00.000Z",
			},
		]);
		// No task text, no topic, no URL, no token and no path is in the answer.
		for (const word of [
			"invoice",
			"board",
			"Tasks",
			"tasks-9f2c",
			"ntfy.example",
			"https",
			TOKEN,
			token,
			root,
			"snapshot",
		])
			expect(answer.text).not.toContain(word);
		// At 13:00 the morning slot of today is over too.
		at = lagos("13:00");
		const later = JSON.parse((await get(server)).text) as { entries: Array<{ key: string; status: string }> };
		expect(later.entries.at(-1)).toMatchObject({ key: "2026-12-01:morning:push", status: "failed" });
		// The read did not change the state file.
		expect(readReminderState(settings.stateFile).entries["2026-12-01:morning:push"]).not.toHaveProperty("skipped");
	});

	it("gives no entry when reminders are off, and an error when the state file is damaged", async () => {
		const dir = mkdtempSync(join(tmpdir(), "harnessy-reminder-status-"));
		const off = await startTasksHttpServer({ file: join(dir, "tasks.json"), token, now: () => lagos("09:00") });
		servers.push(off);
		expect(JSON.parse((await get(off)).text)).toEqual({
			ok: true,
			enabled: false,
			day: "2026-12-01",
			slots: { morning: "08:00", midday: "13:00", evening: "18:30" },
			entries: [],
		});
		writeFileSync(join(dir, "reminders-state.json"), "{ broken");
		const damaged = await get(off);
		expect(damaged.status).toBe(500);
		expect(JSON.parse(damaged.text)).toEqual({ ok: false, error: "reminders_state_unreadable" });
	});
});

describe("the daily brief in the morning push", () => {
	const brief =
		"# Brief\n\n## Today\n\n- **Sauri:** send the term sheet.\n- Confirm the launch date.\n\n## Threads\n- Other.\n";

	it("shows the Today lines of the brief of the day in the morning push only", async () => {
		const { tasksFile, setup } = service();
		writeBriefSummary(briefSummaryPath(tasksFile), "2026-12-01", brief);
		const h = clocked(enabled(setup));
		await h.tickAt("08:00");
		await h.tickAt("13:00");
		expect(h.sent.length).toBe(2);
		expect(h.sent[0]!.body.split("\n").slice(1, 5)).toEqual([
			"Brief today:",
			"– Sauri: send the term sheet.",
			"– Confirm the launch date.",
			"Tasks:",
		]);
		expect(h.sent[0]!.body).not.toContain("Check:");
		expect(h.sent[1]!.body).not.toMatch(/Brief today|Check:/u);
	});

	it("says that no brief arrived when the kept brief is of another day, is missing or cannot be read", async () => {
		const stale = service();
		writeBriefSummary(briefSummaryPath(stale.tasksFile), "2026-11-30", brief);
		const first = clocked(enabled(stale.setup));
		await first.tickAt("08:00");
		expect(first.sent[0]!.body.split("\n").at(-1)).toBe("Check: no daily brief received");
		expect(first.sent[0]!.body).not.toContain("Brief today:");
		const missing = service();
		const second = clocked(enabled(missing.setup));
		await second.tickAt("08:00");
		expect(second.sent[0]!.body.split("\n").at(-1)).toBe("Check: no daily brief received");
		const broken = service();
		writeFileSync(briefSummaryPath(broken.tasksFile), "{not json");
		const third = clocked(enabled(broken.setup));
		await third.tickAt("08:00");
		expect(third.sent[0]!.body.split("\n").at(-1)).toBe("Check: no daily brief received");
	});

	it("keeps only the Today lines, and nothing for a date that is not a calendar date", () => {
		const { root, tasksFile } = service();
		const file = briefSummaryPath(tasksFile);
		expect(file).toBe(join(root, "brief-summary.json"));
		writeBriefSummary(file, "../2026-12-01", brief);
		expect(readBriefSummary(file, "../2026-12-01")).toBeUndefined();
		writeBriefSummary(file, "2026-12-01", brief);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			date: "2026-12-01",
			lines: ["Sauri: send the term sheet.", "Confirm the launch date."],
		});
		expect(readBriefSummary(file, "2026-12-02")).toBeUndefined();
		// A late send of an older brief does not replace the lines of a newer day.
		writeBriefSummary(file, "2026-11-30", "## Today\n- An older line.\n");
		expect(readBriefSummary(file, "2026-12-01")).toEqual(["Sauri: send the term sheet.", "Confirm the launch date."]);
		// A brief with no Today section arrived: the push has no brief line and no "not received" note.
		writeBriefSummary(file, "2026-12-01", "## Threads\n- Other.\n");
		expect(readBriefSummary(file, "2026-12-01")).toEqual([]);
	});

	it("gives an ingested brief to the service hook, and a fault in the hook does not fail the request", async () => {
		const { tasksFile } = service();
		const seen: Array<{ date: string; markdown: string }> = [];
		const server = await startTasksHttpServer({
			file: tasksFile,
			token: TOKEN,
			host: "127.0.0.1",
			port: 0,
			onBrief: (entry) => {
				seen.push(entry);
				throw new Error("disk full");
			},
		});
		servers.push(server);
		const { revision } = JSON.parse(readFileSync(tasksFile, "utf8")) as { revision: number };
		const response = await fetch(`${server.url}/v1/tasks/ingest`, {
			method: "POST",
			headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "if-match": `"${revision}"` },
			body: JSON.stringify({ markdown: brief, date: "2026-12-01" }),
		});
		expect(response.status).toBe(200);
		expect(seen).toEqual([{ date: "2026-12-01", markdown: brief }]);
	});
});
