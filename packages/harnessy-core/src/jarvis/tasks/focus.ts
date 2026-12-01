/**
 * The focus view: the open stored tasks in ranked groups.
 *
 * `buildFocus` is the only place that decides which group an item is in. The
 * digest text, the reminders and the portal read its result. It is a pure
 * function: it reads no file, no network and no clock. Days are Africa/Lagos.
 * The rank is computed on each call and is never written to the store.
 */
import { createHash } from "node:crypto";

import { compareTasks, type RankedTask, scoreAction } from "./priority.ts";
import { PRIORITY_POLICY_VERSION } from "./priority-policy.ts";
import {
	lagosCalendarDate,
	type StoredTask,
	type StoredTaskSourceKind,
	type TaskDueAuthority,
	type TaskKind,
	type TaskStatus,
	type TasksStore,
	taskDayAfter,
} from "./store.ts";
import {
	actionFromStoredTask,
	dueIsConfirmed,
	isRealDay,
	storedPinIsActive,
	type TaskOwnerClass,
} from "./store-action.ts";

export type FocusSlot = "morning" | "midday" | "evening" | "now";
export type FocusGroup = "overdue" | "dueToday" | "chase" | "nextUp" | "needsAttention" | "new" | "waiting" | "later";
/** The groups in match order. An open item that is not snoozed is in exactly one of them. */
export const FOCUS_GROUPS: ReadonlyArray<FocusGroup> = [
	"overdue",
	"dueToday",
	"chase",
	"nextUp",
	"needsAttention",
	"new",
	"waiting",
	"later",
];
/** How many rows the Next up group holds. */
export const FOCUS_NEXT_UP_MAX = 7;
/** An undated follow-up that another person owns asks for a date only when it is older than this many days. */
export const FOCUS_UNDATED_FOLLOWUP_DAYS = 7;
export const FOCUS_POLICY_VERSION = `focus-3/${PRIORITY_POLICY_VERSION}`;

/** Where the caller got the owner names. `login` and `none` give the warning `owner_names_not_configured`. */
export type FocusOwnerNamesSource = "flag" | "config" | "env" | "login" | "none";
export type FocusWarningCode = "owner_names_not_configured";
export const FOCUS_WARNING_TEXT: Readonly<Record<FocusWarningCode, string>> = {
	owner_names_not_configured: "Owner names are not set. Items may be sorted under the wrong person.",
};

/** The fixed reasons a row can show. `focusReason` turns a code into its phrase. */
export type FocusReasonCode =
	| "overdue"
	| "due_today"
	| "due_soon"
	| "other_late"
	| "pinned"
	| "yours_meeting"
	| "yours_brief"
	| "yours"
	| "no_date"
	| "date_invalid"
	| "owner_unknown"
	| "owner_unknown_late"
	| "date_unconfirmed"
	| "waiting_dated"
	| "waiting_undated"
	| "new";

