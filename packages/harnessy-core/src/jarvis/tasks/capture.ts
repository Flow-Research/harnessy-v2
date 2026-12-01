/**
 * Write captured follow-ups into the task store and queue them for the VPS.
 *
 * Capture runs inside scheduled jobs (the Fathom poll and the daily brief), so
 * it never blocks on the network: it applies each change to the local cache,
 * appends the same change to the offline queue when sync is configured, and
 * lets one `syncTasks` pass replay the queue. A failed sync leaves the queue
 * for the next pass or for `harnessy jarvis tasks sync`.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import process from "node:process";

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { ingestBriefFile, ingestPublishedBrief } from "./ingest.ts";
import {
	applyMeetingFollowupBatch,
	type MeetingFollowupItem,
	type MeetingFollowupNote,
	type MeetingFollowupOptions,
	meetingFollowupPlan,
} from "./meeting-followups.ts";
import { defaultTasksFile, type StoredTask, TaskRefused, TasksState } from "./store.ts";
import {
	applyQueuedLocally,
	defaultQueuePath,
	enqueueMutation,
	readQueue,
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
	options: CaptureStoreOptions & MeetingFollowupOptions,
): MeetingCaptureResult => {
	const state = new TasksState(options.tasksFile);
	const queuePath = options.queuePath ?? defaultQueuePath(options.tasksFile);
	let created = 0;
	let existing = 0;
	let queued = 0;
	let failed = 0;
	let duplicates = 0;
	const suggestions: MeetingCompletionSuggestion[] = [];
	for (const note of notes) {
		const plan = meetingFollowupPlan(note, options);
		const batch = plan.batch;
		duplicates += plan.duplicates.length;
		if (batch.items.length > 0) {
			const capture = () => {
				const result = applyMeetingFollowupBatch(state, batch);
				// Queue only what this pass created; the VPS dedupes by id and fingerprint as well.
				if (options.syncConfig !== undefined && result.created > 0) {
					const createdIds = new Set(result.items.map((item) => item.id));
					enqueueMutation(
						queuePath,
						{
							op: "ingestMeeting",
							batch: { ...batch, items: batch.items.filter((item) => createdIds.has(item.id)) },
						},
						state,
					);
					queued += 1;
				}
				return result;
			};
			// With sync on, the change and its queue entry are one tracked step, so the next sync makes no safety copy.
			const applied = Result.try(() =>
				options.syncConfig === undefined ? capture() : applyQueuedLocally(state, capture),
			);
			if (Result.isFailure(applied)) {
				failed += 1;
				continue;
			}
			created += applied.success.created;
			existing += applied.success.existing;
		}
		if (plan.completed.length > 0) {
			const stored = Result.try(() => state.read().items);
			if (Result.isSuccess(stored))
				suggestions.push(...completionSuggestions(stored.success, note.path, plan.completed));
		}
	}
	return { notes: notes.length, created, existing, queued, failed, duplicates, suggestions };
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
}

/**
 * What `captureMeetingFollowups` would do for these notes. Reads the store and
 * writes nothing: no task, no queue entry, no lock file.
 */
export const planMeetingCapture = (
	notes: ReadonlyArray<MeetingFollowupNote>,
	options: Pick<CaptureStoreOptions, "tasksFile"> & MeetingFollowupOptions,
): ReadonlyArray<MeetingNotePlan> => {
	const stored = existsSync(options.tasksFile) ? new TasksState(options.tasksFile).read().items : [];
	const ids = new Set(stored.map((item) => item.id));
	const fingerprints = new Set(stored.flatMap((item) => (item.fingerprint === null ? [] : [item.fingerprint])));
	return notes.map((note) => {
		const plan = meetingFollowupPlan(note, options);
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
		const result = ingestBriefFile(state, briefPath, { date });
		const path = realpathSync(briefPath);
		enqueueMutation(
			defaultQueuePath(file),
			{
				op: "ingest",
				markdown: readFileSync(path, "utf8"),
				date,
				path,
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
