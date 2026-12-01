import type { StoredTask, StoredTaskSourceKind, TasksStore } from "../../src/jarvis/tasks/index.ts";

/** A stored task ID that sorts by `n`. */
export const taskId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

type Overrides = Partial<Omit<StoredTask, "source">> & { readonly sourceKind?: StoredTaskSourceKind };

/** One stored item. `n` gives the ID and the title; `over` sets the fields a test needs. */
export const storedTask = (n: number, over: Overrides = {}): StoredTask => {
	const { sourceKind = "native", ...fields } = over;
	const createdAt = fields.createdAt ?? "2026-11-20T09:00:00.000Z";
	return {
		id: taskId(n),
		title: `Item ${n}`,
		status: "todo",
		owner: null,
		due: null,
		project: null,
		priority: 100 + n,
		outcome: null,
		carriedFrom: null,
		fingerprint: null,
		source: {
			kind: sourceKind,
			path: null,
			line: null,
			displayRef: sourceKind === "brief" ? "brief 2026-11-28" : sourceKind === "meeting" ? "meeting note" : "list",
			briefDate: null,
		},
		createdAt,
		updatedAt: createdAt,
		kind: "task",
		waitingOn: null,
		link: null,
		resolvedAt: null,
		resolution: null,
		dueAuthority: fields.due ? "human" : null,
		snoozedUntil: null,
		chasedAt: null,
		chaseCount: 0,
		manualPriority: null,
		pinExpiresAt: null,
		importance: null,
		editedAt: null,
		captureKind: null,
		...fields,
	};
};

export const storeOf = (items: ReadonlyArray<StoredTask>, revision = 41): TasksStore => ({
	version: 1,
	revision,
	items,
});

/**
 * A store shaped like the real one on 1 December 2026: 16 open items, 12
 * follow-ups and 4 plain tasks, 11 from the brief, 4 from meetings and 1 added
 * by hand, and no due date. The titles and names are examples.
 */
export const realisticStore = (): TasksStore => {
	const old = "2026-11-20T09:15:00.000Z";
	const recent = "2026-11-28T10:19:42.903Z";
	const brief = { sourceKind: "brief" } as const;
	const meeting = { sourceKind: "meeting", kind: "followup" } as const;
	const waiting = { ...brief, kind: "followup", status: "waiting" } as const;
	return storeOf([
		storedTask(1, { ...brief, title: "Finish the funding review and restate the January target", createdAt: recent }),
		storedTask(2, { ...brief, title: "Close the Compound Bridge commercial response", createdAt: recent }),
		storedTask(3, { ...brief, title: "Resolve the outstanding capital and ownership answers", createdAt: recent }),
		storedTask(4, { ...brief, title: "Appoint the evaluation study lead, method and reviewer", createdAt: recent }),
		storedTask(5, { ...waiting, title: "Signed term sheet", owner: "Treegar Capital", createdAt: old }),
		storedTask(6, {
			...waiting,
			title: "Paystack payouts and the project-owner agent",
			owner: "Abiola",
			createdAt: old,
		}),
		storedTask(7, { ...waiting, title: "Dated roadmap and agent settings note", owner: "Seyi", createdAt: old }),
		storedTask(8, {
			...waiting,
			title: "Incoming Stripe payments and email setup",
			owner: "Bashir",
			createdAt: recent,
		}),
		storedTask(9, {
			...waiting,
			title: "Formal support options and spare-kit decision",
			owner: "Tjaart",
			createdAt: recent,
		}),
		storedTask(10, { ...waiting, title: "Contributor agreement draft", waitingOn: "Vazi Legal", createdAt: old }),
		storedTask(11, { ...waiting, title: "Machine-parts company profile", waitingOn: "Ugo", createdAt: recent }),
		storedTask(12, {
			...meeting,
			title: "Send the terminal specifications to Ugo",
			owner: "Julian Duru",
			createdAt: recent,
		}),
		storedTask(13, {
			...meeting,
			title: "Price incident support for Tjaart",
			owner: "Julian Duru",
			createdAt: recent,
		}),
		storedTask(14, { ...meeting, title: "Share repository access for the website", owner: "Seyi", createdAt: old }),
		storedTask(15, { ...meeting, title: "Decide the content-management tool", createdAt: recent }),
		storedTask(16, {
			kind: "followup",
			title: "Quote for the Lagos rack",
			owner: "Tjaart",
			createdAt: "2026-12-01T08:30:00.000Z",
		}),
	]);
};

/**
 * The same store after three dates are confirmed: one of the user's items is
 * 3 days overdue on 1 December 2026, one is due that day, and Seyi's roadmap
 * is 5 days late.
 */
export const realisticStoreWithDates = (): TasksStore => {
	const dates: Readonly<Record<string, string>> = {
		[taskId(1)]: "2026-11-28",
		[taskId(2)]: "2026-12-01",
		[taskId(7)]: "2026-11-26",
	};
	const store = realisticStore();
	return {
		...store,
		revision: 44,
		items: store.items.map((item) =>
			dates[item.id] === undefined ? item : { ...item, due: dates[item.id]!, dueAuthority: "human" as const },
		),
	};
};
