/**
 * Turn the follow-up candidates of new and recent Fathom notes into follow-ups.
 *
 * One pass, for each note:
 * 1. Drop candidates below the confidence floor.
 * 2. Build the note's batch (`meetingFollowupBatch`): open items, stable ids.
 * 3. Drop items already stored (id or fingerprint, in any status, in either
 *    store) and items that restate a follow-up stored for the same note
 *    (`sameCommitment`). A closed follow-up is never reopened, and a reworded
 *    one is not doubled.
 * 4. Unless this is a dry run, write the rest:
 *    - Fathom action items go to the shared task store. With sync configured,
 *      they are queued for the VPS first and written locally second, so a stop
 *      between the two writes leaves work to replay, never a local-only item
 *      that the next pull would erase.
 *    - Items from the summary or the transcript stay on this machine: they go
 *      to a separate local store that sync never reads or replaces, and they are
 *      never queued. `syncExtracted` (off by default, Julian's decision) sends
 *      them the same way as action items.
 *
 * The capture state records the outcome for each note, so the next poll looks
 * again only when the note's sources change or this capture failed.
 */
import * as Result from "effect/Result";

import type { CaptureStoreOptions } from "../tasks/capture.ts";
import {
	applyMeetingFollowupBatch,
	type MeetingFollowupBatch,
	type MeetingFollowupItem,
	type MeetingFollowupNote,
	meetingFollowupBatch,
} from "../tasks/meeting-followups.ts";
import { type StoredTask, TaskRefused, TasksState } from "../tasks/store.ts";
import {
	defaultLocalMeetingFile,
	defaultQueuePath,
	enqueueMutation,
	isLocalMeetingStore,
	type QueuedMutation,
	readQueue,
	refuseLinkedTaskFile,
	writeQueue,
} from "../tasks/sync.ts";
import {
	type CapturedItemRecord,
	captureReason,
	type MeetingCaptureState,
	type NoteCaptureRecord,
} from "./capture-state.ts";
import {
	type ExtractedMeetingItem,
	MEETING_DUPLICATE_THRESHOLD,
	sameCommitment,
	type TitleSimilarity,
	wordOverlapSimilarity,
} from "./followup-extract.ts";

/** Candidates below this confidence are recorded in no batch. Transcript items (0.5) pass by default. */
export const MEETING_MIN_CONFIDENCE = 0.5;

export { defaultLocalMeetingFile } from "../tasks/sync.ts";

export type CaptureNote = Omit<MeetingFollowupNote, "actionItems"> & {
	readonly actionItems: ReadonlyArray<ExtractedMeetingItem & { readonly line: number }>;
	readonly sourceHash: string;
};

export interface FollowupCaptureOptions extends CaptureStoreOptions {
	/** Compute and report, but write nothing to either store, the queue or the capture state. */
	readonly dryRun?: boolean;
	/**
	 * Also send summary and transcript items to the shared store and the VPS.
	 * Off by default: these items stay in `localTasksFile`.
	 */
	readonly syncExtracted?: boolean;
	/** The local-only store. Default `defaultLocalMeetingFile(tasksFile)`; the name must end in `.meeting-local.json`. */
	readonly localTasksFile?: string;
	readonly minConfidence?: number;
	readonly similarity?: TitleSimilarity;
	readonly threshold?: number;
	readonly clock?: () => Date;
}

export interface NoteCaptureOutcome {
	readonly path: string;
	readonly fingerprint: string;
	readonly reason: "new" | "changed" | "retry" | "sync";
	readonly record: NoteCaptureRecord;
	readonly created: number;
	readonly existing: number;
	readonly similar: number;
}

export interface FollowupCaptureResult {
	/** Notes looked at, notes captured now, and notes skipped because nothing changed. */
	readonly notes: number;
	readonly captured: number;
	readonly unchanged: number;
	readonly created: number;
	/** Of `created`: items kept in the local-only store. */
	readonly local: number;
	/** Shared items that took over a local item (moved or replaced), including a finished earlier move. */
	readonly replaced: number;
	readonly existing: number;
	readonly similar: number;
	readonly queued: number;
	readonly failed: number;
	readonly dryRun: boolean;
	readonly outcomes: ReadonlyArray<NoteCaptureOutcome>;
	/** The records this pass wrote, by note fingerprint; the caller merges them into the state file. */
	readonly records: Readonly<Record<string, NoteCaptureRecord>>;
}

type Candidate = ExtractedMeetingItem & { readonly line: number };

/** Each batch item's candidate, by walking both lists in order (the batch is an ordered subsequence). */
const candidateFor = (note: CaptureNote, batch: MeetingFollowupBatch): ReadonlyArray<Candidate | undefined> => {
	let next = 0;
	return batch.items.map((item) => {
		while (next < note.actionItems.length) {
			const candidate = note.actionItems[next]!;
			next += 1;
			if (!candidate.completed && candidate.text.slice(0, item.title.length) === item.title) return candidate;
		}
		return undefined;
	});
};

