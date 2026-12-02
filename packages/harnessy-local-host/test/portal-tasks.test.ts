import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	applyQueuedLocally,
	buildFocus,
	defaultQueuePath,
	defaultRejectedPath,
	enqueueMutation,
	type Focus,
	fetchTransport,
	readQueue,
	readRejected,
	resolveOwnerNames,
	startTasksHttpServer,
	syncTasks,
	type TasksHttpServer,
	TasksState,
	type TasksSyncConfig,
	type TasksTransport,
	taskFingerprint,
	writeQueue,
} from "@harnessy/core/tasks";
import { afterEach, describe, expect, it } from "vitest";
import { startPortalServer } from "../src/portal/server.ts";
import { createPortalSources } from "../src/portal/sources.ts";
import { TasksSyncStatus } from "../src/portal/tasks-sync-status.ts";
import {
	buildPortalHome,
	cleanupPortalFixtures,
	FIXTURE_NOW,
	FIXTURE_USER,
	tempDir,
} from "./support/portal-fixture.ts";
import { installProof, rawRequest } from "./support/portal-http.ts";

afterEach(cleanupPortalFixtures);

const start = async (
	home: string,
	tasks: TasksState,
	tasksSync?: () => TasksSyncConfig | undefined,
	tasksSyncStatus?: TasksSyncStatus,
	tasksTransport?: TasksTransport,
	extra: {
		readonly env?: NodeJS.ProcessEnv;
		readonly cacheTtlMs?: number;
		readonly clock?: () => number;
	} = {},
) => {
	const clock = extra.clock ?? (() => FIXTURE_NOW.getTime());
	const token = "e".repeat(43);
	const server = await startPortalServer({
		installToken: token,
		port: 0,
		tasksSync,
		tasksSyncStatus,
		...(tasksTransport === undefined ? {} : { tasksTransport }),
		// Each list request reads the sources again, so a test sees a change at once.
		cacheTtlMs: extra.cacheTtlMs ?? 0,
		// The portal fixes the day of an outcome and of a stored brief row with this clock.
		clock,
		version: "test",
		tasks,
		sources: createPortalSources({
			homeRoot: home,
			env: extra.env ?? { USER: FIXTURE_USER },
			probe: () => "unsupported",
			probePort: async () => false,
			timeoutMs: 250,
			clock: () => new Date(clock()),
			tasks,
			tasksSync,
			tasksSyncStatus,
		}),
	});
	const issued = await rawRequest(server.port, {
		method: "POST",
		path: "/v1/session/code",
		headers: await installProof(server.port, token, "POST", "/v1/session/code"),
	});
	const grant = await rawRequest(server.port, {
		method: "POST",
		path: "/v1/session/exchange",
		headers: { Origin: server.origin, "Content-Type": "application/json" },
		body: JSON.stringify({ code: (issued.json as { code: string }).code }),
	});
	const bearer = `Bearer ${(grant.json as { token: string }).token}`;
	const auth = { Origin: server.origin, "Content-Type": "application/json", Authorization: bearer };
	const post = (body: unknown, headers: Record<string, string> = auth) =>
		rawRequest(server.port, {
			method: "POST",
			path: "/v1/tasks/action",
			headers,
			body: typeof body === "string" ? body : JSON.stringify(body),
		});
	const list = () => rawRequest(server.port, { path: "/v1/tasks", headers: { Authorization: bearer } });
	return { server, token, post, list, auth };
};

const titles = async (list: () => ReturnType<typeof rawRequest>) => {
	const listed = await list();
	expect(listed.status).toBe(200);
	return (
		listed.json as {
			tiles: { tasks: { data: { tasks: Array<{ id: string; title: string; inStore: boolean; status: string }> } } };
		}
	).tiles.tasks.data.tasks;
};

describe("tasks routes", () => {
	it("protects task actions, refuses unsynced priority edits and records outcomes", async () => {
		const fixture = await buildPortalHome("tasks-routes");
		const tasks = new TasksState(join(fixture.home, "tasks.json"), () => FIXTURE_NOW);
		const { server, post, list, auth, token } = await start(fixture.home, tasks);
		try {
			expect(
				(
					await rawRequest(server.port, {
						path: "/v1/tasks/action",
						method: "POST",
						headers: await installProof(server.port, token, "POST", "/v1/tasks/action"),
						body: JSON.stringify({ action: "add", title: "x" }),
					})
				).status,
			).toBe(401);
			expect((await post({ action: "add", title: "x" }, { ...auth, Authorization: "" })).status).toBe(401);
			const { Origin: _origin, ...noOrigin } = auth;
			expect((await post({ action: "add", title: "x" }, noOrigin)).status).toBe(403);
			for (const body of [
				"null",
				"[]",
				"{",
				{ action: "add" },
				{ action: "insert", title: "x" },
				{ action: "complete" },
			])
				expect((await post(body)).status).toBe(400);

			const first = await post({ action: "add", title: "Ship the close-out", priority: 20 });
			expect(first.status).toBe(200);
			// Without sync settings a write stays in the local store, and the answer says so.
			expect(first.json).toMatchObject({ mode: "local", revision: 1 });
			const firstId = (first.json as { item: { id: string } }).item.id;
			const inserted = await post({ action: "insert", title: "First in line", index: 0, priority: 5 });
			expect(inserted.status).toBe(200);
			const insertedId = (inserted.json as { item: { id: string } }).item.id;
			expect(tasks.read().items.map((item) => item.title)).toEqual(["First in line", "Ship the close-out"]);

			expect((await post({ action: "reorder", ids: [firstId, insertedId] })).status).toBe(503);
			expect((await post({ action: "setPriority", id: firstId, priority: 1 })).json).toEqual({
				error: "priority_sync_unconfigured",
			});
			expect(tasks.read().items.map((item) => item.id)).toEqual([insertedId, firstId]);
			expect((await post({ action: "complete", id: firstId })).status).toBe(200);
			expect(tasks.read().items.find((item) => item.id === firstId)).toMatchObject({
				status: "done",
				outcome: "done",
			});
			expect((await post({ action: "outcome", id: insertedId, outcome: "carried" })).status).toBe(200);
			expect(tasks.read().items.find((item) => item.id === insertedId)).toMatchObject({
				status: "todo",
				outcome: "carried",
				carriedFrom: "2026-10-17",
			});
			expect((await post({ action: "outcome", id: insertedId, outcome: "delegated" })).json).toEqual({
				error: "owner_required",
			});
			expect((await post({ action: "outcome", id: insertedId, outcome: "delegated", owner: "Seyi" })).status).toBe(
				200,
			);
			expect(tasks.read().items.find((item) => item.id === insertedId)).toMatchObject({
				status: "waiting",
				outcome: "delegated",
				owner: "Seyi",
			});

			const rows = await titles(list);
			expect(rows.some((row) => row.title === "Ship the close-out" && row.inStore)).toBe(true);
			const before = readFileSync(tasks.file);
			await list();
			expect(readFileSync(tasks.file)).toEqual(before);
		} finally {
			await server.close();
		}
	});

	it("adds a follow-up and resolves it with a note", async () => {
		const fixture = await buildPortalHome("tasks-followups");
		const tasks = new TasksState(join(fixture.home, "tasks.json"), () => FIXTURE_NOW);
		const { server, post, list } = await start(fixture.home, tasks);
		try {
			const added = await post({
				action: "add",
				title: "Signed SOW from Tjaart",
				kind: "followup",
				owner: "Tjaart",
				waitingOn: "signature",
				due: "2026-11-30",
				link: "https://mail.example.com/thread/1",
			});
			expect(added.status).toBe(200);
			const item = (added.json as { item: { id: string } }).item;
			expect(added.json).toMatchObject({ item: { kind: "followup", status: "waiting", waitingOn: "signature" } });
			expect(
				(await post({ action: "add", title: "x", kind: "followup", link: "javascript:alert(1)" })).json,
			).toEqual({ error: "invalid_link" });
			expect((await post({ action: "add", title: "x", kind: "chore" })).json).toEqual({ error: "invalid_kind" });
			expect((await post({ action: "resolve", id: item.id, note: 5 })).status).toBe(400);
			expect((await post({ action: "resolve", id: item.id, extra: true })).status).toBe(400);
			expect((await post({ action: "resolve", id: item.id, note: "n".repeat(501) })).json).toEqual({
				error: "invalid_resolution",
			});
			const resolved = await post({ action: "resolve", id: item.id, note: "Signed today." });
			expect(resolved.status).toBe(200);
			expect(resolved.json).toMatchObject({ item: { status: "done", resolution: "Signed today." } });
			const row = (await titles(list)).find((entry) => entry.id === item.id);
			expect(row).toMatchObject({ kind: "followup", status: "done", resolution: "Signed today." });
			expect(tasks.read().items.map((entry) => entry.title)).toEqual(["Signed SOW from Tjaart"]);
		} finally {
			await server.close();
		}
	});

	it("ingests a derived brief item on first action and keeps its UUID", async () => {
		const fixture = await buildPortalHome("tasks-ingest-action");
		const tasks = new TasksState(join(fixture.home, "tasks.json"), () => FIXTURE_NOW);
		const { server, post, list } = await start(fixture.home, tasks);
		try {
			const derived = (await titles(list)).find((row) => row.title === "Settle the mandate");
			expect(derived?.inStore).toBe(false);
			expect(derived?.id).toMatch(/^[a-f0-9]{64}$/u);
			const completed = await post({ action: "complete", id: derived!.id });
			expect(completed.status).toBe(200);
			const storedId = (completed.json as { item: { id: string } }).item.id;
			expect(storedId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu);
			const again = (await titles(list)).find((row) => row.title === "Settle the mandate");
			expect(again).toMatchObject({ id: storedId, inStore: true, status: "done" });
			expect((await post({ action: "complete", id: storedId })).status).toBe(200);
		} finally {
			await server.close();
		}
	});
});

