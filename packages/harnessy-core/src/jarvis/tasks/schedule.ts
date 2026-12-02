/**
 * The three LaunchAgents that show the task reminder on this Mac.
 *
 * Each job runs `harnessy jarvis tasks digest --slot <slot> --send --scheduled
 * --channels desktop`. `planTasksDigestSchedule` only renders the files.
 * `installTasksDigestSchedule` writes them and makes a backup of each file
 * that it replaces. No function here runs `launchctl`: to load a job is a
 * separate step that a person does by hand.
 *
 * launchd reads `StartCalendarInterval` in the time zone of the machine. The
 * times below are correct only when the Mac is set to Africa/Lagos time.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

export const TASKS_DIGEST_SLOTS = ["morning", "midday", "evening"] as const;
export type TasksDigestSlot = (typeof TASKS_DIGEST_SLOTS)[number];

/** The scheduled time of each reminder, as wall-clock time in Africa/Lagos. */
export const TASKS_DIGEST_SLOT_TIMES: Readonly<
	Record<TasksDigestSlot, { readonly hour: number; readonly minute: number }>
> = {
	morning: { hour: 8, minute: 0 },
	midday: { hour: 13, minute: 0 },
	evening: { hour: 18, minute: 30 },
};

export const TASKS_DIGEST_LAUNCH_AGENT_PREFIX = "com.flow-harness.tasks-digest";
export const tasksDigestLabel = (slot: TasksDigestSlot): string => `${TASKS_DIGEST_LAUNCH_AGENT_PREFIX}.${slot}`;
export const TASKS_DIGEST_LAUNCH_AGENT_LABELS: ReadonlyArray<string> = TASKS_DIGEST_SLOTS.map(tasksDigestLabel);

/** terminal-notifier is a Homebrew program, so its directory comes first. Nothing is taken from the caller's PATH. */
export const TASKS_DIGEST_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export const TASKS_DIGEST_TIMEZONE_NOTE =
	"launchd uses the time zone of this Mac. 08:00, 13:00 and 18:30 are Africa/Lagos times only when the Mac is set to Africa/Lagos. In another zone each job still sends, at that time of the zone.";

/** What `install` prints after it wrote the files. */
export const TASKS_DIGEST_LOGIN_NOTE =
	"macOS loads every file in ~/Library/LaunchAgents at the next login, also when you do not run launchctl. To keep the jobs out of launchd, write the files to another folder with --launch-agents-directory DIR and copy them later.";

export interface TasksDigestScheduleOptions {
	readonly nodePath: string;
	/** The installed CLI entry (`dist/cli.js`). */
	readonly cliPath: string;
	/** The home directory. Logs and backups go under `<homeRoot>/.harnessy/jarvis`, as for the Fathom job. */
	readonly homeRoot: string;
	readonly launchAgentsDirectory: string;
	readonly now?: Date;
}

export interface TasksDigestScheduleFile {
	readonly label: string;
	readonly slot: TasksDigestSlot;
	/** "08:00", in the time zone of the machine. */
	readonly time: string;
	readonly path: string;
	readonly logPath: string;
	readonly content: string;
}

export interface TasksDigestScheduleResult {
	readonly applied: boolean;
	readonly backupDirectory: string | null;
	/** The paths of the files that existed and were copied to the backup directory. */
	readonly backedUp: ReadonlyArray<string>;
	readonly files: ReadonlyArray<TasksDigestScheduleFile>;
}

const xml = (value: string) =>
	value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");

const globalRoot = (homeRoot: string) => join(homeRoot, ".harnessy", "jarvis");

