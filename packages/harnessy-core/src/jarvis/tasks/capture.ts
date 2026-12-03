/**
 * Write captured follow-ups into the task store and queue them for the VPS.
 *
 * Capture runs inside scheduled jobs (the Fathom poll and the daily brief), so
 * it never blocks on the network: it applies each change to the local cache,
 * appends the same change to the offline queue when sync is configured, and
 * lets one `syncTasks` pass replay the queue. A failed sync leaves the queue
 * for the next pass or for `harnessy jarvis tasks sync`.
 */
import { existsSync, readFileSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import process from "node:process";

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { ingestBriefFile, ingestPublishedBrief } from "./ingest.ts";
import {
	applyMeetingFollowupBatch,
	defaultMeetingLoginName,
	defaultMeetingOwnerNames,
	isFathomNoteFingerprint,
	MEETING_NEXT_STEPS_CAPABILITY,
	type MeetingFollowupItem,
	type MeetingFollowupNote,
	type MeetingFollowupOptions,
	type MeetingOwnerNamesSource,
	meetingFollowupPlan,
} from "./meeting-followups.ts";
import { defaultTasksFile, type StoredTask, TaskRefused, TasksState } from "./store.ts";
import {
	applyQueuedLocally,
	atomicWrite,
	defaultQueuePath,
	enqueueMutation,
	fetchTransport,
	readQueue,
	readSyncToken,
	syncTasks,
	type TasksHeldBack,
	type TasksSyncConfig,
	type TasksTransport,
} from "./sync.ts";

export interface CaptureStoreOptions {
	readonly tasksFile: string;
	/** When set, each change is also queued for the VPS. */
	readonly syncConfig?: TasksSyncConfig;
	readonly queuePath?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);
const cleanNames = (names: ReadonlyArray<unknown> | undefined): string[] =>
	(names ?? []).flatMap((name) =>
		typeof name === "string" && name.trim().length > 0 ? [name.trim().slice(0, 64)] : [],
	);

/**
 * The user's configured names for meeting capture. The first source that gives
 * a name is used: the command option, `fathom.owner_names`, `ownerNames` in the
 * tasks sync configuration file, `HARNESSY_TASKS_OWNER_NAMES`. The recorder of
 * each note is added to these names later, and the login name is used only for
 * a note that has no configured name and no recorder.
 */
export const resolveMeetingOwnerNames = (input: {
	readonly explicit?: ReadonlyArray<string>;
	readonly configured?: ReadonlyArray<string>;
	/** Path of the tasks sync configuration. Only its `ownerNames` key is read; a missing or damaged file gives no name. */
	readonly syncConfigFile?: string;
	readonly env?: NodeJS.ProcessEnv;
}): {
	readonly ownerNames: ReadonlyArray<string>;
	readonly loginName: string | null;
	readonly source: "option" | "config" | "sync-config" | "env" | "none";
} => {
	const env = input.env ?? process.env;
	const loginName = defaultMeetingLoginName(env);
	const fromSync = (): string[] => {
		if (input.syncConfigFile === undefined) return [];
		const parsed = Result.getOrUndefined(
			Result.try((): unknown => JSON.parse(readFileSync(input.syncConfigFile as string, "utf8"))),
		);
		return isRecord(parsed) && Array.isArray(parsed.ownerNames) ? cleanNames(parsed.ownerNames) : [];
	};
	const sources = [
		["option", () => cleanNames(input.explicit)],
		["config", () => cleanNames(input.configured)],
		["sync-config", fromSync],
		["env", () => cleanNames(defaultMeetingOwnerNames(env))],
	] as const;
	for (const [source, read] of sources) {
		const ownerNames = read();
		if (ownerNames.length > 0) return { ownerNames, loginName, source };
	}
	return { ownerNames: [], loginName, source: "none" };
};

/** The line that the poll and a dry run print one time when only the login name was known for a note. */
export const meetingOwnerNamesNotice = (sources: ReadonlyArray<MeetingOwnerNamesSource>): string | null =>
	sources.includes("login")
		? "Owner names are not configured; using the login name."
		: sources.includes("none")
			? "Owner names are not configured and there is no login name; no owner is read as you."
			: null;

/** The capabilities that the task service last reported, kept beside the cache for a pass with no connection. */
export const serviceCapabilitiesPath = (tasksFile: string): string => `${tasksFile}.service-capabilities.json`;

/**
 * Does the task service store Next Steps follow-ups? One health read. With no
 * sync configured the cache is the only store, so the answer is yes. When the
 * service gives no usable answer (not reachable, a proxy page, no JSON), the
 * answer for this pass is no, whatever an earlier pass heard: "no" only defers
 * the Next Steps of a note, and a wrong "yes" would put a batch in the queue
 * that the service cannot take. The last usable answer is saved for reports.
 */
export const learnMeetingCapability = async (
	options: CaptureStoreOptions & {
		readonly transport?: TasksTransport;
		/** False in a dry run: the answer is not saved. */
		readonly persist?: boolean;
	},
): Promise<{ readonly capable: boolean; readonly source: "local" | "service" | "no-answer" }> => {
	if (options.syncConfig === undefined) return { capable: true, source: "local" };
	const config = options.syncConfig;
	const answer = await Effect.runPromise(
		Effect.tryPromise({
			try: async () => {
				const response = await (options.transport ?? fetchTransport).request({
					method: "GET",
					path: "/v1/health",
					token: readSyncToken(config.tokenFile),
					endpoint: config.endpoint,
				});
				if (response.status !== 200 || !response.body.ok || response.body.unparsed === true)
					throw new Error("tasks_health_unavailable");
				return [...(response.body.capabilities ?? [])];
			},
			catch: (error) => error,
		}).pipe(Effect.result),
	);
	if (Result.isFailure(answer)) return { capable: false, source: "no-answer" };
	if (options.persist !== false)
		Result.try(() =>
			atomicWrite(serviceCapabilitiesPath(options.tasksFile), {
				capabilities: answer.success,
				at: new Date().toISOString(),
			}),
		);
	return { capable: answer.success.includes(MEETING_NEXT_STEPS_CAPABILITY), source: "service" };
};

/**
 * A note whose Next Steps wait for a task service that can store them. The
 * list holds paths, fingerprints and times, and no meeting text.
 */
export interface MeetingPendingEntry {
	readonly path: string;
	readonly fingerprint: string;
	/** When the note was listed (ISO time, UTC). */
	readonly firstSeenAt: string;
	/** Days on which a pass could not read the note file, or read another fingerprint in it. */
	readonly attempts: number;
	/** The last such day (YYYY-MM-DD, UTC), so two passes on one day count one time. */
	readonly lastFailedDay: string | null;
	/**
	 * Ids of follow-ups of this note that are in the local store and have no queue
	 * entry, because the queue write failed. The next capture of the note queues
	 * them. Absent when nothing is owed, and in a list from before this field.
	 */
	readonly queueOwed?: ReadonlyArray<string>;
}

/** A pending note that cannot be captured: its file is gone or holds another note. Kept, never deleted. */
export interface MeetingStuckEntry extends MeetingPendingEntry {
	readonly stuckAt: string;
}

export interface MeetingPendingList {
	readonly items: ReadonlyArray<MeetingPendingEntry>;
	readonly stuck: ReadonlyArray<MeetingStuckEntry>;
	/** Stuck entries that left the file because it holds at most `MEETING_STUCK_MAX`. */
	readonly stuckDropped: number;
}

export const MEETING_PENDING_MAX = 500;
export const MEETING_STUCK_MAX = 200;
/** An entry is stuck after this many days with a failed pass, or after `MEETING_PENDING_STUCK_MS`. */
export const MEETING_PENDING_ATTEMPTS_MAX = 3;
export const MEETING_PENDING_STUCK_MS = 7 * 24 * 60 * 60 * 1000;

/** `meeting-capture-pending.json` beside the task cache. */
export const meetingPendingPath = (tasksFile: string): string => {
	const name = basename(tasksFile);
	return join(
		dirname(tasksFile),
		name === "tasks.json" ? "meeting-capture-pending.json" : `${name}.meeting-capture-pending.json`,
	);
};

const EMPTY_PENDING: MeetingPendingList = { items: [], stuck: [], stuckDropped: 0 };
const isInstant = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

const pendingEntry = (entry: unknown): MeetingPendingEntry | undefined => {
	if (
		!isRecord(entry) ||
		typeof entry.path !== "string" ||
		entry.path.length === 0 ||
		entry.path.length > 512 ||
		typeof entry.fingerprint !== "string" ||
		entry.fingerprint.length === 0 ||
		entry.fingerprint.length > 256
	)
		return undefined;
	// A value that is not a list of ids reads as "nothing owed", so an older or damaged entry still loads.
	const queueOwed = (Array.isArray(entry.queueOwed) ? entry.queueOwed : []).filter(
		(id): id is string => typeof id === "string" && id.length > 0 && id.length <= 64,
	);
	return {
		path: entry.path,
		fingerprint: entry.fingerprint,
		firstSeenAt: isInstant(entry.firstSeenAt) ? entry.firstSeenAt : new Date().toISOString(),
		attempts: Number.isInteger(entry.attempts) && (entry.attempts as number) > 0 ? (entry.attempts as number) : 0,
		lastFailedDay: typeof entry.lastFailedDay === "string" ? entry.lastFailedDay.slice(0, 10) : null,
		...(queueOwed.length === 0 ? {} : { queueOwed }),
	};
};

const pendingList = (value: unknown): MeetingPendingList | undefined => {
	if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.items)) return undefined;
	const stuck = Array.isArray(value.stuck) ? value.stuck : [];
	return {
		items: value.items.flatMap((entry) => pendingEntry(entry) ?? []),
		stuck: stuck.flatMap((entry) => {
			const parsed = pendingEntry(entry);
			return parsed === undefined
				? []
				: [
						{
							...parsed,
							stuckAt: isRecord(entry) && isInstant(entry.stuckAt) ? entry.stuckAt : parsed.firstSeenAt,
						},
					];
		}),
		stuckDropped:
			Number.isInteger(value.stuckDropped) && (value.stuckDropped as number) > 0
				? (value.stuckDropped as number)
				: 0,
	};
};

