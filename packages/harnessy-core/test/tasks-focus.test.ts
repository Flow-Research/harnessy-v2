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
	it("matches an owner to the user by exact name, or by a first name in one direction only", () => {
		// Each row: the owner text, the configured names, and whether the owner is the user.
		const table: ReadonlyArray<readonly [string, ReadonlyArray<string>, boolean]> = [
			["  julian   DURU ", ["Julian Duru"], true],
			["Julian", ["Julian Duru"], true],
			["julian", ["julian"], true],
			["Julian Duru", ["julian"], false],
			["Julian Okafor", ["Julian Duru"], false],
			["Julian Okafor", ["Julian Duru", "julian"], false],
			["Julian Okafor", ["julian"], false],
			["Julian and Seyi", ["julian"], false],
			["Julian and Seyi", ["Julian Duru"], false],
			["Julian, Seyi", ["Julian Duru", "julian"], false],
			["Julian & Seyi", ["Julian Duru", "julian"], false],
			["Julian / Seyi", ["Julian Duru", "julian"], false],
			["Julian/Seyi", ["Julian Duru", "julian"], false],
			["Rapture and Destiny", ["rapture"], false],
			["Rapture and Destiny", ["Rapture and Destiny"], true],
			["Flow Research", ["flow"], false],
			["Flow", ["flow"], true],
			["Seyi", ["Julian Duru"], false],
			["Julian", [], false],
			["Duru", ["Julian Duru"], false],
			// Words that always mean the user.
			["me", ["Julian Duru"], true],
			["Me", [], true],
			["I", ["Julian Duru"], true],
			["myself", [], true],
			["Self", [], true],
			["Me and Seyi", ["Julian Duru"], false],
			// An initial with the other word in full.
			["Julian D.", ["Julian Duru"], true],
			["Julian D", ["Julian Duru"], true],
			["julian d.", ["Julian Duru"], true],
			["J. Duru", ["Julian Duru"], true],
			["J Duru", ["Julian Duru"], true],
			["Julian D.", ["Julian Chukwuma Duru"], true],
			["Julian O.", ["Julian Duru"], false],
			["J. Okafor", ["Julian Duru"], false],
			["S. Duru", ["Julian Duru"], false],
			["J. D.", ["Julian Duru"], false],
			["Julian Du", ["Julian Duru"], false],
			["Julian D.", ["julian"], false],
			["Julian D. and Seyi", ["Julian Duru"], false],
			["J. Duru, Seyi", ["Julian Duru"], false],
			// Punctuation, a leading "@" and one bracketed note at the end.
			["@julian", ["Julian Duru"], true],
			["@Julian Duru", ["Julian Duru"], true],
			["Julian Duru.", ["Julian Duru"], true],
			["Julian Duru,", ["Julian Duru"], true],
			["(Julian Duru)", ["Julian Duru"], false],
			["Julian Duru (CEO)", ["Julian Duru"], true],
			["Julian Duru [Flow Research]", ["Julian Duru"], true],
			["Julian (CEO)", ["Julian Duru"], true],
			["Julian Okafor (CEO)", ["Julian Duru"], false],
			["Julian Duru (CEO) and Seyi", ["Julian Duru"], false],
			["@julian", ["julian"], true],
			["@Julian Okafor", ["julian"], false],
			// Unicode: an accent typed as a separate mark, and full-width letters.
			["Jose\u0301", ["Jos\u00E9"], true],
			["Jos\u00E9 Silva", ["Jose\u0301 Silva"], true],
			["Jose\u0301", ["Jos\u00E9 Silva"], true],
			["Jose", ["Jos\u00E9"], false],
			["\uFF2A\uFF55\uFF4C\uFF49\uFF41\uFF4E", ["Julian Duru"], true],
		];
		for (const [owner, names, self] of table)
			expect([owner, names, ownerIsSelf(owner, names)]).toEqual([owner, names, self]);
	});

	it("classifies the owner by name and by the null-owner rules", () => {
		const owner = (over: Parameters<typeof storedTask>[1]) => classifyTaskOwner(storedTask(1, over), me);
		expect(owner({ owner: "JULIAN" })).toBe("self");
		expect(owner({ owner: "Seyi" })).toBe("other");
		expect(owner({ owner: "Julian and Seyi" })).toBe("other");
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
		expect(focus).toMatchObject({ revision: 41, day: "2026-12-01", dueTomorrow: [], warnings: [] });
		expect(Object.keys(focus.groups)).toEqual(FOCUS_GROUPS);
		expect(Object.values(focus.groups).flat()).toEqual([]);
		expect(focus.counts).toEqual({
			overdue: 0,
			dueToday: 0,
			chase: 0,
			nextUp: 0,
			needsAttention: 0,
			new: 0,
			waiting: 0,
			later: 0,
			snoozed: 0,
			open: 0,
			mineOpen: 0,
			unplaced: 0,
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
			storedTask(14, { owner: "Abiola", due: "2026-12-01" }),
			storedTask(15, { kind: "followup", waitingOn: "Vazi Legal", createdAt: "2026-11-27T09:00:00.000Z" }),
		]);
		expect(ids(focus, "overdue")).toEqual([1, 13]);
		expect(ids(focus, "dueToday")).toEqual([2]);
		expect(ids(focus, "chase")).toEqual([3]);
		expect(ids(focus, "nextUp")).toEqual([4, 5]);
		expect(ids(focus, "needsAttention")).toEqual([6, 7, 8]);
		expect(ids(focus, "new")).toEqual([9]);
		// Other people's items that are on track: dated today or later, or a young follow-up with no date.
		expect(ids(focus, "waiting")).toEqual([14, 10, 15]);
		expect(ids(focus, "later")).toEqual([]);
		const all = Object.values(focus.groups).flat();
		expect(new Set(all.map((row) => row.id)).size).toBe(all.length);
		expect(focus.counts).toEqual({
			overdue: 2,
			dueToday: 1,
			chase: 1,
			nextUp: 2,
			needsAttention: 3,
			new: 1,
			waiting: 3,
			later: 0,
			snoozed: 0,
			open: 13,
			mineOpen: 5,
			unplaced: 0,
		});
		expect(focus.groups.needsAttention.map((row) => [row.needs, row.reason])).toEqual([
			["owner", "Owner unknown"],
			["date", "No date for 11 days"],
			["confirm-date", "Date unconfirmed"],
		]);
		expect(focus.groups.waiting.map((row) => row.reason)).toEqual([
			"Waiting on Abiola, due today",
			"Waiting on Seyi, due 9 Dec",
			"Waiting on Vazi Legal, no date yet",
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

	it("places every open item that is not snoozed in exactly one group", () => {
		const owners = [
			{ owner: "Julian Duru" },
			{ owner: "Seyi" },
			{ owner: null, sourceKind: "brief" },
			{ owner: null, sourceKind: "meeting" },
			{ owner: null, waitingOn: "Vazi Legal" },
			{ owner: "Julian and Seyi" },
		] as const;
		const dues = [null, "2026-11-10", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-20", "2026-02-30"];
		const created = ["2026-10-01T09:00:00.000Z", "2026-11-27T09:00:00.000Z", "2026-12-01T08:00:00.000Z"];
		const items = [];
		let n = 0;
		for (const owner of owners)
			for (const due of dues)
				for (const dueAuthority of due === null ? [null] : (["human", "candidate", null] as const))
					for (const kind of ["task", "followup"] as const)
						for (const status of ["todo", "waiting"] as const)
							for (const createdAt of created)
								for (const pin of [null, 3])
									items.push(
										storedTask(++n, {
											...owner,
											due,
											dueAuthority,
											kind,
											status,
											createdAt,
											manualPriority: pin,
											snoozedUntil: n % 11 === 0 ? "2026-12-09" : n % 13 === 0 ? "2026-13-45" : null,
										}),
									);
		expect(items.length).toBeGreaterThan(1000);
		for (const when of [at, new Date("2026-12-01T23:30:00.000Z")]) {
			const focus = buildFocus(storeOf(items.slice(0, 500)), when, { ownerNames: me });
			const rest = buildFocus(storeOf(items.slice(500)), when, { ownerNames: me });
			for (const part of [focus, rest]) {
				const rows = Object.values(part.groups).flat();
				expect(part.counts.unplaced).toBe(0);
				expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
				expect(rows.length).toBe(part.counts.open - part.counts.snoozed);
				expect(FOCUS_GROUPS.reduce((sum, group) => sum + part.counts[group], 0)).toBe(rows.length);
				expect(part.groups.nextUp.length).toBeLessThanOrEqual(7);
				for (const row of rows) {
					expect(row.reason).not.toMatch(/NaN|undefined|null/u);
					expect(Number.isInteger(row.daysLate) && Number.isInteger(row.ageDays)).toBe(true);
				}
			}
		}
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

	it("limits Next up to 7, sends the rest to Needs attention or Later, and counts each row once", () => {
		const focus = focusOf([
			...Array.from({ length: 9 }, (_, i) => storedTask(i + 1, { sourceKind: "meeting", owner: "Julian" })),
			storedTask(20, { due: "2026-12-30" }),
			storedTask(21, { due: "2026-12-25" }),
			storedTask(22, { due: "2026-12-25", importance: "I1" }),
		]);
		// The important item is in Q2, so it ranks first. Meeting items (180) rank above native items (80).
		expect(ids(focus, "nextUp")).toEqual([22, 1, 2, 3, 4, 5, 6]);
		expect(focus.counts).toMatchObject({ nextUp: 7, needsAttention: 3, later: 2, unplaced: 0, open: 12 });
		// An item with no date asks for one. A dated item waits in Later, the earliest date first.
		expect(ids(focus, "needsAttention")).toEqual([7, 8, 9]);
		expect(focus.groups.needsAttention.every((row) => row.needs === "date")).toBe(true);
		expect(ids(focus, "later")).toEqual([21, 20]);
		expect(focus.groups.later.map((row) => row.reason)).toEqual(["Due in 24 days", "Due in 29 days"]);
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
		expect(groupOf(focus, 2)).toEqual(["waiting"]);
		expect(rowOf(focus, 2)).toMatchObject({ reasonCode: "waiting_undated", reason: "Waiting on Seyi, no date yet" });
	});

	it("shows the lateness of an item with no owner, and puts it first in Needs attention", () => {
		const focus = focusOf([
			storedTask(1, { sourceKind: "meeting", createdAt: "2026-10-01T09:00:00.000Z" }),
			storedTask(2, { sourceKind: "meeting", due: "2026-11-25" }),
			storedTask(3, { sourceKind: "meeting", due: "2026-11-20" }),
			storedTask(4, { sourceKind: "meeting", due: "2026-11-20", dueAuthority: "candidate" }),
		]);
		expect(ids(focus, "needsAttention")).toEqual([3, 2, 1, 4]);
		expect(focus.groups.needsAttention.map((row) => [row.needs, row.reasonCode, row.reason])).toEqual([
			["owner", "owner_unknown_late", "Owner unknown, 11 days late"],
			["owner", "owner_unknown_late", "Owner unknown, 6 days late"],
			["owner", "owner_unknown", "Owner unknown"],
			["owner", "owner_unknown", "Owner unknown, date unconfirmed"],
		]);
	});

	it("treats a date that is not a real day as no date", () => {
		const focus = focusOf([
			storedTask(1, { due: "2026-13-45" }),
			storedTask(2, { owner: "Seyi", due: "2026-02-30" }),
			storedTask(3, { due: "2026-11-28", snoozedUntil: "2026-12-45" }),
			storedTask(4, { sourceKind: "meeting", due: "2026-02-30" }),
		]);
		expect(ids(focus, "overdue")).toEqual([3]);
		expect(focus.counts.snoozed).toBe(0);
		expect(ids(focus, "needsAttention")).toEqual([1, 2, 4]);
		expect(rowOf(focus, 1)).toMatchObject({
			needs: "date",
			reason: "Date is not valid",
			due: "2026-13-45",
			dueValid: false,
			dateConfirmed: false,
			daysLate: 0,
			effectivePriority: 9660,
		});
		expect(rowOf(focus, 2)).toMatchObject({ needs: "date", reason: "Date is not valid" });
		expect(rowOf(focus, 4)).toMatchObject({ needs: "owner", reason: "Owner unknown" });
		expect(JSON.stringify(focus)).not.toMatch(/NaN|Invalid/u);
	});

	it("names the person a chase waits on, and marks a chase that is new today", () => {
		const focus = focusOf([
			storedTask(1, { kind: "followup", waitingOn: "Vazi Legal", due: "2026-11-20" }),
			storedTask(2, { kind: "followup", status: "waiting", due: "2026-11-20" }),
			storedTask(3, { owner: "Seyi", due: "2026-11-30", updatedAt: "2026-11-30T10:00:00.000Z" }),
			storedTask(4, { owner: "Seyi", due: "2026-11-25", updatedAt: "2026-12-01T08:30:00.000Z" }),
			storedTask(5, { owner: "Seyi", due: "2026-11-25", createdAt: "2026-12-01T07:00:00.000Z" }),
			storedTask(6, { owner: "Seyi", due: "2026-11-25", createdAt: "2026-12-01T06:59:59.000Z" }),
		]);
		expect(focus.groups.chase.map((row) => [Number(row.id.slice(-4)), row.reason, row.newToChase])).toEqual([
			[1, "Vazi Legal is 11 days late", false],
			[2, "Someone is 11 days late", false],
			// An edit today does not make an old chase new.
			[4, "Seyi is 6 days late", false],
			[5, "Seyi is 6 days late", true],
			[6, "Seyi is 6 days late", false],
			// Due yesterday: it became late today.
			[3, "Seyi is 1 day late", true],
		]);
		expect(rowOf(focus, 1)).toMatchObject({ owner: null, counterparty: "Vazi Legal" });
	});

	it("keeps a pinned item of another person in its own group, first, with a note", () => {
		const pin = { manualPriority: 1, pinExpiresAt: null };
		const focus = focusOf([
			storedTask(1, { owner: "Seyi", due: "2026-11-20" }),
			storedTask(2, { owner: "Seyi", due: "2026-11-30", ...pin }),
			storedTask(3, { owner: "Seyi", due: "2026-12-05" }),
			storedTask(4, { owner: "Seyi", due: "2026-12-09", ...pin }),
			storedTask(5, { sourceKind: "meeting", createdAt: "2026-10-01T09:00:00.000Z" }),
			storedTask(6, { sourceKind: "meeting", ...pin }),
			storedTask(7, {}),
		]);
		expect(ids(focus, "nextUp")).toEqual([7]);
		expect(ids(focus, "chase")).toEqual([2, 1]);
		expect(ids(focus, "waiting")).toEqual([4, 3]);
		expect(ids(focus, "needsAttention")).toEqual([6, 5]);
		expect(
			[2, 4, 6].map((n) => [rowOf(focus, n).pinned, rowOf(focus, n).effectivePriority, rowOf(focus, n).reason]),
		).toEqual([
			[true, 1, "Seyi is 1 day late, pinned"],
			[true, 1, "Waiting on Seyi, due 9 Dec, pinned"],
			[true, 1, "Owner unknown, pinned"],
		]);
	});

	it("marks rows created since the start of yesterday in Lagos", () => {
		const focus = focusOf([
			// 23:30 UTC on 29 November is 00:30 on 30 November in Lagos: yesterday.
			storedTask(1, { due: "2026-11-28", createdAt: "2026-11-29T23:30:00.000Z" }),
			storedTask(2, { due: "2026-11-28", createdAt: "2026-11-29T22:30:00.000Z" }),
			storedTask(3, { owner: "Seyi", due: "2026-12-20", createdAt: "2026-12-01T08:00:00.000Z" }),
			storedTask(4, { owner: "Seyi", due: "2026-12-20", createdAt: "2026-11-29T22:30:00.000Z" }),
		]);
		expect(focus.groups.overdue.map((row) => row.isNew)).toEqual([true, false]);
		expect(focus.groups.new).toHaveLength(1);
		expect(focus.groups.new[0]).toMatchObject({ id: taskId(3), reason: "Added today" });
		// The same item, when it is not new, is in Waiting.
		expect(groupOf(focus, 4)).toEqual(["waiting"]);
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

	it("builds the snapshot ID from the view: the same view gives the same ID at any revision", () => {
		const items = [storedTask(1, { due: "2026-11-28" }), storedTask(2, { owner: "Seyi", due: "2026-11-20" })];
		const a = buildFocus(storeOf(items), at, { ownerNames: me });
		expect(a.snapshotId).toMatch(/^[a-f0-9]{64}$/u);
		// The same items at another revision, a later time of the same day and another spelling of the name.
		const b = buildFocus(storeOf(items, 99), new Date("2026-12-01T15:00:00.000Z"), { ownerNames: ["julian duru "] });
		expect(b.revision).toBe(99);
		expect(b.groups).toEqual(a.groups);
		expect(b.snapshotId).toBe(a.snapshotId);
		// The login name is not part of the ID: two machines with the same view get the same ID.
		const c = buildFocus(storeOf(items), at, { ownerNames: ["Julian Duru", "root"], ownerNamesSource: "config" });
		expect(c.snapshotId).toBe(a.snapshotId);
		const other = (focus: Focus) => expect(focus.snapshotId).not.toBe(a.snapshotId);
		// The same revision with different items is a different view.
		other(buildFocus(storeOf([items[0]!]), at, { ownerNames: me }));
		other(buildFocus(storeOf(items), new Date("2026-12-02T09:00:00.000Z"), { ownerNames: me }));
		other(buildFocus(storeOf(items), at, { ownerNames: ["Seyi"] }));
		other(buildFocus(storeOf(items), at, { ownerNames: me, policyVersion: "test-2" }));
	});

	it("changes the snapshot ID when a pin expires inside the day", () => {
		const store = storeOf([
			storedTask(1, {}),
			storedTask(2, { manualPriority: 5, pinExpiresAt: "2026-12-01T12:00:00.000Z" }),
		]);
		const before = buildFocus(store, new Date("2026-12-01T11:59:00.000Z"), { ownerNames: me });
		const after = buildFocus(store, new Date("2026-12-01T12:00:00.000Z"), { ownerNames: me });
		expect(after.day).toBe(before.day);
		expect(ids(before, "nextUp")).toEqual([2, 1]);
		expect(ids(after, "nextUp")).toEqual([1, 2]);
		expect(after.snapshotId).not.toBe(before.snapshotId);
	});

	it("changes the snapshot ID when an item crosses a full week of age inside the day", () => {
		// Created at 12:00 UTC on 17 November: two full weeks old at 12:00 UTC on 1 December.
		const store = storeOf([storedTask(1, { createdAt: "2026-11-17T12:00:00.000Z" })]);
		const before = buildFocus(store, new Date("2026-12-01T11:59:00.000Z"), { ownerNames: me });
		const after = buildFocus(store, new Date("2026-12-01T12:00:00.000Z"), { ownerNames: me });
		expect([before.day, before.groups.nextUp[0]!.effectivePriority]).toEqual(["2026-12-01", 9660]);
		expect([after.day, after.groups.nextUp[0]!.effectivePriority]).toEqual(["2026-12-01", 9650]);
		expect(after.snapshotId).not.toBe(before.snapshotId);
	});

	it("covers everything shown in the snapshot ID: titles, people, dates and warnings", () => {
		const base = [
			storedTask(1, { title: "Pay the invoice", due: "2026-11-28" }),
			storedTask(2, { title: "Terms", owner: "Abiola", createdAt: "2026-10-01T09:00:00.000Z" }),
			storedTask(3, { title: "Draft", due: "2026-12-20" }),
		];
		const id = (items: typeof base, source: "config" | "login" = "config") =>
			buildFocus(storeOf(items), at, { ownerNames: me, ownerNamesSource: source }).snapshotId;
		const edit = (n: number, over: Parameters<typeof storedTask>[1]) =>
			base.map((item) => (item.id === taskId(n) ? { ...item, ...over } : item));
		expect(id(base)).toBe(id(base.map((item) => ({ ...item }))));
		// A title edit.
		expect(id(edit(1, { title: "Pay the cloud invoice" }))).not.toBe(id(base));
		// Another owner on a row whose reason ("No date for 61 days") does not name the owner.
		const other = buildFocus(storeOf(edit(2, { owner: "Bashir" })), at, {
			ownerNames: me,
			ownerNamesSource: "config",
		});
		expect(other.groups.needsAttention[0]).toMatchObject({ reason: "No date for 61 days", counterparty: "Bashir" });
		expect(other.snapshotId).not.toBe(id(base));
		// A date that moves and keeps the group and the rank.
		expect(id(edit(3, { due: "2026-12-21" }))).not.toBe(id(base));
		// The same rows with a warning.
		expect(id(base, "login")).not.toBe(id(base));
	});

	it("counts the user's open items that are not snoozed", () => {
		const focus = focusOf([
			storedTask(1, { due: "2026-11-28" }),
			storedTask(2, {}),
			storedTask(3, { owner: "me" }),
			storedTask(4, { due: "2026-11-28", snoozedUntil: "2026-12-09" }),
			storedTask(5, { owner: "Seyi" }),
			storedTask(6, { status: "done" }),
			storedTask(7, { sourceKind: "meeting" }),
		]);
		expect(focus.counts).toMatchObject({ mineOpen: 3, open: 6, snoozed: 1 });
	});

	it("says that a captured date is unconfirmed in every group", () => {
		const candidate = { due: "2026-12-03", dueAuthority: "candidate" } as const;
		const focus = focusOf([
			storedTask(1, { sourceKind: "meeting", owner: "Julian", ...candidate }),
			storedTask(2, { ...candidate, manualPriority: 1 }),
			storedTask(3, { owner: "Seyi", ...candidate }),
			storedTask(4, { owner: "Seyi", due: "2026-11-25", dueAuthority: "candidate" }),
			storedTask(5, { owner: "Seyi", ...candidate, createdAt: "2026-12-01T08:00:00.000Z", manualPriority: 1 }),
			storedTask(6, { due: "2026-12-03" }),
		]);
		expect(FOCUS_GROUPS.flatMap((group) => focus.groups[group].map((row) => [group, row.reason]))).toEqual([
			["chase", "Seyi is 6 days late, date unconfirmed"],
			["nextUp", "Pinned, date unconfirmed"],
			["nextUp", "Due in 2 days"],
			["nextUp", "Yours, from a meeting, date unconfirmed"],
			["needsAttention", "Date unconfirmed, pinned"],
			["needsAttention", "Date unconfirmed"],
		]);
		// A captured date still gives no points and no urgency.
		expect(rowOf(focus, 1)).toMatchObject({ quadrant: "Q4", effectivePriority: 9560, dateConfirmed: false });
	});

	it("puts the user's item under a name variant in the user's groups", () => {
		const focus = focusOf([
			storedTask(1, { owner: "Julian D.", due: "2026-12-01" }),
			storedTask(2, { owner: "me", due: "2026-11-28" }),
			storedTask(3, { owner: "Julian Duru (CEO)", due: "2026-11-30" }),
		]);
		expect(ids(focus, "dueToday")).toEqual([1]);
		expect(focus.groups.overdue.map((row) => row.reason)).toEqual(["Overdue 3 days", "Overdue 1 day"]);
		expect(focus.counts).toMatchObject({ chase: 0, waiting: 0, mineOpen: 3 });
	});

	it("warns when the owner names are not configured", () => {
		const items = [storedTask(1, { owner: "Julian Duru", due: "2026-11-28" })];
		const from = (ownerNames: string[], ownerNamesSource?: "flag" | "config" | "env" | "login" | "none") =>
			buildFocus(storeOf(items), at, { ownerNames, ownerNamesSource });
		expect(from(me, "config")).toMatchObject({ ownerNamesSource: "config", warnings: [] });
		expect(from(me)).toMatchObject({ ownerNamesSource: "flag", warnings: [] });
		expect(from(me, "env").warnings).toEqual([]);
		// On a server the login name is "root". The user's own late item then shows under Chase, with a warning.
		const server = from(["root"], "login");
		expect(server).toMatchObject({ ownerNamesSource: "login", warnings: ["owner_names_not_configured"] });
		expect(server.groups.chase[0]).toMatchObject({ reason: "Julian Duru is 3 days late" });
		expect(from([])).toMatchObject({ ownerNamesSource: "none", warnings: ["owner_names_not_configured"] });
	});

	it("does not let a first name claim another person's late item", () => {
		// The config has the full name. The login name "julian" is not joined to it.
		const focus = focusOf(
			[
				storedTask(1, { owner: "Julian Okafor", due: "2026-11-28" }),
				storedTask(2, { owner: "Julian", due: "2026-11-28" }),
			],
			at,
			["Julian Duru"],
		);
		expect(ids(focus, "overdue")).toEqual([2]);
		expect(focus.groups.chase[0]).toMatchObject({ id: taskId(1), reason: "Julian Okafor is 3 days late" });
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
		expect(focusReason("other_late", { days: 5, name: "Seyi" })).toBe("Seyi is 5 days late");
		expect(focusReason("other_late", { days: 1, name: null })).toBe("Someone is 1 day late");
		expect(focusReason("other_late", { days: 2, name: "Seyi", dateConfirmed: false, pinnedNote: true })).toBe(
			"Seyi is 2 days late, date unconfirmed, pinned",
		);
		expect(focusReason("pinned", { until: "2026-12-08" })).toBe("Pinned until 8 Dec");
		expect(focusReason("no_date", { days: 9 })).toBe("No date for 9 days");
		expect(focusReason("no_date")).toBe("No date");
		expect(focusReason("date_invalid")).toBe("Date is not valid");
		expect(focusReason("owner_unknown_late", { days: 11 })).toBe("Owner unknown, 11 days late");
		expect(focusReason("waiting_undated", { name: "Seyi" })).toBe("Waiting on Seyi, no date yet");
		expect(focusReason("waiting_dated", { name: null, days: 3, until: "2026-12-04" })).toBe(
			"Waiting on Someone, due 4 Dec",
		);
		expect(focusReason("yours_brief")).toBe("Yours, from the daily brief");
	});
});

describe("buildFocus on a store like the real one", () => {
	it("gives a sensible focus when no item has a due date", () => {
		const focus = buildFocus(realisticStore(), at, { ownerNames: ["Julian Duru"], ownerNamesSource: "config" });
		expect(focus.counts).toEqual({
			overdue: 0,
			dueToday: 0,
			chase: 0,
			nextUp: 6,
			needsAttention: 6,
			new: 1,
			waiting: 3,
			later: 0,
			snoozed: 0,
			open: 16,
			mineOpen: 6,
			unplaced: 0,
		});
		expect(focus.warnings).toEqual([]);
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
		// Younger follow-ups of other people wait, with no date yet. The one added today is new.
		expect(focus.groups.waiting.map((row) => [Number(row.id.slice(-4)), row.reason])).toEqual([
			[8, "Waiting on Bashir, no date yet"],
			[9, "Waiting on Tjaart, no date yet"],
			[11, "Waiting on Ugo, no date yet"],
		]);
		expect(ids(focus, "new")).toEqual([16]);
		expect(focus.groups.overdue).toEqual([]);
	});
});
