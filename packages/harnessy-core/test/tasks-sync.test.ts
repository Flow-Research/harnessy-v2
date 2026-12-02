import type * as NodeFs from "node:fs";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushTasksQueue } from "../src/jarvis/tasks/capture.ts";
import { startTasksHttpServer, type TasksHttpServer } from "../src/jarvis/tasks/http.ts";
import { candidatesFromExtracted, parsePromote, promoteTask } from "../src/jarvis/tasks/ingest.ts";
import { savePortalPriority } from "../src/jarvis/tasks/portal-priority.ts";
import { TASK_PERMANENT_REFUSAL_CODES, TaskRefused, TasksState } from "../src/jarvis/tasks/store.ts";
import {
	applyMutation,
	applyQueuedLocally,
	createFetchTransport,
	defaultQueuePath,
	defaultRejectedPath,
	enqueueMutation,
	fetchTransport,
	lastSuccessfulSync,
	type QueuedMutation,
	readQueue,
	readRejected,
	recentSafetyCopies,
	rejectFirstQueued,
	syncTasks,
	TaskServiceTooOld,
	type TasksTransport,
} from "../src/jarvis/tasks/sync.ts";
import { extractBriefTasks } from "../src/read-model/followups.ts";

/** Set to make the safety copy fail, as a full or read-only disk would. */
const copyFails = vi.hoisted(() => ({ value: false }));
/** Set to a path to make the next read of that file fail one time, as a file that cannot be read now. */
const readFailsOnce = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof NodeFs>();
	return {
		...fs,
		readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
			if (readFailsOnce.path !== undefined && args[0] === readFailsOnce.path) {
				readFailsOnce.path = undefined;
				throw Object.assign(new Error("EACCES"), { code: "EACCES" });
			}
			return fs.readFileSync(...args);
		},
		copyFileSync: (...args: Parameters<typeof fs.copyFileSync>) => {
			if (copyFails.value) throw new Error("ENOSPC");
			return fs.copyFileSync(...args);
		},
	};
});

const servers: TasksHttpServer[] = [];
const token = "test-token-not-a-secret-for-unit-tests";

afterEach(async () => {
	while (servers.length > 0) {
		const server = servers.pop();
		if (server !== undefined) await server.close();
	}
});

const start = async (): Promise<{
	server: TasksHttpServer;
	remoteFile: string;
	localFile: string;
	tokenFile: string;
	root: string;
}> => {
	const root = mkdtempSync(join(tmpdir(), "harnessy-tasks-sync-"));
	const remoteFile = join(root, "remote.json");
	const localFile = join(root, "local.json");
	const tokenFile = join(root, "token");
	writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
	const server = await startTasksHttpServer({ file: remoteFile, token, host: "127.0.0.1", port: 0 });
	servers.push(server);
	return { server, remoteFile, localFile, tokenFile, root };
};

/** The queued changes without the id of each queue entry. */
const queuedChanges = (queuePath: string): QueuedMutation[] =>
	readQueue(queuePath).items.map(({ queueId: _queueId, ...change }) => change as QueuedMutation);

describe("tasks sync client", () => {
	it("pushes a local add to the primary and caches the result", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const applied = await applyMutation({
			tasksFile: localFile,
			config,
			mutation: { op: "add", fields: { id: "11111111-1111-4111-8111-111111111111", title: "From the Mac" } },
			applyLocal: (state) => state.add({ id: "11111111-1111-4111-8111-111111111111", title: "From the Mac" }),
		});
		expect(applied.mode).toBe("remote");
		expect(applied.revision).toBe(1);
		expect(new TasksState(localFile).read().items[0]?.title).toBe("From the Mac");
		expect(new TasksState(remoteFile).read().items[0]?.title).toBe("From the Mac");
	});

	it("keeps the timestamp private and ignores invalid contents", async () => {
		const { localFile, tokenFile, server } = await start();
		await syncTasks({ tasksFile: localFile, config: { endpoint: server.url, tokenFile } });
		const sidecar = `${localFile}.last-sync.json`;
		expect(statSync(sidecar).mode & 0o777).toBe(0o600);
		expect(lastSuccessfulSync(localFile)).toMatch(/^\d{4}-.*Z$/u);
		for (const invalid of ["bad json", '"invalid"', "{}", '"2026-01-01"']) {
			writeFileSync(sidecar, invalid);
			expect(lastSuccessfulSync(localFile)).toBeNull();
		}
	});

	it("keeps a committed mutation when the timestamp cannot be written", async () => {
		const { localFile, remoteFile, tokenFile, server } = await start();
		mkdirSync(`${localFile}.last-sync.json`);
		const result = await applyMutation({
			tasksFile: localFile,
			config: { endpoint: server.url, tokenFile },
			mutation: { op: "add", fields: { title: "Committed" } },
			applyLocal: () => {
				throw new Error("unexpected local fallback");
			},
		});
		expect(result.mode).toBe("remote");
		expect(new TasksState(localFile).read()).toEqual(new TasksState(remoteFile).read());
		expect(new TasksState(localFile).read().items[0]?.title).toBe("Committed");
		expect(lastSuccessfulSync(localFile)).toBeNull();
	});

	it("recognizes a 401 on the replay retry after a stale revision", async () => {
		const { localFile, tokenFile, server } = await start();
		const calls: string[] = [];
		enqueueMutation(
			defaultQueuePath(localFile),
			{ op: "add", fields: { title: "Queued" } },
			new TasksState(localFile),
		);
		const transport = {
			request: async ({ method }: { method: string }) => {
				calls.push(method);
				if (method === "GET") return { status: 200, body: { ok: true, revision: 1, items: [] } };
				return { status: calls.length === 2 ? 409 : 401, body: { ok: false } };
			},
		};
		await expect(
			syncTasks({ tasksFile: localFile, config: { endpoint: server.url, tokenFile }, transport }),
		).rejects.toMatchObject({ code: "unauthorized" });
		expect(calls).toEqual(["GET", "POST", "GET", "POST"]);
	});

	it("queues a mutation when the primary is offline and replays it on sync", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: "http://127.0.0.1:1", tokenFile };
		const applied = await applyMutation({
			tasksFile: localFile,
			config,
			mutation: { op: "add", fields: { id: "22222222-2222-4222-8222-222222222222", title: "Queued while offline" } },
			applyLocal: (state) =>
				state.add({ id: "22222222-2222-4222-8222-222222222222", title: "Queued while offline" }),
		});
		expect(applied.mode).toBe("queued");
		expect(readQueue(defaultQueuePath(localFile)).items).toHaveLength(1);
		expect(new TasksState(remoteFile).read().items).toHaveLength(0);
		const synced = await syncTasks({
			tasksFile: localFile,
			config: { endpoint: server.url, tokenFile },
		});
		expect(synced.replayed).toBe(1);
		expect(synced.revision).toBe(1);
		expect(new TasksState(remoteFile).read().items[0]?.title).toBe("Queued while offline");
		expect(new TasksState(localFile).read().revision).toBe(1);
		expect(readQueue(defaultQueuePath(localFile)).items).toHaveLength(0);
	});

	it("retries a queued add after a stale revision", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		await applyMutation({
			tasksFile: localFile,
			config: { endpoint: "http://127.0.0.1:1", tokenFile },
			mutation: { op: "add", fields: { id: "33333333-3333-4333-8333-333333333333", title: "From queue" } },
			applyLocal: (state) => state.add({ id: "33333333-3333-4333-8333-333333333333", title: "From queue" }),
		});
		new TasksState(remoteFile).add({ title: "Already on the VPS" });
		const synced = await syncTasks({
			tasksFile: localFile,
			config: { endpoint: server.url, tokenFile },
		});
		expect(synced.replayed).toBe(1);
		expect(synced.pulled).toBe(2);
		const titles = new TasksState(localFile)
			.read()
			.items.map((item) => item.title)
			.sort();
		expect(titles).toEqual(["Already on the VPS", "From queue"]);
	});

	it("gives each tasks file its own queue path and keeps the default name for tasks.json", () => {
		expect(defaultQueuePath("/state/tasks.json")).toBe("/state/tasks-sync-queue.json");
		expect(defaultQueuePath("/state/a.json")).toBe("/state/a.json.sync-queue.json");
	});

	it("does not queue a permanent refusal from a reachable primary", async () => {
		const { localFile, tokenFile } = await start();
		const transport = {
			request: async ({ method }: { method: string }) => {
				if (method === "GET") return { status: 200, body: { ok: true, revision: 0, items: [] } };
				return { status: 400, body: { ok: false, error: "tasks_full" } };
			},
		};
		const applied = applyMutation({
			tasksFile: localFile,
			config: { endpoint: "http://127.0.0.1:9", tokenFile },
			transport,
			mutation: { op: "add", fields: { title: "Too many" } },
			applyLocal: () => {
				throw new Error("must not apply locally");
			},
		});
		await expect(applied).rejects.toBeInstanceOf(TaskRefused);
		await expect(applied).rejects.toMatchObject({ code: "tasks_full" });
		expect(readQueue(defaultQueuePath(localFile)).items).toHaveLength(0);
		expect(new TasksState(localFile).read().items).toHaveLength(0);
	});

	it("preserves a mutation queued while a sync is in flight", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const duringId = "44444444-4444-4444-8444-444444444444";
		const queuedId = "22222222-2222-4222-8222-222222222222";
		await applyMutation({
			tasksFile: localFile,
			config: { endpoint: "http://127.0.0.1:1", tokenFile },
			mutation: { op: "add", fields: { id: queuedId, title: "Queued while offline" } },
			applyLocal: (state) => state.add({ id: queuedId, title: "Queued while offline" }),
		});
		const queuePath = defaultQueuePath(localFile);
		const state = new TasksState(localFile);
		let inserted = false;
		const transport = {
			request: async (request: Parameters<typeof fetchTransport.request>[0]) => {
				if (request.method === "POST" && !inserted) {
					inserted = true;
					state.add({ id: duringId, title: "During sync" });
					enqueueMutation(queuePath, { op: "add", fields: { id: duringId, title: "During sync" } }, state);
				}
				return fetchTransport.request(request);
			},
		};
		const synced = await syncTasks({
			tasksFile: localFile,
			config: { endpoint: server.url, tokenFile },
			transport,
		});
		expect(synced.replayed).toBe(1);
		expect(synced.remaining).toBe(1);
		expect(readQueue(queuePath).items).toHaveLength(1);
		expect(new TasksState(remoteFile).read().items.map((item) => item.title)).toEqual(["Queued while offline"]);
		expect(
			new TasksState(localFile)
				.read()
				.items.map((item) => item.title)
				.sort(),
		).toEqual(["During sync", "Queued while offline"]);
	});

	it("keeps closeout created follow-ups as an array in the remote result", async () => {
		const { localFile, tokenFile } = await start();
		const created = [{ id: "55555555-5555-4555-8555-555555555555", title: "Ping Seyi" }];
		const transport = {
			request: async ({ method }: { method: string }) => {
				if (method === "GET") return { status: 200, body: { ok: true, revision: 1, items: [] } };
				return { status: 200, body: { ok: true, revision: 2, created, updated: [], unchanged: 0 } };
			},
		};
		const applied = await applyMutation({
			tasksFile: localFile,
			config: { endpoint: "http://127.0.0.1:9", tokenFile },
			transport,
			mutation: { op: "closeout", outcomes: [], followups: [{ id: created[0]!.id, title: "Ping Seyi" }] },
			applyLocal: (state) =>
				state.closeout([], undefined, { followups: [{ id: created[0]!.id, title: "Ping Seyi" }] }),
		});
		expect(applied.mode).toBe("remote");
		expect(applied.result).toMatchObject({ created });
	});
});

describe("request timeout", () => {
	it("treats a service that does not answer in time as unreachable: apply locally and queue", async () => {
		const { localFile, tokenFile } = await start();
		const sockets = new Set<Socket>();
		const silent: Server = createServer(() => {
			// Never answer.
		});
		silent.on("connection", (socket) => sockets.add(socket));
		await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
		const address = silent.address();
		if (address === null || typeof address === "string") throw new Error("listen_failed");
		const config = { endpoint: `http://127.0.0.1:${address.port}`, tokenFile };
		const transport = createFetchTransport(100);
		try {
			await expect(
				transport.request({ method: "GET", path: "/v1/tasks", token, endpoint: config.endpoint }),
			).rejects.toMatchObject({ name: "TimeoutError" });
			const id = "88888888-8888-4888-8888-888888888888";
			const applied = await applyMutation({
				tasksFile: localFile,
				config,
				transport,
				mutation: { op: "add", fields: { id, title: "Slow service" } },
				applyLocal: (state) => state.add({ id, title: "Slow service" }),
			});
			expect(applied.mode).toBe("queued");
			expect(new TasksState(localFile).read().items.map((item) => item.title)).toEqual(["Slow service"]);
			expect(readQueue(defaultQueuePath(localFile)).items).toHaveLength(1);
			// A sync that times out is not a refusal, and the queue stays.
			const failed = await syncTasks({ tasksFile: localFile, config, transport }).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(failed).toBeInstanceOf(Error);
			expect(failed).not.toBeInstanceOf(TaskRefused);
			expect(readQueue(defaultQueuePath(localFile)).items).toHaveLength(1);
			expect(existsSync(defaultRejectedPath(localFile))).toBe(false);
		} finally {
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => silent.close(() => resolve()));
		}
	});
});