/** The pending and stuck notes. An absent or damaged file reads as an empty list. */
export const readMeetingPendingList = (tasksFile: string): MeetingPendingList =>
	pendingList(
		Result.getOrUndefined(Result.try((): unknown => JSON.parse(readFileSync(meetingPendingPath(tasksFile), "utf8")))),
	) ?? EMPTY_PENDING;

/** The notes that wait for the task service, oldest first. Stuck notes are not in this list. */
export const readMeetingPending = (tasksFile: string): ReadonlyArray<MeetingPendingEntry> =>
	readMeetingPendingList(tasksFile).items;

const sameEntry = (a: { readonly path: string; readonly fingerprint: string }, b: typeof a): boolean =>
	a.path === b.path && a.fingerprint === b.fingerprint;

/** The list with `queueOwed` of one note set to `ids`. No id removes the field. */
const withQueueOwed = (
	list: MeetingPendingList,
	note: { readonly path: string; readonly fingerprint: string },
	ids: ReadonlyArray<string>,
): MeetingPendingList => {
	const mark = <E extends MeetingPendingEntry>(entry: E): E => {
		if (!sameEntry(entry, note)) return entry;
		const { queueOwed: _queueOwed, ...rest } = entry;
		return (ids.length === 0 ? rest : { ...rest, queueOwed: ids }) as E;
	};
	return { ...list, items: list.items.map(mark), stuck: list.stuck.map(mark) };
};

