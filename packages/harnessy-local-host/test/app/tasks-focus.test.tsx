/**
 * The Focus tab of the Tasks screen. The fake portal keeps a real task store in
 * a temporary directory and builds the list and the focus view with the Core
 * functions that the portal uses, so each action is checked against the store
 * rules. No portal and no task service run here.
 */
import { join } from "node:path";
import { lagosCalendarDate, mergeTasks, type StoredTask, TaskRefused, TasksState } from "@harnessy/core/tasks";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import {
	realisticStoreWithDates,
	storedTask,
	storeOf,
	taskId,
} from "../../../harnessy-core/test/support/tasks-focus-fixture.ts";
import { DataProvider, DataStore } from "../../src/portal/app/lib/data.tsx";
import { type ScreenKeyHandler, ScreenKeysProvider } from "../../src/portal/app/lib/keys.tsx";
import type { ApiResult, SessionClient } from "../../src/portal/app/lib/session.ts";
import { dayAfter, nextMonday } from "../../src/portal/app/lib/task-days.ts";
import { TasksScreen } from "../../src/portal/app/screens/Tasks.tsx";
import {
	FOCUS_IMPORTANCE,
	FOCUS_KEYS,
	FOCUS_NEEDS_SHOWN,
	FOCUS_UNDO_MS,
	focusOwnerText,
} from "../../src/portal/app/screens/TasksFocus.tsx";
import { readTaskFocus } from "../../src/portal/sources.ts";
import { cleanupPortalFixtures, tempDir } from "../support/portal-fixture.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** 10:00 in Lagos on Tuesday 1 December 2026. */
const NOW = new Date("2026-12-01T09:00:00.000Z");
const TODAY = "2026-12-01";
const NAMES = "Julian Duru,Julian";

let root: Root | undefined;
let container: HTMLDivElement;
const keys: { current: ScreenKeyHandler | null } = { current: null };
const forwardKey = (event: KeyboardEvent) => keys.current?.(event);

beforeEach(() => {
	container = document.createElement("div");
	document.body.replaceChildren(container);
	window.addEventListener("keydown", forwardKey);
});

afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
	window.removeEventListener("keydown", forwardKey);
	vi.useRealTimers();
	cleanupPortalFixtures();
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

/**
 * A fake portal over a real store. `names` are the owner names (empty: none are set). `refuse`
 * returns the message of a write that the portal refuses. `derived` adds rows that exist only as
 * lines in Markdown files.
 */
const portal = (
	items: ReadonlyArray<StoredTask>,
	options: {
		readonly names?: string;
		readonly refuse?: (body: Record<string, unknown>) => string | undefined;
		readonly derived?: number;
		/** Each write waits for this before the portal answers. */
		readonly gate?: () => Promise<void>;
		/** Each read takes its answer when it starts, then waits for this before it returns it. */
		readonly readGate?: () => Promise<void>;
		/** The portal answers this write with 401: the session is over. */
		readonly signedOut?: (body: Record<string, unknown>) => boolean;
	} = {},
) => {
	const state = new TasksState(join(tempDir("focus-app"), "tasks.json"), () => NOW);
	state.installSnapshot(storeOf(items));
	const calls: Record<string, unknown>[] = [];
	/** Each write with the `keepalive` option that it was sent with. */
	const sent: Array<{ readonly body: Record<string, unknown>; readonly keepalive: boolean }> = [];
	const derived = Array.from({ length: options.derived ?? 0 }, (_, index) => ({
		id: `${index}`.padStart(64, "a"),
		title: `A line in a file ${index + 1}`,
		status: "todo" as const,
		owner: null,
		due: null,
		project: null,
		mine: true,
		raw: false,
		sourceChanged: false,
		previousTitle: null,
		priority: 100,
		group: "other" as const,
		outcome: null,
		carriedFrom: null,
		kind: "task" as const,
		waitingOn: null,
		link: null,
		resolvedAt: null,
		resolution: null,
		fingerprint: null,
		inStore: false,
		source: {
			kind: "reminders" as const,
			path: "reminders.md",
			line: index + 1,
			revision: NOW.toISOString(),
			displayRef: "reminders.md",
		},
	}));
	const envelope = () => {
		const store = state.read();
		const list = mergeTasks({
			derived: { tasks: derived, sources: [], omitted: 0, projectsTruncated: false },
			store,
			today: TODAY,
			now: NOW,
			ownerNames: ["Julian"],
		});
		const names = options.names ?? NAMES;
		const focus = readTaskFocus(
			store,
			NOW,
			undefined,
			names === "" ? {} : { HARNESSY_TASKS_OWNER_NAMES: names },
			list,
		);
		return {
			generatedAt: NOW.toISOString(),
			tiles: { tasks: { state: "ok", readAt: NOW.toISOString(), data: { ...list, focus } } },
		};
	};
	const client = {
		get: async (path: string): Promise<ApiResult> => {
			if (path !== "/v1/tasks") return { kind: "error", message: path };
			const body = envelope();
			await options.readGate?.();
			return { kind: "ok", body };
		},
		taskAction: async (
			body: Record<string, unknown>,
			sendOptions: { readonly keepalive?: boolean } = {},
		): Promise<ApiResult> => {
			calls.push(body);
			sent.push({ body, keepalive: sendOptions.keepalive === true });
			await options.gate?.();
			if (options.signedOut?.(body) === true) return { kind: "signed_out" };
			const refused = options.refuse?.(body);
			if (refused !== undefined) return { kind: "error", message: refused };
			const id = body.id as string;
			try {
				if (body.action === "complete") state.applyOutcome(id, "done", { date: TODAY });
				else if (body.action === "outcome")
					state.applyOutcome(id, body.outcome as "carried", {
						owner: (body.owner as string | undefined) ?? null,
						date: TODAY,
					});
				else if (body.action === "edit") state.edit(id, body.set as Record<string, unknown>);
				else if (body.action === "add") state.add({ title: body.title as string });
			} catch (error) {
				return { kind: "error", message: error instanceof TaskRefused ? error.code : "failed" };
			}
			return { kind: "ok", body: { mode: "local" } };
		},
	} as unknown as SessionClient;
	const item = (n: number) => state.read().items.find((entry) => entry.id === taskId(n))!;
	return { client, calls, sent, state, item };
};

let dataStore: DataStore;
const show = (client: SessionClient | undefined, rest: string[]) =>
	act(async () => {
		root!.render(
			<DataProvider store={dataStore}>
				<ScreenKeysProvider handler={keys}>
					<TasksScreen rest={rest} client={client} />
				</ScreenKeysProvider>
			</DataProvider>,
		);
	});
const render = async (client: SessionClient | undefined, rest: string[] = [], data?: SessionClient) => {
	dataStore = new DataStore((client ?? data)!);
	root = createRoot(container);
	await show(client, rest);
	await waitFor(() => expect(container.querySelector(".focus, .task-toolbar, .empty")).not.toBeNull());
};

const text = () => container.textContent ?? "";
const click = async (element: Element | null | undefined) => {
	expect(element).toBeTruthy();
	await act(async () => {
		(element as HTMLElement).click();
	});
};
const press = async (key: string, target: EventTarget = document.body) => {
	const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
	await act(async () => {
		target.dispatchEvent(event);
	});
	return event;
};
const type = async (input: HTMLInputElement, value: string) => {
	await act(async () => {
		const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
		setter.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
};
const rowOf = (title: string) =>
	[...container.querySelectorAll<HTMLElement>("[data-focus-row]")].find(
		(row) => row.querySelector(".focus-title")?.textContent === title,
	);
const inRow = (title: string, name: string) =>
	[...(rowOf(title)?.querySelectorAll<HTMLElement>("button, a") ?? [])].find(
		(entry) => entry.textContent?.trim() === name || entry.getAttribute("aria-label")?.startsWith(name) === true,
	);
const named = (name: string, within: ParentNode = container) =>
	[...within.querySelectorAll<HTMLElement>("button")].find((entry) => entry.textContent?.trim() === name);
const groups = () =>
	[...container.querySelectorAll(".focus-group")].map((group) => ({
		title: group.querySelector("h2")!.textContent,
		rows: [...group.querySelectorAll(".focus-title")].map((title) => title.textContent),
	}));
const cursorTitle = () => container.querySelector(".focus-cursor .focus-title")?.textContent;
const last = (calls: Record<string, unknown>[]) => calls[calls.length - 1];
const phoneLayout = (phone: boolean, wide = false) => {
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: (query: string) =>
			({
				matches: query.includes("max-width") ? phone : wide,
				addEventListener: () => undefined,
				removeEventListener: () => undefined,
			}) as unknown as MediaQueryList,
	});
	onTestFinished(() => {
		delete (window as { matchMedia?: unknown }).matchMedia;
	});
};

/** The realistic store with a captured date, a meeting link, a pin and a recorded chase. */
const richStore = (): StoredTask[] => {
	const patch: Readonly<Record<string, Partial<StoredTask>>> = {
		[taskId(13)]: { due: "2026-12-04", dueAuthority: "candidate", link: "https://fathom.video/calls/207093314" },
		[taskId(7)]: { chaseCount: 1, chasedAt: "2026-11-28" },
		[taskId(3)]: { manualPriority: 1, pinExpiresAt: "2026-12-06T09:00:00.000Z" },
	};
	return realisticStoreWithDates().items.map((item) => ({ ...item, ...patch[item.id] }));
};

const T = {
	overdue: "Finish the funding review and restate the January target",
	today: "Close the Compound Bridge commercial response",
	chase: "Dated roadmap and agent settings note",
	pinned: "Resolve the outstanding capital and ownership answers",
	unconfirmed: "Price incident support for Tjaart",
	spec: "Send the terminal specifications to Ugo",
	unknown: "Decide the content-management tool",
	fresh: "Quote for the Lagos rack",
};

