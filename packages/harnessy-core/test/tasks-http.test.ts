import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startTasksHttpServer, type TasksHttpServer } from "../src/jarvis/tasks/http.ts";
import { finishPriorityRun } from "../src/jarvis/tasks/priority-apply.ts";
import { rankSnapshot } from "../src/jarvis/tasks/priority-shadow.ts";
import { TaskRefused, TasksState } from "../src/jarvis/tasks/store.ts";

const servers: TasksHttpServer[] = [];
const token = "test-token-not-a-secret-for-unit-tests";

afterEach(async () => {
	while (servers.length > 0) {
		const server = servers.pop();
		if (server !== undefined) await server.close();
	}
});

const start = async (): Promise<{ server: TasksHttpServer; file: string }> => {
	const file = join(mkdtempSync(join(tmpdir(), "harnessy-tasks-http-")), "tasks.json");
	const server = await startTasksHttpServer({ file, token, host: "127.0.0.1", port: 0 });
	servers.push(server);
	return { server, file };
};

const request = (
	server: TasksHttpServer,
	path: string,
	init: { method?: string; token?: string | null; revision?: number; body?: unknown } = {},
) => {
	const headers: Record<string, string> = { accept: "application/json" };
	if (init.token !== null) headers.authorization = `Bearer ${init.token ?? token}`;
	if (init.body !== undefined) headers["content-type"] = "application/json";
	if (init.revision !== undefined) headers["if-match"] = `"${init.revision}"`;
	return fetch(`${server.url}${path}`, {
		method: init.method ?? "GET",
		headers,
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
	});
};

describe("tasks HTTP service", () => {
	it("answers health without auth and rejects an unauthenticated mutation", async () => {
		const { server } = await start();
		const health = await request(server, "/health", { token: null });
		expect(health.status).toBe(200);
		expect(await health.json()).toEqual({
			ok: true,
			api: 2,
			build: "dev",
			capabilities: ["edit", "promote", "meeting-next-steps", "reminders-status"],
			reminders: { enabled: false },
		});
		const denied = await request(server, "/v1/tasks", {
			method: "POST",
			token: null,
			revision: 0,
			body: { title: "Nope" },
		});
		expect(denied.status).toBe(401);
		const deniedBody = (await denied.json()) as { error: string };
		expect(deniedBody.error).toBe("unauthorized");
	});

	it("adds and lists a task with a bumping revision and ETag", async () => {
		const { server } = await start();
		const created = await request(server, "/v1/tasks", {
			method: "POST",
			revision: 0,
			body: { title: "Hosted item" },
		});
		expect(created.status).toBe(201);
		const createdBody = (await created.json()) as { revision: number; item: { title: string } };
		expect(createdBody.revision).toBe(1);
		expect(createdBody.item.title).toBe("Hosted item");
		expect(created.headers.get("etag")).toBe('"1"');
		const listed = await request(server, "/v1/tasks?includeDone=1");
		const listedBody = (await listed.json()) as { revision: number; items: Array<{ title: string }> };
		expect(listed.status).toBe(200);
		expect(listedBody.revision).toBe(1);
		expect(listedBody.items.map((item) => item.title)).toEqual(["Hosted item"]);
	});

	it("returns 409 when the revision is stale", async () => {
		const { server, file } = await start();
		await request(server, "/v1/tasks", { method: "POST", revision: 0, body: { title: "First" } });
		new TasksState(file).add({ title: "Sneaky local write" });
		const stale = await request(server, "/v1/tasks", { method: "POST", revision: 1, body: { title: "Second" } });
		expect(stale.status).toBe(409);
		const body = (await stale.json()) as { error: string; revision: number };
		expect(body.error).toBe("stale_revision");
		expect(body.revision).toBe(2);
	});

	it("inserts an added task at the requested index", async () => {
		const { server } = await start();
		await request(server, "/v1/tasks", { method: "POST", revision: 0, body: { title: "A" } });
		const inserted = await request(server, "/v1/tasks", {
			method: "POST",
			revision: 1,
			body: { title: "B", index: 0 },
		});
		expect(inserted.status).toBe(201);
		const listed = await request(server, "/v1/tasks?includeDone=1");
		const listedBody = (await listed.json()) as { items: Array<{ title: string }> };
		expect(listedBody.items.map((item) => item.title)).toEqual(["B", "A"]);
	});
});

