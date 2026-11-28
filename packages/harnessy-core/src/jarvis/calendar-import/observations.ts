import { z } from "zod";
import { readOwnerJson } from "./owner-file.ts";

/**
 * The stored calendar observations. Only opaque keys, derived flags and
 * timestamps are allowed here. Titles, descriptions, locations, attendees,
 * addresses, folder names and raw marker values never enter this shape, so they
 * cannot reach storage, logs or sync.
 */
const key = z.string().regex(/^[a-f0-9]{64}$/u);
const instant = z.iso.datetime({ offset: true });
const marker = z.strictObject({
	kind: z.enum(["action", "task"]),
	key,
	relation: z.enum(["preparation", "agenda"]).optional(),
});
export const storedEvent = z.strictObject({
	key,
	account: key,
	/**
	 * Same meeting and occurrence seen through more than one account: the calendar
	 * UID, plus the original start for a recurring occurrence. The provider merges
	 * each group once.
	 */
	copyGroup: key,
	series: key.nullable(),
	occurrence: instant.nullable(),
	/** Null only for a sparse cancellation record, which Google may send without times. */
	start: instant.nullable(),
	end: instant.nullable(),
	allDay: z.boolean(),
	status: z.enum(["confirmed", "tentative", "cancelled"]),
	response: z.enum(["accepted", "tentative", "declined", "needsAction", "unknown"]),
	organizerSelf: z.boolean(),
	jarvisBlock: z.boolean(),
	/** `conflict`: contradictory `Jarvis-Relation` markers. Any link to the event is a conflict. */
	relation: z.enum(["preparation", "agenda", "none", "conflict"]),
	/** Explicit `Jarvis-Relation` declaration on Julian's own event, kept apart from the free-text reading. */
	declared: z.enum(["preparation", "agenda", "conflict"]).nullable(),
	/** True when the event had more links than are stored. Such an event resolves to `conflict`. */
	incomplete: z.boolean(),
	markers: z.array(marker).max(64),
	/** Keyed hashes of the action IDs that the local heuristic proposed. */
	candidates: z.array(key).max(64),
	/**
	 * A sparse cancellation that matched no meeting: neither its series in the same
	 * calendar nor this event in the previous import. It could cancel any meeting
	 * its account does not show live, so the provider withholds those signals.
	 */
	unresolved: z.boolean().default(false),
});
export type StoredEvent = z.infer<typeof storedEvent>;

export const accountReasons = [
	"no-consent",
	"unbound",
	"auth",
	"scope",
	"failed",
	"identity-changed",
	"duplicate-account",
	"too-many-events",
] as const;
export type AccountReason = (typeof accountReasons)[number];
export const storedAccount = z.strictObject({
	account: key,
	state: z.enum(["read", "unavailable"]),
	reason: z.enum(accountReasons).optional(),
});
export type StoredAccount = z.infer<typeof storedAccount>;

/**
 * Version 3 groups one-time copies by calendar UID and stores cancellations.
 * A version 2 file is still read, so the next import can replace it, but the
 * provider treats it as unavailable: its copy groups cannot be trusted.
 */
export const STORE_VERSION = 3;
export const observationStore = z.strictObject({
	version: z.union([z.literal(2), z.literal(STORE_VERSION)]),
	importedAt: instant,
	window: z.strictObject({ from: instant, to: instant }),
	fingerprint: key,
	accounts: z.array(storedAccount),
	events: z.array(storedEvent),
});
export type ObservationStore = z.infer<typeof observationStore>;

export function readObservations(path: string): ObservationStore | undefined {
	return readOwnerJson(path, "observations file", (value) => observationStore.parse(value));
}

/**
 * Human decisions about links. The importer and agents never write this file:
 * a heuristic match stays a candidate until a person accepts it here.
 * A series target covers every occurrence; `closedOccurrences` lists original
 * occurrence starts that are done, so later occurrences stay open.
 */
export const linkDecision = z.strictObject({
	actionId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u),
	target: z.strictObject({ kind: z.enum(["event", "series"]), key }),
	decision: z.enum(["accept", "reject"]),
	relation: z.enum(["preparation", "agenda"]).optional(),
	decidedBy: z.string().trim().min(1).max(64),
	decidedAt: instant,
	closedOccurrences: z.array(instant).default([]),
});
export type LinkDecision = z.output<typeof linkDecision>;
const decisionsFile = z.strictObject({ version: z.literal(1), decisions: z.array(linkDecision) });

export function readDecisions(path: string): readonly LinkDecision[] {
	return readOwnerJson(path, "decisions file", (value) => decisionsFile.parse(value).decisions) ?? [];
}
