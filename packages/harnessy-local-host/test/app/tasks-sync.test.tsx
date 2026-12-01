/**
 * The Tasks screen's sync chip, owner words, due-date choices and the edit
 * form of a stored row. The session client is a fake; no portal runs here.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Task, TaskSync } from "../../src/portal/app/lib/api-types.ts";
import { DataProvider, DataStore } from "../../src/portal/app/lib/data.tsx";
import type { ApiResult, SessionClient } from "../../src/portal/app/lib/session.ts";
import { dueChoices, lagosToday, ownerText, syncStatus, TasksScreen } from "../../src/portal/app/screens/Tasks.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;

beforeEach(() => {
	container = document.createElement("div");
	document.body.replaceChildren(container);
});

afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
});

const waitFor = async (check: () => void): Promise<void> => {
	const deadline = Date.now() + 5_000;
	for (;;) {
		try {
			check();
			return;
		} catch (error) {
			if (Date.now() > deadline) throw error;
		}
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 20));
		});
	}
};

const source = (kind: Task["source"]["kind"], displayRef: string) => ({
	kind,
	path: `${kind}.md`,
	line: 1,
	revision: "2026-11-27T08:00:00.000Z",
	displayRef,
});

const task = (fields: Partial<Task> & Pick<Task, "id" | "title">): Task => ({
	status: "todo",
	owner: null,
	due: null,
	project: null,
	mine: true,
	raw: false,
	sourceChanged: false,
	previousTitle: null,
	priority: 100,
	group: "primary",
	outcome: null,
	carriedFrom: null,
	kind: "task",
	waitingOn: null,
	link: null,
	resolvedAt: null,
	resolution: null,
	fingerprint: null,
	inStore: true,
	source: source("native", "native"),
	...fields,
});

const SYNCED: TaskSync = {
	configured: true,
	lastSyncedAt: "2026-11-27T07:58:00.000Z",
	pending: 0,
	rejected: 0,
	heldBack: null,
	safetyCopies: null,
	lastError: null,
	revision: 4,
};
const NOW = Date.parse("2026-11-27T08:00:00.000Z");
const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

const envelope = (tasks: Task[], sync?: TaskSync) => ({
	generatedAt: "2026-11-27T08:00:00Z",
	tiles: {
		tasks: {
			state: "ok",
			readAt: "2026-11-27T08:00:00Z",
			data: { tasks, sources: [], omitted: 0, projectsTruncated: false, ...(sync === undefined ? {} : { sync }) },
		},
	},
});

/** A fake portal: `handle` changes the list as the server would, or refuses. */
const portal = (
	tasks: Task[],
	sync: TaskSync | undefined,
	handle: (
		payload: Record<string, unknown>,
		state: { tasks: Task[]; sync: TaskSync | undefined },
	) => ApiResult | undefined = () => undefined,
) => {
	const state = { tasks, sync };
	const calls: Record<string, unknown>[] = [];
	const client = {
		get: async (path: string): Promise<ApiResult> =>
			path === "/v1/tasks"
				? { kind: "ok", body: envelope(state.tasks, state.sync) }
				: { kind: "error", message: path },
		taskAction: async (payload: Record<string, unknown>): Promise<ApiResult> => {
			calls.push(payload);
			return handle(payload, state) ?? { kind: "ok", body: { mode: "remote" } };
		},
	} as unknown as SessionClient;
	return { client, calls, state };
};

const render = async (client: SessionClient | undefined, data?: SessionClient) => {
	const store = new DataStore((client ?? data)!);
	await act(async () => {
		root = createRoot(container);
		root.render(
			<DataProvider store={store}>
				<TasksScreen rest={[]} client={client} />
			</DataProvider>,
		);
	});
};

const button = (text: string) => [...container.querySelectorAll("button")].find((entry) => entry.textContent === text)!;
const field = (label: string) =>
	[...container.querySelectorAll("label")]
		.find((entry) => entry.textContent?.startsWith(label))!
		.querySelector("input")!;