/**
 * Change the pending list in one locked step. A damaged file is moved aside,
 * never overwritten, and the path of the moved file is returned. A file that
 * is there and cannot be read throws, and nothing is written. The stuck
 * list keeps its newest `MEETING_STUCK_MAX` entries and counts the others.
 */
const updateMeetingPending = (
	state: TasksState,
	tasksFile: string,
	update: (list: MeetingPendingList) => MeetingPendingList,
): { readonly damaged?: string } =>
	state.runExclusive(() => {
		const path = meetingPendingPath(tasksFile);
		const read = Result.try(() => readFileSync(path, "utf8"));
		// Only an absent file is an empty list. A list that cannot be read is never replaced.
		if (Result.isFailure(read) && (read.failure as NodeJS.ErrnoException).code !== "ENOENT") throw read.failure;
		const raw = Result.getOrUndefined(read);
		const current =
			raw === undefined
				? EMPTY_PENDING
				: pendingList(Result.getOrUndefined(Result.try((): unknown => JSON.parse(raw))));
		const next = update(current ?? EMPTY_PENDING);
		const moved = current === undefined ? `${path}.damaged-${Date.now()}` : undefined;
		if (moved !== undefined) renameSync(path, moved);
		if (raw !== undefined || next.items.length > 0 || next.stuck.length > 0) {
			const over = Math.max(0, next.stuck.length - MEETING_STUCK_MAX);
			atomicWrite(path, {
				version: 1,
				items: next.items,
				stuck: next.stuck.slice(over),
				stuckDropped: next.stuckDropped + over,
			});
		}
		return moved === undefined ? {} : { damaged: moved };
	});

/**
 * Fathom marked an action item complete and the store holds an open follow-up
 * for the same commitment from the same note. The follow-up stays open: this
 * is only a hint for the user, who closes the item or leaves it.
 */