describe("capability handshake", () => {
	const ID = "99999999-9999-4999-8999-999999999999";
	/** The service that is deployed today: health is `{ ok: true }` and the edit route does not exist. */
	const oldService = (calls: string[]): TasksTransport => ({
		request: async ({ method, path }) => {
			calls.push(`${method} ${path}`);
			if (path === "/v1/health") return { status: 200, body: { ok: true } };
			if (method === "GET") return { status: 200, body: { ok: true, revision: 0, items: [] } };
			if (path === "/v1/tasks/edit" || path === "/v1/tasks/promote")
				return { status: 404, body: { ok: false, error: "not_found" } };
			return { status: 201, body: { ok: true, revision: 1 } };
		},
	});
	const edit: QueuedMutation = { op: "edit", id: ID, set: { owner: "Ada" } };

	/** A real service that answers like the old release: no capabilities, and no edit or promote route. */
	const oldServiceOver = (calls: string[]): TasksTransport => ({
		request: async (request) => {
			calls.push(`${request.method} ${request.path}`);
			if (request.path === "/v1/health") return { status: 200, body: { ok: true } };
			if (request.path === "/v1/tasks/edit" || request.path === "/v1/tasks/promote")
				return { status: 404, body: { ok: false, error: "not_found" } };
			return fetchTransport.request(request);
		},
	});
	const OTHER = "abababab-abab-4bab-8bab-abababababab";

	it("replays the queue up to the first mutation that the service cannot take, and holds back the rest", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const state = new TasksState(localFile);
		const queuePath = defaultQueuePath(localFile);
		const later: QueuedMutation = { op: "add", fields: { id: OTHER, title: "After the edit" } };
		state.add({ id: ID, title: "Queued add" });
		enqueueMutation(queuePath, { op: "add", fields: { id: ID, title: "Queued add" } }, state);
		state.edit(ID, { owner: "Ada" });
		enqueueMutation(queuePath, edit, state);
		state.add({ id: OTHER, title: "After the edit" });
		enqueueMutation(queuePath, later, state);
		const calls: string[] = [];
		const synced = await syncTasks({ tasksFile: localFile, config, transport: oldServiceOver(calls) });
		expect(synced).toMatchObject({
			ok: true,
			replayed: 1,
			remaining: 2,
			rejected: 0,
			heldBack: { count: 2, missing: ["edit"] },
		});
		expect(calls.filter((call) => call === "GET /v1/health")).toHaveLength(1);
		expect(calls).not.toContain("POST /v1/tasks/edit");
		// The service has the first add. The edit and the add after it wait, in their order.
		expect(new TasksState(remoteFile).read().items.map((item) => [item.title, item.owner])).toEqual([
			["Queued add", null],
		]);
		expect(queuedChanges(queuePath)).toEqual([edit, later]);
		// The cache is the pulled copy with the waiting changes applied again.
		expect(new TasksState(localFile).read().items.map((item) => [item.title, item.owner])).toEqual([
			["Queued add", "Ada"],
			["After the edit", null],
		]);
		expect(existsSync(defaultRejectedPath(localFile))).toBe(false);
		expect(lastSuccessfulSync(localFile)).toBeNull();

		// After the service is upgraded, the rest goes through.
		const done = await syncTasks({ tasksFile: localFile, config });
		expect(done).toMatchObject({ replayed: 2, remaining: 0, rejected: 0 });
		expect(done.heldBack).toBeUndefined();
		expect(new TasksState(remoteFile).read().items.map((item) => [item.title, item.owner])).toEqual([
			["Queued add", "Ada"],
			["After the edit", null],
		]);
	});

	it("does not block an unrelated write when the queue holds an edit for an old service", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const state = new TasksState(localFile);
		const queuePath = defaultQueuePath(localFile);
		state.add({ id: ID, title: "Cached" });
		enqueueMutation(queuePath, { op: "add", fields: { id: ID, title: "Cached" } }, state);
		state.edit(ID, { owner: "Ada" });
		enqueueMutation(queuePath, edit, state);
		const calls: string[] = [];
		const added = await applyMutation({
			tasksFile: localFile,
			config,
			transport: oldServiceOver(calls),
			mutation: { op: "add", fields: { id: OTHER, title: "Unrelated add" } },
			applyLocal: (local) => local.add({ id: OTHER, title: "Unrelated add" }),
		});
		// It stays behind the waiting edit, so it is applied to the cache and queued. Nothing is thrown.
		expect(added).toMatchObject({ mode: "queued", rejected: 0, heldBack: { count: 2, missing: ["edit"] } });
		const outcome = await applyMutation({
			tasksFile: localFile,
			config,
			transport: oldServiceOver(calls),
			mutation: { op: "outcome", id: ID, outcome: "done" },
			applyLocal: (local) => local.applyOutcome(ID, "done"),
		});
		expect(outcome).toMatchObject({ mode: "queued", heldBack: { count: 3, missing: ["edit"] } });
		expect(calls.every((call) => call === "GET /v1/health")).toBe(true);
		expect(new TasksState(localFile).read().items.map((item) => [item.title, item.status])).toEqual([
			["Cached", "done"],
			["Unrelated add", "todo"],
		]);
		expect(readQueue(queuePath).items.map((item) => item.op)).toEqual(["add", "edit", "add", "outcome"]);
		expect(new TasksState(remoteFile).read().items).toHaveLength(0);
		// A sync sends what the old service can take and reports the rest.
		const synced = await syncTasks({ tasksFile: localFile, config, transport: oldServiceOver(calls) });
		expect(synced).toMatchObject({ replayed: 1, remaining: 3, heldBack: { count: 3, missing: ["edit"] } });
		// With the upgraded service, everything arrives in order.
		await syncTasks({ tasksFile: localFile, config });
		expect(new TasksState(remoteFile).read().items.map((item) => [item.title, item.owner, item.status])).toEqual([
			["Cached", "Ada", "done"],
			["Unrelated add", null, "todo"],
		]);
		expect(new TasksState(localFile).read()).toEqual(new TasksState(remoteFile).read());
	});

	it("refuses a new edit or promote against an old service without a local write", async () => {
		const { localFile, tokenFile } = await start();
		const state = new TasksState(localFile);
		state.add({ id: ID, title: "Cached" });
		const cache = readFileSync(localFile, "utf8");
		const promote: QueuedMutation = {
			op: "promote",
			candidate: {
				id: "12121212-1212-4212-8212-121212121212",
				title: "Derived",
				status: "todo",
				owner: null,
				due: null,
				line: 2,
				fingerprint: "b".repeat(64),
				displayRef: "status",
			},
			source: { kind: "status-md", path: "/work/status.md", displayRef: "status", briefDate: null },
		};
		for (const mutation of [edit, promote]) {
			const calls: string[] = [];
			const applied = applyMutation({
				tasksFile: localFile,
				config: { endpoint: "http://127.0.0.1:9", tokenFile },
				transport: oldService(calls),
				mutation,
				applyLocal: () => {
					throw new Error("must not apply locally");
				},
			});
			await expect(applied).rejects.toBeInstanceOf(TaskServiceTooOld);
			await expect(applied).rejects.toMatchObject({ code: "service_too_old", missing: [mutation.op] });
			expect(calls).toEqual(["GET /v1/health"]);
		}
		expect(readFileSync(localFile, "utf8")).toBe(cache);
		expect(readQueue(defaultQueuePath(localFile)).items).toHaveLength(0);
	});

	it("keeps the older mutations working against a service with no capabilities field", async () => {
		const { localFile, tokenFile } = await start();
		const calls: string[] = [];
		const applied = await applyMutation({
			tasksFile: localFile,
			config: { endpoint: "http://127.0.0.1:9", tokenFile },
			transport: oldService(calls),
			mutation: { op: "add", fields: { id: ID, title: "Old op" } },
			applyLocal: () => {
				throw new Error("unexpected local fallback");
			},
		});
		expect(applied.mode).toBe("remote");
		expect(calls).toEqual(["GET /v1/tasks?includeDone=1", "POST /v1/tasks", "GET /v1/tasks?includeDone=1"]);
		enqueueMutation(defaultQueuePath(localFile), { op: "resolve", id: ID, note: null }, new TasksState(localFile));
		calls.length = 0;
		await syncTasks({
			tasksFile: localFile,
			config: { endpoint: "http://127.0.0.1:9", tokenFile },
			transport: oldService(calls),
		});
		expect(calls).not.toContain("GET /v1/health");
	});

	it("queues an edit and a promote while offline and replays them on a current service", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const online = { endpoint: server.url, tokenFile };
		const offline = { endpoint: "http://127.0.0.1:1", tokenFile };
		await applyMutation({
			tasksFile: localFile,
			config: online,
			mutation: { op: "add", fields: { id: ID, title: "Synced item" } },
			applyLocal: (state) => state.add({ id: ID, title: "Synced item" }),
		});
		const set = { title: "Synced item, edited", due: "2026-12-05", chased: "2026-12-01" };
		const queuedEdit = await applyMutation({
			tasksFile: localFile,
			config: offline,
			mutation: { op: "edit", id: ID, set },
			applyLocal: (state) => state.edit(ID, set),
		});
		expect(queuedEdit.mode).toBe("queued");
		const promote = {
			candidate: {
				id: "13131313-1313-4313-8313-131313131313",
				title: "From status.md",
				status: "todo" as const,
				owner: null,
				due: null,
				line: 7,
				fingerprint: "c".repeat(64),
				displayRef: "alpha status",
			},
			source: {
				kind: "status-md" as const,
				path: "/work/alpha/status.md",
				displayRef: "alpha status",
				briefDate: null,
			},
		};
		enqueueMutation(defaultQueuePath(localFile), { op: "promote", ...promote }, new TasksState(localFile));
		expect(new TasksState(remoteFile).read().items[0]).toMatchObject({ title: "Synced item", due: null });
		const synced = await syncTasks({ tasksFile: localFile, config: online });
		expect(synced).toMatchObject({ replayed: 2, remaining: 0, rejected: 0 });
		const remote = new TasksState(remoteFile).read();
		expect(remote.items[0]).toMatchObject({
			title: "Synced item, edited",
			due: "2026-12-05",
			dueAuthority: "human",
			chasedAt: "2026-12-01",
			chaseCount: 1,
		});
		expect(remote.items[1]).toMatchObject({
			id: promote.candidate.id,
			title: "From status.md",
			source: { kind: "status-md", path: "/work/alpha/status.md", line: 7 },
		});
		expect(new TasksState(localFile).read()).toEqual(remote);
		// A direct edit goes to the service first.
		const direct = await applyMutation({
			tasksFile: localFile,
			config: online,
			mutation: { op: "edit", id: ID, set: { importance: "I1" } },
			applyLocal: () => {
				throw new Error("unexpected local fallback");
			},
		});
		expect(direct.mode).toBe("remote");
		expect(new TasksState(localFile).read().items[0]?.importance).toBe("I1");
	});
});

