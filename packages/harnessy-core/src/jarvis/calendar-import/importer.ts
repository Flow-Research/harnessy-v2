import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { classifyEvent, declaredRelation, isJarvisBlock, MAX_LINKS_PER_EVENT, parseMarkers } from "./classify.ts";
import type { ConsentRecord } from "./consent.ts";
import { type CalendarRead, CalendarReadError } from "./gws-reader.ts";
import { accountLabel, actionKey, identityKey, keyed } from "./keys.ts";
import {
	type ActionDescriptor,
	heuristicCandidates,
	isEligible,
	type KeyedDecision,
	keyDecisions,
	type LinkSubject,
	publicState,
	resolveLink,
	subjectOf,
	type TaskLookup,
	tasksFromDescriptors,
} from "./match.ts";
import {
	type AccountReason,
	type LinkDecision,
	type ObservationStore,
	STORE_VERSION,
	type StoredAccount,
	type StoredEvent,
} from "./observations.ts";

const hour = 3_600_000;
/** The engine scores events up to 168 h ahead. One day back keeps a stable window across a day boundary. */
export const IMPORT_WINDOW = { backHours: 24, aheadHours: 192 } as const;
const PAGE_SIZE = 250;
const MAX_PAGES = 8;

// Only these fields are requested. Location, attendee addresses, organizer
// address, conference data and attachments are never asked for.
const EVENT_FIELDS =
	"nextPageToken,items(id,iCalUID,status,summary,description,start,end,recurringEventId,originalStartTime,organizer/self,attendees(self,responseStatus),eventType)";

/** One account to read. `slug` is the gws folder name and stays in memory only. */
export interface ImportAccount {
	readonly key: string;
	readonly slug: string;
}

export interface ImportOptions {
	readonly accounts: readonly ImportAccount[];
	/** Consent keyed by account key. Only an account with an approved identity is read. */
	readonly consent: ReadonlyMap<string, ConsentRecord>;
	/** Build the read-only reader for one folder name. It is called only for consented, bound accounts. */
	readonly readerFor: (slug: string) => CalendarRead;
	readonly salt: Buffer;
	readonly decisions?: readonly LinkDecision[];
	readonly descriptors?: readonly ActionDescriptor[];
	readonly previousFingerprint?: string;
	/**
	 * The previous stored observations (version 3, same salt). A sparse
	 * cancellation is matched to its meeting through this store's
	 * identity-scoped event key, never through a bare event ID.
	 */
	readonly previous?: ObservationStore;
	readonly now: Date;
}

export interface AccountSummary {
	/** First 12 hex characters of the opaque account key. */
	readonly account: string;
	readonly state: "read" | "unavailable";
	readonly reason?: AccountReason;
	readonly events: number;
	readonly status: Record<StoredEvent["status"], number>;
	readonly response: Record<StoredEvent["response"], number>;
	readonly relation: Record<StoredEvent["relation"], number>;
	readonly flags: {
		readonly eligible: number;
		readonly past: number;
		readonly allDay: number;
		readonly recurring: number;
		readonly organizerSelf: number;
		readonly jarvisBlocks: number;
		readonly copies: number;
		readonly actionMarkers: number;
		readonly taskMarkers: number;
	};
	readonly links: Record<"verified" | "candidate" | "conflict" | "checked_no_match", number>;
}

export interface ImportResult {
	readonly store: ObservationStore;
	readonly changed: boolean;
	readonly accounts: readonly AccountSummary[];
}

interface GoogleTime {
	readonly dateTime?: unknown;
	readonly date?: unknown;
}
const record = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** A Google start or end as an ISO instant. An all-day date starts at midnight in Lagos (UTC+01:00). */
function instantOf(value: unknown): { iso: string; allDay: boolean } | undefined {
	const time = record(value) as GoogleTime;
	if (typeof time.dateTime === "string") {
		const parsed = Date.parse(time.dateTime);
		return Number.isFinite(parsed) ? { iso: new Date(parsed).toISOString(), allDay: false } : undefined;
	}
	if (typeof time.date === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(time.date)) {
		const parsed = Date.parse(`${time.date}T00:00:00+01:00`);
		return Number.isFinite(parsed) ? { iso: new Date(parsed).toISOString(), allDay: true } : undefined;
	}
	return undefined;
}

