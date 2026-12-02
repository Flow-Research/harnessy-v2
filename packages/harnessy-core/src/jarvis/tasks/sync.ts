/**
 * Sync the local task cache with the hosted primary store.
 *
 * The VPS is the source of truth. `~/.harnessy/portal/tasks.json` is a cache.
 * When the VPS cannot be reached, mutations are applied locally and queued
 * until `harnessy jarvis tasks sync` (or the next successful remote write)
 * replays them with conflict retry on stale revisions.
 */

import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	constants,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { extractBriefTasks } from "../../read-model/followups.ts";
import { candidatesFromExtracted, type PromoteRequest, parsePromote, promoteTask } from "./ingest.ts";
import {
	applyMeetingFollowupBatch,
	MEETING_NEXT_STEPS_CAPABILITY,
	type MeetingFollowupBatch,
	meetingBatchNeedsNextSteps,
} from "./meeting-followups.ts";
import {
	defaultTasksFile,
	type FollowupInput,
	parseTasksStore,
	TASK_ID,
	TASK_PERMANENT_REFUSAL_CODES,
	type TaskEdit,
	type TaskOutcome,
	TaskRefused,
	TasksState,
	type TasksStore,
} from "./store.ts";

export const DEFAULT_SYNC_CONFIG_PATH = join(homedir(), ".config", "harnessy", "tasks-sync.json");
export const DEFAULT_SYNC_TOKEN_PATH = join(homedir(), ".config", "harnessy", "tasks-sync.token");
export const DEFAULT_SYNC_QUEUE_NAME = "tasks-sync-queue.json";
export const DEFAULT_SYNC_REJECTED_NAME = "tasks-sync-rejected.json";
/** One request to the task service may take this long. A slower service counts as unreachable. */
export const TASKS_REQUEST_TIMEOUT_MS = 10_000;
/** How many `tasks.json.pre-sync-*` safety copies are kept. */
export const PRE_SYNC_COPIES_MAX = 5;

export interface TasksSyncConfig {
	readonly endpoint: string;
	readonly tokenFile: string;
	readonly showSyncFailure?: boolean;
	/** The names that mean "me" in an owner field. Used by the focus view and the digest. */
	readonly ownerNames?: ReadonlyArray<string>;
}

type QueuedChange =
	| {
			readonly op: "add" | "addFollowup";
			readonly fields: FollowupInput & { readonly id?: string; readonly index?: number };
	  }
	| {
			readonly op: "outcome";
			readonly id: string;
			readonly outcome: TaskOutcome;
			readonly owner?: string | null;
			readonly date?: string;
	  }
	| {
			readonly op: "resolve";
			readonly id: string;
			readonly note?: string | null;
	  }
	| {
			readonly op: "closeout";
			readonly outcomes: ReadonlyArray<{
				readonly id: string;
				readonly outcome: TaskOutcome;
				readonly owner?: string;
			}>;
			readonly followups?: ReadonlyArray<FollowupInput & { readonly id?: string }>;
			readonly resolve?: ReadonlyArray<{ readonly id: string; readonly note?: string | null }>;
			readonly date?: string;
	  }
	| {
			readonly op: "ingest";
			readonly markdown: string;
			readonly date: string;
			readonly path?: string;
			readonly displayRef?: string;
			readonly allocations?: ReadonlyArray<{ readonly id: string; readonly fingerprint: string }>;
	  }
	| {
			/**
			 * Follow-ups from one meeting note. A batch with Next Steps items or the newer item fields needs
			 * the service capability `meeting-next-steps`; a batch in the older shape needs none.
			 */
			readonly op: "ingestMeeting";
			readonly batch: MeetingFollowupBatch;
	  }
	| {
			/** Change fields of one item. Needs the service capability `edit`. */
			readonly op: "edit";
			readonly id: string;
			readonly set: TaskEdit;
	  }
	| {
			/** Store one item derived from Markdown, with its source. Needs the service capability `promote`. */
			readonly op: "promote";
			readonly candidate: PromoteRequest["candidate"];
			readonly source: PromoteRequest["source"];
	  };

/**
 * One change in the sync queue. `queueId` names this one occurrence in the queue file: two equal changes
 * that the user made at different times have different values. `enqueueMutation` sets it. An entry that
 * older code wrote has none, and gets one when a replay starts. The service never gets this field.
 */
export type QueuedMutation = QueuedChange & { readonly queueId?: string };

/** A queued mutation that the service refused for good, kept for the user to read. */
export interface RejectedMutation {
	readonly mutation: QueuedMutation;
	readonly code: string;
	readonly message: string;
	/** When the refusal was recorded (ISO time, UTC). */
	readonly at: string;
}

/** Queued mutations that wait because the service does not offer a capability that they need. */
export interface TasksHeldBack {
	/** The first mutation that needs a missing capability, and every mutation after it (the order is kept). */
	readonly count: number;
	readonly missing: readonly string[];
}

export interface TasksSyncRejected {
	readonly version: 1;
	readonly items: readonly RejectedMutation[];
}

/** The service does not offer a capability that a mutation needs. Nothing was sent or written. */
export class TaskServiceTooOld extends TaskRefused {
	readonly missing: readonly string[];
	constructor(missing: readonly string[]) {
		super(
			"service_too_old",
			`The task service is too old for this change. It does not offer: ${missing.join(", ")}. Deploy a newer task service, then run the sync again.`,
		);
		this.name = "TaskServiceTooOld";
		this.missing = missing;
	}
}

/** A refusal from the service. `permanent` means that a retry of the same mutation cannot succeed. */
class RemoteRefusal extends TaskRefused {
	readonly permanent: boolean;
	constructor(code: string, permanent: boolean) {
		super(code);
		this.permanent = permanent;
	}
}

export interface TasksSyncQueue {
	readonly version: 1;
	readonly items: readonly QueuedMutation[];
}

export interface TasksRemoteResult {
	readonly ok: boolean;
	readonly revision?: number;
	readonly error?: string;
	readonly item?: unknown;
	readonly items?: unknown;
	readonly created?: number | readonly unknown[];
	readonly matched?: number;
	readonly updated?: unknown;
	readonly unchanged?: number;
	readonly tombstoned?: number;
	/** From `GET /v1/health`. A service older than API 2 does not send it. */
	readonly capabilities?: readonly string[];
	/** The response body was not a JSON object, so it did not come from the task service code. */
	readonly unparsed?: boolean;
}

export interface TasksTransport {
	request: (input: {
		readonly method: string;
		readonly path: string;
		readonly body?: unknown;
		readonly revision?: number;
		readonly token: string;
		readonly endpoint: string;
	}) => Promise<{ readonly status: number; readonly body: TasksRemoteResult }>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);

export const defaultQueuePath = (tasksFile: string): string => {
	const dir = dirname(tasksFile);
	const name = basename(tasksFile);
	// Keep the historical queue name next to the default tasks.json.
	if (name === "tasks.json") return join(dir, DEFAULT_SYNC_QUEUE_NAME);
	return join(dir, `${name}.sync-queue.json`);
};

/** The file of refused mutations, next to the queue. */
export const defaultRejectedPath = (tasksFile: string): string => {
	const name = basename(tasksFile);
	return join(dirname(tasksFile), name === "tasks.json" ? DEFAULT_SYNC_REJECTED_NAME : `${name}.sync-rejected.json`);
};