describe("rejected mutations", () => {
	const A = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1";
	const B = "b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2";
	const MISSING = "00000000-0000-4000-8000-000000000000";

	it("moves one refused mutation to the rejected file and replays the rest", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const state = new TasksState(localFile);
		const queuePath = defaultQueuePath(localFile);
		const bad: QueuedMutation = { op: "edit", id: MISSING, set: { owner: "Nobody" } };
		enqueueMutation(queuePath, { op: "add", fields: { id: A, title: "First" } }, state);
		enqueueMutation(queuePath, bad, state);
		enqueueMutation(queuePath, { op: "add", fields: { id: B, title: "Third" } }, state);
		const synced = await syncTasks({ tasksFile: localFile, config: { endpoint: server.url, tokenFile } });
		expect(synced).toMatchObject({ ok: true, replayed: 2, rejected: 1, remaining: 0 });
		expect(new TasksState(remoteFile).read().items.map((item) => item.title)).toEqual(["First", "Third"]);
		expect(new TasksState(localFile).read()).toEqual(new TasksState(remoteFile).read());
		expect(readQueue(queuePath).items).toHaveLength(0);
		const rejectedPath = defaultRejectedPath(localFile);
		expect(statSync(rejectedPath).mode & 0o777).toBe(0o600);
		const rejected = readRejected(rejectedPath);
		expect(rejected.items).toHaveLength(1);
		expect(rejected.items[0]).toMatchObject({ mutation: bad, code: "task_missing" });
		expect(rejected.items[0]!.message).toContain("task_missing");
		expect(rejected.items[0]!.at).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/u);
		expect(lastSuccessfulSync(localFile)).not.toBeNull();

		// A second refusal is added after the first. The same mutation is recorded once.
		const other: QueuedMutation = { op: "outcome", id: MISSING, outcome: "done" };
		enqueueMutation(queuePath, other, state);
		enqueueMutation(queuePath, bad, state);
		const again = await syncTasks({ tasksFile: localFile, config: { endpoint: server.url, tokenFile } });
		expect(again).toMatchObject({ replayed: 0, rejected: 2, remaining: 0 });
		expect(readRejected(rejectedPath).items.map((entry) => entry.mutation)).toMatchObject([bad, other]);
	});

	it("uses the tasks.json sibling name and a per-file name otherwise", () => {
		expect(defaultRejectedPath("/state/tasks.json")).toBe("/state/tasks-sync-rejected.json");
		expect(defaultRejectedPath("/state/a.json")).toBe("/state/a.json.sync-rejected.json");
	});

	it("rejects a queued mutation before a direct one and still applies the direct one", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const state = new TasksState(localFile);
		enqueueMutation(defaultQueuePath(localFile), { op: "resolve", id: MISSING, note: null }, state);
		const applied = await applyMutation({
			tasksFile: localFile,
			config: { endpoint: server.url, tokenFile },
			mutation: { op: "add", fields: { id: A, title: "Direct" } },
			applyLocal: () => {
				throw new Error("unexpected local fallback");
			},
		});
		expect(applied.mode).toBe("remote");
		expect(new TasksState(remoteFile).read().items.map((item) => item.title)).toEqual(["Direct"]);
		expect(readQueue(defaultQueuePath(localFile)).items).toHaveLength(0);
		expect(readRejected(defaultRejectedPath(localFile)).items).toMatchObject([{ code: "task_missing" }]);
	});

	it("keeps the queue for every failure that is not a known permanent refusal", async () => {
		const answers: Array<{ status: number; body: { ok: false; error?: string; unparsed?: boolean } }> = [
			{ status: 500, body: { ok: false, error: "unwritable" } },
			{ status: 500, body: { ok: false, error: "failed" } },
			{ status: 423, body: { ok: false, error: "tasks_busy" } },
			{ status: 502, body: { ok: false, error: "invalid_body", unparsed: true } },
			// A proxy can answer 404 with a page that is not from the task service.
			{ status: 404, body: { ok: false, error: "invalid_body", unparsed: true } },
			{ status: 400, body: { ok: false } },
			// A 400 with a code that is not on the list: an older service sent `failed` this way.
			{ status: 400, body: { ok: false, error: "failed" } },
			{ status: 400, body: { ok: false, error: "a_code_from_a_later_version" } },
			{ status: 400, body: { ok: false, error: "revision_required" } },
			{ status: 404, body: { ok: false, error: "not_found" } },
			// A permanent code with a server status is not trusted either.
			{ status: 500, body: { ok: false, error: "task_missing" } },
		];
		for (const answer of answers) {
			const { localFile, tokenFile } = await start();
			const state = new TasksState(localFile);
			const queuePath = defaultQueuePath(localFile);
			enqueueMutation(queuePath, { op: "add", fields: { id: A, title: "First" } }, state);
			enqueueMutation(queuePath, { op: "add", fields: { id: B, title: "Second" } }, state);
			const transport: TasksTransport = {
				request: async ({ method }) =>
					method === "GET" ? { status: 200, body: { ok: true, revision: 0, items: [] } } : answer,
			};
			await expect(
				syncTasks({ tasksFile: localFile, config: { endpoint: "http://127.0.0.1:9", tokenFile }, transport }),
				JSON.stringify(answer),
			).rejects.toThrow();
			expect(readQueue(queuePath).items, JSON.stringify(answer)).toHaveLength(2);
			expect(existsSync(defaultRejectedPath(localFile))).toBe(false);
		}
	});

	it("moves the mutation for each code on the permanent list", async () => {
		expect(TASK_PERMANENT_REFUSAL_CODES.size).toBe(27);
		for (const code of TASK_PERMANENT_REFUSAL_CODES) {
			const { localFile, tokenFile } = await start();
			const queuePath = defaultQueuePath(localFile);
			enqueueMutation(queuePath, { op: "resolve", id: MISSING, note: null }, new TasksState(localFile));
			const transport: TasksTransport = {
				request: async ({ method }) =>
					method === "GET"
						? { status: 200, body: { ok: true, revision: 0, items: [] } }
						: { status: code === "task_missing" ? 404 : 400, body: { ok: false, error: code } },
			};
			const synced = await syncTasks({
				tasksFile: localFile,
				config: { endpoint: "http://127.0.0.1:9", tokenFile },
				transport,
			});
			expect(synced, code).toMatchObject({ rejected: 1, remaining: 0 });
			expect(readRejected(defaultRejectedPath(localFile)).items).toMatchObject([{ code }]);
		}
	});

	it("treats a proxy error page as not reachable, so an add is applied locally and queued", async () => {
		const { localFile, tokenFile } = await start();
		for (const failOn of ["GET", "POST"]) {
			const transport: TasksTransport = {
				request: async ({ method }) =>
					method === failOn
						? { status: 502, body: { ok: false, error: "invalid_body", unparsed: true } }
						: { status: 200, body: { ok: true, revision: 0, items: [] } },
			};
			const id = failOn === "GET" ? A : B;
			const applied = await applyMutation({
				tasksFile: localFile,
				config: { endpoint: "http://127.0.0.1:9", tokenFile },
				transport,
				mutation: { op: "add", fields: { id, title: `Behind a bad proxy (${failOn})` } },
				applyLocal: (state) => state.add({ id, title: `Behind a bad proxy (${failOn})` }),
			});
			expect(applied.mode, failOn).toBe("queued");
		}
		expect(new TasksState(localFile).read().items).toHaveLength(2);
		expect(readQueue(defaultQueuePath(localFile)).items).toHaveLength(2);
		expect(existsSync(defaultRejectedPath(localFile))).toBe(false);
	});

	it("removes a rejected entry when the same mutation later succeeds", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const state = new TasksState(localFile);
		const queuePath = defaultQueuePath(localFile);
		const add: QueuedMutation = { op: "add", fields: { id: A, title: "First" } };
		const other: QueuedMutation = { op: "resolve", id: MISSING, note: null };
		// As after a crash between the two writes: the entry exists and the mutation is still in the queue.
		const entry = (mutation: QueuedMutation) => ({
			mutation,
			code: "task_missing",
			message: "old",
			at: "2026-12-01T09:00:00.000Z",
		});
		writeFileSync(defaultRejectedPath(localFile), JSON.stringify({ version: 1, items: [entry(add), entry(other)] }));
		enqueueMutation(queuePath, add, state);
		const synced = await syncTasks({ tasksFile: localFile, config });
		expect(synced).toMatchObject({ replayed: 1, rejected: 0, remaining: 0 });
		expect(new TasksState(remoteFile).read().items).toHaveLength(1);
		expect(readRejected(defaultRejectedPath(localFile)).items).toEqual([entry(other)]);
		// When the last entry succeeds, the file goes away.
		writeFileSync(defaultRejectedPath(localFile), JSON.stringify({ version: 1, items: [entry(add)] }));
		const applied = await applyMutation({
			tasksFile: localFile,
			config,
			mutation: add,
			applyLocal: () => {
				throw new Error("unexpected local fallback");
			},
		});
		expect(applied).toMatchObject({ mode: "remote", rejected: 0 });
		expect(existsSync(defaultRejectedPath(localFile))).toBe(false);
	});

	it("sets a damaged rejected file aside, records the new refusal and does not resend applied mutations", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const queuePath = defaultQueuePath(localFile);
		const rejectedPath = defaultRejectedPath(localFile);
		const state = new TasksState(localFile);
		writeFileSync(rejectedPath, "not json");
		enqueueMutation(queuePath, { op: "add", fields: { id: A, title: "First" } }, state);
		enqueueMutation(queuePath, { op: "resolve", id: MISSING, note: null }, state);
		const synced = await syncTasks({ tasksFile: localFile, config });
		expect(synced).toMatchObject({ replayed: 1, rejected: 1, remaining: 0 });
		const quarantined = synced.rejectedQuarantined!;
		expect(basename(quarantined)).toMatch(/^local\.json\.sync-rejected\.damaged-\d{8}T\d{9}Z\.json$/u);
		expect(readFileSync(quarantined, "utf8")).toBe("not json");
		expect(readRejected(rejectedPath).items).toMatchObject([{ code: "task_missing" }]);
		expect(readQueue(queuePath).items).toHaveLength(0);
		// The applied add is not sent again.
		const posts: string[] = [];
		const transport: TasksTransport = {
			request: async (request) => {
				if (request.method === "POST") posts.push(request.path);
				return fetchTransport.request(request);
			},
		};
		const again = await syncTasks({ tasksFile: localFile, config, transport });
		expect(again).toMatchObject({ replayed: 0, rejected: 0 });
		expect(again.rejectedQuarantined).toBeUndefined();
		expect(posts).toEqual([]);
		expect(new TasksState(remoteFile).read().items).toHaveLength(1);
	});

	it("treats a rejected file with malformed entries as damaged, so the queue still drains", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const queuePath = defaultQueuePath(localFile);
		const rejectedPath = defaultRejectedPath(localFile);
		const state = new TasksState(localFile);
		for (const items of [[null], [{ code: "x", message: "y", at: "z" }], [{ mutation: { op: "resolve" } }]]) {
			writeFileSync(rejectedPath, JSON.stringify({ version: 1, items }));
			expect(() => readRejected(rejectedPath)).toThrow("invalid_rejected");
		}
		const damaged = JSON.stringify({ version: 1, items: [null] });
		writeFileSync(rejectedPath, damaged);
		enqueueMutation(queuePath, { op: "add", fields: { id: A, title: "First" } }, state);
		const synced = await syncTasks({ tasksFile: localFile, config });
		expect(synced).toMatchObject({ replayed: 1, rejected: 0, remaining: 0 });
		expect(readFileSync(synced.rejectedQuarantined!, "utf8")).toBe(damaged);
		expect(existsSync(rejectedPath)).toBe(false);
		expect(readQueue(queuePath).items).toHaveLength(0);
		expect(new TasksState(remoteFile).read().items).toHaveLength(1);
	});

	it("returns the rejected count from applyMutation and from the queue flush of the capture jobs", async () => {
		const { server, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const state = new TasksState(localFile);
		const queuePath = defaultQueuePath(localFile);
		enqueueMutation(queuePath, { op: "resolve", id: MISSING, note: null }, state);
		const applied = await applyMutation({
			tasksFile: localFile,
			config,
			mutation: { op: "add", fields: { id: A, title: "Direct" } },
			applyLocal: () => {
				throw new Error("unexpected local fallback");
			},
		});
		expect(applied).toMatchObject({ mode: "remote", rejected: 1 });
		enqueueMutation(queuePath, { op: "outcome", id: MISSING, outcome: "done" }, state);
		enqueueMutation(queuePath, { op: "add", fields: { id: B, title: "Captured" } }, state);
		expect(await flushTasksQueue({ tasksFile: localFile, syncConfig: config })).toEqual({
			state: "synced",
			replayed: 1,
			remaining: 0,
			rejected: 1,
		});
		expect(readRejected(defaultRejectedPath(localFile)).items).toHaveLength(2);
	});
});