export interface MeetingCompletionSuggestion {
	readonly id: string;
	readonly title: string;
	readonly notePath: string;
}

export interface MeetingCaptureResult {
	readonly notes: number;
	readonly created: number;
	readonly existing: number;
	readonly queued: number;
	/** Notes whose follow-ups were refused; the note itself stays imported. */
	readonly failed: number;
	/** Next Steps commitments left out because an action item of the same note states them. */
	readonly duplicates: number;
	/** Open follow-ups that Fathom reports as complete. They are reported here and stored nowhere. */
	readonly suggestions: ReadonlyArray<MeetingCompletionSuggestion>;
	/**
	 * Notes captured in the older shape (action items only) because the task
	 * service cannot store Next Steps yet. They are in the pending list.
	 */
	readonly deferred: number;
	/** How the user's names were known, one entry for each kind that a note of this pass used. */
	readonly ownerNamesSources: ReadonlyArray<MeetingOwnerNamesSource>;
	/**
	 * One entry for each note that `failed` counts, with the reason:
	 * `pending_unwritable` and `pending_full` (the note could not be listed for
	 * a later capture of its Next Steps; its action items are stored),
	 * `pending_entry_invalid` (the reader of the list would drop the path or the
	 * fingerprint of the note, so the note is not listed),
	 * `fingerprint_not_standard` (the note cannot be read again from its file,
	 * so it is not listed), or the refusal code of the store.
	 */
	readonly failures: ReadonlyArray<{ readonly path: string; readonly code: string }>;
	/** Present when a damaged pending list was moved to this path and a new list was started. */
	readonly pendingDamaged?: string;
}

export interface MeetingCaptureOptions extends CaptureStoreOptions, MeetingFollowupOptions {
	/**
	 * False when the task service does not offer `meeting-next-steps`. Capture
	 * then stores what the release before Next Steps stored, so the sync queue
	 * holds nothing that the service cannot take, and lists the note as pending.
	 * Default true.
	 */
	readonly serviceCapable?: boolean;
	readonly clock?: () => Date;
}

const isOpen = (item: StoredTask): boolean => item.status !== "done" && item.status !== "dropped";

/** The open stored follow-ups that the completed action items of one note point at. */
const completionSuggestions = (
	items: ReadonlyArray<StoredTask>,
	notePath: string,
	completed: ReadonlyArray<{ readonly actionId: string; readonly summaryId: string | null }>,
): MeetingCompletionSuggestion[] => {
	const ids = new Set(
		completed.flatMap((entry) => [entry.actionId, ...(entry.summaryId === null ? [] : [entry.summaryId])]),
	);
	return items
		.filter((item) => ids.has(item.id) && isOpen(item))
		.map((item) => ({ id: item.id, title: item.title, notePath }));
};

/**
 * Add follow-ups for notes the poll has just written (or for one note that the
 * user names). Never scans other notes and never closes an item.
 */