const responses = new Set(["accepted", "tentative", "declined", "needsAction"]);
function responseOf(item: Record<string, unknown>, organizerSelf: boolean): StoredEvent["response"] {
	const attendees = Array.isArray(item.attendees) ? item.attendees.map(record) : [];
	const self = attendees.find((attendee) => attendee.self === true);
	if (self)
		return responses.has(text(self.responseStatus))
			? (text(self.responseStatus) as StoredEvent["response"])
			: "unknown";
	return organizerSelf ? "accepted" : "unknown";
}

const emptySummary = (account: string, state: AccountSummary["state"], reason?: AccountReason): AccountSummary => ({
	account: accountLabel(account),
	state,
	...(reason ? { reason } : {}),
	events: 0,
	status: { confirmed: 0, tentative: 0, cancelled: 0 },
	response: { accepted: 0, tentative: 0, declined: 0, needsAction: 0, unknown: 0 },
	relation: { preparation: 0, agenda: 0, none: 0, conflict: 0 },
	flags: {
		eligible: 0,
		past: 0,
		allDay: 0,
		recurring: 0,
		organizerSelf: 0,
		jarvisBlocks: 0,
		copies: 0,
		actionMarkers: 0,
		taskMarkers: 0,
	},
	links: { verified: 0, candidate: 0, conflict: 0, checked_no_match: 0 },
});

class TooManyEvents extends Error {}

async function readEvents(read: CalendarRead, from: string, to: string): Promise<Record<string, unknown>[]> {
	const items: Record<string, unknown>[] = [];
	let pageToken: string | undefined;
	for (let page = 0; page < MAX_PAGES; page++) {
		const result = await read([
			"calendar",
			"events",
			"list",
			"--params",
			JSON.stringify({
				calendarId: "primary",
				singleEvents: true,
				orderBy: "startTime",
				// Cancelled occurrences must arrive, or a stale copy elsewhere would still score.
				// Google may return them sparse (ID, series ID, original start, status).
				showDeleted: true,
				timeMin: from,
				timeMax: to,
				maxResults: PAGE_SIZE,
				fields: EVENT_FIELDS,
				...(pageToken ? { pageToken } : {}),
			}),
		]);
		if (Array.isArray(result.items)) items.push(...result.items.map(record));
		pageToken = typeof result.nextPageToken === "string" && result.nextPageToken ? result.nextPageToken : undefined;
		if (!pageToken) return items;
	}
	throw new TooManyEvents();
}

/**
 * Read each consented, bound account once. Keep only opaque keys, flags and
 * timestamps; every title and description is dropped when the function returns.
 * The primary calendar must match the approved identity before events are listed.
 */
/** Failures that another folder for the same approved identity can cover. */
const RETRYABLE: ReadonlySet<AccountReason> = new Set(["auth", "scope", "failed", "too-many-events"]);