it("opens on the Focus tab with the counts, the groups in order and what each row shows", async () => {
	const fake = portal(richStore(), { derived: 2 });
	await render(fake.client);
	expect(container.querySelector('.tabs a[aria-current="page"]')?.textContent).toBe("Focus");
	expect([...container.querySelectorAll(".tabs a")].map((tab) => tab.getAttribute("href"))).toEqual([
		"#/tasks/focus",
		"#/tasks/mine",
		"#/tasks/waiting",
		"#/tasks/followups",
		"#/tasks/overdue",
		"#/tasks/project",
		"#/tasks/done",
	]);
	expect([...container.querySelectorAll(".task-head .stat")].map((stat) => stat.textContent)).toEqual([
		"1Overdue",
		"1Due today",
		"1To chase",
		"6Open for me",
	]);
	expect(container.querySelector(".task-head .stat-value")?.className).toContain("tone-danger");
	expect(container.querySelectorAll(".task-head .stat")[3]!.getAttribute("title")).toBe("stored items, not snoozed");
	expect(groups().map((group) => group.title)).toEqual([
		"Overdue1",
		"Due today1",
		"Chase1Others are late",
		"Next up4",
		"Needs a date or an owner5",
		"New since yesterday1",
		"Waiting on others3",
		"Later0",
	]);
	// The page keeps the order of the focus view.
	expect(groups()[3]!.rows).toEqual([
		T.pinned,
		T.spec,
		T.unconfirmed,
		"Appoint the evaluation study lead, method and reviewer",
	]);
	expect(text()).not.toContain("Nothing needs you right now.");
	expect(text()).not.toContain("Owner names are not set");
	// A row: reason, owner, due date, age and source.
	const overdue = rowOf(T.overdue)!;
	expect(overdue.querySelector(".focus-reason")?.textContent).toBe("Overdue 3 days");
	expect(overdue.querySelector(".focus-chip-danger")?.textContent).toBe("Sat 28 Nov, late");
	expect(overdue.querySelector(".focus-age")?.textContent).toBe("3d");
	expect(overdue.querySelector(".focus-source")?.textContent).toBe("brief 2026-11-28");
	expect(overdue.querySelector(".focus-meta .focus-chip")?.textContent).toBe("me");
	expect(rowOf(T.chase)!.textContent).toContain("Seyi is 5 days late");
	expect(rowOf(T.chase)!.textContent).toContain("chased once, last Sat 28 Nov");
	expect(inRow(T.chase, "Chased")).toBeDefined();
	expect(inRow(T.overdue, "Chased")).toBeUndefined();
	expect(rowOf(T.unknown)!.querySelector(".focus-meta .focus-chip")?.textContent).toBe("unknown");
	expect(rowOf(T.unknown)!.textContent).toContain("no date");
	expect(rowOf(T.pinned)!.querySelector(".focus-title-line")?.textContent).toContain("pinned");
	expect(rowOf(T.fresh)!.querySelector(".focus-chip-ok")?.textContent).toBe("new");
	// A meeting item with a link opens it from the source chip, in a new tab.
	const source = rowOf(T.unconfirmed)!.querySelector<HTMLAnchorElement>("a.focus-source")!;
	expect(source.href).toBe("https://fathom.video/calls/207093314");
	expect(source.target).toBe("_blank");
	expect(source.rel).toBe("noopener noreferrer");
	expect(rowOf(T.spec)!.querySelector("a.focus-source")).toBeNull();
	// The rows that exist only in Markdown files are in no group; the footer counts them.
	expect(text()).not.toContain("A line in a file");
	const footer = [...container.querySelectorAll("a")].find(
		(link) => link.textContent === "2 of your items are in other sources",
	)!;
	expect(footer.getAttribute("href")).toBe("#/tasks/mine/other");
	// Each group has a heading, and each row control has a name.
	expect(container.querySelectorAll(".focus-group h2")).toHaveLength(8);
	for (const button of container.querySelectorAll(".focus button"))
		expect((button.getAttribute("aria-label") ?? button.textContent ?? "").trim()).not.toBe("");
	expect(container.querySelector("table")).toBeNull();
});

it("says so in each empty group, and shows one calm line when nothing is urgent", async () => {
	// One chase row: the two empty urgent groups say that they are empty.
	const chaseOnly = portal([storedTask(1, { kind: "followup", status: "waiting", owner: "Seyi", due: "2026-11-26" })]);
	await render(chaseOnly.client);
	expect(groups().map((group) => group.title)).toEqual([
		"Overdue0",
		"Due today0",
		"Chase1Others are late",
		"Next up0",
		"Needs a date or an owner0",
		"Waiting on others0",
		"Later0",
	]);
	const empty = () => [...container.querySelectorAll(".focus-empty")].map((entry) => entry.textContent);
	expect(empty()).toEqual([
		"Nothing overdue.",
		"Nothing due today.",
		"No open tasks of yours.",
		"Every item has a date and an owner.",
	]);
	await act(async () => root?.unmount());

	// Only an overdue row: the chase group says that nobody is late.
	container = document.createElement("div");
	document.body.replaceChildren(container);
	await render(portal([storedTask(1, { due: "2026-11-30" })]).client);
	expect(empty()).toEqual([
		"Nothing due today.",
		"Nobody is late.",
		"No open tasks of yours.",
		"Every item has a date and an owner.",
	]);
	await act(async () => root?.unmount());

	// Nothing urgent: one calm line stands in for the three groups, above Next up.
	container = document.createElement("div");
	document.body.replaceChildren(container);
	await render(portal([storedTask(1, { due: "2026-12-09" })]).client);
	expect(container.querySelector(".focus-calm")?.textContent).toBe("Nothing needs you right now.");
	expect(groups().map((group) => group.title)).toEqual([
		"Next up1",
		"Needs a date or an owner0",
		"Waiting on others0",
		"Later0",
	]);
	expect(
		container.querySelector(".focus-calm")!.compareDocumentPosition(container.querySelector(".focus-group")!),
	).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
	expect(text()).not.toContain("in other sources");
});

it("shows ten rows that need a date or an owner until Show all", async () => {
	const items = Array.from({ length: FOCUS_NEEDS_SHOWN + 3 }, (_, index) =>
		storedTask(index + 1, { sourceKind: "meeting", kind: "followup" }),
	);
	await render(portal(items).client);
	const needs = () => groups().find((group) => group.title?.startsWith("Needs"))!;
	expect(needs().title).toBe("Needs a date or an owner13");
	expect(needs().rows).toHaveLength(FOCUS_NEEDS_SHOWN);
	await click(named("Show all 13"));
	expect(needs().rows).toHaveLength(13);
	expect(named("Show all 13")).toBeUndefined();
});

it("keeps Waiting on others and Later closed until they are opened", async () => {
	const fake = portal([
		...richStore(),
		...Array.from({ length: 8 }, (_, index) => storedTask(30 + index, { due: `2026-12-1${index}` })),
	]);
	await render(fake.client);
	const group = (title: string) => groups().find((entry) => entry.title?.startsWith(title))!;
	expect(group("Waiting on others").title).toBe("Waiting on others3");
	expect(group("Waiting on others").rows).toEqual([]);
	expect(group("Later").rows).toEqual([]);
	const toggle = (title: string) =>
		[...container.querySelectorAll<HTMLElement>(".focus-group-toggle")].find((entry) =>
			entry.textContent?.startsWith(title),
		)!;
	expect(toggle("Waiting on others").getAttribute("aria-expanded")).toBe("false");
	// On a wide page the other groups have a plain heading.
	expect(container.querySelectorAll(".focus-group-toggle")).toHaveLength(2);
	await click(toggle("Waiting on others"));
	expect(toggle("Waiting on others").getAttribute("aria-expanded")).toBe("true");
	expect(group("Waiting on others").rows).toHaveLength(3);
	expect(rowOf("Machine-parts company profile")!.textContent).toContain("Waiting on Ugo, no date yet");
	expect(rowOf("Machine-parts company profile")!.querySelector(".focus-meta .focus-chip")?.textContent).toBe("Ugo");
	await click(toggle("Later"));
	expect(group("Later").rows.length).toBeGreaterThan(0);
	await click(toggle("Waiting on others"));
	expect(group("Waiting on others").rows).toEqual([]);
});

it("shows one notice when the owner names are not set", async () => {
	await render(portal(richStore(), { names: "" }).client);
	const notices = container.querySelectorAll(".banner-attention");
	expect(notices).toHaveLength(1);
	expect(notices[0]!.textContent).toBe(
		"Owner names are not set, so items may be sorted under the wrong person. Add ownerNames to the tasks sync configuration.",
	);
	expect(notices[0]!.querySelector("code")?.textContent).toBe("ownerNames");
	// The notice is the first thing in the tab.
	expect(container.querySelector(".focus")!.firstElementChild).toBe(notices[0]);
});

it("marks a captured date as unconfirmed, and one click confirms it", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	const chip = rowOf(T.unconfirmed)!.querySelector<HTMLButtonElement>("button.focus-chip-unconfirmed")!;
	expect(chip.textContent).toBe("Fri 4 Dec unconfirmed");
	expect(chip.getAttribute("aria-label")).toBe(`Fri 4 Dec unconfirmed. Confirm this date for ${T.unconfirmed}`);
	expect(rowOf(T.unconfirmed)!.textContent).toContain("date unconfirmed");
	await click(chip);
	expect(fake.calls).toEqual([{ action: "edit", id: taskId(13), set: { due: "2026-12-04", dueAuthority: "human" } }]);
	await waitFor(() => expect(rowOf(T.unconfirmed)!.querySelector(".focus-chip-unconfirmed")).toBeNull());
	expect(fake.item(13).dueAuthority).toBe("human");
	expect(rowOf(T.unconfirmed)!.querySelector(".focus-reason")?.textContent).toBe("Due in 3 days");
	// A date that is not a calendar day has no confirm control.
	await act(async () => root?.unmount());
	container = document.createElement("div");
	document.body.replaceChildren(container);
	await render(portal([storedTask(1, { due: "2026-02-31" })]).client);
	expect(rowOf("Item 1")!.querySelector(".focus-chip-danger")?.textContent).toBe("date not valid");
	expect(rowOf("Item 1")!.querySelector("button.focus-chip")).toBeNull();
});

it("takes a done or dropped row off the page at once, and Undo brings it back with nothing sent", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	const stats = () => [...container.querySelectorAll(".task-head .stat")].map((stat) => stat.textContent);
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	// The row and its counts leave at once; the write waits for the Undo time.
	expect(rowOf(T.overdue)).toBeUndefined();
	expect(stats()).toEqual(["0Overdue", "1Due today", "1To chase", "5Open for me"]);
	expect(groups()[0]!.title).toBe("Overdue0");
	expect(fake.calls).toEqual([]);
	const notice = container.querySelector(".focus-notice")!;
	expect(notice.textContent).toBe(`Done: ${T.overdue}Undo`);
	// The Mine tab counts the same rows as the header.
	const mineCount = () => container.querySelector('.tabs a[href="#/tasks/mine"] .tab-count')?.textContent;
	expect(mineCount()).toBe("6");
	// One live region says the notice. It is the same element before, during and after, and it does not take the focus.
	const live = container.querySelector(".focus-live")!;
	expect(live.tagName).toBe("OUTPUT");
	expect(live.textContent).toBe(`Done: ${T.overdue}`);
	expect(notice.querySelector("span")?.getAttribute("aria-hidden")).toBe("true");
	expect(document.activeElement?.closest(".focus-notice, .focus-live")).toBeNull();
	await click(named("Undo"));
	expect(container.querySelector(".focus-live")).toBe(live);
	expect(live.textContent).toBe("");
	expect(mineCount()).toBe("7");
	expect(rowOf(T.overdue)).toBeDefined();
	expect(groups()[0]!.rows).toEqual([T.overdue]);
	expect(stats()[0]).toBe("1Overdue");
	expect(container.querySelector(".focus-notice")).toBeNull();
	// Nothing was sent, so the store has no trace of the mistake.
	expect(fake.calls).toEqual([]);
	expect(fake.item(1)).toMatchObject({ status: "todo", outcome: null, carriedFrom: null });
	// The row that came back does not have the cursor.
	expect(cursorTitle()).toBeUndefined();

	// Drop is the same, for a row of another person: a delegated or waiting item keeps its state.
	await click(inRow(T.chase, "More actions"));
	await click(named("Drop", container.querySelector(".focus-menu")!));
	expect(rowOf(T.chase)).toBeUndefined();
	expect(stats()).toEqual(["1Overdue", "1Due today", "0To chase", "6Open for me"]);
	expect(container.querySelector(".focus-notice")?.textContent).toBe(`Dropped: ${T.chase}Undo`);
	await click(named("Undo"));
	expect(groups()[2]!.rows).toEqual([T.chase]);
	expect(fake.calls).toEqual([]);
	expect(fake.item(7)).toMatchObject({ status: "waiting", owner: "Seyi", outcome: null, chaseCount: 1 });
});

