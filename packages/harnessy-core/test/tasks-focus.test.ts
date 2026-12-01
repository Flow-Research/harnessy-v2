import { describe, expect, it } from "vitest";

import {
	actionFromStoredTask,
	buildFocus,
	classifyTaskOwner,
	FOCUS_GROUPS,
	type Focus,
	type FocusGroup,
	focusReason,
	ownerIsSelf,
} from "../src/jarvis/tasks/index.ts";
import { scoreAction } from "../src/jarvis/tasks/priority.ts";
import { realisticStore, storedTask, storeOf, taskId } from "./support/tasks-focus-fixture.ts";

// 10:00 in Africa/Lagos on 1 December 2026.
const at = new Date("2026-12-01T09:00:00.000Z");
const me = ["Julian Duru"];
const focusOf = (items: Parameters<typeof storeOf>[0], when = at, ownerNames = me) =>
	buildFocus(storeOf(items), when, { ownerNames });
const ids = (focus: Focus, group: FocusGroup) => focus.groups[group].map((row) => Number(row.id.slice(-4)));
const groupOf = (focus: Focus, n: number) =>
	FOCUS_GROUPS.filter((group) => focus.groups[group].some((row) => row.id === taskId(n)));
const rowOf = (focus: Focus, n: number) =>
	FOCUS_GROUPS.flatMap((group) => focus.groups[group]).find((row) => row.id === taskId(n))!;

describe("actionFromStoredTask", () => {
	it("classifies the owner by name, first name and null-owner rules", () => {
		expect(ownerIsSelf("  julian duru ", me)).toBe(true);
		expect(ownerIsSelf("Julian", me)).toBe(true);
		expect(ownerIsSelf("Julian Duru", ["julian"])).toBe(true);
		expect(ownerIsSelf("Julian Smith", me)).toBe(false);
		expect(ownerIsSelf("Seyi", me)).toBe(false);
		expect(ownerIsSelf("Julian", [])).toBe(false);
		const owner = (over: Parameters<typeof storedTask>[1]) => classifyTaskOwner(storedTask(1, over), me);
		expect(owner({ owner: "JULIAN" })).toBe("self");
		expect(owner({ owner: "Seyi" })).toBe("other");
		expect(owner({ sourceKind: "brief" })).toBe("self");
		expect(owner({ sourceKind: "native" })).toBe("self");
		expect(owner({ sourceKind: "meeting" })).toBe("unknown");
		expect(owner({ sourceKind: "brief", kind: "followup" })).toBe("unknown");
		expect(owner({ kind: "followup", waitingOn: "Seyi" })).toBe("other");
		expect(owner({ kind: "followup", status: "waiting" })).toBe("other");
		expect(owner({ kind: "followup", owner: "Julian", waitingOn: "Seyi" })).toBe("self");
	});

	it("gives the spec-v3 points for stored fields", () => {
		const score = (over: Parameters<typeof storedTask>[1]) => {
			const task = storedTask(1, { createdAt: "2026-11-28T09:00:00.000Z", ...over });
			const result = scoreAction(actionFromStoredTask(task, me), at, "unavailable", "unavailable");
			return [result.points, result.quadrant, result.computed] as const;
		};
		const none = { deadline: 0, calendar: 0, email: 0, dependency: 0, effort: 0, ownership: 0, context: 0, age: 0 };
		// The user's brief task with no date: owner 250 + plan 80.
		expect(score({ sourceKind: "brief" })).toEqual([{ ...none, ownership: 250, context: 80 }, "Q4", 9670]);
		// The same task, confirmed date 3 days ago: deadline 700. The date makes it urgent.
		expect(score({ sourceKind: "brief", due: "2026-11-28" })).toEqual([
			{ ...none, deadline: 700, ownership: 250, context: 80 },
			"Q3",
			6469,
		]);
		// A date stored before `dueAuthority` existed counts as confirmed.
		expect(score({ sourceKind: "brief", due: "2026-11-28", dueAuthority: null })[2]).toBe(6469);
		// A candidate date earns no points and no urgency.
		expect(score({ sourceKind: "brief", due: "2026-11-28", dueAuthority: "candidate" })).toEqual([
			{ ...none, ownership: 250, context: 80 },
			"Q4",
			9670,
		]);
		// A meeting item of the user, important, due today, three weeks old: 700 + 250 + 180 + 30.
		expect(
			score({
				sourceKind: "meeting",
				owner: "Julian",
				due: "2026-12-01",
				importance: "I2",
				createdAt: "2026-11-10T09:00:00.000Z",
			}),
		).toEqual([{ ...none, deadline: 700, ownership: 250, context: 180, age: 30 }, "Q1", 1339]);
		// Important with no date: Q2.
		expect(score({ sourceKind: "native", importance: "I1" })).toEqual([
			{ ...none, ownership: 250, context: 80 },
			"Q2",
			4669,
		]);
		// A follow-up the user owns that waits on someone is a chase: 100.
		expect(score({ kind: "followup", owner: "Julian", waitingOn: "Seyi", due: "2026-12-02" })).toEqual([
			{ ...none, deadline: 700, ownership: 100, context: 80 },
			"Q3",
			6619,
		]);
		// Another person's item earns no points, even when it is late.
		expect(score({ sourceKind: "meeting", owner: "Seyi", due: "2026-11-25" })).toEqual([none, "Q4", 10000]);
		// A source that is not a meeting, the brief or native supplies no context points.
		expect(score({ sourceKind: "reminders", owner: "Julian" })[0]).toEqual({ ...none, ownership: 250 });
	});
});

