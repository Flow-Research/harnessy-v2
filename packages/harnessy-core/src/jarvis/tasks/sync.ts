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
import { applyMeetingFollowupBatch, type MeetingFollowupBatch } from "./meeting-followups.ts";
import {
	defaultTasksFile,
	type FollowupInput,
	parseTasksStore,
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
}

export type QueuedMutation =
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
			/** Follow-ups from one meeting note's action items. */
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

/** A queued mutation that the service refused for good, kept for the user to read. */
export interface RejectedMutation {
	readonly mutation: QueuedMutation;
	readonly code: string;
	readonly message: string;
	/** When the refusal was recorded (ISO time, UTC). */
	readonly at: string;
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
	return typeof value.showSyncFailure === "boolean"
		? { endpoint, tokenFile, showSyncFailure: value.showSyncFailure }
		: { endpoint, tokenFile };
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
	});
};

/**
 * Sync settings for jobs that run for `homeRoot`: `HARNESSY_TASKS_*` first, then
 * `<homeRoot>/.config/harnessy/tasks-sync.json`. Undefined when sync is not set up.
 */
export const homeTasksSyncConfig = (homeRoot: string, env: NodeJS.ProcessEnv = process.env) =>
	resolveSyncConfig({
		env,
		configFile: env.HARNESSY_TASKS_SYNC_CONFIG?.trim() || join(homeRoot, ".config", "harnessy", "tasks-sync.json"),
	});

export const readSyncToken = (tokenFile: string): string => {
	const token = readFileSync(tokenFile, "utf8").trim();
	if (token.length === 0) throw new TaskRefused("missing_token");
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

const atomicWrite = (file: string, value: unknown): void => {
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
	return { version: 1, items: value.items as RejectedMutation[] };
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
		writeQueue(path, { version: 1, items: [...queue.items, mutation] });
	});
};

const mutationKey = (mutation: QueuedMutation): string => JSON.stringify(mutation);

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

/** The sha256 of the cache file as the last sync wrote it, or undefined when that is not known. */
const lastInstalledSha = (file: string): string | undefined => {
	const value = Result.try((): unknown => JSON.parse(readFileSync(`${file}.last-install.json`, "utf8")));
	return Result.isSuccess(value) && isRecord(value.success) && typeof value.success.sha256 === "string"
		? value.success.sha256
		: undefined;
};

/**
 * Before a snapshot replaces the cache, keep a copy of a cache that holds
 * changes the queue does not know about. Such changes exist when the cache is
 * not the file that the last sync wrote and is not equal to the snapshot. If
 * the copy cannot be written, the cache is not replaced.
 */
const copyUnqueuedChanges = (state: TasksState, snapshot: TasksStore): void => {
	if (!existsSync(state.file)) return;
	const current = state.read();
	if (current.items.length === 0 || sha256File(state.file) === lastInstalledSha(state.file)) return;
	const incoming = parseTasksStore(JSON.parse(JSON.stringify(snapshot)));
	// An invalid snapshot is refused by the install, so the cache stays.
	if (incoming === undefined || JSON.stringify(incoming) === JSON.stringify(current)) return;
	const stamp = new Date().toISOString().replaceAll(/[-:.]/gu, "");
	const prefix = `${state.file}.pre-sync-`;
	const copy = (target: string) =>
		Result.try(() => {
			copyFileSync(state.file, target, constants.COPYFILE_EXCL);
			chmodSync(target, 0o600);
		});
	// Two copies in the same millisecond get different names.
	if (Result.isFailure(copy(`${prefix}${stamp}`)) && Result.isFailure(copy(`${prefix}${stamp}-${randomUUID()}`)))
		throw new TaskRefused("pre_sync_copy_failed");
	const name = basename(prefix);
	const copies = readdirSync(dirname(state.file))
		.filter((entry) => entry.startsWith(name))
		.sort()
		.reverse();
	for (const old of copies.slice(PRE_SYNC_COPIES_MAX)) Result.try(() => unlinkSync(join(dirname(state.file), old)));
};