describe("health, edit and promote", () => {
	it("reports the API generation, the build and the capabilities without auth", async () => {
		const dir = mkdtempSync(join(tmpdir(), "harnessy-tasks-http-health-"));
		const plain = await startTasksHttpServer({ file: join(dir, "a.json"), token, build: "124e0d39" });
		const batch = await startTasksHttpServer({
			file: join(dir, "b.json"),
			token,
			build: "not a label!",
			enablePriorityBatch: true,
		});
		servers.push(plain, batch);
		for (const path of ["/health", "/v1/health"]) {
			const response = await request(plain, path, { token: null });
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				ok: true,
				api: 2,
				build: "124e0d39",
				capabilities: ["edit", "promote", "meeting-next-steps", "reminders-status"],
				reminders: { enabled: false },
			});
		}
		expect(await (await request(batch, "/v1/health", { token: null })).json()).toEqual({
			ok: true,
			api: 2,
			build: "dev",
			capabilities: ["edit", "promote", "meeting-next-steps", "priority-batch", "reminders-status"],
			reminders: { enabled: false },
		});
	});

	it("accepts a due date with its authority on add and on a follow-up", async () => {
		const { server } = await start();
		const post = async (path: string, revision: number, body: unknown) => {
			const response = await request(server, path, { method: "POST", revision, body });
			return { status: response.status, body: (await response.json()) as { item?: Record<string, unknown> } };
		};
		expect((await post("/v1/tasks", 0, { title: "Typed date", due: "2026-12-05" })).body.item).toMatchObject({
			due: "2026-12-05",
			dueAuthority: "human",
		});
		expect(
			(await post("/v1/followups", 1, { title: "Captured date", due: "2026-12-06", dueAuthority: "candidate" })).body
				.item,
		).toMatchObject({ kind: "followup", due: "2026-12-06", dueAuthority: "candidate" });
		expect((await post("/v1/tasks", 2, { title: "No date" })).body.item).toMatchObject({ dueAuthority: null });
		expect((await post("/v1/tasks", 3, { title: "Bad", due: "2026-12-06", dueAuthority: "robot" })).status).toBe(400);
		expect((await post("/v1/tasks", 3, { title: "Bad", dueAuthority: "human" })).status).toBe(400);
		// A field that add does not accept is ignored, not stored.
		const extra = await post("/v1/tasks", 3, { title: "Extra", importance: "I1", manualPriority: 1 });
		expect(extra.body.item).toMatchObject({ importance: null, manualPriority: null });
	});

	it("edits an item with auth and a current revision, and writes nothing for an edit that changes nothing", async () => {
		const { server, file } = await start();
		const state = new TasksState(file);
		const item = state.add({ title: "Hosted item" });
		const edit = (set: unknown, init: { revision?: number; token?: string | null; id?: string } = {}) =>
			request(server, "/v1/tasks/edit", {
				method: "POST",
				body: { id: init.id ?? item.id, set },
				revision: init.revision,
				token: init.token,
			});
		expect((await edit({ title: "No auth" }, { revision: 1, token: null })).status).toBe(401);
		const noRevision = await edit({ title: "No revision" });
		expect(noRevision.status).toBe(400);
		expect(await noRevision.json()).toMatchObject({ error: "revision_required" });
		const stale = await edit({ title: "Stale" }, { revision: 0 });
		expect(stale.status).toBe(409);
		expect(await stale.json()).toEqual({ ok: false, error: "stale_revision", revision: 1 });
		expect(state.read().items[0]!.title).toBe("Hosted item");

		const edited = await edit({ title: "Hosted item, edited", due: "2026-12-05", importance: "I1" }, { revision: 1 });
		expect(edited.status).toBe(200);
		expect(edited.headers.get("etag")).toBe('"2"');
		const body = (await edited.json()) as { ok: boolean; revision: number; item: Record<string, unknown> };
		expect(body).toMatchObject({ ok: true, revision: 2 });
		expect(body.item).toMatchObject({
			id: item.id,
			title: "Hosted item, edited",
			due: "2026-12-05",
			dueAuthority: "human",
			importance: "I1",
		});
		expect(typeof body.item.editedAt).toBe("string");

		const before = readFileSync(file, "utf8");
		const same = await edit({ title: "Hosted item, edited", importance: "I1" }, { revision: 2 });
		expect(await same.json()).toMatchObject({ ok: true, revision: 2 });
		expect(readFileSync(file, "utf8")).toBe(before);

		const refusals: Array<[unknown, number, string, string?]> = [
			[{ status: "done" }, 400, "invalid_status"],
			[{ priority: 1 }, 400, "invalid_edit"],
			[{}, 400, "invalid_edit"],
			[{ title: "Missing" }, 404, "task_missing", "00000000-0000-4000-8000-000000000000"],
		];
		for (const [set, status, error, id] of refusals) {
			const response = await edit(set, { revision: 2, id });
			expect(response.status).toBe(status);
			expect(await response.json()).toMatchObject({ ok: false, error });
		}
		const malformed = await request(server, "/v1/tasks/edit", { method: "POST", revision: 2, body: { id: item.id } });
		expect(await malformed.json()).toMatchObject({ error: "invalid_body" });

		state.applyOutcome(item.id, "done");
		const closed = await edit({ owner: "Ada" }, { revision: 3 });
		expect(closed.status).toBe(400);
		expect(await closed.json()).toMatchObject({ error: "task_closed" });
		expect(readFileSync(file, "utf8")).not.toContain("Ada");
	});

	it("promotes one derived item with its source and repeats as a no-op", async () => {
		const { server, file } = await start();
		const state = new TasksState(file);
		const id = "66666666-6666-4666-8666-666666666666";
		const fingerprint = "a".repeat(64);
		const source = { kind: "status-md", path: "/work/alpha/status.md", displayRef: "alpha status", briefDate: null };
		const candidate = {
			id,
			title: "Ship the alpha",
			status: "todo",
			owner: "Ada",
			due: "2026-12-05",
			line: 12,
			fingerprint,
			displayRef: "alpha status",
		};
		const promote = (body: unknown, revision?: number, auth?: null) =>
			request(server, "/v1/tasks/promote", { method: "POST", body, revision, token: auth });
		expect((await promote({ candidate, source }, 0, null)).status).toBe(401);
		expect((await promote({ candidate, source })).status).toBe(400);
		expect((await promote({ candidate, source }, 5)).status).toBe(409);
		expect(state.read().items).toHaveLength(0);

		const created = await promote({ candidate, source }, 0);
		expect(created.status).toBe(200);
		const body = (await created.json()) as { revision: number; created: number; item: Record<string, unknown> };
		expect(body).toMatchObject({ ok: true, revision: 1, created: 1 });
		expect(body.item).toMatchObject({
			id,
			title: "Ship the alpha",
			owner: "Ada",
			due: "2026-12-05",
			dueAuthority: "candidate",
			fingerprint,
			kind: "task",
			source: { kind: "status-md", path: "/work/alpha/status.md", line: 12, displayRef: "alpha status" },
		});

		// The same id again, and the same fingerprint under a new id, return the stored item and write nothing.
		const before = readFileSync(file, "utf8");
		for (const again of [candidate, { ...candidate, id: "77777777-7777-4777-8777-777777777777", title: "Renamed" }]) {
			const repeated = await promote({ candidate: again, source }, 1);
			expect(repeated.status).toBe(200);
			expect(await repeated.json()).toMatchObject({
				ok: true,
				revision: 1,
				created: 0,
				item: { id, title: "Ship the alpha" },
			});
		}
		expect(readFileSync(file, "utf8")).toBe(before);

		const refusals: Array<[unknown, string]> = [
			[{ candidate: { ...candidate, id: "nope" }, source }, "invalid_id"],
			[{ candidate: { ...candidate, fingerprint: "short" }, source }, "invalid_fingerprint"],
			[{ candidate: { ...candidate, title: "" }, source }, "invalid_title"],
			[{ candidate: { ...candidate, status: "open" }, source }, "invalid_status"],
			[{ candidate: { ...candidate, due: "Friday" }, source }, "invalid_due"],
			[{ candidate: { ...candidate, line: 0 }, source }, "invalid_line"],
			[{ candidate, source: { ...source, kind: "native" } }, "invalid_source"],
			[{ candidate, source: { ...source, path: "" } }, "invalid_source"],
			[{ candidate }, "invalid_body"],
		];
		for (const [bad, error] of refusals) {
			const response = await promote(bad, 1);
			expect(response.status, error).toBe(400);
			expect(await response.json()).toMatchObject({ ok: false, error });
		}
		expect(readFileSync(file, "utf8")).toBe(before);
	});
});