export const parseSyncConfig = (value: unknown): TasksSyncConfig => {
	if (!isRecord(value) || typeof value.endpoint !== "string" || typeof value.tokenFile !== "string")
		throw new TaskRefused("invalid_sync_config");
	const endpoint = value.endpoint.trim().replace(/\/$/, "");
	const tokenFile = value.tokenFile.trim();
	if (!/^https?:\/\//u.test(endpoint) || tokenFile.length === 0) throw new TaskRefused("invalid_sync_config");
	const names = value.ownerNames;
	if (
		names !== undefined &&
		(!Array.isArray(names) || names.length > 16 || names.some((name) => typeof name !== "string" || name.length > 64))
	)
		throw new TaskRefused("invalid_sync_config");
	return {
		endpoint,
		tokenFile,
		...(typeof value.showSyncFailure === "boolean" ? { showSyncFailure: value.showSyncFailure } : {}),
		...(names === undefined ? {} : { ownerNames: names as string[] }),
	};
};

const isEnoent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

export const readSyncConfigFile = (path: string): TasksSyncConfig | undefined => {
	const raw = Result.try(() => readFileSync(path, "utf8"));
	if (Result.isFailure(raw)) {
		if (isEnoent(raw.failure)) return undefined;
		throw new TaskRefused("invalid_sync_config");
	}
	const parsed = Result.try((): unknown => JSON.parse(raw.success));
	if (Result.isFailure(parsed)) throw new TaskRefused("invalid_sync_config");
	return parseSyncConfig(parsed.success);
};

export const resolveSyncConfig = (input: {
	readonly endpoint?: string;
	readonly tokenFile?: string;
	readonly configFile?: string;
	readonly env?: NodeJS.ProcessEnv;
}): TasksSyncConfig | undefined => {
	const env = input.env ?? process.env;
	const endpoint = input.endpoint?.trim() || env.HARNESSY_TASKS_ENDPOINT?.trim() || "";
	const tokenFile = input.tokenFile?.trim() || env.HARNESSY_TASKS_TOKEN_FILE?.trim() || "";
	const path = input.configFile ?? env.HARNESSY_TASKS_SYNC_CONFIG ?? DEFAULT_SYNC_CONFIG_PATH;
	// Complete connection overrides can work even without a usable config file.
	const fromFile =
		endpoint && tokenFile
			? Result.getOrUndefined(Result.try(() => readSyncConfigFile(path)))
			: readSyncConfigFile(path);
	if (!fromFile && !endpoint && !tokenFile) return undefined;
	return parseSyncConfig({
		endpoint: endpoint || fromFile?.endpoint,
		tokenFile: tokenFile || fromFile?.tokenFile,
		showSyncFailure: fromFile?.showSyncFailure,
		ownerNames: fromFile?.ownerNames,
	});
};

/**
 * The path of the tasks sync configuration file: `HARNESSY_TASKS_SYNC_CONFIG`
 * (trimmed; an empty value is the same as no value), else
 * `<homeRoot>/.config/harnessy/tasks-sync.json`. Every command reads the path
 * through this function.
 */
export const tasksSyncConfigPath = (homeRoot: string = homedir(), env: NodeJS.ProcessEnv = process.env): string =>
	env.HARNESSY_TASKS_SYNC_CONFIG?.trim() || join(homeRoot, ".config", "harnessy", "tasks-sync.json");

/**
 * Sync settings for jobs that run for `homeRoot`: `HARNESSY_TASKS_*` first, then
 * `<homeRoot>/.config/harnessy/tasks-sync.json`. Undefined when sync is not set up.
 */
export const homeTasksSyncConfig = (homeRoot: string, env: NodeJS.ProcessEnv = process.env) =>
	resolveSyncConfig({ env, configFile: tasksSyncConfigPath(homeRoot, env) });

export type OwnerNamesSource = "flag" | "config" | "env" | "login" | "none";

/**
 * The names that mean "me" in an owner field, and where they came from.
 *
 * The first source that gives a name wins, and sources are never joined:
 * `explicit` (the `--owner-names` flag, comma-separated), `ownerNames` of the
 * sync config, `HARNESSY_TASKS_OWNER_NAMES` (comma-separated), then the login
 * name (`FLOW_USER`, then `USER`). The login name is a last resort: it differs
 * between machines, so a caller warns when the source is `login` or `none`.
 */
export const resolveOwnerNames = (input: {
	readonly explicit?: string;
	readonly config?: TasksSyncConfig;
	readonly env?: NodeJS.ProcessEnv;
}): { readonly names: string[]; readonly source: OwnerNamesSource } => {
	const env = input.env ?? process.env;
	const clean = (values: ReadonlyArray<string>): string[] => {
		const seen = new Set<string>();
		return values
			.map((name) => name.trim().replace(/\s+/gu, " "))
			.filter((name) => name.length > 0 && !seen.has(name.toLowerCase()) && !!seen.add(name.toLowerCase()));
	};
	const sources: ReadonlyArray<readonly [OwnerNamesSource, ReadonlyArray<string>]> = [
		["flag", (input.explicit ?? "").split(",")],
		["config", input.config?.ownerNames ?? []],
		["env", (env.HARNESSY_TASKS_OWNER_NAMES ?? "").split(",")],
		["login", [env.FLOW_USER?.trim() || env.USER || ""]],
	];
	for (const [source, values] of sources) {
		const names = clean(values);
		if (names.length > 0) return { names, source };
	}
	return { names: [], source: "none" };
};

export const readSyncToken = (tokenFile: string): string => {
	// An absent or unreadable token file is a setup fault, like an empty one. It is not "service not reachable".
	const token = Result.getOrUndefined(Result.try(() => readFileSync(tokenFile, "utf8").trim()));
	if (token === undefined || token.length === 0) throw new TaskRefused("missing_token");
	return token;
};

export const readQueue = (path: string): TasksSyncQueue => {
	const raw = Result.try(() => readFileSync(path, "utf8"));
	if (Result.isFailure(raw)) {
		if (isEnoent(raw.failure)) return { version: 1, items: [] };
		throw new TaskRefused("invalid_queue");
	}
	const parsed = Result.try((): unknown => JSON.parse(raw.success));
	if (Result.isFailure(parsed)) throw new TaskRefused("invalid_queue");
	const value = parsed.success;
	if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.items)) throw new TaskRefused("invalid_queue");
	return { version: 1, items: value.items as QueuedMutation[] };
};

/** Write JSON through a temporary file and a rename, with mode 0600. */
export const atomicWrite = (file: string, value: unknown): void => {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const temp = `${file}.${randomUUID()}.tmp`;
	const written = Result.try(() => {
		writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
		renameSync(temp, file);
	});
	Result.try(() => unlinkSync(temp));
	if (Result.isFailure(written)) throw written.failure;
};

// This local timestamp belongs to the cache, outside the hosted store schema.
export const lastSuccessfulSync = (file: string): string | null => {
	const value = Result.try((): unknown => JSON.parse(readFileSync(`${file}.last-sync.json`, "utf8")));
	if (Result.isFailure(value) || typeof value.success !== "string") return null;
	const time = new Date(value.success);
	return Number.isFinite(time.getTime()) && time.toISOString() === value.success ? value.success : null;
};

/** The refused mutations, oldest first. An absent file is an empty list. */
export const readRejected = (path: string): TasksSyncRejected => {
	const raw = Result.try(() => readFileSync(path, "utf8"));
	if (Result.isFailure(raw)) {
		if (isEnoent(raw.failure)) return { version: 1, items: [] };
		throw new TaskRefused("invalid_rejected");
	}
	const parsed = Result.try((): unknown => JSON.parse(raw.success));
	if (Result.isFailure(parsed)) throw new TaskRefused("invalid_rejected");
	const value = parsed.success;
	if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.items))
		throw new TaskRefused("invalid_rejected");
	// An entry without these fields would make the replay fail after the file was accepted.
	const wellFormed = value.items.every(
		(entry: unknown) =>
			isRecord(entry) &&
			isRecord(entry.mutation) &&
			typeof entry.code === "string" &&
			typeof entry.message === "string" &&
			typeof entry.at === "string",
	);
	if (!wellFormed) throw new TaskRefused("invalid_rejected");
	return { version: 1, items: value.items as RejectedMutation[] };
};

