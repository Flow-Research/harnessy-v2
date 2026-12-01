import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Schema } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { JarvisLegacyConfig, resolveJarvisConfig } from "../src/jarvis/config-model.ts";
import { runConfiguredFathomPoll } from "../src/jarvis/fathom/host.ts";
import { JarvisPaths } from "../src/jarvis/paths.ts";
import { meetingPendingPath, readMeetingPending, renderMeetingNotePlan } from "../src/jarvis/tasks/capture.ts";
import { startTasksHttpServer, type TasksHttpServer } from "../src/jarvis/tasks/http.ts";
import { TasksState, taskDayAfter } from "../src/jarvis/tasks/store.ts";
import { defaultQueuePath, fetchTransport, readQueue, type TasksTransport } from "../src/jarvis/tasks/sync.ts";

const roots: string[] = [];
const fixture = (selection?: ReadonlyArray<string>, fathom: Record<string, unknown> = {}) => {
	const root = mkdtempSync(join(tmpdir(), "harnessy-fathom-host-"));
	roots.push(root);
	const config = Effect.runSync(
		resolveJarvisConfig(
			Schema.decodeUnknownSync(JarvisLegacyConfig)({
				fathom: {
					...fathom,
					...(selection === undefined ? {} : { poll_accounts: selection }),
					accounts: { research: {}, excluded: {}, personal: {} },
				},
			}),
		),
	);
	const paths = new JarvisPaths({
		targetDir: root,
		canonicalGlobalRoot: root,
		canonicalGlobalContextDir: root,
		canonicalProjectRoot: root,
		canonicalProjectContextDir: root,
		legacyGlobalRoot: root,
		legacyGlobalConfigFile: join(root, "config.yaml"),
		legacyGlobalContextDir: root,
		legacyProjectRoot: root,
		legacyProjectContextDir: root,
		legacyFallbackContextDir: root,
	});
	return { config, paths, inboxRoot: join(root, "inbox"), stateRoot: join(root, "state") };
};
const servers: TasksHttpServer[] = [];
afterEach(async () => {
	for (const server of servers.splice(0)) await server.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("runConfiguredFathomPoll", () => {
	it("binds the selected accounts to injected credentials and a V2 store", async () => {
		const setup = fixture();
		const seen: string[] = [];
		const receipt = await runConfiguredFathomPoll({
			...setup,
			accounts: ["personal"],
			readApiKey: async (_config, _paths, account) => {
				seen.push(account);
				return "synthetic-key";
			},
			fetch: async (input, init) => {
				expect(String(input)).toContain("https://api.fathom.ai/external/v1/meetings");
				expect(new Headers(init?.headers).get("x-api-key")).toBe("synthetic-key");
				return new Response(JSON.stringify({ items: [{ recording_id: "1" }], next_cursor: null }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			},
		});
		expect(seen).toEqual(["personal"]);
		expect(receipt.accounts).toEqual(["personal"]);
		expect(receipt.results[0]?.imported).toBe(1);
	});
	it("uses configured scope and lets explicit selection override it without adding other accounts", async () => {
		for (const accounts of [undefined, ["personal"]]) {
			const setup = fixture(["research", "research"]);
			const selected: string[] = [];
			const receipt = await runConfiguredFathomPoll({
				...setup,
				accounts,
				readApiKey: async (_config, _paths, account) => {
					selected.push(account);
					return "synthetic";
				},
				fetch: async () => new Response(JSON.stringify({ items: [], next_cursor: null })),
			});
			expect(selected).toEqual(accounts ?? ["research"]);
			expect(receipt.accounts).toEqual(selected);
			expect(selected).not.toContain("excluded");
		}
	});
	it("rejects missing, empty and unknown scopes before credentials, networking or writes", async () => {
		for (const selection of [undefined, [], ["unknown"], ["research", "unknown"]]) {
			const setup = fixture(selection);
			let called = false;
			await expect(
				runConfiguredFathomPoll({
					...setup,
					readApiKey: async () => {
						called = true;
						throw new Error("unexpected credential access");
					},
					fetch: async () => {
						called = true;
						throw new Error("unexpected network");
					},
				}),
			).rejects.toThrow(/Fathom|fathom/);
			expect(called).toBe(false);
			expect(existsSync(setup.inboxRoot)).toBe(false);
			expect(existsSync(setup.stateRoot)).toBe(false);
		}
	});
	it("tags new notes by meeting-routes.yaml in the one folder, creates follow-ups once, and never polls an unselected account", async () => {
		const setup = fixture(["research"]);
		const privateRoot = join(setup.paths.targetDir, "private");
		for (const project of ["flow", "acme"]) mkdirSync(join(privateRoot, project, "meetings"), { recursive: true });
		writeFileSync(
			join(privateRoot, "meeting-routes.yaml"),
			"routes:\n  - project: acme\n    keywords: [acme pilot]\n",
		);
		const inboxRoot = join(privateRoot, "meeting-inbox", "fathom");
		const tasksFile = join(setup.paths.targetDir, "tasks.json");
		const recorded = new Date(Date.now() - 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/u, "Z");
		const polled: string[] = [];
		const poll = () =>
			runConfiguredFathomPoll({
				...setup,
				inboxRoot,
				sourceRoot: join(privateRoot, "flow", "meetings"),
				followups: { tasksFile },
				readApiKey: async (_config, _paths, account) => {
					polled.push(account);
					return "synthetic";
				},
				fetch: async () =>
					new Response(
						JSON.stringify({
							items: [
								{
									recording_id: 701,
									meeting_title: "Acme pilot review",
									recording_start_time: recorded,
									created_at: recorded,
									share_url: "https://fathom.video/share/example-701",
									action_items: [
										{ description: "Draft the pilot terms", completed: false, assignee: { name: "Ada" } },
									],
								},
							],
							next_cursor: null,
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
			});
		const first = await poll();
		expect(polled).toEqual(["research"]);
		expect(first.importedNotes?.notes.map((note) => note.project)).toEqual(["acme"]);
		const path = first.importedNotes!.paths[0]!;
		// The importer files by the recording's UTC date, so take the year from it.
		const year = String(new Date(recorded).getUTCFullYear());
		expect(path.startsWith(join(privateRoot, "flow", "meetings", year))).toBe(true);
		expect(readFileSync(path, "utf8")).toContain("- Project: acme\n");
		expect(readFileSync(path, "utf8")).toContain("- [ ] Draft the pilot terms (owner: Ada)");
		expect(first.followups).toMatchObject({ created: 1, existing: 0, queued: 0 });
		expect(first.tasksSync).toEqual({ state: "skipped", remaining: 0 });
		const second = await poll();
		expect(second.importedNotes).toMatchObject({ imported: 0, existing: 1 });
		expect(second.followups).toMatchObject({ created: 0, notes: 0 });
		const items = new TasksState(tasksFile).read().items;
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			kind: "followup",
			project: "acme",
			due: null,
			source: { kind: "meeting", path },
		});
	});

	// Invented people and commitments, in the shape of a real Fathom summary.
	const link = (text: string, at: number) =>
		`[${text}](https://fathom.video/share/example-801?tab=summary&timestamp=${at}.0)`;
	const NEXT_STEPS = [
		"## Meeting Purpose",
		"",
		link("Plan the school fair.", 10),
		"",
		"## Next Steps",
		"",
		`  - ${link("**Tunde:**", 20)}`,
		`      - ${link("Review the fair budget and the stall plan; send comments by tomorrow.", 21)}`,
		`      - ${link("Register the `fair-day` web address ($9); Kemi will pay.", 22)}`,
		`  - ${link("**Kemi:**", 30)}`,
		`      - ${link("Write the full money process (gift → bank → report).", 31)}`,
		`      - ${link("Ask the lawyer about the two company options (one group vs. two).", 32)}`,
		`  - ${link("**Bayo:**", 40)}`,
		`      - ${link("Apply Tunde's comments to the stall plan.", 41)}`,
		`      - ${link("Add photos of all helpers, with two teachers or more.", 42)}`,
	].join("\n");
	const pollSetup = (
		options: {
			readonly fathom?: Record<string, unknown>;
			readonly actionItems?: ReadonlyArray<unknown>;
			readonly title?: string;
			/** False: the poll takes the names from the configuration. */
			readonly passOwnerNames?: boolean;
			readonly recordedBy?: string;
		} = {},
	) => {
		const setup = fixture(["research"], options.fathom);
		const privateRoot = join(setup.paths.targetDir, "private");
		mkdirSync(join(privateRoot, "flow", "meetings"), { recursive: true });
		const inboxRoot = join(privateRoot, "meeting-inbox", "fathom");
		const tasksFile = join(setup.paths.targetDir, "tasks.json");
		const recorded = new Date(Date.now() - 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/u, "Z");
		const poll = (dryRun = false, store: Record<string, unknown> = {}) =>
			runConfiguredFathomPoll({
				...setup,
				inboxRoot,
				sourceRoot: join(privateRoot, "flow", "meetings"),
				followups: {
					tasksFile,
					...(options.passOwnerNames === false ? {} : { ownerNames: ["Tunde Bello"] }),
					...store,
				},
				dryRun,
				readApiKey: async () => "synthetic",
				fetch: async () =>
					new Response(
						JSON.stringify({
							items: [
								{
									recording_id: 801,
									meeting_title: options.title ?? "School fair review",
									recording_start_time: recorded,
									created_at: recorded,
									share_url: "https://fathom.video/share/example-801",
									default_summary: { markdown_formatted: NEXT_STEPS },
									...(options.recordedBy === undefined
										? {}
										: { recorded_by: { name: options.recordedBy, email: "recorder@example.com" } }),
									...(options.actionItems === undefined ? {} : { action_items: options.actionItems }),
								},
							],
							next_cursor: null,
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					),
			});
		return { setup, privateRoot, inboxRoot, tasksFile, day: recorded.slice(0, 10), poll };
	};
	const files = (root: string): string[] =>
		readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => join(entry.parentPath, entry.name))
			.sort();

	it("creates follow-ups from a summary that has only Next Steps, once", async () => {
		const { poll, tasksFile, day } = pollSetup();
		const first = await poll();
		expect(first.importedNotes).toMatchObject({ imported: 1 });
		expect(first.importedNotes!.notes[0]!.actionItems).toEqual([]);
		expect(first.followups).toMatchObject({ notes: 1, created: 6, existing: 0, failed: 0, duplicates: 0 });
		const path = first.importedNotes!.paths[0]!;
		const lines = readFileSync(path, "utf8").split("\n");
		const items = new TasksState(tasksFile).read().items;
		expect(
			items.map((item) => [item.title, item.owner, item.status, item.waitingOn, item.due, item.dueAuthority]),
		).toEqual([
			[
				"Review the fair budget and the stall plan; send comments by tomorrow.",
				"Tunde",
				"todo",
				null,
				taskDayAfter(day, 1),
				"candidate",
			],
			["Register the fair-day web address ($9); Kemi will pay.", "Tunde", "todo", null, null, null],
			["Write the full money process (gift → bank → report).", "Kemi", "waiting", "Kemi", null, null],
			["Ask the lawyer about the two company options (one group vs. two).", "Kemi", "waiting", "Kemi", null, null],
			["Apply Tunde's comments to the stall plan.", "Bayo", "waiting", "Bayo", null, null],
			["Add photos of all helpers, with two teachers or more.", "Bayo", "waiting", "Bayo", null, null],
		]);
		for (const item of items) {
			expect(item).toMatchObject({
				kind: "followup",
				captureKind: "summary",
				project: "flow",
				link: "https://fathom.video/share/example-801",
				source: { kind: "meeting", path },
			});
			// The source line is the line of the commitment in the written note.
			expect(lines[item.source.line! - 1]).toContain(item.title.slice(0, 10));
		}
		const second = await poll();
		expect(second.importedNotes).toMatchObject({ imported: 0, existing: 1 });
		expect(second.followups).toMatchObject({ notes: 0, created: 0 });
		expect(new TasksState(tasksFile).read().items).toHaveLength(6);
	});

	it("creates no duplicate when an action item and a Next Steps line state one commitment", async () => {
		const { poll, tasksFile } = pollSetup({
			actionItems: [
				{
					description: "Write the full money process (gift, bank, report)",
					completed: false,
					assignee: { name: "Kemi Ade" },
				},
				{ description: "Order the tents", completed: false, assignee: { name: "Tunde Bello" } },
				{
					description: "Apply Tunde's comments to the stall plan",
					completed: true,
					assignee: { name: "Bayo Eze" },
				},
			],
		});
		const first = await poll();
		expect(first.followups).toMatchObject({ created: 7, duplicates: 1, failed: 0 });
		const items = new TasksState(tasksFile).read().items;
		expect(items.map((item) => [item.captureKind, item.title, item.status])).toEqual([
			["action", "Write the full money process (gift, bank, report)", "waiting"],
			["action", "Order the tents", "todo"],
			["summary", "Review the fair budget and the stall plan; send comments by tomorrow.", "todo"],
			["summary", "Register the fair-day web address ($9); Kemi will pay.", "todo"],
			["summary", "Ask the lawyer about the two company options (one group vs. two).", "waiting"],
			["summary", "Apply Tunde's comments to the stall plan.", "waiting"],
			["summary", "Add photos of all helpers, with two teachers or more.", "waiting"],
		]);
		// Fathom marks one action complete. Its Next Steps line stays open and is reported, not closed.
		expect(first.followups!.suggestions.map((entry) => entry.title)).toEqual([
			"Apply Tunde's comments to the stall plan.",
		]);
		expect(new Set(items.map((item) => item.id)).size).toBe(7);
	});

	it("writes nothing in a dry run and plans the items that the next real pass creates", async () => {
		const { setup, poll, tasksFile } = pollSetup();
		const before = files(setup.paths.targetDir);
		const dry = await poll(true);
		expect(files(setup.paths.targetDir)).toEqual(before);
		expect(existsSync(setup.stateRoot)).toBe(false);
		expect(existsSync(tasksFile)).toBe(false);
		expect(dry.followups).toBeNull();
		expect(dry.tasksSync).toBeNull();
		expect(dry.results[0]).toMatchObject({ fetched: 1, imported: 1, failure: null });
		expect(dry.importedNotes).toMatchObject({ imported: 1 });
		expect(dry.plan).toHaveLength(1);
		const printed = renderMeetingNotePlan(dry.plan![0]!);
		expect(printed[0]).toMatch(
			/^note \d{4}-\d{2}-\d{2} School fair review: 6 to create, 0 stored already, 0 same as an action item$/u,
		);
		expect(printed[1]).toMatch(
			/^ {2}\+ summary \| owner Tunde \| todo \| due \d{4}-\d{2}-\d{2} unconfirmed \| dueText "by tomorrow" \| Review the fair budget/u,
		);
		expect(printed[3]).toBe(
			"  + summary | owner Kemi | waiting | due none | dueText none | Write the full money process (gift → bank → report).",
		);
		// A second dry run sees the same new note: the first one saved no checkpoint.
		expect((await poll(true)).plan![0]!.items).toHaveLength(6);
		const real = await poll();
		expect(real.followups).toMatchObject({ created: 6 });
		expect(new TasksState(tasksFile).read().items.map((item) => item.id)).toEqual(
			dry.plan![0]!.items.map((entry) => entry.item.id),
		);
		expect(real.importedNotes!.paths).toEqual(dry.importedNotes!.paths);
		// After the real pass a dry run finds no new note and changes no file.
		const after = files(setup.paths.targetDir).map((file) => [file, readFileSync(file, "utf8")]);
		expect((await poll(true)).plan).toEqual([]);
		expect(files(setup.paths.targetDir).map((file) => [file, readFileSync(file, "utf8")])).toEqual(after);
	});

	it("captures as before when fathom.next_steps is off", async () => {
		const actionItems = [{ description: "Order the tents", completed: false, assignee: { name: "Kemi Ade" } }];
		const off = pollSetup({ fathom: { next_steps: false }, actionItems });
		expect(off.setup.config.fathom.nextSteps).toBe(false);
		expect(pollSetup().setup.config.fathom.nextSteps).toBeUndefined();
		const receipt = await off.poll();
		expect(receipt.followups).toMatchObject({ created: 1, existing: 0, queued: 0, duplicates: 0, suggestions: [] });
		const items = new TasksState(off.tasksFile).read().items;
		expect(items).toHaveLength(1);
		// Only the action item, `todo` although another person owns it, with no capture kind and no date.
		expect(items[0]).toMatchObject({
			title: "Order the tents",
			kind: "followup",
			status: "todo",
			owner: "Kemi Ade",
			waitingOn: null,
			due: null,
			dueAuthority: null,
			captureKind: null,
		});
		// The note still holds the summary. Only the capture changes.
		expect(readFileSync(receipt.importedNotes!.paths[0]!, "utf8")).toContain("### Next Steps");
	});

	it("takes the user's names from fathom.owner_names and never reads the title or the metadata as a commitment", async () => {
		const { poll, tasksFile, setup } = pollSetup({
			title: "Next Steps",
			passOwnerNames: false,
			fathom: { owner_names: ["Tunde Bello", "TB"] },
			actionItems: [{ description: "Order the tents", completed: false, assignee: { name: "Tunde Bello" } }],
		});
		expect(setup.config.fathom.ownerNames).toEqual(["Tunde Bello", "TB"]);
		const receipt = await poll();
		expect(readFileSync(receipt.importedNotes!.paths[0]!, "utf8").startsWith("# Next Steps\n")).toBe(true);
		const items = new TasksState(tasksFile).read().items;
		// One action item and six Next Steps lines. No metadata line ("Date:", "Project:") is an item.
		expect(items).toHaveLength(7);
		expect(items.filter((item) => /Date|Project|Fingerprint|Participants/u.test(item.title))).toEqual([]);
		expect(items[0]).toMatchObject({
			title: "Order the tents",
			owner: "Tunde Bello",
			status: "todo",
			waitingOn: null,
		});
		expect(items.filter((item) => item.owner === "Tunde").map((item) => item.status)).toEqual(["todo", "todo"]);
		expect(items.filter((item) => item.owner === "Kemi").map((item) => item.status)).toEqual(["waiting", "waiting"]);
	});

	const ACTIONS = [
		{ description: "Order the tents", completed: false, assignee: { name: "Tunde Bello" } },
		{ description: "Print the tickets", completed: false, assignee: { name: "Kemi Ade" } },
	];
	const ownStatuses = (tasksFile: string) =>
		new TasksState(tasksFile)
			.read()
			.items.filter((item) => item.owner === "Tunde Bello" || item.owner === "Tunde")
			.map((item) => item.status);

	it("reads the user's own Fathom name as the user when only the login name is known, and says so", async () => {
		const { poll, tasksFile } = pollSetup({ passOwnerNames: false, actionItems: ACTIONS });
		const dry = await poll(true, { env: { USER: "tunde" } });
		expect(dry.plan![0]!.ownerNamesSource).toBe("login");
		const receipt = await poll(false, { env: { USER: "tunde" } });
		expect(receipt.followups).toMatchObject({ created: 8, ownerNamesSources: ["login"] });
		// "Tunde Bello" (the action item) and "Tunde" (Next Steps) are the user: `todo`, never `waiting` on himself.
		expect(ownStatuses(tasksFile)).toEqual(["todo", "todo", "todo"]);
		expect(new TasksState(tasksFile).read().items.find((item) => item.owner === "Kemi Ade")).toMatchObject({
			status: "waiting",
			waitingOn: "Kemi Ade",
		});
	});

	it("adds the recorder of the meeting to the user's names and writes the name to the note", async () => {
		const { poll, tasksFile } = pollSetup({ passOwnerNames: false, actionItems: ACTIONS, recordedBy: "Tunde Bello" });
		// The login name is another word, so only the recorder can make these items the user's.
		const receipt = await poll(false, { env: { USER: "office-mac" } });
		expect(receipt.followups).toMatchObject({ created: 8, ownerNamesSources: ["names"] });
		expect(receipt.importedNotes!.notes[0]!.recorder).toBe("Tunde Bello");
		expect(ownStatuses(tasksFile)).toEqual(["todo", "todo", "todo"]);
		const text = readFileSync(receipt.importedNotes!.paths[0]!, "utf8");
		expect(text).toContain(
			"- Recording: https://fathom.video/share/example-801\n- Recorded By: Tunde Bello\n\n## Executive Summary",
		);
		// Without the recorder and with that login name, nobody is the user and the output can say so.
		const other = pollSetup({ passOwnerNames: false, actionItems: ACTIONS });
		const second = await other.poll(false, { env: { USER: "office-mac" } });
		expect(second.followups!.ownerNamesSources).toEqual(["login"]);
		expect(ownStatuses(other.tasksFile)).toEqual(["waiting", "waiting", "waiting"]);
	});

	it("captures as before against an old task service, syncs later writes, and adds Next Steps after the upgrade", async () => {
		const { poll, tasksFile, setup } = pollSetup({ actionItems: ACTIONS });
		const remoteFile = join(setup.paths.targetDir, "remote.json");
		const tokenFile = join(setup.paths.targetDir, "token");
		const token = "test-token-not-a-secret-for-unit-tests";
		writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
		const server = await startTasksHttpServer({ file: remoteFile, token, host: "127.0.0.1", port: 0 });
		servers.push(server);
		const syncConfig = { endpoint: server.url, tokenFile };
		const calls: string[] = [];
		const old: TasksTransport = {
			request: async (request) => {
				calls.push(`${request.method} ${request.path}`);
				if (request.path === "/v1/health")
					return { status: 200, body: { ok: true, capabilities: ["edit", "promote"] } };
				if (request.path === "/v1/followups/ingest")
					for (const item of (request.body as { items: ReadonlyArray<Record<string, unknown>> }).items)
						expect(Object.keys(item).sort()).toEqual([
							"fingerprint",
							"id",
							"line",
							"link",
							"owner",
							"project",
							"title",
						]);
				return fetchTransport.request(request);
			},
		};
		// The Mac is upgraded first. The service is the old one.
		const dry = await poll(true, { syncConfig, transport: old });
		expect(dry).toMatchObject({ serviceCapable: false, pendingNotes: 0 });
		expect(dry.plan![0]).toMatchObject({ deferred: true });
		expect(dry.plan![0]!.items.map((entry) => entry.item.title)).toEqual(["Order the tents", "Print the tickets"]);
		expect(existsSync(tasksFile)).toBe(false);
		expect(existsSync(meetingPendingPath(tasksFile))).toBe(false);
		const first = await poll(false, { syncConfig, transport: old });
		expect(first).toMatchObject({
			serviceCapable: false,
			pending: null,
			pendingNotes: 1,
			followups: { created: 2, queued: 1, deferred: 1 },
			tasksSync: { state: "synced", replayed: 1, remaining: 0, rejected: 0 },
		});
		expect(first.tasksSync).not.toHaveProperty("heldBack");
		expect(calls.filter((call) => call === "GET /v1/health")).toHaveLength(2);
		expect(new TasksState(tasksFile).read().items.map((item) => [item.title, item.status, item.captureKind])).toEqual(
			[
				["Order the tents", "todo", null],
				["Print the tickets", "todo", null],
			],
		);
		expect(new TasksState(remoteFile).read().items).toHaveLength(2);
		expect(readQueue(defaultQueuePath(tasksFile)).items).toEqual([]);
		expect(readMeetingPending(tasksFile)).toEqual([
			{ path: first.importedNotes!.paths[0]!, fingerprint: first.importedNotes!.notes[0]!.fingerprint },
		]);
		// A later pass against the old service has no new note. The note stays pending and nothing is held back.
		const again = await poll(false, { syncConfig, transport: old });
		expect(again).toMatchObject({
			serviceCapable: false,
			pending: null,
			pendingNotes: 1,
			followups: { notes: 0, created: 0 },
		});
		// The service is upgraded. The next pass captures the pending note from its file, once.
		const upgraded = await poll(false, { syncConfig });
		expect(upgraded).toMatchObject({
			serviceCapable: true,
			pendingNotes: 0,
			pending: { captured: 1, remaining: 0, result: { created: 6, existing: 2, failed: 0 } },
			tasksSync: { state: "synced", replayed: 1, remaining: 0 },
		});
		const local = new TasksState(tasksFile).read().items;
		expect(local).toHaveLength(8);
		// The action items of the first pass are the same two rows. The Next Steps items are new.
		expect(local.slice(0, 2).map((item) => [item.title, item.status, item.captureKind])).toEqual([
			["Order the tents", "todo", null],
			["Print the tickets", "todo", null],
		]);
		expect(local.slice(2).every((item) => item.captureKind === "summary")).toBe(true);
		expect(new Set(local.map((item) => item.id)).size).toBe(8);
		expect(
			new TasksState(remoteFile)
				.read()
				.items.map((item) => item.id)
				.sort(),
		).toEqual(local.map((item) => item.id).sort());
		const last = await poll(false, { syncConfig });
		expect(last).toMatchObject({ pending: null, pendingNotes: 0, followups: { created: 0 } });
		expect(new TasksState(tasksFile).read().items).toHaveLength(8);
	});
});