it("sends exactly one write when the six seconds end with no Undo", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const settle = async (ms: number) =>
		act(async () => {
			await vi.advanceTimersByTimeAsync(ms);
		});
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	await settle(FOCUS_UNDO_MS - 100);
	expect(named("Undo")).toBeDefined();
	expect(fake.calls).toEqual([]);
	await settle(200);
	expect(fake.calls).toEqual([{ action: "complete", id: taskId(1) }]);
	expect(fake.sent[0]!.keepalive).toBe(false);
	expect(container.querySelector(".focus-notice")).toBeNull();
	expect(fake.item(1).status).toBe("done");
	await settle(FOCUS_UNDO_MS * 2);
	expect(fake.calls).toHaveLength(1);
	expect(rowOf(T.overdue)).toBeUndefined();
	// A drop that waits and is then undone sends nothing, also after the time ends.
	await click(inRow(T.today, "More actions"));
	await click(named("Drop", container.querySelector(".focus-menu")!));
	await click(named("Undo"));
	await settle(FOCUS_UNDO_MS * 2);
	expect(fake.calls).toHaveLength(1);
	expect(fake.item(2).status).toBe("todo");
});

it("returns the row and shows the error when the delayed write is refused", async () => {
	const fake = portal(richStore(), { refuse: () => "The task service refused the change." });
	await render(fake.client);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	expect(rowOf(T.overdue)).toBeUndefined();
	await act(async () => {
		await vi.advanceTimersByTimeAsync(FOCUS_UNDO_MS + 50);
	});
	expect(fake.calls).toEqual([{ action: "complete", id: taskId(1) }]);
	expect(rowOf(T.overdue)).toBeDefined();
	expect(container.querySelector('.focus [role="alert"]')?.textContent).toBe("The task service refused the change.");
	expect(container.querySelector(".focus-notice")).toBeNull();
	expect(fake.item(1).status).toBe("todo");
});

it("sends the waiting change first when another Done, Drop or write starts", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	expect(fake.calls).toEqual([]);
	// A second Done: the first one is sent now, and the second one waits.
	await click(inRow(T.today, `Mark ${T.today} done`));
	expect(fake.calls).toEqual([{ action: "complete", id: taskId(1) }]);
	expect(container.querySelector(".focus-notice")?.textContent).toBe(`Done: ${T.today}Undo`);
	await waitFor(() => expect(fake.item(1).status).toBe("done"));
	expect(rowOf(T.overdue)).toBeUndefined();
	expect(rowOf(T.today)).toBeUndefined();
	// Another write: the waiting Done goes first, then the write.
	await click(inRow(T.unconfirmed, "Fri 4 Dec unconfirmed"));
	await waitFor(() => expect(fake.calls).toHaveLength(3));
	expect(fake.calls.slice(1)).toEqual([
		{ action: "complete", id: taskId(2) },
		{ action: "edit", id: taskId(13), set: { due: "2026-12-04", dueAuthority: "human" } },
	]);
	expect(container.querySelector(".focus-notice")).toBeNull();
	// The add form is another write too.
	await click(inRow(T.chase, `Mark ${T.chase} done`));
	await click(named("Add task"));
	await type(container.querySelector<HTMLInputElement>(".task-add input")!, "A new task");
	await click(named("Save"));
	await waitFor(() => expect(fake.calls).toHaveLength(5));
	expect(fake.calls[3]).toEqual({ action: "complete", id: taskId(7) });
	expect(fake.calls[4]).toMatchObject({ action: "add", title: "A new task" });
});

it("does not send the next write when the waiting change is refused", async () => {
	const fake = portal(richStore(), { refuse: (body) => (body.action === "complete" ? "Refused." : undefined) });
	await render(fake.client);
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	await click(inRow(T.unconfirmed, "Fri 4 Dec unconfirmed"));
	await waitFor(() =>
		expect(container.querySelector('.focus [role="alert"]')?.textContent).toBe(
			"Refused. Your other change was not sent.",
		),
	);
	expect(fake.calls).toEqual([{ action: "complete", id: taskId(1) }]);
	expect(rowOf(T.overdue)).toBeDefined();
	expect(fake.item(13).dueAuthority).toBe("candidate");
});

it("sends the waiting change when the page is hidden or closed, in a way that outlives the page", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	// A page that becomes visible sends nothing.
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	await act(async () => {
		document.dispatchEvent(new Event("visibilitychange"));
	});
	expect(fake.sent).toEqual([]);
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
	onTestFinished(() => {
		delete (document as { visibilityState?: unknown }).visibilityState;
	});
	await act(async () => {
		document.dispatchEvent(new Event("visibilitychange"));
	});
	expect(fake.sent).toEqual([{ body: { action: "complete", id: taskId(1) }, keepalive: true }]);
	// The page reads the list again, so the row stays away when the user comes back.
	await waitFor(() => expect(fake.item(1).status).toBe("done"));
	await waitFor(() => expect(groups()[0]!.title).toBe("Overdue0"));
	expect(container.querySelector(".focus-notice")).toBeNull();
	// A second hide has nothing to send.
	await act(async () => {
		window.dispatchEvent(new Event("pagehide"));
	});
	expect(fake.sent).toHaveLength(1);
	await click(inRow(T.today, "More actions"));
	await click(named("Drop", container.querySelector(".focus-menu")!));
	await act(async () => {
		window.dispatchEvent(new Event("pagehide"));
	});
	expect(fake.sent[1]).toEqual({
		body: { action: "outcome", id: taskId(2), outcome: "dropped" },
		keepalive: true,
	});
});

it("holds the next write until a change that was sent on a hidden page has its answer", async () => {
	const writes: Array<() => void> = [];
	let refused = false;
	const fake = portal(richStore(), {
		gate: () => new Promise<void>((resolve) => writes.push(resolve)),
		refuse: (body) => (refused && body.action === "complete" ? "Refused." : undefined),
	});
	await render(fake.client);
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
	onTestFinished(() => {
		delete (document as { visibilityState?: unknown }).visibilityState;
	});
	const hide = () =>
		act(async () => {
			document.dispatchEvent(new Event("visibilitychange"));
		});
	// The Done is on its way and has no answer yet. The next write waits for it.
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	await hide();
	expect(fake.sent).toEqual([{ body: { action: "complete", id: taskId(1) }, keepalive: true }]);
	await click(inRow(T.unconfirmed, "Fri 4 Dec unconfirmed"));
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 50));
	});
	expect(fake.calls).toEqual([{ action: "complete", id: taskId(1) }]);
	// The Done is accepted: the next write goes.
	await act(async () => writes.shift()!());
	await waitFor(() => expect(fake.calls).toHaveLength(2));
	expect(fake.calls[1]).toEqual({ action: "edit", id: taskId(13), set: { due: "2026-12-04", dueAuthority: "human" } });
	await act(async () => writes.shift()!());
	await waitFor(() => expect(fake.item(13).dueAuthority).toBe("human"));
	// A Done that is refused: the write behind it is not sent, and the page says so.
	refused = true;
	await waitFor(() => expect(inRow(T.today, `Mark ${T.today} done`)).toBeTruthy());
	await click(inRow(T.today, `Mark ${T.today} done`));
	await hide();
	expect(fake.calls).toHaveLength(3);
	await click(named("Add task"));
	await type(container.querySelector<HTMLInputElement>(".task-add input")!, "A new task");
	await click(named("Save"));
	await act(async () => writes.shift()!());
	await waitFor(() =>
		expect(container.querySelector('.focus [role="alert"]')?.textContent).toBe(
			"Refused. Your other change was not sent.",
		),
	);
	expect(fake.calls).toHaveLength(3);
	expect(rowOf(T.today)).toBeDefined();
});

it("sends a second Done at once when the page is left before the first Done has its answer", async () => {
	const writes: Array<() => void> = [];
	const fake = portal(richStore(), { gate: () => new Promise<void>((resolve) => writes.push(resolve)) });
	await render(fake.client);
	let visibility = "hidden";
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
	onTestFinished(() => {
		delete (document as { visibilityState?: unknown }).visibilityState;
	});
	const hide = (state: string) =>
		act(async () => {
			visibility = state;
			document.dispatchEvent(new Event("visibilitychange"));
		});
	// The first Done is on its way with no answer. The page is not busy, so the user marks a second row.
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	await hide("hidden");
	await hide("visible");
	await click(inRow(T.today, `Mark ${T.today} done`));
	expect(rowOf(T.today)).toBeUndefined();
	// The page is left: a closed page runs no later step, so the second Done goes now, with no wait.
	await hide("hidden");
	expect(fake.sent).toEqual([
		{ body: { action: "complete", id: taskId(1) }, keepalive: true },
		{ body: { action: "complete", id: taskId(2) }, keepalive: true },
	]);
	await act(async () => writes.shift()!());
	await act(async () => writes.shift()!());
	await waitFor(() => expect(fake.item(2).status).toBe("done"));
	expect(fake.item(1).status).toBe("done");
	expect(fake.sent).toHaveLength(2);
});

it("sends a second Done at the end of its Undo time only after the Done that was sent on a hidden page is accepted", async () => {
	const writes: Array<() => void> = [];
	const fake = portal(richStore(), { gate: () => new Promise<void>((resolve) => writes.push(resolve)) });
	await render(fake.client);
	let visibility = "hidden";
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
	onTestFinished(() => {
		delete (document as { visibilityState?: unknown }).visibilityState;
	});
	const hide = (state: string) =>
		act(async () => {
			visibility = state;
			document.dispatchEvent(new Event("visibilitychange"));
		});
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	await hide("hidden");
	// The user is back: the page is alive, so the second Done waits for the answer of the first one.
	await hide("visible");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	await click(inRow(T.today, `Mark ${T.today} done`));
	await act(async () => {
		await vi.advanceTimersByTimeAsync(FOCUS_UNDO_MS + 50);
	});
	vi.useRealTimers();
	expect(fake.sent).toEqual([{ body: { action: "complete", id: taskId(1) }, keepalive: true }]);
	expect(rowOf(T.today)).toBeUndefined();
	// The first Done is accepted: the second one goes, in the normal way.
	await act(async () => writes.shift()!());
	await waitFor(() => expect(fake.sent).toHaveLength(2));
	expect(fake.sent[1]).toEqual({ body: { action: "complete", id: taskId(2) }, keepalive: false });
	await act(async () => writes.shift()!());
	await waitFor(() => expect(fake.item(2).status).toBe("done"));
	expect(fake.sent).toHaveLength(2);
});

it("does not send a second Done, and says so, when the Done before it is refused", async () => {
	const writes: Array<() => void> = [];
	const fake = portal(richStore(), {
		gate: () => new Promise<void>((resolve) => writes.push(resolve)),
		refuse: (body) => (body.id === taskId(1) ? "Refused." : undefined),
	});
	await render(fake.client);
	let visibility = "hidden";
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
	onTestFinished(() => {
		delete (document as { visibilityState?: unknown }).visibilityState;
	});
	const hide = (state: string) =>
		act(async () => {
			visibility = state;
			document.dispatchEvent(new Event("visibilitychange"));
		});
	const alert = () => container.querySelector('.focus [role="alert"]')?.textContent;
	// Each way to send the second Done while the page is alive: the end of its Undo time, and another write.
	const ways: ReadonlyArray<() => Promise<void>> = [
		() =>
			act(async () => {
				await vi.advanceTimersByTimeAsync(FOCUS_UNDO_MS + 50);
			}),
		() => click(inRow(T.unconfirmed, "Fri 4 Dec unconfirmed")),
	];
	for (const sendSecond of ways) {
		const before = fake.sent.length;
		await click(inRow(T.overdue, `Mark ${T.overdue} done`));
		await hide("hidden");
		await hide("visible");
		expect(fake.sent).toHaveLength(before + 1);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		await click(inRow(T.today, `Mark ${T.today} done`));
		await sendSecond();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(50);
		});
		vi.useRealTimers();
		expect(fake.sent).toHaveLength(before + 1);
		expect(rowOf(T.today)).toBeUndefined();
		// The first Done is refused. The second one is not sent: its row is back, and the page says so.
		await act(async () => writes.shift()!());
		await waitFor(() => expect(alert()).toBe("Refused. Your other change was not sent."));
		await waitFor(() => expect(rowOf(T.today)).toBeDefined());
		expect(rowOf(T.overdue)).toBeDefined();
		expect((inRow(T.today, `Mark ${T.today} done`) as HTMLButtonElement).disabled).toBe(false);
		expect(container.querySelector(".focus-notice")).toBeNull();
		expect(fake.sent).toHaveLength(before + 1);
		expect(fake.item(2).status).toBe("todo");
		expect(fake.item(13).dueAuthority).toBe("candidate");
	}
});

