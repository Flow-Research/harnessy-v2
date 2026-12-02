import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { startTasksHttpServer, type TasksHttpServer } from "../src/jarvis/tasks/http.ts";
import { TASK_OPTIONAL_KEYS, TasksState } from "../src/jarvis/tasks/store.ts";
import { syncTasks } from "../src/jarvis/tasks/sync.ts";

/** The key list of the strict reader that shipped before the optional keys. Kept here to prove a downgrade. */
const OLD_STRICT_ITEM_KEYS =
	"carriedFrom,createdAt,due,fingerprint,id,kind,link,outcome,owner,priority,project,resolution,resolvedAt,source,status,title,updatedAt,waitingOn";
const LEGACY_13_KEYS =
	"carriedFrom,createdAt,due,fingerprint,id,outcome,owner,priority,project,source,status,title,updatedAt";

const servers: TasksHttpServer[] = [];
const token = "test-token-not-a-secret-for-unit-tests";

afterEach(async () => {
	while (servers.length > 0) await servers.pop()?.close();
});

const temp = (name: string): string => mkdtempSync(join(tmpdir(), `harnessy-tasks-tolerant-${name}-`));
const clock = () => new Date("2026-12-01T09:00:00.000Z");

const oldItem = (id: string, title: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
	id,
	title,
	status: "todo",
	owner: null,
	due: null,
	project: null,
	priority: 100,
	outcome: null,
	carriedFrom: null,
	fingerprint: null,
	source: { kind: "native", path: null, line: null, displayRef: "native", briefDate: null },
	createdAt: "2026-11-27T13:00:00.000Z",
	updatedAt: "2026-11-27T13:00:00.000Z",
	kind: "task",
	waitingOn: null,
	link: null,
	resolvedAt: null,
	resolution: null,
	...extra,
});

const ID_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const writeStore = (file: string, items: ReadonlyArray<Record<string, unknown>>, revision = 7): void =>
	writeFileSync(file, `${JSON.stringify({ version: 1, revision, items })}\n`, { mode: 0o600 });

const rawItems = (file: string): Array<Record<string, unknown>> =>
	(JSON.parse(readFileSync(file, "utf8")) as { items: Array<Record<string, unknown>> }).items;

const DEFAULTS = {
	dueAuthority: null,
	snoozedUntil: null,
	chasedAt: null,
	chaseCount: 0,
	manualPriority: null,
	pinExpiresAt: null,
	importance: null,
	editedAt: null,
	captureKind: null,
};