export const captureMeetingFollowups = (
	notes: ReadonlyArray<MeetingFollowupNote>,
	options: MeetingCaptureOptions,
): MeetingCaptureResult => {
	const state = new TasksState(options.tasksFile);
	const queuePath = options.queuePath ?? defaultQueuePath(options.tasksFile);
	let created = 0;
	let existing = 0;
	let queued = 0;
	let duplicates = 0;
	let deferred = 0;
	let pendingDamaged: string | undefined;
	const failures: Array<{ readonly path: string; readonly code: string }> = [];
	const now = (options.clock ?? (() => new Date()))().toISOString();
	const sources = new Set<MeetingOwnerNamesSource>();
	const suggestions: MeetingCompletionSuggestion[] = [];
	for (const note of notes) {
		const full = meetingFollowupPlan(note, options);
		// The service cannot store the newer fields: keep the older shape now and capture the rest later.
		const defer = options.serviceCapable === false && options.nextSteps !== false && full.batch.items.length > 0;
		const plan = defer ? meetingFollowupPlan(note, { ...options, nextSteps: false }) : full;
		// The same check as the reader of the list makes.
		const entry = pendingEntry({
			path: note.path,
			fingerprint: note.fingerprint,
			firstSeenAt: now,
			attempts: 0,
			lastFailedDay: null,
		});
		if (defer && !isFathomNoteFingerprint(note.fingerprint)) {
			// The note reader refuses this fingerprint, so a later pass could never capture the note from its file.
			failures.push({ path: note.path, code: "fingerprint_not_standard" });
		} else if (defer && entry === undefined) {
			// The reader of the list would drop this entry, so it is not written and not counted as deferred.
			failures.push({ path: note.path, code: "pending_entry_invalid" });
		} else if (defer && entry !== undefined) {
			const listed = Result.try(() =>
				updateMeetingPending(state, options.tasksFile, (list) => {
					if (list.items.some((entry) => sameEntry(entry, note))) return list;
					// A full list drops nothing: this note is reported and not listed.
					if (list.items.length >= MEETING_PENDING_MAX) throw new TaskRefused("pending_full");
					return {
						...list,
						items: [...list.items, entry],
						stuck: list.stuck.filter((entry) => !sameEntry(entry, note)),
					};
				}),
			);
			if (Result.isSuccess(listed)) {
				deferred += 1;
				pendingDamaged = listed.success.damaged ?? pendingDamaged;
			} else
				failures.push({
					path: note.path,
					code:
						listed.failure instanceof TaskRefused && listed.failure.code === "pending_full"
							? "pending_full"
							: "pending_unwritable",
				});
		} else if (options.nextSteps !== false && full.batch.items.length > 0) sources.add(full.ownerNamesSource);
		const batch = plan.batch;
		duplicates += plan.duplicates.length;
		/** True when this pass has no sync and the entry of the note names ids that the queue still needs. */
		let debtKept = false;
		if (batch.items.length > 0) {
			// What an earlier pass stored for this note and could not queue. A pass with no sync reads it too:
			// it queues nothing, so the entry and its ids must stay for a pass that has sync.
			const listedNow = readMeetingPendingList(options.tasksFile);
			const listedEntry = [...listedNow.items, ...listedNow.stuck].find((entry) => sameEntry(entry, note));
			const owed = listedEntry?.queueOwed ?? [];
			debtKept = options.syncConfig === undefined && owed.length > 0;
			/** The ids of the queue entry of this pass, from the local write until the queue write is done. */
			let unqueued: ReadonlyArray<string> = [];
			/** The owed ids that this pass has not queued. A pass with the older shape queues only a part. */
			let stillOwed: ReadonlyArray<string> = owed;
			const capture = () => {
				const result = applyMeetingFollowupBatch(state, batch);
				// Queue only what this pass created, and what an earlier pass created and could not queue; the
				// VPS dedupes by id and fingerprint as well.
				if (options.syncConfig !== undefined && (result.created > 0 || owed.length > 0)) {
					const ids = new Set([...owed, ...(result.created > 0 ? result.items.map((item) => item.id) : [])]);
					const items = batch.items.filter((item) => ids.has(item.id));
					if (items.length > 0) {
						unqueued = items.map((item) => item.id);
						enqueueMutation(queuePath, { op: "ingestMeeting", batch: { ...batch, items } }, state);
						unqueued = [];
						stillOwed = owed.filter((id) => !items.some((item) => item.id === id));
						queued += 1;
					}
				}
				return result;
			};
			// With sync on, the change and its queue entry are one tracked step, so the next sync makes no safety copy.
			const applied = Result.try(() =>
				options.syncConfig === undefined ? capture() : applyQueuedLocally(state, capture),
			);
			if (Result.isFailure(applied)) {
				failures.push({
					path: note.path,
					code: applied.failure instanceof TaskRefused ? applied.failure.code : "capture_failed",
				});
				// The local write is done and the queue write is not. The next pass creates nothing for this
				// note, so its entry in the list keeps the ids that the queue still needs.
				const ids = [...new Set([...stillOwed, ...unqueued])];
				if (unqueued.length > 0 && listedEntry !== undefined)
					Result.try(() =>
						updateMeetingPending(state, options.tasksFile, (list) => withQueueOwed(list, note, ids)),
					);
				continue;
			}
			// The owed ids that are in the queue now leave the entry, so that an entry that stays in the list
			// does not queue them again. The ids that this pass did not queue stay owed.
			if (stillOwed.length !== owed.length) {
				const rest = stillOwed;
				Result.try(() => updateMeetingPending(state, options.tasksFile, (list) => withQueueOwed(list, note, rest)));
			}
			created += applied.success.created;
			existing += applied.success.existing;
		}
		// A full capture of a note that was pending or stuck takes it off the list.
		if (!defer && options.nextSteps !== false && !debtKept) {
			const listed = readMeetingPendingList(options.tasksFile);
			if ([...listed.items, ...listed.stuck].some((entry) => sameEntry(entry, note)))
				Result.try(() =>
					updateMeetingPending(state, options.tasksFile, (list) => ({
						...list,
						items: list.items.filter((entry) => !sameEntry(entry, note)),
						stuck: list.stuck.filter((entry) => !sameEntry(entry, note)),
					})),
				);
		}
		if (plan.completed.length > 0) {
			const stored = Result.try(() => state.read().items);
			if (Result.isSuccess(stored))
				suggestions.push(...completionSuggestions(stored.success, note.path, plan.completed));
		}
	}
	return {
		notes: notes.length,
		created,
		existing,
		queued,
		// A note with two reasons counts one time.
		failed: new Set(failures.map((entry) => entry.path)).size,
		duplicates,
		suggestions,
		deferred,
		ownerNamesSources: [...sources],
		failures,
		...(pendingDamaged === undefined ? {} : { pendingDamaged }),
	};
};