export async function importCalendars(options: ImportOptions): Promise<ImportResult> {
	const { salt, now } = options;
	const from = new Date(now.getTime() - IMPORT_WINDOW.backHours * hour).toISOString();
	const to = new Date(now.getTime() + IMPORT_WINDOW.aheadHours * hour).toISOString();
	const identities = new Set<string>();
	const groups = new Set<string>();
	// Successful reads, built into events only after every account is read, so a
	// sparse cancellation can be matched with its series in any account.
	const reads: {
		readonly index: number;
		readonly account: string;
		readonly identity: string;
		readonly items: Record<string, unknown>[];
	}[] = [];
	const accounts: StoredAccount[] = [];
	const events: StoredEvent[] = [];
	const summaries: AccountSummary[] = [];
	const decisions = keyDecisions(salt, options.decisions ?? []);
	const descriptors = options.descriptors ?? [];
	const taskLookup = tasksFromDescriptors(descriptors);
	// Failed reads of an approved identity. A later folder that reads the same
	// identity covers them; the rest stay unavailable.
	const failed: { readonly index: number; readonly account: string; readonly identity: string }[] = [];
	for (const { key: account, slug } of options.accounts) {
		const consent = options.consent.get(account);
		const refuse = (reason: AccountReason) => {
			if (RETRYABLE.has(reason) && consent?.identity)
				failed.push({ index: accounts.length, account, identity: consent.identity });
			accounts.push({ account, state: "unavailable", reason });
			summaries.push(emptySummary(account, "unavailable", reason));
		};
		if (!consent) {
			refuse("no-consent");
			continue;
		}
		// Only an identity bound by the enrollment comparison is trusted.
		if (consent.identity === null || consent.binding !== "enrolled") {
			refuse("unbound");
			continue;
		}
		const outcome = await Effect.runPromise(
			Effect.tryPromise({
				try: async (): Promise<AccountReason | Record<string, unknown>[]> => {
					const read = options.readerFor(slug);
					const primary = await read([
						"calendar",
						"calendars",
						"get",
						"--params",
						JSON.stringify({ calendarId: "primary", fields: "id" }),
					]);
					if (!text(primary.id)) throw new CalendarReadError("failed");
					const identity = identityKey(salt, text(primary.id));
					// The approved identity is checked before any event is listed.
					if (identity !== consent.identity) return "identity-changed";
					if (identities.has(identity)) return "duplicate-account";
					// The identity counts as read only after the last page succeeds, so a
					// failed listing does not hide a later folder for the same account.
					const listed = await readEvents(read, from, to);
					identities.add(identity);
					return listed;
				},
				catch: (cause): AccountReason =>
					cause instanceof TooManyEvents
						? "too-many-events"
						: cause instanceof CalendarReadError
							? cause.reason
							: "failed",
			}).pipe(Effect.result),
		);
		if (Result.isFailure(outcome)) {
			refuse(outcome.failure);
			continue;
		}
		if (typeof outcome.success === "string") {
			refuse(outcome.success);
			continue;
		}
		reads.push({ index: accounts.length, account, identity: consent.identity, items: outcome.success });
		accounts.push({ account, state: "read" });
		summaries.push(emptySummary(account, "read"));
	}
	// Raw calendar IDs stay in this map, in memory, for the length of this call.
	// Google scopes event IDs to one calendar, so an event or series ID maps to
	// its calendar UID only within the same identity, never across accounts.
	const uidWithin = new Map<string, string>();
	const known = new Map(
		(options.previous?.version === STORE_VERSION ? options.previous.events : []).map((stored) => [
			stored.key,
			stored,
		]),
	);
	// Whether Julian organises a series, per identity, for sparse cancellations.
	const organisedSeries = new Map<string, boolean>();
	for (const { identity, items } of reads)
		for (const item of items) {
			const uid = text(item.iCalUID);
			const recurring = text(item.recurringEventId);
			for (const id of [text(item.id), recurring]) if (uid && id) uidWithin.set(`${identity}\u0000${id}`, uid);
			if (recurring && record(item.organizer).self === true)
				organisedSeries.set(`${identity}\u0000${recurring}`, true);
		}
	const uidOf = (identity: string, id: string) => (id ? uidWithin.get(`${identity}\u0000${id}`) : undefined);
	for (const { index, account, identity, items } of reads) {
		const accountEvents: StoredEvent[] = [];
		let copies = 0;
		for (const item of items) {
			const id = text(item.id);
			const status = text(item.status);
			if (!id || (status !== "confirmed" && status !== "tentative" && status !== "cancelled")) continue;
			const start = instantOf(item.start);
			const end = instantOf(item.end);
			const recurring = text(item.recurringEventId);
			const original = recurring ? instantOf(item.originalStartTime) : undefined;
			// A cancellation may come without its times. It is kept as opaque
			// cancellation evidence; every other event needs a start and an end.
			const sparse = !start || !end;
			if (sparse && status !== "cancelled") continue;
			// Text stays in these two locals and is gone when the loop turns.
			const title = text(item.summary);
			const description = text(item.description);
			const key = keyed(salt, "event", identity, id);
			// A sparse cancellation is matched, in this order, to its series in the
			// same calendar, or to the same event of this identity in the previous
			// import. Otherwise it is unresolved: the provider withholds every signal
			// that it could belong to.
			const sameCalendarUid = text(item.iCalUID) || uidOf(identity, recurring) || uidOf(identity, id);
			const remembered = sparse && !sameCalendarUid ? known.get(key) : undefined;
			const unresolved = sparse && !sameCalendarUid && !remembered;
			const organizerSelf =
				record(item.organizer).self === true ||
				(sparse && recurring !== "" && organisedSeries.get(`${identity}\u0000${recurring}`) === true) ||
				remembered?.organizerSelf === true;
			const markers = parseMarkers(`${title}\n${description}`, salt);
			const candidates = heuristicCandidates(title, description, descriptors);
			// One meeting seen through several accounts shares one copy group: the
			// stable calendar UID, plus the original start for a recurring occurrence.
			// A one-time meeting keeps its group when it moves.
			const uid = sameCalendarUid || `${identity}:${id}`;
			const copyGroup =
				remembered?.copyGroup ??
				(recurring
					? keyed(salt, "ical", uid, "occurrence", original?.iso ?? start?.iso ?? `event:${id}`)
					: keyed(salt, "ical", uid, "once"));
			if (groups.has(copyGroup)) copies++;
			groups.add(copyGroup);
			// Event and series keys come from the verified primary identity, not the
			// folder, so a decision still applies when another folder reads the same calendar.
			accountEvents.push({
				key,
				account,
				copyGroup,
				series: recurring ? keyed(salt, "series", identity, recurring) : null,
				occurrence: original?.iso ?? remembered?.occurrence ?? null,
				start: start?.iso ?? null,
				end: end?.iso ?? null,
				allDay: start?.allDay ?? false,
				status,
				response: responseOf(item, organizerSelf),
				organizerSelf,
				jarvisBlock: organizerSelf && isJarvisBlock(title, description),
				relation: classifyEvent(title, description, organizerSelf),
				declared: declaredRelation(title, description, organizerSelf),
				incomplete: markers.length > MAX_LINKS_PER_EVENT || candidates.length > MAX_LINKS_PER_EVENT,
				markers: markers.slice(0, MAX_LINKS_PER_EVENT),
				candidates: candidates.slice(0, MAX_LINKS_PER_EVENT).map((actionId) => actionKey(salt, actionId)),
				unresolved,
			});
		}
		events.push(...accountEvents);
		summaries[index] = summarise(account, accountEvents, copies, { salt, decisions, descriptors, taskLookup }, now);
	}
	for (const { index, account, identity } of failed) {
		if (!identities.has(identity)) continue;
		accounts[index] = { account, state: "unavailable", reason: "duplicate-account" };
		summaries[index] = emptySummary(account, "unavailable", "duplicate-account");
	}
	const body = { accounts, events };
	const fingerprint = createHash("sha256").update(JSON.stringify(body)).digest("hex");
	return {
		store: { version: STORE_VERSION, importedAt: now.toISOString(), window: { from, to }, fingerprint, ...body },
		changed: fingerprint !== options.previousFingerprint,
		accounts: summaries,
	};
}