const utcStamp = (): string => new Date().toISOString().replaceAll(/[-:.]/gu, "");

/** `tasks-sync-rejected.json` becomes `tasks-sync-rejected.<label><UTC time>.json`. */
const rejectedArchivePath = (path: string, label = ""): string =>
	`${path.replace(/\.json$/u, "")}.${label}${utcStamp()}.json`;

const writeRejected = (path: string, items: ReadonlyArray<RejectedMutation>): void => {
	if (items.length > 0) {
		atomicWrite(path, { version: 1, items });
		return;
	}
	const removed = Result.try(() => unlinkSync(path));
	if (Result.isFailure(removed) && !isEnoent(removed.failure)) throw removed.failure;
};

/** A short text that says what a queued mutation does, for the rejected list. */
export const describeMutation = (mutation: QueuedMutation): string => {
	const text = Result.try((): string => {
		switch (mutation.op) {
			case "add":
				return `add task "${mutation.fields.title}"`;
			case "addFollowup":
				return `add follow-up "${mutation.fields.title}"`;
			case "outcome":
				return `mark ${mutation.id} as ${mutation.outcome}`;
			case "resolve":
				return `resolve ${mutation.id}`;
			case "closeout":
				return `close-out: ${mutation.outcomes.length} outcomes, ${mutation.followups?.length ?? 0} follow-ups, ${mutation.resolve?.length ?? 0} resolutions`;
			case "ingest":
				return `ingest the brief of ${mutation.date}`;
			case "ingestMeeting":
				return `ingest ${mutation.batch.items.length} follow-ups from ${mutation.batch.displayRef}`;
			case "edit":
				return `edit ${mutation.id}: ${Object.keys(mutation.set).join(", ")}`;
			case "promote":
				return `store "${mutation.candidate.title}" from ${mutation.source.displayRef}`;
		}
	});
	const op = isRecord(mutation) && typeof mutation.op === "string" ? mutation.op : "unknown";
	return (Result.isSuccess(text) && typeof text.success === "string" ? text.success : op).slice(0, 200);
};

/**
 * Move the rejected file to `tasks-sync-rejected.<UTC time>.json`. Nothing is
 * deleted. Returns the number of entries moved and the new path.
 */
export const archiveRejected = (tasksFile: string): { readonly cleared: number; readonly archive: string | null } => {
	const path = defaultRejectedPath(tasksFile);
	return new TasksState(tasksFile).runExclusive(() => {
		if (!existsSync(path)) return { cleared: 0, archive: null };
		// A damaged file is moved too; its entries cannot be counted.
		const cleared = Result.getOrUndefined(Result.try(() => readRejected(path).items.length)) ?? 0;
		const archive = rejectedArchivePath(path);
		renameSync(path, archive);
		return { cleared, archive };
	});
};

export const writeQueue = (path: string, queue: TasksSyncQueue): void => {
	if (queue.items.length === 0) {
		if (!existsSync(path)) return;
		const removed = Result.try(() => unlinkSync(path));
		if (Result.isFailure(removed) && !isEnoent(removed.failure)) throw removed.failure;
		return;
	}
	atomicWrite(path, queue);
};

export const enqueueMutation = (path: string, mutation: QueuedMutation, state: TasksState): void => {
	state.runExclusive(() => {
		const queue = readQueue(path);
		// A new occurrence always gets a new id, also when `mutation` is a copy of an entry that has one.
		writeQueue(path, { version: 1, items: [...queue.items, { ...mutation, queueId: randomUUID() }] });
	});
};

/**
 * The queue for a replay. Each entry has its own `queueId` after this call: an entry from older code, or
 * one that repeats the id of an earlier entry, gets a new id, and the file is then written again.
 */
const readQueueForReplay = (state: TasksState, path: string): ReadonlyArray<QueuedMutation> =>
	state.runExclusive(() => {
		const seen = new Set<string>();
		let changed = false;
		const items = readQueue(path).items.map((item) => {
			if (!isRecord(item)) return item;
			if (typeof item.queueId === "string" && !seen.has(item.queueId)) {
				seen.add(item.queueId);
				return item;
			}
			changed = true;
			const queueId = randomUUID();
			seen.add(queueId);
			return { ...item, queueId };
		});
		if (changed) writeQueue(path, { version: 1, items });
		return items;
	});

/** What a mutation does, without the id of its place in the queue. Equal changes have equal keys. */
const mutationKey = (mutation: QueuedMutation): string => {
	if (!isRecord(mutation)) return JSON.stringify(mutation);
	const { queueId: _queueId, ...change } = mutation;
	return JSON.stringify(change);
};

const applyQueuedMutation = (state: TasksState, mutation: QueuedMutation): void => {
	switch (mutation.op) {
		case "add":
			state.add(mutation.fields);
			return;
		case "addFollowup":
			state.addFollowup(mutation.fields);
			return;
		case "outcome":
			state.applyOutcome(mutation.id, mutation.outcome, { owner: mutation.owner, date: mutation.date });
			return;
		case "resolve":
			state.resolve(mutation.id, mutation.note);
			return;
		case "closeout":
			state.closeout(mutation.outcomes, mutation.date, {
				followups: mutation.followups,
				resolve: mutation.resolve,
			});
			return;
		case "ingest": {
			const displayRef = mutation.displayRef ?? `brief ${mutation.date}`;
			const path = mutation.path ?? `remote-brief/${mutation.date}.md`;
			const ids = new Map((mutation.allocations ?? []).map((entry) => [entry.fingerprint, entry.id]));
			const candidates = candidatesFromExtracted("brief", extractBriefTasks(mutation.markdown), displayRef).map(
				(candidate) => {
					const id = ids.get(candidate.fingerprint);
					return id === undefined ? candidate : { ...candidate, id };
				},
			);
			state.ingest(candidates, { kind: "brief", path, displayRef, briefDate: mutation.date });
			return;
		}
		case "ingestMeeting":
			applyMeetingFollowupBatch(state, mutation.batch);
			return;
		case "edit":
			state.edit(mutation.id, mutation.set);
			return;
		case "promote":
			promoteTask(state, parsePromote({ candidate: mutation.candidate, source: mutation.source }));
	}
};

const sha256File = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

/**
 * The install record: the sha256 of the cache file as this code last left it,
 * after a snapshot install or after a local change that is also in the queue.
 * A cache with another hash holds changes that were never queued.
 */
const lastInstalledSha = (file: string): string | undefined => {
	const value = Result.try((): unknown => JSON.parse(readFileSync(`${file}.last-install.json`, "utf8")));
	return Result.isSuccess(value) && isRecord(value.success) && typeof value.success.sha256 === "string"
		? value.success.sha256
		: undefined;
};

const cacheMatchesRecord = (file: string): boolean => !existsSync(file) || sha256File(file) === lastInstalledSha(file);

// If this record cannot be written, the next sync makes a copy that it did not need. It loses nothing.
const writeInstallRecord = (file: string): void => {
	if (existsSync(file)) Result.try(() => atomicWrite(`${file}.last-install.json`, { sha256: sha256File(file) }));
};

/**
 * Remove the install record: the cache now holds a change that is neither in the queue nor on the
 * service. The next sync then copies the cache before a snapshot replaces it.
 */
const dropInstallRecord = (file: string): void => {
	const removed = Result.try(() => unlinkSync(`${file}.last-install.json`));
	if (Result.isFailure(removed) && !isEnoent(removed.failure)) throw removed.failure;
};

/**
 * The refused mutations on record. A damaged file is set aside under a new name (`quarantined`), so it
 * cannot block the queue and nothing in it is lost.
 */
