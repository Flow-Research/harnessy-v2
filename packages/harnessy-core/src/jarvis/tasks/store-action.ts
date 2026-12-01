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

/**
 * One spelling for a name: Unicode NFKC (so "José" typed with a separate accent
 * equals "José"), lower case, no "@" in front, no bracketed note at the end
 * ("Julian Duru (CEO)"), no punctuation at either end, single spaces.
 */
const fold = (value: string): string =>
	value
		.normalize("NFKC")
		.toLowerCase()
		.replace(/\s*[([{][^()[\]{}]*[)\]}]\s*$/u, "")
		.replace(/^[\s\p{P}@]+|[\s\p{P}]+$/gu, "")
		.split(/\s+/u)
		.filter(Boolean)
		.join(" ");

/** Words that mean the user, whatever names are configured. */
const SELF_WORDS: ReadonlySet<string> = new Set(["me", "i", "myself", "self"]);
/** "d" or "d." gives "d". Any other word gives undefined. */
const initialOf = (word: string): string | undefined => {
	const letters = Array.from(word.replace(/\.$/u, ""));
	return letters.length === 1 ? letters[0] : undefined;
};

/**
 * True when `owner` names the user.
 *
 * - "me", "I", "myself" and "self" always mean the user.
 * - An exact match always counts, after the two texts get one spelling: see
 *   `fold`.
 * - An owner of one word also matches a configured name that starts with
 *   that word: "Julian" matches the configured name "Julian Duru".
 * - An owner of two words matches a configured name of two or more words
 *   when one word is equal and the other is an initial: "Julian D", "Julian
 *   D." and "J. Duru" match "Julian Duru". The words compared are the first
 *   and the last word of the configured name.
 * - The opposite direction never matches. A configured name of one word does
 *   not claim an owner of several words, so "julian" does not match "Julian
 *   Okafor", "Julian and Seyi", "Julian D." or "Julian Duru".
 *
 * An owner that names several people ("A and B", "A, B", "A & B", "A / B") has
 * three or more words, or is not the first word of a name, so it matches only
 * when the whole text is a configured name. Any other spelling of the user's
 * name must be added to the configured names.
 */
export const ownerIsSelf = (owner: string, ownerNames: ReadonlyArray<string>): boolean => {
	const own = fold(owner);
	if (own.length === 0) return false;
	if (SELF_WORDS.has(own)) return true;
	const words = own.split(" ");
	return ownerNames.some((name) => {
		const configured = fold(name);
		if (configured.length === 0) return false;
		if (own === configured) return true;
		const parts = configured.split(" ");
		if (parts.length < 2) return false;
		if (words.length === 1) return words[0] === parts[0];
		if (words.length !== 2) return false;
		const first = parts[0]!;
		const last = parts[parts.length - 1]!;
		return (
			(words[0] === first && initialOf(words[1]!) === Array.from(last)[0]) ||
			(words[1] === last && initialOf(words[0]!) === Array.from(first)[0])
		);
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
