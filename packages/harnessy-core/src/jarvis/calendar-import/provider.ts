import type { Availability, CalendarSignal, PriorityProviders } from "../tasks/priority-evidence.ts";
import { type EvidenceState, keyDecisions, mergeOccurrence, NO_TASKS, subjectOf, type TaskLookup } from "./match.ts";
import { type LinkDecision, type ObservationStore, STORE_VERSION, type StoredEvent } from "./observations.ts";

// The engine's own provider types from `tasks/priority-evidence.ts`.
export type { Availability, CalendarSignal };
/** The calendar half of the priority engine's provider interface. */
export type CalendarPriorityProvider = Pick<PriorityProviders, "calendar">;

/** Stored observations older than this cannot prove absence and give `unavailable`. */
export const OBSERVATIONS_MAX_AGE_MS = 2 * 3_600_000;

export interface CalendarProviderOptions {
	/** The importer salt. Action and task IDs are compared as keyed hashes. */
	readonly salt: Buffer;
	/** Read the latest stored observations. Called once per query, so a new import is seen. */
	readonly observations: () => ObservationStore | undefined;
	readonly decisions: () => readonly LinkDecision[];
	readonly taskLookup?: TaskLookup;
	readonly maxAgeMs?: number;
}

export interface CalendarEvidence {
	readonly state: EvidenceState;
	readonly signals: readonly CalendarSignal[];
}

/**
 * Evidence for one action at one instant. Only verified, eligible events become
 * signals. Copies of one meeting seen through several accounts give at most one
 * signal, chosen after matching, so a declined copy cannot hide an accepted one.
 */
export function calendarEvidence(options: CalendarProviderOptions, actionId: string, at: Date): CalendarEvidence {
	const store = options.observations();
	const age = store ? at.getTime() - Date.parse(store.importedAt) : Number.NaN;
	if (!store || !(age >= 0 && age <= (options.maxAgeMs ?? OBSERVATIONS_MAX_AGE_MS)))
		return { state: "unavailable", signals: [] };
	// A store written before version 3 groups one-time copies by start and lacks
	// cancellations. It cannot prove anything until the next import replaces it.
	if (store.version !== STORE_VERSION) return { state: "unavailable", signals: [] };
	// No account read means nothing was checked, even when no account failed.
	if (!store.accounts.some((account) => account.state === "read")) return { state: "unavailable", signals: [] };
	const subject = subjectOf(options.salt, actionId, options.taskLookup ?? NO_TASKS);
	const decisions = keyDecisions(options.salt, options.decisions());
	const byGroup = new Map<string, CalendarSignal>();
	let candidate = false;
	let conflict = false;
	// All copies of one meeting occurrence are merged in one place
	// (`mergeOccurrence`): link evidence, then the schedule, where Julian's own
	// copy decides the start and cancellation. Copy and account order do not matter.
	const occurrences = new Map<string, StoredEvent[]>();
	for (const event of store.events)
		occurrences.set(event.copyGroup, [...(occurrences.get(event.copyGroup) ?? []), event]);
	// An unresolved sparse cancellation could cancel any meeting that its account
	// does not show live (for a recurring one, at the same original start). Such a
	// meeting's identity is ambiguous, so its link is withheld as a conflict.
	const unresolved = store.events.filter((event) => event.unresolved);
	const ambiguous = (copies: readonly StoredEvent[]) =>
		unresolved.some(
			(cancellation) =>
				!copies.some((event) => event.account === cancellation.account) &&
				(cancellation.occurrence === null ||
					copies.some(
						(event) =>
							Date.parse(event.occurrence ?? event.start ?? "") === Date.parse(cancellation.occurrence ?? ""),
					)),
		);
	for (const [copyGroup, copies] of occurrences) {
		if (copies.every((event) => event.unresolved)) continue;
		const { resolution, signal } = mergeOccurrence(copies, subject, decisions, at);
		if (resolution.state === "candidate") candidate = true;
		if (resolution.state === "conflict") conflict = true;
		if (resolution.state === "verified" && ambiguous(copies)) {
			conflict = true;
			continue;
		}
		if (signal) byGroup.set(copyGroup, signal);
	}
	const signals = [...byGroup.values()].sort(
		(a, b) => Date.parse(a.start) - Date.parse(b.start) || (a.relation < b.relation ? -1 : 1),
	);
	if (signals.length > 0) return { state: "verified", signals };
	// Absence is proven only when every approved account was read. A duplicate folder
	// is an identity that another folder read. A folder without consent is outside the
	// approved set; at least one account was read (checked above), so it does not block proof.
	if (
		store.accounts.some(
			(account) =>
				account.state !== "read" && account.reason !== "duplicate-account" && account.reason !== "no-consent",
		)
	)
		return { state: "unavailable", signals: [] };
	return { state: conflict ? "conflict" : candidate ? "candidate" : "checked_no_match", signals: [] };
}

/** The calendar half of the priority engine's provider interface. */
export function calendarImportProvider(options: CalendarProviderOptions): CalendarPriorityProvider {
	return {
		calendar: async (actionId, at) => {
			const evidence = calendarEvidence(options, actionId, at);
			return evidence.state === "unavailable" ? "unavailable" : evidence.signals;
		},
	};
}
