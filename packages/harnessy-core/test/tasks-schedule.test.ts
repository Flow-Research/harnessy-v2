import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
	installTasksDigestSchedule,
	planTasksDigestSchedule,
	TASKS_DIGEST_LAUNCH_AGENT_LABELS,
	TASKS_DIGEST_PATH,
	TASKS_DIGEST_TIMEZONE_NOTE,
} from "../src/jarvis/tasks/index.ts";
import { describeJobSchedule, JOB_SCHEDULES } from "../src/read-model/job-schedules.ts";
import { PORTAL_SERVICE_LABELS } from "../src/read-model/service-health.ts";

const roots: string[] = [];
afterEach(() => {
	for (const value of roots.splice(0)) rmSync(value, { recursive: true, force: true });
});

const machine = () => {
	const home = mkdtempSync(join(tmpdir(), "harnessy-tasks-schedule-"));
	roots.push(home);
	const options = {
		nodePath: join(home, "node"),
		cliPath: join(home, "cli.js"),
		homeRoot: home,
		launchAgentsDirectory: join(home, "Library", "LaunchAgents"),
		now: new Date("2026-12-01T10:00:00.000Z"),
	};
	writeFileSync(options.nodePath, "node");
	writeFileSync(options.cliPath, "cli");
	return { home, options };
};

const strings = (content: string, key: string): string[] => {
	const block = new RegExp(`<key>${key}</key>\\s*<array>([\\s\\S]*?)</array>`, "u").exec(content)?.[1] ?? "";
	return [...block.matchAll(/<string>([^<]*)<\/string>/gu)].map((match) => match[1]!);
};
const value = (content: string, key: string): string | undefined =>
	new RegExp(`<key>${key}</key>\\s*<(?:string|integer)>([^<]*)</(?:string|integer)>`, "u").exec(content)?.[1];