it("sends a Done that waits for an earlier one at once, with keepalive, when the page is left", async () => {
	const writes: Array<() => void> = [];
	const fake = portal(richStore(), { gate: () => new Promise<void>((resolve) => writes.push(resolve)) });
	await render(fake.client);
	let visibility = "hidden";
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
	onTestFinished(() => {
		delete (document as { visibilityState?: unknown }).visibilityState;
	});
	const hide = (state: string) =>
		act(async () => {
			visibility = state;
			document.dispatchEvent(new Event("visibilitychange"));
		});
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	await hide("hidden");
	await hide("visible");
	// The Undo time of the second Done ends while the first one has no answer: the second one waits.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	await click(inRow(T.today, `Mark ${T.today} done`));
	await act(async () => {
		await vi.advanceTimersByTimeAsync(FOCUS_UNDO_MS + 50);
	});
	vi.useRealTimers();
	expect(fake.sent).toHaveLength(1);
	// The page is left. The step that would send the second Done later does not run on a closed page.
	await hide("hidden");
	expect(fake.sent).toEqual([
		{ body: { action: "complete", id: taskId(1) }, keepalive: true },
		{ body: { action: "complete", id: taskId(2) }, keepalive: true },
	]);
	await act(async () => writes.shift()!());
	await act(async () => writes.shift()!());
	await waitFor(() => expect(fake.item(2).status).toBe("done"));
	expect(fake.item(1).status).toBe("done");
	// The answer of the first Done sends the second one no second time.
	expect(fake.sent).toHaveLength(2);
});

it("does not send a held Done when the Done before it is refused before the Undo time ends", async () => {
	const writes: Array<() => void> = [];
	let refuse = true;
	const fake = portal(richStore(), {
		gate: () => new Promise<void>((resolve) => writes.push(resolve)),
		refuse: (body) => (refuse && body.id === taskId(1) ? "Refused." : undefined),
	});
	await render(fake.client);
	let visibility = "hidden";
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
	onTestFinished(() => {
		delete (document as { visibilityState?: unknown }).visibilityState;
	});
	const hide = (state: string) =>
		act(async () => {
			visibility = state;
			document.dispatchEvent(new Event("visibilitychange"));
		});
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	await hide("hidden");
	await hide("visible");
	// The second Done is held while the first one is on its way. The first one is refused before the Undo time ends.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	await click(inRow(T.today, `Mark ${T.today} done`));
	await act(async () => writes.shift()!());
	await act(async () => {
		await vi.advanceTimersByTimeAsync(50);
	});
	expect(fake.sent).toHaveLength(1);
	await act(async () => {
		await vi.advanceTimersByTimeAsync(FOCUS_UNDO_MS + 50);
	});
	vi.useRealTimers();
	await waitFor(() => expect(rowOf(T.today)).toBeDefined());
	expect(fake.sent).toHaveLength(1);
	expect(fake.item(2).status).toBe("todo");
	expect(container.querySelector('.focus [role="alert"]')?.textContent).toBe(
		"Refused. Your other change was not sent.",
	);
	// A Done that the user starts after the refusal is sent.
	refuse = false;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	await click(inRow(T.today, `Mark ${T.today} done`));
	await act(async () => {
		await vi.advanceTimersByTimeAsync(FOCUS_UNDO_MS + 50);
	});
	vi.useRealTimers();
	expect(fake.sent).toHaveLength(2);
	await act(async () => writes.shift()!());
	await waitFor(() => expect(fake.item(2).status).toBe("done"));
});

it("sends the waiting change when the Focus tab or the Tasks screen is left", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	await show(fake.client, ["mine"]);
	await waitFor(() => expect(fake.sent).toEqual([{ body: { action: "complete", id: taskId(1) }, keepalive: false }]));
	await waitFor(() => expect(fake.item(1).status).toBe("done"));
	await show(fake.client, []);
	await waitFor(() => expect(rowOf(T.today)).toBeDefined());
	expect(rowOf(T.overdue)).toBeUndefined();
	// Another screen: the Tasks screen goes away with a change that waits.
	await click(inRow(T.today, `Mark ${T.today} done`));
	await act(async () => root?.unmount());
	root = undefined;
	expect(fake.sent[1]).toEqual({ body: { action: "complete", id: taskId(2) }, keepalive: true });
});

it("keeps the row away when the page reads the list again before the write is sent", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	// The periodic read still has the row, because nothing was sent yet.
	await act(async () => {
		await dataStore.refresh("/v1/tasks");
	});
	await act(async () => {
		await dataStore.refreshAll();
	});
	expect(rowOf(T.overdue)).toBeUndefined();
	expect(groups()[0]!.title).toBe("Overdue0");
	expect(fake.calls).toEqual([]);
	expect(named("Undo")).toBeDefined();
	await click(named("Undo"));
	expect(rowOf(T.overdue)).toBeDefined();
});

it("snoozes a row from its menu, and the row leaves the page after the refresh", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	const opener = inRow(T.today, "Snooze")!;
	expect(opener.getAttribute("aria-expanded")).toBe("false");
	await click(opener);
	expect(opener.getAttribute("aria-expanded")).toBe("true");
	const menu = container.querySelector<HTMLElement>(".focus-menu")!;
	expect(menu.getAttribute("aria-label")).toBe(`Snooze ${T.today}`);
	// The menu takes the focus; the arrow keys move in it and Escape gives the focus back.
	expect(document.activeElement?.textContent).toContain("Tomorrow");
	await press("ArrowDown", document.activeElement!);
	expect(document.activeElement?.textContent).toContain("Monday");
	await press("ArrowDown", document.activeElement!);
	expect(document.activeElement?.textContent).toContain("Tomorrow");
	await press("ArrowUp", document.activeElement!);
	expect(document.activeElement?.textContent).toContain("Monday");
	expect((await press("Escape", document.activeElement!)).defaultPrevented).toBe(true);
	expect(container.querySelector(".focus-menu")).toBeNull();
	expect(document.activeElement).toBe(opener);
	// The opener closes its own menu, and a press outside closes it too.
	await click(opener);
	await click(opener);
	expect(container.querySelector(".focus-menu")).toBeNull();
	await click(opener);
	await act(async () => {
		container.querySelector(".focus-menu")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
	});
	expect(container.querySelector(".focus-menu")).not.toBeNull();
	await act(async () => {
		document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
	});
	expect(container.querySelector(".focus-menu")).toBeNull();
	expect(fake.calls).toEqual([]);

	await click(opener);
	await click(named("Monday m", container.querySelector(".focus-menu")!));
	expect(fake.calls).toEqual([{ action: "edit", id: taskId(2), set: { snoozedUntil: "2026-12-07" } }]);
	await waitFor(() => expect(rowOf(T.today)).toBeUndefined());
	expect(text()).toContain("1 snoozed item not shown.");
	expect(container.querySelector(".focus-notice")?.textContent).toContain("Snoozed until Mon 7 Dec");
	// Undo takes the snooze away.
	await click(named("Undo"));
	await waitFor(() => expect(rowOf(T.today)).toBeDefined());
	expect(fake.item(2).snoozedUntil).toBeNull();
});

it("records a chase: the day, the count and a snooze of two days", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	await press("j");
	await press("j");
	await press("j");
	expect(cursorTitle()).toBe(T.chase);
	await click(inRow(T.chase, "Chased"));
	expect(fake.calls).toEqual([{ action: "edit", id: taskId(7), set: { chased: TODAY, snoozedUntil: "2026-12-03" } }]);
	await waitFor(() => expect(rowOf(T.chase)).toBeUndefined());
	expect(fake.item(7)).toMatchObject({ chaseCount: 2, chasedAt: TODAY, snoozedUntil: "2026-12-03" });
	const notice = container.querySelector(".focus-notice")!;
	expect(notice.textContent).toBe("Marked as chased. Hidden for 2 days.");
	expect(notice.querySelector("button")).toBeNull();
	expect([...container.querySelectorAll(".task-head .stat")].map((stat) => stat.textContent)[2]).toBe("0To chase");
	// The row took the cursor with it.
	expect(cursorTitle()).toBeUndefined();
});

it("counts one chase for a day, and the notice states no count", async () => {
	// The item was chased today already, and its snooze was taken away.
	const fake = portal([
		storedTask(1, {
			kind: "followup",
			status: "waiting",
			owner: "Seyi",
			due: "2026-11-26",
			chaseCount: 1,
			chasedAt: TODAY,
		}),
	]);
	await render(fake.client);
	expect(rowOf("Item 1")!.textContent).toContain("chased once, last Tue 1 Dec");
	await click(inRow("Item 1", "Chased"));
	await waitFor(() => expect(rowOf("Item 1")).toBeUndefined());
	expect(fake.item(1)).toMatchObject({ chaseCount: 1, chasedAt: TODAY, snoozedUntil: "2026-12-03" });
	expect(container.querySelector(".focus-notice")?.textContent).toBe("Marked as chased. Hidden for 2 days.");
});

it("leaves the row as it was and shows the error when a write is refused", async () => {
	const fake = portal(richStore(), { refuse: () => "The task service refused the change." });
	await render(fake.client);
	const before = rowOf(T.unconfirmed)!.textContent;
	await click(inRow(T.unconfirmed, "Fri 4 Dec unconfirmed"));
	await waitFor(() => expect(container.querySelector('.focus [role="alert"]')).not.toBeNull());
	expect(container.querySelector('.focus [role="alert"]')!.textContent).toBe("The task service refused the change.");
	expect(rowOf(T.unconfirmed)!.textContent).toBe(before);
	expect(container.querySelector(".focus-notice")).toBeNull();
	expect(fake.item(13).dueAuthority).toBe("candidate");
	// The header does not repeat the error.
	expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
	// With the detail open the error shows in the detail.
	await click(rowOf(T.overdue)!.querySelector(".focus-title"));
	await click(named("Snooze until tomorrow", container.querySelector(".focus-pane")!));
	await waitFor(() => expect(container.querySelector('.focus-pane [role="alert"]')).not.toBeNull());
	expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
	expect(fake.item(1).snoozedUntil).toBeNull();
	expect(rowOf(T.overdue)).toBeDefined();
});