describe("replay after a lost answer, and two syncs at once", () => {
	it("does not duplicate or repeat a change when the service applied it and the answer timed out", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const id = "e5e5e5e5-e5e5-4e5e-8e5e-e5e5e5e5e5e5";
		const followupId = "f6f6f6f6-f6f6-4f6f-8f6f-f6f6f6f6f6f6";
		/** The service gets each new change and applies it; the client then sees a timeout, once for each change. */
		const lost = new Set<string>();
		const lossy: TasksTransport = {
			request: async (request) => {
				const response = await fetchTransport.request(request);
				const key = `${request.path} ${JSON.stringify(request.body)}`;
				if (request.method === "POST" && !lost.has(key)) {
					lost.add(key);
					expect(response.body.ok).toBe(true);
					throw new DOMException("The operation timed out.", "TimeoutError");
				}
				return response;
			},
		};
		const today = new Date().toISOString().slice(0, 10);
		const steps: Array<{ mutation: QueuedMutation; applyLocal: (state: TasksState) => unknown }> = [
			{
				mutation: { op: "add", fields: { id, title: "Minted id", due: "2026-12-05" } },
				applyLocal: (state) => state.add({ id, title: "Minted id", due: "2026-12-05" }),
			},
			{
				mutation: { op: "addFollowup", fields: { id: followupId, title: "Follow-up", owner: "Ada" } },
				applyLocal: (state) => state.addFollowup({ id: followupId, title: "Follow-up", owner: "Ada" }),
			},
			{
				mutation: { op: "edit", id: followupId, set: { chased: today, importance: "I2" } },
				applyLocal: (state) => state.edit(followupId, { chased: today, importance: "I2" }),
			},
			{
				mutation: { op: "outcome", id, outcome: "delegated", owner: "Seyi" },
				applyLocal: (state) => state.applyOutcome(id, "delegated", { owner: "Seyi" }),
			},
			{
				mutation: { op: "resolve", id: followupId, note: "Paid." },
				applyLocal: (state) => state.resolve(followupId, "Paid."),
			},
		];
		for (const step of steps) {
			const applied = await applyMutation({ tasksFile: localFile, config, transport: lossy, ...step });
			expect(applied.mode).toBe("queued");
		}
		// The service already has every change. Each call replayed the change before it, which the service
		// then confirmed, so that change left the queue. Only the last change still waits.
		const before = new TasksState(remoteFile).read();
		expect(before.items).toHaveLength(2);
		expect(queuedChanges(defaultQueuePath(localFile))).toEqual([steps[4]!.mutation]);
		const synced = await syncTasks({ tasksFile: localFile, config });
		expect(synced).toMatchObject({ replayed: 1, rejected: 0, remaining: 0 });
		const after = new TasksState(remoteFile).read();
		// No second item, no second count, no moved times: the replay changed nothing on the service.
		expect(after).toEqual(before);
		expect(
			after.items.map((item) => [item.title, item.status, item.owner, item.chaseCount, item.resolution]),
		).toEqual([
			["Minted id", "waiting", "Seyi", 0, null],
			["Follow-up", "done", "Ada", 1, "Paid."],
		]);
		expect(new TasksState(localFile).read()).toEqual(after);
		expect(existsSync(defaultRejectedPath(localFile))).toBe(false);
	});

	it("keeps every queued mutation and whole files when two syncs run at the same time", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const state = new TasksState(localFile);
		const queuePath = defaultQueuePath(localFile);
		const ids = Array.from({ length: 6 }, (_, index) => `0000000${index}-0000-4000-8000-000000000000`);
		for (const id of ids.slice(0, 4)) {
			await applyMutation({
				tasksFile: localFile,
				config: { endpoint: "http://127.0.0.1:1", tokenFile },
				mutation: { op: "add", fields: { id, title: `Queued ${id.slice(7, 8)}` } },
				applyLocal: (local) => local.add({ id, title: `Queued ${id.slice(7, 8)}` }),
			});
		}
		// Two more changes are queued while both syncs are in flight.
		let posts = 0;
		const transport: TasksTransport = {
			request: async (request) => {
				if (request.method === "POST") {
					posts += 1;
					const late = posts === 2 ? ids[4] : posts === 5 ? ids[5] : undefined;
					if (late !== undefined)
						applyQueuedLocally(state, () => {
							state.add({ id: late, title: `Queued ${late.slice(7, 8)}` });
							enqueueMutation(
								queuePath,
								{ op: "add", fields: { id: late, title: `Queued ${late.slice(7, 8)}` } },
								state,
							);
						});
				}
				return fetchTransport.request(request);
			},
		};
		const results = await Promise.allSettled([
			syncTasks({ tasksFile: localFile, config, transport }),
			syncTasks({ tasksFile: localFile, config, transport }),
		]);
		// Two replays can collide on the revision. A sync that loses the race twice stops with a
		// conflict that the next sync solves; it must not fail in another way.
		for (const result of results)
			if (result.status === "rejected") expect(result.reason).toMatchObject({ code: "stale_revision" });
		// Both files are whole JSON documents.
		expect(() => JSON.parse(readFileSync(localFile, "utf8"))).not.toThrow();
		const titles = (file: string) =>
			new TasksState(file)
				.read()
				.items.map((item) => item.title)
				.sort();
		const all = ids.map((id) => `Queued ${id.slice(7, 8)}`);
		// Nothing queued is lost: each change is on the service or still in the queue, and all are in the cache.
		expect(titles(localFile)).toEqual(all);
		const waiting = readQueue(queuePath).items.map((item) => (item.op === "add" ? item.fields.title : item.op));
		expect([...new Set([...titles(remoteFile), ...waiting])].sort()).toEqual(all);
		await syncTasks({ tasksFile: localFile, config });
		expect(titles(remoteFile)).toEqual(all);
		expect(new TasksState(remoteFile).read().items).toHaveLength(6);
		expect(new TasksState(localFile).read()).toEqual(new TasksState(remoteFile).read());
		expect(readQueue(queuePath).items).toHaveLength(0);
		expect(readdirSync(dirname(localFile)).filter((name) => name.includes(".pre-sync-"))).toEqual([]);
	});
});

describe("safety copy before a snapshot replaces unqueued local changes", () => {
	const copies = (file: string): string[] =>
		readdirSync(dirname(file))
			.filter((name) => name.startsWith(`${basename(file)}.pre-sync-`))
			.sort();

	it("copies the cache when it holds changes that were never queued, and not otherwise", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		new TasksState(remoteFile).add({ title: "On the VPS" });
		await syncTasks({ tasksFile: localFile, config });
		expect(copies(localFile)).toEqual([]);
		// A sync with no local change, and a change that went through the queue, need no copy.
		await syncTasks({ tasksFile: localFile, config });
		const queuedId = "c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3";
		await applyMutation({
			tasksFile: localFile,
			config: { endpoint: "http://127.0.0.1:1", tokenFile },
			mutation: { op: "add", fields: { id: queuedId, title: "Queued" } },
			applyLocal: (state) => state.add({ id: queuedId, title: "Queued" }),
		});
		await syncTasks({ tasksFile: localFile, config });
		expect(copies(localFile)).toEqual([]);

		// A direct write to the cache is not in the queue. The next sync replaces it, after a copy.
		new TasksState(localFile).add({ title: "Typed in the portal, never queued" });
		const unqueued = readFileSync(localFile);
		await syncTasks({ tasksFile: localFile, config });
		expect(new TasksState(localFile).read()).toEqual(new TasksState(remoteFile).read());
		const made = copies(localFile);
		expect(made).toHaveLength(1);
		expect(made[0]).toMatch(/\.pre-sync-\d{8}T\d{9}Z$/u);
		const copyPath = join(dirname(localFile), made[0]!);
		expect(readFileSync(copyPath).equals(unqueued)).toBe(true);
		expect(statSync(copyPath).mode & 0o777).toBe(0o600);
		expect(readFileSync(copyPath, "utf8")).toContain("Typed in the portal, never queued");
		// The next sync finds the cache as the last sync left it.
		await syncTasks({ tasksFile: localFile, config });
		expect(copies(localFile)).toHaveLength(1);
	});

	it("copies a direct change even when the queue holds other work", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const kept = new TasksState(remoteFile).add({ title: "On the VPS" });
		await syncTasks({ tasksFile: localFile, config });
		// The portal of today writes to the cache directly: one item done and one item added.
		const state = new TasksState(localFile);
		state.applyOutcome(kept.id, "done");
		state.add({ title: "Typed in the portal, never queued" });
		const unqueued = readFileSync(localFile);
		// A capture job then queues its own change and starts the sync.
		const queuedId = "c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3";
		enqueueMutation(defaultQueuePath(localFile), { op: "add", fields: { id: queuedId, title: "Queued" } }, state);
		const synced = await syncTasks({ tasksFile: localFile, config });
		expect(synced).toMatchObject({ replayed: 1, remaining: 0 });
		expect(new TasksState(localFile).read().items.map((item) => [item.title, item.status])).toEqual([
			["On the VPS", "todo"],
			["Queued", "todo"],
		]);
		const made = copies(localFile);
		expect(made).toHaveLength(1);
		expect(readFileSync(join(dirname(localFile), made[0]!)).equals(unqueued)).toBe(true);
	});

	it("copies when a direct change comes before or after a queued change", async () => {
		const offlineAdd = (file: string, tokenFile: string, id: string) =>
			applyMutation({
				tasksFile: file,
				config: { endpoint: "http://127.0.0.1:1", tokenFile },
				mutation: { op: "add", fields: { id, title: "Queued offline" } },
				applyLocal: (state) => state.add({ id, title: "Queued offline" }),
			});
		for (const order of ["direct first", "queued first"]) {
			const { server, remoteFile, localFile, tokenFile } = await start();
			const config = { endpoint: server.url, tokenFile };
			new TasksState(remoteFile).add({ title: "On the VPS" });
			await syncTasks({ tasksFile: localFile, config });
			if (order === "direct first") new TasksState(localFile).add({ title: "Direct" });
			await offlineAdd(localFile, tokenFile, "c3c3c3c3-c3c3-4c3c-8c3c-c3c3c3c3c3c3");
			if (order === "queued first") new TasksState(localFile).add({ title: "Direct" });
			await syncTasks({ tasksFile: localFile, config });
			expect(copies(localFile), order).toHaveLength(1);
			expect(readFileSync(join(dirname(localFile), copies(localFile)[0]!), "utf8")).toContain("Direct");
			expect(new TasksState(localFile).read().items.map((item) => item.title)).toEqual([
				"On the VPS",
				"Queued offline",
			]);
		}
	});

	it("makes no copy for syncs of queued changes only, however many", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const offline = { endpoint: "http://127.0.0.1:1", tokenFile };
		for (let round = 0; round < 4; round += 1) {
			const id = `1000000${round}-0000-4000-8000-000000000000`;
			await applyMutation({
				tasksFile: localFile,
				config: offline,
				mutation: { op: "add", fields: { id, title: `Queued ${round}` } },
				applyLocal: (state) => state.add({ id, title: `Queued ${round}` }),
			});
			await applyMutation({
				tasksFile: localFile,
				config: offline,
				mutation: { op: "edit", id, set: { owner: "Ada" } },
				applyLocal: (state) => state.edit(id, { owner: "Ada" }),
			});
			// One sync replays a part of the queue while a new change arrives; the next one finishes.
			let inserted = false;
			const lateId = `2000000${round}-0000-4000-8000-000000000000`;
			const transport: TasksTransport = {
				request: async (request) => {
					if (request.method === "POST" && !inserted) {
						inserted = true;
						await applyMutation({
							tasksFile: localFile,
							config: offline,
							mutation: { op: "add", fields: { id: lateId, title: `Late ${round}` } },
							applyLocal: (state) => state.add({ id: lateId, title: `Late ${round}` }),
						});
					}
					return fetchTransport.request(request);
				},
			};
			expect(await syncTasks({ tasksFile: localFile, config, transport })).toMatchObject({ remaining: 1 });
			expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({ remaining: 0 });
			expect(copies(localFile), `round ${round}`).toEqual([]);
		}
		expect(new TasksState(remoteFile).read().items).toHaveLength(8);
		expect(new TasksState(localFile).read()).toEqual(new TasksState(remoteFile).read());
	});

	it("copies on the first sync of a cache that has no install record, unless it equals the snapshot", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const id = "d4d4d4d4-d4d4-4d4d-8d4d-d4d4d4d4d4d4";
		const item = new TasksState(remoteFile).add({ id, title: "Same on both" });
		new TasksState(localFile).installSnapshot({ version: 1, revision: 1, items: [item] });
		await syncTasks({ tasksFile: localFile, config });
		expect(copies(localFile)).toEqual([]);

		const other = join(dirname(localFile), "other.json");
		new TasksState(other).add({ title: "Only in this cache" });
		await syncTasks({ tasksFile: other, config });
		expect(copies(other)).toHaveLength(1);
		expect(new TasksState(other).read()).toEqual(new TasksState(remoteFile).read());
	});

	it("keeps the five newest copies", async () => {
		const { server, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const seen: string[] = [];
		for (let round = 1; round <= 7; round += 1) {
			new TasksState(localFile).add({ title: `Unqueued ${round}` });
			await syncTasks({ tasksFile: localFile, config });
			const now = copies(localFile);
			expect(now).toHaveLength(Math.min(round, 5));
			seen.push(now.at(-1)!);
		}
		expect(new Set(seen).size).toBe(7);
		expect(copies(localFile)).toEqual(seen.slice(2));
		const titles = copies(localFile).map((name) => readFileSync(join(dirname(localFile), name), "utf8"));
		expect(titles.map((text) => /Unqueued \d/u.exec(text)?.[0])).toEqual([3, 4, 5, 6, 7].map((n) => `Unqueued ${n}`));
	});

	it("leaves the cache in place when the copy cannot be written", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		new TasksState(remoteFile).add({ title: "On the VPS" });
		new TasksState(localFile).add({ title: "Unqueued" });
		const cache = readFileSync(localFile, "utf8");
		copyFails.value = true;
		try {
			await expect(
				syncTasks({ tasksFile: localFile, config: { endpoint: server.url, tokenFile } }),
			).rejects.toMatchObject({ code: "pre_sync_copy_failed" });
		} finally {
			copyFails.value = false;
		}
		expect(readFileSync(localFile, "utf8")).toBe(cache);
		expect(copies(localFile)).toEqual([]);
	});
});

