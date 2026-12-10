import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Layer } from "effect";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { jarvisTasksCommand } from "../src/cli/jarvis-tasks.ts";
import { JarvisConfigReader } from "../src/jarvis/config.ts";
import { importRecentFathomNotes, parseFathomNote } from "../src/jarvis/fathom/import-notes.ts";
import { JarvisPathResolver, JarvisRuntimeRoots } from "../src/jarvis/paths.ts";
import {
	captureMeetingFollowups,
	defaultQueuePath,
	defaultRejectedPath,
	enqueueMutation,
	lagosCalendarDate,
	meetingPendingPath,
	readMeetingPendingList,
	readQueue,
	readSyncConfigFile,
	resolveOwnerNames,
	resolveSyncConfig,
	snoozeDay,
	startTasksHttpServer,
	type TasksHttpServer,
	TasksState,
	taskDayAfter,
	tasksSyncConfigPath,
	writeQueue,
	writeSyncConfig,
} from "../src/jarvis/tasks/index.ts";

const run = (args: ReadonlyArray<string>) =>
	Effect.runPromise(
		Command.runWith(jarvisTasksCommand, { version: "test" })(args).pipe(Effect.provide(NodeServices.layer)),
	);

describe("harnessy jarvis tasks CLI", () => {
	beforeEach(() => {
		vi.stubEnv("HARNESSY_TASKS_SYNC_CONFIG", join(tmpdir(), "harnessy-missing-tasks-sync.json"));
		vi.stubEnv("HARNESSY_TASKS_ENDPOINT", "");
		vi.stubEnv("HARNESSY_TASKS_TOKEN_FILE", "");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("adds, records outcomes and closeout in non-interactive JSON", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-"));
		const file = join(root, "tasks.json");
		await run(["add", "--tasks-file", file, "--title", "Ship the close-out", "--priority", "10"]);
		const created = new TasksState(file).read().items[0]!;
		await run(["outcome", "--tasks-file", file, "--id", created.id, "--outcome", "carried", "--date", "2026-11-27"]);
		expect(new TasksState(file).read().items[0]).toMatchObject({
			id: created.id,
			status: "todo",
			outcome: "carried",
			carriedFrom: "2026-11-27",
		});
		const second = await run(["add", "--tasks-file", file, "--title", "Call Seyi"]);
		void second;
		const other = new TasksState(file).read().items.find((item) => item.title === "Call Seyi")!;
		const input = join(root, "outcomes.json");
		writeFileSync(
			input,
			JSON.stringify({
				date: "2026-11-27",
				outcomes: [
					{ id: created.id, outcome: "done" },
					{ id: other.id, outcome: "delegated", owner: "Seyi" },
				],
			}),
		);
		await run(["closeout", "--tasks-file", file, "--input", input]);
		const items = new TasksState(file).read().items;
		expect(items.find((item) => item.id === created.id)).toMatchObject({ status: "done", outcome: "done" });
		expect(items.find((item) => item.id === other.id)).toMatchObject({
			status: "waiting",
			outcome: "delegated",
			owner: "Seyi",
		});
	});

	it("refuses a close-out when a delegated owner is missing, without writing", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-refuse-"));
		const file = join(root, "tasks.json");
		await run(["add", "--tasks-file", file, "--title", "Hand this off"]);
		const id = new TasksState(file).read().items[0]!.id;
		const input = join(root, "outcomes.json");
		writeFileSync(input, JSON.stringify({ outcomes: [{ id, outcome: "delegated" }] }));
		await expect(run(["closeout", "--tasks-file", file, "--input", input])).rejects.toThrow();
		expect(new TasksState(file).read().items[0]).toMatchObject({ status: "todo", outcome: null });
		expect(JSON.parse(readFileSync(file, "utf8")).items[0].status).toBe("todo");
	});

	it("refuses --write-note with no narrative before recording outcomes", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-note-"));
		const file = join(root, "tasks.json");
		await run(["add", "--tasks-file", file, "--title", "Ship the close-out"]);
		const id = new TasksState(file).read().items[0]!.id;
		const input = join(root, "outcomes.json");
		writeFileSync(input, JSON.stringify({ outcomes: [{ id, outcome: "done" }] }));
		await expect(run(["closeout", "--tasks-file", file, "--input", input, "--write-note"])).rejects.toThrow();
		expect(new TasksState(file).read().items[0]).toMatchObject({ status: "todo", outcome: null });
	});

	it("reports committed outcomes with ok when only the note write fails", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-note-fail-"));
		const file = join(root, "tasks.json");
		await run(["add", "--tasks-file", file, "--title", "Ship the close-out"]);
		const id = new TasksState(file).read().items[0]!.id;
		const input = join(root, "outcomes.json");
		writeFileSync(input, JSON.stringify({ outcomes: [{ id, outcome: "done" }], note: "Closed out." }));
		// A regular file where .jarvis should be a directory makes the note append fail.
		const target = join(root, "workspace");
		mkdirSync(target);
		writeFileSync(join(target, ".jarvis"), "not a directory");
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		try {
			await run(["closeout", "--tasks-file", file, "--input", input, "--write-note", "--target", target]);
			const printed = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
			expect(printed).toMatchObject({ ok: true, noteError: "note_unwritable", unchanged: 0 });
			expect(printed.updated).toHaveLength(1);
		} finally {
			log.mockRestore();
		}
		expect(new TasksState(file).read().items[0]).toMatchObject({ status: "done", outcome: "done" });
	});
});