it("sets, clears and picks a due date from the date menu", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	await click(inRow(T.spec, "Date"));
	const menu = () => container.querySelector<HTMLElement>(".focus-menu")!;
	expect(menu().getAttribute("aria-label")).toBe(`Set a date for ${T.spec}`);
	expect([...menu().querySelectorAll("button")].map((button) => button.textContent)).toEqual([
		"Today",
		"Tomorrow",
		"Friday",
		"Next week",
		"Set date",
		"Clear",
	]);
	expect((named("Clear", menu()) as HTMLButtonElement).disabled).toBe(true);
	expect((named("Set date", menu()) as HTMLButtonElement).disabled).toBe(true);
	await click(named("Today", menu()));
	expect(fake.calls).toEqual([{ action: "edit", id: taskId(12), set: { due: TODAY, dueAuthority: "human" } }]);
	await waitFor(() => expect(groups()[1]!.rows).toContain(T.spec));
	expect(container.querySelector(".focus-menu")).toBeNull();
	// The row that was acted on has the cursor.
	expect(cursorTitle()).toBe(T.spec);

	await click(inRow(T.spec, "Date"));
	expect((named("Today", menu()) as HTMLButtonElement).disabled).toBe(true);
	// The arrow keys in the date field change the date; they do not leave the field.
	const field = menu().querySelector<HTMLInputElement>('input[type="date"]')!;
	field.focus();
	await press("ArrowDown", field);
	expect(document.activeElement).toBe(field);
	await type(field, "2026-12-18");
	await click(named("Set date", menu()));
	expect(last(fake.calls)).toEqual({
		action: "edit",
		id: taskId(12),
		set: { due: "2026-12-18", dueAuthority: "human" },
	});
	await waitFor(() => expect(rowOf(T.spec)!.textContent).toContain("Fri 18 Dec"));

	await click(inRow(T.spec, "Date"));
	await click(named("Clear", menu()));
	expect(last(fake.calls)).toEqual({ action: "edit", id: taskId(12), set: { due: null } });
	await waitFor(() => expect(rowOf(T.spec)!.textContent).toContain("no date"));
	expect(fake.item(12)).toMatchObject({ due: null, dueAuthority: null });
});

it("delegates and drops a row from the More menu, and Undo of the drop sends nothing", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	await click(inRow(T.spec, "More actions"));
	const menu = () => container.querySelector<HTMLElement>(".focus-menu")!;
	expect([...menu().querySelectorAll("button")].map((button) => button.textContent)).toEqual([
		"Delegate…",
		"Drop",
		"Edit",
	]);
	await click(named("Delegate…", menu()));
	expect(menu().getAttribute("aria-label")).toBe(`Delegate ${T.spec}`);
	const owner = menu().querySelector<HTMLInputElement>("input")!;
	expect(document.activeElement).toBe(owner);
	expect((named("Delegate", menu()) as HTMLButtonElement).disabled).toBe(true);
	// An empty owner sends nothing.
	await act(async () => {
		menu()
			.querySelector("form")!
			.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
	expect(fake.calls).toEqual([]);
	await type(owner, " Oluchi ");
	await act(async () => {
		menu()
			.querySelector("form")!
			.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
	expect(fake.calls).toEqual([{ action: "outcome", id: taskId(12), outcome: "delegated", owner: "Oluchi" }]);
	await waitFor(() => expect(fake.item(12)).toMatchObject({ status: "waiting", owner: "Oluchi" }));
	await waitFor(() => expect(groups()[3]!.rows).not.toContain(T.spec));

	await click(inRow(T.today, "More actions"));
	await click(named("Drop", menu()));
	expect(rowOf(T.today)).toBeUndefined();
	expect(container.querySelector(".focus-menu")).toBeNull();
	expect(container.querySelector(".focus-notice")?.textContent).toBe(`Dropped: ${T.today}Undo`);
	expect(fake.calls).toHaveLength(1);
	await click(named("Undo"));
	expect(rowOf(T.today)).toBeDefined();
	expect(fake.calls).toHaveLength(1);
	expect(fake.item(2)).toMatchObject({ status: "todo", outcome: null });

	// Edit in the menu opens the detail in its first field.
	await click(inRow(T.today, "More actions"));
	await click(named("Edit", menu()));
	expect(container.querySelector(".focus-menu")).toBeNull();
	const pane = container.querySelector<HTMLElement>(".focus-pane")!;
	expect(document.activeElement).toBe(pane.querySelector("input"));
	expect((document.activeElement as HTMLInputElement).value).toBe(T.today);
});

it("opens the detail beside the list with every action, the edit form, the pin and the importance", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	await click(rowOf(T.chase)!.querySelector(".focus-title"));
	const pane = () => container.querySelector<HTMLElement>(".focus-pane")!;
	expect(container.querySelector("aside.detail")?.getAttribute("aria-label")).toBe("Task detail");
	expect(container.querySelector(".focus-layout")?.className).toContain("split");
	expect(document.activeElement).toBe(pane());
	expect(pane().querySelector(".detail-title")?.textContent).toBe(T.chase);
	expect(pane().textContent).toContain("Seyi is 5 days late");
	expect([...pane().querySelectorAll(".focus-pane-actions button")].map((button) => button.textContent)).toEqual([
		"Done",
		"Snooze until tomorrow",
		"Snooze until Monday",
		"Chased",
		"Drop",
	]);
	// The edit form of the other tabs: the title, the owner, what it waits on and the due dates.
	const title = pane().querySelector<HTMLInputElement>(".task-edit input")!;
	expect(title.value).toBe(T.chase);
	await type(title, "Dated roadmap");
	await click(named("Save changes", pane()));
	expect(fake.calls).toEqual([{ action: "edit", id: taskId(7), set: { title: "Dated roadmap" } }]);
	await waitFor(() => expect(pane().querySelector(".detail-title")?.textContent).toBe("Dated roadmap"));

	// Pin for seven days, then unpin.
	const before = Date.now();
	await click(named("Pin to top", pane()));
	const pin = last(fake.calls) as { set: { manualPriority: number; pinExpiresAt: string } };
	expect(pin.set.manualPriority).toBe(1);
	expect(Date.parse(pin.set.pinExpiresAt) - before).toBeGreaterThanOrEqual(7 * 86_400_000);
	expect(Date.parse(pin.set.pinExpiresAt) - before).toBeLessThan(7 * 86_400_000 + 60_000);
	await waitFor(() => expect(named("Unpin", pane())).toBeDefined());
	expect(pane().textContent).toContain("Pinned until");
	expect(rowOf("Dated roadmap")!.textContent).toContain("pinned");
	await click(named("Unpin", pane()));
	expect(last(fake.calls)).toEqual({
		action: "edit",
		id: taskId(7),
		set: { manualPriority: null, pinExpiresAt: null },
	});
	await waitFor(() => expect(named("Pin to top", pane())).toBeDefined());
	expect(pane().textContent).toContain("A pin lasts 7 days.");

	// The importance menu has the four rules of the priority engine.
	const select = pane().querySelector("select")!;
	expect([...select.options].map((option) => option.textContent)).toEqual([
		"None",
		"Objective (I1)",
		"Money or contract (I2)",
		"External deliverable (I3)",
		"Milestone (I4)",
	]);
	expect(pane().textContent).toContain("No importance rule is recorded for this item.");
	const choose = async (value: string) =>
		act(async () => {
			select.value = value;
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
	await choose("I3");
	expect(last(fake.calls)).toEqual({ action: "edit", id: taskId(7), set: { importance: "I3" } });
	await waitFor(() => expect(pane().textContent).toContain(FOCUS_IMPORTANCE[2]!.hint));
	expect(fake.item(7).importance).toBe("I3");
	await choose("");
	expect(last(fake.calls)).toEqual({ action: "edit", id: taskId(7), set: { importance: null } });

	// Delegate in the detail.
	const delegate = [...pane().querySelectorAll("label")]
		.find((label) => label.textContent?.startsWith("Delegate to"))!
		.querySelector("input")!;
	await act(async () => {
		delegate.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
	expect(last(fake.calls)).toEqual({ action: "edit", id: taskId(7), set: { importance: null } });
	await type(delegate, "Ada");
	await click(named("Delegate", pane()));
	expect(last(fake.calls)).toEqual({ action: "outcome", id: taskId(7), outcome: "delegated", owner: "Ada" });
	await waitFor(() => expect(fake.item(7).owner).toBe("Ada"));

	// Escape and Close both close the side pane, and the focus goes back to the row.
	expect((await press("Escape", pane())).defaultPrevented).toBe(true);
	expect(container.querySelector(".focus-pane")).toBeNull();
	expect(document.activeElement).toBe(rowOf("Dated roadmap")!.querySelector(".focus-title"));
	await click(rowOf("Dated roadmap")!.querySelector(".focus-title"));
	await click(named("Close", pane()));
	expect(container.querySelector(".focus-pane")).toBeNull();

	// Each action of the detail goes to the same store actions.
	await click(rowOf(T.unconfirmed)!.querySelector(".focus-title"));
	await click(named("Confirm the date", pane()));
	expect(last(fake.calls)).toEqual({
		action: "edit",
		id: taskId(13),
		set: { due: "2026-12-04", dueAuthority: "human" },
	});
	await waitFor(() => expect(named("Confirm the date", pane())).toBeUndefined());
	await click(named("Snooze until tomorrow", pane()));
	expect(last(fake.calls)).toEqual({ action: "edit", id: taskId(13), set: { snoozedUntil: "2026-12-02" } });
	// A row that left the page closes its detail.
	await waitFor(() => expect(container.querySelector(".focus-pane")).toBeNull());
	await click(rowOf(T.spec)!.querySelector(".focus-title"));
	await click(named("Snooze until Monday", pane()));
	expect(last(fake.calls)).toEqual({ action: "edit", id: taskId(12), set: { snoozedUntil: "2026-12-07" } });
	await waitFor(() => expect(container.querySelector(".focus-pane")).toBeNull());
	await click(rowOf("Dated roadmap")!.querySelector(".focus-title"));
	await click(named("Chased", pane()));
	expect((last(fake.calls) as { set: unknown }).set).toEqual({ chased: TODAY, snoozedUntil: "2026-12-03" });
	await waitFor(() => expect(container.querySelector(".focus-pane")).toBeNull());
	await click(rowOf(T.overdue)!.querySelector(".focus-title"));
	const sentBefore = fake.calls.length;
	await click(named("Done", pane()));
	// Done waits for its Undo time; the row and its detail leave at once.
	await waitFor(() => expect(container.querySelector(".focus-pane")).toBeNull());
	expect(rowOf(T.overdue)).toBeUndefined();
	expect(fake.calls).toHaveLength(sentBefore);
	expect(named("Undo")).toBeDefined();
});

it("moves the cursor with the keys and runs each key action on the row under it", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	// No cursor yet: an action key does nothing.
	expect(cursorTitle()).toBeUndefined();
	await press(FOCUS_KEYS.done);
	expect(fake.calls).toEqual([]);
	expect(container.querySelector(".focus-notice")).toBeNull();
	// The first move shows the cursor on the first row; the keys cross the groups.
	expect((await press("j")).defaultPrevented).toBe(true);
	expect(cursorTitle()).toBe(T.overdue);
	await press("j");
	expect(cursorTitle()).toBe(T.today);
	await press("ArrowDown");
	expect(cursorTitle()).toBe(T.chase);
	await press("k");
	expect(cursorTitle()).toBe(T.today);
	await press("ArrowUp");
	await press("k");
	expect(cursorTitle()).toBe(T.overdue);
	expect(container.querySelectorAll(".focus-cursor")).toHaveLength(1);
	// A key with a modifier belongs to the browser.
	await act(async () => {
		document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "j", metaKey: true, bubbles: true }));
	});
	expect(cursorTitle()).toBe(T.overdue);
	// A held move key repeats. The cursor stops at the last row that is shown: the closed groups are not reached.
	for (let step = 0; step < 30; step += 1)
		await act(async () => {
			document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "j", repeat: true, bubbles: true }));
		});
	expect(cursorTitle()).toBe(T.fresh);
	for (let step = 0; step < 30; step += 1) await press("k");
	expect(cursorTitle()).toBe(T.overdue);

	// c is for rows under Chase only.
	await press(FOCUS_KEYS.chased);
	expect(fake.calls).toEqual([]);
	// x marks done: the row leaves, the write waits, and the cursor goes with the row.
	await press(FOCUS_KEYS.done);
	expect(rowOf(T.overdue)).toBeUndefined();
	expect(container.querySelector(".focus-notice")?.textContent).toBe(`Done: ${T.overdue}Undo`);
	expect(fake.calls).toEqual([]);
	expect(cursorTitle()).toBeUndefined();
	// A move puts the cursor on the row that took the place.
	await press("j");
	expect(cursorTitle()).toBe(T.today);
	// s opens the snooze menu, then t snoozes until tomorrow. The waiting Done is sent first.
	await press(FOCUS_KEYS.snooze);
	expect(container.querySelector(".focus-menu")?.getAttribute("aria-label")).toBe(`Snooze ${T.today}`);
	// While a menu is open the other keys do nothing.
	await press("j", document.activeElement!);
	expect(cursorTitle()).toBe(T.today);
	await press(FOCUS_KEYS.snoozeTomorrow, document.activeElement!);
	await waitFor(() => expect(fake.calls).toHaveLength(2));
	expect(fake.calls).toEqual([
		{ action: "complete", id: taskId(1) },
		{ action: "edit", id: taskId(2), set: { snoozedUntil: "2026-12-02" } },
	]);
	await waitFor(() => expect(rowOf(T.today)).toBeUndefined());
	expect(container.querySelector(".focus-menu")).toBeNull();
	expect(cursorTitle()).toBeUndefined();
	// c on a chase row.
	await press("j");
	expect(cursorTitle()).toBe(T.chase);
	await press(FOCUS_KEYS.chased);
	await waitFor(() => expect(rowOf(T.chase)).toBeUndefined());
	expect(last(fake.calls)).toEqual({
		action: "edit",
		id: taskId(7),
		set: { chased: TODAY, snoozedUntil: "2026-12-03" },
	});
	// s then m snoozes until Monday.
	await press("j");
	expect(cursorTitle()).toBe(T.pinned);
	await press(FOCUS_KEYS.snooze);
	await press(FOCUS_KEYS.snoozeMonday, document.activeElement!);
	await waitFor(() => expect(rowOf(T.pinned)).toBeUndefined());
	expect(last(fake.calls)).toEqual({ action: "edit", id: taskId(3), set: { snoozedUntil: "2026-12-07" } });
	// d opens the date menu and a opens the delegate field, both on the cursor row.
	await press("j");
	expect(cursorTitle()).toBe(T.spec);
	await press(FOCUS_KEYS.date);
	expect(container.querySelector(".focus-menu")?.getAttribute("aria-label")).toBe(`Set a date for ${T.spec}`);
	await press("Escape", document.activeElement!);
	await act(async () => (document.activeElement as HTMLElement).blur());
	await press(FOCUS_KEYS.delegate);
	expect(container.querySelector(".focus-menu")?.getAttribute("aria-label")).toBe(`Delegate ${T.spec}`);
	expect(document.activeElement?.tagName).toBe("INPUT");
	await press("Escape", document.activeElement!);
	await act(async () => (document.activeElement as HTMLElement).blur());
	// # drops: the row leaves and the write waits.
	const sent = fake.calls.length;
	await press(FOCUS_KEYS.drop);
	expect(rowOf(T.spec)).toBeUndefined();
	expect(container.querySelector(".focus-notice")?.textContent).toBe(`Dropped: ${T.spec}Undo`);
	expect(fake.calls).toHaveLength(sent);
	// Enter opens the detail; the keys of the list are off while the focus is in it.
	await press("j");
	expect(cursorTitle()).toBe(T.unconfirmed);
	await press(FOCUS_KEYS.open);
	const pane = container.querySelector<HTMLElement>(".focus-pane")!;
	expect(pane.querySelector(".detail-title")?.textContent).toBe(T.unconfirmed);
	expect(document.activeElement).toBe(pane);
	await press(FOCUS_KEYS.done, pane);
	expect(rowOf(T.unconfirmed)).toBeDefined();
	await press("Escape", pane);
	expect(container.querySelector(".focus-pane")).toBeNull();
	// Enter on a button presses that button; it does not open the detail.
	const title = rowOf(T.unconfirmed)!.querySelector<HTMLElement>(".focus-title")!;
	expect((await press("Enter", title)).defaultPrevented).toBe(false);
	expect(container.querySelector(".focus-pane")).toBeNull();
	// e opens the detail in the first field of the edit form.
	await act(async () => title.blur());
	await press(FOCUS_KEYS.edit);
	expect(document.activeElement).toBe(container.querySelector(".focus-pane .task-edit input"));
	await click(named("Close", container.querySelector(".focus-pane")!));
	// A key that has no action is left alone.
	expect((await press("q")).defaultPrevented).toBe(false);
	expect((await press("Escape")).defaultPrevented).toBe(false);
	expect(fake.calls).toHaveLength(sent);
});