const readItems = (state: TasksState | null): ReadonlyArray<StoredTask> => (state === null ? [] : state.read().items);

const CLOSED: ReadonlySet<string> = new Set(["done", "dropped"]);
const MOVED_NOTE = "Closed before it moved to the shared task store.";
const COMPLETED_NOTE = "Marked completed in Fathom.";

/** The queued mutation that gives a shared item a closed status: `done` or `dropped`, kept apart. */
const closeMutation = (id: string, status: string, date: string): QueuedMutation =>
	status === "dropped"
		? { op: "outcome", id, outcome: "dropped", owner: null, date }
		: { op: "resolve", id, note: MOVED_NOTE };

const applyClose = (state: TasksState, id: string, status: string, date: string): void => {
	if (status === "dropped") state.applyOutcome(id, "dropped", { owner: null, date });
	else state.resolve(id, MOVED_NOTE);
};

/** Append several mutations to the queue in one write, so they are replayed together or not at all. */
const enqueueAll = (queuePath: string, mutations: ReadonlyArray<QueuedMutation>, shared: TasksState): void => {
	if (mutations.length === 0) return;
	shared.runExclusive(() => {
		const queue = readQueue(queuePath);
		writeQueue(queuePath, { version: 1, items: [...queue.items, ...mutations] });
	});
};

/**
 * Move one local item to the shared store as `target`. Each run works from what
 * it reads, so a run that stopped part way is finished by the next one:
 * 1. Under the local store's lock, read the local item again (a user may have
 *    closed it meanwhile; the CLI takes the same lock). If it is gone, stop.
 * 2. Queue, in one write, what the shared store still lacks: the ingest of
 *    `target` and, for a closed local item, its close (`done` or `dropped`).
 * 3. Write the same to the shared store.
 * 4. Read the shared item back. Remove the local item only when the shared
 *    item exists and has the local item's closed status.
 * Returns the number of queued mutations.
 */
const moveToShared = (input: {
	readonly local: TasksState;
	readonly shared: TasksState;
	readonly localId: string;
	readonly batch: MeetingFollowupBatch;
	readonly target: MeetingFollowupItem;
	readonly queuePath: string | null;
	readonly date: string;
}): number =>
	input.local.runExclusive(() => {
		if (!isLocalMeetingStore(input.local.file)) throw new TaskRefused("not_local_meeting_store");
		// A local item that is gone (moved by another run) leaves nothing to close,
		// but the official item must still exist in the shared store.
		const source = input.local.read().items.find((item) => item.id === input.localId);
		const before = input.shared.read().items.find((item) => item.id === input.target.id);
		const closing = source !== undefined && CLOSED.has(source.status) && before?.status !== source.status;
		const pending: QueuedMutation[] = [];
		if (before === undefined) pending.push({ op: "ingestMeeting", batch: { ...input.batch, items: [input.target] } });
		if (closing) pending.push(closeMutation(input.target.id, source.status, input.date));
		if (input.queuePath !== null) enqueueAll(input.queuePath, pending, input.shared);
		if (before === undefined) applyMeetingFollowupBatch(input.shared, { ...input.batch, items: [input.target] });
		if (closing) applyClose(input.shared, input.target.id, source.status, input.date);
		const after = input.shared.read().items.find((item) => item.id === input.target.id);
		if (after === undefined || (source !== undefined && CLOSED.has(source.status) && after.status !== source.status))
			throw new TaskRefused("move_unverified");
		if (source === undefined) return input.queuePath === null ? 0 : pending.length;
		const store = input.local.read();
		input.local.installSnapshot({
			...store,
			revision: store.revision + 1,
			items: store.items.filter((item) => item.id !== input.localId),
		});
		return input.queuePath === null ? 0 : pending.length;
	});

/**
 * The batch items the note's completed action items would be if they were open.
 * The batch counts occurrences before it skips a completed item, so marking
 * every other item completed keeps these ids and leaves only these items.
 */
const completedActions = (note: CaptureNote): ReadonlyArray<MeetingFollowupItem> =>
	meetingFollowupBatch({
		...note,
		actionItems: note.actionItems.map((item) => ({
			...item,
			completed: !(item.completed && item.source === "action_items"),
		})),
	}).items;