describe("a minted id that the service answers with another id", () => {
	const M = "aaaa1111-aaaa-4aaa-8aaa-aaaa1111aaaa";
	const fingerprint = "d".repeat(64);
	const source = {
		kind: "status-md" as const,
		path: "/work/alpha/status.md",
		displayRef: "alpha status",
		briefDate: null,
	};
	const candidate = {
		id: M,
		title: "Ship the alpha",
		status: "todo" as const,
		owner: null,
		due: null,
		line: 7,
		fingerprint,
		displayRef: "alpha status",
	};
	const promote: QueuedMutation = { op: "promote", candidate, source };
	const outcome: QueuedMutation = { op: "outcome", id: M, outcome: "done" };

	/** The service already holds the same item under its own id; the cache of the Mac does not. */
	const setup = async () => {
		const started = await start();
		const { id: _minted, ...theirs } = candidate;
		const S = new TasksState(started.remoteFile).ingest([theirs], source).items[0]!.id;
		expect(S).not.toBe(M);
		const offline = { endpoint: "http://127.0.0.1:1", tokenFile: started.tokenFile };
		const queue = (mutation: QueuedMutation, applyLocal: (state: TasksState) => unknown) =>
			applyMutation({ tasksFile: started.localFile, config: offline, mutation, applyLocal });
		return { ...started, S, queue, config: { endpoint: started.server.url, tokenFile: started.tokenFile } };
	};
	const promoteLocally = (state: TasksState) => promoteTask(state, parsePromote({ candidate, source }));
	const expectApplied = (remoteFile: string, localFile: string, S: string) => {
		const remote = new TasksState(remoteFile).read();
		expect(remote.items.map((item) => [item.id, item.status, item.outcome])).toEqual([[S, "done", "done"]]);
		// The cache has the item of the service, and no orphan under the minted id.
		expect(new TasksState(localFile).read()).toEqual(remote);
		expect(existsSync(defaultRejectedPath(localFile))).toBe(false);
		expect(readQueue(defaultQueuePath(localFile)).items).toHaveLength(0);
	};

	it("applies the action that follows an offline promote to the item of the service", async () => {
		const { remoteFile, localFile, config, S, queue } = await setup();
		expect((await queue(promote, promoteLocally)).mode).toBe("queued");
		expect((await queue(outcome, (state) => state.applyOutcome(M, "done"))).mode).toBe("queued");
		expect(new TasksState(localFile).read().items.map((item) => [item.id, item.status])).toEqual([[M, "done"]]);
		const synced = await syncTasks({ tasksFile: localFile, config });
		expect(synced).toMatchObject({ replayed: 2, rejected: 0, remaining: 0 });
		expectApplied(remoteFile, localFile, S);
	});

	it("keeps the mapping when the replay stops between the promote and the action", async () => {
		// A failure of the action: the saved promote leaves the queue, and the action keeps the mapping.
		const first = await setup();
		await first.queue(promote, promoteLocally);
		await first.queue(outcome, (state) => state.applyOutcome(M, "done"));
		let failed = false;
		const flaky: TasksTransport = {
			request: async (request) => {
				if (request.path === "/v1/tasks/outcome" && !failed) {
					failed = true;
					return { status: 500, body: { ok: false, error: "unwritable" } };
				}
				return fetchTransport.request(request);
			},
		};
		await expect(
			syncTasks({ tasksFile: first.localFile, config: first.config, transport: flaky }),
		).rejects.toMatchObject({ code: "unwritable" });
		expect(queuedChanges(defaultQueuePath(first.localFile))).toEqual([{ ...outcome, id: first.S }]);
		await syncTasks({ tasksFile: first.localFile, config: first.config });
		expectApplied(first.remoteFile, first.localFile, first.S);

		// The promote is committed and the action stays in the queue: it is queued while the sync is in flight.
		const second = await setup();
		await second.queue(promote, promoteLocally);
		let queued = false;
		const during: TasksTransport = {
			request: async (request) => {
				if (request.path === "/v1/tasks/promote" && !queued) {
					queued = true;
					await second.queue(outcome, (state) => state.applyOutcome(M, "done"));
				}
				return fetchTransport.request(request);
			},
		};
		const synced = await syncTasks({ tasksFile: second.localFile, config: second.config, transport: during });
		expect(synced).toMatchObject({ replayed: 1, remaining: 1, rejected: 0 });
		// The waiting action now names the item of the service, and the cache has no item under the minted id.
		expect(queuedChanges(defaultQueuePath(second.localFile))).toEqual([{ ...outcome, id: second.S }]);
		expect(new TasksState(second.localFile).read().items.map((item) => [item.id, item.status])).toEqual([
			[second.S, "done"],
		]);
		expect(new TasksState(second.remoteFile).read().items[0]!.status).toBe("todo");
		await syncTasks({ tasksFile: second.localFile, config: second.config });
		expectApplied(second.remoteFile, second.localFile, second.S);
	});

	it("keeps the mapping for a later offline action when the cache could not be refreshed", async () => {
		const { remoteFile, localFile, config, S, queue } = await setup();
		await queue(promote, promoteLocally);
		// The queued promote and the direct edit are saved. Each pull after them times out.
		let posts = 0;
		const noPull: TasksTransport = {
			request: async (request) => {
				if (request.method === "POST") posts += 1;
				else if (posts > 1 && request.path.startsWith("/v1/tasks"))
					throw new DOMException("The operation timed out.", "TimeoutError");
				return fetchTransport.request(request);
			},
		};
		const direct = await applyMutation({
			tasksFile: localFile,
			config,
			transport: noPull,
			mutation: { op: "edit", id: M, set: { owner: "Ada" } },
			applyLocal: () => {
				throw new Error("unexpected local fallback");
			},
		});
		expect(direct).toMatchObject({ mode: "remote", cacheStale: true });
		// The promote left the queue, and the cache still shows the minted id.
		expect(readQueue(defaultQueuePath(localFile)).items).toEqual([]);
		expect(new TasksState(localFile).read().items.map((item) => item.id)).toEqual([M]);
		const aliasesFile = `${localFile}.sync-aliases.json`;
		expect(JSON.parse(readFileSync(aliasesFile, "utf8"))).toEqual({ version: 1, aliases: { [M]: S } });
		expect(statSync(aliasesFile).mode & 0o777).toBe(0o600);
		// The user acts on the minted id before the next pull.
		expect((await queue(outcome, (state) => state.applyOutcome(M, "done"))).mode).toBe("queued");
		expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({ replayed: 1, rejected: 0 });
		expectApplied(remoteFile, localFile, S);
		// The cache now has the id of the service, so the mapping is no longer kept.
		expect(existsSync(aliasesFile)).toBe(false);

		// A damaged mapping file is read as no mapping.
		writeFileSync(aliasesFile, "not json");
		expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({ replayed: 0, remaining: 0 });
		expect(existsSync(aliasesFile)).toBe(false);
	});

	it("sends nothing while the mapping file is there and cannot be read, and keeps the queue", async () => {
		const { remoteFile, localFile, config, S, queue } = await setup();
		await queue(promote, promoteLocally);
		let posts = 0;
		const noPull: TasksTransport = {
			request: async (request) => {
				if (request.method === "POST") posts += 1;
				else if (posts > 1 && request.path.startsWith("/v1/tasks"))
					throw new DOMException("The operation timed out.", "TimeoutError");
				return fetchTransport.request(request);
			},
		};
		await applyMutation({
			tasksFile: localFile,
			config,
			transport: noPull,
			mutation: { op: "edit", id: M, set: { owner: "Ada" } },
			applyLocal: () => {
				throw new Error("unexpected local fallback");
			},
		});
		// The mapping of M is on file only, and the user acts on M.
		await queue(outcome, (state) => state.applyOutcome(M, "done"));
		const aliasesFile = `${localFile}.sync-aliases.json`;
		renameSync(aliasesFile, `${aliasesFile}.away`);
		mkdirSync(aliasesFile);
		posts = 0;
		await expect(syncTasks({ tasksFile: localFile, config, transport: noPull })).rejects.toMatchObject({
			code: "EISDIR",
		});
		expect(posts).toBe(0);
		expect(queuedChanges(defaultQueuePath(localFile))).toEqual([outcome]);
		expect(existsSync(defaultRejectedPath(localFile))).toBe(false);
		// The file can be read again: the action reaches the item of the service.
		rmdirSync(aliasesFile);
		renameSync(`${aliasesFile}.away`, aliasesFile);
		expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({ replayed: 1, rejected: 0 });
		expectApplied(remoteFile, localFile, S);
	});

	it("sends an action as the queue holds it now, after another run settled the promote before it", async () => {
		const { remoteFile, localFile, config, S, queue } = await setup();
		await queue(promote, promoteLocally);
		let atPost = (): void => {};
		const secondAtPost = new Promise<void>((done) => {
			atPost = done;
		});
		let release = (): void => {};
		const firstDone = new Promise<void>((done) => {
			release = done;
		});
		let secondHeld = false;
		// The second run has the promote and the action with the minted id. It waits at its first send.
		const second: TasksTransport = {
			request: async (request) => {
				if (request.method === "POST" && !secondHeld) {
					secondHeld = true;
					atPost();
					await firstDone;
					// Another client moves the revision, so the send of the second run meets a conflict.
					new TasksState(remoteFile).edit(S, { owner: "Seyi" });
				}
				return fetchTransport.request(request);
			},
		};
		let secondRun: ReturnType<typeof syncTasks> | undefined;
		// The first run read the queue with the promote only. The action is queued after that.
		const first: TasksTransport = {
			request: async (request) => {
				if (request.path.startsWith("/v1/tasks") && request.method === "GET" && secondRun === undefined) {
					await queue(outcome, (state) => state.applyOutcome(M, "done"));
					secondRun = syncTasks({ tasksFile: localFile, config, transport: second });
					await secondAtPost;
				}
				return fetchTransport.request(request);
			},
		};
		// The first run installs a snapshot: the waiting action now names the id of the service, and no file has the mapping.
		expect(await syncTasks({ tasksFile: localFile, config, transport: first })).toMatchObject({
			replayed: 1,
			remaining: 1,
		});
		expect(queuedChanges(defaultQueuePath(localFile))).toEqual([{ ...outcome, id: S }]);
		release();
		expect(await secondRun).toMatchObject({ replayed: 1, rejected: 0, remaining: 0 });
		expect(existsSync(defaultRejectedPath(localFile))).toBe(false);
		expect(new TasksState(remoteFile).read().items.map((item) => [item.id, item.status])).toEqual([[S, "done"]]);
	});

	it("maps the id for a direct action, for a close-out and for a brief ingest with minted ids", async () => {
		// A direct action behind a queued promote.
		const direct = await setup();
		await direct.queue(promote, promoteLocally);
		const applied = await applyMutation({
			tasksFile: direct.localFile,
			config: direct.config,
			mutation: { op: "edit", id: M, set: { owner: "Ada" } },
			applyLocal: () => {
				throw new Error("unexpected local fallback");
			},
		});
		expect(applied).toMatchObject({ mode: "remote", rejected: 0 });
		expect(new TasksState(direct.remoteFile).read().items.map((item) => [item.id, item.owner])).toEqual([
			[direct.S, "Ada"],
		]);
		expect(new TasksState(direct.localFile).read()).toEqual(new TasksState(direct.remoteFile).read());

		// A brief whose item the service already holds under another id, then a close-out on the minted id.
		const { server, remoteFile, localFile, tokenFile } = await start();
		const markdown = "## Decisions and Actions for You\n\n1. **Settle the plan.**\n";
		const remote = new TasksState(remoteFile);
		const S = remote.ingest(candidatesFromExtracted("brief", extractBriefTasks(markdown), "brief 2026-12-01"), {
			kind: "brief",
			path: "remote-brief/2026-12-01.md",
			displayRef: "brief 2026-12-01",
			briefDate: "2026-12-01",
		}).items[0]!;
		const state = new TasksState(localFile);
		const queuePath = defaultQueuePath(localFile);
		enqueueMutation(
			queuePath,
			{ op: "ingest", markdown, date: "2026-12-02", allocations: [{ id: M, fingerprint: S.fingerprint! }] },
			state,
		);
		enqueueMutation(
			queuePath,
			{ op: "closeout", outcomes: [{ id: M, outcome: "delegated", owner: "Seyi" }], resolve: [] },
			state,
		);
		const synced = await syncTasks({ tasksFile: localFile, config: { endpoint: server.url, tokenFile } });
		expect(synced).toMatchObject({ replayed: 2, rejected: 0, remaining: 0 });
		expect(remote.read().items.map((item) => [item.id, item.status, item.owner])).toEqual([
			[S.id, "waiting", "Seyi"],
		]);
		expect(new TasksState(localFile).read()).toEqual(remote.read());
	});
});