it("keeps portal priority and order through sync and reports stale, queued, and offline edits", async () => {
	const fixture = await buildPortalHome("priority-sync");
	const dir = mkdtempSync(fileURLToPath(new URL("./priority-service-", import.meta.url)));
	const remote = new TasksState(join(dir, "primary.json"));
	const cache = new TasksState(join(dir, "cache.json"));
	const one = remote.add({ title: "First", priority: 100 });
	const two = remote.add({ title: "Second", priority: 101 });
	cache.installSnapshot(remote.read());
	const token = "fixture-credential";
	const service = await startTasksHttpServer({ file: remote.file, token, enablePriorityBatch: true });
	const config = { endpoint: service.url, tokenFile: join(dir, "credential") };
	writeFileSync(config.tokenFile, token, { mode: 0o600 });
	const { server, post, list } = await start(fixture.home, cache, () => config);
	try {
		expect((await post({ action: "setPriority", id: two.id, priority: 7 })).json).toMatchObject({
			item: { id: two.id, priority: 7 },
		});
		expect((await post({ action: "reorder", ids: [two.id, one.id] })).status).toBe(200);
		await syncTasks({ tasksFile: cache.file, config });
		expect(cache.read()).toEqual(remote.read());
		expect(cache.read().items.map((t) => [t.title, t.priority])).toEqual([
			["Second", 7],
			["First", 100],
		]);
		expect((await titles(list)).find((r) => r.id === two.id)).toMatchObject({ priority: 7 });
		// Hold the final GET response until a newer portal edit has committed.
		let gets = 0;
		await syncTasks({
			tasksFile: cache.file,
			config,
			transport: {
				request: async (input) => {
					const response = await fetchTransport.request(input);
					if (++gets === 2)
						expect((await post({ action: "setPriority", id: two.id, priority: 5 })).status).toBe(200);
					return response;
				},
			},
		});
		expect(cache.read()).toEqual(remote.read());
		expect(cache.read().items[0]?.priority).toBe(5);
		const baseline = readFileSync(cache.file);
		remote.setPriority(one.id, 99);
		expect(await post({ action: "setPriority", id: one.id, priority: 2 })).toMatchObject({
			status: 409,
			json: { error: "stale_revision" },
		});
		writeQueue(defaultQueuePath(cache.file), { version: 1, items: [{ op: "resolve", id: one.id }] });
		expect(await post({ action: "setPriority", id: one.id, priority: 2 })).toMatchObject({
			status: 409,
			json: { error: "sync_pending_edits_first" },
		});
		writeQueue(defaultQueuePath(cache.file), { version: 1, items: [] });
		await service.close();
		expect((await post({ action: "setPriority", id: two.id, priority: 8 })).status).toBe(503);
		expect(readFileSync(cache.file)).toEqual(baseline);
	} finally {
		await server.close();
		await service.close().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
	}
});

interface Row {
	readonly id: string;
	readonly title: string;
	readonly inStore: boolean;
	readonly status: string;
	readonly group: string;
	readonly kind: string;
	readonly source: { readonly kind: string; readonly displayRef: string };
}

interface SyncTile {
	readonly configured: boolean;
	readonly lastSyncedAt: string | null;
	readonly pending: number;
	readonly rejected: number;
	readonly heldBack: { readonly count: number; readonly missing: readonly string[] } | null;
	readonly safetyCopies: { readonly count: number; readonly newest: string } | null;
	readonly lastError: { readonly code: string; readonly at: string } | null;
	readonly revision: number | null;
}

const tile = async (list: () => ReturnType<typeof rawRequest>) => {
	const listed = await list();
	expect(listed.status).toBe(200);
	const tasks = (listed.json as { tiles: { tasks: { state: string; data: { tasks: Row[]; sync: SyncTile } } } }).tiles
		.tasks;
	expect(tasks.state).toBe("ok");
	return tasks.data;
};

type Item = Record<string, unknown> & { readonly id: string };
const itemOf = (response: { readonly json: unknown }): Item => (response.json as { item: Item }).item;
const find = (state: TasksState, id: string) => state.read().items.find((item) => item.id === id);

/**
 * A portal whose task cache syncs with a real local task service. The service
 * and both stores are in a temporary directory; nothing outside it is read or
 * written.
 */
const syncedPortal = async (
	name: string,
	seed: (remote: TasksState) => void = () => undefined,
	transport?: TasksTransport,
) => {
	const fixture = await buildPortalHome(name);
	const dir = tempDir(`${name}-service`);
	const remote = new TasksState(join(dir, "primary.json"));
	const cache = new TasksState(join(dir, "cache.json"), () => FIXTURE_NOW);
	seed(remote);
	if (remote.read().revision > 0) cache.installSnapshot(remote.read());
	const token = "fixture-credential";
	let service: TasksHttpServer | undefined = await startTasksHttpServer({ file: remote.file, token });
	const port = service.port;
	const config = { endpoint: service.url, tokenFile: join(dir, "credential") };
	writeFileSync(config.tokenFile, token, { mode: 0o600 });
	const status = new TasksSyncStatus();
	const portal = await start(fixture.home, cache, () => config, status, transport);
	const stopService = async () => {
		await service?.close();
		service = undefined;
	};
	return {
		...portal,
		remote,
		cache,
		config,
		status,
		stopService,
		startService: async () => {
			service = await startTasksHttpServer({ file: remote.file, token, port });
		},
		close: async () => {
			await portal.server.close();
			await stopService().catch(() => undefined);
		},
	};
};

