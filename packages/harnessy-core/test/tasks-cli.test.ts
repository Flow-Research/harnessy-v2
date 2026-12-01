import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { jarvisTasksCommand } from "../src/cli/jarvis-tasks.ts";
import {
	defaultQueuePath,
	defaultRejectedPath,
	enqueueMutation,
	lagosCalendarDate,
	readQueue,
	readSyncConfigFile,
	resolveOwnerNames,
	resolveSyncConfig,
	snoozeDay,
	startTasksHttpServer,
	type TasksHttpServer,
	TasksState,
	taskDayAfter,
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
			summary: "1 due today still open · 1 to chase",
			empty: false,
			focus: { revision: 4, day: "2026-12-01", counts: { overdue: 1, dueToday: 1, chase: 1, open: 4 } },
		});
		expect(evening.focus.snapshotId).toMatch(/^[a-f0-9]{64}$/u);
		// At midday on 5 December the invoice is 7 days late and nothing is due: the slot is empty.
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
		expect(Object.keys(focus.groups)).toEqual(["overdue", "dueToday", "chase", "nextUp", "needsAttention", "new"]);
		expect(focus.groups.nextUp).toMatchObject([{ title: "Tidy the notes", reason: "Yours" }]);
		expect(focus.counts).toMatchObject({ open: 4, snoozed: 0, nextUp: 1 });
		const text = await output([...base, "--format", "text"]);
		expect(text).toContain("Next up (1)\n• Tidy the notes · Yours · Q4 ");
		expect(text).toContain("Needs a date or an owner (0)");
	});

	it("takes owner names from the option, the environment and the login name", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "harnessy-tasks-cli-owner-")), "tasks.json");
		await run(["add", "--tasks-file", file, "--title", "Mine by name", "--owner", "Ada Obi", "--due", "2026-11-30"]);
		const overdue = async (extra: ReadonlyArray<string>) =>
			(
				JSON.parse(await output(["focus", "--tasks-file", file, "--at", at, ...extra])) as {
					counts: { overdue: number };
				}
			).counts.overdue;
		vi.stubEnv("FLOW_USER", "someone-else");
		expect(await overdue([])).toBe(0);
		expect(await overdue(["--owner-names", "Seyi, Ada Obi"])).toBe(1);
		vi.stubEnv("HARNESSY_TASKS_OWNER_NAMES", "ada");
		expect(await overdue([])).toBe(1);
		vi.stubEnv("HARNESSY_TASKS_OWNER_NAMES", "");
		vi.stubEnv("FLOW_USER", "ada");
		expect(await overdue([])).toBe(1);
	});

	it("reads ownerNames from the sync config, keeps them on a rewrite and refuses a bad value", () => {
		const path = join(mkdtempSync(join(tmpdir(), "harnessy-tasks-owner-config-")), "tasks-sync.json");
		const connection = { endpoint: "http://127.0.0.1:9", tokenFile: "/tmp/none" };
		writeFileSync(path, JSON.stringify({ ...connection, ownerNames: ["Ada Obi", " ada "] }));
		const config = resolveSyncConfig({ configFile: path, env: {} });
		expect(
			resolveOwnerNames({ config, env: { USER: "ada", HARNESSY_TASKS_OWNER_NAMES: "A. Obi, ADA OBI" } }),
		).toEqual(["Ada Obi", "ada", "A. Obi"]);
		expect(resolveOwnerNames({ explicit: "Seyi", config, env: { USER: "ada" } })).toEqual(["Seyi"]);
		expect(resolveOwnerNames({ env: {} })).toEqual([]);
		writeSyncConfig(path, config!);
		expect(readSyncConfigFile(path)?.ownerNames).toEqual(["Ada Obi", " ada "]);
		writeFileSync(path, JSON.stringify({ ...connection, ownerNames: "Ada" }));
		expect(() => readSyncConfigFile(path)).toThrow(/invalid_sync_config/u);
	});

	it("refuses an unknown slot, format or instant", async () => {
		const file = await seeded();
		const error = async (args: ReadonlyArray<string>) =>
			(JSON.parse(await output(["digest", "--tasks-file", file, ...args])) as { ok: boolean; error: string }).error;
		expect(await error(["--slot", "night"])).toBe("invalid_slot");
		expect(await error(["--format", "markdown"])).toBe("invalid_format");
		expect(await error(["--at", "tomorrow"])).toBe("invalid_at");
		expect(await error(["--at", "2026-12-01T09:00:00"])).toBe("invalid_at");
	});
});