interface SummaryLookups {
	readonly salt: Buffer;
	readonly decisions: readonly KeyedDecision[];
	readonly descriptors: readonly ActionDescriptor[];
	readonly taskLookup: TaskLookup;
}

/**
 * Count link states with the same lookups as the provider: known actions resolve
 * their task markers, and every other subject is an action key seen in the data.
 */
function summarise(
	account: string,
	events: readonly StoredEvent[],
	copies: number,
	lookups: SummaryLookups,
	now: Date,
): AccountSummary {
	const base = emptySummary(account, "read");
	const status = { ...base.status };
	const response = { ...base.response };
	const relation = { ...base.relation };
	const flags = { ...base.flags, copies };
	const links = { ...base.links };
	const known = new Map<string, LinkSubject>();
	for (const descriptor of lookups.descriptors) {
		const subject = subjectOf(lookups.salt, descriptor.actionId, lookups.taskLookup);
		known.set(subject.action, subject);
	}
	for (const event of events) {
		status[event.status]++;
		response[event.response]++;
		relation[event.relation]++;
		if (isEligible(event, now)) flags.eligible++;
		if (event.start !== null && Date.parse(event.start) < now.getTime()) flags.past++;
		if (event.allDay) flags.allDay++;
		if (event.series) flags.recurring++;
		if (event.organizerSelf) flags.organizerSelf++;
		if (event.jarvisBlock) flags.jarvisBlocks++;
		flags.actionMarkers += event.markers.filter((marker) => marker.kind === "action").length;
		flags.taskMarkers += event.markers.filter((marker) => marker.kind === "task").length;
		const subjects = new Map(known);
		for (const key of [
			...event.markers.filter((marker) => marker.kind === "action").map((marker) => marker.key),
			...event.candidates,
			...lookups.decisions.map((decision) => decision.action),
		])
			if (!subjects.has(key)) subjects.set(key, { action: key, tasks: [], sharedTasks: [] });
		const linked = [...subjects.values()]
			.map((subject) => publicState(resolveLink(event, subject, lookups.decisions).state))
			.filter((state) => state !== "checked_no_match");
		if (linked.length === 0) links.checked_no_match++;
		for (const state of linked) links[state]++;
	}
	return { ...base, events: events.length, status, response, relation, flags, links };
}