const type = async (input: HTMLInputElement, value: string) => {
	await act(async () => {
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
		setter.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
};
const click = async (element: HTMLElement) => {
	await act(async () => {
		element.click();
	});
};
const chip = () => container.querySelector(".task-sync")?.textContent ?? "";

it("puts the sync state into one dot and a few words", () => {
	expect(syncStatus(SYNCED, NOW)).toEqual({ tone: "ok", label: "Synced 2 min ago" });
	expect(syncStatus({ ...SYNCED, pending: 3 }, NOW)).toEqual({ tone: "attention", label: "3 waiting to sync" });
	expect(syncStatus({ ...SYNCED, configured: false, lastSyncedAt: null }, NOW)).toEqual({
		tone: "idle",
		label: "Not syncing (local only)",
	});
	expect(syncStatus({ ...SYNCED, lastSyncedAt: null }, NOW)).toEqual({ tone: "idle", label: "Not synced yet" });
	// Changes that wait for a newer task service are counted apart from changes that a sync sends.
	const heldBack = { count: 2, missing: ["edit"] };
	expect(syncStatus({ ...SYNCED, pending: 2, heldBack }, NOW)).toEqual({
		tone: "attention",
		label: "2 changes wait for a service update",
	});
	expect(syncStatus({ ...SYNCED, pending: 1, heldBack: { ...heldBack, count: 1 } }, NOW).label).toBe(
		"1 change waits for a service update",
	);
	expect(syncStatus({ ...SYNCED, pending: 5, heldBack }, NOW).label).toBe(
		"2 changes wait for a service update. 3 waiting to sync",
	);
	expect(
		syncStatus({ ...SYNCED, lastError: { code: "missing_token", at: "2026-11-27T07:59:00.000Z" } }, NOW).label,
	).toBe("Sync failed: token missing");
	const failed = { code: "unreachable", at: "2026-11-27T07:59:00.000Z" };
	expect(syncStatus({ ...SYNCED, pending: 2, lastError: failed }, NOW)).toEqual({
		tone: "danger",
		label: "Sync failed: the task service did not answer. 2 waiting to sync",
	});
	expect(syncStatus({ ...SYNCED, lastError: { ...failed, code: "service_too_old" } }, NOW).label).toBe(
		"Sync failed: the task service is too old",
	);
	expect(syncStatus({ ...SYNCED, lastError: { ...failed, code: "something_new" } }, NOW).label).toBe(
		"Sync failed: the task service reported an error",
	);
});

it("names the owner: me for my own items, unknown for other sources, else the name", () => {
	expect(ownerText(task({ id: ID(1), title: "a" }))).toBe("me");
	expect(ownerText(task({ id: ID(1), title: "a", source: source("brief", "brief 27 Nov") }))).toBe("me");
	expect(ownerText(task({ id: ID(1), title: "a", source: source("meeting", "meeting 26 Nov") }))).toBe("unknown");
	expect(ownerText(task({ id: ID(1), title: "a", source: source("reminders", "reminders.md") }))).toBe("unknown");
	expect(ownerText(task({ id: ID(1), title: "a", owner: "Ada", source: source("meeting", "m") }))).toBe("Ada");
});

it("offers quick due dates as Lagos days", () => {
	// 2026-11-27 is a Friday: Friday means the next one, and Next week starts on Monday.
	expect(dueChoices("2026-11-27")).toEqual([
		{ label: "Today", day: "2026-11-27" },
		{ label: "Tomorrow", day: "2026-11-28" },
		{ label: "Friday", day: "2026-12-04" },
		{ label: "Next week", day: "2026-11-30" },
	]);
	// A Wednesday at the end of a year.
	expect(dueChoices("2026-12-30").map((choice) => choice.day)).toEqual([
		"2026-12-30",
		"2026-12-31",
		"2027-01-01",
		"2027-01-04",
	]);
	// A Monday: Next week is seven days on.
	expect(dueChoices("2026-11-30")[3]).toEqual({ label: "Next week", day: "2026-12-07" });
	// Just after midnight in Lagos is the next Lagos day, though it is still the day before in UTC.
	expect(lagosToday(new Date("2026-11-27T23:30:00.000Z"))).toBe("2026-11-28");
});

it("shows the sync chip, runs a sync and then shows the new state", async () => {
	const { client, calls } = portal(
		[task({ id: ID(1), title: "Queued work" })],
		{ ...SYNCED, pending: 3, rejected: 2 },
		(payload, state) => {
			if (payload.action === "sync") state.sync = { ...SYNCED, lastSyncedAt: new Date().toISOString(), rejected: 2 };
			return undefined;
		},
	);
	await render(client);
	await waitFor(() => expect(chip()).toContain("3 waiting to sync"));
	expect(chip()).toContain("2 rejected");
	// The rejected count says how to read the entries, before and after a sync.
	const hint = () => container.querySelector(".task-sync code")?.textContent;
	expect(hint()).toBe("harnessy jarvis tasks rejected list");
	expect(container.querySelector(".task-sync .status-attention")).not.toBeNull();
	await click(button("Sync now"));
	await waitFor(() => expect(calls).toEqual([{ action: "sync" }]));
	await waitFor(() => expect(chip()).toMatch(/Synced \d+ s ago/u));
	expect(chip()).not.toContain("waiting to sync");
	expect(chip()).toContain("2 rejected");
	expect(hint()).toBe("harnessy jarvis tasks rejected list");
});

it("shows a failed sync beside the chip and keeps the state", async () => {
	const { client } = portal([task({ id: ID(1), title: "Queued work" })], { ...SYNCED, pending: 1 }, () => ({
		kind: "error",
		message: "The task service did not answer. Queued changes are kept; try again later.",
	}));
	await render(client);
	await waitFor(() => expect(chip()).toContain("1 waiting to sync"));
	await click(button("Sync now"));
	await waitFor(() =>
		expect(container.querySelector('.screen-header [role="alert"]')?.textContent).toContain("did not answer"),
	);
	expect(chip()).toContain("1 waiting to sync");
});

it("says local only without a Sync now control, and shows no chip without a task store", async () => {
	const local = portal([task({ id: ID(1), title: "Local work" })], {
		...SYNCED,
		configured: false,
		lastSyncedAt: null,
	});
	await render(local.client);
	await waitFor(() => expect(chip()).toBe("Not syncing (local only)"));
	expect(button("Sync now")).toBeUndefined();
	await act(async () => root?.unmount());
	const bare = portal([task({ id: ID(1), title: "Derived work", inStore: false })], undefined);
	await render(bare.client);
	await waitFor(() => expect(container.textContent).toContain("Derived work"));
	expect(container.querySelector(".task-sync")).toBeNull();
	// A row that is not stored has no edit form.
	await click(button("Derived work"));
	expect(button("Save changes")).toBeUndefined();
	// A reader with no session sees the state and no control.
	await act(async () => root?.unmount());
	const reader = portal([task({ id: ID(1), title: "Read only" })], SYNCED);
	await render(undefined, reader.client);
	await waitFor(() => expect(chip()).toContain("Synced"));
	expect(button("Sync now")).toBeUndefined();
});

it("edits title, owner and waiting-on of a stored row and shows the saved state", async () => {
	const { client, calls } = portal(
		[task({ id: ID(1), title: "Old title", source: source("meeting", "meeting 26 Nov") })],
		SYNCED,
		(payload, state) => {
			if (payload.action === "edit")
				state.tasks = state.tasks.map((entry) =>
					entry.id === payload.id ? { ...entry, ...(payload.set as Partial<Task>) } : entry,
				);
			return undefined;
		},
	);
	await render(client);
	await waitFor(() => expect(container.textContent).toContain("Old title"));
	expect(container.querySelector("tbody tr td:nth-child(3)")?.textContent).toBe("unknown");
	await click(button("Old title"));
	expect(button("Save changes").disabled).toBe(true);
	await type(field("Title"), "  New title ");
	await type(field("Owner"), "Ada");
	await type(field("Waiting on"), "her reply");
	await click(button("Save changes"));
	await waitFor(() =>
		expect(calls).toEqual([
			{ action: "edit", id: ID(1), set: { title: "New title", owner: "Ada", waitingOn: "her reply" } },
		]),
	);
	// The row and the form show the saved values without a reload, and the detail stays open.
	await waitFor(() => expect(container.querySelector("tbody tr td:nth-child(3)")?.textContent).toBe("Ada"));
	expect(button("New title")).toBeDefined();
	expect(field("Title").value).toBe("New title");
	expect(field("Owner").value).toBe("Ada");
	expect(button("Save changes").disabled).toBe(true);
	// An emptied owner is sent as null, and only the changed field is sent.
	await type(field("Owner"), "");
	await click(button("Save changes"));
	await waitFor(() => expect(calls[1]).toEqual({ action: "edit", id: ID(1), set: { owner: null } }));
	await waitFor(() => expect(container.querySelector("tbody tr td:nth-child(3)")?.textContent).toBe("unknown"));
});

it("sets and clears the due date with the quick choices and the date picker", async () => {
	const { client, calls } = portal([task({ id: ID(1), title: "Dated" })], SYNCED, (payload, state) => {
		if (payload.action === "edit")
			state.tasks = state.tasks.map((entry) => ({ ...entry, ...(payload.set as Partial<Task>) }));
		return undefined;
	});
	await render(client);
	await waitFor(() => expect(container.textContent).toContain("Dated"));
	await click(button("Dated"));
	const [today, tomorrow, friday, nextWeek] = dueChoices(lagosToday()).map((choice) => choice.day);
	expect(container.textContent).toContain("Due date: none");
	expect(button("Clear").disabled).toBe(true);
	await click(button("Tomorrow"));
	await waitFor(() => expect(calls).toEqual([{ action: "edit", id: ID(1), set: { due: tomorrow } }]));
	// The chosen day is saved and shown; its button has nothing left to do.
	await waitFor(() => expect(button("Tomorrow").disabled).toBe(true));
	expect(container.textContent).not.toContain("Due date: none");
	for (const [label, day] of [
		["Today", today],
		["Friday", friday],
		["Next week", nextWeek],
	] as const) {
		await click(button(label));
		await waitFor(() => expect(calls.at(-1)).toEqual({ action: "edit", id: ID(1), set: { due: day } }));
		await waitFor(() => expect(button(label).disabled).toBe(true));
	}
	expect(button("Set date").disabled).toBe(true);
	await type(field("Another date"), "2027-01-15");
	await click(button("Set date"));
	await waitFor(() => expect(calls.at(-1)).toEqual({ action: "edit", id: ID(1), set: { due: "2027-01-15" } }));
	await waitFor(() => expect(container.textContent).toContain("Due date: Fri 15 Jan"));
	await click(button("Clear"));
	await waitFor(() => expect(calls.at(-1)).toEqual({ action: "edit", id: ID(1), set: { due: null } }));
	await waitFor(() => expect(container.textContent).toContain("Due date: none"));
});

it("shows a refused edit beside the row, keeps what was typed and leaves the row unchanged", async () => {
	const { client, calls } = portal([task({ id: ID(1), title: "Stay", owner: "Seyi" })], SYNCED, (payload) =>
		payload.action === "edit"
			? { kind: "error", message: "The task service is too old for this change." }
			: undefined,
	);
	await render(client);
	await waitFor(() => expect(container.textContent).toContain("Stay"));
	await click(button("Stay"));
	await type(field("Title"), "Changed");
	await click(button("Save changes"));
	await waitFor(() => expect(calls).toHaveLength(1));
	await waitFor(() =>
		expect(container.querySelector('.task-detail [role="alert"]')?.textContent).toContain("too old"),
	);
	// One message, beside the row. The row still shows the stored values; the form keeps the entry.
	expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
	expect(button("Stay")).toBeDefined();
	expect(container.querySelector("tbody tr td:nth-child(3)")?.textContent).toBe("Seyi");
	expect(field("Title").value).toBe("Changed");
});

it("shows a refused check-off under the header when no detail is open", async () => {
	const { client } = portal([task({ id: ID(1), title: "Stay open" })], SYNCED, () => ({
		kind: "error",
		message: "That task is no longer in the list. Refresh and try again.",
	}));
	await render(client);
	await waitFor(() => expect(container.textContent).toContain("Stay open"));
	await click(container.querySelector<HTMLButtonElement>('button[aria-label="Mark Stay open done"]')!);
	await waitFor(() =>
		expect(container.querySelector('.screen-header [role="alert"]')?.textContent).toContain("no longer in the list"),
	);
	expect(container.querySelector(".status")?.textContent).toBeDefined();
	expect(container.querySelector("tbody tr td:nth-child(5)")?.textContent).toBe("todo");
});

it("keeps the detail open when the first action on a derived row gives it a store id", async () => {
	const derived = "a".repeat(64);
	const { client } = portal(
		[task({ id: derived, title: "From the brief", inStore: false, source: source("brief", "brief 27 Nov") })],
		SYNCED,
		(_payload, state) => {
			state.tasks = state.tasks.map((entry) => ({
				...entry,
				id: ID(7),
				inStore: true,
				outcome: "carried" as const,
			}));
			return { kind: "ok", body: { mode: "remote", item: { id: ID(7) } } };
		},
	);
	await render(client);
	await waitFor(() => expect(container.textContent).toContain("From the brief"));
	await click(button("From the brief"));
	await click(button("Carry"));
	// The stored row has a new id; its detail, now with the edit form, is still open.
	await waitFor(() => expect(button("Save changes")).toBeDefined());
	expect(container.querySelector(".task-detail")).not.toBeNull();
});

it("lets a closed stored item change its title only", async () => {
	const { client, calls } = portal([task({ id: ID(1), title: "Finished", status: "done", outcome: "done" })], SYNCED);
	const store = new DataStore(client);
	await act(async () => {
		root = createRoot(container);
		root.render(
			<DataProvider store={store}>
				<TasksScreen rest={["done"]} client={client} />
			</DataProvider>,
		);
	});
	await waitFor(() => expect(container.textContent).toContain("Finished"));
	await click(button("Finished"));
	expect([...container.querySelectorAll("label")].some((label) => label.textContent?.startsWith("Owner"))).toBe(false);
	expect(button("Tomorrow")).toBeUndefined();
	await type(field("Title"), "Finished well");
	await click(button("Save changes"));
	await waitFor(() => expect(calls).toEqual([{ action: "edit", id: ID(1), set: { title: "Finished well" } }]));
});

it("saves what is typed together with a due-date choice, and keeps the fields when the save is refused", async () => {
	let refuse = true;
	const { client, calls } = portal([task({ id: ID(1), title: "Draft" })], SYNCED, (payload, state) => {
		if (refuse) return { kind: "error", message: "The task service did not answer." };
		state.tasks = state.tasks.map((entry) => ({ ...entry, ...(payload.set as Partial<Task>) }));
		return undefined;
	});
	await render(client);
	await waitFor(() => expect(container.textContent).toContain("Draft"));
	await click(button("Draft"));
	await type(field("Title"), "Draft, half typed");
	await type(field("Waiting on"), "Ada");
	const tomorrow = dueChoices(lagosToday())[1]!.day;
	await click(button("Tomorrow"));
	// The due date and the typed text go in one edit.
	const expected = { action: "edit", id: ID(1), set: { title: "Draft, half typed", waitingOn: "Ada", due: tomorrow } };
	await waitFor(() => expect(calls).toEqual([expected]));
	await waitFor(() => expect(container.querySelector('.task-detail [role="alert"]')).not.toBeNull());
	// A refused save keeps what was typed.
	expect(field("Title").value).toBe("Draft, half typed");
	expect(field("Waiting on").value).toBe("Ada");
	refuse = false;
	await click(button("Tomorrow"));
	await waitFor(() => expect(calls).toEqual([expected, expected]));
	await waitFor(() => expect(button("Draft, half typed")).toBeDefined());
	expect(field("Title").value).toBe("Draft, half typed");
	expect(field("Waiting on").value).toBe("Ada");
	expect(button("Tomorrow").disabled).toBe(true);
	// With nothing typed, a due-date choice sends the date only, and a typed date is kept in its field.
	await type(field("Another date"), "2027-01-15");
	await click(button("Today"));
	await waitFor(() =>
		expect(calls.at(-1)).toEqual({ action: "edit", id: ID(1), set: { due: dueChoices(lagosToday())[0]!.day } }),
	);
	await waitFor(() => expect(button("Today").disabled).toBe(true));
	expect(field("Another date").value).toBe("2027-01-15");
});

it("keeps a failed add in the form and sends it again with the same id", async () => {
	let refuse = true;
	const { client, calls } = portal([task({ id: ID(1), title: "Here" })], SYNCED, (payload, state) => {
		if (payload.action !== "add") return undefined;
		if (refuse) return { kind: "error", message: "The change may already be saved. Refresh before you try again." };
		state.tasks = [...state.tasks, task({ id: String(payload.id), title: String(payload.title) })];
		return undefined;
	});
	await render(client);
	await waitFor(() => expect(container.textContent).toContain("Here"));
	await click(button("Add task"));
	await type(field("Title"), "Buy milk");
	const submit = () =>
		act(async () => {
			container.querySelector<HTMLFormElement>(".task-add")!.requestSubmit();
		});
	await submit();
	await waitFor(() => expect(calls).toHaveLength(1));
	await waitFor(() =>
		expect(container.querySelector('.screen-header [role="alert"]')?.textContent).toContain("may already be saved"),
	);
	// The form is still open with the entry, and the second submission is the same item.
	expect(field("Title").value).toBe("Buy milk");
	await submit();
	await waitFor(() => expect(calls).toHaveLength(2));
	const id = calls[0]!.id as string;
	expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
	expect(calls[1]).toEqual(calls[0]);
	// A new title is a new entry with a new id.
	await type(field("Title"), "Buy bread");
	refuse = false;
	await submit();
	await waitFor(() => expect(calls).toHaveLength(3));
	expect(calls[2]).toMatchObject({ action: "add", title: "Buy bread" });
	expect(calls[2]!.id).not.toBe(id);
	// The confirmed add closes the form, and the next entry starts clean with another id.
	await waitFor(() => expect(button("Add task")).toBeDefined());
	await waitFor(() => expect(container.textContent).toContain("Buy bread"));
	await click(button("Add task"));
	expect(field("Title").value).toBe("");
	await type(field("Title"), "Buy eggs");
	await submit();
	await waitFor(() => expect(calls).toHaveLength(4));
	expect(new Set(calls.map((call) => call.id)).size).toBe(3);
});

it("says Saving while a write is in flight", async () => {
	let finish: (result: ApiResult) => void = () => undefined;
	const { client } = portal([task({ id: ID(1), title: "Slow one" })], SYNCED, () => ({
		kind: "ok",
		body: { mode: "remote" },
	}));
	(client as { taskAction: unknown }).taskAction = () =>
		new Promise<ApiResult>((resolve) => {
			finish = resolve;
		});
	await render(client);
	await waitFor(() => expect(chip()).toContain("Synced"));
	expect(chip()).not.toContain("Saving");
	await click(container.querySelector<HTMLButtonElement>('button[aria-label="Mark Slow one done"]')!);
	await waitFor(() => expect(container.querySelector(".task-sync output")?.textContent).toBe("Saving…"));
	expect(button("Sync now").disabled).toBe(true);
	await act(async () => finish({ kind: "ok", body: { mode: "remote" } }));
	await waitFor(() => expect(chip()).not.toContain("Saving"));
	expect(button("Sync now").disabled).toBe(false);
});

it("says that a local change was set aside while a recent safety copy exists", async () => {
	const { client } = portal([task({ id: ID(1), title: "Here" })], {
		...SYNCED,
		safetyCopies: { count: 1, newest: "2026-11-26T08:00:00.000Z" },
	});
	await render(client);
	await waitFor(() => expect(chip()).toContain("A local change was set aside"));
	expect(container.querySelector(".task-sync code")?.textContent).toBe("harnessy jarvis tasks list");
	expect(chip()).toContain("Synced");
});