describe("tolerant task store reader", () => {
	it("reads an 18-key store with defaults and does not rewrite the file", () => {
		const file = join(temp("old"), "tasks.json");
		writeStore(file, [oldItem(ID_A, "Old item"), oldItem(ID_B, "Second old item")]);
		expect(Object.keys(rawItems(file)[0]!).sort().join(",")).toBe(OLD_STRICT_ITEM_KEYS);
		const before = { bytes: readFileSync(file), stat: statSync(file, { bigint: true }) };
		const state = new TasksState(file, clock);
		const store = state.read();
		state.read();
		expect(store.revision).toBe(7);
		expect(store.items).toHaveLength(2);
		expect(store.items[0]).toMatchObject({ id: ID_A, title: "Old item", ...DEFAULTS });
		const after = statSync(file, { bigint: true });
		expect(readFileSync(file).equals(before.bytes)).toBe(true);
		expect([after.ino, after.mtimeNs, after.size]).toEqual([before.stat.ino, before.stat.mtimeNs, before.stat.size]);
	});

	it("writes all nine optional keys on a new item and keeps the schema version at 1", () => {
		const file = join(temp("new"), "tasks.json");
		const state = new TasksState(file, clock);
		state.add({ title: "New item", due: "2026-12-05" });
		const raw = JSON.parse(readFileSync(file, "utf8")) as { version: number; items: Array<Record<string, unknown>> };
		expect(raw.version).toBe(1);
		expect(TASK_OPTIONAL_KEYS).toHaveLength(9);
		for (const key of TASK_OPTIONAL_KEYS) expect(Object.hasOwn(raw.items[0]!, key)).toBe(true);
		expect(Object.keys(raw.items[0]!)).toHaveLength(27);
		expect(raw.items[0]).toMatchObject({ ...DEFAULTS, dueAuthority: "human" });
	});

	it("validates an optional key when it is present", () => {
		const bad: Array<Record<string, unknown>> = [
			{ dueAuthority: "robot" },
			{ snoozedUntil: "tomorrow" },
			{ chasedAt: 5 },
			{ chaseCount: -1 },
			{ chaseCount: 1.5 },
			{ manualPriority: 10_001 },
			{ pinExpiresAt: "not a time" },
			{ importance: "I5" },
			{ editedAt: "" },
			{ captureKind: "guess" },
		];
		for (const extra of bad) {
			const file = join(temp("bad-optional"), "tasks.json");
			writeStore(file, [oldItem(ID_A, "Item", extra)]);
			expect(() => new TasksState(file).read(), JSON.stringify(extra)).toThrow("unreadable");
		}
		const file = join(temp("good-optional"), "tasks.json");
		writeStore(file, [
			oldItem(ID_A, "Item", {
				due: "2026-12-05",
				dueAuthority: "candidate",
				snoozedUntil: "2026-12-03",
				chasedAt: "2026-12-01",
				chaseCount: 2,
				manualPriority: 3,
				pinExpiresAt: "2026-12-08T09:00:00.000Z",
				importance: "I2",
				editedAt: "2026-12-01T09:00:00.000Z",
				captureKind: "summary",
			}),
		]);
		expect(new TasksState(file).read().items[0]).toMatchObject({ chaseCount: 2, importance: "I2" });
	});

	it("keeps the top level strict", () => {
		const dir = temp("top");
		const extraTop = join(dir, "extra.json");
		writeFileSync(extraTop, JSON.stringify({ version: 1, revision: 1, items: [], future: true }));
		expect(() => new TasksState(extraTop).read()).toThrow("unreadable");
		const version2 = join(dir, "v2.json");
		writeFileSync(version2, JSON.stringify({ version: 2, revision: 1, items: [] }));
		expect(() => new TasksState(version2).read()).toThrow("unreadable");
		const missingRequired = join(dir, "missing.json");
		const { waitingOn: _waitingOn, ...seventeen } = oldItem(ID_A, "Item");
		writeStore(missingRequired, [seventeen]);
		expect(() => new TasksState(missingRequired).read()).toThrow("unreadable");
	});

	it("still upgrades a 13-key legacy item to a plain task", () => {
		const file = join(temp("legacy"), "tasks.json");
		const { kind: _k, waitingOn: _w, link: _l, resolvedAt: _r, resolution: _n, ...legacy } = oldItem(ID_A, "Legacy");
		expect(Object.keys(legacy).sort().join(",")).toBe(LEGACY_13_KEYS);
		writeFileSync(file, `${JSON.stringify({ version: 1, items: [legacy] })}\n`, { mode: 0o600 });
		const state = new TasksState(file, clock);
		expect(state.read()).toMatchObject({ revision: 0 });
		expect(state.read().items[0]).toMatchObject({
			kind: "task",
			waitingOn: null,
			link: null,
			resolvedAt: null,
			resolution: null,
			...DEFAULTS,
		});
		expect(rawItems(file)[0]).toEqual(legacy);
		state.applyOutcome(ID_A, "done");
		expect(Object.keys(rawItems(file)[0]!)).toHaveLength(27);
	});

	it("refuses an oversized unknown key, a 17th unknown key and a value that is not primitive", () => {
		const read = (extra: Record<string, unknown>) => {
			const file = join(temp("unknown"), "tasks.json");
			writeStore(file, [oldItem(ID_A, "Item", extra)]);
			return new TasksState(file).read().items[0] as unknown as Record<string, unknown>;
		};
		const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`future${i}`, i]));
		expect(read(many(16)).future15).toBe(15);
		expect(() => read(many(17))).toThrow("unreadable");
		// `"note":"…"` is 7 bytes of key and colon plus the quoted value.
		expect(read({ note: "x".repeat(246) }).note).toHaveLength(246);
		expect(() => read({ note: "x".repeat(247) })).toThrow("unreadable");
		expect(() => read({ [`k${"y".repeat(260)}`]: 1 })).toThrow("unreadable");
		expect(() => read({ nested: { a: 1 } })).toThrow("unreadable");
		expect(() => read({ list: [1] })).toThrow("unreadable");
		expect(read({ flag: true, nothing: null, count: 2.5 })).toMatchObject({ flag: true, nothing: null, count: 2.5 });
	});

	it("keeps an unknown primitive key through edit, outcome, close-out, resolve, ingest and a snapshot install", () => {
		const file = join(temp("survive"), "tasks.json");
		const fingerprint = "f".repeat(64);
		writeStore(file, [
			oldItem(ID_A, "First", { futureScore: 42, futureNote: "keep me" }),
			oldItem(ID_B, "Brief item", {
				futureFlag: true,
				fingerprint,
				source: { kind: "brief", path: "/b/27.md", line: 3, displayRef: "brief", briefDate: "2026-11-27" },
			}),
		]);
		const state = new TasksState(file, clock);
		const kept = (id: string) => rawItems(file).find((item) => item.id === id)!;

		state.edit(ID_A, { title: "First, edited", due: "2026-12-04" });
		expect(kept(ID_A)).toMatchObject({ title: "First, edited", futureScore: 42, futureNote: "keep me" });
		state.setPriority(ID_A, 5);
		state.applyOutcome(ID_A, "carried");
		expect(kept(ID_A)).toMatchObject({ outcome: "carried", futureScore: 42, futureNote: "keep me" });
		state.closeout([{ id: ID_A, outcome: "delegated", owner: "Seyi" }]);
		expect(kept(ID_A)).toMatchObject({ status: "waiting", futureScore: 42 });
		state.resolve(ID_A, "Closed");
		expect(kept(ID_A)).toMatchObject({
			status: "done",
			resolution: "Closed",
			futureScore: 42,
			futureNote: "keep me",
		});

		state.ingest(
			[{ title: "Brief item", status: "todo", owner: null, due: null, line: 4, fingerprint, displayRef: "brief" }],
			{ kind: "brief", path: "/b/28.md", displayRef: "brief", briefDate: "2026-11-28" },
		);
		expect(kept(ID_B)).toMatchObject({ futureFlag: true });
		expect((kept(ID_B).source as { path: string }).path).toBe("/b/28.md");
		state.reorder([ID_B, ID_A]);
		expect(kept(ID_A)).toMatchObject({ futureScore: 42 });

		const other = new TasksState(join(temp("install"), "tasks.json"), clock);
		other.installSnapshot(state.read());
		expect(rawItems(other.file).find((item) => item.id === ID_A)).toMatchObject({
			futureScore: 42,
			futureNote: "keep me",
		});
		expect(rawItems(other.file).find((item) => item.id === ID_B)).toMatchObject({ futureFlag: true });
	});

	it("keeps an unknown primitive key on a round trip through the HTTP service and a sync", async () => {
		const root = temp("http");
		const remoteFile = join(root, "remote.json");
		const localFile = join(root, "local.json");
		const tokenFile = join(root, "token");
		writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
		writeStore(remoteFile, [oldItem(ID_A, "Hosted", { futureScore: 42 })], 3);
		const server = await startTasksHttpServer({ file: remoteFile, token, host: "127.0.0.1", port: 0 });
		servers.push(server);
		const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "if-match": '"3"' };

		const listed = await fetch(`${server.url}/v1/tasks?includeDone=1`, { headers });
		const listedBody = (await listed.json()) as { items: Array<Record<string, unknown>> };
		expect(listedBody.items[0]).toMatchObject({ futureScore: 42, chaseCount: 0 });

		const edited = await fetch(`${server.url}/v1/tasks/edit`, {
			method: "POST",
			headers,
			body: JSON.stringify({ id: ID_A, set: { owner: "Ada" } }),
		});
		expect(edited.status).toBe(200);
		expect(((await edited.json()) as { item: Record<string, unknown> }).item).toMatchObject({
			owner: "Ada",
			futureScore: 42,
		});
		expect(rawItems(remoteFile)[0]).toMatchObject({ owner: "Ada", futureScore: 42 });

		await syncTasks({ tasksFile: localFile, config: { endpoint: server.url, tokenFile } });
		expect(rawItems(localFile)[0]).toMatchObject({ owner: "Ada", futureScore: 42 });
		expect(new TasksState(localFile).read()).toEqual(new TasksState(remoteFile).read());
	});
});