/** Capture the follow-ups of every note that needs it. Errors on one note never stop the others. */
export const captureFathomFollowups = (
	notes: ReadonlyArray<CaptureNote>,
	state: MeetingCaptureState,
	options: FollowupCaptureOptions,
): FollowupCaptureResult => {
	// The local-only store is recognised by its file name, and sync refuses it by that name.
	const localFile = options.localTasksFile ?? defaultLocalMeetingFile(options.tasksFile);
	if (isLocalMeetingStore(options.tasksFile) || !isLocalMeetingStore(localFile))
		throw new TaskRefused("invalid_local_meeting_store");
	refuseLinkedTaskFile(options.tasksFile);
	refuseLinkedTaskFile(localFile);
	const shared = new TasksState(options.tasksFile);
	const local = new TasksState(localFile);
	const queuePath = options.queuePath ?? defaultQueuePath(options.tasksFile);
	const minConfidence = options.minConfidence ?? MEETING_MIN_CONFIDENCE;
	const similarity = options.similarity ?? wordOverlapSimilarity;
	const threshold = options.threshold ?? MEETING_DUPLICATE_THRESHOLD;
	const now = (options.clock ?? (() => new Date()))().toISOString();
	const records: Record<string, NoteCaptureRecord> = {};
	const outcomes: NoteCaptureOutcome[] = [];
	let created = 0;
	let localCreated = 0;
	let replacedCount = 0;
	let existing = 0;
	let similar = 0;
	let queued = 0;
	let failed = 0;
	let unchanged = 0;
	const seen = new Set<string>();
	for (const note of notes) {
		if (seen.has(note.fingerprint)) continue;
		seen.add(note.fingerprint);
		const known = { version: 1 as const, notes: { ...state.notes, ...records } };
		const prior = known.notes[note.fingerprint];
		// With `syncExtracted` switched on, a note whose items are still local is
		// captured again even when its sources did not change, so they move.
		const pendingMove =
			options.syncExtracted === true &&
			(prior?.items ?? []).some((item) => item.store === "local" && item.outcome !== "similar");
		const reason = captureReason(known, note.fingerprint, note.sourceHash) ?? (pendingMove ? "sync" : null);
		if (reason === null) {
			unchanged += 1;
			continue;
		}
		const confident: CaptureNote = {
			...note,
			actionItems: note.actionItems.filter((item) => item.confidence >= minConfidence),
		};
		const batch = meetingFollowupBatch(confident);
		const candidates = candidateFor(confident, batch);
		const isLocal = (index: number): boolean =>
			options.syncExtracted !== true && (candidates[index]?.source ?? "action_items") !== "action_items";
		const attempt = Result.try(() => {
			// Items an earlier capture recorded for this note count as the note's, even when the note moved.
			const priorIds = new Set((known.notes[note.fingerprint]?.items ?? []).map((item) => item.id));
			const sharedStored = readItems(shared);
			const localStored = readItems(local);
			const inStore = (items: ReadonlyArray<StoredTask>, item: MeetingFollowupItem) =>
				items.find((other) => other.id === item.id || other.fingerprint === item.fingerprint);
			const ofNote = (item: StoredTask) =>
				(item.source.kind === "meeting" && item.source.path === note.path) || priorIds.has(item.id);
			const restates = (title: string, owner: string | null) => (other: StoredTask) =>
				sameCommitment({ text: title, owner }, { text: other.title, owner: other.owner }, similarity, threshold);
			const sharedOfNote = sharedStored.filter(ofNote);
			const localOfNote = localStored.filter(ofNote);
			// A shared item whose words are already in the local store moves there:
			// the same id (`syncExtracted` switched on later), or an official action
			// item that restates a local summary or transcript item.
			// Each local item moves to one shared item at most.
			const taken = new Set<string>();
			const free = (item: MeetingFollowupItem) =>
				localOfNote.find((other) => !taken.has(other.id) && restates(item.title, item.owner)(other));
			const moves = batch.items.map((item, index): StoredTask | undefined => {
				if (isLocal(index)) return undefined;
				const chosen =
					inStore(localStored, item) ??
					// The shared item exists already: finish an earlier move that stopped part way.
					(inStore(sharedStored, item) !== undefined
						? free(item)
						: sharedOfNote.some(restates(item.title, item.owner))
							? undefined
							: free(item));
				if (chosen !== undefined) taken.add(chosen.id);
				return chosen;
			});
			const outcome = batch.items.map((item, index): CapturedItemRecord["outcome"] => {
				// "existing" means present in this item's own store, not only in the other one.
				const destination = isLocal(index) ? localStored : sharedStored;
				if (inStore(destination, item) !== undefined) return "existing";
				if (moves[index] !== undefined) return "created";
				if (isLocal(index) && inStore(sharedStored, item) !== undefined) return "existing";
				// A shared item compares with shared items only: every local item it restates moved to some shared item.
				const compared = isLocal(index) ? [...sharedOfNote, ...localOfNote] : sharedOfNote;
				return compared.some(restates(item.title, item.owner)) ? "similar" : "created";
			});
			// Open items that a completed Fathom action item settles. An action item
			// settles the stored item with its own id (the same occurrence). Wording
			// settles an extracted item only when exactly one open extracted item matches.
			const openIds = new Set(batch.items.map((item) => item.id));
			const extracted = new Set(
				(prior?.items ?? []).filter((item) => item.source !== "action_items").map((item) => item.id),
			);
			const settled = new Map<string, StoredTask>();
			const open = [...sharedOfNote, ...localOfNote].filter(
				(item) => !CLOSED.has(item.status) && !openIds.has(item.id),
			);
			for (const done of completedActions(confident)) {
				const own = open.find((item) => item.id === done.id || item.fingerprint === done.fingerprint);
				const worded = open.filter(
					(item) =>
						(extracted.has(item.id) || localOfNote.includes(item)) && restates(done.title, done.owner)(item),
				);
				const match = own ?? (worded.length === 1 ? worded[0] : undefined);
				if (match !== undefined) settled.set(match.id, match);
			}
			const settledLocal = localOfNote.filter((item) => settled.has(item.id));
			const settledShared = sharedOfNote.filter((item) => settled.has(item.id));
			if (options.dryRun) return { outcome, moves };
			const queue = options.syncConfig === undefined ? null : queuePath;
			const plain = (wantLocal: boolean): MeetingFollowupItem[] =>
				batch.items.filter(
					(_item, index) =>
						outcome[index] === "created" && moves[index] === undefined && isLocal(index) === wantLocal,
				);
			const sharedItems = plain(false);
			if (sharedItems.length > 0) {
				const sharedBatch: MeetingFollowupBatch = { ...batch, items: sharedItems };
				// Queue before the local write. A replay of an id the VPS already has changes nothing.
				if (queue !== null) {
					enqueueMutation(queue, { op: "ingestMeeting", batch: sharedBatch }, shared);
					queued += 1;
				}
				applyMeetingFollowupBatch(shared, sharedBatch);
			}
			const localItems = plain(true);
			if (localItems.length > 0) applyMeetingFollowupBatch(local, { ...batch, items: localItems });
			const date = now.slice(0, 10);
			batch.items.forEach((target, index) => {
				const source = moves[index];
				if (source !== undefined)
					queued += moveToShared({ local, shared, localId: source.id, batch, target, queuePath: queue, date });
			});
			for (const item of settledLocal) local.resolve(item.id, COMPLETED_NOTE);
			if (settledShared.length > 0) {
				if (queue !== null) {
					enqueueAll(
						queue,
						settledShared.map((item) => ({ op: "resolve" as const, id: item.id, note: COMPLETED_NOTE })),
						shared,
					);
					queued += settledShared.length;
				}
				for (const item of settledShared) shared.resolve(item.id, COMPLETED_NOTE);
			}
			return { outcome, moves };
		});
		const items: CapturedItemRecord[] = Result.isSuccess(attempt)
			? batch.items.map((item, index) => {
					const candidate = candidates[index];
					return {
						id: item.id,
						fingerprint: item.fingerprint,
						source: candidate?.source ?? "action_items",
						confidence: candidate?.confidence ?? 1,
						quote: candidate?.quote ?? item.title.slice(0, 200),
						timestamp: candidate?.timestamp ?? null,
						line: item.line,
						outcome: attempt.success.outcome[index]!,
						store: isLocal(index) ? "local" : "shared",
						...(attempt.success.moves[index] === undefined ? {} : { replaced: attempt.success.moves[index]!.id }),
					};
				})
			: [];
		const record: NoteCaptureRecord = {
			path: note.path,
			sourceHash: note.sourceHash,
			status: Result.isFailure(attempt) ? "failed" : batch.items.length === 0 ? "empty" : "captured",
			error: Result.isFailure(attempt)
				? attempt.failure instanceof TaskRefused
					? attempt.failure.code.slice(0, 64)
					: "capture_failed"
				: null,
			capturedAt: now,
			items,
		};
		records[note.fingerprint] = record;
		const count = (kind: CapturedItemRecord["outcome"]) => items.filter((item) => item.outcome === kind).length;
		if (Result.isFailure(attempt)) failed += 1;
		created += count("created");
		localCreated += items.filter((item) => item.outcome === "created" && item.store === "local").length;
		replacedCount += items.filter((item) => item.replaced !== undefined).length;
		existing += count("existing");
		similar += count("similar");
		outcomes.push({
			path: note.path,
			fingerprint: note.fingerprint,
			reason,
			record,
			created: count("created"),
			existing: count("existing"),
			similar: count("similar"),
		});
	}
	return {
		notes: seen.size,
		captured: outcomes.length,
		unchanged,
		created,
		local: localCreated,
		replaced: replacedCount,
		existing,
		similar,
		queued,
		failed,
		dryRun: options.dryRun === true,
		outcomes,
		records,
	};
};