it("runs an action one time for each press: a held key, a second press and a modifier do nothing", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	const key = async (init: KeyboardEventInit) => {
		const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
		await act(async () => {
			document.body.dispatchEvent(event);
		});
		return event;
	};
	await press("j");
	expect(cursorTitle()).toBe(T.overdue);
	// A modifier on x or # is a browser or system shortcut.
	for (const init of [
		{ key: "x", ctrlKey: true },
		{ key: "x", metaKey: true },
		{ key: "x", altKey: true },
		{ key: "#", ctrlKey: true },
		{ key: "#", metaKey: true },
		{ key: "#", altKey: true },
	])
		expect((await key(init)).defaultPrevented).toBe(false);
	// A repeat of a held key is not a press.
	await key({ key: "x", repeat: true });
	await key({ key: "#", repeat: true });
	expect(rowOf(T.overdue)).toBeDefined();
	expect(container.querySelector(".focus-notice")).toBeNull();
	// One press marks the row done. The key is still down: its repeats do not reach the next row.
	await key({ key: "x" });
	expect(rowOf(T.overdue)).toBeUndefined();
	for (let count = 0; count < 5; count += 1) await key({ key: "x", repeat: true });
	// A second deliberate press right after does nothing either: no row has the cursor.
	await key({ key: "x" });
	await key({ key: "#" });
	expect(cursorTitle()).toBeUndefined();
	expect(rowOf(T.today)).toBeDefined();
	expect(container.querySelector(".focus-notice")?.textContent).toBe(`Done: ${T.overdue}Undo`);
	expect(fake.calls).toEqual([]);
	// The user moves the cursor, and then a press acts again.
	await press("j");
	expect(cursorTitle()).toBe(T.today);
	await key({ key: "#", repeat: true });
	expect(rowOf(T.today)).toBeDefined();
	await key({ key: "#" });
	expect(rowOf(T.today)).toBeUndefined();
	expect(fake.calls).toEqual([{ action: "complete", id: taskId(1) }]);
	expect(container.querySelector(".focus-notice")?.textContent).toBe(`Dropped: ${T.today}Undo`);
	expect(rowOf(T.chase)).toBeDefined();
});

it("puts the cursor on the row that has the keyboard focus or was pressed", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	await press("j");
	expect(cursorTitle()).toBe(T.overdue);
	// Tab to a control of another row: the keys act on that row, not on the row of the old cursor.
	const opener = inRow(T.spec, "Snooze")!;
	await act(async () => opener.focus());
	expect(cursorTitle()).toBe(T.spec);
	await press(FOCUS_KEYS.done, opener);
	expect(rowOf(T.spec)).toBeUndefined();
	expect(rowOf(T.overdue)).toBeDefined();
	expect(container.querySelector(".focus-notice")?.textContent).toBe(`Done: ${T.spec}Undo`);
	// A press on a row, outside its controls, moves the cursor there.
	await click(rowOf(T.today)!.querySelector(".focus-reason"));
	expect(cursorTitle()).toBe(T.today);
	// A press on a control of a row runs that control only.
	await click(inRow(T.chase, `Mark ${T.chase} done`));
	expect(cursorTitle()).toBeUndefined();
});

it("turns the keys that change something off while the detail, the list of keys or the add form is open", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	const idle = async () => {
		for (const key of ["x", "#", "s", "d", "a", "c", "e", "n"])
			expect((await press(key)).defaultPrevented).toBe(false);
		expect(fake.calls).toEqual([]);
		expect(container.querySelector(".focus-notice")).toBeNull();
		expect(container.querySelector(".focus-menu")).toBeNull();
	};
	// The side detail is open and the focus is outside it.
	await click(rowOf(T.chase)!.querySelector(".focus-title"));
	await act(async () => (document.activeElement as HTMLElement).blur());
	expect(cursorTitle()).toBe(T.chase);
	await idle();
	expect(container.querySelector(".task-add")).toBeNull();
	expect(container.querySelector(".focus-pane .detail-title")?.textContent).toBe(T.chase);
	// The move keys, Enter, ? and Escape still work.
	await press("j");
	expect(cursorTitle()).toBe(T.pinned);
	await press(FOCUS_KEYS.open);
	expect(container.querySelector(".focus-pane .detail-title")?.textContent).toBe(T.pinned);
	await act(async () => (document.activeElement as HTMLElement).blur());
	expect((await press("Escape")).defaultPrevented).toBe(true);
	expect(container.querySelector(".focus-pane")).toBeNull();
	// The list of keys is open.
	await act(async () => (document.activeElement as HTMLElement).blur());
	await press(FOCUS_KEYS.help);
	expect(container.querySelector(".focus-help")).not.toBeNull();
	await idle();
	expect(container.querySelector(".focus-pane")).toBeNull();
	await press("k");
	expect(cursorTitle()).toBe(T.chase);
	expect((await press("Escape")).defaultPrevented).toBe(true);
	expect(container.querySelector(".focus-help")).toBeNull();
	// The add form is open and the focus is outside it.
	await click(named("Add task"));
	await act(async () => (document.activeElement as HTMLElement).blur());
	await idle();
	expect(container.querySelector(".focus-pane")).toBeNull();
	await click(named("Cancel"));
	// With all three closed the keys work again.
	await press(FOCUS_KEYS.done);
	expect(container.querySelector(".focus-notice")?.textContent).toBe(`Done: ${T.chase}Undo`);
});

it("does nothing on an action key while a write is in progress", async () => {
	const waiting: Array<() => void> = [];
	const fake = portal(richStore(), { gate: () => new Promise<void>((resolve) => waiting.push(resolve)) });
	await render(fake.client);
	await press("j");
	await press("j");
	expect(cursorTitle()).toBe(T.today);
	await press(FOCUS_KEYS.snooze);
	await press(FOCUS_KEYS.snoozeTomorrow, document.activeElement!);
	expect(fake.calls).toHaveLength(1);
	// The write has no answer yet. The keys of the snooze menu and the action keys do nothing.
	await click(inRow(T.overdue, "Snooze"));
	await press(FOCUS_KEYS.snoozeMonday, document.activeElement!);
	await press(FOCUS_KEYS.snoozeTomorrow, document.activeElement!);
	await click(inRow(T.overdue, "Snooze"));
	await act(async () => (document.activeElement as HTMLElement).blur());
	expect(cursorTitle()).toBe(T.overdue);
	for (const key of ["x", "#", "s", "d", "a", "e", "n"]) await press(key);
	expect(fake.calls).toHaveLength(1);
	expect(container.querySelector(".focus-notice")).toBeNull();
	expect(container.querySelector(".focus-menu")).toBeNull();
	expect(container.querySelector(".task-add")).toBeNull();
	expect(rowOf(T.overdue)).toBeDefined();
	await act(async () => {
		for (const release of waiting) release();
	});
	await waitFor(() => expect(rowOf(T.today)).toBeUndefined());
	expect(fake.calls).toEqual([{ action: "edit", id: taskId(2), set: { snoozedUntil: "2026-12-02" } }]);
});

