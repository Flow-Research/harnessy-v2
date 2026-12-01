import { readFileSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

import * as Result from "effect/Result";

import type { JarvisResolvedConfig } from "../config-model.ts";
import type { JarvisPaths } from "../paths.ts";
import {
	type CaptureStoreOptions,
	captureMeetingFollowups,
	captureMeetingPending,
	flushTasksQueue,
	learnMeetingCapability,
	type MeetingCaptureResult,
	type MeetingFollowupNote,
	type MeetingNotePlan,
	type MeetingPendingResult,
	planMeetingCapture,
	readMeetingPendingList,
	resolveMeetingOwnerNames,
	type TasksFlushResult,
	type TasksTransport,
} from "../tasks/index.ts";
import { FathomFileStore } from "./file-store.ts";
import {
	FATHOM_NOTE_MAX_BYTES,
	type FathomNoteImportReceipt,
	importRecentFathomNotes,
	parseFathomNote,
} from "./import-notes.ts";
import { createFathomHttpProvider, type FathomIngestReceipt } from "./ingest.ts";
import { runFathomPoll } from "./poll.ts";
import { loadMeetingRouteRules, type MeetingRouteRules } from "./routes.ts";

export interface ConfiguredFathomPollOptions {
	readonly config: JarvisResolvedConfig;
	readonly paths: JarvisPaths;
	readonly inboxRoot: string;
	readonly stateRoot: string;
	readonly readApiKey: (config: JarvisResolvedConfig, paths: JarvisPaths, account: string) => Promise<string>;
	readonly accounts?: ReadonlyArray<string>;
	readonly limit?: number;
	readonly createdAfter?: string | null;
	readonly sourceRoot?: string | null;
	readonly fetch?: typeof globalThis.fetch;
	/** When set, action items and Next Steps commitments of newly imported notes become follow-ups in this store. */
	readonly followups?: CaptureStoreOptions & {
		readonly transport?: TasksTransport;
		/** Names from the command option. They come before `fathom.owner_names` and the other sources. */
		readonly ownerNames?: ReadonlyArray<string>;
		/** Path of the tasks sync configuration, for its `ownerNames` key. */
		readonly syncConfigFile?: string;
		/** For tests: the environment that gives `HARNESSY_TASKS_OWNER_NAMES` and the login name. */
		readonly env?: NodeJS.ProcessEnv;
		/** For tests: the time of this pass, for the pending list. */
		readonly clock?: () => Date;
	};
	/**
	 * Fetch and extract, and write nothing: no inbox envelope, no checkpoint, no
	 * note, no task and no queue entry. The receipt holds the plan for each new note.
	 */
	readonly dryRun?: boolean;
}

export interface ConfiguredFathomPollReceipt {
	readonly accounts: ReadonlyArray<string>;
	readonly results: ReadonlyArray<FathomIngestReceipt>;
	readonly importedNotes: FathomNoteImportReceipt | null;
	readonly followups: MeetingCaptureResult | null;
	readonly tasksSync: TasksFlushResult | null;
	/** Only in a dry run: what a real pass would store for each new note. */
	readonly plan?: ReadonlyArray<MeetingNotePlan>;
	/** False when the task service cannot store Next Steps yet, so this pass kept the older batch shape. */
	readonly serviceCapable: boolean;
	/** Pending notes that this pass captured because the task service can store Next Steps now. */
	readonly pending: MeetingPendingResult | null;
	/** Notes in the pending list after this pass (before it, in a dry run). */
	readonly pendingNotes: number;
	/** Pending notes that cannot be captured (the file is gone or changed). They are kept in the list file. */
	readonly stuckNotes: number;
	/** Stuck entries that left the list file because of its limit, in total. */
	readonly stuckDropped: number;
	/**
	 * True when a recorder was taken as the user with no email to check it:
	 * neither the account email nor `fathom.owner_emails` is configured.
	 */
	readonly recorderAssumed: boolean;
}

/** The line that the poll prints one time when `recorderAssumed` is true. */
export const RECORDER_ASSUMED_NOTICE =
	"The recorder of a meeting is read as you, with no email to check it. Set the email of the Fathom account or fathom.owner_emails, and fathom.owner_names on a team plan.";

/**
 * Read one note file that the Fathom import wrote, for follow-up capture.
 * Null when the file cannot be read, is larger than 2 MB or is not such a
 * note. `capture-note` and the pending list both read a note through this.
 */
export const readFathomNoteForCapture = (
	file: string,
	options: { readonly knownNames?: ReadonlyArray<string> } = {},
): MeetingFollowupNote | null => {
	// The same spelling of the path as the poll stores: resolved, with links not followed.
	const path = resolve(file);
	const content = Result.getOrUndefined(
		Result.try(() => {
			if (statSync(path).size > FATHOM_NOTE_MAX_BYTES) throw new Error("note_too_large");
			return readFileSync(path, "utf8");
		}),
	);
	const parsed = content === undefined ? null : parseFathomNote(content, options);
	return parsed === null ? null : { path, ...parsed };
};

/**
 * Route rules for an inbox at `<private root>/meeting-inbox/fathom`. Undefined
 * for any other layout, so notes keep going to the configured source root.
 */
export const meetingRouteRulesForInbox = (
	inboxRoot: string,
	defaultProject: string | null,
): MeetingRouteRules | undefined => {
	const inbox = resolve(inboxRoot);
	if (basename(inbox) !== "fathom" || basename(dirname(inbox)) !== "meeting-inbox") return undefined;
	return loadMeetingRouteRules(dirname(dirname(inbox)), defaultProject ?? "flow");
};

/** Compose configured credentials, the V2 file store, and one bounded poll pass. */
export const runConfiguredFathomPoll = async (
	options: ConfiguredFathomPollOptions,
): Promise<ConfiguredFathomPollReceipt> => {
	const accounts = options.accounts ?? options.config.fathom.pollAccounts;
	if (accounts === undefined || accounts.length === 0)
		throw new Error("Set fathom.poll_accounts or pass --account before polling.");
	if (accounts.some((account) => !Object.hasOwn(options.config.fathom.accounts, account.trim())))
		throw new Error("Selected Fathom account is not configured.");
	const dryRun = options.dryRun === true;
	const stores: FathomFileStore[] = [];
	// `fathom.next_steps: false` gives the capture from before Next Steps: action items only, in the older shape.
	const names = resolveMeetingOwnerNames({
		explicit: options.followups?.ownerNames,
		configured: options.config.fathom.ownerNames,
		syncConfigFile: options.followups?.syncConfigFile,
		env: options.followups?.env,
	});
	const capture = {
		nextSteps: options.config.fathom.nextSteps !== false,
		ownerNames: names.ownerNames,
		loginName: names.loginName,
	};
	const result = await runFathomPoll({
		accounts,
		createIngestOptions: (account) => ({
			provider: createFathomHttpProvider({
				credentials: {
					account,
					readApiKey: () => options.readApiKey(options.config, options.paths, account),
				},
				fetch: options.fetch,
			}),
			store: stores[
				stores.push(new FathomFileStore({ inboxRoot: options.inboxRoot, stateRoot: options.stateRoot, dryRun })) - 1
			]!,
			limit: options.limit,
			createdAfter: options.createdAfter,
		}),
	});
	const importedNotes: FathomNoteImportReceipt | null = options.sourceRoot
		? importRecentFathomNotes({
				inboxRoot: options.inboxRoot,
				sourceRoot: options.sourceRoot,
				accounts: result.accounts,
				project: options.config.meetingPublication.project,
				routing: meetingRouteRulesForInbox(options.inboxRoot, options.config.meetingPublication.project),
				// The recorder of a meeting is the user only when the email is the account's or a configured one.
				ownerEmails: (account) => [
					options.config.fathom.accounts[account]?.email ?? "",
					...(options.config.fathom.ownerEmails ?? []),
				],
				knownNames: options.config.fathom.knownNames,
				...(dryRun ? { dryRun, extraEnvelopes: stores.flatMap((store) => store.plannedEnvelopes()) } : {}),
			})
		: null;
	const store = options.followups;
	const notes = store === undefined || importedNotes === null ? [] : importedNotes.notes;
	const listed = store === undefined ? undefined : readMeetingPendingList(store.tasksFile);
	// Stuck notes are not in `waiting`, so they start no health read.
	const waiting = listed?.items ?? [];
	const recorderAssumed = (importedNotes?.recorderAssumed ?? 0) > 0;
	// One health read for the pass, and only when there is something to capture.
	const serviceCapable =
		store === undefined || !capture.nextSteps || (notes.length === 0 && waiting.length === 0)
			? true
			: (await learnMeetingCapability({ ...store, persist: !dryRun })).capable;
	if (dryRun)
		return {
			accounts: result.accounts,
			results: result.results,
			importedNotes,
			followups: null,
			tasksSync: null,
			plan:
				store === undefined
					? []
					: planMeetingCapture(notes, { tasksFile: store.tasksFile, ...capture, serviceCapable }),
			serviceCapable,
			pending: null,
			pendingNotes: waiting.length,
			stuckNotes: listed?.stuck.length ?? 0,
			stuckDropped: listed?.stuckDropped ?? 0,
			recorderAssumed,
		};
	// Notes that waited for the service come first, through the same reader as `capture-note`.
	const pending =
		store === undefined || !serviceCapable || !capture.nextSteps || waiting.length === 0
			? null
			: captureMeetingPending({ ...store, ...capture }, (entry) =>
					readFathomNoteForCapture(entry.path, { knownNames: options.config.fathom.knownNames }),
				);
	const followups =
		store === undefined || importedNotes === null
			? null
			: captureMeetingFollowups(notes, { ...store, ...capture, serviceCapable });
	const tasksSync = store === undefined ? null : await flushTasksQueue(store);
	const after = store === undefined ? undefined : readMeetingPendingList(store.tasksFile);
	return {
		accounts: result.accounts,
		results: result.results,
		importedNotes,
		followups,
		tasksSync,
		serviceCapable,
		pending,
		pendingNotes: after?.items.length ?? 0,
		stuckNotes: after?.stuck.length ?? 0,
		stuckDropped: after?.stuckDropped ?? 0,
		recorderAssumed,
	};
};