describe("local mode and the token file", () => {
	it("reports mode local when no sync is set up", async () => {
		const { localFile } = await start();
		const applied = await applyMutation({
			tasksFile: localFile,
			mutation: { op: "add", fields: { title: "Local only" } },
			applyLocal: (state) => state.add({ title: "Local only" }),
		});
		expect(applied).toMatchObject({ mode: "local", revision: 1, rejected: 0 });
		expect(existsSync(defaultQueuePath(localFile))).toBe(false);
	});

	it("refuses missing_token for an absent or empty token file, without a local write", async () => {
		const { server, localFile, root } = await start();
		const empty = join(root, "empty-token");
		writeFileSync(empty, "  \n", { mode: 0o600 });
		for (const tokenFile of [join(root, "no-such-token"), empty]) {
			const config = { endpoint: server.url, tokenFile };
			const applied = applyMutation({
				tasksFile: localFile,
				config,
				mutation: { op: "add", fields: { title: "No token" } },
				applyLocal: () => {
					throw new Error("must not apply locally");
				},
			});
			await expect(applied, tokenFile).rejects.toBeInstanceOf(TaskRefused);
			await expect(applied).rejects.toMatchObject({ code: "missing_token" });
			await expect(syncTasks({ tasksFile: localFile, config })).rejects.toMatchObject({ code: "missing_token" });
		}
		expect(existsSync(localFile)).toBe(false);
		expect(existsSync(defaultQueuePath(localFile))).toBe(false);
	});
});

describe("review round 2", () => {
	const X = "c0c0c0c0-c0c0-4c0c-8c0c-c0c0c0c0c0c0";
	const Y = "d0d0d0d0-d0d0-4d0d-8d0d-d0d0d0d0d0d0";
	const oldService: TasksTransport = {
		request: async (request) => {
			if (request.path === "/v1/health") return { status: 200, body: { ok: true } };
			if (request.path === "/v1/tasks/edit") return { status: 404, body: { ok: false, error: "not_found" } };
			return fetchTransport.request(request);
		},
	};

	it("removes one queue entry for each replayed mutation, so a later equal action stays", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const remote = new TasksState(remoteFile);
		remote.add({ id: X, title: "X" });
		remote.add({ id: Y, title: "Y" });
		await syncTasks({ tasksFile: localFile, config });
		const offline = { endpoint: "http://127.0.0.1:1", tokenFile };
		const done: QueuedMutation = { op: "outcome", id: X, outcome: "done" };
		const carried: QueuedMutation = { op: "outcome", id: X, outcome: "carried", date: "2026-12-01" };
		const edit: QueuedMutation = { op: "edit", id: Y, set: { owner: "Ada" } };
		const steps: Array<[QueuedMutation, (state: TasksState) => unknown]> = [
			[done, (state) => state.applyOutcome(X, "done")],
			[edit, (state) => state.edit(Y, { owner: "Ada" })],
			[carried, (state) => state.applyOutcome(X, "carried", { date: "2026-12-01" })],
			[done, (state) => state.applyOutcome(X, "done")],
		];
		for (const [mutation, applyLocal] of steps)
			await applyMutation({ tasksFile: localFile, config: offline, mutation, applyLocal });
		const queuePath = defaultQueuePath(localFile);
		expect(queuedChanges(queuePath)).toEqual([done, edit, carried, done]);
		// The old service takes the first entry only. The second `done` is another action and stays.
		const first = await syncTasks({ tasksFile: localFile, config, transport: oldService });
		expect(first).toMatchObject({ replayed: 1, remaining: 3, heldBack: { count: 3, missing: ["edit"] } });
		expect(queuedChanges(queuePath)).toEqual([edit, carried, done]);
		expect(new TasksState(localFile).read().items[0]).toMatchObject({ id: X, status: "done" });
		// After the upgrade the last action wins: X is done.
		expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({ replayed: 3, remaining: 0 });
		expect(remote.read().items.map((item) => [item.id, item.status, item.outcome, item.owner])).toEqual([
			[X, "done", "done", null],
			[Y, "todo", null, "Ada"],
		]);
		expect(new TasksState(localFile).read()).toEqual(remote.read());
	});

	it("keeps a queued copy of a mutation that was also sent directly", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		new TasksState(remoteFile).add({ id: X, title: "X" });
		await syncTasks({ tasksFile: localFile, config });
		const done: QueuedMutation = { op: "outcome", id: X, outcome: "done" };
		const state = new TasksState(localFile);
		// The same action is queued while the direct one is in flight.
		let queued = false;
		const transport: TasksTransport = {
			request: async (request) => {
				if (request.method === "POST" && !queued) {
					queued = true;
					applyQueuedLocally(state, () => enqueueMutation(defaultQueuePath(localFile), done, state));
				}
				return fetchTransport.request(request);
			},
		};
		await applyMutation({
			tasksFile: localFile,
			config,
			transport,
			mutation: done,
			applyLocal: () => {
				throw new Error("unexpected local fallback");
			},
		});
		expect(queuedChanges(defaultQueuePath(localFile))).toEqual([done]);
	});

	it("returns the path of a safety copy and of a quarantined rejected file", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		new TasksState(remoteFile).add({ id: X, title: "X" });
		expect((await syncTasks({ tasksFile: localFile, config })).safetyCopy).toBeUndefined();
		const direct = () => new TasksState(localFile).add({ title: "Typed in the portal, never queued" });
		direct();
		const synced = await syncTasks({ tasksFile: localFile, config });
		expect(basename(synced.safetyCopy!)).toMatch(/^local\.json\.pre-sync-\d{8}T\d{9}Z$/u);
		expect(readFileSync(synced.safetyCopy!, "utf8")).toContain("never queued");
		expect(recentSafetyCopies(localFile)).toEqual([synced.safetyCopy]);
		// Eight days later the copy is no longer recent.
		expect(recentSafetyCopies(localFile, new Date(Date.now() + 8 * 24 * 60 * 60 * 1000))).toEqual([]);

		direct();
		writeFileSync(defaultRejectedPath(localFile), "not json");
		enqueueMutation(
			defaultQueuePath(localFile),
			{ op: "resolve", id: "00000000-0000-4000-8000-000000000000", note: null },
			new TasksState(localFile),
		);
		const applied = await applyMutation({
			tasksFile: localFile,
			config,
			mutation: { op: "add", fields: { id: Y, title: "Y" } },
			applyLocal: () => {
				throw new Error("unexpected local fallback");
			},
		});
		expect(applied).toMatchObject({ mode: "remote", rejected: 1 });
		expect(existsSync(applied.safetyCopy!)).toBe(true);
		expect(applied.safetyCopy).not.toBe(synced.safetyCopy);
		expect(readFileSync(applied.rejectedQuarantined!, "utf8")).toBe("not json");

		direct();
		enqueueMutation(
			defaultQueuePath(localFile),
			{ op: "add", fields: { title: "Captured" } },
			new TasksState(localFile),
		);
		const flushed = await flushTasksQueue({ tasksFile: localFile, syncConfig: config });
		expect(flushed).toMatchObject({ state: "synced", replayed: 1 });
		expect(flushed.state === "synced" && existsSync(flushed.safetyCopy!)).toBe(true);
		expect(recentSafetyCopies(localFile)).toHaveLength(3);
	});

	it("moves the first queued mutation to the rejected file on request", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const state = new TasksState(localFile);
		const queuePath = defaultQueuePath(localFile);
		expect(rejectFirstQueued(localFile)).toEqual({ moved: 0, remaining: 0 });
		const blocked: QueuedMutation = { op: "add", fields: { id: X, title: "Blocked" } };
		const next: QueuedMutation = { op: "add", fields: { id: Y, title: "Next" } };
		enqueueMutation(queuePath, blocked, state);
		enqueueMutation(queuePath, next, state);
		// The service refuses the first one with a failure that is not on the permanent list: the queue is blocked.
		const full: TasksTransport = {
			request: async (request) =>
				request.method === "POST" && JSON.stringify(request.body).includes("Blocked")
					? { status: 500, body: { ok: false, error: "tasks_full" } }
					: fetchTransport.request(request),
		};
		const config = { endpoint: server.url, tokenFile };
		await expect(syncTasks({ tasksFile: localFile, config, transport: full })).rejects.toMatchObject({
			code: "tasks_full",
		});
		expect(readQueue(queuePath).items).toHaveLength(2);
		const moved = rejectFirstQueued(localFile);
		expect(moved).toMatchObject({ moved: 1, remaining: 1, entry: { mutation: blocked, code: "moved_by_user" } });
		expect(queuedChanges(queuePath)).toEqual([next]);
		expect(readRejected(defaultRejectedPath(localFile)).items).toMatchObject([
			{ mutation: blocked, code: "moved_by_user" },
		]);
		expect(await syncTasks({ tasksFile: localFile, config, transport: full })).toMatchObject({
			replayed: 1,
			remaining: 0,
		});
		expect(new TasksState(remoteFile).read().items.map((item) => item.title)).toEqual(["Next"]);
	});

	it("treats an empty proxy error as not reachable", async () => {
		const { localFile, tokenFile, root } = await start();
		new TasksState(localFile).add({ id: X, title: "X" });
		// A mock answer: a 5xx with no error code.
		for (const failOn of ["GET", "POST"]) {
			const transport: TasksTransport = {
				request: async ({ method }) =>
					method === failOn
						? { status: 502, body: { ok: false } }
						: { status: 200, body: { ok: true, revision: 1, items: [] } },
			};
			const applied = await applyMutation({
				tasksFile: localFile,
				config: { endpoint: "http://127.0.0.1:9", tokenFile },
				transport,
				mutation: { op: "outcome", id: X, outcome: failOn === "GET" ? "carried" : "done" },
				applyLocal: (state) => state.applyOutcome(X, failOn === "GET" ? "carried" : "done"),
			});
			expect(applied.mode, failOn).toBe("queued");
		}
		expect(new TasksState(localFile).read().items[0]!.status).toBe("done");
		expect(readQueue(defaultQueuePath(localFile)).items).toHaveLength(2);

		// A real proxy: 502, 404 and 400 with an empty body.
		const other = join(root, "other.json");
		new TasksState(other).add({ id: Y, title: "Y" });
		let status = 502;
		const proxy: Server = createServer((_request, response) => {
			response.statusCode = status;
			response.end();
		});
		await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
		const address = proxy.address();
		if (address === null || typeof address === "string") throw new Error("listen_failed");
		try {
			for (status of [502, 404, 400]) {
				const response = await fetchTransport.request({
					method: "GET",
					path: "/v1/tasks",
					token,
					endpoint: `http://127.0.0.1:${address.port}`,
				});
				expect(response).toMatchObject({ status, body: { ok: false, unparsed: true } });
				const applied = await applyMutation({
					tasksFile: other,
					config: { endpoint: `http://127.0.0.1:${address.port}`, tokenFile },
					mutation: { op: "edit", id: Y, set: { owner: `Owner ${status}` } },
					applyLocal: (state) => state.edit(Y, { owner: `Owner ${status}` }),
				});
				expect(applied.mode, String(status)).toBe("queued");
			}
		} finally {
			await new Promise<void>((resolve) => proxy.close(() => resolve()));
		}
		expect(new TasksState(other).read().items[0]!.owner).toBe("Owner 400");
		expect(existsSync(defaultRejectedPath(other))).toBe(false);
	});

	it("gives no alias to a minted id that the service already holds", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const remote = new TasksState(remoteFile);
		// The service holds X as another item. A queued brief ingest names X for its own item.
		remote.add({ id: X, title: "The item that the service calls X" });
		const markdown = "## Decisions and Actions for You\n\n1. **Settle the plan.**\n";
		const fingerprint = candidatesFromExtracted("brief", extractBriefTasks(markdown), "brief 2026-12-02")[0]!
			.fingerprint;
		const state = new TasksState(localFile);
		const queuePath = defaultQueuePath(localFile);
		enqueueMutation(
			queuePath,
			{ op: "ingest", markdown, date: "2026-12-02", allocations: [{ id: X, fingerprint }] },
			state,
		);
		enqueueMutation(queuePath, { op: "edit", id: X, set: { owner: "Ada" } }, state);
		const synced = await syncTasks({ tasksFile: localFile, config });
		// The ingest is not refused: its item gets a new id. The edit goes to the item that the service calls X.
		expect(synced).toMatchObject({ replayed: 2, rejected: 0, remaining: 0 });
		const items = remote.read().items;
		expect(items).toHaveLength(2);
		expect(items[0]).toMatchObject({ id: X, title: "The item that the service calls X", owner: "Ada" });
		expect(items[1]).toMatchObject({ title: "Settle the plan", owner: null });
		expect(items[1]!.id).not.toBe(X);
		expect(new TasksState(localFile).read()).toEqual(remote.read());
	});
});