it("puts the earlier snooze day back when a snooze is undone", async () => {
	// A snooze day that is over: the item is shown again.
	const fake = portal([storedTask(1, { due: TODAY, snoozedUntil: "2026-11-30" })]);
	await render(fake.client);
	await click(inRow("Item 1", "Snooze"));
	await click(named("Tomorrow t", container.querySelector(".focus-menu")!));
	await waitFor(() => expect(rowOf("Item 1")).toBeUndefined());
	await click(named("Undo"));
	await waitFor(() => expect(rowOf("Item 1")).toBeDefined());
	expect(fake.calls).toEqual([
		{ action: "edit", id: taskId(1), set: { snoozedUntil: "2026-12-02" } },
		{ action: "edit", id: taskId(1), set: { snoozedUntil: "2026-11-30" } },
	]);
	expect(fake.item(1).snoozedUntil).toBe("2026-11-30");
	// The row that came back does not have the cursor.
	expect(cursorTitle()).toBeUndefined();
});

it("finds the next Monday from any day, also from a Sunday and from a Monday", () => {
	expect(nextMonday("2026-12-01")).toBe("2026-12-07");
	// Sunday 6 December: the next day.
	expect(nextMonday("2026-12-06")).toBe("2026-12-07");
	// Monday 7 December: a week later, never the same day.
	expect(nextMonday("2026-12-07")).toBe("2026-12-14");
	expect(nextMonday("2026-12-28")).toBe("2027-01-04");
	expect(dayAfter("2026-12-31", 1)).toBe("2027-01-01");
});

it("opens the add form with n and the list of keys with ?", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	expect(container.querySelector(".task-add")).toBeNull();
	await press(FOCUS_KEYS.add);
	const title = container.querySelector<HTMLInputElement>(".task-add input")!;
	expect(document.activeElement).toBe(title);
	await click(named("Cancel"));
	expect(container.querySelector(".task-add")).toBeNull();
	// The Add task button still opens the form.
	await click(named("Add task"));
	expect(container.querySelector(".task-add")).not.toBeNull();
	await click(named("Cancel"));

	expect(container.querySelector(".focus-help")).toBeNull();
	await press(FOCUS_KEYS.help);
	const help = container.querySelector(".focus-help")!;
	expect(help.getAttribute("aria-label")).toBe("Keyboard shortcuts");
	for (const expected of [
		"z",
		"j / k or the arrow keys",
		"Enter",
		"x",
		"s then t or m",
		"d",
		"a",
		"c",
		"#",
		"e",
		"n",
		"?",
	])
		expect([...help.querySelectorAll("kbd")].map((entry) => entry.textContent)).toContain(expected);
	await press(FOCUS_KEYS.help);
	expect(container.querySelector(".focus-help")).toBeNull();
	// The button does the same, for a reader with no keyboard.
	const toggle = [...container.querySelectorAll<HTMLElement>("button")].find((entry) =>
		entry.textContent?.startsWith("Keyboard shortcuts"),
	)!;
	expect(toggle.getAttribute("aria-expanded")).toBe("false");
	await click(toggle);
	expect(container.querySelector(".focus-help")).not.toBeNull();
	expect(toggle.getAttribute("aria-expanded")).toBe("true");
});

it("turns the keys off while a field has the focus", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	await press("j");
	expect(cursorTitle()).toBe(T.overdue);
	await click(named("Add task"));
	const title = container.querySelector<HTMLInputElement>(".task-add input")!;
	title.focus();
	for (const key of ["j", "x", "s", "d", "a", "c", "#", "e", "n", "?", "Enter"]) {
		const event = await press(key, title);
		expect(event.defaultPrevented).toBe(false);
	}
	expect(cursorTitle()).toBe(T.overdue);
	expect(fake.calls).toEqual([]);
	expect(container.querySelector(".focus-menu")).toBeNull();
	expect(container.querySelector(".focus-pane")).toBeNull();
	expect(container.querySelector(".focus-help")).toBeNull();
	// A button of the add form keeps its own keys too.
	expect((await press("x", named("Cancel")!)).defaultPrevented).toBe(false);
	expect(fake.calls).toEqual([]);
});

it("shows cards on a phone, with groups that close and a sheet of full-width actions", async () => {
	phoneLayout(true);
	const fake = portal(richStore());
	await render(fake.client);
	expect(container.querySelector("table")).toBeNull();
	const cards = container.querySelectorAll("ul.stack-cards > li.stack-card.focus-row");
	expect(cards.length).toBeGreaterThan(5);
	expect(container.querySelector("ul.focus-rows")).toBeNull();
	// A card has the done control and no row menus; its actions are in the sheet.
	expect(rowOf(T.overdue)!.querySelector(".focus-check")).not.toBeNull();
	expect(container.querySelector(".focus-actions")).toBeNull();
	// The header row stays in view on the Focus tab.
	expect(container.querySelector(".task-head")?.className).toContain("task-head-pinned");
	// Every group can close.
	expect(container.querySelectorAll(".focus-group-toggle")).toHaveLength(8);
	const toggle = [...container.querySelectorAll<HTMLElement>(".focus-group-toggle")].find((entry) =>
		entry.textContent?.startsWith("Next up"),
	)!;
	await click(toggle);
	expect(toggle.getAttribute("aria-expanded")).toBe("false");
	expect(rowOf(T.pinned)).toBeUndefined();
	await click(toggle);
	expect(rowOf(T.pinned)).toBeDefined();

	// A tap on a title opens the sheet.
	await click(rowOf(T.overdue)!.querySelector(".focus-title"));
	const sheet = container.querySelector<HTMLElement>('.sheet[role="dialog"]')!;
	expect(sheet.getAttribute("aria-label")).toBe("Task detail");
	expect(sheet.getAttribute("aria-modal")).toBe("true");
	expect(sheet.querySelector(".focus-pane-actions")).not.toBeNull();
	// The sheet has its own close button, so the detail does not add one.
	expect(named("Close", sheet.querySelector(".focus-pane")!)).toBeUndefined();
	await press("Escape", sheet);
	expect(container.querySelector(".sheet")).toBeNull();
	// The row that was opened has the cursor. With a keyboard on a phone, s opens the sheet,
	// where the snooze buttons are.
	expect(cursorTitle()).toBe(T.overdue);
	await press(FOCUS_KEYS.snooze);
	expect(container.querySelector(".sheet")).not.toBeNull();
	await click(named("Snooze until tomorrow", container.querySelector(".sheet")!));
	expect(fake.calls).toEqual([{ action: "edit", id: taskId(1), set: { snoozedUntil: "2026-12-02" } }]);
	await waitFor(() => expect(container.querySelector(".sheet")).toBeNull());
});

it("opens the detail as a sheet between the phone and the wide layout", async () => {
	phoneLayout(false, false);
	await render(portal(richStore()).client);
	expect(container.querySelector("ul.focus-rows")).not.toBeNull();
	await click(rowOf(T.overdue)!.querySelector(".focus-title"));
	expect(container.querySelector('.sheet[role="dialog"]')).not.toBeNull();
	expect(container.querySelector("aside.detail")).toBeNull();
});

it("reads only: a page with no session shows the groups and no control that writes", async () => {
	const fake = portal(richStore());
	await render(undefined, [], fake.client);
	expect(groups()[0]!.rows).toEqual([T.overdue]);
	expect(container.querySelector(".focus-check")).toBeNull();
	expect(container.querySelector(".focus-actions")).toBeNull();
	expect(container.querySelector("button.focus-chip")).toBeNull();
	expect(rowOf(T.unconfirmed)!.querySelector("span.focus-chip-unconfirmed")?.textContent).toBe(
		"Fri 4 Dec unconfirmed",
	);
	// The keys that write do nothing; the detail still opens, with no action.
	await press("j");
	await press(FOCUS_KEYS.done);
	await press(FOCUS_KEYS.edit);
	await press(FOCUS_KEYS.add);
	expect(container.querySelector(".task-add")).toBeNull();
	expect(container.querySelector(".focus-pane")).toBeNull();
	await press(FOCUS_KEYS.open);
	const pane = container.querySelector(".focus-pane")!;
	expect(pane.querySelector(".detail-title")?.textContent).toBe(T.overdue);
	expect(pane.querySelector(".focus-pane-actions")).toBeNull();
	expect(pane.querySelector("select")).toBeNull();
	expect(fake.calls).toEqual([]);
});

it("opens Mine with Other sources on from the footer link, and Mine when there is no focus view", async () => {
	const fake = portal(richStore(), { derived: 2 });
	await render(fake.client, ["mine", "other"]);
	expect(container.querySelector<HTMLInputElement>(".task-filter input")!.checked).toBe(true);
	expect(text()).toContain("A line in a file 1");
	expect(container.querySelector(".task-head")?.className).toBe("task-head");
	expect(container.querySelector(".task-head .stats")).toBeNull();
	await act(async () => root?.unmount());

	// A portal with no task store sends no focus view: the page opens on Mine, as before.
	const bare = (focusRoute: boolean) =>
		({
			get: async (): Promise<ApiResult> => ({
				kind: "ok",
				body: {
					generatedAt: NOW.toISOString(),
					tiles: {
						tasks: {
							state: "ok",
							readAt: NOW.toISOString(),
							data: { tasks: [], sources: [], omitted: 0, projectsTruncated: false },
						},
					},
				},
			}),
			taskAction: async (): Promise<ApiResult> => ({ kind: "ok", body: {} }),
			focusRoute,
		}) as unknown as SessionClient;
	container = document.createElement("div");
	document.body.replaceChildren(container);
	await render(bare(false));
	expect(container.querySelector('.tabs a[aria-current="page"]')?.textContent).toBe("Mine0");
	expect(container.querySelector(".task-toolbar")).not.toBeNull();
	await act(async () => root?.unmount());
	// The Focus route on such a portal says why it is empty and links to Mine.
	container = document.createElement("div");
	document.body.replaceChildren(container);
	await render(bare(true), ["focus"]);
	expect(text()).toContain("The focus view needs the task store.");
	expect(container.querySelector('.empty a[href="#/tasks/mine"]')).not.toBeNull();
});

it("names the owner of a row", () => {
	const row = (ownerClass: "self" | "other" | "unknown", counterparty: string | null) =>
		({ ownerClass, counterparty }) as Parameters<typeof focusOwnerText>[0];
	expect(focusOwnerText(row("self", null))).toBe("me");
	expect(focusOwnerText(row("unknown", null))).toBe("unknown");
	expect(focusOwnerText(row("other", "Seyi"))).toBe("Seyi");
	expect(focusOwnerText(row("other", null))).toBe("someone else");
	expect(lagosCalendarDate(NOW)).toBe(TODAY);
});