const commitReplay = (
	state: TasksState,
	queuePath: string,
	snapshot: TasksStore,
	revisionBeforePull: number,
	replayed: ReadonlyArray<QueuedMutation>,
	rejected: ReadonlyArray<RejectedMutation> = [],
): void => {
	state.runExclusive(() => {
		const replayedKeys = new Set([...replayed, ...rejected.map((entry) => entry.mutation)].map(mutationKey));
		const pending = readQueue(queuePath).items;
		const localRevision = state.read().revision;
		// A concurrent online edit can commit locally while the older GET response is in flight.
		if (!pending.length && localRevision !== revisionBeforePull && localRevision > snapshot.revision) return;
		const remaining = pending.filter((item) => !replayedKeys.has(mutationKey(item)));
		// Read the rejected file first: if it is damaged, stop before the cache or the queue changes.
		const rejectedPath = defaultRejectedPath(state.file);
		const known = rejected.length > 0 ? readRejected(rejectedPath).items : [];
		const knownKeys = new Set(known.map((entry) => mutationKey(entry.mutation)));
		const fresh = rejected.filter((entry) => !knownKeys.has(mutationKey(entry.mutation)));
		// With an empty queue, a cache that differs from the last install holds changes that were never queued.
		if (pending.length === 0) copyUnqueuedChanges(state, snapshot);
		state.installSnapshot(snapshot);
		// If this record cannot be written, the next sync makes a copy that it did not need. It loses nothing.
		Result.try(() => atomicWrite(`${state.file}.last-install.json`, { sha256: sha256File(state.file) }));
		for (const mutation of remaining) applyQueuedMutation(state, mutation);
		// The refused mutations are recorded before they leave the queue.
		if (fresh.length > 0) atomicWrite(rejectedPath, { version: 1, items: [...known, ...fresh] });
		writeQueue(queuePath, { version: 1, items: remaining });
		// Diagnostic metadata must never turn a committed sync into a failed mutation.
		if (remaining.length === 0)
			Result.try(() => atomicWrite(`${state.file}.last-sync.json`, new Date().toISOString()));
	});
};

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
		// A proxy error page is not JSON. It must not look like a refusal from the service.
		const unparsed = !isRecord(parsed);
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
const capabilityOf = (mutation: QueuedMutation): string | undefined =>
	mutation.op === "edit" || mutation.op === "promote" ? mutation.op : undefined;

/**
 * Before a mutation that needs a capability is sent, read the health route once
 * and refuse `service_too_old` when the service does not list the capability.
 * A service older than API 2 lists none. Older mutations skip the check.
 */
