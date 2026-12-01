/**
 * Write captured follow-ups into the task store and queue them for the VPS.
 *
 * Capture runs inside scheduled jobs (the Fathom poll and the daily brief), so
 * it never blocks on the network: it applies each change to the local cache,
 * appends the same change to the offline queue when sync is configured, and
 * lets one `syncTasks` pass replay the queue. A failed sync leaves the queue
 * for the next pass or for `harnessy jarvis tasks sync`.
 */
import { existsSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import process from "node:process";

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { ingestBriefFile, ingestPublishedBrief } from "./ingest.ts";
import {
	applyMeetingFollowupBatch,
	defaultMeetingLoginName,
	defaultMeetingOwnerNames,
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
 * service gives no answer, the last answer that was saved is used; with none
 * saved the answer is no, and capture keeps the older batch shape.
 */
export const learnMeetingCapability = async (
	options: CaptureStoreOptions & {
		readonly transport?: TasksTransport;
		/** False in a dry run: the answer is not saved. */
		readonly persist?: boolean;
	},
): Promise<{ readonly capable: boolean; readonly source: "local" | "service" | "saved" | "unknown" }> => {
	if (options.syncConfig === undefined) return { capable: true, source: "local" };
	const config = options.syncConfig;
	const path = serviceCapabilitiesPath(options.tasksFile);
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
	if (Result.isSuccess(answer)) {
		if (options.persist !== false)
			Result.try(() => atomicWrite(path, { capabilities: answer.success, at: new Date().toISOString() }));
		return { capable: answer.success.includes(MEETING_NEXT_STEPS_CAPABILITY), source: "service" };
	}
	const saved = Result.getOrUndefined(Result.try((): unknown => JSON.parse(readFileSync(path, "utf8"))));
	if (isRecord(saved) && Array.isArray(saved.capabilities))
		return { capable: saved.capabilities.includes(MEETING_NEXT_STEPS_CAPABILITY), source: "saved" };
	return { capable: false, source: "unknown" };
};

/** A note whose Next Steps wait for a task service that can store them. Paths and fingerprints only. */
export interface MeetingPendingEntry {
	readonly path: string;
	readonly fingerprint: string;
}

export const MEETING_PENDING_MAX = 500;

/** `meeting-capture-pending.json` beside the task cache. */
export const meetingPendingPath = (tasksFile: string): string => {
	const name = basename(tasksFile);
	return join(
		dirname(tasksFile),
		name === "tasks.json" ? "meeting-capture-pending.json" : `${name}.meeting-capture-pending.json`,
	);
};

const pendingEntries = (value: unknown): MeetingPendingEntry[] | undefined =>
	isRecord(value) && value.version === 1 && Array.isArray(value.items)
		? value.items.flatMap((entry) =>
				isRecord(entry) &&
				typeof entry.path === "string" &&
				entry.path.length > 0 &&
				entry.path.length <= 512 &&
				typeof entry.fingerprint === "string" &&
				entry.fingerprint.length > 0 &&
				entry.fingerprint.length <= 256
					? [{ path: entry.path, fingerprint: entry.fingerprint }]
					: [],
			)
		: undefined;

/** The pending notes, oldest first. An absent or damaged file reads as an empty list. */
export const readMeetingPending = (tasksFile: string): ReadonlyArray<MeetingPendingEntry> =>
	pendingEntries(
		Result.getOrUndefined(Result.try((): unknown => JSON.parse(readFileSync(meetingPendingPath(tasksFile), "utf8")))),
	) ?? [];

/** Change the pending list in one locked step. A damaged file is moved aside, never overwritten. */
const updateMeetingPending = (
	state: TasksState,
	tasksFile: string,
	update: (entries: ReadonlyArray<MeetingPendingEntry>) => ReadonlyArray<MeetingPendingEntry>,
): void =>
	state.runExclusive(() => {
		const path = meetingPendingPath(tasksFile);
		const raw = Result.getOrUndefined(Result.try(() => readFileSync(path, "utf8")));
		const current =
			raw === undefined ? [] : pendingEntries(Result.getOrUndefined(Result.try((): unknown => JSON.parse(raw))));
		if (current === undefined) renameSync(path, `${path}.damaged-${Date.now()}`);
		const next = update(current ?? []).slice(-MEETING_PENDING_MAX);
		if (next.length === 0 && raw === undefined) return;
		atomicWrite(path, { version: 1, items: next });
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
}

export interface MeetingCaptureOptions extends CaptureStoreOptions, MeetingFollowupOptions {
	/**
	 * False when the task service does not offer `meeting-next-steps`. Capture
	 * then stores what the release before Next Steps stored, so the sync queue
	 * holds nothing that the service cannot take, and lists the note as pending.
	 * Default true.
	 */
	readonly serviceCapable?: boolean;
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
	let failed = 0;
	let duplicates = 0;
	let deferred = 0;
	const sources = new Set<MeetingOwnerNamesSource>();
	const suggestions: MeetingCompletionSuggestion[] = [];
	for (const note of notes) {
		const full = meetingFollowupPlan(note, options);
		// The service cannot store the newer fields: keep the older shape now and capture the rest later.
		const defer = options.serviceCapable === false && options.nextSteps !== false && full.batch.items.length > 0;
		const plan = defer ? meetingFollowupPlan(note, { ...options, nextSteps: false }) : full;
		if (defer) {
			const listed = Result.try(() =>
				updateMeetingPending(state, options.tasksFile, (entries) =>
					entries.some((entry) => entry.path === note.path && entry.fingerprint === note.fingerprint)
						? entries
						: [...entries, { path: note.path, fingerprint: note.fingerprint }],
				),
			);
			if (Result.isSuccess(listed)) deferred += 1;
		} else if (options.nextSteps !== false && full.batch.items.length > 0) sources.add(full.ownerNamesSource);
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
	return {
		notes: notes.length,
		created,
		existing,
		queued,
		failed,
		duplicates,
		suggestions,
		deferred,
		ownerNamesSources: [...sources],
	};
};

export interface MeetingPendingResult {
	/** Pending notes captured in this pass and removed from the list. */
	readonly captured: number;
	/** Pending notes that stay: the file cannot be read, it changed, or the store refused its items. */
	readonly remaining: number;
	readonly result: MeetingCaptureResult;
}

/**
 * Capture the notes of the pending list, oldest first, now that the task
 * service can store Next Steps. `readNote` reads one note file as
 * `capture-note` does. An entry leaves the list only after its capture
 * succeeded. An item that the earlier pass stored in the older shape has the
 * same id, so it is not created again.
 */
export const captureMeetingPending = (
	options: MeetingCaptureOptions,
	readNote: (entry: MeetingPendingEntry) => MeetingFollowupNote | null,
): MeetingPendingResult => {
	const state = new TasksState(options.tasksFile);
	const done: MeetingPendingEntry[] = [];
	const results: MeetingCaptureResult[] = [];
	const entries = readMeetingPending(options.tasksFile);
	for (const entry of entries) {
		const note = Result.getOrUndefined(Result.try(() => readNote(entry))) ?? null;
		if (note === null || note.fingerprint !== entry.fingerprint) continue;
		const result = captureMeetingFollowups([note], { ...options, serviceCapable: true });
		results.push(result);
		if (result.failed === 0) done.push(entry);
	}
	if (done.length > 0)
		updateMeetingPending(state, options.tasksFile, (current) =>
			current.filter(
				(entry) => !done.some((other) => other.path === entry.path && other.fingerprint === entry.fingerprint),
			),
		);
	const sum = (pick: (result: MeetingCaptureResult) => number): number =>
		results.reduce((total, result) => total + pick(result), 0);
	return {
		captured: done.length,
		remaining: entries.length - done.length,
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
