import { plainText } from "./classify.ts";
import { actionKey, taskKey } from "./keys.ts";
import type { LinkDecision, StoredEvent } from "./observations.ts";

/** Evidence states from the signed-off v3 spec. */
export type EvidenceState = "unavailable" | "checked_no_match" | "candidate" | "conflict" | "verified";

/**
 * In-memory words that describe one action, used only to propose candidates at
 * import time. A candidate needs a deliverable word AND an actor or project word.
 * `taskIds` lets a `Task ID` marker resolve to this action.
 */
export interface ActionDescriptor {
	readonly actionId: string;
	readonly taskIds?: readonly string[];
	readonly deliverable: readonly string[];
	readonly actorOrProject: readonly string[];
}

/**
 * One task-and-action lookup, shared by the import summary and the provider.
 * `actionsOf` tells whether a task marker names one action or several.
 */
export interface TaskLookup {
	readonly tasksOf: (actionId: string) => readonly string[];
	readonly actionsOf: (taskId: string) => readonly string[];
}
export const NO_TASKS: TaskLookup = { tasksOf: () => [], actionsOf: () => [] };
export const tasksFromDescriptors = (descriptors: readonly ActionDescriptor[]): TaskLookup => ({
	tasksOf: (actionId) =>
		descriptors
			.filter((descriptor) => descriptor.actionId.toLowerCase() === actionId.toLowerCase())
			.flatMap((descriptor) => descriptor.taskIds ?? []),
	actionsOf: (taskId) => [
		...new Set(
			descriptors
				.filter((descriptor) => (descriptor.taskIds ?? []).some((id) => id.toLowerCase() === taskId.toLowerCase()))
				.map((descriptor) => descriptor.actionId.toLowerCase()),
		),
	],
});

const MIN_TERM = 4;
const wordsOf = (text: string) =>
	plainText(text)
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(Boolean);
const hasTerm = (bag: ReadonlySet<string>, term: string) => {
	const parts = wordsOf(term);
	// Exact whole words only. Similar spelling is never a match.
	return parts.length > 0 && parts.join("").length >= MIN_TERM && parts.every((part) => bag.has(part));
};

/**
 * Heuristic proposals, returned as action IDs in memory. They are scored 0 until
 * a person accepts them. A busy interval, a shared attendee or similar spelling is
 * never enough: attendees are not read, and terms must match exact whole words on
 * both axes.
 */
export function heuristicCandidates(
	title: string,
	description: string,
	descriptors: readonly ActionDescriptor[],
): string[] {
	const bag = new Set(wordsOf(`${title}\n${description}`));
	return descriptors
		.filter(
			(descriptor) =>
				descriptor.deliverable.some((term) => hasTerm(bag, term)) &&
				descriptor.actorOrProject.some((term) => hasTerm(bag, term)),
		)
		.map((descriptor) => descriptor.actionId);
}

/**
 * An action as the stored data sees it: keyed hashes only. `tasks` are tasks
 * whose marker names only this action. `sharedTasks` belong to several actions:
 * their marker cannot say which work the meeting needs, so it gives a candidate.
 */
export interface LinkSubject {
	readonly action: string;
	readonly tasks: readonly string[];
	readonly sharedTasks: readonly string[];
}
export const subjectOf = (salt: Buffer, actionId: string, lookup: TaskLookup): LinkSubject => {
	const tasks = lookup.tasksOf(actionId);
	const shared = (taskId: string) => lookup.actionsOf(taskId).length > 1;
	return {
		action: actionKey(salt, actionId),
		tasks: tasks.filter((taskId) => !shared(taskId)).map((taskId) => taskKey(salt, taskId)),
		sharedTasks: tasks.filter(shared).map((taskId) => taskKey(salt, taskId)),
	};
};

/** A human decision with its action ID replaced by the keyed hash. */
export interface KeyedDecision extends Omit<LinkDecision, "actionId"> {
	readonly action: string;
}
export const keyDecisions = (salt: Buffer, decisions: readonly LinkDecision[]): KeyedDecision[] =>
	decisions.map(({ actionId, ...rest }) => ({ ...rest, action: actionKey(salt, actionId) }));

export type ExplicitRelation = "preparation" | "agenda";