const renderPlist = (slot: TasksDigestSlot, log: string, options: TasksDigestScheduleOptions): string => {
	const { hour, minute } = TASKS_DIGEST_SLOT_TIMES[slot];
	const argumentsList = [
		options.nodePath,
		options.cliPath,
		"jarvis",
		"tasks",
		"digest",
		"--slot",
		slot,
		"--send",
		// The job was started by its schedule, in the time zone of the machine. See `sendDigest`.
		"--scheduled",
		"--channels",
		"desktop",
	];
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${xml(tasksDigestLabel(slot))}</string>
	<key>ProgramArguments</key>
	<array>
${argumentsList.map((argument) => `\t\t<string>${xml(argument)}</string>`).join("\n")}
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>HOME</key>
		<string>${xml(options.homeRoot)}</string>
		<key>PATH</key>
		<string>${xml(TASKS_DIGEST_PATH)}</string>
	</dict>
	<key>StartCalendarInterval</key>
	<dict>
		<key>Hour</key>
		<integer>${hour}</integer>
		<key>Minute</key>
		<integer>${minute}</integer>
	</dict>
	<key>RunAtLoad</key>
	<false/>
	<key>ProcessType</key>
	<string>Background</string>
	<key>WorkingDirectory</key>
	<string>${xml(options.homeRoot)}</string>
	<key>StandardOutPath</key>
	<string>${xml(log)}</string>
	<key>StandardErrorPath</key>
	<string>${xml(log)}</string>
</dict>
</plist>
`;
};

const pad = (value: number) => String(value).padStart(2, "0");

/** Render the three plists. Reads only whether the given paths exist. Writes nothing. */
export const planTasksDigestSchedule = (
	options: TasksDigestScheduleOptions,
): ReadonlyArray<TasksDigestScheduleFile> => {
	if (!isAbsolute(options.launchAgentsDirectory)) throw new Error("LaunchAgents directory must be absolute.");
	for (const [name, value] of [
		["Node", options.nodePath],
		["V2 CLI", options.cliPath],
		["home", options.homeRoot],
	] as const) {
		if (!isAbsolute(value) || !existsSync(value))
			throw new Error(`${name} path is not an existing absolute path: ${value}`);
	}
	return TASKS_DIGEST_SLOTS.map((slot) => {
		const label = tasksDigestLabel(slot);
		const logPath = join(globalRoot(options.homeRoot), "logs", `${label}.log`);
		const { hour, minute } = TASKS_DIGEST_SLOT_TIMES[slot];
		return {
			label,
			slot,
			time: `${pad(hour)}:${pad(minute)}`,
			path: join(resolve(options.launchAgentsDirectory), `${label}.plist`),
			logPath,
			content: renderPlist(slot, logPath, options),
		};
	});
};

/**
 * Write the three plists, each through a temporary file and a rename. A file
 * that exists is first copied to a new backup directory. The jobs are not
 * loaded: this function never runs `launchctl`.
 */
export const installTasksDigestSchedule = (options: TasksDigestScheduleOptions): TasksDigestScheduleResult => {
	const files = planTasksDigestSchedule(options);
	const now = options.now ?? new Date();
	const backupDirectory = join(
		globalRoot(options.homeRoot),
		"backups",
		now.toISOString().replace(/[:.]/g, "-"),
		"LaunchAgents",
	);
	mkdirSync(backupDirectory, { recursive: true, mode: 0o700 });
	mkdirSync(options.launchAgentsDirectory, { recursive: true, mode: 0o700 });
	mkdirSync(join(globalRoot(options.homeRoot), "logs"), { recursive: true, mode: 0o700 });
	const backedUp: string[] = [];
	for (const file of files) {
		if (existsSync(file.path)) {
			writeFileSync(join(backupDirectory, basename(file.path)), readFileSync(file.path), { mode: 0o600 });
			backedUp.push(file.path);
		}
		const temporary = `${file.path}.${process.pid}.tmp`;
		writeFileSync(temporary, file.content, { encoding: "utf8", mode: 0o600 });
		renameSync(temporary, file.path);
	}
	writeFileSync(
		join(backupDirectory, "rollback.json"),
		`${JSON.stringify({ createdAt: now.toISOString(), labels: TASKS_DIGEST_LAUNCH_AGENT_LABELS, files: files.map((file) => file.path), backedUp }, null, 2)}\n`,
		{ encoding: "utf8", mode: 0o600 },
	);
	return { applied: true, backupDirectory, backedUp, files };
};