const requireCapabilities = async (
	transport: TasksTransport,
	config: TasksSyncConfig,
	token: string,
	mutations: ReadonlyArray<QueuedMutation>,
): Promise<void> => {
	const needed = [...new Set(mutations.flatMap((mutation) => capabilityOf(mutation) ?? []))];
	if (needed.length === 0) return;
	const response = await transport.request({ method: "GET", path: "/v1/health", token, endpoint: config.endpoint });
	// No health answer means that the service is not reachable through this endpoint now.
	if (response.status !== 200 || !response.body.ok || response.body.unparsed === true)
		throw new Error("tasks_health_unavailable");
	const offered = new Set(response.body.capabilities ?? []);
	const missing = needed.filter((capability) => !offered.has(capability));
	if (missing.length > 0) throw new TaskServiceTooOld(missing);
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
 * A refusal is permanent when the service itself answered with a client error
 * that a retry cannot change. 401, a stale revision (409), a busy store (423),
 * a server error and an answer that is not from the service are not permanent.
 */
const isPermanentRefusal = (response: { readonly status: number; readonly body: TasksRemoteResult }): boolean =>
	response.status >= 400 &&
	response.status < 500 &&
	![401, 408, 409, 423, 429].includes(response.status) &&
	response.body.unparsed !== true &&
	response.body.error !== undefined &&
	response.body.error !== "stale_revision";

const replayOne = async (
	transport: TasksTransport,
	config: TasksSyncConfig,
	token: string,
	mutation: QueuedMutation,
	revision: number,
): Promise<{ readonly status: number; readonly revision: number; readonly body: TasksRemoteResult }> => {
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
	if (response.body.ok && response.body.revision !== undefined)
		return { status: response.status, revision: response.body.revision, body: response.body };
	if (response.status === 409 || response.body.error === "stale_revision") {
		const latest = await getStore(transport, config, token);
		const retry = await transport.request({
			method: request.method,
			path: request.path,
			body: request.body,
			revision: latest.revision,
			token,
			endpoint: config.endpoint,
		});
		if (retry.status === 401) throw new TaskRefused("unauthorized");
		if (retry.body.ok && retry.body.revision !== undefined)
			return { status: retry.status, revision: retry.body.revision, body: retry.body };
		throw new RemoteRefusal(retry.body.error ?? "sync_conflict", isPermanentRefusal(retry));
	}
	throw new RemoteRefusal(response.body.error ?? "sync_failed", isPermanentRefusal(response));
};

/**
 * Replay queued mutations in order. A mutation that the service refuses for
 * good is set aside with its error and the replay continues. Any other failure
 * (network, 401, a conflict that a retry did not solve, a server error) stops
 * the replay and leaves the queue as it is.
 */
const replayQueue = async (
	transport: TasksTransport,
	config: TasksSyncConfig,
	token: string,
	mutations: ReadonlyArray<QueuedMutation>,
	startRevision: number,
): Promise<{
	readonly revision: number;
	readonly replayed: QueuedMutation[];
	readonly rejected: RejectedMutation[];
}> => {
	let revision = startRevision;
	const replayed: QueuedMutation[] = [];
	const rejected: RejectedMutation[] = [];
	for (const mutation of mutations) {
		const outcome = await replayOne(transport, config, token, mutation, revision).then(
			(result) => ({ revision: result.revision }),
			(error: unknown) => ({ error }),
		);
		if ("revision" in outcome) {
			revision = outcome.revision;
			replayed.push(mutation);
			continue;
		}
		const error = outcome.error;
		if (!(error instanceof RemoteRefusal) || !error.permanent) throw error;
		rejected.push({
			mutation,
			code: error.code,
			message: `The task service refused the queued "${mutation.op}" change with "${error.code}". The change was not saved on the service.`,
			at: new Date().toISOString(),
		});
	}
	return { revision, replayed, rejected };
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
}> => {
	const transport = input.transport ?? fetchTransport;
	const token = input.token ?? readSyncToken(input.config.tokenFile);
	const queuePath = input.queuePath ?? defaultQueuePath(input.tasksFile);
	const state = new TasksState(input.tasksFile);
	const queue = readQueue(queuePath);
	await requireCapabilities(transport, input.config, token, queue.items);
	const remote = await getStore(transport, input.config, token);
	const replay = await replayQueue(transport, input.config, token, queue.items, remote.revision);
	const revisionBeforePull = state.read().revision;
	const latest = await getStore(transport, input.config, token);
	commitReplay(
		state,
		queuePath,
		{ version: 1, revision: latest.revision, items: latest.items },
		revisionBeforePull,
		replay.replayed,
		replay.rejected,
	);
	const remaining = readQueue(queuePath).items.length;
	return {
		ok: true,
		revision: state.read().revision,
		replayed: replay.replayed.length,
		remaining,
		pulled: latest.items.length,
		rejected: replay.rejected.length,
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
}): Promise<{ readonly mode: "remote" | "queued"; readonly revision: number; readonly result: unknown }> => {
	const state = new TasksState(input.tasksFile);
	if (input.config === undefined) {
		const result = input.applyLocal(state);
		return { mode: "remote", revision: state.read().revision, result };
	}
	const transport = input.transport ?? fetchTransport;
	const queuePath = input.queuePath ?? defaultQueuePath(input.tasksFile);
	const attempted = await Effect.runPromise(
		Effect.tryPromise({
			try: async () => {
				const token = readSyncToken(input.config!.tokenFile);
				const queue = readQueue(queuePath);
				// An old service refuses here, before anything is sent or written.
				await requireCapabilities(transport, input.config!, token, [...queue.items, input.mutation]);
				const remote = await getStore(transport, input.config!, token);
				// Replay any queued work first so this mutation lands on a consistent primary.
				const replay = await replayQueue(transport, input.config!, token, queue.items, remote.revision);
				const applied = await replayOne(transport, input.config!, token, input.mutation, replay.revision);
				const revisionBeforePull = state.read().revision;
				const latest = await getStore(transport, input.config!, token);
				commitReplay(
					state,
					queuePath,
					{ version: 1, revision: latest.revision, items: latest.items },
					revisionBeforePull,
					[...replay.replayed, input.mutation],
					replay.rejected,
				);
				return { revision: applied.revision, result: applied.body };
			},
			catch: (error) => error,
		}).pipe(Effect.result),
	);
	if (Result.isSuccess(attempted))
		return { mode: "remote" as const, revision: attempted.success.revision, result: attempted.success.result };
	const error = attempted.failure;
	if (error instanceof TaskRefused) throw error;
	const result = input.applyLocal(state);
	enqueueMutation(queuePath, input.mutationForQueue?.(result) ?? input.mutation, state);
	return { mode: "queued" as const, revision: state.read().revision, result };
};

export const writeSyncConfig = (path: string, config: TasksSyncConfig): void => {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	writeFileSync(
		path,
		`${JSON.stringify({ endpoint: config.endpoint, tokenFile: config.tokenFile, showSyncFailure: config.showSyncFailure }, null, 2)}\n`,
		{
			mode: 0o600,
			flag: "w",
		},
	);
	chmodSync(path, 0o600);
};

export const defaultTasksFileFromHome = (homeRoot?: string): string => defaultTasksFile(homeRoot ?? homedir());