describe("buildFocus", () => {
	it("returns empty groups and zero counts for an empty store", () => {
		const focus = focusOf([]);
		expect(focus).toMatchObject({ revision: 41, day: "2026-12-01", dueTomorrow: [] });
		expect(Object.values(focus.groups).flat()).toEqual([]);
		expect(focus.counts).toEqual({
			overdue: 0,
			dueToday: 0,
			chase: 0,
			nextUp: 0,
			needsAttention: 0,
			new: 0,
			snoozed: 0,
			open: 0,
		});
	});

	it("puts each item in the first group that matches, and never in two", () => {
		const focus = focusOf([
			storedTask(1, { due: "2026-11-28" }),
			storedTask(2, { due: "2026-12-01" }),
			storedTask(3, { owner: "Seyi", due: "2026-11-26" }),
			storedTask(4, { due: "2026-12-05" }),
			storedTask(5, {}),
			storedTask(6, { sourceKind: "meeting" }),
			storedTask(7, { owner: "Seyi" }),
			storedTask(8, { owner: "Seyi", due: "2026-12-09", dueAuthority: "candidate" }),
			storedTask(9, { owner: "Seyi", due: "2026-12-09", createdAt: "2026-11-30T12:00:00.000Z" }),
			storedTask(10, { owner: "Seyi", due: "2026-12-09" }),
			storedTask(11, { status: "done", due: "2026-11-01" }),
			storedTask(12, { status: "dropped", due: "2026-11-01" }),
			storedTask(13, { status: "doing", due: "2026-11-30" }),
		]);
		expect(ids(focus, "overdue")).toEqual([1, 13]);
		expect(ids(focus, "dueToday")).toEqual([2]);
		expect(ids(focus, "chase")).toEqual([3]);
		expect(ids(focus, "nextUp")).toEqual([4, 5]);
		expect(ids(focus, "needsAttention")).toEqual([6, 7, 8]);
		expect(ids(focus, "new")).toEqual([9]);
		// Item 10 is another person's, dated in the future and not new: it is in no group.
		expect(groupOf(focus, 10)).toEqual([]);
		const all = Object.values(focus.groups).flat();
		expect(new Set(all.map((row) => row.id)).size).toBe(all.length);
		expect(focus.counts).toMatchObject({ open: 11, snoozed: 0, overdue: 2, chase: 1, nextUp: 2, new: 1 });
		expect(focus.groups.needsAttention.map((row) => [row.needs, row.reason])).toEqual([
			["owner", "Owner unknown"],
			["date", "No date for 11 days"],
			["confirm-date", "Date unconfirmed"],
		]);
		expect(focus.groups.overdue.map((row) => row.reason)).toEqual(["Overdue 3 days", "Overdue 1 day"]);
		expect(focus.groups.dueToday[0]).toMatchObject({ reasonCode: "due_today", reason: "Due today", daysLate: 0 });
		expect(focus.groups.chase[0]).toMatchObject({
			reason: "Seyi is 5 days late",
			daysLate: 5,
			dateConfirmed: true,
			ownerClass: "other",
			chaseCount: 0,
			chasedAt: null,
		});
		expect(focus.groups.nextUp.map((row) => row.reason)).toEqual(["Due in 4 days", "Yours"]);
		expect(focus.groups.new[0]).toMatchObject({ isNew: true, reason: "Added yesterday" });
	});

	it("uses the Africa/Lagos day: 23:30 UTC is already the next day", () => {
		const items = [storedTask(1, { due: "2026-12-01" })];
		const before = focusOf(items, new Date("2026-12-01T22:30:00.000Z"));
		expect(before.day).toBe("2026-12-01");
		expect(ids(before, "dueToday")).toEqual([1]);
		const after = focusOf(items, new Date("2026-12-01T23:30:00.000Z"));
		expect(after.day).toBe("2026-12-02");
		expect(ids(after, "dueToday")).toEqual([]);
		expect(after.groups.overdue[0]).toMatchObject({ daysLate: 1, reason: "Overdue 1 day" });
		expect(after.snapshotId).not.toBe(before.snapshotId);
	});

	it("keeps a snoozed item out of every group until its day, and counts it", () => {
		const items = [
			storedTask(1, { due: "2026-11-28", snoozedUntil: "2026-12-03" }),
			storedTask(2, { owner: "Seyi", due: "2026-11-28", snoozedUntil: "2026-12-02" }),
			storedTask(3, { due: "2026-11-28", snoozedUntil: "2026-12-01" }),
		];
		const focus = focusOf(items);
		expect(ids(focus, "overdue")).toEqual([3]);
		expect(Object.values(focus.groups).flat()).toHaveLength(1);
		expect(focus.counts).toMatchObject({ snoozed: 2, open: 3, overdue: 1, chase: 0 });
		expect(ids(focusOf(items, new Date("2026-12-02T09:00:00.000Z")), "chase")).toEqual([2]);
	});

	it("gives a candidate date no urgency: it asks for confirmation, or it is an unconfirmed chase", () => {
		const candidate = { dueAuthority: "candidate" } as const;
		const fill = Array.from({ length: 7 }, (_, i) => storedTask(20 + i, { sourceKind: "meeting", owner: "Julian" }));
		const focus = focusOf([
			storedTask(1, { due: "2026-11-25", ...candidate }),
			storedTask(2, { owner: "Seyi", due: "2026-11-25", ...candidate }),
			storedTask(3, { sourceKind: "meeting", due: "2026-11-25", ...candidate }),
			...fill,
		]);
		expect(ids(focus, "overdue")).toEqual([]);
		expect(ids(focus, "dueToday")).toEqual([]);
		expect(focus.groups.chase).toHaveLength(1);
		expect(focus.groups.chase[0]).toMatchObject({
			id: taskId(2),
			dateConfirmed: false,
			dueAuthority: "candidate",
			reason: "Seyi is 6 days late, date unconfirmed",
		});
		// Seven meeting items of the user rank above the native item, so item 1 is past the Next up limit.
		expect(ids(focus, "nextUp")).toEqual([20, 21, 22, 23, 24, 25, 26]);
		expect(rowOf(focus, 1)).toMatchObject({ needs: "confirm-date", quadrant: "Q4", effectivePriority: 9660 });
		// An unknown owner comes before the date question.
		expect(rowOf(focus, 3)).toMatchObject({ needs: "owner" });
		// Inside the limit, a candidate date of the user stays in Next up.
		expect(groupOf(focusOf([storedTask(1, { due: "2026-11-25", ...candidate })]), 1)).toEqual(["nextUp"]);
	});

	it("lets an active pin win and ignores an expired pin", () => {
		const pin = (pinExpiresAt: string | null) => ({ manualPriority: 5, pinExpiresAt });
		const focus = focusOf([
			storedTask(1, { sourceKind: "meeting", owner: "Julian" }),
			storedTask(2, pin("2026-12-08T09:00:00.000Z")),
			storedTask(3, pin("2026-12-01T08:59:59.000Z")),
			storedTask(4, pin(null)),
		]);
		expect(ids(focus, "nextUp")).toEqual([2, 4, 1, 3]);
		expect(focus.groups.nextUp.map((row) => [row.pinned, row.effectivePriority, row.computedPriority])).toEqual([
			[true, 5, 9660],
			[true, 5, 9660],
			[false, 9560, 9560],
			[false, 9660, 9660],
		]);
		expect(focus.groups.nextUp.map((row) => row.reason)).toEqual([
			"Pinned until 8 Dec",
			"Pinned",
			"Yours, from a meeting",
			"Yours",
		]);
	});

	it("limits Next up to 7 and keeps the true total in counts", () => {
		const focus = focusOf(Array.from({ length: 10 }, (_, i) => storedTask(i + 1, { sourceKind: "brief" })));
		expect(ids(focus, "nextUp")).toEqual([1, 2, 3, 4, 5, 6, 7]);
		expect(focus.counts.nextUp).toBe(10);
		// The rest has no date, so it asks for one.
		expect(ids(focus, "needsAttention")).toEqual([8, 9, 10]);
		expect(focus.groups.needsAttention.every((row) => row.needs === "date")).toBe(true);
	});

	it("asks another owner's undated follow-up for a date only after 7 days", () => {
		const followup = { kind: "followup", owner: "Seyi" } as const;
		const focus = focusOf([
			storedTask(1, { ...followup, createdAt: "2026-11-23T09:00:00.000Z" }),
			storedTask(2, { ...followup, createdAt: "2026-11-24T09:00:00.000Z" }),
			storedTask(3, { owner: "Seyi", createdAt: "2026-11-28T09:00:00.000Z" }),
		]);
		expect(ids(focus, "needsAttention")).toEqual([1, 3]);
		expect(rowOf(focus, 1)).toMatchObject({ needs: "date", ageDays: 8, reason: "No date for 8 days" });
		expect(groupOf(focus, 2)).toEqual([]);
	});

	it("marks rows created since the start of yesterday in Lagos", () => {
		const focus = focusOf([
			// 23:30 UTC on 29 November is 00:30 on 30 November in Lagos: yesterday.
			storedTask(1, { due: "2026-11-28", createdAt: "2026-11-29T23:30:00.000Z" }),
			storedTask(2, { due: "2026-11-28", createdAt: "2026-11-29T22:30:00.000Z" }),
			storedTask(3, { owner: "Seyi", due: "2026-12-20", createdAt: "2026-12-01T08:00:00.000Z" }),
		]);
		expect(focus.groups.overdue.map((row) => row.isNew)).toEqual([true, false]);
		expect(focus.groups.new).toHaveLength(1);
		expect(focus.groups.new[0]).toMatchObject({ id: taskId(3), reason: "Added today", sinceMorning: true });
	});

	it("sorts each group by its rule and breaks ties on the ID", () => {
		const items = [
			storedTask(4, { due: "2026-11-28" }),
			storedTask(3, { due: "2026-11-28" }),
			storedTask(2, { due: "2026-11-20" }),
			storedTask(1, { due: "2026-11-28", importance: "I1" }),
			storedTask(8, { owner: "Seyi", due: "2026-11-30" }),
			storedTask(7, { owner: "Abiola", due: "2026-11-20" }),
			storedTask(6, { owner: "Bashir", due: "2026-11-30" }),
			storedTask(12, {}),
			storedTask(11, {}),
			storedTask(10, { createdAt: "2026-11-19T09:00:00.000Z" }),
			storedTask(22, { sourceKind: "meeting" }),
			storedTask(21, { sourceKind: "meeting" }),
			storedTask(20, { sourceKind: "meeting", createdAt: "2026-11-25T09:00:00.000Z" }),
			storedTask(32, { owner: "Seyi", due: "2027-01-01", createdAt: "2026-12-01T06:00:00.000Z" }),
			storedTask(31, { owner: "Seyi", due: "2027-01-01", createdAt: "2026-12-01T06:00:00.000Z" }),
			storedTask(30, { owner: "Seyi", due: "2027-01-01", createdAt: "2026-12-01T08:00:00.000Z" }),
		];
		const focus = focusOf(items);
		// Days late first, then the rank (the important item), then the ID.
		expect(ids(focus, "overdue")).toEqual([2, 1, 3, 4]);
		expect(ids(focus, "chase")).toEqual([7, 6, 8]);
		// The same rank: the oldest item first, then the ID.
		expect(ids(focus, "nextUp")).toEqual([10, 11, 12]);
		// The oldest first.
		expect(ids(focus, "needsAttention")).toEqual([21, 22, 20]);
		// The newest first.
		expect(ids(focus, "new")).toEqual([30, 31, 32]);
		// The order of the stored items does not change the result.
		expect(focusOf([...items].reverse()).groups).toEqual(focus.groups);
	});

	it("gives the same snapshot ID for the same inputs, and a new one for a new revision, day or owner list", () => {
		const items = [storedTask(1, { due: "2026-11-28" })];
		const a = buildFocus(storeOf(items), at, { ownerNames: me });
		const b = buildFocus(storeOf(items), new Date("2026-12-01T15:00:00.000Z"), { ownerNames: ["julian duru "] });
		expect(a.snapshotId).toMatch(/^[a-f0-9]{64}$/u);
		expect(b.snapshotId).toBe(a.snapshotId);
		expect({ ...b, evaluatedAt: a.evaluatedAt }).toEqual(a);
		const other = (focus: Focus) => expect(focus.snapshotId).not.toBe(a.snapshotId);
		other(buildFocus(storeOf(items, 42), at, { ownerNames: me }));
		other(buildFocus(storeOf(items), new Date("2026-12-02T09:00:00.000Z"), { ownerNames: me }));
		other(buildFocus(storeOf(items), at, { ownerNames: [...me, "JD"] }));
		other(buildFocus(storeOf(items), at, { ownerNames: me, policyVersion: "test-2" }));
	});

	it("does not change the store it reads", () => {
		const store = storeOf([storedTask(1, { due: "2026-11-28", manualPriority: 3 })]);
		const before = JSON.stringify(store);
		buildFocus(store, at, { ownerNames: me });
		expect(JSON.stringify(store)).toBe(before);
		expect(store.items[0]!.priority).toBe(101);
	});

	it("builds every reason phrase in one function", () => {
		expect(focusReason("overdue", { days: 3 })).toBe("Overdue 3 days");
		expect(focusReason("due_soon", { days: 1 })).toBe("Due tomorrow");
		expect(focusReason("other_late", { days: 5, owner: "Seyi" })).toBe("Seyi is 5 days late");
		expect(focusReason("other_late", { days: 1, owner: null })).toBe("1 day late");
		expect(focusReason("pinned", { until: "2026-12-08" })).toBe("Pinned until 8 Dec");
		expect(focusReason("no_date", { days: 9 })).toBe("No date for 9 days");
		expect(focusReason("no_date")).toBe("No date");
		expect(focusReason("yours_brief")).toBe("Yours, from the daily brief");
	});
});

