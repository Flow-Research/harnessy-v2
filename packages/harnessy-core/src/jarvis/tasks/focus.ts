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
import { actionFromStoredTask, dueIsConfirmed, storedPinIsActive, type TaskOwnerClass } from "./store-action.ts";

export type FocusSlot = "morning" | "midday" | "evening" | "now";
export type FocusGroup = "overdue" | "dueToday" | "chase" | "nextUp" | "needsAttention" | "new";
export const FOCUS_GROUPS: ReadonlyArray<FocusGroup> = [
	"overdue",
	"dueToday",
	"chase",
	"nextUp",
	"needsAttention",
	"new",
];
/** How many rows the Next up group holds. `counts.nextUp` holds the number before this limit. */
export const FOCUS_NEXT_UP_MAX = 7;
/** An undated follow-up that another person owns asks for a date only when it is older than this many days. */
export const FOCUS_UNDATED_FOLLOWUP_DAYS = 7;
export const FOCUS_POLICY_VERSION = `focus-1/${PRIORITY_POLICY_VERSION}`;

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
	| "owner_unknown"
	| "date_unconfirmed"
	| "new";

export interface FocusReasonDetail {
	/** Days late, days until the due date, or days with no date, as the code needs. */
	readonly days?: number;
	readonly owner?: string | null;
	/** The Lagos day (YYYY-MM-DD) on which a pin ends. */
	readonly until?: string | null;
	readonly dateConfirmed?: boolean;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-08" becomes "8 Dec". */
export const shortDay = (day: string): string => `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;
const dayCount = (days: number): string => `${days} ${days === 1 ? "day" : "days"}`;

/** The one short phrase for a reason code. Every reason phrase is built here. */
export const focusReason = (code: FocusReasonCode, detail: FocusReasonDetail = {}): string => {
	const days = detail.days ?? 0;
	switch (code) {
		case "overdue":
			return `Overdue ${dayCount(days)}`;
		case "due_today":
			return "Due today";
		case "due_soon":
			return days === 1 ? "Due tomorrow" : `Due in ${dayCount(days)}`;
		case "other_late": {
			const late = detail.owner ? `${detail.owner} is ${dayCount(days)} late` : `${dayCount(days)} late`;
			return detail.dateConfirmed === false ? `${late}, date unconfirmed` : late;
		}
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
		case "owner_unknown":
			return "Owner unknown";
		case "date_unconfirmed":
			return "Date unconfirmed";
		case "new":
			return days === 0 ? "Added today" : "Added yesterday";
	}
};

export interface FocusRow {
	readonly id: string;
	readonly title: string;
	readonly kind: TaskKind;
	readonly status: TaskStatus;
	readonly owner: string | null;
	readonly ownerClass: TaskOwnerClass;
	readonly due: string | null;
	/** Null when there is no due date. A date stored with no authority reads as `human`. */
	readonly dueAuthority: TaskDueAuthority | null;
	/** True when the due date is set and confirmed. */
	readonly dateConfirmed: boolean;
	/** Whole Lagos days after the due date. 0 when the item is not late or has no date. */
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
	/** Created or changed since 08:00 Lagos on the focus day. */
	readonly sinceMorning: boolean;
	readonly chaseCount: number;
	readonly chasedAt: string | null;
	readonly createdAt: string;
	/** Only in the `needsAttention` group: what the item needs. */
	readonly needs?: "owner" | "date" | "confirm-date";
}

export interface FocusOptions {
	readonly ownerNames: ReadonlyArray<string>;
	/** Recorded on the result. It does not change a group. */
	readonly slot?: FocusSlot;
	readonly policyVersion?: string;
}

export interface Focus {
	/** sha256 of the store revision, the Lagos day, the policy version and the owner names. */
	readonly snapshotId: string;
	readonly revision: number;
	/** The Lagos calendar day of `at` (YYYY-MM-DD). */
	readonly day: string;
	readonly policyVersion: string;
	readonly evaluatedAt: string;
	readonly slot: FocusSlot;
	readonly groups: Readonly<Record<FocusGroup, ReadonlyArray<FocusRow>>>;
	/**
	 * The user's items with a confirmed due date of tomorrow that are not
	 * snoozed. This is a second view for the evening digest: a row here can
	 * also be in a group.
	 */
	readonly dueTomorrow: ReadonlyArray<FocusRow>;
	/** Group totals before any limit, the number of open items and the number of snoozed items. */
	readonly counts: Readonly<Record<FocusGroup, number>> & { readonly snoozed: number; readonly open: number };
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
	const snapshotId = createHash("sha256")
		.update(JSON.stringify([store.revision, day, policyVersion, ownerNames.map((name) => name.toLowerCase()).sort()]))
		.digest("hex");

	const open = store.items.filter(
		(task) => task.status === "todo" || task.status === "doing" || task.status === "waiting",
	);
	const candidates: Candidate[] = [];
	let snoozed = 0;
	for (const task of open) {
		if (task.snoozedUntil !== null && task.snoozedUntil > day) {
			snoozed += 1;
			continue;
		}
		const action = actionFromStoredTask(task, ownerNames);
		const score = scoreAction(action, at, "unavailable", "unavailable");
		const pinned = storedPinIsActive(task, at);
		const effectivePriority = pinned ? task.manualPriority! : score.computed;
		const createdDay = lagosCalendarDate(new Date(task.createdAt));
		const row: FocusRow = {
			id: task.id,
			title: task.title,
			kind: task.kind,
			status: task.status,
			owner: task.owner,
			ownerClass: action.owner,
			due: task.due,
			dueAuthority: task.due === null ? null : dueIsConfirmed(task) ? "human" : "candidate",
			dateConfirmed: dueIsConfirmed(task),
			daysLate: task.due !== null && task.due < day ? daysBetween(day, task.due) : 0,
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
			sinceMorning: Math.max(Date.parse(task.createdAt), Date.parse(task.updatedAt)) >= morning,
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
		reason: focusReason(reasonCode, detail),
		...(needs === undefined ? {} : { needs }),
	});
	const groups: Record<FocusGroup, FocusRow[]> = {
		overdue: [],
		dueToday: [],
		chase: [],
		nextUp: [],
		needsAttention: [],
		new: [],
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
					owner: row.owner,
					dateConfirmed: row.dateConfirmed,
				}),
			);
	}

	// The engine's comparator: effective rank, pinned first on a tie, the due date, the oldest item, then the ID.
	const mine = candidates
		.filter((candidate) => candidate.row.ownerClass === "self" && !placed.has(candidate.row.id))
		.sort((a, b) => compareTasks(a.ranked, b.ranked));
	const nextUpTotal = mine.length;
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
		if (row.ownerClass === "unknown") place("needsAttention", withReason(row, "owner_unknown", {}, "owner"));
		else if (row.due !== null && !row.dateConfirmed)
			place("needsAttention", withReason(row, "date_unconfirmed", {}, "confirm-date"));
		else if (
			row.due === null &&
			(row.ownerClass === "self" || row.kind !== "followup" || row.ageDays > FOCUS_UNDATED_FOLLOWUP_DAYS)
		)
			place("needsAttention", withReason(row, "no_date", { days: row.ageDays }, "date"));
	}

	for (const { row } of candidates)
		if (!placed.has(row.id) && row.isNew) place("new", withReason(row, "new", { days: row.ageDays }));

	const priority = (a: FocusRow, b: FocusRow): number => a.effectivePriority - b.effectivePriority;
	groups.overdue.sort((a, b) => b.daysLate - a.daysLate || priority(a, b) || byId(a, b));
	groups.dueToday.sort((a, b) => priority(a, b) || oldestFirst(a, b) || byId(a, b));
	groups.chase.sort((a, b) => b.daysLate - a.daysLate || byId(a, b));
	groups.needsAttention.sort((a, b) => oldestFirst(a, b) || byId(a, b));
	groups.new.sort((a, b) => oldestFirst(b, a) || byId(a, b));

	return {
		snapshotId,
		revision: store.revision,
		day,
		policyVersion,
		evaluatedAt: at.toISOString(),
		slot: options.slot ?? "now",
		groups,
		dueTomorrow: candidates
			.filter(({ row }) => row.ownerClass === "self" && row.dateConfirmed && row.due === tomorrow)
			.map(({ row }) => withReason(row, "due_soon", { days: 1 }))
			.sort((a, b) => priority(a, b) || oldestFirst(a, b) || byId(a, b)),
		counts: {
			overdue: groups.overdue.length,
			dueToday: groups.dueToday.length,
			chase: groups.chase.length,
			nextUp: nextUpTotal,
			needsAttention: groups.needsAttention.length,
			new: groups.new.length,
			snoozed,
			open: open.length,
		},
	};
};