describe("portal task writes through sync", () => {
	it("sends add, follow-up, complete, outcome, resolve and edit to the service, and a sync keeps each change", async () => {
		const portal = await syncedPortal("sync-online", (remote) => {
			remote.add({ title: "Check me off" });
			remote.add({ title: "Carry me" });
			remote.addFollowup({ title: "Resolve me", waitingOn: "a reply" });
			remote.add({ title: "Edit me" });
		});
		const { post, list, remote, cache, config } = portal;
		const [check, carry, resolve, edit] = remote.read().items.map((item) => item.id) as [
			string,
			string,
			string,
			string,
		];
		/** After a sync the cache is the service's copy, so nothing that the portal wrote was lost. */
		const syncAndCompare = async () => {
			const result = await syncTasks({ tasksFile: cache.file, config });
			expect(result).toMatchObject({ replayed: 0, remaining: 0, rejected: 0 });
			expect(cache.read()).toEqual(remote.read());
		};
		try {
			const added = await post({
				action: "insert",
				title: "Added online",
				owner: "Ada",
				due: "2026-10-20",
				priority: 7,
				index: 0,
			});
			expect(added).toMatchObject({ status: 200, json: { mode: "remote", item: { title: "Added online" } } });
			const addedId = itemOf(added).id;
			expect(remote.read().items[0]).toMatchObject({
				id: addedId,
				kind: "task",
				owner: "Ada",
				due: "2026-10-20",
				dueAuthority: "human",
				priority: 7,
			});
			await syncAndCompare();
			expect(cache.read().items[0]?.id).toBe(addedId);

			const followup = await post({
				action: "add",
				title: "Signed SOW",
				kind: "followup",
				owner: "Tjaart",
				waitingOn: "signature",
				link: "https://mail.example.com/thread/1",
			});
			expect(followup).toMatchObject({ status: 200, json: { mode: "remote" } });
			// The service stored a follow-up, not a task: the follow-up route was used.
			expect(find(remote, itemOf(followup).id)).toMatchObject({
				kind: "followup",
				status: "waiting",
				waitingOn: "signature",
				link: "https://mail.example.com/thread/1",
			});
			await syncAndCompare();
			expect(find(cache, itemOf(followup).id)).toMatchObject({ kind: "followup", waitingOn: "signature" });

			expect(await post({ action: "complete", id: check })).toMatchObject({ status: 200, json: { mode: "remote" } });
			expect(find(remote, check)).toMatchObject({ status: "done", outcome: "done" });
			await syncAndCompare();
			expect(find(cache, check)).toMatchObject({ status: "done", outcome: "done" });

			expect(await post({ action: "outcome", id: carry, outcome: "carried" })).toMatchObject({
				status: 200,
				json: { mode: "remote" },
			});
			// The portal fixes the day, so the service records the portal's Lagos day and not its own.
			expect(find(remote, carry)).toMatchObject({
				outcome: "carried",
				carriedFrom: "2026-10-17",
			});
			await syncAndCompare();
			expect(find(cache, carry)).toMatchObject({ outcome: "carried" });

			expect(await post({ action: "resolve", id: resolve, note: "Replied." })).toMatchObject({
				status: 200,
				json: { mode: "remote", item: { resolution: "Replied." } },
			});
			expect(find(remote, resolve)).toMatchObject({ status: "done", resolution: "Replied." });
			await syncAndCompare();
			expect(find(cache, resolve)).toMatchObject({ status: "done", resolution: "Replied." });

			const edited = await post({
				action: "edit",
				id: edit,
				set: { title: "Edited online", owner: "Seyi", waitingOn: "the draft", due: "2026-10-23" },
			});
			expect(edited).toMatchObject({ status: 200, json: { mode: "remote", item: { title: "Edited online" } } });
			const expected = { title: "Edited online", owner: "Seyi", waitingOn: "the draft", due: "2026-10-23" };
			expect(find(remote, edit)).toMatchObject({ ...expected, dueAuthority: "human" });
			expect(find(remote, edit)?.editedAt).not.toBeNull();
			await syncAndCompare();
			expect(find(cache, edit)).toMatchObject(expected);
			expect((await post({ action: "edit", id: edit, set: { due: null } })).status).toBe(200);
			expect(find(remote, edit)).toMatchObject({ due: null, dueAuthority: null });

			// A refusal from the reachable service is a client error with the service's code. Nothing is queued.
			expect(await post({ action: "edit", id: edit, set: {} })).toMatchObject({
				status: 400,
				json: { error: "invalid_edit" },
			});
			expect(await post({ action: "edit", id: edit, set: { nope: 1 } })).toMatchObject({ status: 400 });
			expect(await post({ action: "edit", id: edit, set: { title: "x" }, extra: 1 })).toMatchObject({ status: 400 });
			expect(await post({ action: "edit", id: check, set: { owner: "Ada" } })).toMatchObject({
				status: 400,
				json: { error: "task_closed" },
			});
			expect(await post({ action: "complete", id: randomUUID() })).toMatchObject({
				status: 400,
				json: { error: "task_missing" },
			});
			expect(await post({ action: "add", title: "x", kind: "chore" })).toMatchObject({
				status: 400,
				json: { error: "invalid_kind" },
			});
			expect(readQueue(defaultQueuePath(cache.file)).items).toEqual([]);
			const sync = (await tile(list)).sync;
			expect(sync).toMatchObject({ configured: true, pending: 0, rejected: 0, lastError: null });
			expect(sync.lastSyncedAt).not.toBeNull();
			expect(sync.revision).toBe(cache.read().revision);
			await syncAndCompare();
		} finally {
			await portal.close();
		}
	});

	it("queues each write while the service is unreachable, and the sync action sends them all", async () => {
		const portal = await syncedPortal("sync-offline", (remote) => {
			remote.add({ title: "Check me off" });
			remote.add({ title: "Carry me" });
			remote.addFollowup({ title: "Resolve me", waitingOn: "a reply" });
			remote.add({ title: "Edit me" });
		});
		const { post, list, remote, cache } = portal;
		const [check, carry, resolve, edit] = remote.read().items.map((item) => item.id) as [
			string,
			string,
			string,
			string,
		];
		try {
			await portal.stopService();
			const before = JSON.stringify(remote.read());
			const queued = { status: 200, json: { mode: "queued" } };
			const added = await post({ action: "insert", title: "Added offline", index: 0, priority: 3 });
			expect(added).toMatchObject(queued);
			const followup = await post({ action: "add", title: "Offline chase", kind: "followup", waitingOn: "Ada" });
			expect(followup).toMatchObject(queued);
			expect(await post({ action: "complete", id: check })).toMatchObject(queued);
			expect(await post({ action: "outcome", id: carry, outcome: "carried" })).toMatchObject(queued);
			expect(await post({ action: "resolve", id: resolve, note: "Replied." })).toMatchObject(queued);
			expect(
				await post({ action: "edit", id: edit, set: { title: "Edited offline", due: "2026-10-23" } }),
			).toMatchObject(queued);
			// A change that the store refuses is refused offline too, and it is not queued.
			expect(await post({ action: "edit", id: check, set: { owner: "Ada" } })).toMatchObject({
				status: 400,
				json: { error: "task_closed" },
			});

			// The cache shows each change now; the service has none of them.
			expect(JSON.stringify(remote.read())).toBe(before);
			expect(cache.read().items[0]).toMatchObject({ id: itemOf(added).id, title: "Added offline", priority: 3 });
			expect(find(cache, check)).toMatchObject({ status: "done" });
			expect(find(cache, carry)).toMatchObject({ outcome: "carried", carriedFrom: "2026-10-17" });
			expect(find(cache, edit)).toMatchObject({ title: "Edited offline", due: "2026-10-23" });
			expect(readQueue(defaultQueuePath(cache.file)).items.map((item) => item.op)).toEqual([
				"add",
				"addFollowup",
				"outcome",
				"outcome",
				"resolve",
				"edit",
			]);
			expect((await tile(list)).sync).toMatchObject({
				configured: true,
				pending: 6,
				rejected: 0,
				lastError: { code: "unreachable" },
			});
			// Priority edits keep their own rule: none while changes wait.
			expect(await post({ action: "setPriority", id: edit, priority: 2 })).toMatchObject({
				status: 409,
				json: { error: "sync_pending_edits_first" },
			});
			expect(await post({ action: "sync" })).toMatchObject({
				status: 503,
				json: { error: "sync_unreachable", message: expect.stringContaining("could not be reached") },
			});
			expect((await tile(list)).sync).toMatchObject({ pending: 6, lastError: { code: "sync_unreachable" } });

			await portal.startService();
			const synced = await post({ action: "sync" });
			expect(synced).toMatchObject({
				status: 200,
				json: { ok: true, replayed: 6, rejected: 0, remaining: 0, pulled: 6, revision: remote.read().revision },
			});
			expect(cache.read()).toEqual(remote.read());
			expect(remote.read().items[0]).toMatchObject({ id: itemOf(added).id, title: "Added offline", kind: "task" });
			expect(find(remote, itemOf(followup).id)).toMatchObject({
				kind: "followup",
				status: "waiting",
				waitingOn: "Ada",
			});
			expect(find(remote, check)).toMatchObject({ status: "done", outcome: "done" });
			expect(find(remote, carry)).toMatchObject({ outcome: "carried", carriedFrom: "2026-10-17" });
			expect(find(remote, resolve)).toMatchObject({ status: "done", resolution: "Replied." });
			expect(find(remote, edit)).toMatchObject({ title: "Edited offline", due: "2026-10-23" });
			const sync = (await tile(list)).sync;
			expect(sync).toMatchObject({ configured: true, pending: 0, rejected: 0, lastError: null });
			expect(sync.lastSyncedAt).not.toBeNull();
			// A second sync has nothing to send and changes nothing.
			expect(await post({ action: "sync" })).toMatchObject({ status: 200, json: { replayed: 0, pulled: 6 } });
			expect(cache.read()).toEqual(remote.read());
			for (const body of [
				{ action: "sync", extra: 1 },
				{ action: "sync", id: check },
			])
				expect((await post(body)).status).toBe(400);
		} finally {
			await portal.close();
		}
	});

	it("stores a derived row once, with its source, however often it is acted on", async () => {
		const portal = await syncedPortal("sync-promote");
		const { post, list, remote, cache, config } = portal;
		try {
			const rows = (await tile(list)).tasks;
			const brief = rows.find((row) => row.title === "Settle the mandate")!;
			const reminder = rows.find((row) => row.title.startsWith("Call the bank"))!;
			expect([brief.inStore, brief.source.kind, reminder.inStore, reminder.source.kind]).toEqual([
				false,
				"brief",
				false,
				"reminders",
			]);
			expect(brief.id).toMatch(/^[a-f0-9]{64}$/u);

			// Online: the brief row is completed, then the same request arrives again from a page that did not refresh.
			const first = await post({ action: "complete", id: brief.id });
			expect(first).toMatchObject({ status: 200, json: { mode: "remote", item: { status: "done" } } });
			const second = await post({ action: "complete", id: brief.id });
			expect(second.status).toBe(200);
			expect(itemOf(second).id).toBe(itemOf(first).id);
			// A third action uses the stored id that the refreshed page shows.
			const shown = (await tile(list)).tasks.find((row) => row.title === "Settle the mandate")!;
			expect(shown).toMatchObject({ id: itemOf(first).id, inStore: true, status: "done" });
			expect((await post({ action: "edit", id: shown.id, set: { title: "Settle the mandate now" } })).status).toBe(
				200,
			);
			const briefItems = remote.read().items.filter((item) => item.title.startsWith("Settle the mandate"));
			expect(briefItems).toHaveLength(1);
			expect(briefItems[0]).toMatchObject({
				id: itemOf(first).id,
				status: "done",
				source: { kind: "brief", displayRef: brief.source.displayRef, briefDate: "2026-10-17" },
				fingerprint: taskFingerprint("brief", "Settle the mandate"),
			});

			// Offline: the reminder row is edited twice. The row is stored and edited in the cache, and both are queued.
			await portal.stopService();
			const offline = await post({ action: "edit", id: reminder.id, set: { owner: "Ada" } });
			expect(offline).toMatchObject({ status: 200, json: { mode: "queued", item: { owner: "Ada" } } });
			const again = await post({ action: "outcome", id: reminder.id, outcome: "carried" });
			expect(again).toMatchObject({ status: 200, json: { mode: "queued" } });
			expect(itemOf(again).id).toBe(itemOf(offline).id);
			expect(readQueue(defaultQueuePath(cache.file)).items.map((item) => item.op)).toEqual([
				"promote",
				"edit",
				"outcome",
			]);
			await portal.startService();
			expect(await syncTasks({ tasksFile: cache.file, config })).toMatchObject({ replayed: 3, rejected: 0 });
			expect(cache.read()).toEqual(remote.read());
			const reminders = remote.read().items.filter((item) => item.title.startsWith("Call the bank"));
			expect(reminders).toHaveLength(1);
			expect(reminders[0]).toMatchObject({
				id: itemOf(offline).id,
				owner: "Ada",
				outcome: "carried",
				kind: "followup",
				source: { kind: "reminders", briefDate: null },
			});
			expect(remote.read().items).toHaveLength(2);
			const merged = (await tile(list)).tasks.filter((row) => row.title.startsWith("Call the bank"));
			expect(merged).toMatchObject([{ id: itemOf(offline).id, inStore: true, group: "other" }]);
			// Two requests for one derived row at the same time store it once.
			const budget = (await tile(list)).tasks.find((row) => row.title === "Approve the budget")!;
			expect(budget.inStore).toBe(false);
			const pair = await Promise.all([
				post({ action: "edit", id: budget.id, set: { owner: "Ada" } }),
				post({ action: "edit", id: budget.id, set: { waitingOn: "the numbers" } }),
			]);
			expect(pair.map((response) => response.status)).toEqual([200, 200]);
			expect(itemOf(pair[0]).id).toBe(itemOf(pair[1]).id);
			const budgets = remote.read().items.filter((item) => item.title === "Approve the budget");
			expect(budgets).toMatchObject([{ owner: "Ada", waitingOn: "the numbers", source: { kind: "brief" } }]);
			expect(cache.read()).toEqual(remote.read());
			expect(remote.read().items).toHaveLength(3);
			// A derived id that names no row is refused, and nothing is stored for it.
			expect(await post({ action: "complete", id: "f".repeat(64) })).toMatchObject({
				status: 400,
				json: { error: "task_missing" },
			});
			expect(remote.read().items).toHaveLength(3);
		} finally {
			await portal.close();
		}
	});

	it("refuses an edit with service_too_old against a service without capabilities, and changes nothing", async () => {
		const fixture = await buildPortalHome("sync-too-old");
		const dir = tempDir("sync-too-old-service");
		const cache = new TasksState(join(dir, "cache.json"), () => FIXTURE_NOW);
		const item = cache.add({ title: "Stay as you are" });
		const requests: string[] = [];
		// A service from before API 2: its health answer has no capabilities.
		const old = createServer((request, response) => {
			requests.push(`${request.method} ${request.url}`);
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify({ ok: true }));
		});
		await new Promise<void>((done) => old.listen(0, "127.0.0.1", done));
		const config = {
			endpoint: `http://127.0.0.1:${(old.address() as AddressInfo).port}`,
			tokenFile: join(dir, "credential"),
		};
		writeFileSync(config.tokenFile, "fixture-credential", { mode: 0o600 });
		const status = new TasksSyncStatus();
		const { server, post, list } = await start(fixture.home, cache, () => config, status);
		try {
			const before = readFileSync(cache.file);
			const refused = await post({ action: "edit", id: item.id, set: { title: "Changed" } });
			expect(refused).toMatchObject({
				status: 409,
				json: { error: "service_too_old", message: expect.stringContaining("too old") },
			});
			expect((refused.json as { message: string }).message).toContain("edit");
			expect(readFileSync(cache.file)).toEqual(before);
			expect(readQueue(defaultQueuePath(cache.file)).items).toEqual([]);
			// Only the health route was read: no change was sent.
			expect(requests).toEqual(["GET /v1/health"]);
			expect((await tile(list)).sync).toMatchObject({
				configured: true,
				pending: 0,
				lastError: { code: "service_too_old" },
				revision: 1,
			});
		} finally {
			await server.close();
			old.closeAllConnections();
			await new Promise((done) => old.close(done));
		}
	});

	it("uses the id of the service when a derived row is already stored there under another id", async () => {
		const portal = await syncedPortal("sync-alias");
		const { post, list, remote, cache } = portal;
		// The service already holds both brief items. This cache has never synced, so the page shows them as derived rows.
		const onService = (title: string, line: number) =>
			remote.ingest(
				[
					{
						title,
						status: "todo",
						owner: null,
						due: null,
						line,
						fingerprint: taskFingerprint("brief", title),
						displayRef: "brief 17 Oct",
					},
				],
				{ kind: "brief", path: "remote-brief/2026-10-17.md", displayRef: "brief 17 Oct", briefDate: "2026-10-17" },
			).items[0]!.id;
		const mandate = onService("Settle the mandate", 7);
		const budget = onService("Approve the budget", 9);
		try {
			const rows = (await tile(list)).tasks;
			const derived = (title: string) => rows.find((row) => row.title === title)!;
			expect([derived("Settle the mandate").inStore, derived("Approve the budget").inStore]).toEqual([false, false]);

			// Online: the promote answers with the item of the service, and the edit goes to that item.
			const online = await post({ action: "edit", id: derived("Approve the budget").id, set: { owner: "Ada" } });
			expect(online).toMatchObject({ status: 200, json: { mode: "remote", item: { id: budget, owner: "Ada" } } });
			expect(find(remote, budget)).toMatchObject({ owner: "Ada" });
			expect(remote.read().items).toHaveLength(2);
			// The cache now holds the service's copy, so take the mandate away from the cache again for the offline case.
			cache.installSnapshot({ ...cache.read(), items: cache.read().items.filter((item) => item.id !== mandate) });
			const stale = (await tile(list)).tasks.find((row) => row.title === "Settle the mandate")!;
			expect(stale).toMatchObject({ inStore: false });

			// Offline: the row is stored in the cache under a minted id, and the action is queued for that id.
			await portal.stopService();
			const offline = await post({ action: "complete", id: stale.id });
			expect(offline).toMatchObject({ status: 200, json: { mode: "queued", item: { status: "done" } } });
			const minted = itemOf(offline).id;
			expect(minted).not.toBe(mandate);
			expect(readQueue(defaultQueuePath(cache.file)).items).toMatchObject([
				{ op: "promote", candidate: { id: minted } },
				{ op: "outcome", id: minted, outcome: "done" },
			]);

			// The sync maps the minted id to the item of the service: the action lands there and nothing is refused.
			await portal.startService();
			expect(await post({ action: "sync" })).toMatchObject({
				status: 200,
				json: { replayed: 2, rejected: 0, remaining: 0, heldBack: null },
			});
			expect(readRejected(defaultRejectedPath(cache.file)).items).toEqual([]);
			expect(find(remote, mandate)).toMatchObject({ status: "done", outcome: "done" });
			expect(find(remote, minted)).toBeUndefined();
			expect(remote.read().items).toHaveLength(2);
			expect(cache.read()).toEqual(remote.read());
			const after = (await tile(list)).tasks.filter((row) => row.title === "Settle the mandate");
			expect(after).toMatchObject([{ id: mandate, inStore: true, status: "done" }]);
			expect((await tile(list)).sync).toMatchObject({ pending: 0, rejected: 0, lastError: null });
			// The page acts on the id of the service from now on. The old derived id names no row.
			expect((await post({ action: "edit", id: mandate, set: { title: "Settle the mandate today" } })).status).toBe(
				200,
			);
			expect(await post({ action: "complete", id: stale.id })).toMatchObject({
				status: 400,
				json: { error: "task_missing" },
			});
			expect(remote.read().items).toHaveLength(2);
		} finally {
			await portal.close();
		}
	});

	it("queues a write behind a change that an old service cannot take, and reports what is held back", async () => {
		const fixture = await buildPortalHome("sync-held-back");
		const dir = tempDir("sync-held-back-service");
		const remote = new TasksState(join(dir, "primary.json"));
		const item = remote.add({ title: "Rename me" });
		const cache = new TasksState(join(dir, "cache.json"), () => FIXTURE_NOW);
		cache.installSnapshot(remote.read());
		const token = "fixture-credential";
		const service = await startTasksHttpServer({ file: remote.file, token });
		// In front of the real service: while `old` is true, the health answer has no capabilities.
		let old = true;
		const front = createServer((request, response) => {
			const chunks: Buffer[] = [];
			request.on("data", (chunk: Buffer) => chunks.push(chunk));
			request.on("end", () => {
				const forward = async () => {
					if (old && request.url === "/v1/health") return { status: 200, text: JSON.stringify({ ok: true }) };
					const headers: Record<string, string> = {};
					for (const name of ["authorization", "content-type", "if-match"]) {
						const value = request.headers[name];
						if (typeof value === "string") headers[name] = value;
					}
					const answer = await fetch(`${service.url}${request.url}`, {
						method: request.method,
						headers,
						...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
					});
					return { status: answer.status, text: await answer.text() };
				};
				void forward().then(
					(answer) => {
						response.writeHead(answer.status, { "content-type": "application/json" });
						response.end(answer.text);
					},
					() => response.writeHead(502).end(),
				);
			});
		});
		await new Promise<void>((done) => front.listen(0, "127.0.0.1", done));
		const config = {
			endpoint: `http://127.0.0.1:${(front.address() as AddressInfo).port}`,
			tokenFile: join(dir, "credential"),
		};
		writeFileSync(config.tokenFile, token, { mode: 0o600 });
		const { server, post, list } = await start(fixture.home, cache, () => config, new TasksSyncStatus());
		try {
			// An edit that was queued while the service was not reachable.
			const queuePath = defaultQueuePath(cache.file);
			applyQueuedLocally(cache, () => {
				cache.edit(item.id, { title: "Renamed" });
				enqueueMutation(queuePath, { op: "edit", id: item.id, set: { title: "Renamed" } }, cache);
			});
			// Before any write, the portal has not asked the service: the queue is only "waiting".
			expect((await tile(list)).sync).toMatchObject({ pending: 1, heldBack: null });

			// An unrelated write stays behind the edit. It is a success, and the service did answer.
			const added = await post({ action: "add", title: "Behind the edit" });
			expect(added).toMatchObject({
				status: 200,
				json: { mode: "queued", rejected: 0, heldBack: { count: 2, missing: ["edit"] } },
			});
			expect(remote.read().items.map((entry) => entry.title)).toEqual(["Rename me"]);
			expect(cache.read().items.map((entry) => entry.title)).toEqual(["Renamed", "Behind the edit"]);
			expect((await tile(list)).sync).toMatchObject({
				pending: 2,
				heldBack: { count: 2, missing: ["edit"] },
				lastError: null,
			});

			// An edit itself is refused, with the code and a message. The cache and the queue stay as they are.
			const before = readFileSync(cache.file);
			expect(await post({ action: "edit", id: item.id, set: { owner: "Ada" } })).toMatchObject({
				status: 409,
				json: { error: "service_too_old", message: expect.stringContaining("edit") },
			});
			expect(readFileSync(cache.file)).toEqual(before);
			expect(readQueue(queuePath).items).toHaveLength(2);

			// A sync is no failure: it sends nothing, keeps the queue and says what is held back.
			expect(await post({ action: "sync" })).toMatchObject({
				status: 200,
				json: { replayed: 0, remaining: 2, rejected: 0, heldBack: { count: 2, missing: ["edit"] } },
			});
			expect((await tile(list)).sync).toMatchObject({
				pending: 2,
				heldBack: { count: 2, missing: ["edit"] },
				lastError: null,
			});
			expect(remote.read().items.map((entry) => entry.title)).toEqual(["Rename me"]);

			// After the service update the same sync sends both, in order.
			old = false;
			expect(await post({ action: "sync" })).toMatchObject({
				status: 200,
				json: { replayed: 2, remaining: 0, rejected: 0, heldBack: null, rejectedQuarantined: null },
			});
			expect(remote.read().items.map((entry) => entry.title)).toEqual(["Renamed", "Behind the edit"]);
			expect(cache.read()).toEqual(remote.read());
			expect((await tile(list)).sync).toMatchObject({ pending: 0, heldBack: null, lastError: null });
			expect(itemOf(added).id).toBe(remote.read().items[1]?.id);
		} finally {
			await server.close();
			front.closeAllConnections();
			await new Promise((done) => front.close(done));
			await service.close();
		}
	});

	it("keeps one item when an add that the service stored is reported as failed and sent again", async () => {
		// The service stores the add, and then its answer to the confirming read is an error.
		let failConfirm = false;
		let posted = false;
		const transport: TasksTransport = {
			request: async (input) => {
				if (failConfirm && posted && input.method === "GET" && input.path.startsWith("/v1/tasks")) {
					failConfirm = false;
					return { status: 500, body: { ok: false, error: "failed" } };
				}
				const answer = await fetchTransport.request(input);
				if (input.method === "POST") posted = true;
				return answer;
			},
		};
		const portal = await syncedPortal("sync-add-retry", undefined, transport);
		const { post, remote, cache } = portal;
		const milk = () => remote.read().items.filter((item) => item.title === "Buy milk");
		try {
			// The page mints the id once for the entry and sends it with each submission.
			const id = randomUUID();
			failConfirm = true;
			const first = await post({ action: "add", id, title: "Buy milk" });
			expect(first).toMatchObject({ status: 503, json: { error: "failed" } });
			expect(milk()).toMatchObject([{ id }]);
			const second = await post({ action: "add", id, title: "Buy milk" });
			expect(second).toMatchObject({ status: 200, json: { mode: "remote", item: { id, title: "Buy milk" } } });
			expect(milk()).toHaveLength(1);
			expect(cache.read()).toEqual(remote.read());
			// The same holds when the service was not reachable for the first submission.
			const offlineId = randomUUID();
			await portal.stopService();
			expect(await post({ action: "insert", id: offlineId, title: "Buy bread", index: 0 })).toMatchObject({
				status: 200,
				json: { mode: "queued", item: { id: offlineId } },
			});
			await portal.startService();
			expect((await post({ action: "insert", id: offlineId, title: "Buy bread", index: 0 })).status).toBe(200);
			expect(remote.read().items.map((item) => item.title)).toEqual(["Buy bread", "Buy milk"]);
			expect(cache.read()).toEqual(remote.read());
			// An id in capitals is the same id. A value that is not a UUID is refused.
			expect(await post({ action: "add", id: id.toUpperCase(), title: "Buy milk" })).toMatchObject({
				status: 200,
				json: { item: { id } },
			});
			for (const bad of ["milk", 7, "f".repeat(64)])
				expect(await post({ action: "add", id: bad, title: "Bad id" })).toMatchObject({
					status: 400,
					json: { error: "invalid_id" },
				});
			// Another caller can leave the id out: the portal mints one for each request.
			const minted = [await post({ action: "add", title: "No id" }), await post({ action: "add", title: "No id" })];
			expect(itemOf(minted[0]!).id).not.toBe(itemOf(minted[1]!).id);
			expect(remote.read().items.map((item) => item.title)).toEqual(["Buy bread", "Buy milk", "No id", "No id"]);
		} finally {
			await portal.close();
		}
	});

	it("runs writes that arrive together one after another, also when the queue is not empty", async () => {
		const portal = await syncedPortal("sync-serial", (remote) => {
			for (const title of ["One", "Two", "Three", "Four", "Five"]) remote.add({ title });
		});
		const { post, list, remote, cache } = portal;
		const ids = remote.read().items.map((item) => item.id);
		try {
			await portal.stopService();
			for (const id of ids.slice(0, 3))
				expect(await post({ action: "edit", id, set: { owner: "Ada" } })).toMatchObject({
					json: { mode: "queued" },
				});
			await portal.startService();
			// Each of these replays the queue. Without an order, all but one would get a stale revision.
			const together = await Promise.all([
				...ids.map((id, index) => post({ action: "edit", id, set: { waitingOn: `reply ${index}` } })),
				// A refused request in the middle does not stop the requests after it.
				post({ action: "complete", id: randomUUID() }),
				post({ action: "add", title: "Six" }),
				post({ action: "sync" }),
			]);
			expect(together.map((response) => response.status)).toEqual([200, 200, 200, 200, 200, 400, 200, 200]);
			expect(together.slice(0, 5).map((response) => (response.json as { mode: string }).mode)).toEqual(
				Array.from({ length: 5 }, () => "remote"),
			);
			expect(cache.read()).toEqual(remote.read());
			expect(readQueue(defaultQueuePath(cache.file)).items).toEqual([]);
			expect(readRejected(defaultRejectedPath(cache.file)).items).toEqual([]);
			expect(remote.read().items.map((item) => [item.title, item.owner, item.waitingOn])).toEqual([
				["One", "Ada", "reply 0"],
				["Two", "Ada", "reply 1"],
				["Three", "Ada", "reply 2"],
				["Four", null, "reply 3"],
				["Five", null, "reply 4"],
				["Six", null, null],
			]);
			expect((await tile(list)).sync).toMatchObject({ pending: 0, rejected: 0, lastError: null });
		} finally {
			await portal.close();
		}
	});

	it("waits for the network one time when a derived row is acted on while the service is unreachable", async () => {
		const requests: string[] = [];
		let down = false;
		const transport: TasksTransport = {
			request: async (input) => {
				requests.push(`${input.method} ${input.path}`);
				if (down) throw new Error("connect ECONNREFUSED");
				return fetchTransport.request(input);
			},
		};
		const portal = await syncedPortal("sync-one-attempt", undefined, transport);
		const { post, list, remote, cache } = portal;
		try {
			const derived = (await tile(list)).tasks.find((row) => row.title === "Settle the mandate")!;
			expect(derived.inStore).toBe(false);
			down = true;
			const offline = await post({ action: "outcome", id: derived.id, outcome: "carried" });
			expect(offline).toMatchObject({ status: 200, json: { mode: "queued", item: { outcome: "carried" } } });
			// One attempt, for the promote. The outcome is queued with no second attempt.
			expect(requests).toEqual(["GET /v1/health"]);
			expect(readQueue(defaultQueuePath(cache.file)).items.map((item) => item.op)).toEqual(["promote", "outcome"]);
			expect((await tile(list)).sync).toMatchObject({ pending: 2, lastError: { code: "unreachable" } });
			// A stored row still costs one attempt for each action. The queue holds a promote, so it is the health read.
			requests.length = 0;
			expect(await post({ action: "resolve", id: itemOf(offline).id })).toMatchObject({ json: { mode: "queued" } });
			expect(requests).toEqual(["GET /v1/health"]);
			down = false;
			expect(await post({ action: "sync" })).toMatchObject({ status: 200, json: { replayed: 3, rejected: 0 } });
			expect(cache.read()).toEqual(remote.read());
			expect(remote.read().items).toMatchObject([
				{ id: itemOf(offline).id, title: "Settle the mandate", status: "done", source: { kind: "brief" } },
			]);
		} finally {
			await portal.close();
		}
	});

	it("reports the sync state of the tasks tile in each state", async () => {
		const fixture = await buildPortalHome("sync-tile-local");
		const local = new TasksState(join(fixture.home, "tasks.json"), () => FIXTURE_NOW);
		const unsynced = await start(fixture.home, local);
		try {
			expect((await tile(unsynced.list)).sync).toEqual({
				configured: false,
				lastSyncedAt: null,
				pending: 0,
				rejected: 0,
				heldBack: null,
				safetyCopies: null,
				lastError: null,
				revision: 0,
			});
			expect((await unsynced.post({ action: "add", title: "Local only" })).json).toMatchObject({ mode: "local" });
			expect((await tile(unsynced.list)).sync).toMatchObject({ configured: false, pending: 0, revision: 1 });
			expect(await unsynced.post({ action: "sync" })).toMatchObject({
				status: 409,
				json: { error: "sync_unconfigured" },
			});
			expect((await tile(unsynced.list)).sync.lastError).toBeNull();
		} finally {
			await unsynced.server.close();
		}

		const portal = await syncedPortal("sync-tile", (remote) => {
			remote.add({ title: "Here" });
		});
		const { post, list, cache, remote } = portal;
		try {
			// Set up, never synced by this cache.
			expect((await tile(list)).sync).toEqual({
				configured: true,
				lastSyncedAt: null,
				pending: 0,
				rejected: 0,
				heldBack: null,
				safetyCopies: null,
				lastError: null,
				revision: 1,
			});
			expect((await post({ action: "sync" })).status).toBe(200);
			const synced = (await tile(list)).sync;
			expect(synced).toMatchObject({ pending: 0, rejected: 0, lastError: null, revision: 1 });
			expect(new Date(synced.lastSyncedAt!).toISOString()).toBe(synced.lastSyncedAt);

			// A queued change that the service refuses for good moves to the rejected file.
			const missing = randomUUID();
			writeQueue(defaultQueuePath(cache.file), { version: 1, items: [{ op: "resolve", id: missing }] });
			expect((await tile(list)).sync).toMatchObject({ pending: 1, rejected: 0 });
			expect(await post({ action: "sync" })).toMatchObject({
				status: 200,
				json: { replayed: 0, rejected: 1, remaining: 0 },
			});
			expect(readRejected(defaultRejectedPath(cache.file)).items).toMatchObject([
				{ code: "task_missing", mutation: { op: "resolve", id: missing } },
			]);
			expect((await tile(list)).sync).toMatchObject({ pending: 0, rejected: 1, lastError: null });

			// A safety copy of the last 7 days is counted, with the time in its name. An older one is not.
			expect((await tile(list)).sync.safetyCopies).toBeNull();
			writeFileSync(`${cache.file}.pre-sync-20261016T080000000Z`, "{}", { mode: 0o600 });
			writeFileSync(`${cache.file}.pre-sync-20261001T080000000Z`, "{}", { mode: 0o600 });
			expect((await tile(list)).sync.safetyCopies).toEqual({ count: 1, newest: "2026-10-16T08:00:00.000Z" });
			// A change that was written to the cache and never queued is set aside by the next sync, and the answer names the copy.
			cache.add({ title: "Never queued" });
			const aside = await post({ action: "sync" });
			expect(aside).toMatchObject({ status: 200, json: { safetyCopy: expect.stringContaining(".pre-sync-") } });
			const copy = (aside.json as { safetyCopy: string }).safetyCopy;
			expect(JSON.parse(readFileSync(copy, "utf8")).items.map((entry: { title: string }) => entry.title)).toContain(
				"Never queued",
			);
			expect(cache.read().items.map((entry) => entry.title)).toEqual(["Here"]);
			expect((await tile(list)).sync.safetyCopies).toMatchObject({ count: 2 });
			expect(await post({ action: "sync" })).toMatchObject({ status: 200, json: { safetyCopy: null } });
			expect(readdirSync(join(cache.file, "..")).filter((name) => name.includes(".pre-sync-"))).toHaveLength(3);

			// A token that the service refuses is not the portal's own 401, which would sign the page out.
			writeFileSync(portal.config.tokenFile, "wrong-credential", { mode: 0o600 });
			expect(await post({ action: "add", title: "Refused" })).toMatchObject({
				status: 409,
				json: { error: "sync_unauthorized", message: expect.stringContaining("token") },
			});
			expect(remote.read().items.map((entry) => entry.title)).toEqual(["Here"]);
			expect(cache.read().items.map((entry) => entry.title)).toEqual(["Here"]);
			expect((await tile(list)).sync).toMatchObject({ pending: 0, lastError: { code: "sync_unauthorized" } });
			// The next write that reaches the service clears the failure.
			writeFileSync(portal.config.tokenFile, "fixture-credential", { mode: 0o600 });
			expect((await post({ action: "add", title: "Accepted" })).status).toBe(200);
			expect((await tile(list)).sync).toMatchObject({ lastError: null, rejected: 1 });

			// A token file that is absent is a refusal with its own code: nothing is written and nothing is queued.
			unlinkSync(portal.config.tokenFile);
			const untouched = readFileSync(cache.file);
			expect(await post({ action: "add", title: "No token" })).toMatchObject({
				status: 503,
				json: { error: "missing_token" },
			});
			expect(readFileSync(cache.file)).toEqual(untouched);
			expect(readQueue(defaultQueuePath(cache.file)).items).toEqual([]);
			expect((await tile(list)).sync).toMatchObject({ pending: 0, lastError: { code: "missing_token" } });
			expect(await post({ action: "sync" })).toMatchObject({ status: 503, json: { error: "missing_token" } });
			writeFileSync(portal.config.tokenFile, "fixture-credential", { mode: 0o600 });
			expect(await post({ action: "sync" })).toMatchObject({
				status: 200,
				json: { heldBack: null, rejectedQuarantined: null },
			});
			expect((await tile(list)).sync.lastError).toBeNull();

			// A queue file that cannot be read is named, and counts as nothing waiting.
			writeFileSync(defaultQueuePath(cache.file), "{", { mode: 0o600 });
			expect((await tile(list)).sync).toMatchObject({ pending: 0, lastError: { code: "invalid_queue" } });
			expect(await post({ action: "add", title: "Not now" })).toMatchObject({
				status: 503,
				json: { error: "invalid_queue" },
			});
		} finally {
			await portal.close();
		}
	});

	it("shows a stored meeting follow-up in the primary group", async () => {
		const fixture = await buildPortalHome("sync-meeting-group");
		const tasks = new TasksState(join(fixture.home, "tasks.json"), () => FIXTURE_NOW);
		tasks.ingest(
			[
				{
					title: "Send the terms to Ada",
					status: "todo",
					owner: "Ada",
					due: null,
					line: 1,
					fingerprint: taskFingerprint("meeting", "Send the terms to Ada"),
					displayRef: "meeting 16 Oct",
					kind: "followup",
				},
			],
			{ kind: "meeting", path: "meetings/2026/Oct/16-sync.md", displayRef: "meeting 16 Oct", briefDate: null },
		);
		const { server, list } = await start(fixture.home, tasks);
		try {
			const row = (await tile(list)).tasks.find((entry) => entry.title === "Send the terms to Ada");
			expect(row).toMatchObject({
				group: "primary",
				inStore: true,
				kind: "followup",
				source: { kind: "meeting" },
				createdAt: FIXTURE_NOW.toISOString(),
				dueAuthority: null,
				chaseCount: 0,
				captureKind: null,
			});
			// A reminder that is only in its Markdown file stays in the other group.
			expect((await tile(list)).tasks.find((entry) => entry.title.startsWith("Call the bank"))).toMatchObject({
				group: "other",
				inStore: false,
			});
		} finally {
			await server.close();
		}
	});
});