export interface FocusReasonDetail {
	/** Days late, days until the due date, or days with no date, as the code needs. */
	readonly days?: number;
	/** The person the item waits on. */
	readonly name?: string | null;
	/** A Lagos day (YYYY-MM-DD): the day a pin ends, or a due date. */
	readonly until?: string | null;
	readonly dateConfirmed?: boolean;
	/** True for a pinned item that is not the user's. The phrase then ends with ", pinned". */
	readonly pinnedNote?: boolean;
	/** True when the due date is a captured date that nobody confirmed. The phrase then says ", date unconfirmed". */
	readonly unconfirmedNote?: boolean;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-08" becomes "8 Dec". */
export const shortDay = (day: string): string => `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;
const dayCount = (days: number): string => `${days} ${days === 1 ? "day" : "days"}`;

const phrase = (code: FocusReasonCode, detail: FocusReasonDetail): string => {
	const days = detail.days ?? 0;
	const name = detail.name || "Someone";
	switch (code) {
		case "overdue":
			return `Overdue ${dayCount(days)}`;
		case "due_today":
			return "Due today";
		case "due_soon":
			return days === 1 ? "Due tomorrow" : `Due in ${dayCount(days)}`;
		case "other_late":
			return `${name} is ${dayCount(days)} late${detail.dateConfirmed === false ? ", date unconfirmed" : ""}`;
		case "pinned":
			return detail.until ? `Pinned until ${shortDay(detail.until)}` : "Pinned";
		case "yours_meeting":
			return "Yours, from a meeting";
		case "yours_brief":
			return "Yours, from the daily brief";
		case "yours":
			return "Yours";
		case "no_date":
			return days > 0 ? `No date for ${dayCount(days)}` : "No date";
		case "date_invalid":
			return "Date is not valid";
		case "owner_unknown":
			return "Owner unknown";
		case "owner_unknown_late":
			return `Owner unknown, ${dayCount(days)} late`;
		case "date_unconfirmed":
			return "Date unconfirmed";
		case "waiting_dated":
			return `Waiting on ${name}, due ${days === 0 || !detail.until ? "today" : shortDay(detail.until)}`;
		case "waiting_undated":
			return `Waiting on ${name}, no date yet`;
		case "new":
			return days === 0 ? "Added today" : "Added yesterday";
	}
};

/** The one short phrase for a reason code. Every reason phrase is built here. */
export const focusReason = (code: FocusReasonCode, detail: FocusReasonDetail = {}): string => {
	// Two codes already say that the date is unconfirmed.
	const unconfirmed = detail.unconfirmedNote && code !== "other_late" && code !== "date_unconfirmed";
	return `${phrase(code, detail)}${unconfirmed ? ", date unconfirmed" : ""}${detail.pinnedNote ? ", pinned" : ""}`;
};

export interface FocusRow {
	readonly id: string;
	readonly title: string;
	readonly kind: TaskKind;
	readonly status: TaskStatus;
	readonly owner: string | null;
	readonly waitingOn: string | null;
	readonly ownerClass: TaskOwnerClass;
	/** For an item that is not the user's: the owner, else `waitingOn`, else null. */
	readonly counterparty: string | null;
	/** The stored due date. When `dueValid` is false it is not a real calendar day and counts as no date. */
	readonly due: string | null;
	readonly dueValid: boolean;
	/** Null when there is no due date. A date stored with no authority reads as `human`. */
	readonly dueAuthority: TaskDueAuthority | null;
	/** True when the due date is a real day and is confirmed. */
	readonly dateConfirmed: boolean;
	/** Whole Lagos days after the due date. 0 when the item is not late or has no valid date. */
	readonly daysLate: number;
	/** Whole Lagos days since the item was created. */
	readonly ageDays: number;
	readonly project: string | null;
	readonly link: string | null;
	readonly source: { readonly kind: StoredTaskSourceKind; readonly displayRef: string };
	/** The pinned rank when a pin is active, else the engine's computed rank. Lower comes first. */
	readonly effectivePriority: number;
	readonly computedPriority: number;
	readonly quadrant: "Q1" | "Q2" | "Q3" | "Q4";
	readonly pinned: boolean;
	readonly pinExpiresAt: string | null;
	readonly reasonCode: FocusReasonCode;
	readonly reason: string;
	/** Created since the start of yesterday (Lagos). */
	readonly isNew: boolean;
	/** A chase row that became late today (due yesterday) or was created since 08:00 Lagos today. */
	readonly newToChase: boolean;
	readonly chaseCount: number;
	readonly chasedAt: string | null;
	readonly createdAt: string;
	/** Only in the `needsAttention` group: what the item needs. */
	readonly needs?: "owner" | "date" | "confirm-date";
}

export interface FocusOptions {
	readonly ownerNames: ReadonlyArray<string>;
	/** Where `ownerNames` came from. Defaults to `flag` when names are given and `none` when the list is empty. */
	readonly ownerNamesSource?: FocusOwnerNamesSource;
	/** Recorded on the result. It does not change a group. */
	readonly slot?: FocusSlot;
	readonly policyVersion?: string;
}

export interface Focus {
	/**
	 * sha256 of the view: the day, the policy version, each group's ordered rows
	 * (ID, rank, reason, title, other person, quadrant, due date, pin), the
	 * due-tomorrow IDs, the counts and the warnings. The same ID means the same
	 * groups, order, ranks, reasons, titles and warnings. The store revision is
	 * not part of it.
	 */
	readonly snapshotId: string;
	readonly revision: number;
	/** The Lagos calendar day of `at` (YYYY-MM-DD). */
	readonly day: string;
	readonly policyVersion: string;
	readonly evaluatedAt: string;
	readonly slot: FocusSlot;
	readonly ownerNamesSource: FocusOwnerNamesSource;
	readonly warnings: ReadonlyArray<FocusWarningCode>;
	readonly groups: Readonly<Record<FocusGroup, ReadonlyArray<FocusRow>>>;
	/**
	 * The user's items with a confirmed due date of tomorrow that are not
	 * snoozed. This is a second view for the evening digest: each row here is
	 * also in a group.
	 */
	readonly dueTomorrow: ReadonlyArray<FocusRow>;
	/**
	 * The number of rows in each group, the open items and the snoozed items.
	 * Each open item that is not snoozed counts in one group. `unplaced` is the
	 * number of such items in no group, and it is always 0.
	 */
	readonly counts: Readonly<Record<FocusGroup, number>> & {
		readonly snoozed: number;
		readonly open: number;
		/** The user's open items that are not snoozed, in all groups together. */
		readonly mineOpen: number;
		readonly unplaced: number;
	};
}

const DAY_MS = 24 * 60 * 60 * 1000;
const daysBetween = (later: string, earlier: string): number =>
	Math.round((Date.parse(later) - Date.parse(earlier)) / DAY_MS);
const byId = (a: FocusRow, b: FocusRow): number => {
	const left = a.id.toLowerCase();
	const right = b.id.toLowerCase();
	return left < right ? -1 : left > right ? 1 : 0;
};
const oldestFirst = (a: FocusRow, b: FocusRow): number => Date.parse(a.createdAt) - Date.parse(b.createdAt);
const pinnedFirst = (a: FocusRow, b: FocusRow): number => Number(b.pinned) - Number(a.pinned);
const byRank = (a: FocusRow, b: FocusRow): number => a.effectivePriority - b.effectivePriority;
/** The earliest valid due date first. A row with no valid date comes last. */
const byDue = (a: FocusRow, b: FocusRow): number => {
	const left = a.dueValid ? (a.due ?? "~") : "~";
	const right = b.dueValid ? (b.due ?? "~") : "~";
	return left < right ? -1 : left > right ? 1 : 0;
};

interface Candidate {
	readonly task: StoredTask;
	readonly row: FocusRow;
	readonly ranked: RankedTask;
}

export const buildFocus = (store: TasksStore, at: Date, options: FocusOptions): Focus => {
	const day = lagosCalendarDate(at);
	const yesterday = taskDayAfter(day, -1);
	const tomorrow = taskDayAfter(day, 1);
	// Africa/Lagos is UTC+1 all year, so 08:00 Lagos is 07:00 UTC.
	const morning = Date.parse(`${day}T07:00:00.000Z`);
	const policyVersion = options.policyVersion ?? FOCUS_POLICY_VERSION;
	const ownerNames = options.ownerNames.map((name) => name.trim()).filter((name) => name.length > 0);
	const ownerNamesSource = options.ownerNamesSource ?? (ownerNames.length > 0 ? "flag" : "none");

	const open = store.items.filter(
		(task) => task.status === "todo" || task.status === "doing" || task.status === "waiting",
	);
	const candidates: Candidate[] = [];
	let snoozed = 0;
	for (const task of open) {
		// A snooze day that is not a real calendar day does not snooze.
		if (isRealDay(task.snoozedUntil) && task.snoozedUntil > day) {
			snoozed += 1;
			continue;
		}
		const action = actionFromStoredTask(task, ownerNames);
		const score = scoreAction(action, at, "unavailable", "unavailable");
		const pinned = storedPinIsActive(task, at);
		const effectivePriority = pinned ? task.manualPriority! : score.computed;
		const createdDay = lagosCalendarDate(new Date(task.createdAt));
		const dueValid = isRealDay(task.due);
		const daysLate = isRealDay(task.due) && task.due < day ? daysBetween(day, task.due) : 0;
		const row: FocusRow = {
			id: task.id,
			title: task.title,
			kind: task.kind,
			status: task.status,
			owner: task.owner,
			waitingOn: task.waitingOn,
			ownerClass: action.owner,
			counterparty: action.owner === "self" ? null : task.owner?.trim() || task.waitingOn?.trim() || null,
			due: task.due,
			dueValid,
			dueAuthority: task.due === null ? null : task.dueAuthority === "candidate" ? "candidate" : "human",
			dateConfirmed: dueIsConfirmed(task),
			daysLate,
			ageDays: Math.max(0, daysBetween(day, createdDay)),
			project: task.project,
			link: task.link,
			source: { kind: task.source.kind, displayRef: task.source.displayRef },
			effectivePriority,
			computedPriority: score.computed,
			quadrant: score.quadrant,
			pinned,
			pinExpiresAt: pinned ? task.pinExpiresAt : null,
			reasonCode: "yours",
			reason: "",
			isNew: createdDay >= yesterday,
			newToChase:
				action.owner === "other" && daysLate > 0 && (daysLate === 1 || Date.parse(task.createdAt) >= morning),
			chaseCount: task.chaseCount,
			chasedAt: task.chasedAt,
			createdAt: task.createdAt,
		};
		candidates.push({
			task,
			row,
			ranked: {
				id: task.id,
				title: task.title,
				status: task.status,
				current: task.priority,
				createdAt: task.createdAt,
				effective: effectivePriority,
				pinned,
				winner: score,
			},
		});
	}

	const withReason = (
		row: FocusRow,
		reasonCode: FocusReasonCode,
		detail: FocusReasonDetail = {},
		needs?: FocusRow["needs"],
	): FocusRow => ({
		...row,
		reasonCode,
		// A pin never makes another person's item the user's. The phrase only says that the pin exists.
		reason: focusReason(reasonCode, {
			...detail,
			pinnedNote: row.pinned && row.ownerClass !== "self",
			unconfirmedNote: row.dueValid && !row.dateConfirmed,
		}),
		...(needs === undefined ? {} : { needs }),
	});
	const groups: Record<FocusGroup, FocusRow[]> = {
		overdue: [],
		dueToday: [],
		chase: [],
		nextUp: [],
		needsAttention: [],
		new: [],
		waiting: [],
		later: [],
	};
	const placed = new Set<string>();
	const place = (group: FocusGroup, row: FocusRow): void => {
		groups[group].push(row);
		placed.add(row.id);
	};

	for (const { row } of candidates) {
		if (row.ownerClass === "self" && row.dateConfirmed && row.daysLate > 0)
			place("overdue", withReason(row, "overdue", { days: row.daysLate }));
		else if (row.ownerClass === "self" && row.dateConfirmed && row.due === day)
			place("dueToday", withReason(row, "due_today"));
		else if (row.ownerClass === "other" && row.daysLate > 0)
			place(
				"chase",
				withReason(row, "other_late", {
					days: row.daysLate,
					name: row.counterparty,
					dateConfirmed: row.dateConfirmed,
				}),
			);
	}

	// The engine's comparator: effective rank, pinned first on a tie, the due date, the oldest item, then the ID.
	// An item whose date is not a real day asks for a date instead.
	const mine = candidates
		.filter(({ row }) => row.ownerClass === "self" && !placed.has(row.id) && (row.due === null || row.dueValid))
		.sort((a, b) => compareTasks(a.ranked, b.ranked));
	for (const { row, task } of mine.slice(0, FOCUS_NEXT_UP_MAX)) {
		if (row.pinned)
			place(
				"nextUp",
				withReason(row, "pinned", {
					until: task.pinExpiresAt === null ? null : lagosCalendarDate(new Date(task.pinExpiresAt)),
				}),
			);
		else if (row.dateConfirmed && row.due !== null)
			place("nextUp", withReason(row, "due_soon", { days: daysBetween(row.due, day) }));
		else
			place(
				"nextUp",
				withReason(
					row,
					row.source.kind === "meeting" ? "yours_meeting" : row.source.kind === "brief" ? "yours_brief" : "yours",
				),
			);
	}

	for (const { row } of candidates) {
		if (placed.has(row.id)) continue;
		if (row.ownerClass === "unknown")
			place(
				"needsAttention",
				row.dateConfirmed && row.daysLate > 0
					? withReason(row, "owner_unknown_late", { days: row.daysLate }, "owner")
					: withReason(row, "owner_unknown", {}, "owner"),
			);
		else if (row.due !== null && !row.dueValid) place("needsAttention", withReason(row, "date_invalid", {}, "date"));
		else if (row.due !== null && !row.dateConfirmed)
			place("needsAttention", withReason(row, "date_unconfirmed", {}, "confirm-date"));
		else if (
			row.due === null &&
			(row.ownerClass === "self" || row.kind !== "followup" || row.ageDays > FOCUS_UNDATED_FOLLOWUP_DAYS)
		)
			place("needsAttention", withReason(row, "no_date", { days: row.ageDays }, "date"));
		// What is left is on track: the user's dated item below the Next up limit, another person's item
		// that is dated today or later, or another person's young follow-up with no date.
		else if (row.isNew) place("new", withReason(row, "new", { days: row.ageDays }));
		else if (row.due === null) place("waiting", withReason(row, "waiting_undated", { name: row.counterparty }));
		else if (row.ownerClass === "self")
			place("later", withReason(row, "due_soon", { days: daysBetween(row.due, day) }));
		else
			place(
				"waiting",
				withReason(row, "waiting_dated", {
					name: row.counterparty,
					days: daysBetween(row.due, day),
					until: row.due,
				}),
			);
	}

	const lateNoOwner = (row: FocusRow): number => (row.reasonCode === "owner_unknown_late" ? row.daysLate : 0);
	groups.overdue.sort((a, b) => b.daysLate - a.daysLate || byRank(a, b) || byId(a, b));
	groups.dueToday.sort((a, b) => byRank(a, b) || oldestFirst(a, b) || byId(a, b));
	groups.chase.sort((a, b) => pinnedFirst(a, b) || b.daysLate - a.daysLate || byId(a, b));
	groups.needsAttention.sort(
		(a, b) => pinnedFirst(a, b) || lateNoOwner(b) - lateNoOwner(a) || oldestFirst(a, b) || byId(a, b),
	);
	groups.new.sort((a, b) => pinnedFirst(a, b) || oldestFirst(b, a) || byId(a, b));
	groups.waiting.sort((a, b) => pinnedFirst(a, b) || byDue(a, b) || byId(a, b));
	groups.later.sort((a, b) => byDue(a, b) || byRank(a, b) || byId(a, b));

	const dueTomorrow = FOCUS_GROUPS.flatMap((group) => groups[group])
		.filter((row) => row.ownerClass === "self" && row.dateConfirmed && row.due === tomorrow)
		.map((row) => withReason(row, "due_soon", { days: 1 }))
		.sort((a, b) => byRank(a, b) || oldestFirst(a, b) || byId(a, b));
	const counts = {
		overdue: groups.overdue.length,
		dueToday: groups.dueToday.length,
		chase: groups.chase.length,
		nextUp: groups.nextUp.length,
		needsAttention: groups.needsAttention.length,
		new: groups.new.length,
		waiting: groups.waiting.length,
		later: groups.later.length,
		snoozed,
		open: open.length,
		mineOpen: candidates.filter(({ row }) => row.ownerClass === "self").length,
		unplaced: candidates.filter(({ row }) => !placed.has(row.id)).length,
	};
	const warnings: FocusWarningCode[] =
		ownerNamesSource === "login" || ownerNamesSource === "none" ? ["owner_names_not_configured"] : [];
	// The ID is built from the view, so one ID cannot stand for two different views.
	const snapshotId = createHash("sha256")
		.update(
			JSON.stringify([
				day,
				policyVersion,
				FOCUS_GROUPS.map((group) =>
					groups[group].map((row) => [
						row.id.toLowerCase(),
						row.effectivePriority,
						row.reasonCode,
						row.reason,
						row.title,
						row.counterparty,
						row.quadrant,
						row.due,
						row.dateConfirmed,
						row.pinned,
					]),
				),
				dueTomorrow.map((row) => row.id.toLowerCase()),
				counts,
				[...warnings].sort(),
			]),
		)
		.digest("hex");
	return {
		snapshotId,
		revision: store.revision,
		day,
		policyVersion,
		evaluatedAt: at.toISOString(),
		slot: options.slot ?? "now",
		ownerNamesSource,
		warnings,
		groups,
		dueTomorrow,
		counts,
	};
};