describe("error status and ingest result", () => {
	it("answers 500 for a fault that is not a refusal, and 400 only for a known refusal", async () => {
		const { server, file } = await start();
		const item = new TasksState(file).add({ title: "Hosted item" });
		const edit = vi.spyOn(TasksState.prototype, "edit").mockImplementationOnce(() => {
			throw new Error("boom");
		});
		const post = (set: unknown) =>
			request(server, "/v1/tasks/edit", { method: "POST", revision: 1, body: { id: item.id, set } });
		const fault = await post({ owner: "Ada" });
		expect(fault.status).toBe(500);
		expect(await fault.json()).toEqual({ ok: false, error: "failed" });
		edit.mockImplementationOnce(() => {
			throw new TaskRefused("a_code_from_a_later_version");
		});
		expect((await post({ owner: "Ada" })).status).toBe(500);
		edit.mockRestore();
		expect((await post({ status: "done" })).status).toBe(400);
		const delegated = await request(server, "/v1/tasks/outcome", {
			method: "POST",
			revision: 1,
			body: { id: item.id, outcome: "delegated" },
		});
		expect(delegated.status).toBe(400);
		expect(await delegated.json()).toMatchObject({ error: "owner_required" });
		expect(new TasksState(file).read().revision).toBe(1);
	});

	it("reports tombstoned items in the ingest response", async () => {
		const { server, file } = await start();
		const markdown = "## Decisions and Actions for You\n\n1. **Settle the plan.**\n";
		const ingest = async (date: string, revision: number) =>
			(await (
				await request(server, "/v1/tasks/ingest", { method: "POST", revision, body: { markdown, date } })
			).json()) as {
				created: number;
				matched: number;
				tombstoned: number;
				revision: number;
				items: Array<{ id: string }>;
			};
		const first = await ingest("2026-12-01", 0);
		expect(first).toMatchObject({ created: 1, matched: 0, tombstoned: 0, revision: 1 });
		new TasksState(file).applyOutcome(first.items[0]!.id, "dropped");
		const second = await ingest("2026-12-02", 2);
		expect(second).toMatchObject({ created: 0, matched: 1, tombstoned: 1, revision: 2 });
		expect(second.items[0]!.id).toBe(first.items[0]!.id);
	});
});

