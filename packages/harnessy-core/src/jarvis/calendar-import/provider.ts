import type { Availability, CalendarSignal, PriorityProviders } from "../tasks/priority-evidence.ts";
import {
	type EvidenceState,
	isEligible,
	keyDecisions,
	NO_TASKS,
	resolveLink,
	subjectOf,
	type TaskLookup,
} from "./match.ts";
import type { LinkDecision, ObservationStore } from "./observations.ts";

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
	// No account read means nothing was checked, even when no account failed.
	if (!store.accounts.some((account) => account.state === "read")) return { state: "unavailable", signals: [] };
	const subject = subjectOf(options.salt, actionId, options.taskLookup ?? NO_TASKS);
	const decisions = keyDecisions(options.salt, options.decisions());
	const byGroup = new Map<string, CalendarSignal>();
	let candidate = false;
	let conflict = false;
	const links = store.events.map((event) => ({ event, link: resolveLink(event, subject, decisions) }));
	for (const { link } of links) {
		if (link.state === "candidate") candidate = true;
		if (link.state === "conflict") conflict = true;
	}
	// Gather the explicit relation evidence for this action per meeting occurrence
	// (copy group), from every copy, before any signal is chosen. Copy and account
	// order cannot change the result:
	// - a conflict on any copy, or both relations named anywhere, suppresses the occurrence;
	// - one named relation applies to every copy, so matching evidence gives one signal;
	// - with no named relation, the free-text reading decides, preferring preparation.
	const groups = new Map<string, typeof links>();
	for (const entry of links) {
		if (entry.link.state !== "verified" && entry.link.state !== "conflict") continue;
		groups.set(entry.event.copyGroup, [...(groups.get(entry.event.copyGroup) ?? []), entry]);
	}
	for (const [copyGroup, copies] of groups) {
		const named = new Set(copies.flatMap(({ link }) => link.declared ?? []));
		for (const { event } of links)
			if (event.copyGroup === copyGroup && (event.declared === "preparation" || event.declared === "agenda"))
				named.add(event.declared);
		const contradicted =
			copies.some(({ link }) => link.state === "conflict") ||
			links.some(({ event }) => event.copyGroup === copyGroup && event.declared === "conflict") ||
			named.size > 1;
		if (contradicted) {
			conflict = true;
			continue;
		}
		const eligible = copies.filter(({ event, link }) => link.state === "verified" && isEligible(event, at));
		// The earliest eligible copy, so the account order cannot change the start.
		const first = [...eligible].sort((x, y) => Date.parse(x.event.start) - Date.parse(y.event.start))[0];
		if (!first) continue;
		const relation =
			[...named][0] ?? (eligible.some(({ link }) => link.relation === "preparation") ? "preparation" : "agenda");
		byGroup.set(copyGroup, { start: first.event.start, relation });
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