describe("task reminder schedule", () => {
	it("plans three LaunchAgents at 08:00, 13:00 and 18:30 and writes nothing", () => {
		const { home, options } = machine();
		const files = planTasksDigestSchedule(options);
		expect(files.map((file) => [file.label, file.slot, file.time])).toEqual([
			["com.flow-harness.tasks-digest.morning", "morning", "08:00"],
			["com.flow-harness.tasks-digest.midday", "midday", "13:00"],
			["com.flow-harness.tasks-digest.evening", "evening", "18:30"],
		]);
		expect(files.map((file) => file.label)).toEqual([...TASKS_DIGEST_LAUNCH_AGENT_LABELS]);
		for (const file of files) {
			expect(file.path).toBe(join(home, "Library", "LaunchAgents", `${file.label}.plist`));
			expect(value(file.content, "Label")).toBe(file.label);
			expect(strings(file.content, "ProgramArguments")).toEqual([
				options.nodePath,
				options.cliPath,
				"jarvis",
				"tasks",
				"digest",
				"--slot",
				file.slot,
				"--send",
				"--scheduled",
				"--channels",
				"desktop",
			]);
			expect([value(file.content, "Hour"), value(file.content, "Minute")].map(Number)).toEqual(
				file.time.split(":").map(Number),
			);
			// terminal-notifier is a Homebrew program. The PATH is fixed and not taken from this process.
			expect(value(file.content, "PATH")).toBe(TASKS_DIGEST_PATH);
			expect(TASKS_DIGEST_PATH.split(":")[0]).toBe("/opt/homebrew/bin");
			expect(value(file.content, "HOME")).toBe(home);
			// The same logs directory as the Fathom job: ~/.harnessy/jarvis/logs/<label>.log.
			const log = join(home, ".harnessy", "jarvis", "logs", `${file.label}.log`);
			expect(file.logPath).toBe(log);
			expect(value(file.content, "StandardOutPath")).toBe(log);
			expect(value(file.content, "StandardErrorPath")).toBe(log);
			expect(file.content).toMatch(/<key>RunAtLoad<\/key>\s*<false\/>/u);
			expect(file.content).not.toContain("--force");
			expect(file.content).not.toContain("push");
		}
		expect(readdirSync(home).sort()).toEqual(["cli.js", "node"]);
		expect(TASKS_DIGEST_TIMEZONE_NOTE).toContain("time zone of this Mac");
	});

	it("escapes XML in paths and refuses paths that are not absolute or do not exist", () => {
		const { home, options } = machine();
		const odd = join(home, "a&b <c>");
		mkdirSync(odd);
		writeFileSync(join(odd, "cli.js"), "cli");
		const content = planTasksDigestSchedule({ ...options, cliPath: join(odd, "cli.js") })[0]!.content;
		expect(content).toContain("a&amp;b &lt;c&gt;/cli.js");
		expect(() => planTasksDigestSchedule({ ...options, cliPath: join(home, "missing.js") })).toThrow(
			"V2 CLI path is not an existing absolute path",
		);
		expect(() => planTasksDigestSchedule({ ...options, nodePath: "node" })).toThrow("Node path");
		expect(() => planTasksDigestSchedule({ ...options, launchAgentsDirectory: "LaunchAgents" })).toThrow(
			"LaunchAgents directory must be absolute.",
		);
	});

	it("installs the three files, makes a backup of a file that exists, and touches no other job", () => {
		const { home, options } = machine();
		const launch = options.launchAgentsDirectory;
		mkdirSync(launch, { recursive: true });
		const morning = join(launch, "com.flow-harness.tasks-digest.morning.plist");
		const other = join(launch, "com.flow-harness.meeting-fathom-poll.plist");
		writeFileSync(morning, "old morning plist");
		writeFileSync(other, "another job");
		const result = installTasksDigestSchedule(options);
		expect(result.applied).toBe(true);
		expect(result.backedUp).toEqual([morning]);
		const backup = join(home, ".harnessy", "jarvis", "backups", "2026-12-01T10-00-00-000Z", "LaunchAgents");
		expect(result.backupDirectory).toBe(backup);
		expect(readFileSync(join(backup, "com.flow-harness.tasks-digest.morning.plist"), "utf8")).toBe(
			"old morning plist",
		);
		expect(readdirSync(backup).sort()).toEqual(["com.flow-harness.tasks-digest.morning.plist", "rollback.json"]);
		expect(JSON.parse(readFileSync(join(backup, "rollback.json"), "utf8"))).toMatchObject({
			labels: [...TASKS_DIGEST_LAUNCH_AGENT_LABELS],
			backedUp: [morning],
		});
		expect(readdirSync(launch).sort()).toEqual([
			"com.flow-harness.meeting-fathom-poll.plist",
			"com.flow-harness.tasks-digest.evening.plist",
			"com.flow-harness.tasks-digest.midday.plist",
			"com.flow-harness.tasks-digest.morning.plist",
		]);
		expect(readFileSync(other, "utf8")).toBe("another job");
		for (const file of result.files) {
			expect(readFileSync(file.path, "utf8")).toBe(file.content);
			expect(statSync(file.path).mode & 0o777).toBe(0o600);
		}
		expect(existsSync(join(home, ".harnessy", "jarvis", "logs"))).toBe(true);
		// A second install replaces the files and makes a backup of all three.
		const again = installTasksDigestSchedule({ ...options, now: new Date("2026-12-01T11:00:00.000Z") });
		expect(again.backedUp).toHaveLength(3);
	});

	it("never runs launchctl or another program", () => {
		const source = readFileSync(new URL("../src/jarvis/tasks/schedule.ts", import.meta.url), "utf8");
		expect(source).not.toMatch(/child_process|spawn|exec\(|execFile/u);
		expect(source.match(/launchctl/gu)?.length).toBeGreaterThan(0);
		// Each mention of launchctl is in a comment, or in the text that install prints.
		for (const line of source.split("\n").filter((entry) => entry.includes("launchctl")))
			expect([line, /^(\*|")/u.test(line.trim())]).toEqual([line, true]);
	});

	it("is known to the portal job tables with the same times as the plists", () => {
		const { options } = machine();
		for (const file of planTasksDigestSchedule(options)) {
			const schedule = JOB_SCHEDULES[file.label];
			expect(schedule).toEqual({
				kind: "calendar",
				hour: Number(value(file.content, "Hour")),
				minute: Number(value(file.content, "Minute")),
				weekday: null,
			});
			expect(describeJobSchedule(schedule!)).toBe(`${file.time} daily`);
			expect(PORTAL_SERVICE_LABELS).toContain(file.label);
		}
	});
});