describe("downgrade for a rollback to the strict reader", () => {
	/** The same change as the `jq` command in tasks-service/README.md. */
	const downgrade = <T extends { items: Array<Record<string, unknown>> }>(document: T) => ({
		...document,
		items: document.items.map((item) =>
			Object.fromEntries(Object.entries(item).filter(([key]) => !TASK_OPTIONAL_KEYS.includes(key))),
		),
	});
	/** The item key check of the old strict reader. */
	const oldReaderAccepts = (document: { items: Array<Record<string, unknown>> }): boolean =>
		document.items.every((item) => Object.keys(item).sort().join(",") === OLD_STRICT_ITEM_KEYS);

	it("removes the nine optional keys so that the old strict key list accepts every item", () => {
		const file = join(temp("downgrade"), "tasks.json");
		const state = new TasksState(file, clock);
		const plain = state.add({ title: "Plain" });
		const rich = state.addFollowup({ title: "Rich", owner: "Ada", due: "2026-12-05", waitingOn: "reply" });
		state.edit(rich.id, {
			title: "Rich, edited",
			importance: "I1",
			snoozedUntil: "2026-12-03",
			manualPriority: 1,
			pinExpiresAt: "2026-12-08T09:00:00.000Z",
			chased: "2026-12-01",
		});
		state.applyOutcome(plain.id, "dropped");
		const document = JSON.parse(readFileSync(file, "utf8")) as {
			version: number;
			revision: number;
			items: Array<Record<string, unknown>>;
		};
		expect(oldReaderAccepts(document)).toBe(false);
		const downgraded = downgrade(document);
		expect(oldReaderAccepts(downgraded)).toBe(true);
		expect(downgraded.items).toHaveLength(2);
		expect(downgraded.revision).toBe(document.revision);
		// The current reader accepts the downgraded file too, and the 18 fields are unchanged.
		const downgradedFile = join(temp("downgraded"), "tasks.json");
		writeFileSync(downgradedFile, `${JSON.stringify(downgraded)}\n`, { mode: 0o600 });
		const reread = new TasksState(downgradedFile).read();
		expect(reread.items.map((item) => [item.id, item.title, item.status, item.due, item.owner])).toEqual(
			state.read().items.map((item) => [item.id, item.title, item.status, item.due, item.owner]),
		);
	});
});