/**
 * The outcome of merging all evidence for one action and one meeting occurrence.
 * `closed` (a closed occurrence of an accepted series) and `rejected` (a human
 * rejection with nothing opposing it) are distinct from `checked_no_match`, so a
 * merge across copies cannot lose them. Both give no signal.
 */
export interface LinkResolution {
	readonly state: Exclude<EvidenceState, "unavailable"> | "closed" | "rejected" | "cancelled";
	readonly relation?: ExplicitRelation;
}

/** The engine-facing state: closed and rejected occurrences are checked, with no match. */
export const publicState = (state: LinkResolution["state"]): Exclude<EvidenceState, "unavailable"> =>
	state === "closed" || state === "rejected" || state === "cancelled" ? "checked_no_match" : state;

/** The facts one copy of an occurrence holds about one action, from opaque data only. */
export interface CopyEvidence {
	/** More links than are stored: one of the dropped links could contradict the rest. */
	readonly incomplete: boolean;
	/** An explicit link: a marker on Julian's own event, or an accepted decision. */
	readonly linked: boolean;
	readonly rejected: boolean;
	readonly closed: boolean;
	/** Relations named explicitly: marker labels, accepted decisions and `Jarvis-Relation`. */
	readonly relations: readonly ExplicitRelation[];
	/** Contradictory `Jarvis-Relation` declarations on the event. */
	readonly declaredConflict: boolean;
	/** A proposal only: a marker in someone else's invite, a shared task marker, or a heuristic match. */
	readonly candidate: boolean;
	/** The free-text reading says preparation. Used only when no relation is named. */
	readonly freeTextPreparation: boolean;
}

/** Collect what one stored copy says about one action. Nothing is decided here. */
export function collectEvidence(
	event: StoredEvent,
	subject: LinkSubject,
	decisions: readonly KeyedDecision[],
): CopyEvidence {
	const marked = event.markers.filter((marker) =>
		marker.kind === "action" ? marker.key === subject.action : subject.tasks.includes(marker.key),
	);
	// Anyone who invites Julian can write a marker into the invite. A marker is an
	// explicit link only on an event Julian organised; otherwise it is a candidate.
	const explicit = event.organizerSelf ? marked : [];
	const relevant = decisions.filter(
		(decision) =>
			decision.action === subject.action &&
			((decision.target.kind === "event" && decision.target.key === event.key) ||
				// Series evidence needs a valid original start, or a closed occurrence could not be recognised.
				(decision.target.kind === "series" &&
					event.series !== null &&
					event.occurrence !== null &&
					decision.target.key === event.series)),
	);
	const accepted = relevant.filter((decision) => decision.decision === "accept");
	const sharedMarked = event.markers.some(
		(marker) => marker.kind === "task" && subject.sharedTasks.includes(marker.key),
	);
	return {
		incomplete: event.incomplete,
		linked: explicit.length > 0 || accepted.length > 0,
		rejected: relevant.some((decision) => decision.decision === "reject"),
		// A closed occurrence of an accepted series is done. Later occurrences stay open.
		closed:
			event.occurrence !== null &&
			accepted.some(
				(decision) =>
					decision.target.kind === "series" &&
					decision.closedOccurrences.some((closed) => Date.parse(closed) === Date.parse(event.occurrence ?? "")),
			),
		relations: [
			...explicit.map((marker) => marker.relation),
			...accepted.map((decision) => decision.relation),
			event.declared === "preparation" || event.declared === "agenda" ? event.declared : undefined,
		].filter((relation) => relation !== undefined),
		declaredConflict: event.declared === "conflict",
		candidate: marked.length > 0 || sharedMarked || event.candidates.includes(subject.action),
		freeTextPreparation: event.relation === "preparation",
	};
}

/**
 * Merge the evidence of every copy of one occurrence, with this precedence:
 * 1. a closure suppresses the occurrence;
 * 2. incomplete stored links give a conflict;
 * 3. a rejection opposed by any explicit link or acceptance gives a conflict;
 * 4. a link with contradictory declarations, or both relations named, gives a conflict;
 * 5. otherwise an explicit link is verified, and matching relations give one relation;
 * 6. otherwise a rejection, a candidate, or no match.
 * The union of the copies' evidence decides, so copy and account order do not matter.
 */
