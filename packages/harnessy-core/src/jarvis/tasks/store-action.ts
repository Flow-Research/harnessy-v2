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

const words = (value: string): string[] => value.trim().toLowerCase().split(/\s+/u).filter(Boolean);

/**
 * True when `owner` names the user. Names compare without case and outer
 * spaces. A first name alone also matches the full name, in both directions
 * ("Julian" and "Julian Duru"). Two different full names never match.
 */
export const ownerIsSelf = (owner: string, ownerNames: ReadonlyArray<string>): boolean => {
	const own = words(owner);
	if (own.length === 0) return false;
	return ownerNames.some((name) => {
		const other = words(name);
		if (other.length === 0) return false;
		if (own.join(" ") === other.join(" ")) return true;
		return (own.length === 1 || other.length === 1) && own[0] === other[0];
	});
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
export const dueIsConfirmed = (task: StoredTask): boolean => task.due !== null && task.dueAuthority !== "candidate";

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
 *   no urgency.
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
		dates:
			task.due === null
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
