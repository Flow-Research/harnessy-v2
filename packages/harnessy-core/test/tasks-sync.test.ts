import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { startTasksHttpServer, type TasksHttpServer } from "../src/jarvis/tasks/http.ts";
import { TaskRefused, TasksState } from "../src/jarvis/tasks/store.ts";
import {
	applyMutation,
	createFetchTransport,
	defaultQueuePath,
	defaultRejectedPath,
	enqueueMutation,
	fetchTransport,
	lastSuccessfulSync,
	type QueuedMutation,
	readQueue,
	readRejected,
	syncTasks,
	TaskServiceTooOld,
	type TasksTransport,
} from "../src/jarvis/tasks/sync.ts";

/** Set to make the safety copy fail, as a full or read-only disk would. */
const copyFails = vi.hoisted(() => ({ value: false }));
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs")>();
	return {
		...fs,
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

	it("keeps the whole queue and reports service_too_old when the service does not list the capability", async () => {
		const { localFile, tokenFile } = await start();
		const state = new TasksState(localFile);
		const queuePath = defaultQueuePath(localFile);
		state.add({ id: ID, title: "Queued add" });
		enqueueMutation(queuePath, { op: "add", fields: { id: ID, title: "Queued add" } }, state);
		state.edit(ID, { owner: "Ada" });
		enqueueMutation(queuePath, edit, state);
		const queued = readFileSync(queuePath, "utf8");
		const cache = readFileSync(localFile, "utf8");
		const calls: string[] = [];
		const failed = await syncTasks({
			tasksFile: localFile,
			config: { endpoint: "http://127.0.0.1:9", tokenFile },
			transport: oldService(calls),
		}).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failed).toBeInstanceOf(TaskServiceTooOld);
		expect(failed).toBeInstanceOf(TaskRefused);
		expect(failed).toMatchObject({ code: "service_too_old", missing: ["edit"] });
		expect((failed as Error).message).toContain("edit");
		expect(calls).toEqual(["GET /v1/health"]);
		expect(readFileSync(queuePath, "utf8")).toBe(queued);
		expect(readFileSync(localFile, "utf8")).toBe(cache);
		expect(existsSync(defaultRejectedPath(localFile))).toBe(false);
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
		expect(readRejected(rejectedPath).items.map((entry) => entry.mutation)).toEqual([bad, other]);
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

	it("keeps the queue for a failure that a retry can solve", async () => {
		const transient: Array<{ status: number; body: { ok: false; error?: string; unparsed?: boolean } }> = [
			{ status: 500, body: { ok: false, error: "unwritable" } },
			{ status: 423, body: { ok: false, error: "tasks_busy" } },
			{ status: 502, body: { ok: false, error: "invalid_body", unparsed: true } },
			// A proxy can answer 404 with a page that is not from the task service.
			{ status: 404, body: { ok: false, error: "invalid_body", unparsed: true } },
			{ status: 400, body: { ok: false } },
		];
		for (const answer of transient) {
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
			).rejects.toBeInstanceOf(TaskRefused);
			expect(readQueue(queuePath).items).toHaveLength(2);
			expect(existsSync(defaultRejectedPath(localFile))).toBe(false);
		}
	});

	it("does not remove a refused mutation from the queue when the rejected file cannot be read", async () => {
		const { server, localFile, tokenFile } = await start();
		const queuePath = defaultQueuePath(localFile);
		writeFileSync(defaultRejectedPath(localFile), "not json");
		enqueueMutation(queuePath, { op: "resolve", id: MISSING, note: null }, new TasksState(localFile));
		await expect(
			syncTasks({ tasksFile: localFile, config: { endpoint: server.url, tokenFile } }),
		).rejects.toMatchObject({ code: "invalid_rejected" });
		expect(readQueue(queuePath).items).toHaveLength(1);
		expect(readFileSync(defaultRejectedPath(localFile), "utf8")).toBe("not json");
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