describe("review round 3", () => {
	const X = "e0e0e0e0-e0e0-4e0e-8e0e-e0e0e0e0e0e0";
	const offlineConfig = (tokenFile: string) => ({ endpoint: "http://127.0.0.1:1", tokenFile });
	const editOwner = (owner: string): QueuedMutation => ({ op: "edit", id: X, set: { owner } });
	/** Each pull of the store fails after the first POST, as many times as `failures` says. */
	const pullFailsAfterPost = (failures: number): TasksTransport & { pulls: number; posts: number } => {
		const transport = {
			pulls: 0,
			posts: 0,
			request: async (request: Parameters<TasksTransport["request"]>[0]) => {
				if (request.method === "POST") transport.posts += 1;
				else if (transport.posts > 0 && request.path.startsWith("/v1/tasks")) {
					transport.pulls += 1;
					if (transport.pulls <= failures) throw new DOMException("The operation timed out.", "TimeoutError");
				}
				return fetchTransport.request(request);
			},
		};
		return transport;
	};

	it("keeps a file that only starts like a safety copy when old copies are removed", async () => {
		const { server, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const manual = [`${localFile}.pre-sync-0-manual`, `${localFile}.pre-sync-20200101T000000000Z.bak`];
		for (const file of manual) writeFileSync(file, "kept by hand");
		for (let round = 1; round <= 7; round += 1) {
			new TasksState(localFile).add({ title: `Unqueued ${round}` });
			await syncTasks({ tasksFile: localFile, config });
		}
		for (const file of manual) expect(readFileSync(file, "utf8")).toBe("kept by hand");
		const generated = readdirSync(dirname(localFile)).filter((name) => /\.pre-sync-\d{8}T\d{9}Z$/u.test(name));
		expect(generated).toHaveLength(5);
	});

	it("removes the queue entries that a replay sent, not later entries with an equal payload", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const remote = new TasksState(remoteFile);
		remote.add({ id: X, title: "X" });
		await syncTasks({ tasksFile: localFile, config });
		const done: QueuedMutation = { op: "outcome", id: X, outcome: "done" };
		const carried: QueuedMutation = { op: "outcome", id: X, outcome: "carried", date: "2026-12-01" };
		const queue = (mutation: QueuedMutation, applyLocal: (state: TasksState) => unknown) =>
			applyMutation({ tasksFile: localFile, config: offlineConfig(tokenFile), mutation, applyLocal });
		await queue(done, (state) => state.applyOutcome(X, "done"));
		const queuePath = defaultQueuePath(localFile);
		// The slow sync has replayed `done` and waits for its last pull. Meanwhile a second sync replays the
		// same entry and removes it, and the user queues `carried` and a new `done`.
		let pulls = 0;
		const slow: TasksTransport = {
			request: async (request) => {
				if (request.method === "GET" && request.path.startsWith("/v1/tasks")) {
					pulls += 1;
					if (pulls === 2) {
						expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({
							replayed: 1,
							remaining: 0,
						});
						await queue(carried, (state) => state.applyOutcome(X, "carried", { date: "2026-12-01" }));
						await queue(done, (state) => state.applyOutcome(X, "done"));
					}
				}
				return fetchTransport.request(request);
			},
		};
		expect(await syncTasks({ tasksFile: localFile, config, transport: slow })).toMatchObject({ remaining: 2 });
		expect(queuedChanges(queuePath)).toEqual([carried, done]);
		expect(new TasksState(localFile).read().items[0]).toMatchObject({ id: X, status: "done" });
		expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({ replayed: 2, remaining: 0 });
		// The last action of the user wins.
		expect(remote.read().items[0]).toMatchObject({ id: X, status: "done", outcome: "done" });
		expect(new TasksState(localFile).read()).toEqual(remote.read());
	});

	it("gives each queued occurrence its own id, also to an entry that older code wrote", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const state = new TasksState(localFile);
		const queuePath = defaultQueuePath(localFile);
		const add: QueuedMutation = { op: "add", fields: { id: X, title: "From older code" } };
		const edit = editOwner("Ada");
		// The queue file as older code wrote it: no `queueId`.
		writeFileSync(queuePath, JSON.stringify({ version: 1, items: [add, edit] }));
		expect(readQueue(queuePath).items).toEqual([add, edit]);
		enqueueMutation(queuePath, edit, state);
		enqueueMutation(queuePath, edit, state);
		const ids = readQueue(queuePath).items.map((item) => item.queueId);
		expect(ids.slice(0, 2)).toEqual([undefined, undefined]);
		expect(ids[2]).toMatch(/^[0-9a-f-]{36}$/u);
		expect(ids[3]).not.toBe(ids[2]);
		// The service never gets the id.
		const bodies: unknown[] = [];
		const recording: TasksTransport = {
			request: async (request) => {
				if (request.method === "POST") bodies.push(request.body);
				return fetchTransport.request(request);
			},
		};
		expect(await syncTasks({ tasksFile: localFile, config, transport: recording })).toMatchObject({
			replayed: 4,
			remaining: 0,
		});
		expect(JSON.stringify(bodies)).not.toContain("queueId");
		expect(new TasksState(remoteFile).read().items[0]).toMatchObject({ id: X, owner: "Ada" });
	});

	it("sets a damaged rejected file aside when the first queued mutation is moved", async () => {
		const { localFile } = await start();
		const state = new TasksState(localFile);
		const queuePath = defaultQueuePath(localFile);
		const blocked: QueuedMutation = { op: "add", fields: { id: X, title: "Blocked" } };
		const next: QueuedMutation = { op: "add", fields: { title: "Next" } };
		enqueueMutation(queuePath, blocked, state);
		enqueueMutation(queuePath, next, state);
		const rejectedPath = defaultRejectedPath(localFile);
		writeFileSync(rejectedPath, "not json");
		const moved = rejectFirstQueued(localFile);
		expect(moved).toMatchObject({ moved: 1, remaining: 1, entry: { mutation: blocked, code: "moved_by_user" } });
		expect(basename(moved.rejectedQuarantined!)).toMatch(/^local\.json\.sync-rejected\.damaged-\d{8}T\d{9}Z\.json$/u);
		expect(readFileSync(moved.rejectedQuarantined!, "utf8")).toBe("not json");
		expect(readRejected(rejectedPath).items).toMatchObject([{ mutation: blocked, code: "moved_by_user" }]);
		expect(queuedChanges(queuePath)).toEqual([next]);
		// A whole file is kept and extended.
		const again = rejectFirstQueued(localFile);
		expect(again.rejectedQuarantined).toBeUndefined();
		expect(readRejected(rejectedPath).items).toMatchObject([{ mutation: blocked }, { mutation: next }]);
	});

	it("moves a queue head that is not a mutation to a file of its own, so the next change can go", async () => {
		const { localFile } = await start();
		const queuePath = defaultQueuePath(localFile);
		const next: QueuedMutation = { op: "add", fields: { title: "Next" } };
		writeFileSync(queuePath, JSON.stringify({ version: 1, items: [null, next] }));
		const moved = rejectFirstQueued(localFile);
		expect(moved).toMatchObject({ moved: 1, remaining: 1 });
		expect(moved.entry).toBeUndefined();
		expect(basename(moved.malformedArchived!)).toMatch(/\.malformed-\d{8}T\d{9}Z$/u);
		expect(JSON.parse(readFileSync(moved.malformedArchived!, "utf8"))).toEqual({ version: 1, items: [null] });
		expect(readRejected(defaultRejectedPath(localFile)).items).toEqual([]);
		expect(readQueue(queuePath).items).toEqual([next]);
	});

	it("gives no alias to an id that an earlier mutation of the same replay claimed", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const markdown = "## Decisions and Actions for You\n\n1. **Settle the plan.**\n";
		const fingerprint = candidatesFromExtracted("brief", extractBriefTasks(markdown), "brief 2026-12-02")[0]!
			.fingerprint;
		const state = new TasksState(localFile);
		const queuePath = defaultQueuePath(localFile);
		// The service is empty. The add claims X; the brief ingest then names X for another item.
		enqueueMutation(queuePath, { op: "add", fields: { id: X, title: "The task that claimed X" } }, state);
		enqueueMutation(
			queuePath,
			{ op: "ingest", markdown, date: "2026-12-02", allocations: [{ id: X, fingerprint }] },
			state,
		);
		enqueueMutation(queuePath, editOwner("Ada"), state);
		expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({
			replayed: 3,
			rejected: 0,
			remaining: 0,
		});
		const items = new TasksState(remoteFile).read().items;
		expect(items.map((item) => [item.title, item.owner])).toEqual([
			["The task that claimed X", "Ada"],
			["Settle the plan", null],
		]);
		expect(items[0]!.id).toBe(X);
		expect(items[1]!.id).not.toBe(X);
	});

	it("does not queue a mutation that the service confirmed when the pull after it fails", async () => {
		const { server, remoteFile, localFile, tokenFile } = await start();
		const config = { endpoint: server.url, tokenFile };
		const remote = new TasksState(remoteFile);
		remote.add({ id: X, title: "X" });
		await syncTasks({ tasksFile: localFile, config });
		const queuePath = defaultQueuePath(localFile);
		const noFallback = () => {
			throw new Error("unexpected local fallback");
		};
		// The pull fails once: it is tried again, and the edit is sent once.
		const once = pullFailsAfterPost(1);
		const first = await applyMutation({
			tasksFile: localFile,
			config,
			transport: once,
			mutation: editOwner("Ada"),
			applyLocal: noFallback,
		});
		expect(first).toMatchObject({ mode: "remote", rejected: 0 });
		expect(first.cacheStale).toBeUndefined();
		expect([once.posts, once.pulls]).toEqual([1, 2]);
		expect(new TasksState(localFile).read()).toEqual(remote.read());

		// The pull fails twice: the edit is saved on the service and is not queued.
		const twice = pullFailsAfterPost(2);
		const second = await applyMutation({
			tasksFile: localFile,
			config,
			transport: twice,
			mutation: editOwner("Bola"),
			applyLocal: noFallback,
		});
		expect(second).toMatchObject({ mode: "remote", rejected: 0, cacheStale: true });
		expect([twice.posts, twice.pulls]).toEqual([1, 2]);
		expect(readQueue(queuePath).items).toEqual([]);
		expect(remote.read().items[0]!.owner).toBe("Bola");
		// Another client sets the owner. The next sync must not set it back.
		remote.edit(X, { owner: "Seyi" });
		expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({ replayed: 0, remaining: 0 });
		expect(remote.read().items[0]!.owner).toBe("Seyi");
		expect(new TasksState(localFile).read()).toEqual(remote.read());

		// A request that was not confirmed is still queued.
		const unconfirmed = await applyMutation({
			tasksFile: localFile,
			config: offlineConfig(tokenFile),
			mutation: editOwner("Ada"),
			applyLocal: (state) => state.edit(X, { owner: "Ada" }),
		});
		expect(unconfirmed.mode).toBe("queued");
		expect(queuedChanges(queuePath)).toEqual([editOwner("Ada")]);

		// Queued work that was replayed before the confirmed mutation leaves the queue too, so the next
		// sync does not send it after the newer mutation.
		const behind = await applyMutation({
			tasksFile: localFile,
			config,
			transport: pullFailsAfterPost(2),
			mutation: editOwner("Chidi"),
			applyLocal: noFallback,
		});
		expect(behind).toMatchObject({ mode: "remote", cacheStale: true });
		expect(readQueue(queuePath).items).toEqual([]);
		await syncTasks({ tasksFile: localFile, config });
		expect(remote.read().items[0]!.owner).toBe("Chidi");
		expect(new TasksState(localFile).read()).toEqual(remote.read());
	});

	it("copies the cache at the next sync after a queued change was moved out of the queue", async () => {
		const root = mkdtempSync(join(tmpdir(), "harnessy-tasks-sync-priority-"));
		const remoteFile = join(root, "remote.json");
		const localFile = join(root, "local.json");
		const tokenFile = join(root, "token");
		writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
		const server = await startTasksHttpServer({
			file: remoteFile,
			token,
			host: "127.0.0.1",
			port: 0,
			enablePriorityBatch: true,
		});
		servers.push(server);
		const config = { endpoint: server.url, tokenFile };
		const remote = new TasksState(remoteFile);
		remote.add({ id: X, title: "X" });
		await syncTasks({ tasksFile: localFile, config });
		const state = new TasksState(localFile);
		await applyMutation({
			tasksFile: localFile,
			config: offlineConfig(tokenFile),
			mutation: editOwner("Ada"),
			applyLocal: (local) => local.edit(X, { owner: "Ada" }),
		});
		expect(rejectFirstQueued(localFile)).toMatchObject({ moved: 1, remaining: 0 });
		// The service reaches the same revision with another owner. The priority save has no difference to see.
		remote.edit(X, { owner: "Seyi" });
		expect(state.read().revision).toBe(remote.read().revision);
		await savePortalPriority(state, { ids: [X] }, config);
		await savePortalPriority(state, { id: X, priority: 7 }, config);
		expect(state.read().items[0]).toMatchObject({ owner: "Ada", priority: 7 });
		// The cache holds an owner that the service does not have: the sync keeps a copy of it.
		const synced = await syncTasks({ tasksFile: localFile, config });
		expect(readFileSync(synced.safetyCopy!, "utf8")).toContain('"owner":"Ada"');
		expect(state.read()).toEqual(remote.read());
		expect(remote.read().items[0]).toMatchObject({ owner: "Seyi", priority: 7 });
	});
});