interface FocusTile
	extends Pick<Focus, "snapshotId" | "revision" | "day" | "warnings" | "ownerNamesSource" | "counts"> {
	readonly groups: Focus["groups"];
	readonly otherSources: number;
}
const focusOf = async (list: () => ReturnType<typeof rawRequest>): Promise<FocusTile> =>
	((await tile(list)) as unknown as { focus: FocusTile }).focus;
const focusIds = (focus: Pick<Focus, "groups">, group: keyof Focus["groups"]) =>
	focus.groups[group].map((row) => row.id);
/** The day before the fixture day, and days around it, as Lagos days. */
const DAY = { before: "2026-10-15", yesterday: "2026-10-16", today: "2026-10-17", later: "2026-10-27" };

describe("the focus view of the tasks tile", () => {
	it("is what buildFocus returns for the stored items, with the rows of Markdown files counted apart", async () => {
		const fixture = await buildPortalHome("focus-tile");
		const tasks = new TasksState(join(fixture.home, "tasks.json"), () => FIXTURE_NOW);
		tasks.add({ title: "Late and mine", due: DAY.before });
		tasks.add({ title: "Mine today", due: DAY.today });
		tasks.addFollowup({ title: "Late and theirs", owner: "Ada", due: DAY.yesterday });
		tasks.add({ title: "Mine with no date" });
		const { server, list } = await start(fixture.home, tasks);
		try {
			const data = await tile(list);
			const focus = await focusOf(list);
			// The owner names come from the login name here, as the digest command reads them.
			const owner = resolveOwnerNames({ env: { USER: FIXTURE_USER } });
			expect(owner).toEqual({ names: [FIXTURE_USER], source: "login" });
			const built = buildFocus(tasks.read(), FIXTURE_NOW, {
				ownerNames: owner.names,
				ownerNamesSource: owner.source,
			});
			expect(focus.groups).toEqual(built.groups);
			expect(focus.counts).toEqual(built.counts);
			expect(focus).toMatchObject({
				snapshotId: built.snapshotId,
				revision: built.revision,
				day: DAY.today,
				ownerNamesSource: "login",
				warnings: ["owner_names_not_configured"],
			});
			const titles = (group: keyof Focus["groups"]) => focus.groups[group].map((row) => row.title);
			expect(titles("overdue")).toEqual(["Late and mine"]);
			expect(titles("dueToday")).toEqual(["Mine today"]);
			expect(titles("chase")).toEqual(["Late and theirs"]);
			expect(titles("nextUp")).toEqual(["Mine with no date"]);
			expect(focus.counts).toMatchObject({ overdue: 1, dueToday: 1, chase: 1, mineOpen: 3, unplaced: 0 });
			// A reminder that is only a line in its Markdown file is in the list, in no group, and in the count.
			// The count has the filter of the Mine tab: the user's open rows that do not wait on another person.
			const markdownOnly = (data.tasks as unknown as ReadonlyArray<Row & { readonly mine: boolean }>).filter(
				(row) => !row.inStore && row.mine && row.status === "todo",
			);
			expect(data.tasks.some((row) => !row.inStore && row.status === "waiting")).toBe(true);
			expect(markdownOnly.some((row) => row.title.startsWith("Call the bank"))).toBe(true);
			const placed = Object.values(focus.groups).flat();
			expect(placed).toHaveLength(4);
			expect(placed.some((row) => row.title.startsWith("Call the bank"))).toBe(false);
			expect(placed.every((row) => tasks.read().items.some((item) => item.id === row.id))).toBe(true);
			expect(focus.otherSources).toBe(markdownOnly.length);
			expect(focus.otherSources).toBeGreaterThan(0);
		} finally {
			await server.close();
		}
	});

	it("takes the owner names from the sync settings, then the environment, then the login name", async () => {
		const fixture = await buildPortalHome("focus-names");
		const tasks = new TasksState(join(fixture.home, "tasks.json"), () => FIXTURE_NOW);
		tasks.add({ title: "Named for me", owner: "Julian Duru", due: DAY.before });
		const settings = { endpoint: "http://127.0.0.1:9", tokenFile: join(fixture.home, "absent-token") };
		const cases: ReadonlyArray<{
			readonly sync?: () => TasksSyncConfig | undefined;
			readonly env: NodeJS.ProcessEnv;
			readonly source: string;
			readonly mine: boolean;
		}> = [
			{
				sync: () => ({ ...settings, ownerNames: ["Julian Duru"] }),
				env: { USER: FIXTURE_USER, HARNESSY_TASKS_OWNER_NAMES: "Someone Else" },
				source: "config",
				mine: true,
			},
			{ env: { USER: FIXTURE_USER, HARNESSY_TASKS_OWNER_NAMES: " Julian Duru , JD" }, source: "env", mine: true },
			{ sync: () => settings, env: { USER: FIXTURE_USER }, source: "login", mine: false },
			// Sync settings that cannot be read count as absent; the focus view is still built.
			{
				sync: () => {
					throw new Error("unreadable settings");
				},
				env: { USER: FIXTURE_USER, HARNESSY_TASKS_OWNER_NAMES: "Julian Duru" },
				source: "env",
				mine: true,
			},
			{ env: {}, source: "none", mine: false },
		];
		for (const entry of cases) {
			const { server, list } = await start(fixture.home, tasks, entry.sync, undefined, undefined, {
				env: entry.env,
			});
			try {
				const focus = await focusOf(list);
				expect(focus.ownerNamesSource).toBe(entry.source);
				expect(focus.warnings).toEqual(
					entry.source === "login" || entry.source === "none" ? ["owner_names_not_configured"] : [],
				);
				expect(focus.groups.overdue.map((row) => row.title)).toEqual(entry.mine ? ["Named for me"] : []);
				expect(focus.groups.chase.map((row) => row.title)).toEqual(entry.mine ? [] : ["Named for me"]);
			} finally {
				await server.close();
			}
		}
	});

	it("leaves the focus view out when the store cannot be read", async () => {
		const fixture = await buildPortalHome("focus-unreadable");
		const tasks = new TasksState(join(fixture.home, "tasks.json"), () => FIXTURE_NOW);
		writeFileSync(tasks.file, "{ not a store");
		const { server, list } = await start(fixture.home, tasks);
		try {
			const data = (await tile(list)) as unknown as { focus?: unknown; tasks: Row[] };
			expect(data.focus).toBeUndefined();
			expect(data.tasks.length).toBeGreaterThan(0);
		} finally {
			await server.close();
		}
	});

	it("reads the list again within the cache time when the store file or the Lagos day changes", async () => {
		const fixture = await buildPortalHome("focus-cache");
		// 23:30 in Lagos on the fixture day.
		let now = Date.parse("2026-10-17T22:30:00.000Z");
		const tasks = new TasksState(join(fixture.home, "tasks.json"), () => new Date(now));
		const first = tasks.add({ title: "Due on the fixture day", due: DAY.today });
		const { server, list } = await start(fixture.home, tasks, undefined, undefined, undefined, {
			cacheTtlMs: 3_600_000,
			clock: () => now,
			env: { USER: FIXTURE_USER, HARNESSY_TASKS_OWNER_NAMES: FIXTURE_USER },
		});
		try {
			const before = await focusOf(list);
			expect(focusIds(before, "dueToday")).toEqual([first.id]);
			// The same request is answered from the cache.
			expect((await focusOf(list)).snapshotId).toBe(before.snapshotId);
			// Another process writes the store (the command line or a capture): the next read shows it.
			const second = tasks.add({ title: "Added from the command line", due: DAY.today });
			const after = await focusOf(list);
			expect(focusIds(after, "dueToday").sort()).toEqual([first.id, second.id].sort());
			expect(after.revision).toBe(tasks.read().revision);
			// 40 minutes later it is the next day in Lagos: both items are overdue, with no store change.
			now += 40 * 60_000;
			const nextDay = await focusOf(list);
			expect(nextDay.day).toBe("2026-10-18");
			expect(focusIds(nextDay, "dueToday")).toEqual([]);
			expect(focusIds(nextDay, "overdue").sort()).toEqual([first.id, second.id].sort());
		} finally {
			await server.close();
		}
	});

	it("sends each row action through the existing actions, and a sync keeps each change", async () => {
		const portal = await syncedPortal("focus-actions", (remote) => {
			remote.add({ title: "Finish me", due: DAY.before });
			remote.add({ title: "Snooze me", due: DAY.today });
			remote.add({ title: "Date me" });
			remote.add({ title: "Delegate me" });
			remote.addFollowup({ title: "Chase them", owner: "Ada", due: DAY.yesterday });
			remote.add({ title: "Drop me" });
			remote.add({ title: "Pin me", due: DAY.later });
		});
		const { post, list, remote, cache, config } = portal;
		const [finish, snooze, date, delegate, chase, drop, pin] = remote.read().items.map((item) => item.id) as [
			string,
			string,
			string,
			string,
			string,
			string,
			string,
		];
		// A captured date, as a meeting capture stores it.
		remote.edit(date, { due: DAY.later, dueAuthority: "candidate" });
		cache.installSnapshot(remote.read());
		/** Send one action, then sync: the cache is the copy of the service and holds the change. */
		const send = async (body: Record<string, unknown>) => {
			const response = await post(body);
			expect(response.status, JSON.stringify(response.json)).toBe(200);
			expect(await syncTasks({ tasksFile: cache.file, config })).toMatchObject({ remaining: 0, rejected: 0 });
			expect(cache.read()).toEqual(remote.read());
			return focusOf(list);
		};
		try {
			const start = await focusOf(list);
			expect(focusIds(start, "overdue")).toEqual([finish]);
			expect(focusIds(start, "dueToday")).toEqual([snooze]);
			expect(focusIds(start, "chase")).toEqual([chase]);
			// A captured date gives no points and is marked as unconfirmed.
			expect(
				Object.values(start.groups)
					.flat()
					.find((row) => row.id === date),
			).toMatchObject({ dateConfirmed: false, dueAuthority: "candidate", reason: "Yours, date unconfirmed" });

			// Done, then the outcome `carried`, which reopens the item with its date. (Undo on the page
			// sends nothing: it cancels a Done that was not sent yet.)
			let focus = await send({ action: "complete", id: finish });
			expect(focusIds(focus, "overdue")).toEqual([]);
			expect(find(remote, finish)).toMatchObject({ status: "done", outcome: "done" });
			focus = await send({ action: "outcome", id: finish, outcome: "carried" });
			expect(focusIds(focus, "overdue")).toEqual([finish]);
			expect(find(remote, finish)).toMatchObject({ status: "todo", outcome: "carried", due: DAY.before });

			// Snooze: the row is in no group until its day.
			focus = await send({ action: "edit", id: snooze, set: { snoozedUntil: "2026-10-19" } });
			expect(
				Object.values(focus.groups)
					.flat()
					.map((row) => row.id),
			).not.toContain(snooze);
			expect(focus.counts.snoozed).toBe(1);
			expect(find(remote, snooze)?.snoozedUntil).toBe("2026-10-19");

			// Confirm the captured date, then set another date, then clear it.
			focus = await send({ action: "edit", id: date, set: { due: DAY.later, dueAuthority: "human" } });
			expect(
				Object.values(focus.groups)
					.flat()
					.find((row) => row.id === date),
			).toMatchObject({
				dateConfirmed: true,
				dueAuthority: "human",
			});
			focus = await send({ action: "edit", id: date, set: { due: DAY.today, dueAuthority: "human" } });
			expect(focusIds(focus, "dueToday")).toEqual([date]);
			focus = await send({ action: "edit", id: date, set: { due: null } });
			expect(focusIds(focus, "dueToday")).toEqual([]);
			expect(find(remote, date)).toMatchObject({ due: null, dueAuthority: null });

			// Delegate: the item waits on its new owner.
			focus = await send({ action: "outcome", id: delegate, outcome: "delegated", owner: "Oluchi" });
			expect(find(remote, delegate)).toMatchObject({ status: "waiting", owner: "Oluchi", outcome: "delegated" });
			expect(
				Object.values(focus.groups)
					.flat()
					.find((row) => row.id === delegate),
			).toMatchObject({
				ownerClass: "other",
				counterparty: "Oluchi",
			});

			// Chased: the day and the count are recorded, and the row is silent for two days.
			focus = await send({ action: "edit", id: chase, set: { chased: DAY.today, snoozedUntil: "2026-10-19" } });
			expect(focusIds(focus, "chase")).toEqual([]);
			expect(find(remote, chase)).toMatchObject({ chasedAt: DAY.today, chaseCount: 1, snoozedUntil: "2026-10-19" });

			// Drop, then reopen. A reopened item that was waiting gets its status back with an edit.
			focus = await send({ action: "outcome", id: drop, outcome: "dropped" });
			expect(
				Object.values(focus.groups)
					.flat()
					.map((row) => row.id),
			).not.toContain(drop);
			focus = await send({ action: "outcome", id: drop, outcome: "carried" });
			expect(
				Object.values(focus.groups)
					.flat()
					.map((row) => row.id),
			).toContain(drop);
			await send({ action: "outcome", id: delegate, outcome: "dropped" });
			await send({ action: "outcome", id: delegate, outcome: "carried" });
			focus = await send({ action: "edit", id: delegate, set: { status: "waiting" } });
			expect(find(remote, delegate)).toMatchObject({ status: "waiting", owner: "Oluchi" });

			// Pin to the top for seven days, set the importance, then unpin.
			// The task service checks the end of a pin against its own clock, which is the real clock here.
			const expires = new Date(Date.now() + 7 * 86_400_000).toISOString();
			focus = await send({ action: "edit", id: pin, set: { manualPriority: 1, pinExpiresAt: expires } });
			expect(focus.groups.nextUp[0]).toMatchObject({ id: pin, pinned: true, pinExpiresAt: expires });
			await send({ action: "edit", id: pin, set: { importance: "I2" } });
			expect(find(remote, pin)?.importance).toBe("I2");
			focus = await send({ action: "edit", id: pin, set: { manualPriority: null, pinExpiresAt: null } });
			expect(
				Object.values(focus.groups)
					.flat()
					.find((row) => row.id === pin)?.pinned,
			).toBe(false);
			expect(find(remote, pin)).toMatchObject({ manualPriority: null, pinExpiresAt: null, importance: "I2" });

			// A refused change leaves the store and the focus view as they were.
			const before = await focusOf(list);
			const refused = await post({ action: "edit", id: pin, set: { snoozedUntil: "not a day" } });
			expect(refused.status).toBe(400);
			expect((await focusOf(list)).snapshotId).toBe(before.snapshotId);
			expect(cache.read()).toEqual(remote.read());
		} finally {
			await portal.close();
		}
	});
});
