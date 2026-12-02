import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeJarvisTasksCommand, type TasksCliDeps } from "../src/cli/jarvis-tasks.ts";
import type { HealthGet } from "../src/jarvis/tasks/health.ts";
import {
	defaultQueuePath,
	defaultRejectedPath,
	type ReminderChannel,
	type ReminderMessage,
	readReminderState,
	writeQueue,
} from "../src/jarvis/tasks/index.ts";
import { tasksPushTarget } from "../src/jarvis/tasks/reminder-senders.ts";

const lagos = (time: string, day = "2026-12-01") => new Date(`${day}T${time}:00+01:00`);
const DAILY = "com.flow-harness.life-orchestrator.daily-brief";
const FATHOM = "com.flow-harness.meeting-fathom-poll";
const MORNING = "com.flow-harness.tasks-digest.morning";

/** A machine of fakes: a clock, senders that record, a `launchctl list` text and an HTTP read. */
const machine = () => {
	const home = mkdtempSync(join(tmpdir(), "harnessy-tasks-reminders-cli-"));
	const file = join(home, ".harnessy", "portal", "tasks.json");
	const state = {
		at: lagos("08:05"),
		/** What a channel answers in place of a delivery. */
		fail: {} as Partial<Record<ReminderChannel, { code: string; delivery: "none" | "unknown" }>>,
		/** False when the task ntfy settings are not set, so there is no push sender. */
		pushConfigured: true,
		/** Minutes east of UTC of the machine. Lagos is 60. */
		offset: 60,
		launchctl: "PID\tStatus\tLabel\n" as string | "unsupported",
		launchctlCalls: 0,
		get: (async () => {
			throw new Error("no network in this test");
		}) as HealthGet,
	};
	const sent: Array<{ readonly channel: ReminderChannel } & ReminderMessage> = [];
	const sender = (channel: ReminderChannel) => async (message: ReminderMessage) => {
		const failure = state.fail[channel];
		if (failure !== undefined) return { ok: false as const, ...failure };
		sent.push({ channel, ...message });
		return { ok: true as const };
	};
	const deps: TasksCliDeps = {
		now: () => state.at,
		home: () => home,
		launchctlList: () => {
			state.launchctlCalls += 1;
			return state.launchctl === "unsupported" ? "unsupported" : { status: 0, stdout: state.launchctl };
		},
		utcOffsetMinutes: () => state.offset,
		senders: () => ({ desktop: sender("desktop"), ...(state.pushConfigured ? { push: sender("push") } : {}) }),
		get: (url, token) => state.get(url, token),
	};
	const command = makeJarvisTasksCommand(deps);
	/** Run a command. Gives what it printed last, and whether the exit code was not 0. */
	const run = async (args: ReadonlyArray<string>) => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			const failed = await Effect.runPromise(
				Command.runWith(command, { version: "test" })(args).pipe(Effect.provide(NodeServices.layer)),
			).then(
				() => false,
				() => true,
			);
			return { failed, text: String(log.mock.calls.at(-1)?.[0] ?? "") };
		} finally {
			log.mockRestore();
			warn.mockRestore();
		}
	};
	const json = async (args: ReadonlyArray<string>) => {
		const out = await run(args);
		return { failed: out.failed, value: JSON.parse(out.text) as Record<string, unknown> };
	};
	const seed = async () => {
		await run(["add", "--tasks-file", file, "--title", "Pay the cloud invoice", "--due", "2026-11-28"]);
		await run(["add", "--tasks-file", file, "--title", "Send the board note", "--due", "2026-12-01"]);
	};
	const digest = (...extra: string[]) => ["digest", "--tasks-file", file, "--owner-names", "Julian Duru", ...extra];
	return {
		home,
		file,
		stateFile: join(home, ".harnessy", "portal", "reminders-state.json"),
		state,
		sent,
		run,
		json,
		seed,
		digest,
	};
};