export interface MeetingPendingResult {
	/** Pending notes captured in this pass and removed from the list. */
	readonly captured: number;
	/** Pending notes that stay for the next pass. */
	readonly remaining: number;
	/** Notes in the stuck list after this pass. */
	readonly stuck: number;
	/** Paths of the notes that became stuck in this pass. The poll prints each one time. */
	readonly newlyStuck: ReadonlyArray<string>;
	/** Stuck entries that left the file because of its limit, in total. */
	readonly stuckDropped: number;
	/**
	 * Present when the list could not be updated for the notes that this pass
	 * could not read: the refusal code of the store, or `pending_unwritable`.
	 * Their entries are unchanged, and the next pass tries them again.
	 */
	readonly updateFailed?: string;
	readonly result: MeetingCaptureResult;
}

/**
 * Capture the notes of the pending list, oldest first, now that the task
 * service can store Next Steps. `readNote` reads one note file as
 * `capture-note` does. An entry leaves the list only after its capture
 * succeeded. An item that the earlier pass stored in the older shape has the
 * same id, so it is not created again.
 *
 * A note whose file is gone, or holds another fingerprint, cannot be captured.
 * After failed passes on three different days, or seven days in the list, its
 * entry moves to the stuck list: it is kept, and it starts no more passes.
 */
export const captureMeetingPending = (
	options: MeetingCaptureOptions,
	readNote: (entry: MeetingPendingEntry) => MeetingFollowupNote | null,
): MeetingPendingResult => {
	const state = new TasksState(options.tasksFile);
	const clock = (options.clock ?? (() => new Date()))();
	const day = clock.toISOString().slice(0, 10);
	const missed: MeetingPendingEntry[] = [];
	const results: MeetingCaptureResult[] = [];
	let captured = 0;
	for (const entry of readMeetingPendingList(options.tasksFile).items) {
		const note = Result.getOrUndefined(Result.try(() => readNote(entry))) ?? null;
		if (note === null || note.fingerprint !== entry.fingerprint) {
			missed.push(entry);
			continue;
		}
		// A full capture removes the entry from the list itself. With no sync, an entry that names ids
		// that the queue still needs stays, and the note is not counted as captured.
		const result = captureMeetingFollowups([note], { ...options, serviceCapable: true });
		results.push(result);
		if (result.failed === 0 && !readMeetingPending(options.tasksFile).some((listed) => sameEntry(listed, entry)))
			captured += 1;
	}
	// A list that cannot be updated must not stop the pass: the host still captures the new notes and sends the queue.
	const updated = Result.try((): ReadonlyArray<string> => {
		const moved: string[] = [];
		if (missed.length > 0)
			updateMeetingPending(state, options.tasksFile, (list) => {
				const items: MeetingPendingEntry[] = [];
				const stuck: MeetingStuckEntry[] = [...list.stuck];
				for (const entry of list.items) {
					if (!missed.some((other) => sameEntry(other, entry))) {
						items.push(entry);
						continue;
					}
					const counted: MeetingPendingEntry =
						entry.lastFailedDay === day ? entry : { ...entry, attempts: entry.attempts + 1, lastFailedDay: day };
					const old = clock.getTime() - Date.parse(entry.firstSeenAt) >= MEETING_PENDING_STUCK_MS;
					if (counted.attempts >= MEETING_PENDING_ATTEMPTS_MAX || old) {
						stuck.push({ ...counted, stuckAt: clock.toISOString() });
						moved.push(entry.path);
					} else items.push(counted);
				}
				return { ...list, items, stuck };
			});
		return moved;
	});
	const newlyStuck = Result.isSuccess(updated) ? updated.success : [];
	const after = readMeetingPendingList(options.tasksFile);
	const sum = (pick: (result: MeetingCaptureResult) => number): number =>
		results.reduce((total, result) => total + pick(result), 0);
	return {
		captured,
		remaining: after.items.length,
		stuck: after.stuck.length,
		newlyStuck,
		stuckDropped: after.stuckDropped,
		...(Result.isSuccess(updated)
			? {}
			: { updateFailed: updated.failure instanceof TaskRefused ? updated.failure.code : "pending_unwritable" }),
		result: {
			notes: results.length,
			created: sum((result) => result.created),
			existing: sum((result) => result.existing),
			queued: sum((result) => result.queued),
			failed: sum((result) => result.failed),
			duplicates: sum((result) => result.duplicates),
			suggestions: results.flatMap((result) => result.suggestions),
			deferred: 0,
			ownerNamesSources: [...new Set(results.flatMap((result) => result.ownerNamesSources))],
			failures: results.flatMap((result) => result.failures),
		},
	};
};