describe("harnessy jarvis tasks edit, snooze, chased, pin and unpin", () => {
	const servers: TasksHttpServer[] = [];
	beforeEach(() => {
		vi.stubEnv("HARNESSY_TASKS_SYNC_CONFIG", join(tmpdir(), "harnessy-missing-tasks-sync.json"));
		vi.stubEnv("HARNESSY_TASKS_ENDPOINT", "");
		vi.stubEnv("HARNESSY_TASKS_TOKEN_FILE", "");
		vi.stubEnv("HARNESSY_TASKS_FILE", "");
	});
	afterEach(async () => {
		vi.unstubAllEnvs();
		while (servers.length > 0) await servers.pop()?.close();
	});

	const seeded = async (name: string): Promise<{ file: string; id: string; root: string }> => {
		const root = mkdtempSync(join(tmpdir(), `harnessy-tasks-cli-${name}-`));
		const file = join(root, "tasks.json");
		await run(["followup", "add", "--tasks-file", file, "--title", "Signed SOW", "--owner", "Tjaart"]);
		return { file, id: new TasksState(file).read().items[0]!.id, root };
	};
	const only = (file: string) => new TasksState(file).read().items[0]!;
	/** Run a command and return the JSON object that it printed. */
	const printed = async (args: ReadonlyArray<string>): Promise<Record<string, unknown>> => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		try {
			await run(args).catch(() => undefined);
			return JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
		} finally {
			log.mockRestore();
		}
	};

	it("edits fields, confirms and clears a due date, and prints the item as JSON", async () => {
		const { file, id } = await seeded("edit");
		const output = await printed([
			"edit",
			"--tasks-file",
			file,
			"--id",
			id,
			"--title",
			"Signed SOW from Tjaart",
			"--owner",
			"Tjaart V",
			"--due",
			"2026-12-05",
			"--project",
			"flow",
			"--link",
			"https://example.com/thread/1",
			"--waiting-on",
			"signature",
			"--status",
			"Waiting",
			"--importance",
			"i2",
		]);
		// No sync is set up in this test, so the write is local only.
		expect(output).toMatchObject({ ok: true, mode: "local", revision: 2 });
		expect(output.item).toMatchObject({ id, title: "Signed SOW from Tjaart", dueAuthority: "human" });
		expect(only(file)).toMatchObject({
			title: "Signed SOW from Tjaart",
			owner: "Tjaart V",
			due: "2026-12-05",
			dueAuthority: "human",
			project: "flow",
			link: "https://example.com/thread/1",
			waitingOn: "signature",
			status: "waiting",
			importance: "I2",
		});
		expect(only(file).editedAt).not.toBeNull();
		await run(["edit", "--tasks-file", file, "--id", id, "--due", "2026-12-06", "--authority", "candidate"]);
		expect(only(file)).toMatchObject({ due: "2026-12-06", dueAuthority: "candidate" });
		await run(["edit", "--tasks-file", file, "--id", id, "--authority", "human"]);
		expect(only(file)).toMatchObject({ due: "2026-12-06", dueAuthority: "human" });
		await run(["edit", "--tasks-file", file, "--id", id, "--clear-due", "--importance", "none", "--owner", ""]);
		expect(only(file)).toMatchObject({ due: null, dueAuthority: null, importance: null, owner: null });
	});

	it("refuses an edit with no change, with a bad value, or of a closed status", async () => {
		const { file, id } = await seeded("edit-refuse");
		const before = readFileSync(file, "utf8");
		const refusals: Array<[string[], string]> = [
			[[], "nothing_to_edit"],
			[["--due", "2026-12-05", "--clear-due"], "invalid_due"],
			[["--due", "Friday"], "invalid_due"],
			[["--status", "done"], "invalid_status"],
			[["--importance", "I9"], "invalid_importance"],
			[["--authority", "robot"], "invalid_due_authority"],
			[["--link", "ftp://example.com"], "invalid_link"],
		];
		for (const [flags, error] of refusals) {
			await expect(run(["edit", "--tasks-file", file, "--id", id, ...flags]), error).rejects.toThrow();
			expect(await printed(["edit", "--tasks-file", file, "--id", id, ...flags])).toEqual({ ok: false, error });
		}
		expect(
			await printed(["edit", "--tasks-file", file, "--id", "00000000-0000-4000-8000-000000000000", "--title", "X"]),
		).toEqual({ ok: false, error: "task_missing" });
		expect(readFileSync(file, "utf8")).toBe(before);
	});

	it("snoozes until a date, tomorrow or monday in Africa/Lagos, and clears the snooze", async () => {
		const { file, id } = await seeded("snooze");
		await run(["snooze", "--tasks-file", file, "--id", id, "--until", "2026-12-09"]);
		expect(only(file).snoozedUntil).toBe("2026-12-09");
		for (const word of ["tomorrow", "monday"]) {
			const before = snoozeDay(word, lagosCalendarDate(new Date()));
			await run(["snooze", "--tasks-file", file, "--id", id, "--until", word]);
			// The two values differ only when the test runs across midnight in Lagos.
			expect([before, snoozeDay(word, lagosCalendarDate(new Date()))]).toContain(only(file).snoozedUntil);
		}
		const output = await printed(["snooze", "--tasks-file", file, "--id", id, "--clear"]);
		expect(output).toMatchObject({ ok: true, item: { id, snoozedUntil: null } });
		expect(only(file).snoozedUntil).toBeNull();
		for (const flags of [[], ["--until", "2026-12-09", "--clear"], ["--until", "friday"]])
			expect(await printed(["snooze", "--tasks-file", file, "--id", id, ...flags])).toEqual({
				ok: false,
				error: "invalid_snooze",
			});
	});

	it("records a chase with a two-day snooze by default", async () => {
		const { file, id } = await seeded("chased");
		const days = () => [lagosCalendarDate(new Date(Date.now() - 60_000)), lagosCalendarDate(new Date())];
		const output = await printed(["chased", "--tasks-file", file, "--id", id]);
		expect(output).toMatchObject({ ok: true, item: { id, chaseCount: 1 } });
		const chased = only(file);
		expect(days()).toContain(chased.chasedAt);
		expect(chased.snoozedUntil).toBe(taskDayAfter(chased.chasedAt!, 2));
		// The same day again is one chase.
		await run(["chased", "--tasks-file", file, "--id", id]);
		expect(only(file).chaseCount).toBe(1);

		const other = await seeded("chased-days");
		await run(["chased", "--tasks-file", other.file, "--id", other.id, "--snooze-days", "5"]);
		expect(only(other.file).snoozedUntil).toBe(taskDayAfter(only(other.file).chasedAt!, 5));
		const none = await seeded("chased-none");
		await run(["chased", "--tasks-file", none.file, "--id", none.id, "--snooze-days", "0"]);
		expect(only(none.file)).toMatchObject({ chaseCount: 1, snoozedUntil: null });
		expect(await printed(["chased", "--tasks-file", none.file, "--id", none.id, "--snooze-days", "-1"])).toEqual({
			ok: false,
			error: "invalid_snooze",
		});
	});

	it("pins with a rank and an expiry, and unpins", async () => {
		const { file, id } = await seeded("pin");
		const start = Date.now();
		await run(["pin", "--tasks-file", file, "--id", id, "--priority", "3"]);
		const pinned = only(file);
		expect(pinned).toMatchObject({ manualPriority: 3, priority: 100 });
		const week = 7 * 24 * 60 * 60 * 1000;
		expect(Date.parse(pinned.pinExpiresAt!)).toBeGreaterThanOrEqual(start + week);
		expect(Date.parse(pinned.pinExpiresAt!)).toBeLessThanOrEqual(Date.now() + week);
		await run(["pin", "--tasks-file", file, "--id", id, "--priority", "0", "--days", "1"]);
		expect(only(file).manualPriority).toBe(0);
		expect(Date.parse(only(file).pinExpiresAt!)).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000);
		for (const [flags, error] of [
			[["--priority", "10001"], "invalid_priority"],
			[["--priority", "1", "--days", "0"], "invalid_pin"],
		] as const)
			expect(await printed(["pin", "--tasks-file", file, "--id", id, ...flags])).toEqual({ ok: false, error });
		const output = await printed(["unpin", "--tasks-file", file, "--id", id]);
		expect(output).toMatchObject({ ok: true, item: { id, manualPriority: null, pinExpiresAt: null } });
		expect(only(file)).toMatchObject({ manualPriority: null, pinExpiresAt: null });
	});

	it("sends each command to the hosted store first, and queues it when the store is not reachable", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-remote-"));
		const remoteFile = join(root, "remote.json");
		const file = join(root, "tasks.json");
		const tokenFile = join(root, "token");
		const token = "test-token-not-a-secret-for-unit-tests";
		writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
		const server = await startTasksHttpServer({ file: remoteFile, token, host: "127.0.0.1", port: 0 });
		servers.push(server);
		const online = ["--tasks-file", file, "--endpoint", server.url, "--token-file", tokenFile];
		const offline = ["--tasks-file", file, "--endpoint", "http://127.0.0.1:1", "--token-file", tokenFile];
		await run(["add", ...online, "--title", "Hosted"]);
		const id = new TasksState(remoteFile).read().items[0]!.id;
		const remote = () => new TasksState(remoteFile).read().items[0]!;

		expect(await printed(["edit", ...online, "--id", id, "--owner", "Ada"])).toMatchObject({
			ok: true,
			mode: "remote",
			item: { id, owner: "Ada" },
		});
		await run(["snooze", ...online, "--id", id, "--until", "2026-12-09"]);
		await run(["chased", ...online, "--id", id, "--snooze-days", "0"]);
		await run(["pin", ...online, "--id", id, "--priority", "2"]);
		expect(remote()).toMatchObject({ owner: "Ada", snoozedUntil: "2026-12-09", chaseCount: 1, manualPriority: 2 });
		await run(["unpin", ...online, "--id", id]);
		expect(remote().manualPriority).toBeNull();
		expect(only(file)).toEqual(remote());

		const queued = await printed(["edit", ...offline, "--id", id, "--title", "Hosted, edited offline"]);
		expect(queued).toMatchObject({ ok: true, mode: "queued", item: { id, title: "Hosted, edited offline" } });
		await run(["snooze", ...offline, "--id", id, "--clear"]);
		expect(readQueue(defaultQueuePath(file)).items.map((item) => item.op)).toEqual(["edit", "edit"]);
		expect(remote().title).toBe("Hosted");
		await run(["sync", ...online]);
		expect(remote()).toMatchObject({ title: "Hosted, edited offline", snoozedUntil: null });
		expect(only(file)).toEqual(remote());
		expect(readQueue(defaultQueuePath(file)).items).toHaveLength(0);
	});

	it("lists the refused changes, warns in every list, and moves the file aside on clear --confirm", async () => {
		const { file, id, root } = await seeded("rejected");
		const rejectedPath = defaultRejectedPath(file);
		expect(await printed(["rejected", "list", "--tasks-file", file])).toEqual({
			ok: true,
			count: 0,
			file: rejectedPath,
			items: [],
		});
		expect((await printed(["list", "--tasks-file", file])).rejectedWarning).toBeUndefined();
		const entries = [
			{
				mutation: { op: "edit", id, set: { owner: "Ada", due: "2026-12-05" } },
				code: "task_closed",
				message: 'The task service refused the queued "edit" change with "task_closed".',
				at: "2026-12-01T09:00:00.000Z",
			},
			{
				mutation: { op: "add", fields: { title: "Too long" } },
				code: "invalid_title",
				message: 'The task service refused the queued "add" change with "invalid_title".',
				at: "2026-12-01T09:05:00.000Z",
			},
		];
		writeFileSync(rejectedPath, JSON.stringify({ version: 1, items: entries }), { mode: 0o600 });
		expect(await printed(["rejected", "list", "--tasks-file", file])).toEqual({
			ok: true,
			count: 2,
			file: rejectedPath,
			items: [
				{
					op: "edit",
					description: `edit ${id}: owner, due`,
					code: "task_closed",
					message: entries[0]!.message,
					at: "2026-12-01T09:00:00.000Z",
				},
				{
					op: "add",
					description: 'add task "Too long"',
					code: "invalid_title",
					message: entries[1]!.message,
					at: "2026-12-01T09:05:00.000Z",
				},
			],
		});

		// Both lists warn, on stderr and in the JSON, with the sync-failure setting off.
		vi.stubEnv("HARNESSY_TASKS_SHOW_SYNC_FAILURE", "0");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			for (const args of [["list"], ["followup", "list"]]) {
				const listed = await printed([...args, "--tasks-file", file]);
				expect(listed.ok).toBe(true);
				expect(listed.rejectedWarning).toMatchObject({ count: 2, file: rejectedPath });
				expect(String(warn.mock.calls.at(-1)?.[0])).toContain("2 task changes were refused");
				expect(String(warn.mock.calls.at(-1)?.[0])).toContain("tasks rejected list");
			}
			expect(warn).toHaveBeenCalledTimes(2);
		} finally {
			warn.mockRestore();
		}

		// Without --confirm nothing moves.
		expect(await printed(["rejected", "clear", "--tasks-file", file])).toEqual({
			ok: false,
			error: "confirm_required",
		});
		expect(existsSync(rejectedPath)).toBe(true);
		const cleared = await printed(["rejected", "clear", "--tasks-file", file, "--confirm"]);
		expect(cleared).toMatchObject({ ok: true, cleared: 2 });
		const archive = String(cleared.archive);
		expect(archive).toMatch(/tasks-sync-rejected\.\d{8}T\d{9}Z\.json$/u);
		expect(archive.startsWith(root)).toBe(true);
		expect(JSON.parse(readFileSync(archive, "utf8")).items).toHaveLength(2);
		expect(existsSync(rejectedPath)).toBe(false);
		expect((await printed(["list", "--tasks-file", file])).rejectedWarning).toBeUndefined();
		expect(await printed(["rejected", "clear", "--tasks-file", file, "--confirm"])).toEqual({
			ok: true,
			cleared: 0,
			archive: null,
		});
	});

	it("reports a refused queued change and a tombstone in the output of a write", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-notes-"));
		const remoteFile = join(root, "remote.json");
		const file = join(root, "tasks.json");
		const tokenFile = join(root, "token");
		const token = "test-token-not-a-secret-for-unit-tests";
		writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
		const server = await startTasksHttpServer({ file: remoteFile, token, host: "127.0.0.1", port: 0 });
		servers.push(server);
		const online = ["--tasks-file", file, "--endpoint", server.url, "--token-file", tokenFile];
		enqueueMutation(
			defaultQueuePath(file),
			{ op: "resolve", id: "00000000-0000-4000-8000-000000000000", note: null },
			new TasksState(file),
		);
		const added = await printed(["add", ...online, "--title", "Direct"]);
		expect(added).toMatchObject({ ok: true, mode: "remote", rejected: 1 });
		expect((await printed(["list", ...online])).rejectedWarning).toMatchObject({ count: 1 });
		expect(await printed(["sync", ...online])).toMatchObject({ ok: true, rejected: 0, remaining: 0 });

		const brief = join(root, "01-daily-brief.md");
		writeFileSync(brief, "## Decisions and Actions for You\n\n1. **Settle the plan.**\n");
		const first = await printed(["ingest", ...online, "--brief", brief, "--date", "2026-12-01"]);
		expect(first).toMatchObject({ ok: true, created: 1, tombstoned: 0 });
		const id = new TasksState(remoteFile).read().items.find((item) => item.title === "Settle the plan")!.id;
		await run(["outcome", ...online, "--id", id, "--outcome", "dropped"]);
		const next = join(root, "02-daily-brief.md");
		writeFileSync(next, "## Decisions and Actions for You\n\n1. **Settle the plan.**\n");
		expect(await printed(["ingest", ...online, "--brief", next, "--date", "2026-12-02"])).toMatchObject({
			ok: true,
			created: 0,
			matched: 1,
			tombstoned: 1,
		});
	});

	it("lists the queue and moves its first entry to the rejected file on reject-first --confirm", async () => {
		const { file, id } = await seeded("queue");
		const queuePath = defaultQueuePath(file);
		expect(await printed(["queue", "list", "--tasks-file", file])).toEqual({
			ok: true,
			count: 0,
			file: queuePath,
			items: [],
		});
		const state = new TasksState(file);
		enqueueMutation(queuePath, { op: "edit", id, set: { owner: "Ada" } }, state);
		enqueueMutation(queuePath, { op: "add", fields: { title: "Second" } }, state);
		expect(await printed(["queue", "list", "--tasks-file", file])).toEqual({
			ok: true,
			count: 2,
			file: queuePath,
			items: [
				{ position: 1, op: "edit", description: `edit ${id}: owner`, queuedAt: null },
				{ position: 2, op: "add", description: 'add task "Second"', queuedAt: null },
			],
		});
		expect(await printed(["queue", "reject-first", "--tasks-file", file])).toEqual({
			ok: false,
			error: "confirm_required",
		});
		expect(readQueue(queuePath).items).toHaveLength(2);
		expect(await printed(["queue", "reject-first", "--tasks-file", file, "--confirm"])).toEqual({
			ok: true,
			moved: 1,
			remaining: 1,
			op: "edit",
			description: `edit ${id}: owner`,
		});
		expect(readQueue(queuePath).items.map((item) => item.op)).toEqual(["add"]);
		const rejected = await printed(["rejected", "list", "--tasks-file", file]);
		expect(rejected).toMatchObject({ count: 1, items: [{ op: "edit", code: "moved_by_user" }] });
		await run(["queue", "reject-first", "--tasks-file", file, "--confirm"]);
		expect(await printed(["queue", "reject-first", "--tasks-file", file, "--confirm"])).toEqual({
			ok: true,
			moved: 0,
			remaining: 0,
		});
	});

	it("names a safety copy in the sync and write outputs and warns in lists for 7 days", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-copy-"));
		const remoteFile = join(root, "remote.json");
		const file = join(root, "tasks.json");
		const tokenFile = join(root, "token");
		const token = "test-token-not-a-secret-for-unit-tests";
		writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
		const server = await startTasksHttpServer({ file: remoteFile, token, host: "127.0.0.1", port: 0 });
		servers.push(server);
		const online = ["--tasks-file", file, "--endpoint", server.url, "--token-file", tokenFile];
		await run(["add", ...online, "--title", "Hosted"]);
		expect((await printed(["list", ...online])).safetyCopyWarning).toBeUndefined();

		new TasksState(file).add({ title: "Typed in the portal, never queued" });
		const synced = await printed(["sync", ...online]);
		expect(String(synced.safetyCopy)).toMatch(/tasks\.json\.pre-sync-\d{8}T\d{9}Z$/u);
		new TasksState(file).add({ title: "Typed again" });
		const added = await printed(["add", ...online, "--title", "Second"]);
		expect(added).toMatchObject({ ok: true, mode: "remote" });
		expect(String(added.safetyCopy)).toContain(".pre-sync-");

		vi.stubEnv("HARNESSY_TASKS_SHOW_SYNC_FAILURE", "0");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			for (const args of [["list"], ["followup", "list"]]) {
				const listed = await printed([...args, ...online]);
				expect(listed.safetyCopyWarning).toMatchObject({ count: 2, newest: added.safetyCopy });
				expect(String(warn.mock.calls.at(-1)?.[0])).toContain("never sent to the task service");
				expect(String(warn.mock.calls.at(-1)?.[0])).toContain(String(added.safetyCopy));
			}
		} finally {
			warn.mockRestore();
		}
		// A copy older than 7 days gives no warning.
		for (const name of readdirSync(root).filter((entry) => entry.includes(".pre-sync-")))
			renameSync(join(root, name), join(root, "tasks.json.pre-sync-20261101T000000000Z"));
		expect((await printed(["list", ...online])).safetyCopyWarning).toBeUndefined();
	});
});