beforeEach(() => {
	vi.stubEnv("HARNESSY_TASKS_SYNC_CONFIG", join(tmpdir(), "harnessy-missing-tasks-sync.json"));
	for (const name of [
		"HARNESSY_TASKS_ENDPOINT",
		"HARNESSY_TASKS_TOKEN_FILE",
		"HARNESSY_TASKS_FILE",
		"HARNESSY_TASKS_OWNER_NAMES",
		"HARNESSY_TASKS_PORTAL_URL",
		"HARNESSY_TASKS_PUBLIC_PORTAL_URL",
	])
		vi.stubEnv(name, "");
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

describe("tasks digest --send", () => {
	it("without --send prints the digest as before, sends nothing and writes no state", async () => {
		const m = machine();
		await m.seed();
		const out = await m.run(m.digest("--slot", "evening"));
		expect(out.failed).toBe(false);
		expect(out.text.split("\n")[0]).toBe("1 overdue · 1 due today still open");
		expect(m.sent).toEqual([]);
		expect(existsSync(m.stateFile)).toBe(false);
		// --channels and --force do nothing without --send.
		await m.run(m.digest("--slot", "morning", "--channels", "push", "--force"));
		expect(m.sent).toEqual([]);
		expect(existsSync(m.stateFile)).toBe(false);
	});

	it("sends on the desktop by default, once, and prints one line for each channel", async () => {
		const m = machine();
		await m.seed();
		const first = await m.run(m.digest("--slot", "morning", "--send"));
		expect(first).toEqual({ failed: false, text: "desktop: sent" });
		expect(m.sent).toEqual([
			{
				channel: "desktop",
				title: "Tasks this morning · 1 Dec",
				body: "1 overdue · 1 due today\n• Pay the cloud invoice · Overdue 3 days\n• Send the board note · Due today",
				url: "http://127.0.0.1:8790/#/tasks",
			},
		]);
		expect(await m.run(m.digest("--slot", "morning", "--send"))).toEqual({
			failed: false,
			text: "desktop: skipped (already_sent)",
		});
		expect(m.sent).toHaveLength(1);
		expect(Object.keys(readReminderState(m.stateFile).entries)).toEqual(["2026-12-01:morning:desktop"]);
	});

	it("prints the result object as JSON, with no task text", async () => {
		const m = machine();
		await m.seed();
		const { failed, value } = await m.json(m.digest("--slot", "morning", "--send", "--format", "json"));
		expect(failed).toBe(false);
		expect(value).toEqual({
			ok: true,
			slot: "morning",
			day: "2026-12-01",
			snapshotId: expect.stringMatching(/^[a-f0-9]{64}$/u),
			channels: [{ channel: "desktop", status: "sent", late: false, recorded: true }],
		});
	});

	it("sends on the channels of --channels and refuses an unknown one", async () => {
		const m = machine();
		await m.seed();
		const both = await m.run(
			m.digest(
				"--slot",
				"morning",
				"--send",
				"--channels",
				"push, desktop",
				"--public-portal-url",
				"https://portal.example.com/#/tasks",
			),
		);
		expect(both.text).toBe("desktop: sent\npush: sent");
		expect(m.sent.map((entry) => [entry.channel, entry.url])).toEqual([
			["desktop", "http://127.0.0.1:8790/#/tasks"],
			["push", "https://portal.example.com/#/tasks"],
		]);
		for (const channels of ["email", "desktop,sms", ","]) {
			const refused = await m.json(m.digest("--slot", "evening", "--send", "--channels", channels));
			expect(refused.failed).toBe(true);
			expect(refused.value).toMatchObject({ ok: false, error: "invalid_channels" });
		}
		expect(m.sent).toHaveLength(2);
	});

	it("applies the late, too-late and not-due rules with the clock of the machine", async () => {
		const m = machine();
		await m.seed();
		m.state.at = lagos("07:30");
		expect((await m.run(m.digest("--slot", "morning", "--send"))).text).toBe("desktop: skipped (not_due)");
		expect(existsSync(m.stateFile)).toBe(false);
		m.state.at = lagos("09:00");
		expect((await m.run(m.digest("--slot", "morning", "--send"))).text).toBe("desktop: sent (late)");
		expect(m.sent[0]?.title).toBe("Tasks this morning · 1 Dec (late)");
		m.state.at = lagos("19:00");
		expect((await m.run(m.digest("--slot", "midday", "--send"))).text).toBe("desktop: skipped (too_late)");
		expect(m.sent).toHaveLength(1);
	});

	it("with --force only sends: the real reminder of the slot is still sent, and the state is not touched", async () => {
		const m = machine();
		await m.seed();
		m.state.at = lagos("07:00");
		expect((await m.run(m.digest("--slot", "morning", "--send", "--force"))).text).toBe(
			"desktop: sent (not recorded)",
		);
		expect(existsSync(m.stateFile)).toBe(false);
		// The real 08:00 run sends.
		m.state.at = lagos("08:00");
		expect((await m.run(m.digest("--slot", "morning", "--send"))).text).toBe("desktop: sent");
		const before = readFileSync(m.stateFile, "utf8");
		expect((await m.run(m.digest("--slot", "morning", "--send"))).text).toBe("desktop: skipped (already_sent)");
		expect((await m.run(m.digest("--slot", "morning", "--send", "--force"))).text).toBe(
			"desktop: sent (not recorded)",
		);
		expect(m.sent).toHaveLength(3);
		expect(readFileSync(m.stateFile, "utf8")).toBe(before);
	});

	it("refuses --at with --send unless --force is given, and a forced send for a future day writes nothing", async () => {
		const m = machine();
		await m.seed();
		const at = ["--at", "2026-12-03T08:00:00+01:00"];
		const refused = await m.json(m.digest("--slot", "morning", "--send", ...at));
		expect(refused.failed).toBe(true);
		expect(refused.value).toMatchObject({ ok: false, error: "at_refused_with_send" });
		expect(m.sent).toEqual([]);
		expect(existsSync(m.stateFile)).toBe(false);
		// --at alone is still allowed, and so is --at with --send and --force.
		expect((await m.run(m.digest("--slot", "morning", ...at))).failed).toBe(false);
		expect((await m.run(m.digest("--slot", "morning", "--send", "--force", ...at))).text).toBe(
			"desktop: sent (not recorded)",
		);
		expect(m.sent[0]?.title).toBe("Tasks this morning · 3 Dec");
		// No key for 3 December: the real reminder of that day is not suppressed.
		expect(existsSync(m.stateFile)).toBe(false);
	});

	it("sends slot now each time and records nothing", async () => {
		const m = machine();
		await m.seed();
		m.state.at = lagos("03:00");
		expect((await m.run(m.digest("--send"))).text).toBe("desktop: sent (not recorded)");
		expect((await m.run(m.digest("--send", "--channels", "desktop,push"))).text).toBe(
			"desktop: sent (not recorded)\npush: sent (not recorded)",
		);
		expect(m.sent).toHaveLength(3);
		expect(existsSync(m.stateFile)).toBe(false);
	});

	it("gives a non-zero exit code when a channel fails, keeps the other, and retries a minute later", async () => {
		const m = machine();
		await m.seed();
		m.state.fail.desktop = { code: "desktop_exit_1", delivery: "none" };
		const args = m.digest("--slot", "morning", "--send", "--channels", "desktop,push");
		expect(await m.run(args)).toEqual({
			failed: true,
			text: "desktop: failed (desktop_exit_1, attempt 1)\npush: sent",
		});
		// The same minute: the failed channel waits, and that is not a failure.
		expect(await m.run(args)).toEqual({
			failed: false,
			text: "desktop: skipped (retry_wait)\npush: skipped (already_sent)",
		});
		m.state.at = lagos("08:06");
		const asJson = await m.json([...args, "--format", "json"]);
		expect(asJson.failed).toBe(true);
		expect(asJson.value).toMatchObject({
			ok: false,
			channels: [
				{ channel: "desktop", status: "failed", code: "desktop_exit_1", attempts: 2, final: false },
				{ channel: "push", status: "skipped", reason: "already_sent" },
			],
		});
		delete m.state.fail.desktop;
		m.state.at = lagos("08:07");
		expect(await m.run(args)).toEqual({ failed: false, text: "desktop: sent\npush: skipped (already_sent)" });
		expect(m.sent.map((entry) => entry.channel)).toEqual(["push", "desktop"]);
	});

	it("shows a reminder that may have arrived as unconfirmed, with exit code 0, and does not send it again", async () => {
		const m = machine();
		await m.seed();
		m.state.fail.push = { code: "ntfy_timed_out", delivery: "unknown" };
		const args = m.digest("--slot", "morning", "--send", "--channels", "push");
		expect(await m.run(args)).toEqual({ failed: false, text: "push: unconfirmed (ntfy_timed_out), not sent again" });
		m.state.at = lagos("08:30");
		const again = await m.json([...args, "--format", "json"]);
		expect(again.value).toMatchObject({
			ok: true,
			channels: [{ channel: "push", status: "skipped", reason: "already_sent" }],
		});
		const status = await m.json(["reminders", "status", "--tasks-file", m.file]);
		expect(status.value.entries).toEqual([
			{
				key: "2026-12-01:morning:push",
				day: "2026-12-01",
				slot: "morning",
				channel: "push",
				status: "unconfirmed",
				code: "ntfy_timed_out",
				at: "2026-12-01T07:05:00.000Z",
			},
		]);
	});

	it("refuses the push channel when the task ntfy settings are not set, and sends nothing", async () => {
		const m = machine();
		await m.seed();
		m.state.pushConfigured = false;
		for (const channels of ["push", "desktop,push"]) {
			const refused = await m.json(m.digest("--slot", "morning", "--send", "--channels", channels));
			expect(refused.failed).toBe(true);
			expect(refused.value).toMatchObject({ ok: false, error: "push_not_configured" });
			expect(String(refused.value.message)).toContain("HARNESSY_TASKS_NTFY_URL");
		}
		expect(m.sent).toEqual([]);
		expect(existsSync(m.stateFile)).toBe(false);
		// The desktop channel does not need them.
		expect((await m.run(m.digest("--slot", "morning", "--send"))).text).toBe("desktop: sent");
	});

	it("with --scheduled on a Mac in another time zone, sends at the local time of the slot", async () => {
		const m = machine();
		await m.seed();
		// 08:00 in Dubai (UTC+4) is 05:00 in Lagos.
		m.state.offset = 240;
		m.state.at = new Date("2026-12-01T04:00:00Z");
		expect((await m.run(m.digest("--slot", "morning", "--send"))).text).toBe("desktop: skipped (not_due)");
		expect((await m.run(m.digest("--slot", "morning", "--send", "--scheduled"))).text).toBe("desktop: sent");
		expect(m.sent[0]?.title).toBe("Tasks this morning · 1 Dec");
		expect((await m.run(m.digest("--slot", "morning", "--send", "--scheduled"))).text).toBe(
			"desktop: skipped (already_sent)",
		);
		// 18:30 in New York (UTC-5) on 1 December is 00:30 in Lagos on 2 December. The key has the local day.
		const ny = machine();
		await ny.seed();
		ny.state.offset = -300;
		ny.state.at = new Date("2026-12-01T23:30:00Z");
		const sent = await ny.json(ny.digest("--slot", "evening", "--send", "--scheduled", "--format", "json"));
		expect(sent.value).toMatchObject({ day: "2026-12-01", channels: [{ status: "sent", late: false }] });
		expect(Object.keys(readReminderState(ny.stateFile).entries)).toEqual(["2026-12-01:evening:desktop"]);
	});

	it("uses the state file of --reminders-state", async () => {
		const m = machine();
		await m.seed();
		const other = join(m.home, "elsewhere", "state.json");
		await m.run(m.digest("--slot", "morning", "--send", "--reminders-state", other));
		expect(existsSync(other)).toBe(true);
		expect(existsSync(m.stateFile)).toBe(false);
	});
});

describe("morning digest faults", () => {
	const rejectedFile = (file: string, count: number) =>
		writeFileSync(
			defaultRejectedPath(file),
			JSON.stringify({
				version: 1,
				items: Array.from({ length: count }, () => ({
					mutation: { op: "add", fields: { title: "Refused" } },
					code: "invalid_title",
					message: "",
					at: "2026-12-01T06:00:00.000Z",
				})),
			}),
		);

	it("adds no line when nothing is broken", async () => {
		const m = machine();
		await m.seed();
		m.state.launchctl = `-\t0\t${DAILY}\n-\t0\t${FATHOM}\n123\t0\t${MORNING}\n`;
		const text = (await m.run(m.digest("--slot", "morning"))).text;
		expect(text).not.toContain("Needs a look");
		expect(text.split("\n").at(-1)).toMatch(/^Revision \d+ · snapshot/u);
	});

	it("adds one line for refused changes and for each scheduled job that failed, also in the push", async () => {
		const m = machine();
		await m.seed();
		rejectedFile(m.file, 2);
		m.state.launchctl = `-\t1\t${DAILY}\n-\t78\t${FATHOM}\n-\t0\t${MORNING}\n-\t-9\tcom.flow-harness.tasks-digest.evening\n-\t1\tcom.other.job\n`;
		const line =
			"Needs a look: 2 refused changes; daily brief job failed (exit 1); Fathom poll job failed (exit 78); evening reminder job failed (exit -9).";
		const text = (await m.run(m.digest("--slot", "morning"))).text.split("\n");
		expect(text.at(-2)).toBe(line);
		const asJson = await m.json(m.digest("--slot", "morning", "--format", "json"));
		expect((asJson.value.push as { body: string }).body.split("\n").at(-1)).toBe(
			"Check: 2 refused changes; daily brief job failed (exit 1); Fathom poll job failed (exit 78); evening reminder job failed (exit -9)",
		);
		await m.run(m.digest("--slot", "morning", "--send", "--channels", "desktop,push"));
		expect(m.sent.map((entry) => entry.body.split("\n").at(-1)?.slice(0, 31))).toEqual([
			"Check: 2 refused changes; daily",
			"Check: 2 refused changes; daily",
		]);
		// The other slots do not carry the line.
		for (const slot of ["midday", "evening", "now"])
			expect((await m.run(m.digest("--slot", slot))).text).not.toContain("Needs a look");
	});

	it("says one refused change in the singular, and works where launchd does not exist", async () => {
		const m = machine();
		await m.seed();
		rejectedFile(m.file, 1);
		m.state.launchctl = "unsupported";
		expect((await m.run(m.digest("--slot", "morning"))).text.split("\n").at(-2)).toBe(
			"Needs a look: 1 refused change.",
		);
	});
});

describe("tasks reminders status", () => {
	it("prints the entries of the last 3 days", async () => {
		const m = machine();
		await m.seed();
		for (const day of ["2026-11-27", "2026-11-29", "2026-11-30", "2026-12-01"]) {
			m.state.at = lagos("08:00", day);
			await m.run(m.digest("--slot", "morning", "--send", "--channels", "desktop,push"));
		}
		m.state.at = lagos("13:00");
		await m.run(["add", "--tasks-file", m.file, "--title", "Later"]);
		const { failed, value } = await m.json(["reminders", "status", "--tasks-file", m.file]);
		expect(failed).toBe(false);
		expect(value).toMatchObject({ ok: true, file: m.stateFile, day: "2026-12-01" });
		const entries = value.entries as Array<Record<string, unknown>>;
		expect(entries.map((entry) => `${entry.day} ${entry.slot} ${entry.channel}`)).toEqual([
			"2026-11-29 morning desktop",
			"2026-11-29 morning push",
			"2026-11-30 morning desktop",
			"2026-11-30 morning push",
			"2026-12-01 morning desktop",
			"2026-12-01 morning push",
		]);
		expect(entries[0]).toEqual({
			key: "2026-11-29:morning:desktop",
			day: "2026-11-29",
			slot: "morning",
			channel: "desktop",
			status: "sent",
			at: "2026-11-29T07:00:00.000Z",
		});
		expect(value).toMatchObject({ source: "mac" });
		expect(JSON.stringify(value)).not.toContain("invoice");
	});

	it("prints no entry when there is no state file, and fails on a file that is not a state", async () => {
		const m = machine();
		expect((await m.json(["reminders", "status", "--tasks-file", m.file])).value).toMatchObject({
			ok: true,
			entries: [],
		});
		mkdirSync(join(m.home, ".harnessy", "portal"), { recursive: true });
		writeFileSync(m.stateFile, "{ broken");
		const bad = await m.json(["reminders", "status", "--tasks-file", m.file]);
		expect(bad.failed).toBe(true);
		expect(bad.value).toMatchObject({ ok: false, error: "reminders_state_invalid" });
	});
});

describe("tasks schedule", () => {
	const entry = (home: string) => {
		const cli = join(home, "cli.js");
		writeFileSync(cli, "cli");
		return ["--home-root", home, "--cli-entry", cli];
	};
	const launch = (home: string) => join(home, "Library", "LaunchAgents");

	it("plan prints the three plists, the target paths and the time zone limit, and changes nothing", async () => {
		const m = machine();
		const before = readdirSync(m.home).sort();
		const out = await m.run(["schedule", "plan", ...entry(m.home)]);
		expect(out.failed).toBe(false);
		const lines = out.text.split("\n");
		expect(lines[0]).toBe("Planned 3 task reminder LaunchAgents.");
		expect(lines.slice(1, 4)).toEqual(
			[
				["morning", "08:00"],
				["midday", "13:00"],
				["evening", "18:30"],
			].map(
				([slot, time]) =>
					`com.flow-harness.tasks-digest.${slot} at ${time}: ${join(launch(m.home), `com.flow-harness.tasks-digest.${slot}.plist`)} (log: ${join(m.home, ".harnessy", "jarvis", "logs", `com.flow-harness.tasks-digest.${slot}.log`)})`,
			),
		);
		expect(out.text).toContain("launchd uses the time zone of this Mac.");
		expect(out.text).toContain("Nothing was written.");
		expect(out.text.match(/<plist version="1.0">/gu)).toHaveLength(3);
		expect(out.text).toContain("<string>--send</string>");
		expect(readdirSync(m.home).sort()).toEqual([...before, "cli.js"].sort());
		// plan never writes, also with --apply.
		await m.run(["schedule", "plan", ...entry(m.home), "--apply"]);
		expect(existsSync(launch(m.home))).toBe(false);
		const asJson = await m.json(["schedule", "plan", ...entry(m.home), "--format", "json"]);
		expect(asJson.value).toMatchObject({ ok: true, applied: false, loaded: false, backupDirectory: null });
		expect(asJson.value.files).toHaveLength(3);
	});

	it("install writes nothing without --apply, and with --apply writes and backs up and never loads", async () => {
		const m = machine();
		const dry = await m.run(["schedule", "install", ...entry(m.home)]);
		expect(dry.text).toContain("Nothing was written. Add --apply to write the files.");
		expect(existsSync(launch(m.home))).toBe(false);

		mkdirSync(launch(m.home), { recursive: true });
		const morning = join(launch(m.home), `${MORNING}.plist`);
		writeFileSync(morning, "old");
		const applied = await m.json(["schedule", "install", ...entry(m.home), "--apply", "--format", "json"]);
		expect(applied.failed).toBe(false);
		expect(applied.value).toMatchObject({ ok: true, applied: true, loaded: false, backedUp: [morning] });
		expect(readdirSync(launch(m.home)).sort()).toEqual([
			"com.flow-harness.tasks-digest.evening.plist",
			"com.flow-harness.tasks-digest.midday.plist",
			"com.flow-harness.tasks-digest.morning.plist",
		]);
		expect(readFileSync(morning, "utf8")).toContain("<string>morning</string>");
		expect(readFileSync(join(String(applied.value.backupDirectory), `${MORNING}.plist`), "utf8")).toBe("old");
		const text = await m.run(["schedule", "install", ...entry(m.home), "--apply"]);
		expect(text.text).toContain("The jobs are not loaded. Load each job by hand with launchctl.");
		// The files are in ~/Library/LaunchAgents, so macOS loads them at the next login.
		expect(text.text).toContain("macOS loads every file in ~/Library/LaunchAgents at the next login");
		expect(text.text).toContain("--launch-agents-directory DIR");
		expect(text.text).not.toContain("<plist");
		// No schedule command asks launchd for anything.
		expect(m.state.launchctlCalls).toBe(0);
	});

	it("refuses a CLI entry that does not exist, and another directory can be given", async () => {
		const m = machine();
		const missing = await m.json(["schedule", "plan", "--home-root", m.home, "--cli-entry", join(m.home, "none.js")]);
		expect(missing.failed).toBe(true);
		expect(missing.value).toMatchObject({ ok: false, error: "schedule_refused" });
		const staging = join(m.home, "staging");
		await m.run(["schedule", "install", ...entry(m.home), "--apply", "--launch-agents-directory", staging]);
		expect(readdirSync(staging)).toHaveLength(3);
		expect(existsSync(launch(m.home))).toBe(false);
	});
});

describe("tasks health", () => {
	const service: HealthGet = async (url, token) => {
		if (url.endsWith("/v1/health"))
			return {
				status: 200,
				body: {
					ok: true,
					api: 2,
					build: "abc1234",
					capabilities: ["edit", "promote", "reminders"],
					reminders: { enabled: true, topic: "must-not-appear" },
				},
			};
		if (token !== "test-token-not-a-secret-for-unit-tests") return { status: 401, body: { ok: false } };
		return { status: 200, body: { ok: true, revision: 7, items: [] } };
	};
	const synced = (m: ReturnType<typeof machine>) => {
		const tokenFile = join(m.home, "token");
		writeFileSync(tokenFile, "test-token-not-a-secret-for-unit-tests\n", { mode: 0o600 });
		m.state.get = service;
		return ["health", "--home-root", m.home, "--endpoint", "https://tasks.example.test", "--token-file", tokenFile];
	};

	it("reports a healthy system as JSON with exit code 0", async () => {
		const m = machine();
		await m.seed();
		await m.run(m.digest("--slot", "morning", "--send"));
		writeFileSync(`${m.file}.last-sync.json`, JSON.stringify("2026-12-01T06:55:00.000Z"));
		const brief = join(m.home, ".agents", "life", "2026", "Nov", "30-daily-brief.md");
		mkdirSync(join(brief, ".."), { recursive: true });
		writeFileSync(brief, "# brief");
		utimesSync(brief, new Date("2026-11-30T04:31:00Z"), new Date("2026-11-30T04:31:00Z"));
		const log = join(m.home, ".harnessy", "jarvis", "logs", `${FATHOM}.log`);
		mkdirSync(join(log, ".."), { recursive: true });
		writeFileSync(log, "polled");
		utimesSync(log, new Date("2026-12-01T07:00:00Z"), new Date("2026-12-01T07:00:00Z"));
		const plist = join(m.home, "Library", "LaunchAgents", `${MORNING}.plist`);
		mkdirSync(join(plist, ".."), { recursive: true });
		writeFileSync(plist, "<plist/>");
		m.state.launchctl = `-\t0\t${DAILY}\n412\t0\t${FATHOM}\n-\t0\t${MORNING}\n`;
		const { failed, value } = await m.json(synced(m));
		expect(failed).toBe(false);
		expect(value).toEqual({
			ok: true,
			healthy: true,
			problems: [],
			warnings: [],
			machine: { utcOffsetMinutes: 60, lagosTime: true },
			sync: {
				configured: true,
				serviceCheck: "ok",
				reason: null,
				lastSuccessfulSyncAt: "2026-12-01T06:55:00.000Z",
				queue: 0,
				rejected: 0,
				heldBack: { count: 0, missing: [] },
				safetyCopies: [],
			},
			cache: { file: m.file, revision: 2 },
			service: {
				reachable: true,
				revision: 7,
				api: 2,
				build: "abc1234",
				capabilities: ["edit", "promote", "reminders"],
				reminders: { enabled: true },
				// This service does not offer the status route.
				reminderStatus: null,
			},
			reminders: {
				stateFile: m.stateFile,
				entries: [
					{
						key: "2026-12-01:morning:desktop",
						day: "2026-12-01",
						slot: "morning",
						channel: "desktop",
						status: "sent",
						at: "2026-12-01T07:05:00.000Z",
					},
				],
				plists: [plist],
				missing: [],
			},
			jobs: [
				{ label: DAILY, name: "daily brief", loaded: true, lastExit: 0 },
				{ label: FATHOM, name: "Fathom poll", loaded: true, lastExit: 0 },
				{ label: MORNING, name: "morning reminder", loaded: true, lastExit: 0 },
				{ label: "com.flow-harness.tasks-digest.midday", name: "midday reminder", loaded: false, lastExit: null },
				{ label: "com.flow-harness.tasks-digest.evening", name: "evening reminder", loaded: false, lastExit: null },
			],
			dailyBrief: { path: brief, modifiedAt: "2026-11-30T04:31:00.000Z" },
			fathomPollLog: { path: log, modifiedAt: "2026-12-01T07:00:00.000Z" },
		});
		expect(JSON.stringify(value)).not.toMatch(/must-not-appear|not-a-secret|invoice/u);

		const text = await m.run([...synced(m), "--format", "text"]);
		expect(text.failed).toBe(false);
		const lines = text.text.split("\n");
		expect(lines).toContain("Healthy: yes");
		expect(lines).toContain("Service reachable and authorised: yes");
		expect(lines).toContain("Last successful sync: 2026-12-01T06:55:00.000Z");
		expect(lines).toContain("Queue: 0");
		expect(lines).toContain("Rejected: 0");
		expect(lines).toContain("Mac cache revision: 2");
		expect(lines).toContain("Service revision: 7");
		expect(lines).toContain("Service reminders: on");
		expect(lines).toContain("Reminder 2026-12-01 morning desktop: sent 2026-12-01T07:05:00.000Z");
		expect(lines).toContain("Job morning reminder: last exit 0");
		expect(lines).toContain("Job midday reminder: not loaded");
	});

	it("is healthy with no sync set up and nothing installed, and says so", async () => {
		const m = machine();
		m.state.launchctl = "unsupported";
		const { failed, value } = await m.json(["health", "--home-root", m.home]);
		expect(failed).toBe(false);
		expect(value).toMatchObject({
			ok: true,
			healthy: true,
			warnings: [],
			sync: { configured: false, serviceCheck: "not_configured", lastSuccessfulSyncAt: null, heldBack: null },
			cache: { revision: null },
			service: null,
			reminders: { entries: [], plists: [] },
			dailyBrief: null,
			fathomPollLog: null,
		});
		expect((value.jobs as Array<{ loaded: unknown }>).every((job) => job.loaded === null)).toBe(true);
	});

	it("exits 1 when the service check fails: not reachable, the token is refused, or the config is not valid", async () => {
		const m = machine();
		const args = synced(m);
		m.state.get = async () => {
			throw new Error("connect ECONNREFUSED");
		};
		const down = await m.json(args);
		expect(down.failed).toBe(true);
		expect(down.value).toMatchObject({
			ok: false,
			healthy: false,
			problems: ["service_check_failed"],
			sync: { serviceCheck: "failing", reason: "unreachable", heldBack: null },
			service: { reachable: false, revision: null },
		});
		expect((await m.run([...args, "--format", "text"])).text.split("\n").slice(0, 2)).toEqual([
			"Healthy: no (service_check_failed)",
			"Service reachable and authorised: no (unreachable)",
		]);

		writeFileSync(join(m.home, "token"), "another-token-for-the-401-case\n");
		m.state.get = service;
		expect((await m.json(args)).value).toMatchObject({
			healthy: false,
			sync: { serviceCheck: "failing", reason: "http_401" },
			service: { reachable: true, revision: null, build: "abc1234" },
		});
		m.state.get = async () => ({ status: 502, body: undefined });
		expect((await m.json(args)).value).toMatchObject({ sync: { reason: "health_http_502" } });

		const config = join(m.home, "bad-sync.json");
		writeFileSync(config, "{ not json");
		const invalid = await m.json(["health", "--home-root", m.home, "--sync-config", config]);
		expect(invalid.failed).toBe(true);
		expect(invalid.value).toMatchObject({
			problems: ["service_check_failed"],
			sync: { reason: "sync_config_invalid" },
		});
	});

	it("exits 1 when the queue has rejected items, and when changes are held back", async () => {
		const m = machine();
		await m.seed();
		writeFileSync(
			defaultRejectedPath(m.file),
			JSON.stringify({
				version: 1,
				items: [
					{
						mutation: { op: "add", fields: { title: "x" } },
						code: "invalid_title",
						message: "",
						at: "2026-12-01T06:00:00.000Z",
					},
				],
			}),
		);
		const args = synced(m);
		m.state.get = async (url, token) =>
			url.endsWith("/v1/health")
				? { status: 200, body: { ok: true, api: 2, build: "old", capabilities: [] } }
				: service(url, token);
		writeQueue(defaultQueuePath(m.file), {
			version: 1,
			items: [
				{ op: "add", fields: { title: "First" } },
				{ op: "edit", id: "00000000-0000-4000-8000-000000000001", set: { title: "Second" } },
				{ op: "add", fields: { title: "Third" } },
			],
		} as Parameters<typeof writeQueue>[1]);
		const { failed, value } = await m.json(args);
		expect(failed).toBe(true);
		expect(value).toMatchObject({
			healthy: false,
			problems: ["rejected_changes", "held_back_changes"],
			sync: { serviceCheck: "ok", queue: 3, rejected: 1, heldBack: { count: 2, missing: ["edit"] } },
			service: { reminders: null },
		});
		expect((await m.run([...args, "--format", "text"])).text).toContain("Held back: 2 (needs edit)");
	});

	it("exits 1 when the last run of a reminder job failed, and not for another job", async () => {
		const m = machine();
		m.state.launchctl = `-\t1\t${DAILY}\n-\t78\t${FATHOM}\n`;
		const other = await m.json(["health", "--home-root", m.home]);
		expect(other.failed).toBe(false);
		expect(other.value).toMatchObject({ healthy: true });
		m.state.launchctl = `-\t0\t${DAILY}\n-\t1\t${MORNING}\n`;
		const { failed, value } = await m.json(["health", "--home-root", m.home]);
		expect(failed).toBe(true);
		expect(value).toMatchObject({ ok: false, healthy: false, problems: ["reminder_job_failed"] });
		expect(
			(value.jobs as Array<{ label: string; lastExit: number }>).find((job) => job.label === MORNING)?.lastExit,
		).toBe(1);
		expect((await m.run(["health", "--home-root", m.home, "--format", "text"])).text).toContain(
			"Job morning reminder: last exit 1",
		);
	});

	it("exits 1 when the reminder state file cannot be read, and takes each path from its option", async () => {
		const m = machine();
		const stateFile = join(m.home, "state.json");
		writeFileSync(stateFile, "{ broken");
		const brief = join(m.home, "briefs", "2026", "Dec", "01-daily-brief.md");
		mkdirSync(join(brief, ".."), { recursive: true });
		writeFileSync(brief, "# brief");
		const log = join(m.home, "poll.log");
		writeFileSync(log, "x");
		const agents = join(m.home, "agents");
		mkdirSync(agents);
		writeFileSync(join(agents, "com.flow-harness.tasks-digest.evening.plist"), "<plist/>");
		const { failed, value } = await m.json([
			"health",
			"--home-root",
			m.home,
			"--reminders-state",
			stateFile,
			"--brief-directory",
			join(m.home, "briefs"),
			"--fathom-log",
			log,
			"--launch-agents-directory",
			agents,
		]);
		expect(failed).toBe(true);
		expect(value).toMatchObject({
			// The evening plist is there and launchd has not loaded it. That is a problem too.
			problems: ["reminder_plist_not_loaded", "reminders_state_unreadable"],
			reminders: { stateFile, entries: null, plists: [join(agents, "com.flow-harness.tasks-digest.evening.plist")] },
			dailyBrief: { path: brief },
			fathomPollLog: { path: log },
		});
	});

	it("exits 1 when a reminder plist exists and its job is not loaded", async () => {
		const m = machine();
		const agents = join(m.home, "Library", "LaunchAgents");
		mkdirSync(agents, { recursive: true });
		writeFileSync(join(agents, `${MORNING}.plist`), "<plist/>");
		m.state.launchctl = `-\t0\t${DAILY}\n`;
		const { failed, value } = await m.json(["health", "--home-root", m.home]);
		expect(failed).toBe(true);
		expect(value).toMatchObject({ problems: ["reminder_plist_not_loaded"] });
		// Loaded: healthy again. Where launchd cannot be asked, nothing is claimed.
		m.state.launchctl = `-\t0\t${MORNING}\n`;
		expect((await m.json(["health", "--home-root", m.home])).value).toMatchObject({ healthy: true });
		m.state.launchctl = "unsupported";
		expect((await m.json(["health", "--home-root", m.home])).value).toMatchObject({ healthy: true });
	});

	it("exits 1 for a reminder that failed, and only warns for one that is unconfirmed", async () => {
		const m = machine();
		await m.seed();
		m.state.fail.push = { code: "ntfy_timed_out", delivery: "unknown" };
		await m.run(m.digest("--slot", "morning", "--send", "--channels", "push"));
		const warned = await m.json(["health", "--home-root", m.home]);
		expect(warned.failed).toBe(false);
		expect(warned.value).toMatchObject({ healthy: true, problems: [], warnings: ["reminder_unconfirmed"] });
		const text = (await m.run(["health", "--home-root", m.home, "--format", "text"])).text.split("\n");
		expect(text).toContain("Warning: reminder_unconfirmed");
		expect(text).toContain(
			"Reminder 2026-12-01 morning push: unconfirmed 2026-12-01T07:05:00.000Z (ntfy_timed_out), not sent again",
		);

		// The desktop reminder is refused 10 times, one minute apart.
		m.state.fail.desktop = { code: "no_display", delivery: "none" };
		for (let minute = 6; minute < 16; minute += 1) {
			m.state.at = lagos(`08:${String(minute).padStart(2, "0")}`);
			await m.run(m.digest("--slot", "morning", "--send"));
		}
		const failed = await m.json(["health", "--home-root", m.home]);
		expect(failed.failed).toBe(true);
		expect(failed.value).toMatchObject({ healthy: false, problems: ["reminder_failed"] });
		expect((await m.run(["health", "--home-root", m.home, "--format", "text"])).text).toContain(
			"Reminder 2026-12-01 morning desktop: failed (no_display, 10 attempts)",
		);
		const status = await m.json(["reminders", "status", "--tasks-file", m.file]);
		expect(
			(status.value.entries as Array<{ channel: string; status: string }>).map(
				(entry) => `${entry.channel} ${entry.status}`,
			),
		).toEqual(["desktop failed", "push unconfirmed"]);
	});

	it("reports a reminder that is missing 30 minutes after the local time of a loaded job", async () => {
		const m = machine();
		await m.seed();
		const loaded = `-\t0\t${MORNING}\n-\t0\tcom.flow-harness.tasks-digest.midday\n`;
		m.state.launchctl = loaded;
		// 08:30 on Lagos time: 30 minutes is not more than 30 minutes.
		m.state.at = lagos("08:30");
		expect((await m.json(["health", "--home-root", m.home])).value).toMatchObject({
			healthy: true,
			reminders: { missing: [] },
		});
		m.state.at = lagos("08:31");
		const late = await m.json(["health", "--home-root", m.home]);
		expect(late.failed).toBe(true);
		expect(late.value).toMatchObject({ problems: ["reminder_missing"], reminders: { missing: ["morning"] } });
		expect((await m.run(["health", "--home-root", m.home, "--format", "text"])).text).toContain(
			"Reminder missing today: morning",
		);
		// The reminder is sent: nothing is missing. The evening job is not loaded, so it is never missing.
		await m.run(m.digest("--slot", "morning", "--send", "--scheduled"));
		m.state.at = lagos("12:59");
		expect((await m.json(["health", "--home-root", m.home])).value).toMatchObject({ healthy: true });
		m.state.at = lagos("23:00");
		expect((await m.json(["health", "--home-root", m.home])).value).toMatchObject({
			problems: ["reminder_missing"],
			reminders: { missing: ["midday"] },
		});
	});

	it("uses the time zone of the machine for a missing reminder, and warns when it is not Lagos", async () => {
		// Dubai, UTC+4. The jobs start at 08:00, 13:00 and 18:30 Dubai time.
		const dubai = machine();
		await dubai.seed();
		dubai.state.offset = 240;
		dubai.state.launchctl = `-\t0\t${MORNING}\n`;
		// 08:20 in Dubai: the job is not yet 30 minutes late.
		dubai.state.at = new Date("2026-12-01T04:20:00Z");
		const early = await dubai.json(["health", "--home-root", dubai.home]);
		expect(early.failed).toBe(false);
		expect(early.value).toMatchObject({
			healthy: true,
			warnings: ["timezone_not_lagos"],
			machine: { utcOffsetMinutes: 240, lagosTime: false },
		});
		expect((await dubai.run(["health", "--home-root", dubai.home, "--format", "text"])).text).toContain(
			"Time zone: UTC offset 240 minutes, not Africa/Lagos.",
		);
		// 08:40 in Dubai is 05:40 in Lagos. The job did not record anything: missing.
		dubai.state.at = new Date("2026-12-01T04:40:00Z");
		expect((await dubai.json(["health", "--home-root", dubai.home])).value).toMatchObject({
			problems: ["reminder_missing"],
			reminders: { missing: ["morning"] },
		});
		// The scheduled job sends. Health is then good.
		await dubai.run(dubai.digest("--slot", "morning", "--send", "--scheduled"));
		expect((await dubai.json(["health", "--home-root", dubai.home])).value).toMatchObject({ healthy: true });

		// New York, UTC-5. At 19:10 local on 1 December it is 01:10 in Lagos on 2 December.
		const ny = machine();
		await ny.seed();
		ny.state.offset = -300;
		ny.state.launchctl = "-\t0\tcom.flow-harness.tasks-digest.evening\n";
		ny.state.at = new Date("2026-12-01T23:30:00Z");
		await ny.run(ny.digest("--slot", "evening", "--send", "--scheduled"));
		ny.state.at = new Date("2026-12-02T00:10:00Z");
		const good = await ny.json(["health", "--home-root", ny.home]);
		expect(good.value).toMatchObject({ healthy: true, warnings: ["timezone_not_lagos"], reminders: { missing: [] } });
		// Without the send, the evening reminder of the local day is missing.
		const none = machine();
		none.state.offset = -300;
		none.state.launchctl = "-\t0\tcom.flow-harness.tasks-digest.evening\n";
		none.state.at = new Date("2026-12-02T00:10:00Z");
		expect((await none.json(["health", "--home-root", none.home])).value).toMatchObject({
			problems: ["reminder_missing"],
			reminders: { missing: ["evening"] },
		});
	});
});

describe("the reminders of the server, seen from the Mac", () => {
	const TOKEN = "test-token-not-a-secret-for-unit-tests";
	type Entry = Record<string, unknown>;
	/** A service that offers the status route and answers with `entries`. */
	const server = (m: ReturnType<typeof machine>, entries: ReadonlyArray<Entry>, enabled = true) => {
		const tokenFile = join(m.home, "token");
		writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
		const asked: string[] = [];
		m.state.get = async (url, token) => {
			asked.push(`${url.replace("https://tasks.example.test", "")}${token === undefined ? "" : " +token"}`);
			if (url.endsWith("/v1/health"))
				return {
					status: 200,
					body: {
						ok: true,
						api: 2,
						build: "abc1234",
						capabilities: ["edit", "promote", "reminders", "reminders-status"],
						reminders: { enabled },
					},
				};
			if (token !== TOKEN) return { status: 401, body: { ok: false } };
			if (url.endsWith("/v1/reminders/status"))
				return {
					status: 200,
					body: {
						ok: true,
						enabled,
						day: "2026-12-01",
						slots: { morning: "08:00", midday: "13:00", evening: "18:30" },
						entries,
					},
				};
			return { status: 200, body: { ok: true, revision: 7, items: [] } };
		};
		return { asked, sync: ["--endpoint", "https://tasks.example.test", "--token-file", tokenFile] };
	};
	const entry = (day: string, slot: string, status: string, more: Entry = {}): Entry => ({
		key: `${day}:${slot}:push`,
		day,
		slot,
		channel: "push",
		status,
		...more,
	});
	const sentToday = entry("2026-12-01", "morning", "sent", { at: "2026-12-01T07:00:00.000Z" });

	it("health shows the server entries beside the Mac entries, and is healthy when every push was sent", async () => {
		const m = machine();
		const s = server(m, [sentToday]);
		const { failed, value } = await m.json(["health", "--home-root", m.home, ...s.sync]);
		expect(failed).toBe(false);
		expect(value).toMatchObject({
			healthy: true,
			problems: [],
			warnings: [],
			service: { reminders: { enabled: true }, reminderStatus: { entries: [sentToday], missing: [] } },
		});
		expect(s.asked).toEqual(["/v1/health", "/v1/tasks +token", "/v1/reminders/status +token"]);
		const text = (await m.run(["health", "--home-root", m.home, ...s.sync, "--format", "text"])).text.split("\n");
		expect(text).toContain("Server reminder 2026-12-01 morning push: sent 2026-12-01T07:00:00.000Z");
	});

	it("health is unhealthy for a failed push, warns for an unconfirmed one, and keeps only checked values", async () => {
		const m = machine();
		const s = server(m, [
			entry("2026-11-30", "evening", "failed", {
				code: "ntfy_http_401",
				attempts: 10,
				at: "2026-11-30T17:39:00.000Z",
			}),
			entry("2026-12-01", "morning", "unconfirmed", {
				code: "ntfy_certificate_refused",
				at: "2026-12-01T07:00:00.000Z",
				// A server cannot pass other text through this report.
				title: "Pay the cloud invoice",
				topic: "tasks-9f2c",
			}),
			{ key: "not a key", status: "sent" },
			entry("2026-12-01", "midday", "exploded"),
			entry("2026-11-29", "morning", "failed", { code: "Free Text With Spaces" }),
		]);
		const { failed, value } = await m.json(["health", "--home-root", m.home, ...s.sync]);
		expect(failed).toBe(true);
		expect(value).toMatchObject({
			healthy: false,
			problems: ["server_reminder_failed"],
			warnings: ["server_reminder_unconfirmed"],
		});
		const entries = (value.service as { reminderStatus: { entries: Entry[] } }).reminderStatus.entries;
		expect(entries).toEqual([
			entry("2026-11-30", "evening", "failed", {
				code: "ntfy_http_401",
				attempts: 10,
				at: "2026-11-30T17:39:00.000Z",
			}),
			entry("2026-12-01", "morning", "unconfirmed", {
				code: "ntfy_certificate_refused",
				at: "2026-12-01T07:00:00.000Z",
			}),
			entry("2026-11-29", "morning", "failed"),
		]);
		expect(JSON.stringify(value)).not.toMatch(/invoice|tasks-9f2c|Free Text/u);
		const text = (await m.run(["health", "--home-root", m.home, ...s.sync, "--format", "text"])).text.split("\n");
		expect(text).toContain("Server reminder 2026-11-30 evening push: failed (ntfy_http_401, 10 attempts)");
		expect(text).toContain(
			"Server reminder 2026-12-01 morning push: unconfirmed 2026-12-01T07:00:00.000Z (ntfy_certificate_refused), not sent again",
		);
		expect(text).toContain("Warning: server_reminder_unconfirmed");
	});

	it("health reports a push that is missing 30 minutes after its Lagos time, only when the server has reminders on", async () => {
		const m = machine();
		const s = server(m, []);
		m.state.at = lagos("08:30");
		expect((await m.json(["health", "--home-root", m.home, ...s.sync])).value).toMatchObject({ healthy: true });
		m.state.at = lagos("08:31");
		const late = await m.json(["health", "--home-root", m.home, ...s.sync]);
		expect(late.failed).toBe(true);
		expect(late.value).toMatchObject({
			problems: ["server_reminder_missing"],
			service: { reminderStatus: { missing: ["morning"] } },
		});
		expect((await m.run(["health", "--home-root", m.home, ...s.sync, "--format", "text"])).text).toContain(
			"Server reminder missing today: morning",
		);
		// The Lagos clock counts, whatever the zone of the Mac.
		m.state.offset = -300;
		expect((await m.json(["health", "--home-root", m.home, ...s.sync])).value).toMatchObject({
			problems: ["server_reminder_missing"],
		});
		m.state.offset = 60;
		// An entry of any status is not missing. A skipped empty midday counts.
		m.state.at = lagos("14:00");
		server(m, [sentToday, entry("2026-12-01", "midday", "skipped", { reason: "empty" })]);
		expect((await m.json(["health", "--home-root", m.home, ...s.sync])).value).toMatchObject({ healthy: true });
		// Reminders are off on the server: nothing is expected.
		server(m, [], false);
		expect((await m.json(["health", "--home-root", m.home, ...s.sync])).value).toMatchObject({
			healthy: true,
			service: { reminders: { enabled: false }, reminderStatus: { entries: [], missing: [] } },
		});
	});

	it("health is not healthy when the service offers the status route and the route gives no status", async () => {
		const m = machine();
		const s = server(m, [sentToday]);
		const answer = m.state.get;
		// The service cannot read its reminder state: the status route fails, and the other routes answer.
		const broken = (status: () => Promise<{ status: number; body: unknown }>) => {
			m.state.get = async (url, token) => (url.endsWith("/v1/reminders/status") ? status() : answer(url, token));
		};
		for (const status of [
			async () => ({ status: 500, body: { ok: false, error: "internal_error" } }),
			async () => ({ status: 200, body: { ok: false } }),
			async () => Promise.reject(new Error("connection reset")),
		]) {
			broken(status);
			const { failed, value } = await m.json(["health", "--home-root", m.home, ...s.sync]);
			expect(failed).toBe(true);
			expect(value).toMatchObject({
				healthy: false,
				problems: ["server_reminder_status_unavailable"],
				sync: { serviceCheck: "ok" },
				service: { reachable: true, revision: 7, reminderStatus: null },
			});
		}
		const text = (await m.run(["health", "--home-root", m.home, ...s.sync, "--format", "text"])).text.split("\n");
		expect(text).toContain("Healthy: no (server_reminder_status_unavailable)");
		expect(text).toContain("Server reminder state: offered by this service, and the status route gave no status");
		expect(text).not.toContain("Server reminder state: not offered by this service");
		// A service that does not offer the route is healthy, and the report says that it is not offered.
		m.state.get = async (url, token) =>
			url.endsWith("/v1/health")
				? { status: 200, body: { ok: true, api: 2, capabilities: ["edit", "promote"] } }
				: answer(url, token);
		expect((await m.json(["health", "--home-root", m.home, ...s.sync])).value).toMatchObject({ healthy: true });
		expect((await m.run(["health", "--home-root", m.home, ...s.sync, "--format", "text"])).text).toContain(
			"Server reminder state: not offered by this service",
		);
	});

	it("reminders status --server prints the server entries, and fails when the service does not give them", async () => {
		const m = machine();
		const s = server(m, [
			sentToday,
			entry("2026-12-01", "midday", "retrying", { code: "ntfy_http_401", attempts: 3 }),
		]);
		const { failed, value } = await m.json(["reminders", "status", "--server", ...s.sync]);
		expect(failed).toBe(false);
		expect(value).toEqual({
			ok: true,
			source: "server",
			enabled: true,
			day: "2026-12-01",
			entries: [sentToday, entry("2026-12-01", "midday", "retrying", { code: "ntfy_http_401", attempts: 3 })],
		});
		expect(s.asked).toEqual(["/v1/reminders/status +token"]);
		// An older service has no such route.
		m.state.get = async () => ({ status: 404, body: { ok: false, error: "not_found" } });
		const old = await m.json(["reminders", "status", "--server", ...s.sync]);
		expect(old.failed).toBe(true);
		expect(old.value).toMatchObject({ ok: false, error: "server_reminders_unavailable" });
		// Without sync settings there is no server to ask.
		const none = await m.json(["reminders", "status", "--server"]);
		expect(none.value).toMatchObject({ ok: false, error: "sync_unconfigured" });
	});

	it("the morning digest names a push that failed on the server today or yesterday", async () => {
		const m = machine();
		await m.seed();
		const s = server(m, [
			entry("2026-11-29", "morning", "failed", { code: "ntfy_http_403" }),
			entry("2026-11-30", "evening", "failed", { code: "ntfy_http_401", attempts: 10 }),
			entry("2026-12-01", "morning", "unconfirmed", { code: "ntfy_timed_out" }),
		]);
		// The digest syncs first, through the global fetch. Here that sync fails at once, with no network.
		vi.stubGlobal("fetch", async () => {
			throw new TypeError("fetch failed");
		});
		const args = ["digest", "--tasks-file", m.file, "--owner-names", "Julian Duru", "--slot", "morning", ...s.sync];
		const text = (await m.run(args)).text.split("\n");
		expect(text.filter((line) => line.startsWith("Needs a look"))).toEqual([
			"Needs a look: 1 phone reminder failed on the server (ntfy_http_401).",
		]);
		const asJson = await m.json([...args, "--format", "json"]);
		expect((asJson.value.push as { body: string }).body.split("\n").at(-1)).toMatch(
			/1 phone reminder failed on the server \(ntfy_http_401\)$/u,
		);
		// A service that cannot be asked adds nothing here. The failed sync has its own line.
		m.state.get = async () => {
			throw new Error("down");
		};
		expect((await m.run(args)).text).not.toContain("phone reminder");
		// The other slots do not ask.
		const midday = (await m.run([...args.slice(0, 5), "--slot", "midday", ...s.sync])).text;
		expect(midday).not.toContain("Needs a look");
		vi.unstubAllGlobals();
	});
});

describe("reminder states that are worked out at the time of the read", () => {
	it("shows a desktop key with a refused attempt as failed when its slot is over, and health is then unhealthy", async () => {
		const m = machine();
		await m.seed();
		// The morning job runs once. The desktop notifier refuses, and no later run records the failure.
		m.state.fail.desktop = { code: "no_display", delivery: "none" };
		await m.run(m.digest("--slot", "morning", "--send", "--scheduled"));
		const before = readFileSync(m.stateFile, "utf8");
		const statusAt = async (time: string, day = "2026-12-01") => {
			m.state.at = lagos(time, day);
			const { value } = await m.json(["reminders", "status", "--tasks-file", m.file]);
			return (value.entries as Array<{ status: string; code?: string; attempts?: number }>)[0];
		};
		expect(await statusAt("12:59")).toMatchObject({ status: "retrying", code: "no_display", attempts: 1 });
		expect((await m.json(["health", "--home-root", m.home])).value).toMatchObject({ healthy: true });
		expect(await statusAt("13:00")).toMatchObject({ status: "failed", code: "no_display", attempts: 1 });
		const health = await m.json(["health", "--home-root", m.home]);
		expect(health.failed).toBe(true);
		expect(health.value).toMatchObject({ problems: ["reminder_failed"] });
		expect((await m.run(["health", "--home-root", m.home, "--format", "text"])).text).toContain(
			"Reminder 2026-12-01 morning desktop: failed (no_display, 1 attempt)",
		);
		expect(await statusAt("09:00", "2026-12-02")).toMatchObject({ status: "failed" });
		// The read never writes.
		expect(readFileSync(m.stateFile, "utf8")).toBe(before);
	});

	it("shows a send that never recorded a result as unconfirmed after 2 minutes, with a warning", async () => {
		const m = machine();
		mkdirSync(join(m.home, ".harnessy", "portal"), { recursive: true });
		const content = JSON.stringify({
			version: 1,
			entries: { "2026-12-01:morning:desktop": { snapshotId: "abc", inFlight: "2026-12-01T07:05:00.000Z" } },
		});
		writeFileSync(m.stateFile, content);
		m.state.at = lagos("08:06");
		expect(
			((await m.json(["reminders", "status", "--tasks-file", m.file])).value.entries as unknown[])[0],
		).toMatchObject({
			status: "in_progress",
		});
		m.state.at = lagos("08:08");
		expect(
			((await m.json(["reminders", "status", "--tasks-file", m.file])).value.entries as unknown[])[0],
		).toMatchObject({
			status: "unconfirmed",
			code: "interrupted",
		});
		const health = await m.json(["health", "--home-root", m.home]);
		expect(health.failed).toBe(false);
		expect(health.value).toMatchObject({ healthy: true, warnings: ["reminder_unconfirmed"] });
		expect(readFileSync(m.stateFile, "utf8")).toBe(content);
	});
});

describe("task ntfy settings on the Mac", () => {
	const env = {
		HARNESSY_TASKS_NTFY_URL: "https://ntfy.example.com",
		HARNESSY_TASKS_NTFY_TOPIC: "tasks-9f2c",
		HARNESSY_TASKS_NTFY_TOKEN_FILE: "/secrets/ntfy.token",
	};

	it("needs all three settings, with the rules of the server, and never reads the general ntfy settings", () => {
		expect(tasksPushTarget(env)).toEqual({
			topicUrl: "https://ntfy.example.com/tasks-9f2c",
			tokenFile: "/secrets/ntfy.token",
		});
		for (const name of Object.keys(env)) expect(tasksPushTarget({ ...env, [name]: " " })).toBeUndefined();
		for (const url of ["http://ntfy.example.com", "https://user:pw@ntfy.example.com", "http://ntfy:80", "ntfy"])
			expect(tasksPushTarget({ ...env, HARNESSY_TASKS_NTFY_URL: url })).toBeUndefined();
		expect(tasksPushTarget({ ...env, HARNESSY_TASKS_NTFY_TOPIC: "a/b" })).toBeUndefined();
		// The general Harnessy ntfy settings are for fixed text. They do not turn the task push on.
		expect(
			tasksPushTarget({
				HSY_NOTIFY_NTFY_URL: "https://ntfy.sh/general",
				HSY_NOTIFY_NTFY_TOKEN: "tk_abcdefghijklmnop",
			}),
		).toBeUndefined();
		const source = readFileSync(new URL("../src/jarvis/tasks/reminder-senders.ts", import.meta.url), "utf8");
		expect(source).not.toMatch(/config\.ntfy|\.ntfy\b|webhook/u);
	});
});