describe("buildFocus on a store like the real one", () => {
	it("gives a sensible focus when no item has a due date", () => {
		const focus = buildFocus(realisticStore(), at, { ownerNames: ["Julian Duru", "julian"] });
		expect(focus.counts).toEqual({
			overdue: 0,
			dueToday: 0,
			chase: 0,
			nextUp: 6,
			needsAttention: 6,
			new: 1,
			snoozed: 0,
			open: 16,
		});
		// The two meeting items of the user (request, 180) rank above the four brief tasks (plan, 80).
		expect(ids(focus, "nextUp")).toEqual([12, 13, 1, 2, 3, 4]);
		for (const n of [1, 2, 3, 4])
			expect(rowOf(focus, n)).toMatchObject({
				ownerClass: "self",
				owner: null,
				quadrant: "Q4",
				effectivePriority: 9670,
				reason: "Yours, from the daily brief",
			});
		expect(rowOf(focus, 12)).toMatchObject({ effectivePriority: 9570, reason: "Yours, from a meeting" });
		// Other people's undated follow-ups older than 7 days ask for a date.
		// The meeting item with no owner asks for an owner.
		expect(focus.groups.needsAttention.map((row) => [Number(row.id.slice(-4)), row.needs, row.reason])).toEqual([
			[5, "date", "No date for 11 days"],
			[6, "date", "No date for 11 days"],
			[7, "date", "No date for 11 days"],
			[10, "date", "No date for 11 days"],
			[14, "date", "No date for 11 days"],
			[15, "owner", "Owner unknown"],
		]);
		// Younger follow-ups of other people are in no group yet. The one added today is new.
		for (const n of [8, 9, 11]) expect(groupOf(focus, n)).toEqual([]);
		expect(ids(focus, "new")).toEqual([16]);
	});
});