export function mergeEvidence(copies: readonly CopyEvidence[]): LinkResolution {
	const any = (pick: (copy: CopyEvidence) => boolean) => copies.some(pick);
	if (any((copy) => copy.closed)) return { state: "closed" };
	if (any((copy) => copy.incomplete)) return { state: "conflict" };
	const linked = any((copy) => copy.linked);
	const rejected = any((copy) => copy.rejected);
	if (rejected && linked) return { state: "conflict" };
	if (linked) {
		if (any((copy) => copy.declaredConflict)) return { state: "conflict" };
		const named = new Set(copies.flatMap((copy) => copy.relations));
		if (named.size > 1) return { state: "conflict" };
		const relation = [...named][0] ?? (any((copy) => copy.freeTextPreparation) ? "preparation" : "agenda");
		return { state: "verified", relation };
	}
	if (rejected) return { state: "rejected" };
	return any((copy) => copy.candidate) ? { state: "candidate" } : { state: "checked_no_match" };
}

/** Decide the link between one stored copy and one action: the single-copy merge. */
export function resolveLink(
	event: StoredEvent,
	subject: LinkSubject,
	decisions: readonly KeyedDecision[],
): LinkResolution {
	return mergeEvidence([collectEvidence(event, subject, decisions)]);
}

/** An event can feed the engine only when it is confirmed, accepted by Julian, not a Jarvis block, and not past. */
export function isEligible(event: StoredEvent, at: Date): boolean {
	return (
		event.status === "confirmed" &&
		event.response === "accepted" &&
		!event.jarvisBlock &&
		event.start !== null &&
		Date.parse(event.start) >= at.getTime()
	);
}

/** One meeting occurrence for one action, after every copy is merged. */
export interface OccurrenceResult {
	readonly resolution: LinkResolution;
	/** Present only when the occurrence gives the engine a signal. */
	readonly signal?: { readonly start: string; readonly relation: ExplicitRelation };
}

/**
 * Merge every copy of one meeting occurrence for one action: link evidence first
 * (`mergeEvidence`), then the schedule, in one place.
 * - Julian's own (organizer) copy is authoritative for the current start and for
 *   cancellation. If it is cancelled (also as a sparse record), the occurrence is
 *   `cancelled` (no signal). Organizer copies that disagree give `conflict`.
 * - Without an organizer copy, copies that disagree on the current start or on
 *   cancellation give `conflict`, because no copy can be trusted over another.
 * - Attendance needs a confirmed copy that Julian accepted. A cancelled copy never
 *   supplies it, and a decline on one copy stays local to that copy.
 */
export function mergeOccurrence(
	copies: readonly StoredEvent[],
	subject: LinkSubject,
	decisions: readonly KeyedDecision[],
	at: Date,
): OccurrenceResult {
	const resolution = mergeEvidence(copies.map((event) => collectEvidence(event, subject, decisions)));
	if (resolution.state !== "verified" || !resolution.relation) return { resolution };
	const organizer = copies.filter((event) => event.organizerSelf);
	const authorities = organizer.length > 0 ? organizer : copies;
	// Cancellation: the authorities must agree. A sparse cancellation record has no
	// times, so it is compared on status only.
	const cancelled = authorities.filter((event) => event.status === "cancelled");
	if (cancelled.length === authorities.length) return { resolution: { state: "cancelled" } };
	if (cancelled.length > 0) return { resolution: { state: "conflict" } };
	// Schedule: the live authorities must agree on the current start.
	const schedules = new Set(authorities.map((event) => `${Date.parse(event.start ?? "")}|${event.status}`));
	if (schedules.size > 1) return { resolution: { state: "conflict" } };
	const authority = authorities[0];
	if (!authority?.start) return { resolution };
	// Attendance: a live (confirmed) copy that Julian accepted. A cancelled copy
	// never supplies attendance, and a decline on one copy stays local to it.
	const attended = copies.some((event) => event.status === "confirmed" && event.response === "accepted");
	const eligible =
		authority.status === "confirmed" &&
		attended &&
		!copies.some((event) => event.jarvisBlock) &&
		Date.parse(authority.start) >= at.getTime();
	return eligible ? { resolution, signal: { start: authority.start, relation: resolution.relation } } : { resolution };
}