describe("harnessy jarvis tasks focus and digest", () => {
	beforeEach(() => {
		vi.stubEnv("HARNESSY_TASKS_SYNC_CONFIG", join(tmpdir(), "harnessy-missing-tasks-sync.json"));
		vi.stubEnv("HARNESSY_TASKS_ENDPOINT", "");
		vi.stubEnv("HARNESSY_TASKS_TOKEN_FILE", "");
		vi.stubEnv("HARNESSY_TASKS_FILE", "");
		vi.stubEnv("HARNESSY_TASKS_OWNER_NAMES", "");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	const at = "2026-12-01T09:00:00.000Z";
	const seeded = async (): Promise<string> => {
		const file = join(mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-focus-")), "tasks.json");
		await run(["add", "--tasks-file", file, "--title", "Pay the cloud invoice", "--due", "2026-11-28"]);
		await run(["add", "--tasks-file", file, "--title", "Send the board note", "--due", "2026-12-01"]);
		await run(["add", "--tasks-file", file, "--title", "Tidy the notes"]);
		await run([
			"followup",
			"add",
			"--tasks-file",
			file,
			"--title",
			"Signed SOW",
			"--owner",
			"Tjaart",
			"--due",
			"2026-11-26",
		]);
		return file;
	};
	/** Run a command and return the last thing it printed, as text. */
	const output = async (args: ReadonlyArray<string>): Promise<string> => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		try {
			await run(args).catch(() => undefined);
			return String(log.mock.calls.at(-1)?.[0]);
		} finally {
			log.mockRestore();
		}
	};

	it("prints the digest as plain text, the same on each run, and does not change the store", async () => {
		const file = await seeded();
		const before = readFileSync(file, "utf8");
		const args = ["digest", "--tasks-file", file, "--slot", "now", "--at", at, "--owner-names", "Julian Duru"];
		const text = await output(args);
		const lines = text.split("\n");
		expect(lines.slice(0, 7)).toEqual([
			"1 overdue · 1 due today · 1 to chase",
			"Overdue (1)",
			"• Pay the cloud invoice · Overdue 3 days",
			"Due today (1)",
			"• Send the board note · Due today",
			"To chase (1)",
			"• Signed SOW · Tjaart is 5 days late",
		]);
		expect(lines.at(-1)).toMatch(/^Revision 4 · snapshot [a-f0-9]{8}$/u);
		expect(await output(args)).toBe(text);
		expect(readFileSync(file, "utf8")).toBe(before);
		// The default slot is now and the default format is text.
		expect(await output(["digest", "--tasks-file", file, "--at", at, "--owner-names", "Julian Duru"])).toBe(text);
	});

	it("prints the digest as JSON with the focus result, and reports the midday slot empty", async () => {
		const file = await seeded();
		const base = ["--tasks-file", file, "--at", at, "--owner-names", "Julian Duru", "--format", "json"];
		const evening = JSON.parse(await output(["digest", ...base, "--slot", "evening"])) as {
			ok: boolean;
			slot: string;
			title: string;
			summary: string;
			empty: boolean;
			lines: string[];
			focus: { snapshotId: string; revision: number; day: string; counts: Record<string, number> };
		};
		expect(evening).toMatchObject({
			ok: true,
			slot: "evening",
			title: "Tasks this evening · 1 Dec",
			summary: "1 overdue · 1 due today still open · 1 to chase",
			empty: false,
			focus: { revision: 4, day: "2026-12-01", counts: { overdue: 1, dueToday: 1, chase: 1, open: 4 } },
		});
		expect(evening.focus.snapshotId).toMatch(/^[a-f0-9]{64}$/u);
		// At midday on 5 December the invoice is 7 days late and nothing is due: the slot is empty.
		// The seed stamps the items with the real clock. Date them before the slot, or a run after
		// 5 December counts the late follow-up as new to chase.
		const stored = JSON.parse(readFileSync(file, "utf8")) as { items: Array<{ createdAt: string }> };
		for (const item of stored.items) item.createdAt = "2026-11-20T09:00:00.000Z";
		writeFileSync(file, JSON.stringify(stored));
		const midday = JSON.parse(
			await output([
				"digest",
				...base.slice(0, 2),
				"--at",
				"2026-12-05T12:00:00.000Z",
				"--slot",
				"midday",
				"--format",
				"json",
			]),
		) as { empty: boolean; summary: string };
		expect(midday).toMatchObject({ ok: true, empty: true, summary: "Nothing due at midday" });
	});

	it("prints the focus groups as JSON by default and as text on request", async () => {
		const file = await seeded();
		const base = ["focus", "--tasks-file", file, "--at", at, "--owner-names", "Julian Duru"];
		const focus = JSON.parse(await output(base)) as {
			ok: boolean;
			groups: Record<string, Array<{ title: string; reason: string }>>;
			counts: Record<string, number>;
		};
		expect(focus.ok).toBe(true);
		expect(Object.keys(focus.groups)).toEqual([
			"overdue",
			"dueToday",
			"chase",
			"nextUp",
			"needsAttention",
			"new",
			"waiting",
			"later",
		]);
		expect(focus).toMatchObject({ ownerNamesSource: "flag", warnings: [] });
		expect(focus.groups.nextUp).toMatchObject([{ title: "Tidy the notes", reason: "Yours" }]);
		expect(focus.counts).toMatchObject({ open: 4, snoozed: 0, nextUp: 1, unplaced: 0 });
		const text = await output([...base, "--format", "text"]);
		expect(text).toContain("Next up (1)\n• Tidy the notes · Yours · Q4 ");
		expect(text).toContain("Needs a date or an owner (0)");
		expect(text).toContain("Waiting on others, on track (0)\nLater (0)\nRevision 4 · snapshot ");
	});

	it("takes owner names from the first source that gives one, and warns when only the login name is left", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-owner-")), "tasks.json");
		await run(["add", "--tasks-file", file, "--title", "Mine by name", "--owner", "Ada Obi", "--due", "2026-11-28"]);
		const focus = async (extra: ReadonlyArray<string>) => {
			const parsed = JSON.parse(await output(["focus", "--tasks-file", file, "--at", at, ...extra])) as {
				counts: { overdue: number; chase: number };
				ownerNamesSource: string;
				warnings: string[];
			};
			return [parsed.counts.overdue, parsed.counts.chase, parsed.ownerNamesSource, parsed.warnings];
		};
		// A server: the login name is "root" and nothing is configured. The user's item shows under Chase, with a warning.
		vi.stubEnv("FLOW_USER", "");
		vi.stubEnv("USER", "root");
		expect(await focus([])).toEqual([0, 1, "login", ["owner_names_not_configured"]]);
		const text = await output(["digest", "--tasks-file", file, "--at", at]);
		// The item was created at the real time of this test, after `at`, so it also counts as new.
		expect(text.split("\n").slice(-4)).toEqual([
			"• Mine by name · Ada Obi is 3 days late",
			"1 new since yesterday",
			"Owner names are not set. Items may be sorted under the wrong person.",
			expect.stringMatching(/^Revision 1 · snapshot /u),
		]);
		// A login name of one word does not claim an owner of two words.
		vi.stubEnv("USER", "ada");
		expect(await focus([])).toEqual([0, 1, "login", ["owner_names_not_configured"]]);
		// The environment variable comes before the login name, and the two are not joined.
		vi.stubEnv("HARNESSY_TASKS_OWNER_NAMES", "Seyi, Ada Obi");
		expect(await focus([])).toEqual([1, 0, "env", []]);
		vi.stubEnv("HARNESSY_TASKS_OWNER_NAMES", "Seyi");
		expect(await focus([])).toEqual([0, 1, "env", []]);
		// The option comes first.
		expect(await focus(["--owner-names", "ada obi"])).toEqual([1, 0, "flag", []]);
		// No name at all.
		vi.stubEnv("HARNESSY_TASKS_OWNER_NAMES", "");
		vi.stubEnv("USER", "");
		expect(await focus([])).toEqual([0, 1, "none", ["owner_names_not_configured"]]);
	});

	it("gives the same snapshot ID on a Mac and a server that have the same config", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-two-hosts-"));
		const file = join(root, "tasks.json");
		const config = join(root, "tasks-sync.json");
		await run(["add", "--tasks-file", file, "--title", "Mine", "--owner", "Julian Duru", "--due", "2026-11-28"]);
		await run([
			"add",
			"--tasks-file",
			file,
			"--title",
			"Not mine",
			"--owner",
			"Julian Okafor",
			"--due",
			"2026-11-28",
		]);
		// The endpoint does not answer. The config still gives the owner names.
		writeFileSync(
			config,
			JSON.stringify({ endpoint: "http://127.0.0.1:1", tokenFile: join(root, "none"), ownerNames: ["Julian Duru"] }),
		);
		const focus = async (user: string) => {
			vi.stubEnv("USER", user);
			return JSON.parse(await output(["focus", "--tasks-file", file, "--at", at, "--sync-config", config])) as {
				snapshotId: string;
				ownerNamesSource: string;
				groups: { overdue: Array<{ title: string }>; chase: Array<{ title: string; reason: string }> };
			};
		};
		vi.stubEnv("FLOW_USER", "");
		const mac = await focus("julian");
		const server = await focus("root");
		expect(mac.ownerNamesSource).toBe("config");
		// The login name "julian" does not make Julian Okafor's item the user's.
		expect(mac.groups.overdue.map((row) => row.title)).toEqual(["Mine"]);
		expect(mac.groups.chase).toMatchObject([{ title: "Not mine", reason: "Julian Okafor is 3 days late" }]);
		expect(server.snapshotId).toBe(mac.snapshotId);
	});

	it("reads ownerNames from the sync config, keeps them on a rewrite and refuses a bad value", () => {
		const path = join(mkdtempSync(join(tmpdir(), "harnessy-tasks-owner-config-")), "tasks-sync.json");
		const connection = { endpoint: "http://127.0.0.1:9", tokenFile: "/tmp/none" };
		writeFileSync(path, JSON.stringify({ ...connection, ownerNames: ["Ada  Obi", " ada ", "ADA OBI"] }));
		const config = resolveSyncConfig({ configFile: path, env: {} });
		const env = { USER: "root", HARNESSY_TASKS_OWNER_NAMES: "A. Obi" };
		// The first source that gives a name wins. Sources are never joined.
		expect(resolveOwnerNames({ explicit: "Seyi, seyi", config, env })).toEqual({ names: ["Seyi"], source: "flag" });
		expect(resolveOwnerNames({ explicit: " , ", config, env })).toEqual({
			names: ["Ada Obi", "ada"],
			source: "config",
		});
		expect(resolveOwnerNames({ config, env })).toEqual({ names: ["Ada Obi", "ada"], source: "config" });
		expect(resolveOwnerNames({ env })).toEqual({ names: ["A. Obi"], source: "env" });
		expect(resolveOwnerNames({ env: { USER: "root", FLOW_USER: "flow" } })).toEqual({
			names: ["flow"],
			source: "login",
		});
		expect(resolveOwnerNames({ env: { USER: "root" } })).toEqual({ names: ["root"], source: "login" });
		expect(resolveOwnerNames({ env: {} })).toEqual({ names: [], source: "none" });
		writeSyncConfig(path, config!);
		expect(readSyncConfigFile(path)?.ownerNames).toEqual(["Ada  Obi", " ada ", "ADA OBI"]);
		writeFileSync(path, JSON.stringify({ ...connection, ownerNames: "Ada" }));
		expect(() => readSyncConfigFile(path)).toThrow(/invalid_sync_config/u);
	});

	it("always reports a failed sync, in text and in JSON, with exit code 0", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-sync-fail-"));
		const file = join(root, "tasks.json");
		const tokenFile = join(root, "token");
		const token = "test-token-not-a-secret-for-unit-tests";
		writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
		const server = await startTasksHttpServer({ file: join(root, "remote.json"), token, host: "127.0.0.1", port: 0 });
		const online = ["--tasks-file", file, "--endpoint", server.url, "--token-file", tokenFile];
		const offline = ["--tasks-file", file, "--endpoint", "http://127.0.0.1:1", "--token-file", tokenFile];
		const base = ["--at", at, "--owner-names", "Julian Duru"];
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			await run(["add", ...online, "--title", "Pay the cloud invoice", "--due", "2026-11-28"]);
			// With the service up, there is no warning.
			const clean = await output(["digest", ...online, ...base]);
			expect(clean).not.toMatch(/Sync/u);
			expect(JSON.parse(await output(["digest", ...online, ...base, "--format", "json"]))).not.toHaveProperty(
				"syncWarning",
			);
			await server.close();
			// The service is down and showSyncFailure is not set. The digest still says so, on stdout.
			const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
			await run(["digest", ...offline, ...base]);
			const text = String(log.mock.calls.at(-1)?.[0]).split("\n");
			log.mockRestore();
			expect(text.slice(0, 3)).toEqual(["1 overdue", "Overdue (1)", "• Pay the cloud invoice · Overdue 3 days"]);
			expect(text.at(-2)).toMatch(
				/^Sync failed \(unreachable\)\. Showing the local copy from \d{1,2} [A-Z][a-z]{2}, \d{2}:\d{2} Lagos time\.$/u,
			);
			expect(text.at(-1)).toMatch(/^Revision \d+ · snapshot /u);
			const json = JSON.parse(await output(["digest", ...offline, ...base, "--format", "json"])) as {
				ok: boolean;
				warnings: string[];
				syncWarning: { kind: string; lastSuccessfulSyncAt: string | null };
			};
			expect(json).toMatchObject({ ok: true, warnings: ["sync_failed"], syncWarning: { kind: "unreachable" } });
			expect(json.syncWarning.lastSuccessfulSyncAt).toMatch(/^2\d{3}-/u);
			// `focus` reports it in the same way.
			expect(JSON.parse(await output(["focus", ...offline, ...base]))).toMatchObject({
				warnings: ["sync_failed"],
				syncWarning: { kind: "unreachable" },
			});
			expect((await output(["focus", ...offline, ...base, "--format", "text"])).split("\n").at(-2)).toMatch(
				/^Sync failed \(unreachable\)/u,
			);
			// A cache that never synced has no time to show.
			const fresh = join(root, "fresh.json");
			await run(["add", "--tasks-file", fresh, "--title", "Local only"]);
			const never = await output(["digest", ...offline.slice(2), ...base, "--tasks-file", fresh]);
			expect(never).toContain("Sync failed (unreachable). Showing the local copy from an unknown time.");
			// `tasks list` keeps its setting: no warning when showSyncFailure is not set.
			expect(JSON.parse(await output(["list", ...offline]))).not.toHaveProperty("syncWarning");
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
			await server.close().catch(() => undefined);
		}
	});

	it("says how many local changes were not sent when the sync is incomplete", async () => {
		// The pull succeeds. A change is queued while it runs, so the queue is not empty at the end.
		// Each run uses a new cache, so that the queue starts empty.
		const pending = async (extra: ReadonlyArray<string>) => {
			const root = mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-pending-"));
			const file = join(root, "tasks.json");
			const tokenFile = join(root, "token");
			writeFileSync(tokenFile, "test-token-not-a-secret-for-unit-tests\n", { mode: 0o600 });
			vi.stubGlobal("fetch", async () => {
				writeQueue(defaultQueuePath(file), { version: 1, items: [{ op: "add", fields: { title: "Pending" } }] });
				return Response.json({ ok: true, revision: 0, items: [] });
			});
			const args = ["--tasks-file", file, "--endpoint", "http://tasks.invalid", "--token-file", tokenFile];
			return output(["digest", ...args, "--at", at, "--owner-names", "Julian Duru", ...extra]);
		};
		try {
			const text = (await pending([])).split("\n");
			expect(text.at(-2)).toBe("Sync incomplete: 1 local change not yet sent.");
			expect(text.join("\n")).not.toMatch(/local copy from|Sync failed/u);
			const json = JSON.parse(await pending(["--format", "json"])) as { push: { body: string } };
			expect(json).toMatchObject({
				ok: true,
				warnings: ["sync_incomplete"],
				syncWarning: { kind: "queue pending", pending: 1 },
			});
			expect(json.push.body.split("\n").at(-1)).toBe("Check: sync incomplete");
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("says in the reminder that local changes were refused or set aside", async () => {
		const file = await seeded();
		const base = ["--tasks-file", file, "--at", at, "--owner-names", "Julian Duru"];
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			expect(await output(["digest", ...base])).not.toMatch(/refused|set aside/u);
			writeFileSync(
				defaultRejectedPath(file),
				JSON.stringify({
					version: 1,
					items: [
						{
							mutation: { op: "add", fields: { title: "Too long" } },
							code: "invalid_title",
							message: 'The task service refused the queued "add" change with "invalid_title".',
							at: "2026-12-01T08:00:00.000Z",
						},
					],
				}),
				{ mode: 0o600 },
			);
			const stamp = new Date().toISOString().replace(/[-:.]/gu, "");
			const copy = `${file}.pre-sync-${stamp}`;
			writeFileSync(copy, readFileSync(file, "utf8"));
			const refused =
				"1 task change was refused by the task service and not saved there. Run: harnessy jarvis tasks rejected list";
			const aside = `A local task change that was never sent to the task service was set aside before a sync replaced the local file. The copy is: ${copy}`;
			const text = (await output(["digest", ...base])).split("\n");
			expect(text.slice(-3, -1)).toEqual([refused, aside]);
			expect(text.at(-1)).toMatch(/^Revision \d+ · snapshot /u);
			const json = JSON.parse(await output(["digest", ...base, "--format", "json"])) as {
				text: string;
				push: { body: string };
			};
			expect(json).toMatchObject({ ok: true, rejectedWarning: { count: 1 }, safetyCopyWarning: { count: 1 } });
			expect(json.text.split("\n").slice(-3, -1)).toEqual([refused, aside]);
			expect(json.push.body.split("\n").at(-1)).toBe("Check: local changes refused; local change set aside");
			expect(Buffer.byteLength(json.push.body, "utf8")).toBeLessThanOrEqual(900);
			expect((await output(["focus", ...base, "--format", "text"])).split("\n").slice(-3, -1)).toEqual([
				refused,
				aside,
			]);
		} finally {
			warn.mockRestore();
		}
	});

	it("prints from the cache with a warning when the sync config is not valid", async () => {
		const file = await seeded();
		const config = join(mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-bad-config-")), "tasks-sync.json");
		writeFileSync(config, "{ not json");
		const base = ["--tasks-file", file, "--at", at, "--owner-names", "Julian Duru", "--sync-config", config];
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		await run(["digest", ...base]);
		const text = String(log.mock.calls.at(-1)?.[0]).split("\n");
		log.mockRestore();
		expect(text[0]).toBe("1 overdue · 1 due today · 1 to chase");
		expect(text.at(-2)).toBe("The sync config is not valid. Tasks were not synced. Showing the local copy.");
		expect(JSON.parse(await output(["digest", ...base, "--format", "json"]))).toMatchObject({
			ok: true,
			warnings: ["sync_config_invalid"],
			summary: "1 overdue · 1 due today · 1 to chase",
		});
		expect(JSON.parse(await output(["focus", ...base]))).toMatchObject({
			ok: true,
			warnings: ["sync_config_invalid"],
		});
		// `tasks list` still refuses a config that is not valid.
		expect(JSON.parse(await output(["list", "--tasks-file", file, "--sync-config", config]))).toMatchObject({
			ok: false,
			error: "invalid_sync_config",
		});
	});

	it("fails when there is no task store, and does not print an empty digest", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-no-store-")), "tasks.json");
		for (const command of ["digest", "focus"]) {
			for (const format of ["text", "json"]) {
				const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
				const failed = await run([command, "--tasks-file", file, "--at", at, "--format", format]).then(
					() => false,
					() => true,
				);
				const printed = String(log.mock.calls.at(-1)?.[0]);
				log.mockRestore();
				// A failed command gives a non-zero exit code.
				expect([command, format, failed]).toEqual([command, format, true]);
				if (format === "text") expect(printed).toBe(`No task store was found at ${file}.`);
				else
					expect(JSON.parse(printed)).toEqual({
						ok: false,
						error: "tasks_store_missing",
						message: `No task store was found at ${file}.`,
					});
				expect(existsSync(file)).toBe(false);
			}
		}
	});

	it("refuses an unknown slot, format or instant", async () => {
		const file = await seeded();
		const refusal = async (args: ReadonlyArray<string>) =>
			JSON.parse(await output(["digest", "--tasks-file", file, ...args])) as {
				ok: boolean;
				error: string;
				message?: string;
			};
		expect((await refusal(["--slot", "night"])).error).toBe("invalid_slot");
		expect((await refusal(["--format", "markdown"])).error).toBe("invalid_format");
		for (const value of [
			"tomorrow",
			"2026-12-01T09:00:00",
			"2026-12-01",
			"2026-02-30T09:00:00Z",
			"2026-13-01T09:00:00Z",
			"2026-12-01T24:00:00Z",
			"2026-12-01T09:60:00Z",
			"2026-12-01 09:00:00Z",
			"1 Dec 2026 09:00 UTC",
		])
			expect([value, await refusal(["--at", value])]).toEqual([
				value,
				{
					ok: false,
					error: "invalid_at",
					message:
						"--at must be an ISO 8601 instant with a time zone and a real date, for example 2026-12-01T08:00:00+01:00.",
				},
			]);
		for (const value of ["2026-12-01T08:00:00+01:00", "2026-12-01T07:00Z", "2026-12-01T07:00:00.000Z"])
			expect([value, (await output(["digest", "--tasks-file", file, "--at", value])).split("\n")[0]]).toEqual([
				value,
				"1 overdue · 1 due today · 1 to chase",
			]);
	});
});