const readRejectedOrQuarantine = (
	path: string,
): { readonly known: ReadonlyArray<RejectedMutation>; readonly quarantined?: string } => {
	if (!existsSync(path)) return { known: [] };
	const read = Result.try(() => readRejected(path).items);
	if (Result.isSuccess(read)) return { known: read.success };
	const quarantined = rejectedArchivePath(path, "damaged-");
	renameSync(path, quarantined);
	return { known: [], quarantined };
};

/**
 * Run a local change that is also put in the sync queue, under the store lock.
 * When the cache had no unqueued changes before, the install record follows the
 * change, so the next sync does not copy the cache. When it had some, the record
 * stays as it is and the next sync makes the copy. `action` must use `state`
 * for its writes.
 */
export const applyQueuedLocally = <A>(state: TasksState, action: () => A): A =>
	state.runExclusive(() => {
		const tracked = cacheMatchesRecord(state.file);
		const result = action();
		if (tracked) writeInstallRecord(state.file);
		return result;
	});

/**
 * Before a snapshot replaces the cache, keep a copy of a cache that holds
 * changes the queue does not know about. Such changes exist when the cache
 * does not match the install record and is not equal to the snapshot. Queued
 * local changes keep the record current (`applyQueuedLocally`), so a sync of
 * queued changes only makes no copy. If the copy cannot be written, the cache
 * is not replaced.
 */