/** One item of a dry run: what a capture would store, and whether the store already holds it. */
export interface MeetingPlannedItem {
	readonly item: MeetingFollowupItem;
	/** The date phrase behind `item.due`. */
	readonly dueText: string | null;
	/** `new`: a capture creates it. `existing`: the id or the fingerprint is stored, in any status. */
	readonly state: "new" | "existing";
}

export interface MeetingNotePlan {
	readonly path: string;
	readonly title: string;
	readonly date: string;
	readonly items: ReadonlyArray<MeetingPlannedItem>;
	readonly duplicates: ReadonlyArray<{ readonly text: string; readonly owner: string | null }>;
	readonly suggestions: ReadonlyArray<MeetingCompletionSuggestion>;
	readonly ownerNamesSource: MeetingOwnerNamesSource;
	/** True when the task service cannot store Next Steps yet: the plan holds action items only, in the older shape. */
	readonly deferred: boolean;
}

/**
 * What `captureMeetingFollowups` would do for these notes. Reads the store and
 * writes nothing: no task, no queue entry, no lock file.
 */
export const planMeetingCapture = (
	notes: ReadonlyArray<MeetingFollowupNote>,
	options: Pick<MeetingCaptureOptions, "tasksFile" | "serviceCapable"> & MeetingFollowupOptions,
): ReadonlyArray<MeetingNotePlan> => {
	const stored = existsSync(options.tasksFile) ? new TasksState(options.tasksFile).read().items : [];
	const ids = new Set(stored.map((item) => item.id));
	const fingerprints = new Set(stored.flatMap((item) => (item.fingerprint === null ? [] : [item.fingerprint])));
	return notes.map((note) => {
		const full = meetingFollowupPlan(note, options);
		const deferred = options.serviceCapable === false && options.nextSteps !== false && full.batch.items.length > 0;
		const plan = deferred ? meetingFollowupPlan(note, { ...options, nextSteps: false }) : full;
		const items = plan.batch.items.map(
			(item): MeetingPlannedItem => ({
				item,
				dueText: plan.dueText[item.id] ?? null,
				state: ids.has(item.id) || fingerprints.has(item.fingerprint) ? "existing" : "new",
			}),
		);
		// A new item that a completed action item points at would be stored open, so the hint applies to it too.
		const titles = new Map(
			items.filter((entry) => entry.state === "new").map((entry) => [entry.item.id, entry.item.title]),
		);
		const hinted = new Set(plan.completed.flatMap((entry) => (entry.summaryId === null ? [] : [entry.summaryId])));
		const fresh = [...hinted].flatMap((id) => {
			const title = titles.get(id);
			return title === undefined ? [] : [{ id, title, notePath: note.path }];
		});
		return {
			path: note.path,
			title: note.title,
			date: note.date,
			items,
			duplicates: plan.duplicates.map((entry) => ({ text: entry.text, owner: entry.owner })),
			suggestions: [...completionSuggestions(stored, note.path, plan.completed), ...fresh],
			ownerNamesSource: plan.ownerNamesSource,
			deferred,
		};
	});
};

/** The lines that a dry run prints for one note. No line holds more than the title of an item. */
export const renderMeetingNotePlan = (plan: MeetingNotePlan): ReadonlyArray<string> => [
	`note ${plan.date} ${plan.title}: ${plan.items.filter((entry) => entry.state === "new").length} to create, ${plan.items.filter((entry) => entry.state === "existing").length} stored already, ${plan.duplicates.length} same as an action item`,
	...plan.items.map(
		({ item, dueText, state }) =>
			`  ${state === "new" ? "+" : "="} ${item.captureKind ?? "action"} | owner ${item.owner ?? "none"} | ${item.status ?? "todo"} | due ${item.due === undefined ? "none" : `${item.due} unconfirmed`} | dueText ${dueText === null ? "none" : `"${dueText}"`} | ${item.title}`,
	),
	...(plan.deferred
		? [
				`  ! the task service does not offer ${MEETING_NEXT_STEPS_CAPABILITY}: action items only now; the Next Steps of this note are captured after the service is deployed`,
			]
		: []),
	...plan.duplicates.map((entry) => `  ~ same as an action item | owner ${entry.owner ?? "none"} | ${entry.text}`),
	...plan.suggestions.map(
		(entry) => `  ? Fathom marks this complete; it stays open until you close it | ${entry.title}`,
	),
];