describe("hosted priority batch on a scratch task store", () => {
	for (const enabled of [false, true]) {
		it(
			enabled
				? "requires auth and a current baseline, commits exact scores and skips no-op writes"
				: "refuses the route by default",
			async () => {
				const dir = mkdtempSync(fileURLToPath(new URL("./priority-store-", import.meta.url)));
				try {
					const file = join(dir, "tasks.json");
					const state = new TasksState(file);
					const first = state.add({ title: "First", priority: 100 });
					const second = state.add({ title: "Second", priority: 109 });
					const server = await startTasksHttpServer({
						file,
						token,
						...(enabled ? { enablePriorityBatch: true } : {}),
					});
					servers.push(server);
					const fileSnapshot = () => [
						statSync(file, { bigint: true }).ino,
						statSync(file, { bigint: true }).mtimeNs,
						readFileSync(file),
					];
					const initial = fileSnapshot();
					const rev = state.read().revision;
					const snap = await rankSnapshot(
						state.read(),
						{ version: 1, tasks: [] },
						new Date("2026-11-28T12:00:00Z"),
					);
					await finishPriorityRun(snap, false, undefined, {
						request: () => {
							throw Error("shadow called writer");
						},
					});
					expect(fileSnapshot()).toEqual(initial);
					const rows = [
						{ id: first.id, oldPriority: 100, priority: 10000 },
						{ id: second.id, oldPriority: 109, priority: 0 },
					];
					const oldOrder = state.read().items.map((t) => t.id);
					const body = {
						action: "batch",
						setPriority: rows,
						reorder: { previousOrder: oldOrder, ids: [second.id, first.id] },
					};
					const post = (revision?: number, auth?: null) =>
						request(server, "/v1/tasks/priority-batch", { method: "POST", body, revision, token: auth });
					if (!enabled) {
						expect((await post(rev)).status).toBe(404);
						expect(fileSnapshot()).toEqual(initial);
						return;
					}
					expect((await post(rev, null)).status).toBe(401);
					expect((await post()).status).toBe(400);
					expect((await post(rev - 1)).status).toBe(409);
					expect(fileSnapshot()).toEqual(initial);
					const response = await post(rev);
					expect(response.status).toBe(200);
					expect(await response.json()).toEqual({ ok: true, revision: rev + 1 });
					expect(state.read().items.map((t) => [t.id, t.priority])).toEqual([
						[second.id, 0],
						[first.id, 10000],
					]);
					const committed = fileSnapshot();
					for (const row of rows) row.oldPriority = row.priority;
					body.reorder.previousOrder = body.reorder.ids;
					expect(await (await post(rev + 1)).json()).toEqual({ ok: true, revision: rev + 1 });
					expect(fileSnapshot()).toEqual(committed);
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			},
		);
	}
});