describe("progress of a replay that another run or a later failure meets", () => {
	const X = "f0f0f0f0-f0f0-4f0f-8f0f-f0f0f0f0f0f0";
	const Y = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1";
	const editOwner = (owner: string): QueuedMutation => ({ op: "edit", id: X, set: { owner } });
	/** The service and the cache hold X, and the queue holds each of `owners` as an edit of X. */
	const setup = async (...owners: string[]) => {
		const started = await start();
		const config = { endpoint: started.server.url, tokenFile: started.tokenFile };
		const remote = new TasksState(started.remoteFile);
		remote.add({ id: X, title: "X" });
		await syncTasks({ tasksFile: started.localFile, config });
		for (const owner of owners)
			await applyMutation({
				tasksFile: started.localFile,
				config: { endpoint: "http://127.0.0.1:1", tokenFile: started.tokenFile },
				mutation: editOwner(owner),
				applyLocal: (state) => state.edit(X, { owner }),
			});
		return { ...started, config, remote, queuePath: defaultQueuePath(started.localFile) };
	};

	it("does not resend an occurrence that another sync settled while this one waited", async () => {
		const { localFile, config, remote, queuePath } = await setup("Ada", "Bola");
		let raced = false;
		const posts: unknown[] = [];
		const slow: TasksTransport = {
			request: async (request) => {
				if (request.method === "POST" && !raced) {
					raced = true;
					// A faster sync sends and settles the same two occurrences, then another client sets the owner.
					expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({ replayed: 2, remaining: 0 });
					remote.edit(X, { owner: "Seyi" });
				}
				if (request.method === "POST") posts.push(request.body);
				return fetchTransport.request(request);
			},
		};
		const synced = await syncTasks({ tasksFile: localFile, config, transport: slow });
		// The first occurrence met a conflict and was sent once. The second was not sent at all.
		expect(posts).toEqual([{ id: X, set: { owner: "Ada" } }]);
		expect(synced).toMatchObject({ replayed: 0, remaining: 0, rejected: 0 });
		expect(remote.read().items[0]!.owner).toBe("Seyi");
		expect(new TasksState(localFile).read()).toEqual(remote.read());
		expect(readQueue(queuePath).items).toEqual([]);
	});

	it("still retries a conflict for an occurrence that is in the queue", async () => {
		const { localFile, config, remote } = await setup("Ada");
		const posts: Array<{ readonly body: unknown; readonly status: number }> = [];
		const conflicting: TasksTransport = {
			request: async (request) => {
				if (request.method !== "POST") return fetchTransport.request(request);
				// Another client writes after this sync read its starting revision, so the first send is stale.
				if (posts.length === 0) remote.add({ title: "From another client" });
				const response = await fetchTransport.request(request);
				posts.push({ body: request.body, status: response.status });
				return response;
			},
		};
		expect(await syncTasks({ tasksFile: localFile, config, transport: conflicting })).toMatchObject({
			replayed: 1,
			remaining: 0,
		});
		const body = { id: X, set: { owner: "Ada" } };
		expect(posts).toEqual([
			{ body, status: 409 },
			{ body, status: 200 },
		]);
		expect(remote.read().items.find((item) => item.id === X)!.owner).toBe("Ada");
	});

	it("does not send an occurrence that another sync settled before the first send of this one", async () => {
		const { localFile, config, remote, queuePath } = await setup("Ada");
		let raced = false;
		const posts: unknown[] = [];
		const slow: TasksTransport = {
			request: async (request) => {
				if (request.method === "GET" && request.path.startsWith("/v1/tasks") && !raced) {
					raced = true;
					// This sync has read the queue. A faster sync settles the occurrence, then another client sets the owner.
					expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({ replayed: 1, remaining: 0 });
					remote.edit(X, { owner: "Seyi" });
				}
				if (request.method === "POST") posts.push(request.body);
				return fetchTransport.request(request);
			},
		};
		// The starting revision of this sync is the newest one, so a send would meet no conflict.
		const synced = await syncTasks({ tasksFile: localFile, config, transport: slow });
		expect(posts).toEqual([]);
		expect(synced).toMatchObject({ replayed: 0, remaining: 0, rejected: 0 });
		expect(remote.read().items[0]!.owner).toBe("Seyi");
		expect(readQueue(queuePath).items).toEqual([]);
	});

	it("keeps the progress of a replay when the queue cannot be read before a later send", async () => {
		const { localFile, config, remote, queuePath } = await setup("Ada", "Bola");
		const posts: unknown[] = [];
		const unreadable: TasksTransport = {
			request: async (request) => {
				const response = await fetchTransport.request(request);
				if (request.method === "POST") {
					posts.push(request.body);
					readFailsOnce.path = queuePath;
				}
				return response;
			},
		};
		await expect(syncTasks({ tasksFile: localFile, config, transport: unreadable })).rejects.toMatchObject({
			code: "invalid_queue",
		});
		// The confirmed occurrence left the queue. The one after it was not sent and waits.
		expect(posts).toEqual([{ id: X, set: { owner: "Ada" } }]);
		expect(queuedChanges(queuePath)).toEqual([editOwner("Bola")]);
		expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({ replayed: 1, remaining: 0 });
		expect(remote.read().items[0]!.owner).toBe("Bola");
	});

	it("keeps a confirmed write a success when the mapping file cannot be removed", async () => {
		const { localFile, config, remote } = await setup();
		const aliasesFile = `${localFile}.sync-aliases.json`;
		const blocked: TasksTransport = {
			request: async (request) => {
				// The path cannot be unlinked from here on.
				if (request.method === "POST" && !existsSync(aliasesFile)) mkdirSync(aliasesFile);
				return fetchTransport.request(request);
			},
		};
		const applied = await applyMutation({
			tasksFile: localFile,
			config,
			transport: blocked,
			mutation: editOwner("Ada"),
			applyLocal: () => {
				throw new Error("unexpected local fallback");
			},
		});
		expect(applied).toMatchObject({ mode: "remote", rejected: 0 });
		expect(remote.read().items[0]!.owner).toBe("Ada");
		expect(new TasksState(localFile).read()).toEqual(remote.read());
	});

	it("returns the count of the refusals that it settled when the direct mutation is queued", async () => {
		const { localFile, config, queuePath } = await setup();
		const missing: QueuedMutation = { op: "edit", id: Y, set: { owner: "Bola" } };
		enqueueMutation(queuePath, missing, new TasksState(localFile));
		const add: QueuedMutation = { op: "add", fields: { title: "Later" } };
		const noAdd: TasksTransport = {
			request: async (request) => {
				if (request.path === "/v1/tasks" && request.method === "POST")
					throw new DOMException("The operation timed out.", "TimeoutError");
				return fetchTransport.request(request);
			},
		};
		const applied = await applyMutation({
			tasksFile: localFile,
			config,
			transport: noAdd,
			mutation: add,
			applyLocal: (state) => state.add({ title: "Later" }),
		});
		expect(applied).toMatchObject({ mode: "queued", rejected: 1 });
		expect(readRejected(defaultRejectedPath(localFile)).items.map((entry) => entry.mutation)).toMatchObject([
			missing,
		]);
		expect(queuedChanges(queuePath)).toEqual([add]);
	});

	it("settles the replayed queue entries when the direct mutation is refused", async () => {
		const { localFile, config, remote, queuePath } = await setup("Ada");
		await expect(
			applyMutation({
				tasksFile: localFile,
				config,
				mutation: { op: "edit", id: Y, set: { owner: "Bola" } },
				applyLocal: () => {
					throw new Error("unexpected local fallback");
				},
			}),
		).rejects.toBeInstanceOf(TaskRefused);
		expect(remote.read().items[0]!.owner).toBe("Ada");
		expect(readQueue(queuePath).items).toEqual([]);
		// Another client sets the owner. The next sync must not set it back.
		remote.edit(X, { owner: "Seyi" });
		expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({ replayed: 0, remaining: 0 });
		expect(remote.read().items[0]!.owner).toBe("Seyi");
		expect(new TasksState(localFile).read()).toEqual(remote.read());
	});

	it("settles the replayed queue entries when the direct mutation cannot be sent, and queues it", async () => {
		const { localFile, config, remote, queuePath } = await setup("Ada");
		const add: QueuedMutation = { op: "add", fields: { id: Y, title: "Y" } };
		const noAdd: TasksTransport = {
			request: async (request) => {
				if (request.path === "/v1/tasks" && request.method === "POST")
					throw new DOMException("The operation timed out.", "TimeoutError");
				return fetchTransport.request(request);
			},
		};
		const applied = await applyMutation({
			tasksFile: localFile,
			config,
			transport: noAdd,
			mutation: add,
			applyLocal: (state) => state.add({ id: Y, title: "Y" }),
		});
		expect(applied.mode).toBe("queued");
		expect(queuedChanges(queuePath)).toEqual([add]);
		remote.edit(X, { owner: "Seyi" });
		expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({ replayed: 1, remaining: 0 });
		expect(remote.read().items.map((item) => [item.id, item.owner])).toEqual([
			[X, "Seyi"],
			[Y, null],
		]);
	});

	it("settles the confirmed and the refused entries when a later queued mutation fails", async () => {
		const { localFile, config, remote, queuePath } = await setup("Ada");
		const state = new TasksState(localFile);
		const missing: QueuedMutation = { op: "edit", id: Y, set: { owner: "Bola" } };
		const add: QueuedMutation = { op: "add", fields: { title: "Later" } };
		const last = editOwner("Chidi");
		for (const mutation of [missing, add, last]) enqueueMutation(queuePath, mutation, state);
		let failed = false;
		const flaky: TasksTransport = {
			request: async (request) => {
				if (request.path === "/v1/tasks" && request.method === "POST" && !failed) {
					failed = true;
					return { status: 500, body: { ok: false, error: "unwritable" } };
				}
				return fetchTransport.request(request);
			},
		};
		await expect(syncTasks({ tasksFile: localFile, config, transport: flaky })).rejects.toMatchObject({
			code: "unwritable",
		});
		// The saved edit and the refused edit left the queue. The failed add and the edit after it wait, in order.
		expect(queuedChanges(queuePath)).toEqual([add, last]);
		expect(readRejected(defaultRejectedPath(localFile)).items.map((entry) => entry.mutation)).toMatchObject([
			missing,
		]);
		expect(remote.read().items[0]!.owner).toBe("Ada");
		expect(existsSync(`${localFile}.sync-aliases.json`)).toBe(false);
		const synced = await syncTasks({ tasksFile: localFile, config });
		expect(synced).toMatchObject({ replayed: 2, remaining: 0, rejected: 0 });
		expect(remote.read().items.find((item) => item.id === X)!.owner).toBe("Chidi");
		expect(new TasksState(localFile).read()).toEqual(remote.read());
	});

	it("settles the confirmed entries when the pull after the replay fails", async () => {
		const { localFile, config, remote, queuePath } = await setup("Ada");
		let pulls = 0;
		const posts: unknown[] = [];
		const noPull: TasksTransport = {
			request: async (request) => {
				if (request.method === "POST") posts.push(request.body);
				if (request.method === "GET" && request.path.startsWith("/v1/tasks") && ++pulls === 2)
					throw new DOMException("The operation timed out.", "TimeoutError");
				return fetchTransport.request(request);
			},
		};
		await expect(syncTasks({ tasksFile: localFile, config, transport: noPull })).rejects.toMatchObject({
			name: "TimeoutError",
		});
		expect(posts).toHaveLength(1);
		expect(remote.read().items[0]!.owner).toBe("Ada");
		expect(readQueue(queuePath).items).toEqual([]);
		// Another client sets the owner. The next sync must not set it back.
		remote.edit(X, { owner: "Seyi" });
		expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({ replayed: 0, remaining: 0 });
		expect(remote.read().items[0]!.owner).toBe("Seyi");
		expect(new TasksState(localFile).read()).toEqual(remote.read());
	});

	it("settles the replayed entries when the pull after a direct mutation is refused", async () => {
		const { localFile, config, remote, queuePath } = await setup("Ada");
		let pulls = 0;
		const refusedPull: TasksTransport = {
			request: async (request) => {
				if (request.method === "GET" && request.path.startsWith("/v1/tasks") && ++pulls === 2)
					return { status: 401, body: { ok: false, error: "unauthorized" } };
				return fetchTransport.request(request);
			},
		};
		await expect(
			applyMutation({
				tasksFile: localFile,
				config,
				transport: refusedPull,
				mutation: { op: "add", fields: { id: Y, title: "Y" } },
				applyLocal: () => {
					throw new Error("unexpected local fallback");
				},
			}),
		).rejects.toMatchObject({ code: "unauthorized" });
		// The service holds both changes, and neither is in the queue.
		expect(remote.read().items.map((item) => [item.id, item.owner])).toEqual([
			[X, "Ada"],
			[Y, null],
		]);
		expect(readQueue(queuePath).items).toEqual([]);
		remote.edit(X, { owner: "Seyi" });
		expect(await syncTasks({ tasksFile: localFile, config })).toMatchObject({ replayed: 0, remaining: 0 });
		expect(remote.read().items[0]!.owner).toBe("Seyi");
	});
});