const copyUnqueuedChanges = (state: TasksState, snapshot: TasksStore): string | undefined => {
	if (!existsSync(state.file)) return undefined;
	const current = state.read();
	if (current.items.length === 0 || cacheMatchesRecord(state.file)) return undefined;
	const incoming = parseTasksStore(JSON.parse(JSON.stringify(snapshot)));
	// An invalid snapshot is refused by the install, so the cache stays.
	if (incoming === undefined || JSON.stringify(incoming) === JSON.stringify(current)) return undefined;
	const stamp = utcStamp();
	const prefix = `${state.file}.pre-sync-`;
	const copy = (target: string) =>
		Result.try(() => {
			copyFileSync(state.file, target, constants.COPYFILE_EXCL);
			chmodSync(target, 0o600);
		});
	// Two copies in the same millisecond get different names.
	let target = `${prefix}${stamp}`;
	if (Result.isFailure(copy(target))) {
		target = `${prefix}${stamp}-${randomUUID()}`;
		if (Result.isFailure(copy(target))) throw new TaskRefused("pre_sync_copy_failed");
	}
	const name = basename(prefix);
	// Only names that this function makes are counted and removed. A file such as `...pre-sync-0-manual` stays.
	const copies = readdirSync(dirname(state.file))
		.filter(
			(entry) =>
				entry.startsWith(name) &&
				/^\d{8}T\d{9}Z(-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/u.test(entry.slice(name.length)),
		)
		.sort()
		.reverse();
	for (const old of copies.slice(PRE_SYNC_COPIES_MAX)) Result.try(() => unlinkSync(join(dirname(state.file), old)));
	return target;
};

/** A safety copy counts as recent, and is named in list warnings, for this long. */
export const SAFETY_COPY_WARNING_MS = 7 * 24 * 60 * 60 * 1000;

/** The paths of the safety copies made in the last 7 days, newest first. The time is the UTC time in the name. */
export const recentSafetyCopies = (tasksFile: string, now: Date = new Date()): string[] => {
	const prefix = `${basename(tasksFile)}.pre-sync-`;
	const names = Result.getOrUndefined(Result.try(() => readdirSync(dirname(tasksFile)))) ?? [];
	return names
		.filter((name) => {
			const stamp = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z/u.exec(name.slice(prefix.length));
			if (!name.startsWith(prefix) || stamp === null) return false;
			const made = Date.parse(
				`${stamp[1]}-${stamp[2]}-${stamp[3]}T${stamp[4]}:${stamp[5]}:${stamp[6]}.${stamp[7]}Z`,
			);
			return now.getTime() - made <= SAFETY_COPY_WARNING_MS;
		})
		.sort()
		.reverse()
		.map((name) => join(dirname(tasksFile), name));
};

/** The file of id mappings that the cache has not adopted yet, next to the cache. */
const idAliasesPath = (tasksFile: string): string => `${tasksFile}.sync-aliases.json`;

/**
 * The id mappings of replays that were settled without a snapshot: the cache still shows the minted id,
 * and the queue entry that supplied the mapping is gone. An absent or damaged file is no mapping. A file
 * that is there and cannot be read throws: it can hold a mapping that a queued action needs.
 */
const readIdAliases = (tasksFile: string): IdAliases => {
	const raw = Result.try(() => readFileSync(idAliasesPath(tasksFile), "utf8"));
	if (Result.isFailure(raw) && !isEnoent(raw.failure)) throw raw.failure;
	const value = Result.isFailure(raw)
		? undefined
		: Result.getOrUndefined(Result.try((): unknown => JSON.parse(raw.success)));
	if (!isRecord(value) || !isRecord(value.aliases)) return new Map();
	return new Map(
		Object.entries(value.aliases).filter(
			(entry): entry is [string, string] =>
				TASK_ID.test(entry[0]) && typeof entry[1] === "string" && TASK_ID.test(entry[1]),
		),
	);
};

/**
 * Settle one replay under the store lock: the replayed and the refused entries leave the queue, and the
 * snapshot replaces the cache. Without a snapshot (the pull after a confirmed write failed, or the replay
 * stopped) the cache stays as it is and only the queue and the rejected file are settled. The id mapping
 * is then kept in a file until a snapshot replaces the cache.
 */
const commitReplay = (
	state: TasksState,
	queuePath: string,
	snapshot: TasksStore | undefined,
	revisionBeforePull: number,
	replayed: ReadonlyArray<QueuedMutation>,
	rejected: ReadonlyArray<RejectedMutation> = [],
	aliases: IdAliases = new Map(),
	/** A mutation that was sent directly, not from the queue. It removes no queue entry. */
	direct?: QueuedMutation,
): { readonly quarantined?: string; readonly safetyCopy?: string } =>
	state.runExclusive(() => {
		const succeededKeys = new Set([...replayed, ...(direct === undefined ? [] : [direct])].map(mutationKey));
		// Each replayed or rejected mutation removes the queue entry that it came from, by `queueId`. An equal
		// entry with another id is a separate action of the user and stays, also when another sync has already
		// removed the entry of this replay.
		const done = new Set(
			[...replayed, ...rejected.map((entry) => entry.mutation)].flatMap((mutation) => mutation.queueId ?? []),
		);
		const pending = readQueue(queuePath).items;
		const localRevision = state.read().revision;
		// A concurrent online edit can commit locally while the older GET response is in flight.
		if (
			snapshot !== undefined &&
			!pending.length &&
			localRevision !== revisionBeforePull &&
			localRevision > snapshot.revision
		)
			return {};
		// The mappings on file belong to replays whose snapshot never came. The cache still shows their ids.
		// The replay read this file before its first send, so `aliases` has what the file held then. A file
		// that cannot be read now must not stop the settlement of entries that the service has answered.
		const onFile = Result.getOrUndefined(Result.try(() => readIdAliases(state.file))) ?? [];
		const mapping = new Map([...onFile, ...aliases]);
		// A mutation that stays in the queue keeps the id mapping of this replay: it is written with the
		// id of the service, so a later replay (after a stop, or of a held-back mutation) finds its item.
		const remaining = pending
			.filter((item) => item.queueId === undefined || !done.has(item.queueId))
			.map((item) => withAliases(item, mapping));
		const rejectedPath = defaultRejectedPath(state.file);
		const { known, quarantined } =
			rejected.length > 0 || succeededKeys.size > 0 ? readRejectedOrQuarantine(rejectedPath) : { known: [] };
		// A mutation that has now succeeded is no longer a refusal (a crash can leave such an entry).
		const kept = known.filter((entry) => !succeededKeys.has(mutationKey(entry.mutation)));
		const keptKeys = new Set(kept.map((entry) => mutationKey(entry.mutation)));
		const fresh = rejected.filter((entry) => !keptKeys.has(mutationKey(entry.mutation)));
		let safetyCopy: string | undefined;
		if (snapshot !== undefined) {
			safetyCopy = copyUnqueuedChanges(state, snapshot);
			state.installSnapshot(snapshot);
			// A queued change that no longer applies to the new snapshot (for example its item was closed on the
			// service) is skipped here and stays in the queue: the service decides about it at the next replay.
			for (const mutation of remaining) Result.try(() => applyQueuedMutation(state, mutation));
			// The cache is now the snapshot plus the queued changes: all of it is known to the queue.
			writeInstallRecord(state.file);
		}
		// The cache keeps a refused change that leaves the queue, so the next sync must copy the cache.
		else if (rejected.length > 0) dropInstallRecord(state.file);
		// The refused mutations are recorded before they leave the queue.
		if (fresh.length > 0 || kept.length !== known.length) writeRejected(rejectedPath, [...kept, ...fresh]);
		// The cache still shows the minted ids, so an action that the user queues before the next snapshot
		// names them. The mapping is recorded before the entry that supplied it leaves the queue.
		if (snapshot === undefined && mapping.size > 0)
			atomicWrite(idAliasesPath(state.file), { version: 1, aliases: Object.fromEntries(mapping) });
		writeQueue(queuePath, { version: 1, items: remaining });
		// The cache is the snapshot now, and the queue names the ids of the service: no mapping is needed.
		// The sync is committed at this point, so a file that cannot be removed is no failure of the sync.
		// It is then written again with no mapping, when that is possible.
		if (snapshot !== undefined) {
			const removed = Result.try(() => unlinkSync(idAliasesPath(state.file)));
			if (Result.isFailure(removed) && !isEnoent(removed.failure))
				Result.try(() => atomicWrite(idAliasesPath(state.file), { version: 1, aliases: {} }));
		}
		// Diagnostic metadata must never turn a committed sync into a failed mutation.
		if (snapshot !== undefined && remaining.length === 0)
			Result.try(() => atomicWrite(`${state.file}.last-sync.json`, new Date().toISOString()));
		return {
			...(quarantined === undefined ? {} : { quarantined }),
			...(safetyCopy === undefined ? {} : { safetyCopy }),
		};
	});

/**
 * Move the first queued mutation to the rejected file with code
 * `moved_by_user`. For a mutation that the service refuses again and again with
 * a failure that is not permanent, so that it blocks the queue. A damaged
 * rejected file is set aside first (`rejectedQuarantined`). The cache keeps the
 * local effect of the moved mutation, so the install record is removed: the
 * next sync copies the cache before a snapshot replaces it.
 */
export const rejectFirstQueued = (
	tasksFile: string,
	queuePath: string = defaultQueuePath(tasksFile),
): {
	readonly moved: number;
	readonly remaining: number;
	readonly entry?: RejectedMutation;
	/** Present when a damaged rejected file was moved to this path and a new file was started. */
	readonly rejectedQuarantined?: string;
	/** Present when the head was not a mutation: the path of the file that now holds it. */
	readonly malformedArchived?: string;
} =>
	new TasksState(tasksFile).runExclusive(() => {
		const [first, ...rest] = readQueue(queuePath).items;
		if (first === undefined) return { moved: 0, remaining: 0 };
		// A head that is not a mutation cannot go into the rejected file. It is kept in a file of its own.
		if (!isRecord(first) || typeof (first as { op?: unknown }).op !== "string") {
			const malformed = `${queuePath}.malformed-${new Date().toISOString().replace(/[-:.]/g, "")}`;
			atomicWrite(malformed, { version: 1, items: [first] });
			dropInstallRecord(tasksFile);
			writeQueue(queuePath, { version: 1, items: rest });
			return { moved: 1, remaining: rest.length, malformedArchived: malformed };
		}
		const rejectedPath = defaultRejectedPath(tasksFile);
		const entry: RejectedMutation = {
			mutation: first,
			code: "moved_by_user",
			message: `The queued "${first.op}" change was moved out of the sync queue by the user. It was not saved on the service.`,
			at: new Date().toISOString(),
		};
		const { known, quarantined } = readRejectedOrQuarantine(rejectedPath);
		dropInstallRecord(tasksFile);
		// The record is written before the mutation leaves the queue.
		writeRejected(rejectedPath, [...known, entry]);
		writeQueue(queuePath, { version: 1, items: rest });
		return {
			moved: 1,
			remaining: rest.length,
			entry,
			...(quarantined === undefined ? {} : { rejectedQuarantined: quarantined }),
		};
	});

/**
 * The HTTP transport. Each request is bounded by `timeoutMs`; a request that
 * takes longer rejects with a `TimeoutError`, which callers treat like an
 * unreachable network (not like a refusal from the service).
 */
export const createFetchTransport = (timeoutMs: number = TASKS_REQUEST_TIMEOUT_MS): TasksTransport => ({
	request: async ({ method, path, body, revision, token, endpoint }) => {
		const headers: Record<string, string> = {
			authorization: `Bearer ${token}`,
			accept: "application/json",
		};
		if (body !== undefined) headers["content-type"] = "application/json";
		if (revision !== undefined) headers["if-match"] = `"${revision}"`;
		const init: RequestInit = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
		if (body !== undefined && method !== "GET" && method !== "HEAD") init.body = JSON.stringify(body);
		const response = await fetch(`${endpoint}${path}`, init);
		const text = await response.text();
		const parsed = text.trim() === "" ? {} : Result.getOrUndefined(Result.try((): unknown => JSON.parse(text)));
		// A proxy error page is not JSON, or is empty. It must not look like a refusal from the service.
		const unparsed = !isRecord(parsed) || (text.trim() === "" && (response.status < 200 || response.status > 299));
		const record = isRecord(parsed) ? parsed : { ok: false, error: "invalid_body" };
		const created = Array.isArray(record.created) || typeof record.created === "number" ? record.created : undefined;
		return {
			status: response.status,
			body: {
				ok: record.ok === true,
				revision: typeof record.revision === "number" ? record.revision : undefined,
				error: typeof record.error === "string" ? record.error : undefined,
				item: record.item,
				items: record.items,
				created,
				matched: typeof record.matched === "number" ? record.matched : undefined,
				updated: record.updated,
				unchanged: typeof record.unchanged === "number" ? record.unchanged : undefined,
				tombstoned: typeof record.tombstoned === "number" ? record.tombstoned : undefined,
				capabilities: Array.isArray(record.capabilities)
					? record.capabilities.filter((entry): entry is string => typeof entry === "string")
					: undefined,
				...(unparsed ? { unparsed } : {}),
			},
		};
	},
});

export const fetchTransport: TasksTransport = createFetchTransport();

/** The service capability that a queued mutation needs. Older mutations need none. */
export const capabilityOf = (mutation: QueuedMutation): string | undefined => {
	if (mutation.op === "edit" || mutation.op === "promote") return mutation.op;
	// An older service drops the fields that it does not know, so such a batch waits for a newer one.
	if (mutation.op === "ingestMeeting" && isRecord(mutation.batch) && Array.isArray(mutation.batch.items))
		return meetingBatchNeedsNextSteps(mutation.batch) ? MEETING_NEXT_STEPS_CAPABILITY : undefined;
	return undefined;
};

/**
 * The capabilities that the mutations need and the service does not offer. The
 * health route is read once, and only when a mutation needs a capability. A
 * service older than API 2 lists none.
 */
const missingCapabilities = async (
	transport: TasksTransport,
	config: TasksSyncConfig,
	token: string,
	mutations: ReadonlyArray<QueuedMutation>,
): Promise<string[]> => {
	const needed = [...new Set(mutations.flatMap((mutation) => capabilityOf(mutation) ?? []))];
	if (needed.length === 0) return [];
	const response = await transport.request({ method: "GET", path: "/v1/health", token, endpoint: config.endpoint });
	// No health answer means that the service is not reachable through this endpoint now.
	if (response.status !== 200 || !response.body.ok || response.body.unparsed === true)
		throw new Error("tasks_health_unavailable");
	const offered = new Set(response.body.capabilities ?? []);
	return needed.filter((capability) => !offered.has(capability));
};

/**
 * Split the queue at the first mutation that needs a missing capability. That
 * mutation and every later one stay in the queue, because the order matters.
 */
const splitHeldBack = (
	mutations: ReadonlyArray<QueuedMutation>,
	missing: ReadonlyArray<string>,
): { readonly sendable: ReadonlyArray<QueuedMutation>; readonly heldBack?: TasksHeldBack } => {
	const first = mutations.findIndex((mutation) => missing.includes(capabilityOf(mutation) ?? ""));
	if (first < 0) return { sendable: mutations };
	const held = mutations.slice(first);
	return {
		sendable: mutations.slice(0, first),
		heldBack: {
			count: held.length,
			missing: missing.filter((capability) => held.some((mutation) => capabilityOf(mutation) === capability)),
		},
	};
};

// An answer that is not from the task service (a proxy error page) means "not reachable", never a refusal.
// The task service always sends an error code with a failure, so a 5xx answer with no code is from a proxy too.
const unreachable = (response: { readonly status: number; readonly body: TasksRemoteResult }): void => {
	if (response.body.unparsed === true || (response.status >= 500 && response.body.error === undefined))
		throw new Error("tasks_service_unreachable");
};

const getStore = async (
	transport: TasksTransport,
	config: TasksSyncConfig,
	token: string,
): Promise<{ revision: number; items: TasksStore["items"] }> => {
	const response = await transport.request({
		method: "GET",
		path: "/v1/tasks?includeDone=1",
		token,
		endpoint: config.endpoint,
	});
	if (response.status === 401) throw new TaskRefused("unauthorized");
	unreachable(response);
	if (!response.body.ok || response.body.revision === undefined || !Array.isArray(response.body.items))
		throw new TaskRefused(response.body.error ?? "sync_failed");
	return { revision: response.body.revision, items: response.body.items as TasksStore["items"] };
};

const pathFor = (mutation: QueuedMutation): { method: string; path: string; body: unknown } => {
	switch (mutation.op) {
		case "add":
			return { method: "POST", path: "/v1/tasks", body: mutation.fields };
		case "addFollowup":
			return { method: "POST", path: "/v1/followups", body: mutation.fields };
		case "outcome":
			return {
				method: "POST",
				path: "/v1/tasks/outcome",
				body: { id: mutation.id, outcome: mutation.outcome, owner: mutation.owner, date: mutation.date },
			};
		case "resolve":
			return { method: "POST", path: "/v1/followups/resolve", body: { id: mutation.id, note: mutation.note } };
		case "closeout":
			return {
				method: "POST",
				path: "/v1/tasks/closeout",
				body: {
					outcomes: mutation.outcomes,
					followups: mutation.followups,
					resolve: mutation.resolve,
					date: mutation.date,
				},
			};
		case "ingest":
			return {
				method: "POST",
				path: "/v1/tasks/ingest",
				body: {
					markdown: mutation.markdown,
					date: mutation.date,
					path: mutation.path,
					displayRef: mutation.displayRef,
					allocations: mutation.allocations,
				},
			};
		case "ingestMeeting":
			return { method: "POST", path: "/v1/followups/ingest", body: mutation.batch };
		case "edit":
			return { method: "POST", path: "/v1/tasks/edit", body: { id: mutation.id, set: mutation.set } };
		case "promote":
			return {
				method: "POST",
				path: "/v1/tasks/promote",
				body: { candidate: mutation.candidate, source: mutation.source },
			};
	}
};

/**
 * A refusal is permanent only when the service itself answered with a client
 * error and a code from `TASK_PERMANENT_REFUSAL_CODES`: this exact mutation can
 * never succeed. Everything else keeps the mutation in the queue.
 */
const isPermanentRefusal = (response: { readonly status: number; readonly body: TasksRemoteResult }): boolean =>
	response.status >= 400 &&
	response.status < 500 &&
	response.body.unparsed !== true &&
	response.body.error !== undefined &&
	TASK_PERMANENT_REFUSAL_CODES.has(response.body.error);

const replayOne = async (
	transport: TasksTransport,
	config: TasksSyncConfig,
	token: string,
	mutation: QueuedMutation,
	revision: number,
	/** For a mutation from the queue: false when its entry has left the queue since the replay read it. */
	stillQueued: () => boolean = () => true,
): Promise<{
	readonly status: number;
	readonly revision: number;
	readonly body: TasksRemoteResult;
	/** Present when another run settled this queue entry: nothing was sent again. */
	readonly settledElsewhere?: true;
}> => {
	const request = pathFor(mutation);
	const response = await transport.request({
		method: request.method,
		path: request.path,
		body: request.body,
		revision,
		token,
		endpoint: config.endpoint,
	});
	if (response.status === 401) throw new TaskRefused("unauthorized");
	unreachable(response);
	if (response.body.ok && response.body.revision !== undefined)
		return { status: response.status, revision: response.body.revision, body: response.body };
	if (response.status === 409 || response.body.error === "stale_revision") {
		const latest = await getStore(transport, config, token);
		// Another run that read the same queue entry has sent and settled it. A second send at the latest
		// revision would put this older value over a newer change of another client.
		if (!stillQueued())
			return { status: response.status, revision: latest.revision, body: response.body, settledElsewhere: true };
		const retry = await transport.request({
			method: request.method,
			path: request.path,
			body: request.body,
			revision: latest.revision,
			token,
			endpoint: config.endpoint,
		});
		if (retry.status === 401) throw new TaskRefused("unauthorized");
		unreachable(retry);
		if (retry.body.ok && retry.body.revision !== undefined)
			return { status: retry.status, revision: retry.body.revision, body: retry.body };
		throw new RemoteRefusal(retry.body.error ?? "sync_conflict", isPermanentRefusal(retry));
	}
	throw new RemoteRefusal(response.body.error ?? "sync_failed", isPermanentRefusal(response));
};

/**
 * Ids that the service answered with another id. A promote, or a brief ingest
 * with minted ids, can meet an item that the service already holds: the service
 * returns that item and creates nothing. Later mutations that name the minted
 * id must then name the id of the service.
 */
type IdAliases = ReadonlyMap<string, string>;

const aliasId = (id: string, aliases: IdAliases): string => aliases.get(id) ?? id;

/** The mutation with each aliased item id replaced. The same object when nothing changes. */
const withAliases = (mutation: QueuedMutation, aliases: IdAliases): QueuedMutation => {
	if (aliases.size === 0) return mutation;
	switch (mutation.op) {
		case "outcome":
		case "resolve":
		case "edit":
			return aliases.has(mutation.id) ? { ...mutation, id: aliasId(mutation.id, aliases) } : mutation;
		case "closeout":
			return mutation.outcomes.some((entry) => aliases.has(entry.id)) ||
				(mutation.resolve ?? []).some((entry) => aliases.has(entry.id))
				? {
						...mutation,
						outcomes: mutation.outcomes.map((entry) => ({ ...entry, id: aliasId(entry.id, aliases) })),
						...(mutation.resolve === undefined
							? {}
							: { resolve: mutation.resolve.map((entry) => ({ ...entry, id: aliasId(entry.id, aliases) })) }),
					}
				: mutation;
		default:
			return mutation;
	}
};

const storedId = (value: unknown): string | undefined =>
	isRecord(value) && typeof value.id === "string" && TASK_ID.test(value.id) ? value.id : undefined;

/**
 * Record the aliases that the answer to one replayed mutation shows. A minted
 * id that the service already holds (from before the replay, or from an earlier
 * mutation of this replay) names that item of the service, so it never gets an
 * alias to another item.
 */
const learnAliases = (
	mutation: QueuedMutation,
	body: TasksRemoteResult,
	aliases: Map<string, string>,
	held: ReadonlySet<string>,
): void => {
	if (mutation.op === "promote") {
		const id = storedId(body.item);
		if (id !== undefined && id !== mutation.candidate.id && !held.has(mutation.candidate.id))
			aliases.set(mutation.candidate.id, id);
		return;
	}
	if (mutation.op !== "ingest" || !Array.isArray(body.items)) return;
	for (const allocation of mutation.allocations ?? []) {
		const stored = body.items.find((item) => isRecord(item) && item.fingerprint === allocation.fingerprint);
		const id = storedId(stored);
		if (id !== undefined && id !== allocation.id && !held.has(allocation.id)) aliases.set(allocation.id, id);
	}
};

/**
 * Replay queued mutations in order. A mutation that the service refuses for
 * good is set aside with its error and the replay continues. Any other failure
 * (network, 401, a conflict that a retry did not solve, a server error) stops
 * the replay: the result then has `stopped`, and the caller settles the
 * mutations before the failed one and keeps the failed one and the rest queued.
 *
 * Each mutation is read from the queue again before it is sent. A mutation that another run settled in
 * the meantime is not sent. One that another run wrote again with the id of the service is sent as the
 * queue holds it now. A queue or a mapping file that cannot be read then stops the replay in the same
 * way as a failed send, so the caller still settles the mutations that the service answered.
 */
const replayQueue = async (
	transport: TasksTransport,
	config: TasksSyncConfig,
	token: string,
	mutations: ReadonlyArray<QueuedMutation>,
	start: { readonly revision: number; readonly items: TasksStore["items"] },
	tasksFile: string,
	queuePath: string,
): Promise<{
	readonly revision: number;
	readonly replayed: QueuedMutation[];
	readonly rejected: RejectedMutation[];
	readonly aliases: IdAliases;
	/** Present when a failure stopped the replay. The mutations before the failed one are in the lists above. */
	readonly stopped?: { readonly error: unknown };
}> => {
	let revision = start.revision;
	const replayed: QueuedMutation[] = [];
	const rejected: RejectedMutation[] = [];
	// The mappings of earlier replays apply too: the cache, and so a newer queue entry, can still name their ids.
	const aliases = new Map(readIdAliases(tasksFile));
	const held = new Set(start.items.flatMap((item) => storedId(item) ?? []));
	const stop = (error: unknown) => ({ revision, replayed, rejected, aliases, stopped: { error } });
	// The run that settled an entry can have learned a mapping that the mutations after it need.
	const adoptAliases = () =>
		Result.try(() => {
			for (const [minted, stored] of readIdAliases(tasksFile)) aliases.set(minted, stored);
		});
	for (const read of mutations) {
		/** The entry as the queue holds it now. `undefined`: another run settled it, or the user moved it out. */
		const queuedNow = (): QueuedMutation | undefined =>
			!isRecord(read) || read.queueId === undefined
				? read
				: readQueue(queuePath).items.find((item) => isRecord(item) && item.queueId === read.queueId);
		const looked = Result.try(queuedNow);
		if (Result.isFailure(looked)) return stop(looked.failure);
		const mutation = looked.success;
		if (mutation === undefined) {
			const adopted = adoptAliases();
			if (Result.isFailure(adopted)) return stop(adopted.failure);
			continue;
		}
		// `mutation` stays as it is in the queue file; the service gets it with the ids that it knows.
		const sent = withAliases(mutation, aliases);
		const outcome = await replayOne(transport, config, token, sent, revision, () => queuedNow() !== undefined).then(
			(result) => result,
			(error: unknown) => ({ error }),
		);
		if ("revision" in outcome) {
			revision = outcome.revision;
			if (outcome.settledElsewhere) {
				const adopted = adoptAliases();
				if (Result.isFailure(adopted)) return stop(adopted.failure);
				continue;
			}
			learnAliases(sent, outcome.body, aliases, held);
			// The service now holds every item in this answer: an id that this mutation claimed is no longer free.
			const { item, items, created, updated } = outcome.body;
			for (const stored of [item, items, created, updated].flat()) {
				const id = storedId(stored);
				if (id !== undefined) held.add(id);
			}
			replayed.push(mutation);
			continue;
		}
		const error = outcome.error;
		if (!(error instanceof RemoteRefusal) || !error.permanent) return stop(error);
		rejected.push({
			mutation,
			code: error.code,
			message: `The task service refused the queued "${mutation.op}" change with "${error.code}". The change was not saved on the service.`,
			at: new Date().toISOString(),
		});
	}
	return { revision, replayed, rejected, aliases };
};

/**
 * Settle the part of a replay that the service answered, when a later operation failed: the replayed and
 * the refused entries leave the queue, and the failed entry and the entries after it stay. Without this,
 * the next sync sends a confirmed change again, over a newer change of another client. A failure of this
 * step leaves the queue as it was and does not replace the failure that the caller reports. The result is
 * the number of refused entries that are now in the rejected file.
 */
const settleProgress = (
	state: TasksState,
	queuePath: string,
	replay: {
		readonly replayed: ReadonlyArray<QueuedMutation>;
		readonly rejected: ReadonlyArray<RejectedMutation>;
		readonly aliases: IdAliases;
	},
): number => {
	if (replay.replayed.length === 0 && replay.rejected.length === 0) return 0;
	const settled = Result.try(() =>
		commitReplay(
			state,
			queuePath,
			undefined,
			state.read().revision,
			replay.replayed,
			replay.rejected,
			replay.aliases,
		),
	);
	return Result.isSuccess(settled) ? replay.rejected.length : 0;
};

export const syncTasks = async (input: {
	readonly tasksFile: string;
	readonly config: TasksSyncConfig;
	readonly queuePath?: string;
	readonly transport?: TasksTransport;
	readonly token?: string;
}): Promise<{
	readonly ok: true;
	readonly revision: number;
	readonly replayed: number;
	readonly remaining: number;
	readonly pulled: number;
	/** Queued mutations that the service refused for good in this run. They are in the rejected file. */
	readonly rejected: number;
	/** Present when queued mutations wait for a newer service. They are still in the queue. */
	readonly heldBack?: TasksHeldBack;
	/** Present when a damaged rejected file was moved to this path and a new file was started. */
	readonly rejectedQuarantined?: string;
	/** Present when the cache held changes that were never queued: the path of the copy made before the install. */
	readonly safetyCopy?: string;
}> => {
	const transport = input.transport ?? fetchTransport;
	const token = input.token ?? readSyncToken(input.config.tokenFile);
	const queuePath = input.queuePath ?? defaultQueuePath(input.tasksFile);
	const state = new TasksState(input.tasksFile);
	const queued = readQueueForReplay(state, queuePath);
	const missing = await missingCapabilities(transport, input.config, token, queued);
	const { sendable, heldBack } = splitHeldBack(queued, missing);
	const remote = await getStore(transport, input.config, token);
	const replay = await replayQueue(transport, input.config, token, sendable, remote, input.tasksFile, queuePath);
	if (replay.stopped !== undefined) {
		settleProgress(state, queuePath, replay);
		throw replay.stopped.error;
	}
	// The service has answered the replayed entries. When the pull or the install of its snapshot fails,
	// they still leave the queue: the next sync must not send a confirmed change a second time.
	const settleAndThrow = (error: unknown): never => {
		settleProgress(state, queuePath, replay);
		throw error;
	};
	const revisionBeforePull = state.read().revision;
	const latest = await getStore(transport, input.config, token).catch(settleAndThrow);
	const committed = Result.try(() =>
		commitReplay(
			state,
			queuePath,
			{ version: 1, revision: latest.revision, items: latest.items },
			revisionBeforePull,
			replay.replayed,
			replay.rejected,
			replay.aliases,
		),
	).pipe(Result.getOrElse(settleAndThrow));
	const remaining = readQueue(queuePath).items.length;
	return {
		ok: true,
		revision: state.read().revision,
		replayed: replay.replayed.length,
		remaining,
		pulled: latest.items.length,
		rejected: replay.rejected.length,
		...(heldBack === undefined ? {} : { heldBack }),
		...(committed.quarantined === undefined ? {} : { rejectedQuarantined: committed.quarantined }),
		...(committed.safetyCopy === undefined ? {} : { safetyCopy: committed.safetyCopy }),
	};
};

export const applyMutation = async (input: {
	readonly tasksFile: string;
	readonly config?: TasksSyncConfig;
	readonly queuePath?: string;
	readonly transport?: TasksTransport;
	readonly mutation: QueuedMutation;
	readonly applyLocal: (state: TasksState) => unknown;
	readonly mutationForQueue?: (result: unknown) => QueuedMutation;
}): Promise<{
	/** `remote`: saved on the service. `queued`: applied to the cache and queued. `local`: no sync is set up. */
	readonly mode: "remote" | "queued" | "local";
	readonly revision: number;
	readonly result: unknown;
	/** Queued mutations that the service refused for good while this call replayed the queue. */
	readonly rejected: number;
	/** Present when this mutation was queued behind mutations that wait for a newer service. */
	readonly heldBack?: TasksHeldBack;
	/** Present when a damaged rejected file was moved to this path and a new file was started. */
	readonly rejectedQuarantined?: string;
	/** Present when the cache held changes that were never queued: the path of the copy made before the install. */
	readonly safetyCopy?: string;
	/** Present when the service saved the mutation and the pull after it failed: the cache does not show it yet. */
	readonly cacheStale?: true;
}> => {
	const state = new TasksState(input.tasksFile);
	if (input.config === undefined) {
		const result = input.applyLocal(state);
		return { mode: "local", revision: state.read().revision, result, rejected: 0 };
	}
	const transport = input.transport ?? fetchTransport;
	const queuePath = input.queuePath ?? defaultQueuePath(input.tasksFile);
	// True when the service has confirmed this mutation. A later failure must then never queue it: the
	// replay would send it a second time, over a newer change of another client.
	let confirmed = false;
	/** The queued mutations that this call moved to the rejected file before it failed. */
	let settledRejected = 0;
	const attempted = await Effect.runPromise(
		Effect.tryPromise({
			try: async () => {
				const token = readSyncToken(input.config!.tokenFile);
				const queue = { items: readQueueForReplay(state, queuePath) };
				const missing = await missingCapabilities(transport, input.config!, token, [
					...queue.items,
					input.mutation,
				]);
				// An old service refuses this mutation here, before anything is sent or written.
				const own = capabilityOf(input.mutation);
				if (own !== undefined && missing.includes(own)) throw new TaskServiceTooOld([own]);
				// A queued mutation waits for a newer service. This one must stay behind it, so it is queued too.
				const { heldBack } = splitHeldBack(queue.items, missing);
				if (heldBack !== undefined) return { heldBack };
				const remote = await getStore(transport, input.config!, token);
				// Replay any queued work first so this mutation lands on a consistent primary.
				const replay = await replayQueue(
					transport,
					input.config!,
					token,
					queue.items,
					remote,
					input.tasksFile,
					queuePath,
				);
				// The queued work that the service answered is settled also when this mutation then fails.
				const fail = (error: unknown): never => {
					settledRejected = settleProgress(state, queuePath, replay);
					throw error;
				};
				if (replay.stopped !== undefined) fail(replay.stopped.error);
				const applied = await replayOne(
					transport,
					input.config!,
					token,
					withAliases(input.mutation, replay.aliases),
					replay.revision,
				).catch(fail);
				confirmed = true;
				const revisionBeforePull = state.read().revision;
				// The pull only refreshes the cache. When the service is not reachable for it, it is tried once
				// more, and nothing is sent again. A refusal of the pull is reported to the caller, as before.
				const pull = () =>
					getStore(transport, input.config!, token).then(
						(store): TasksStore => ({ version: 1, revision: store.revision, items: store.items }),
						(error: unknown) => {
							if (error instanceof TaskRefused) throw error;
							return undefined;
						},
					);
				// A refused pull, or a snapshot that cannot be installed, still settles the replayed entries.
				const latest = await pull()
					.then((store) => store ?? pull())
					.catch(fail);
				// Without a snapshot the replayed entries still leave the queue, so that the next sync does not
				// send them after this mutation.
				const committed = Result.try(() =>
					commitReplay(
						state,
						queuePath,
						latest,
						revisionBeforePull,
						replay.replayed,
						replay.rejected,
						replay.aliases,
						input.mutation,
					),
				).pipe(Result.getOrElse(fail));
				return {
					revision: applied.revision,
					result: applied.body,
					rejected: replay.rejected.length,
					committed,
					cacheStale: latest === undefined,
				};
			},
			catch: (error) => error,
		}).pipe(Effect.result),
	);
	if (Result.isSuccess(attempted) && !("heldBack" in attempted.success))
		return {
			mode: "remote" as const,
			revision: attempted.success.revision,
			result: attempted.success.result,
			rejected: attempted.success.rejected,
			...(attempted.success.committed.quarantined === undefined
				? {}
				: { rejectedQuarantined: attempted.success.committed.quarantined }),
			...(attempted.success.committed.safetyCopy === undefined
				? {}
				: { safetyCopy: attempted.success.committed.safetyCopy }),
			...(attempted.success.cacheStale ? { cacheStale: true as const } : {}),
		};
	if (Result.isFailure(attempted) && (confirmed || attempted.failure instanceof TaskRefused)) throw attempted.failure;
	// Not reachable, or held back: apply to the cache and queue, in one locked step.
	const result = applyQueuedLocally(state, () => {
		const applied = input.applyLocal(state);
		enqueueMutation(queuePath, input.mutationForQueue?.(applied) ?? input.mutation, state);
		return applied;
	});
	const heldBack =
		Result.isSuccess(attempted) && "heldBack" in attempted.success ? attempted.success.heldBack : undefined;
	return {
		mode: "queued" as const,
		revision: state.read().revision,
		result,
		rejected: settledRejected,
		...(heldBack === undefined ? {} : { heldBack: { count: heldBack.count + 1, missing: heldBack.missing } }),
	};
};

export const writeSyncConfig = (path: string, config: TasksSyncConfig): void => {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(
		path,
		`${JSON.stringify({ endpoint: config.endpoint, tokenFile: config.tokenFile, showSyncFailure: config.showSyncFailure, ownerNames: config.ownerNames }, null, 2)}\n`,
		{
			mode: 0o600,
			flag: "w",
		},
	);
	chmodSync(path, 0o600);
};

export const defaultTasksFileFromHome = (homeRoot?: string): string => defaultTasksFile(homeRoot ?? homedir());