export interface BriefCaptureResult {
	readonly created: number;
	readonly matched: number;
	readonly followups: number;
	readonly queued: boolean;
}

/**
 * Ingest a published brief: its "Decisions and Actions for You" stay tasks and
 * its "Delegated or Waiting" items become follow-ups. The brief markdown and the
 * ids just allocated are queued so the VPS copy mints the same items.
 */
export const capturePublishedBrief = (
	homeRoot: string,
	briefPath: string,
	date: string,
	options: { readonly syncConfig?: TasksSyncConfig; readonly tasksFile?: string; readonly clock?: () => Date } = {},
): BriefCaptureResult | null => {
	if (options.syncConfig === undefined) {
		const result = ingestPublishedBrief(homeRoot, briefPath, date, options.clock, options.tasksFile);
		if (result === null) return null;
		const followups = result.items.filter((item) => item.kind === "followup").length;
		return { created: result.created, matched: result.matched, followups, queued: false };
	}
	if (!existsSync(briefPath)) return null;
	const file = options.tasksFile ?? (process.env.HARNESSY_TASKS_FILE?.trim() || defaultTasksFile(homeRoot));
	const state = new TasksState(file, options.clock);
	// The ingest and its queue entry are one tracked step, so the next sync makes no safety copy.
	return applyQueuedLocally(state, () => {
		// The queue entry holds the text that this ingest read. A second read could give a newer brief.
		const result = ingestBriefFile(state, briefPath, { date });
		enqueueMutation(
			defaultQueuePath(file),
			{
				op: "ingest",
				markdown: result.markdown,
				date,
				path: result.path,
				displayRef: `brief ${date}`,
				allocations: result.items
					.filter((item) => item.fingerprint !== null)
					.map((item) => ({ id: item.id, fingerprint: item.fingerprint as string })),
			},
			state,
		);
		const followups = result.items.filter((item) => item.kind === "followup").length;
		return { created: result.created, matched: result.matched, followups, queued: true };
	});
};

export type TasksFlushResult =
	| { readonly state: "skipped"; readonly remaining: number }
	| {
			readonly state: "synced";
			readonly replayed: number;
			readonly remaining: number;
			/** Queued changes that the service refused for good. They are in the rejected file. */
			readonly rejected: number;
			/** Present when queued changes wait for a newer service. */
			readonly heldBack?: TasksHeldBack;
			/** Present when the cache held changes that were never queued: the path of the copy made before the sync replaced it. */
			readonly safetyCopy?: string;
	  }
	| { readonly state: "failed"; readonly code: string; readonly remaining: number };

/** Replay the offline queue once when it holds work. Errors are reported, never thrown. */
export const flushTasksQueue = async (
	options: CaptureStoreOptions & { readonly transport?: TasksTransport },
): Promise<TasksFlushResult> => {
	const queuePath = options.queuePath ?? defaultQueuePath(options.tasksFile);
	const pending = existsSync(queuePath) ? readQueue(queuePath).items.length : 0;
	if (options.syncConfig === undefined || pending === 0) return { state: "skipped", remaining: pending };
	const synced = await Effect.runPromise(
		Effect.tryPromise({
			try: () =>
				syncTasks({
					tasksFile: options.tasksFile,
					config: options.syncConfig!,
					queuePath,
					transport: options.transport,
				}),
			catch: (error) => error,
		}).pipe(Effect.result),
	);
	if (Result.isSuccess(synced))
		return {
			state: "synced",
			replayed: synced.success.replayed,
			remaining: synced.success.remaining,
			rejected: synced.success.rejected,
			...(synced.success.heldBack === undefined ? {} : { heldBack: synced.success.heldBack }),
			...(synced.success.safetyCopy === undefined ? {} : { safetyCopy: synced.success.safetyCopy }),
		};
	const code = synced.failure instanceof TaskRefused ? synced.failure.code : "sync_unreachable";
	return { state: "failed", code, remaining: readQueue(queuePath).items.length };
};