describe("harnessy jarvis tasks capture-note", () => {
	beforeEach(() => {
		vi.stubEnv("HARNESSY_TASKS_SYNC_CONFIG", join(tmpdir(), "harnessy-missing-tasks-sync.json"));
		vi.stubEnv("HARNESSY_TASKS_ENDPOINT", "");
		vi.stubEnv("HARNESSY_TASKS_TOKEN_FILE", "");
		vi.stubEnv("HARNESSY_TASKS_FILE", "");
		vi.stubEnv("HARNESSY_TASKS_OWNER_NAMES", "");
		vi.stubEnv("FLOW_USER", "");
		vi.stubEnv("USER", "tunde");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	// Invented people and commitments. The note is written by the real import, as the poll writes it.
	const importNote = (root: string, recorder?: string) => {
		const inboxRoot = join(root, "inbox");
		mkdirSync(join(inboxRoot, "research", "pending"), { recursive: true });
		const link = (text: string) => `[${text}](https://fathom.video/share/example-901?tab=summary&timestamp=5.0)`;
		writeFileSync(
			join(inboxRoot, "research", "pending", "one.json"),
			JSON.stringify({
				version: 1,
				verified: true,
				account: "research",
				source: "fathom-api",
				fetchedAt: "2026-11-30T12:00:00Z",
				payload: {
					recording_id: 901,
					meeting_title: "Clinic rota review",
					recording_start_time: "2026-11-30T10:00:00Z",
					created_at: "2026-11-30T11:02:03Z",
					share_url: "https://fathom.video/share/example-901",
					...(recorder === undefined ? {} : { recorded_by: { name: recorder, email: "recorder@example.com" } }),
					default_summary: {
						markdown_formatted: [
							"## Next Steps",
							"",
							`  - ${link("**Tunde:**")}`,
							`      - ${link("Check the December rota; send changes by tomorrow.")}`,
							`  - ${link("**Kemi (Ward 4):**")}`,
							`      - ${link("Order the new name badges by Friday.")}`,
							`      - ${link("Print the rota for the notice board.")}`,
						].join("\n"),
					},
					action_items: [
						{
							description: "Print the rota for the notice board",
							completed: false,
							assignee: { name: "Kemi (Ward 4)" },
						},
						{ description: "Call the agency about cover", completed: false, assignee: { name: "Tunde Bello" } },
					],
				},
			}),
		);
		const receipt = importRecentFathomNotes({
			inboxRoot,
			sourceRoot: join(root, "meetings"),
			project: "clinic",
			now: new Date("2026-11-30T13:00:00Z"),
		});
		return receipt.notes[0]!;
	};
	const capture = async (args: ReadonlyArray<string>) => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		await run(["capture-note", ...args, "--owner-names", "Tunde Bello"]);
		const output = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
		log.mockRestore();
		return output;
	};

	it("prints the follow-ups of one note and stores nothing without --apply", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-capture-note-"));
		const note = importNote(root);
		const file = join(root, "state", "tasks.json");
		const before = readFileSync(note.path, "utf8");
		for (const extra of [[], ["--dry-run"], ["--apply", "--dry-run"]]) {
			const output = await capture(["--note", note.path, "--tasks-file", file, ...extra]);
			expect(output).toMatchObject({
				ok: true,
				mode: "dry-run",
				note: { title: "Clinic rota review", date: "2026-11-30", fingerprint: "fathom:901:2026-11-30T11:02:03Z" },
				ownerNames: ["Tunde Bello"],
			});
			expect(output.lines).toEqual([
				"note 2026-11-30 Clinic rota review: 4 to create, 0 stored already, 1 same as an action item",
				"  + action | owner Kemi (Ward 4) | waiting | due none | dueText none | Print the rota for the notice board",
				"  + action | owner Tunde Bello | todo | due none | dueText none | Call the agency about cover",
				'  + summary | owner Tunde | todo | due 2026-12-01 unconfirmed | dueText "by tomorrow" | Check the December rota; send changes by tomorrow.',
				'  + summary | owner Kemi (Ward 4) | waiting | due 2026-12-04 unconfirmed | dueText "by Friday" | Order the new name badges by Friday.',
				"  ~ same as an action item | owner Kemi (Ward 4) | Print the rota for the notice board.",
			]);
			expect(output).not.toHaveProperty("result");
		}
		expect(existsSync(join(root, "state"))).toBe(false);
		expect(readFileSync(note.path, "utf8")).toBe(before);
	});

	it("stores the same items as the poll with --apply, and nothing on a second run", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-capture-note-apply-"));
		const note = importNote(root);
		// What the poll stores for this note.
		const pollFile = join(root, "poll", "tasks.json");
		captureMeetingFollowups([note], { tasksFile: pollFile, ownerNames: ["Tunde Bello"] });
		const fromPoll = new TasksState(pollFile).read().items;
		expect(fromPoll).toHaveLength(4);
		const file = join(root, "state", "tasks.json");
		const first = await capture(["--note", note.path, "--tasks-file", file, "--apply"]);
		expect(first).toMatchObject({
			ok: true,
			mode: "applied",
			result: { notes: 1, created: 4, existing: 0, queued: 0, failed: 0, duplicates: 1 },
			tasksSync: { state: "skipped", remaining: 0 },
		});
		const stored = new TasksState(file).read().items;
		const comparable = (items: typeof stored) =>
			items.map(({ createdAt: _created, updatedAt: _updated, ...item }) => item);
		expect(comparable(stored)).toEqual(comparable(fromPoll));
		expect(stored.map((item) => [item.captureKind, item.status, item.due, item.dueAuthority])).toEqual([
			["action", "waiting", null, null],
			["action", "todo", null, null],
			["summary", "todo", "2026-12-01", "candidate"],
			["summary", "waiting", "2026-12-04", "candidate"],
		]);
		const second = await capture(["--note", note.path, "--tasks-file", file, "--apply"]);
		expect(second).toMatchObject({ mode: "applied", result: { created: 0, existing: 4, queued: 0 } });
		expect((second.lines as string[])[0]).toContain("0 to create, 4 stored already");
		expect(new TasksState(file).read().items).toEqual(stored);
		// A resolved item stays resolved on a later run.
		new TasksState(file).resolve(stored[2]!.id, "Sent");
		await capture(["--note", note.path, "--tasks-file", file, "--apply"]);
		expect(new TasksState(file).read().items).toHaveLength(4);
		expect(new TasksState(file).read().items[2]).toMatchObject({ status: "done", resolution: "Sent" });
	});

	it("refuses a file that is not an imported note, and a missing file", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-capture-note-refuse-"));
		const file = join(root, "tasks.json");
		const plain = join(root, "notes.md");
		writeFileSync(plain, "# Notes\n\n### Next Steps\n\n- Ada: Send the plan.\n");
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		await expect(run(["capture-note", "--note", plain, "--tasks-file", file, "--apply"])).rejects.toThrow();
		expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
			ok: false,
			error: "note_without_fingerprint",
		});
		await expect(run(["capture-note", "--note", join(root, "absent.md"), "--tasks-file", file])).rejects.toThrow();
		expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ ok: false, error: "note_unreadable" });
		expect(existsSync(file)).toBe(false);
	});

	it("reads action item lines as the import wrote them, also with brackets and owner words in the text", () => {
		const read = (lines: ReadonlyArray<string>) =>
			parseFathomNote(
				[
					"# Rota",
					"",
					"## Metadata",
					"",
					"- Date: 2026-11-30",
					"- Fingerprint: fathom:1:2026-11-30T11:02:03Z",
					"",
					"## Executive Summary",
					"",
					"Text.",
					"",
					"## Action Items",
					"",
					...lines,
					"",
				].join("\n"),
			)!.actionItems.map((item) => [item.text, item.owner, item.completed, item.line]);
		expect(
			read([
				"- [ ] Call the agency",
				"- [x] Print the rota (owner: Kemi (Ward 4))",
				"- [ ] Confirm budget (owner: finance) (owner: Ada Obi)",
				"- [ ] Check the list (two pages) (owner: Sam)",
				"- [ ] Check the list (two pages)",
			]),
		).toEqual([
			["Call the agency", null, false, 14],
			["Print the rota", "Kemi (Ward 4)", true, 15],
			["Confirm budget (owner: finance)", "Ada Obi", false, 16],
			["Check the list (two pages)", "Sam", false, 17],
			["Check the list (two pages)", null, false, 18],
		]);
		// A line that the import does not write means that the section is not the note's own list.
		expect(read(["- [ ] Call the agency", "- Not an item"])).toEqual([]);
		expect(read(["- [ ] Call the agency", `- [ ] ${"x".repeat(2000)}`])).toEqual([
			["Call the agency", null, false, 14],
		]);
		expect(parseFathomNote("# Rota\n\n- Date: 2026-11-30\n")).toBeNull();
	});

	it("does not trust a hand-made note file", () => {
		const made = (
			change: {
				readonly title?: string;
				readonly metadata?: ReadonlyArray<string>;
				readonly body?: ReadonlyArray<string>;
			} = {},
		) =>
			[
				change.title ?? "# Rota",
				"",
				"## Metadata",
				"",
				...(change.metadata ?? ["- Date: 2026-11-30", "- Fingerprint: fathom:1:2026-11-30T11:02:03Z"]),
				"",
				"## Executive Summary",
				"",
				...(change.body ?? ["### Next Steps", "", "- Kemi: Print the rota."]),
				"",
			].join("\n");
		expect(parseFathomNote(made())).toMatchObject({ title: "Rota", shareUrl: null, recorder: null, actionItems: [] });
		// The fingerprint must be `fathom:<digits>:<ISO time>`, and it must be in the Metadata section.
		for (const fingerprint of [
			"fathom:abc:2026-11-30T11:02:03Z",
			"fathom:1:x",
			"other:1:2026-11-30T11:02:03Z",
			"fathom:1:",
		])
			expect(
				parseFathomNote(made({ metadata: ["- Date: 2026-11-30", `- Fingerprint: ${fingerprint}`] })),
				fingerprint,
			).toBeNull();
		expect(
			parseFathomNote(made({ metadata: ["- Date: 30 Nov", "- Fingerprint: fathom:1:2026-11-30T11:02:03Z"] })),
		).toBeNull();
		expect(
			parseFathomNote(
				"# Rota\n\n- Date: 2026-11-30\n- Fingerprint: fathom:1:2026-11-30T11:02:03Z\n\n## Executive Summary\n\nText.\n",
			),
		).toBeNull();
		expect(
			parseFathomNote(
				made({
					metadata: ["- Date: 2026-11-30"],
					body: ["- Fingerprint: fathom:1:2026-11-30T11:02:03Z", "- Kemi: Print it."],
				}),
			),
		).toBeNull();
		// The link: a metadata line, or the first summary link that is exactly a share address. Never the title.
		const share = "https://fathom.video/share/Token_1-a";
		expect(parseFathomNote(made({ title: `# [Rota](${share})` }))!.shareUrl).toBeNull();
		expect(
			parseFathomNote(made({ title: `# Rota ${share}`, body: [`See ${share} for the call.`] }))!.shareUrl,
		).toBeNull();
		expect(
			parseFathomNote(
				made({ body: ["[Other](https://example.com/share/x)", `[Purpose.](${share}?tab=summary&timestamp=1.0)`] }),
			)!.shareUrl,
		).toBe(share);
		expect(
			parseFathomNote(made({ body: ["[Purpose.](https://fathom.video/share/Token/extra)"] }))!.shareUrl,
		).toBeNull();
		expect(
			parseFathomNote(made({ body: ["[Purpose.](https://fathom.video.example.com/share/Token)"] }))!.shareUrl,
		).toBeNull();
		const lined = [
			"- Date: 2026-11-30",
			"- Fingerprint: fathom:1:2026-11-30T11:02:03Z",
			"- Recording: https://fathom.video/calls/77",
			"- Recorded By: Tunde  Bello",
		];
		expect(parseFathomNote(made({ metadata: lined }))).toMatchObject({
			shareUrl: "https://fathom.video/calls/77",
			recorder: "Tunde Bello",
		});
		expect(
			parseFathomNote(made({ metadata: [...lined.slice(0, 2), "- Recording: https://example.com/calls/77"] }))!
				.shareUrl,
		).toBeNull();
		// An "Action Items" heading inside the summary body is not the note's own section.
		const inside = parseFathomNote(
			made({
				body: [
					"## Action Items",
					"",
					"- [ ] Not a Fathom action item",
					"",
					"### Next Steps",
					"",
					"- Kemi: Print the rota.",
				],
			}),
		)!;
		expect(inside.actionItems).toEqual([]);
		expect(inside.nextSteps.map((step) => [step.owner, step.text])).toEqual([["Kemi", "Print the rota."]]);
		const own = parseFathomNote(
			`${made()}## Action Items\n\n- [ ] Call the agency (owner: Sam)\n\n<!-- Imported by Harnessy V2 from research/pending/one.json. -->\n`,
		)!;
		expect(own.actionItems.map((item) => [item.text, item.owner])).toEqual([["Call the agency", "Sam"]]);
		expect(own.nextSteps).toHaveLength(1);
		// A file of more than 2 MB is refused.
		expect(parseFathomNote(made({ body: ["x".repeat(2 * 1024 * 1024)] }))).toBeNull();
	});

	const output = async (
		args: ReadonlyArray<string>,
		runner: (args: ReadonlyArray<string>) => Promise<unknown> = run,
	) => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		await runner(["capture-note", ...args]);
		const value = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
		log.mockRestore();
		return value;
	};
	const statuses = (value: Record<string, unknown>) =>
		(value.items as Array<{ title: string; status: string }>).map((item) => [item.title, item.status]);

	it("uses the login name, then the recorder, to know the user's own items", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-capture-note-names-"));
		const file = join(root, "tasks.json");
		// Only the login name `tunde`: the Fathom name "Tunde Bello" is the user, and the output says so once.
		const plain = importNote(join(root, "a"));
		expect(readFileSync(plain.path, "utf8")).not.toContain("Recorded By");
		const byLogin = await output(["--note", plain.path, "--tasks-file", file]);
		expect(byLogin).toMatchObject({
			ownerNames: [],
			ownerNamesSource: "none",
			notice: "Owner names are not configured; using the login name.",
		});
		expect(statuses(byLogin)).toEqual([
			["Print the rota for the notice board", "waiting"],
			["Call the agency about cover", "todo"],
			["Check the December rota; send changes by tomorrow.", "todo"],
			["Order the new name badges by Friday.", "waiting"],
		]);
		// The recorder is written to the note and read back. Then the strict rule applies and nothing is said.
		const recorded = importNote(join(root, "b"), "Kemi (Ward 4)");
		const text = readFileSync(recorded.path, "utf8");
		expect(text).toContain(
			"- Recording: https://fathom.video/share/example-901\n- Recorded By: Kemi (Ward 4)\n\n## Executive Summary",
		);
		const byRecorder = await output(["--note", recorded.path, "--tasks-file", file]);
		expect(byRecorder).toMatchObject({ note: { recorder: "Kemi (Ward 4)" }, ownerNamesSource: "none" });
		expect(byRecorder).not.toHaveProperty("notice");
		expect(statuses(byRecorder)).toEqual([
			["Print the rota for the notice board", "todo"],
			["Call the agency about cover", "waiting"],
			["Check the December rota; send changes by tomorrow.", "waiting"],
			["Order the new name badges by Friday.", "todo"],
		]);
		// The poll and capture-note give the same rows for a note with a recorder, the link too.
		const pollFile = join(root, "poll.json");
		captureMeetingFollowups([recorded], { tasksFile: pollFile, ownerNames: [], loginName: "tunde" });
		await output(["--note", recorded.path, "--tasks-file", file, "--apply"]);
		const comparable = (items: ReturnType<TasksState["read"]>["items"]) =>
			items.map(({ createdAt: _created, updatedAt: _updated, ...item }) => item);
		expect(comparable(new TasksState(file).read().items)).toEqual(comparable(new TasksState(pollFile).read().items));
		expect(new TasksState(file).read().items[0]).toMatchObject({ link: "https://fathom.video/share/example-901" });
	});

	it("reads fathom.owner_names and fathom.next_steps from the Jarvis configuration, and refuses a large file", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-capture-note-config-"));
		const home = join(root, "home");
		mkdirSync(join(home, ".jarvis"), { recursive: true });
		const configured = (yaml: string) => {
			writeFileSync(join(home, ".jarvis", "config.yaml"), yaml);
			return (args: ReadonlyArray<string>) =>
				Effect.runPromise(
					Command.runWith(jarvisTasksCommand, { version: "test" })(args).pipe(
						Effect.provide(
							Layer.mergeAll(JarvisPathResolver.layer, JarvisConfigReader.liveLayer).pipe(
								Layer.provideMerge(JarvisRuntimeRoots.testLayer(home)),
								Layer.provideMerge(NodeServices.layer),
							),
						),
					),
				);
		};
		const note = importNote(root);
		const file = join(root, "tasks.json");
		const args = ["--note", note.path, "--tasks-file", file, "--target", root];
		const named = await output(args, configured("fathom:\n  owner_names: ['Kemi (Ward 4)']\n"));
		expect(named).toMatchObject({ ownerNames: ["Kemi (Ward 4)"], ownerNamesSource: "config", nextSteps: true });
		expect(statuses(named)[0]).toEqual(["Print the rota for the notice board", "todo"]);
		// The option comes before the configuration.
		expect(
			await output([...args, "--owner-names", "Tunde Bello"], configured("fathom:\n  owner_names: [Kemi]\n")),
		).toMatchObject({
			ownerNames: ["Tunde Bello"],
			ownerNamesSource: "option",
		});
		// With Next Steps capture off the command gives the earlier capture: action items only, `todo`.
		const off = await output([...args, "--apply"], configured("fathom:\n  next_steps: false\n"));
		expect(off).toMatchObject({ mode: "applied", nextSteps: false, result: { created: 2, deferred: 0 } });
		expect(new TasksState(file).read().items.map((item) => [item.status, item.captureKind])).toEqual([
			["todo", null],
			["todo", null],
		]);
		const big = join(root, "big.md");
		writeFileSync(big, `${readFileSync(note.path, "utf8")}${"x".repeat(2 * 1024 * 1024)}`);
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		await expect(run(["capture-note", "--note", big, "--tasks-file", file, "--apply"])).rejects.toThrow();
		expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ ok: false, error: "note_too_large" });
	});

	it("takes a note off the stuck list on --apply, and reads the sync configuration path as the poll does", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-capture-note-stuck-"));
		const note = importNote(root);
		const file = join(root, "tasks.json");
		const entry = {
			path: note.path,
			fingerprint: note.fingerprint,
			firstSeenAt: "2026-11-30T12:00:00.000Z",
			attempts: 3,
			lastFailedDay: "2026-12-03",
		};
		const elsewhere = { ...entry, path: join(root, "other.md"), fingerprint: "fathom:902:2026-11-30T11:02:03Z" };
		writeFileSync(
			meetingPendingPath(file),
			JSON.stringify({
				version: 1,
				items: [],
				stuck: [
					{ ...entry, stuckAt: "2026-12-03T09:00:00.000Z" },
					{ ...elsewhere, stuckAt: "2026-12-03T09:00:00.000Z" },
				],
				stuckDropped: 4,
			}),
		);
		// A dry run changes nothing.
		await output(["--note", note.path, "--tasks-file", file, "--owner-names", "Tunde Bello"]);
		expect(readMeetingPendingList(file).stuck).toHaveLength(2);
		const applied = await output([
			"--note",
			note.path,
			"--tasks-file",
			file,
			"--owner-names",
			"Tunde Bello",
			"--apply",
		]);
		expect(applied).toMatchObject({
			mode: "applied",
			result: { created: 4, failed: 0 },
			pendingNotes: 0,
			stuckNotes: 1,
		});
		expect(readMeetingPendingList(file)).toMatchObject({
			items: [],
			stuck: [{ path: elsewhere.path }],
			stuckDropped: 4,
		});

		// The path of the sync configuration: trimmed, and an empty value is the same as no value.
		const home = join(root, "home");
		expect(tasksSyncConfigPath(home, { HARNESSY_TASKS_SYNC_CONFIG: "  /x/sync.json \n" })).toBe("/x/sync.json");
		for (const value of ["", "   ", undefined])
			expect(tasksSyncConfigPath(home, { HARNESSY_TASKS_SYNC_CONFIG: value })).toBe(
				join(home, ".config", "harnessy", "tasks-sync.json"),
			);
		// capture-note reads `ownerNames` from that path, also when the environment value has spaces around it.
		const syncFile = join(root, "names-only.json");
		writeFileSync(syncFile, JSON.stringify({ ownerNames: ["Kemi (Ward 4)"] }));
		vi.stubEnv("HARNESSY_TASKS_SYNC_CONFIG", `  ${syncFile}  `);
		vi.stubEnv("HARNESSY_TASKS_ENDPOINT", "http://127.0.0.1:1");
		vi.stubEnv("HARNESSY_TASKS_TOKEN_FILE", join(root, "absent-token"));
		const named = await output(["--note", note.path, "--tasks-file", join(root, "second.json")]);
		expect(named).toMatchObject({
			ownerNames: ["Kemi (Ward 4)"],
			ownerNamesSource: "sync-config",
			serviceCapable: false,
		});
	});
});