it("keeps the row away while its write is on its way and until the new list is shown", async () => {
	const writes: Array<() => void> = [];
	const reads: Array<() => void> = [];
	let holdReads = false;
	const fake = portal(richStore(), {
		gate: () => new Promise<void>((resolve) => writes.push(resolve)),
		readGate: () => (holdReads ? new Promise<void>((resolve) => reads.push(resolve)) : Promise.resolve()),
	});
	await render(fake.client);
	const stats = () => [...container.querySelectorAll(".task-head .stat")].map((stat) => stat.textContent);
	const mineCount = () => container.querySelector('.tabs a[href="#/tasks/mine"] .tab-count')?.textContent;
	expect(mineCount()).toBe("7");
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	// A second Done sends the first one now. Its write has no answer yet.
	await click(inRow(T.today, `Mark ${T.today} done`));
	expect(fake.calls).toEqual([{ action: "complete", id: taskId(1) }]);
	const away = () => {
		expect(rowOf(T.overdue)).toBeUndefined();
		expect(rowOf(T.today)).toBeUndefined();
		expect(stats().slice(0, 2)).toEqual(["0Overdue", "0Due today"]);
		expect(stats()[3]).toBe("4Open for me");
		expect(mineCount()).toBe("5");
		expect(container.querySelector(`button[aria-label="Mark ${T.overdue} done"]`)).toBeNull();
	};
	away();
	// The write is stored, and the read that follows it has no answer yet: the old list still has the row.
	holdReads = true;
	await act(async () => {
		for (const release of writes.splice(0)) release();
	});
	await waitFor(() => expect(reads.length).toBeGreaterThan(0));
	expect(fake.item(1).status).toBe("done");
	away();
	// The page is still busy, so no other row can be changed on the old list either.
	expect((inRow(T.chase, `Mark ${T.chase} done`) as HTMLButtonElement).disabled).toBe(true);
	await press("j");
	await press(FOCUS_KEYS.done);
	expect(rowOf(T.chase)).toBeDefined();
	// The new list is shown: the first row is gone for good and the second one still waits.
	holdReads = false;
	await act(async () => {
		for (const release of reads.splice(0)) release();
	});
	await waitFor(() => expect((inRow(T.chase, `Mark ${T.chase} done`) as HTMLButtonElement).disabled).toBe(false));
	away();
	expect(named("Undo")).toBeDefined();
	expect(fake.calls).toEqual([{ action: "complete", id: taskId(1) }]);
});

it("keeps a done row away when the read after its write fails, until Read again gives the new list", async () => {
	const fake = portal(richStore());
	const get = fake.client.get;
	let offline = false;
	let reads = 0;
	(fake.client as { get: SessionClient["get"] }).get = async (path) => {
		reads += 1;
		return offline ? { kind: "error", message: "The portal did not answer." } : get(path);
	};
	await render(fake.client);
	const mineCount = () => container.querySelector('.tabs a[href="#/tasks/mine"] .tab-count')?.textContent;
	expect(mineCount()).toBe("7");
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	offline = true;
	const before = reads;
	// A second Done sends the first one now. The write is stored, and the read after it fails.
	await click(inRow(T.today, `Mark ${T.today} done`));
	await waitFor(() => expect(reads).toBeGreaterThan(before));
	const alert = () => container.querySelector('.task-header-actions [role="alert"]');
	await waitFor(() => expect(alert()?.textContent).toContain("the list could not be read again"));
	expect(fake.item(1).status).toBe("done");
	expect(dataStore.get("/v1/tasks").status).toBe("error");
	// The old list still has the row. It stays away, in the tab, the counts and the controls.
	expect(rowOf(T.overdue)).toBeUndefined();
	expect(container.querySelector(`button[aria-label="Mark ${T.overdue} done"]`)).toBeNull();
	expect(mineCount()).toBe("5");
	// The page is not busy: another row can be changed.
	expect((inRow(T.chase, `Mark ${T.chase} done`) as HTMLButtonElement).disabled).toBe(false);
	// The read fails again: nothing changes.
	await click(named("Read again"));
	expect(rowOf(T.overdue)).toBeUndefined();
	expect(alert()).not.toBeNull();
	// The read works: the new list has no such row, and the alert goes.
	offline = false;
	await click(named("Read again"));
	await waitFor(() => expect(alert()).toBeNull());
	expect(rowOf(T.overdue)).toBeUndefined();
	expect(mineCount()).toBe("5");
	expect(fake.calls).toEqual([{ action: "complete", id: taskId(1) }]);
});

it("sends nothing more when the time of the first Done ends after a second Done", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const settle = async (ms: number) =>
		act(async () => {
			await vi.advanceTimersByTimeAsync(ms);
		});
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	await settle(3_000);
	await click(inRow(T.today, `Mark ${T.today} done`));
	await settle(10);
	expect(fake.calls).toEqual([{ action: "complete", id: taskId(1) }]);
	// 6.5 seconds after the first Done: its time is over, and it was sent one time only.
	await settle(3_500);
	expect(fake.calls).toHaveLength(1);
	expect(named("Undo")).toBeDefined();
	// 6 seconds after the second Done.
	await settle(3_000);
	expect(fake.calls).toEqual([
		{ action: "complete", id: taskId(1) },
		{ action: "complete", id: taskId(2) },
	]);
	await settle(FOCUS_UNDO_MS * 2);
	expect(fake.calls).toHaveLength(2);
	expect(rowOf(T.overdue)).toBeUndefined();
	expect(rowOf(T.today)).toBeUndefined();
});

it("shows the alert and the row again when a change that was sent on page hide is refused", async () => {
	const fake = portal(richStore(), { refuse: () => "The task service refused the change." });
	await render(fake.client);
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
	onTestFinished(() => {
		delete (document as { visibilityState?: unknown }).visibilityState;
	});
	// The page is hidden and then closed: the one held change is sent one time.
	await act(async () => {
		document.dispatchEvent(new Event("visibilitychange"));
		window.dispatchEvent(new Event("pagehide"));
	});
	expect(fake.sent).toEqual([{ body: { action: "complete", id: taskId(1) }, keepalive: true }]);
	await waitFor(() =>
		expect(container.querySelector('.focus [role="alert"]')?.textContent).toBe(
			"The task service refused the change.",
		),
	);
	await waitFor(() => expect(rowOf(T.overdue)).toBeDefined());
	expect(fake.item(1).status).toBe("todo");
	expect(fake.sent).toHaveLength(1);
});

it("brings the row back with no alert when the session ended before the delayed write", async () => {
	const fake = portal(richStore(), { signedOut: () => true });
	await render(fake.client);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	await act(async () => {
		await vi.advanceTimersByTimeAsync(FOCUS_UNDO_MS + 50);
	});
	expect(fake.calls).toEqual([{ action: "complete", id: taskId(1) }]);
	expect(rowOf(T.overdue)).toBeDefined();
	expect(container.querySelector('[role="alert"]')).toBeNull();
	expect(container.querySelector(".focus-notice")).toBeNull();
	expect(fake.item(1).status).toBe("todo");
	// Nothing is sent a second time.
	await act(async () => {
		await vi.advanceTimersByTimeAsync(FOCUS_UNDO_MS * 2);
	});
	expect(fake.calls).toHaveLength(1);
});

it("shows the result of a write, not the answer of a read that started before it", async () => {
	const reads: Array<() => void> = [];
	let holdReads = false;
	const fake = portal(richStore(), {
		readGate: () => (holdReads ? new Promise<void>((resolve) => reads.push(resolve)) : Promise.resolve()),
	});
	await render(fake.client);
	// A periodic read starts and takes the list as it is now. Its answer is slow.
	holdReads = true;
	let periodic: Promise<void> | undefined;
	await act(async () => {
		periodic = dataStore.refresh("/v1/tasks");
	});
	expect(reads).toHaveLength(1);
	// A second periodic read joins the first one.
	expect(dataStore.refresh("/v1/tasks")).toBe(periodic);
	holdReads = false;
	await click(inRow(T.unconfirmed, "Fri 4 Dec unconfirmed"));
	expect(fake.item(13).dueAuthority).toBe("human");
	// The old answer arrives. The page then reads again, and shows the confirmed date.
	await act(async () => {
		for (const release of reads.splice(0)) release();
		await periodic;
	});
	await waitFor(() => expect(rowOf(T.unconfirmed)!.querySelector(".focus-chip-unconfirmed")).toBeNull());
	expect(rowOf(T.unconfirmed)!.querySelector(".focus-reason")?.textContent).toBe("Due in 3 days");
});

it("undoes a Done, a Drop or a snooze with z, and never while a field has the focus", async () => {
	const fake = portal(richStore());
	await render(fake.client);
	// Nothing to undo: the key is left alone.
	expect((await press(FOCUS_KEYS.undo)).defaultPrevented).toBe(false);
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	// In a field the key is a letter.
	await click(named("Add task"));
	const field = container.querySelector<HTMLInputElement>(".task-add input")!;
	expect((await press(FOCUS_KEYS.undo, field)).defaultPrevented).toBe(false);
	expect(rowOf(T.overdue)).toBeUndefined();
	await click(named("Cancel"));
	// A held key is not a press.
	await act(async () => {
		document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "z", repeat: true, bubbles: true }));
	});
	expect(rowOf(T.overdue)).toBeUndefined();
	expect((await press(FOCUS_KEYS.undo)).defaultPrevented).toBe(true);
	expect(rowOf(T.overdue)).toBeDefined();
	expect(fake.calls).toEqual([]);
	expect(container.querySelector(".focus-notice")).toBeNull();
	expect(named("Undo")).toBeUndefined();
	// A drop.
	await click(inRow(T.today, "More actions"));
	await click(named("Drop", container.querySelector(".focus-menu")!));
	expect(named("Undo")!.getAttribute("title")).toBe("Undo (z)");
	await press(FOCUS_KEYS.undo);
	expect(rowOf(T.today)).toBeDefined();
	expect(fake.calls).toEqual([]);
	// A snooze: z sends the edit that puts the earlier day back. It works with the detail open too.
	await click(inRow(T.today, "Snooze"));
	await click(named("Tomorrow t", container.querySelector(".focus-menu")!));
	await waitFor(() => expect(rowOf(T.today)).toBeUndefined());
	await click(rowOf(T.chase)!.querySelector(".focus-title"));
	await press(FOCUS_KEYS.undo, container.querySelector(".focus-pane")!);
	await waitFor(() => expect(rowOf(T.today)).toBeDefined());
	expect(fake.calls).toEqual([
		{ action: "edit", id: taskId(2), set: { snoozedUntil: "2026-12-02" } },
		{ action: "edit", id: taskId(2), set: { snoozedUntil: null } },
	]);
	// The chased notice has nothing to undo.
	await click(named("Chased", container.querySelector(".focus-pane")!));
	await waitFor(() =>
		expect(container.querySelector(".focus-live")?.textContent).toBe("Marked as chased. Hidden for 2 days."),
	);
	expect((await press(FOCUS_KEYS.undo)).defaultPrevented).toBe(false);
	expect(fake.calls).toHaveLength(3);
});

it("shows a refused Done on the tab that the user went to, also beside an open detail", async () => {
	const fake = portal(richStore(), { refuse: (body) => (body.action === "complete" ? "Refused." : undefined) });
	await render(fake.client, ["mine"]);
	// A detail is open on Mine.
	await click(named(T.today));
	expect(container.querySelector(".task-detail")).not.toBeNull();
	await show(fake.client, []);
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	// Leaving the Focus tab sends the Done. It is refused.
	await show(fake.client, ["mine"]);
	await waitFor(() => expect(container.querySelector('.screen-header [role="alert"]')?.textContent).toBe("Refused."));
	// The alert is about another row, so the open detail does not show it.
	expect(container.querySelectorAll('[role="alert"]')).toHaveLength(1);
	expect(container.querySelector('.task-detail [role="alert"]')).toBeNull();
	expect(text()).toContain(T.overdue);
	expect(fake.item(1).status).toBe("todo");
	// A change behind a refused Done: the Done goes first, and the page says that the change was not sent.
	await show(fake.client, []);
	await waitFor(() => expect(rowOf(T.overdue)).toBeDefined());
	await click(inRow(T.overdue, `Mark ${T.overdue} done`));
	await click(inRow(T.unconfirmed, "Fri 4 Dec unconfirmed"));
	await waitFor(() =>
		expect(container.querySelector('.focus [role="alert"]')?.textContent).toBe(
			"Refused. Your other change was not sent.",
		),
	);
	expect(fake.item(13).dueAuthority).toBe("candidate");
});
