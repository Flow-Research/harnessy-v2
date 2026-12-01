/**
 * Maps one stored task to the input of the priority engine (`scoreAction`).
 *
 * The points and the quadrant come from the engine. This module only states
 * which facts a stored item supplies. It does not read a file or the clock.
 */
import type { PriorityAction, PriorityPin } from "./priority-evidence.ts";
import type { StoredTask } from "./store.ts";

/** Whose step an item is: the user's, another person's, or not known. */
export type TaskOwnerClass = PriorityAction["owner"];

const fold = (value: string): string => value.trim().toLowerCase().split(/\s+/u).filter(Boolean).join(" ");

/**
 * True when `owner` names the user.
 *
 * - An exact match always counts. Case and extra spaces do not matter.
 * - An owner of one word also matches a configured name that starts with
 *   that word: "Julian" matches the configured name "Julian Duru".
 * - The opposite direction never matches. A configured name of one word does
 *   not claim an owner of several words, so "julian" does not match "Julian
 *   Okafor", "Julian and Seyi" or "Julian Duru".
 *
 * An owner that names several people ("A and B", "A, B", "A & B", "A / B") has
 * several words or is not the first word of a name, so it matches only when the
 * whole text is a configured name.
 */
export const ownerIsSelf = (owner: string, ownerNames: ReadonlyArray<string>): boolean => {
	const own = fold(owner);
	if (own.length === 0) return false;
	return ownerNames.some((name) => {
		const configured = fold(name);
		return configured.length > 0 && (own === configured || (!own.includes(" ") && configured.startsWith(`${own} `)));
	});
};

/** True when `day` is YYYY-MM-DD and a real calendar day. "2026-02-30" is not. */
export const isRealDay = (day: string | null): day is string => {
	if (day === null || !/^\d{4}-\d{2}-\d{2}$/u.test(day)) return false;
	const time = Date.parse(`${day}T00:00:00.000Z`);
	return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
};

/**
 * - `self`: the owner is one of `ownerNames`, or a plain task from the brief
 *   or added by hand has no owner.
 * - `other`: the owner is another name, or a follow-up waits on someone.
 * - `unknown`: everything else, for example a follow-up with no owner and no
 *   `waitingOn`.
 */
export const classifyTaskOwner = (task: StoredTask, ownerNames: ReadonlyArray<string>): TaskOwnerClass => {
	const owner = task.owner?.trim() ?? "";
	if (owner.length > 0) return ownerIsSelf(owner, ownerNames) ? "self" : "other";
	if (task.kind === "task") return task.source.kind === "brief" || task.source.kind === "native" ? "self" : "unknown";
	return (task.waitingOn?.trim() ?? "").length > 0 || task.status === "waiting" ? "other" : "unknown";
};

/**
 * True when the due date is confirmed. A date with no authority was stored
 * before the field existed, when only a person could set a date.
 */
export const dueIsConfirmed = (task: StoredTask): boolean => isRealDay(task.due) && task.dueAuthority !== "candidate";

/** The pin stored on an item. The caller checks the expiry against its clock. */
export const pinFromStoredTask = (task: StoredTask): PriorityPin | undefined =>
	task.manualPriority === null ? undefined : { priority: task.manualPriority, expiresAt: task.pinExpiresAt };

/** True when the stored pin applies at `at`: it has no expiry, or the expiry is later. */
export const storedPinIsActive = (task: StoredTask, at: Date): boolean =>
	task.manualPriority !== null && (task.pinExpiresAt === null || Date.parse(task.pinExpiresAt) > at.getTime());

/**
 * The engine input for one stored item.
 *
 * - Owner: see `classifyTaskOwner`. A follow-up that the user owns and that
 *   waits on someone is a chase (100 ownership points, not 250).
 * - Date: a confirmed date is a manual, human, high-confidence date. A
 *   candidate date is medium confidence, so the engine gives it no points and
 *   no urgency. A due date that is not a real calendar day counts as no date.
 * - Importance: the stored rule, or none.
 * - Context: a meeting item is a request (180). A brief or native item is a
 *   stated plan (80). Other sources supply no context.
 * - Age: counted from `createdAt`.
 */
export const actionFromStoredTask = (task: StoredTask, ownerNames: ReadonlyArray<string>): PriorityAction => {
	const owner = classifyTaskOwner(task, ownerNames);
	const chase =
		owner === "self" &&
		task.kind === "followup" &&
		((task.waitingOn?.trim() ?? "").length > 0 || task.status === "waiting");
	const context =
		task.source.kind === "meeting"
			? ({ context: "request", contextAuthority: "generated" } as const)
			: task.source.kind === "brief" || task.source.kind === "native"
				? ({ context: "plan" } as const)
				: {};
	return {
		id: task.id,
		kind: chase ? "chase" : "delivery",
		owner,
		state: "open",
		source: "store",
		...(task.importance === null ? {} : { importance: { rule: task.importance, source: "store" } }),
		dates: !isRealDay(task.due)
			? []
			: dueIsConfirmed(task)
				? [
						{
							day: task.due,
							actionId: task.id,
							kind: "manual",
							authority: "human",
							confidence: "high",
							source: "store",
						},
					]
				: [{ day: task.due, kind: "promise", authority: "generated", confidence: "medium", source: "store" }],
		...context,
		observedAt: task.createdAt,
	};
};
