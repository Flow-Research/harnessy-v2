/**
 * The portal API server: `node:http` on 127.0.0.1 only.
 *
 * Data reads use the Core read model and the injected launchd probe. Explicit
 * page-authenticated POSTs can launch helpers, regenerate briefs or control shells.
 * Local browser requests omit cookies; paired remote HTTPS uses a device cookie.
 * The portal sends no CORS headers and never logs request headers, URLs or secrets. Every data
 * response is checked against its schema before it is sent or cached. With
 * `page`, it also serves the local page's static files under the same headers
 * and CSP; those files hold no secret and need no credential.
 */
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import {
	type InboxListData,
	PORTAL_SCHEMA_VERSION,
	PortalApiSchemas,
	portalResponseSchemaId,
	repairPortalTiles,
	type TaskListData,
	type TileResult,
} from "@harnessy/core/read-model";
import {
	applyMutation,
	applyQueuedLocally,
	defaultQueuePath,
	enqueueMutation,
	lagosCalendarDate,
	parsePromote,
	parseTaskEdit,
	promoteTask,
	type QueuedMutation,
	savePortalPriority,
	syncTasks,
	TASK_ID,
	TASKS_MAX,
	TaskRefused,
	type TasksHeldBack,
	type TasksState,
	type TasksSyncConfig,
	type TasksTransport,
	taskFingerprint,
} from "@harnessy/core/tasks";

import { bearerSecret, PortalSessions } from "./auth.ts";
import type { createBriefGeneration } from "./brief-generation.ts";
import { BrowserSignIn } from "./browser-signin.ts";
import type { DeviceAccess } from "./device-access.ts";
import type { PortalHandoffService } from "./handoff.ts";
import { type InboxSelection, inboxRevision } from "./inbox-revision.ts";
import type { InboxState } from "./inbox-state.ts";
import { isFileEntry, LINKS_MAX, LinkRefused, type LinksState } from "./links-state.ts";
import { buildPortalOpenApi } from "./openapi.ts";
import type { PortalPageAssets } from "./page-assets.ts";
import { matchPortalRoute, PORTAL_ROUTES, type PortalRoute, type PortalRouteParams } from "./routes.ts";
import type { PortalSources } from "./sources.ts";
import type { TasksSyncStatus } from "./tasks-sync-status.ts";
import { TerminalError } from "./terminal.ts";
import type { TerminalBackend } from "./terminal-contract.ts";

export const PORTAL_HOST = "127.0.0.1";
export const PORTAL_DEFAULT_PORT = 8790;
export const PORTAL_CACHE_TTL_MS = 5_000;
export const PORTAL_MAX_BODY_BYTES = 1024;
export const PORTAL_MAX_URL_BYTES = 2048;
export const PORTAL_MAX_CONNECTIONS = 32;
export const PORTAL_CSP =
	// xterm uses generated style elements and inline dimensions; scripts remain self-only.
	"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; " +
	"base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const SECURITY_HEADERS = {
	"Cache-Control": "no-store",
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "no-referrer",
	"X-Frame-Options": "DENY",
	"Cross-Origin-Resource-Policy": "same-origin",
	"Content-Security-Policy": PORTAL_CSP,
} as const;

/** A log entry. Only fixed codes and route-table paths; never a header, URL, body or secret. */
export type PortalLogEntry =
	| { readonly kind: "ready"; readonly port: number }
	| { readonly kind: "error"; readonly code: string; readonly route: string }
	| { readonly kind: "shutdown" };

export interface PortalServerOptions {
	readonly inboxState?: InboxState;
	/** The owner's saved links; page-token actions only. */
	readonly links?: LinksState;
	/** The owner's local task store; page-token actions only. */
	readonly tasks?: TasksState;
	/**
	 * The hosted task store, read for each task action. With it, each change is sent to the hosted
	 * store before it is acknowledged, or queued when that store cannot be reached. Without it,
	 * changes stay in the local store and priority edits are refused.
	 */
	readonly tasksSync?: () => TasksSyncConfig | undefined;
	/** The transport to the hosted task store. Tests count or change its requests; the default uses `fetch`. */
	readonly tasksTransport?: TasksTransport;
	/** Where the last failed task write or sync is recorded for the Tasks page. */
	readonly tasksSyncStatus?: TasksSyncStatus;
	readonly installToken: string;
	readonly sources: PortalSources;
	readonly version: string;
	/** 0 picks an ephemeral port. */
	readonly port: number;
	readonly clock?: () => number;
	readonly cacheTtlMs?: number;
	readonly log?: (entry: PortalLogEntry) => void;
	/** The app's static files, pinned by its asset manifest. Without them only the API is served. */
	readonly page?: PortalPageAssets;
	/** Fixed local sign-in helpers. No publication, review decision or arbitrary command is accepted. */
	readonly openService?: (
		service: PortalHandoffService,
		portalOrigin: string,
	) => Promise<void> | Promise<string | undefined>;
	/**
	 * Open a saved file link's local path with the system opener, or with `reveal` only show
	 * it in the file manager. Only paths from `links` are passed.
	 */
	readonly openFile?: (path: string, reveal: boolean) => Promise<void>;
	readonly terminal?: TerminalBackend;
	readonly devices?: DeviceAccess;
	readonly remote?: boolean;
	readonly briefGeneration?: ReturnType<typeof createBriefGeneration>;
	readonly closeWeeklyDraft?: (runHash: string, reason: string) => void;
	readonly inspectWeeklyRun?: (runHash: string) => unknown;
}

export interface PortalServer {
	readonly port: number;
	readonly origin: string;
	readonly close: () => Promise<void>;
}

class RequestRefused extends Error {
	readonly status: number;
	readonly code: string;
	/** A fixed sentence for the person at the page. Never text from a request. */
	readonly detail: string | undefined;

	constructor(status: number, code: string, detail?: string) {
		super(code);
		this.status = status;
		this.code = code;
		this.detail = detail;
	}
}

/** Refusals that leave the local and hosted stores in different states, or that a sync can solve. */
const TASK_CONFLICT_CODES: ReadonlySet<string> = new Set([
	"stale_revision",
	"sync_conflict",
	"sync_task_first",
	"sync_pending_edits_first",
	"priority_saved_remotely_sync_required",
	"service_too_old",
	"sync_unauthorized",
	"sync_unconfigured",
]);
/** Refusals where the task service or the sync files failed; the request itself was valid. */
const TASK_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
	"sync_failed",
	"failed",
	"missing_token",
	"invalid_sync_config",
	"invalid_queue",
	"invalid_rejected",
	"pre_sync_copy_failed",
	"unreadable",
	"unwritable",
]);
const TASK_REFUSAL_DETAIL: Readonly<Record<string, string>> = {
	sync_unauthorized: "The task service refused the sync token. Nothing was changed.",
	sync_unconfigured: "Task sync is not set up, so there is nothing to sync.",
	sync_unreachable: "The task service could not be reached. Queued changes are kept.",
};

const readBody = (request: IncomingMessage, limit = PORTAL_MAX_BODY_BYTES): Promise<Buffer> =>
	new Promise((resolveBody, rejectBody) => {
		const declared = Number(request.headers["content-length"] ?? "0");
		if (!Number.isFinite(declared) || declared > limit) {
			rejectBody(new RequestRefused(413, "body_too_large"));
			return;
		}
		const chunks: Buffer[] = [];
		let size = 0;
		request.on("data", (chunk: Buffer) => {
			size += chunk.byteLength;
			if (size > limit) {
				rejectBody(new RequestRefused(413, "body_too_large"));
				request.pause();
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => resolveBody(Buffer.concat(chunks)));
		request.on("error", () => rejectBody(new RequestRefused(400, "body_unreadable")));
	});

/** The one string field of a `{ "<name>": "..." }` JSON body. */
const parseField = (body: Buffer, name: "code" | "nonce"): string | undefined => {
	try {
		const value = JSON.parse(body.toString("utf8")) as unknown;
		if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
		const field = (value as Record<string, unknown>)[name];
		return Object.keys(value).length === 1 && typeof field === "string" ? field : undefined;
	} catch {
		return undefined;
	}
};

/** A saved link or folder ID as a request may name it; the links store decides whether it exists. */
const isLinkId = (value: unknown): value is string => typeof value === "string" && value.length <= 64;
/** A folder ID, or `null` for the top level. */
const isLinkParent = (value: unknown): value is string | null => value === null || isLinkId(value);

/** Start the portal API on 127.0.0.1. Resolves once the port is bound. */
export const startPortalServer = async (options: PortalServerOptions): Promise<PortalServer> => {
	const clock = options.clock ?? Date.now;
	const ttl = options.cacheTtlMs ?? PORTAL_CACHE_TTL_MS;
	const log = options.log ?? (() => undefined);
	const sessions = new PortalSessions(options.installToken, clock);
	const browserSignIn = new BrowserSignIn(clock);
	const openApi = buildPortalOpenApi(PORTAL_ROUTES, options.version);
	const cache = new Map<string, { readonly expiresAt: number; readonly stamp: string; readonly value: unknown }>();
	/**
	 * What a cached tasks response depends on apart from its age: the Lagos day, because the focus
	 * groups change at midnight, and the store file, because another process (the command line or a
	 * capture) can write it. A response with another stamp is read again.
	 */
	const tasksStamp = (now: number): string => {
		const day = lagosCalendarDate(new Date(now));
		if (options.tasks === undefined) return day;
		try {
			const file = statSync(options.tasks.file);
			return `${day}:${file.mtimeMs}:${file.size}`;
		} catch {
			return `${day}:absent`;
		}
	};
	/** Requests for the same path while its sources are read share one read. */
	const inFlight = new Map<string, Promise<unknown>>();
	/** Derived task rows that this process stored, by their derived id. */
	const promoted = new Map<string, string>();
	/**
	 * Task writes and syncs run one after another. Two at the same time would each replay the queue
	 * and one would get a stale revision. A failure of one does not stop the next.
	 */
	let lastTaskWork: Promise<unknown> = Promise.resolve();
	const afterTaskWork = <A>(run: () => Promise<A>): Promise<A> => {
		const next = lastTaskWork.then(run, run);
		lastTaskWork = next.catch(() => undefined);
		return next;
	};
	let host = "";
	let origin = "";
	let opening = false;

	const respond = (
		response: ServerResponse,
		status: number,
		body: unknown,
		extra: Readonly<Record<string, string>> = {},
	) => {
		const bytes = Buffer.from(JSON.stringify(body));
		response.writeHead(status, {
			...SECURITY_HEADERS,
			"Content-Type": "application/json; charset=utf-8",
			"Content-Length": String(bytes.byteLength),
			...extra,
		});
		response.end(bytes);
	};

	/**
	 * A data response, cached for `ttl` ms under its request path. Only a value that
	 * passed its schema is cached.
	 */
	const dataValue = async (
		route: PortalRoute,
		data: NonNullable<PortalRoute["data"]>,
		path: string,
		params: PortalRouteParams,
	): Promise<unknown> => {
		const cached = cache.get(path);
		const now = clock();
		const stamp = data.source === "tasks" ? tasksStamp(now) : "";
		if (cached !== undefined && cached.expiresAt > now && cached.stamp === stamp) return cached.value;
		const running = inFlight.get(path);
		if (running !== undefined) return running;
		const read = readData(route, data, path, params, now, stamp).finally(() => inFlight.delete(path));
		inFlight.set(path, read);
		return read;
	};

	const readData = async (
		route: PortalRoute,
		data: NonNullable<PortalRoute["data"]>,
		path: string,
		params: PortalRouteParams,
		now: number,
		stamp: string,
	): Promise<unknown> => {
		let tiles = await options.sources[data.source](params);
		if (data.source === "inbox" && options.inboxState) {
			const validated = repairPortalTiles(PortalApiSchemas.Inbox, {
				schema: portalResponseSchemaId("inbox"),
				generatedAt: new Date(now).toISOString(),
				tiles,
			});
			if (!validated) throw new RequestRefused(500, "response_invalid");
			const source = (validated.value as { tiles: { inbox: TileResult<InboxListData> } }).tiles;
			tiles = source;
			if (source.inbox.state === "ok" && source.inbox.data) {
				const archived = options.inboxState.read();
				const items = source.inbox.data.items.filter(
					(item) => (archived.get(item.key) === inboxRevision(item)) === (path === "/v1/inbox/archived"),
				);
				tiles = {
					...source,
					inbox: {
						...source.inbox,
						data: {
							...source.inbox.data,
							items,
							counts: {
								action_required: items.filter((item) => item.severity === "action_required").length,
								attention: items.filter((item) => item.severity === "attention").length,
								info: items.filter((item) => item.severity === "info").length,
							},
						},
					},
				};
			}
		}
		// A tile that fails its own schema becomes an `error` tile; only a broken envelope is a 500.
		const checked = repairPortalTiles(PortalApiSchemas[route.schema!], {
			schema: portalResponseSchemaId(data.name),
			generatedAt: new Date(now).toISOString(),
			tiles,
		});
		if (checked === undefined) {
			log({ kind: "error", code: "response_invalid", route: route.path });
			throw new RequestRefused(500, "response_invalid");
		}
		if (checked.replaced.length > 0) log({ kind: "error", code: "tile_invalid", route: route.path });
		// Parameter routes can have many paths; keep the cache bounded.
		if (cache.size >= 64) cache.clear();
		cache.set(path, { expiresAt: now + ttl, stamp, value: checked.value });
		return checked.value;
	};

	const requireJson = (request: IncomingMessage) => {
		if (!/^application\/json(?:;|$)/u.test(request.headers["content-type"] ?? ""))
			throw new RequestRefused(415, "unsupported_media_type");
	};

	/** Check the route's credential and build its response value. */
	const authorize = async (
		route: PortalRoute,
		request: IncomingMessage,
		body: Buffer,
		path: string,
		params: PortalRouteParams,
	): Promise<unknown> => {
		const authorization = request.headers.authorization;
		const installProof = () => sessions.isInstallProof(authorization, origin, route.method, path);
		switch (route.auth) {
			case "inbox-action": {
				if (!sessions.isPageToken(bearerSecret(authorization))) throw new RequestRefused(401, "unauthorized");
				if (request.headers.origin !== origin) throw new RequestRefused(403, "origin_required");
				requireJson(request);
				let value: unknown;
				try {
					value = JSON.parse(body.toString("utf8"));
				} catch {
					throw new RequestRefused(400, "invalid_body");
				}
				if (!value || typeof value !== "object" || Array.isArray(value))
					throw new RequestRefused(400, "invalid_body");
				const fields = value as Record<string, unknown>;
				if (
					Object.keys(fields).length !== 2 ||
					!["archive", "restore"].includes(String(fields.action)) ||
					!Array.isArray(fields.items) ||
					fields.items.length < 1 ||
					fields.items.length > 100 ||
					fields.items.some(
						(item) =>
							!item ||
							typeof item !== "object" ||
							Object.keys(item).length !== 2 ||
							typeof item.key !== "string" ||
							item.key.length > 500 ||
							typeof item.revision !== "string" ||
							item.revision.length > 16000,
					)
				)
					throw new RequestRefused(400, "invalid_body");
				if (!options.inboxState) throw new RequestRefused(503, "inbox_state_unavailable");
				const source = (await options.sources.inbox({})) as { inbox: TileResult<InboxListData> };
				if (source.inbox.state !== "ok" || !source.inbox.data) throw new RequestRefused(503, "inbox_unavailable");
				try {
					options.inboxState.update(
						fields.action as "archive" | "restore",
						fields.items as InboxSelection[],
						source.inbox.data.items,
					);
				} catch {
					throw new RequestRefused(409, "inbox_change_failed");
				}
				// Drain reads started before this write before invalidating their cache.
				await Promise.allSettled(inFlight.values());
				cache.clear();
				return { ok: true };
			}
			case "links": {
				if (!sessions.isPageToken(bearerSecret(authorization))) throw new RequestRefused(401, "unauthorized");
				if (!options.links) throw new RequestRefused(503, "links_unavailable");
				if (route.method === "GET") {
					try {
						return options.links.read();
					} catch {
						throw new RequestRefused(503, "links_unreadable");
					}
				}
				if (request.headers.origin !== origin) throw new RequestRefused(403, "origin_required");
				requireJson(request);
				let value: unknown;
				try {
					value = JSON.parse(body.toString("utf8"));
				} catch {
					throw new RequestRefused(400, "invalid_body");
				}
				if (!value || typeof value !== "object" || Array.isArray(value))
					throw new RequestRefused(400, "invalid_body");
				const fields = value as Record<string, unknown>;
				const keys = Object.keys(fields).sort().join(",");
				const links = options.links;
				try {
					if (
						fields.action === "add" &&
						(keys === "action,title,url" ||
							(keys === "action,parentId,title,url" && isLinkParent(fields.parentId))) &&
						typeof fields.title === "string" &&
						typeof fields.url === "string"
					) {
						// A remote device may not plant a file for the computer that runs the portal to open.
						if (options.remote && isFileEntry(fields.url)) throw new RequestRefused(403, "local_only");
						return { link: links.add(fields.title, fields.url, (fields.parentId as string | null) ?? null) };
					}
					if (
						fields.action === "addFolder" &&
						keys === "action,name,parentId" &&
						typeof fields.name === "string" &&
						isLinkParent(fields.parentId)
					)
						return { folder: links.addFolder(fields.name, fields.parentId) };
					if (
						fields.action === "rename" &&
						keys === "action,id,name" &&
						isLinkId(fields.id) &&
						typeof fields.name === "string"
					) {
						links.rename(fields.id, fields.name);
						return { ok: true };
					}
					if (
						fields.action === "move" &&
						keys === "action,id,index,parentId" &&
						isLinkId(fields.id) &&
						isLinkParent(fields.parentId) &&
						Number.isInteger(fields.index) &&
						(fields.index as number) >= 0 &&
						(fields.index as number) <= LINKS_MAX
					) {
						links.move(fields.id, fields.parentId, fields.index as number);
						return { ok: true };
					}
					if (fields.action === "remove" && keys === "action,id" && isLinkId(fields.id)) {
						links.remove(fields.id);
						return { ok: true };
					}
					if (fields.action === "open" && keys === "action,id" && isLinkId(fields.id)) {
						// The file opens on the computer that runs the portal, so a remote page may not ask.
						if (options.remote) throw new RequestRefused(403, "local_only");
						if (options.openFile === undefined) throw new RequestRefused(503, "file_open_unavailable");
						// A file that could start a program is only revealed, never opened.
						const target = links.fileTarget(fields.id);
						return options.openFile(target.path, target.reveal).then(
							() => ({ opened: true, revealed: target.reveal }),
							() => {
								throw new RequestRefused(503, "file_open_failed");
							},
						);
					}
					if (
						fields.action === "reorder" &&
						keys === "action,ids,kind,parentId" &&
						(fields.kind === "links" || fields.kind === "folders") &&
						isLinkParent(fields.parentId) &&
						Array.isArray(fields.ids) &&
						fields.ids.length <= LINKS_MAX &&
						fields.ids.every(isLinkId)
					) {
						links.reorder(fields.kind, fields.parentId, fields.ids as string[]);
						return { ok: true };
					}
				} catch (error) {
					if (error instanceof RequestRefused) throw error;
					if (error instanceof LinkRefused)
						throw new RequestRefused(error.message === "file_missing" ? 404 : 400, error.message);
					throw new RequestRefused(503, "links_unwritable");
				}
				throw new RequestRefused(400, "invalid_body");
			}
			case "tasks": {
				if (!sessions.isPageToken(bearerSecret(authorization))) throw new RequestRefused(401, "unauthorized");
				if (!options.tasks) throw new RequestRefused(503, "tasks_unavailable");
				if (request.headers.origin !== origin) throw new RequestRefused(403, "origin_required");
				requireJson(request);
				let value: unknown;
				try {
					value = JSON.parse(body.toString("utf8"));
				} catch {
					throw new RequestRefused(400, "invalid_body");
				}
				if (!value || typeof value !== "object" || Array.isArray(value))
					throw new RequestRefused(400, "invalid_body");
				const fields = value as Record<string, unknown>;
				const keys = Object.keys(fields).sort().join(",");
				const isTaskRef = (id: unknown): id is string =>
					typeof id === "string" && (TASK_ID.test(id) || /^[a-f0-9]{64}$/u.test(id));
				const optionalString = (name: string): string | undefined =>
					typeof fields[name] === "string" ? (fields[name] as string) : undefined;
				const tasks = options.tasks;
				const status = options.tasksSyncStatus;
				/** Drain reads started before this write, then drop their cached result. */
				const invalidate = async () => {
					await Promise.allSettled(inFlight.values());
					cache.clear();
				};
				/** Where a row's change goes: the store id, and whether storing the row found the service unreachable. */
				interface Target {
					readonly id: string;
					/** Set when the row was stored in this request by a queued change. */
					readonly queued?: { readonly heldBack?: TasksHeldBack };
				}
				/**
				 * Send one change to the hosted store and install its answer, or apply it locally and queue
				 * it when that store cannot be reached. Without sync settings the change is local only.
				 */
				const write = async (
					mutation: QueuedMutation,
					applyLocal: (state: TasksState) => unknown,
					target?: Target,
				) => {
					if (target?.queued !== undefined) {
						// Storing the row already found no service in this request. Do not wait for the network again.
						const item = applyQueuedLocally(tasks, () => {
							const applied = applyLocal(tasks);
							enqueueMutation(defaultQueuePath(tasks.file), mutation, tasks);
							return applied;
						});
						const held = target.queued.heldBack;
						const heldBack = held === undefined ? undefined : { count: held.count + 1, missing: held.missing };
						if (heldBack !== undefined) status?.reached(heldBack);
						return {
							mode: "queued" as const,
							revision: tasks.read().revision,
							item,
							rejected: 0,
							...(heldBack === undefined ? {} : { heldBack }),
						};
					}
					// `applyLocal` gets the store object that holds the lock, and must write through it.
					const applied = await applyMutation({
						tasksFile: tasks.file,
						config: options.tasksSync?.(),
						...(options.tasksTransport === undefined ? {} : { transport: options.tasksTransport }),
						mutation,
						applyLocal,
					});
					// A change that is queued behind a change for a newer service reached the service: it is no failure.
					if (applied.mode === "queued" && applied.heldBack === undefined)
						status?.fail("unreachable", new Date(clock()));
					else if (applied.mode !== "local") status?.reached(applied.heldBack);
					return {
						mode: applied.mode,
						revision: applied.revision,
						// The service answers `{ item }`; a local change returns the item itself.
						item: applied.mode === "remote" ? (applied.result as { item?: unknown }).item : applied.result,
						rejected: applied.rejected,
						...(applied.heldBack === undefined ? {} : { heldBack: applied.heldBack }),
						...(applied.rejectedQuarantined === undefined
							? {}
							: { rejectedQuarantined: applied.rejectedQuarantined }),
						...(applied.safetyCopy === undefined ? {} : { safetyCopy: applied.safetyCopy }),
					};
				};
				/** The store id for a row. A row derived from Markdown is stored first, with its source. */
				const resolveId = async (id: string): Promise<Target> => {
					if (TASK_ID.test(id)) return { id };
					// A second action on the same row, sent before the page read the list again, reuses the stored item.
					const known = promoted.get(id);
					if (known !== undefined && tasks.read().items.some((item) => item.id === known)) return { id: known };
					const tile = (options.sources.tasks() as { tasks: TileResult<TaskListData> }).tasks;
					if (tile.state !== "ok" || tile.data === undefined || tile.data === null)
						throw new RequestRefused(503, "tasks_unavailable");
					const task = tile.data.tasks.find((entry) => entry.id === id);
					if (task === undefined || task.source.kind === "native") throw new TaskRefused("task_missing");
					const kind = task.source.kind;
					const request = parsePromote({
						candidate: {
							id: randomUUID(),
							title: task.title,
							status: task.status,
							owner: task.owner,
							due: task.due,
							line: task.source.line,
							fingerprint: task.fingerprint ?? taskFingerprint(kind, task.title),
							displayRef: task.source.displayRef,
							kind: task.kind,
							waitingOn: task.waitingOn,
							link: task.link,
							project: task.project,
						},
						source: {
							kind,
							path: task.source.path,
							displayRef: task.source.displayRef,
							briefDate: kind === "brief" ? lagosCalendarDate(new Date(clock())) : null,
						},
					});
					// Online, the answer is the item that the service holds, which can be an older item with another id.
					const stored = await write({ op: "promote", ...request }, (state) => promoteTask(state, request).item);
					const storedId = (stored.item as { id?: unknown } | undefined)?.id;
					if (typeof storedId !== "string") throw new TaskRefused("task_missing");
					if (promoted.size >= 1000) promoted.clear();
					promoted.set(id, storedId);
					return stored.mode === "queued"
						? { id: storedId, queued: stored.heldBack === undefined ? {} : { heldBack: stored.heldBack } }
						: { id: storedId };
				};
				let syncFailure = false;
				const transport = options.tasksTransport;
				const run = async (): Promise<unknown> => {
					try {
						if (fields.action === "sync" && keys === "action") {
							const config = options.tasksSync?.();
							if (config === undefined) throw new TaskRefused("sync_unconfigured");
							syncFailure = true;
							const result = await syncTasks({
								tasksFile: tasks.file,
								config,
								...(transport === undefined ? {} : { transport }),
							}).catch((error: unknown) => {
								// A refusal keeps its code. Any other failure means that the service did not answer.
								throw error instanceof TaskRefused ? error : new TaskRefused("sync_unreachable");
							});
							status?.reached(result.heldBack);
							await invalidate();
							return {
								ok: true,
								pulled: result.pulled,
								replayed: result.replayed,
								rejected: result.rejected,
								remaining: result.remaining,
								revision: result.revision,
								heldBack: result.heldBack ?? null,
								rejectedQuarantined: result.rejectedQuarantined ?? null,
								safetyCopy: result.safetyCopy ?? null,
							};
						}
						if (fields.action === "add" || fields.action === "insert") {
							if (typeof fields.title !== "string") throw new RequestRefused(400, "invalid_body");
							const index = fields.index === undefined ? undefined : fields.index;
							if (fields.action === "insert" && index === undefined)
								throw new RequestRefused(400, "invalid_index");
							if (
								index !== undefined &&
								(!Number.isInteger(index) || (index as number) < 0 || (index as number) > TASKS_MAX)
							)
								throw new RequestRefused(400, "invalid_index");
							if (fields.priority !== undefined && !Number.isInteger(fields.priority))
								throw new RequestRefused(400, "invalid_priority");
							if (fields.kind !== undefined && fields.kind !== "task" && fields.kind !== "followup")
								throw new TaskRefused("invalid_kind");
							if (fields.id !== undefined && !(typeof fields.id === "string" && TASK_ID.test(fields.id)))
								throw new TaskRefused("invalid_id");
							const followup = fields.kind === "followup";
							// The page mints the id once for each entry, so a submission that is sent again after a
							// failure is the same item, and a replay of the queued add cannot create a second item.
							// Another caller can leave the id out. The position travels in the same change as the add.
							const added = {
								id: fields.id === undefined ? randomUUID() : (fields.id as string).toLowerCase(),
								title: fields.title,
								owner: optionalString("owner") ?? null,
								due: optionalString("due") ?? null,
								project: optionalString("project") ?? null,
								...(fields.waitingOn === undefined ? {} : { waitingOn: optionalString("waitingOn") ?? null }),
								...(fields.link === undefined ? {} : { link: optionalString("link") ?? null }),
								...(fields.priority === undefined ? {} : { priority: fields.priority as number }),
								...(index === undefined ? {} : { index: index as number }),
							};
							syncFailure = true;
							// The task route of the service ignores `kind`, so a follow-up uses the follow-up route.
							const result = await write({ op: followup ? "addFollowup" : "add", fields: added }, (state) =>
								followup ? state.addFollowup(added) : state.add(added),
							);
							await invalidate();
							return result;
						}
						if (
							fields.action === "setPriority" &&
							keys === "action,id,priority" &&
							isTaskRef(fields.id) &&
							Number.isInteger(fields.priority)
						) {
							const item = await savePortalPriority(
								tasks,
								{ id: fields.id, priority: fields.priority as number },
								options.tasksSync?.(),
								transport,
							);
							await invalidate();
							return { item };
						}
						if (
							fields.action === "reorder" &&
							keys === "action,ids" &&
							Array.isArray(fields.ids) &&
							fields.ids.length <= TASKS_MAX &&
							fields.ids.every(isTaskRef)
						) {
							await savePortalPriority(tasks, { ids: fields.ids as string[] }, options.tasksSync?.(), transport);
							await invalidate();
							return { ok: true };
						}
						if (
							fields.action === "resolve" &&
							(keys === "action,id" || keys === "action,id,note") &&
							isTaskRef(fields.id) &&
							(fields.note === undefined || typeof fields.note === "string")
						) {
							const note = optionalString("note") ?? null;
							syncFailure = true;
							const target = await resolveId(fields.id);
							const id = target.id;
							const result = await write(
								{ op: "resolve", id, note },
								(state) => state.resolve(id, note),
								target,
							);
							await invalidate();
							return result;
						}
						if ((fields.action === "outcome" || fields.action === "complete") && isTaskRef(fields.id)) {
							const outcome = fields.action === "complete" ? "done" : fields.outcome;
							if (
								outcome !== "done" &&
								outcome !== "carried" &&
								outcome !== "dropped" &&
								outcome !== "delegated"
							)
								throw new RequestRefused(400, "invalid_outcome");
							const owner = optionalString("owner") ?? null;
							// The day is fixed here, so the service and a later replay record the same day.
							const date = optionalString("date") ?? lagosCalendarDate(new Date(clock()));
							syncFailure = true;
							const target = await resolveId(fields.id);
							const id = target.id;
							const result = await write(
								{ op: "outcome", id, outcome, owner, date },
								(state) => state.applyOutcome(id, outcome, { owner, date }),
								target,
							);
							await invalidate();
							return result;
						}
						if (fields.action === "edit" && keys === "action,id,set" && isTaskRef(fields.id)) {
							const set = parseTaskEdit(fields.set);
							syncFailure = true;
							const target = await resolveId(fields.id);
							const id = target.id;
							const result = await write({ op: "edit", id, set }, (state) => state.edit(id, set), target);
							await invalidate();
							return result;
						}
					} catch (error) {
						// A failed write can still have stored a derived row or changed the queue.
						if (syncFailure) await invalidate();
						if (error instanceof RequestRefused) throw error;
						if (error instanceof TaskRefused) {
							// The portal's own 401 signs the page out, so a token that the task service refuses has its own code.
							const code = error.code === "unauthorized" ? "sync_unauthorized" : error.code;
							const unavailable =
								TASK_UNAVAILABLE_CODES.has(code) || code.startsWith("priority_") || code === "sync_unreachable";
							if (syncFailure && (unavailable || TASK_CONFLICT_CODES.has(code)))
								status?.fail(code, new Date(clock()));
							throw new RequestRefused(
								TASK_CONFLICT_CODES.has(code) ? 409 : unavailable ? 503 : 400,
								code,
								code === "service_too_old" ? error.message : TASK_REFUSAL_DETAIL[code],
							);
						}
						throw new RequestRefused(503, "tasks_unwritable");
					}
					throw new RequestRefused(400, "invalid_body");
				};
				return afterTaskWork(run);
			}
			case "none":
				return route.schema === null
					? openApi
					: { ok: true, version: options.version, schemaVersion: PORTAL_SCHEMA_VERSION };
			case "challenge": {
				requireJson(request);
				const nonce = parseField(body, "nonce");
				const challenge = nonce === undefined ? undefined : sessions.issueChallenge(nonce, origin);
				if (challenge === undefined) throw new RequestRefused(400, "invalid_nonce");
				return { ...challenge, expiresAt: challenge.expiresAt.toISOString() };
			}
			case "install": {
				if (!installProof()) throw new RequestRefused(401, "unauthorized");
				const grant = sessions.mintCode();
				return { code: grant.secret, expiresAt: grant.expiresAt.toISOString() };
			}
			case "code": {
				if (request.headers.origin === undefined) throw new RequestRefused(403, "origin_required");
				requireJson(request);
				const code = parseField(body, "code");
				const grant = code === undefined ? undefined : sessions.exchange(code);
				if (grant === undefined) throw new RequestRefused(401, "invalid_code");
				// Preserve the v1 compatibility label; this owner token also permits authenticated actions.
				return { token: grant.secret, scope: "read", expiresAt: grant.expiresAt.toISOString() };
			}
			case "read":
				if (!sessions.isPageToken(bearerSecret(authorization)) && !installProof())
					throw new RequestRefused(401, "unauthorized");
				return dataValue(route, route.data!, path, params);
			case "terminal": {
				if (!sessions.isPageToken(bearerSecret(authorization))) throw new RequestRefused(401, "unauthorized");
				if (!options.terminal) throw new RequestRefused(503, "terminal_unavailable");
				try {
					if (route.method === "POST") {
						if (request.headers.origin !== origin) throw new RequestRefused(403, "origin_required");
						requireJson(request);
						let value: unknown;
						try {
							value = JSON.parse(body.toString("utf8"));
						} catch {
							throw new RequestRefused(400, "invalid_body");
						}
						if (!value || typeof value !== "object" || Array.isArray(value))
							throw new RequestRefused(400, "invalid_body");
						const action = value as Record<string, unknown>;
						if (action.action === "pair-device" || action.action === "revoke-device") {
							if (options.remote || !options.devices) throw new RequestRefused(403, "desktop_required");
							if (action.action === "pair-device" && typeof action.name === "string")
								return options.devices.pair(action.name);
							if (action.action === "revoke-device" && typeof action.id === "string") {
								options.devices.revoke(action.id);
								return { ok: true };
							}
							throw new RequestRefused(400, "invalid_body");
						}
						return await options.terminal.action(value, authorization);
					}
					return params.id
						? options.terminal.read(params.id, Number(params.cursor))
						: {
								...options.terminal.list(),
								devices: options.remote ? [] : options.devices?.list(),
								remoteOrigin: options.devices?.origin,
							};
				} catch (error) {
					if (error instanceof TerminalError) throw new RequestRefused(400, error.message);
					throw error;
				}
			}
			case "weekly": {
				if (!sessions.isPageToken(bearerSecret(authorization))) throw new RequestRefused(401, "unauthorized");
				if (route.method === "GET") {
					if (!options.inspectWeeklyRun) throw new RequestRefused(503, "weekly_inspection_unavailable");
					try {
						return options.inspectWeeklyRun(params.runId!);
					} catch {
						throw new RequestRefused(404, "weekly_run_missing");
					}
				}
				if (request.headers.origin !== origin) throw new RequestRefused(403, "origin_required");
				requireJson(request);
				let value: unknown;
				try {
					value = JSON.parse(body.toString("utf8"));
				} catch {
					throw new RequestRefused(400, "invalid_body");
				}
				if (!value || typeof value !== "object" || Array.isArray(value))
					throw new RequestRefused(400, "invalid_body");
				const fields = value as Record<string, unknown>;
				if (
					Object.keys(fields).length !== 1 ||
					typeof fields.reason !== "string" ||
					!fields.reason.trim() ||
					fields.reason.length > 200
				)
					throw new RequestRefused(400, "invalid_reason");
				if (!options.closeWeeklyDraft) throw new RequestRefused(503, "weekly_close_unavailable");
				try {
					options.closeWeeklyDraft(params.runId!, fields.reason.trim());
				} catch {
					throw new RequestRefused(409, "weekly_draft_changed");
				}
				// An older read must finish before the client refreshes the closed run.
				await Promise.allSettled(inFlight.values());
				cache.clear();
				return { closed: true };
			}
			case "brief": {
				if (!sessions.isPageToken(bearerSecret(authorization))) throw new RequestRefused(401, "unauthorized");
				if (route.method === "POST") {
					if (request.headers.origin !== origin) throw new RequestRefused(403, "origin_required");
					requireJson(request);
					if (body.toString("utf8") !== "{}") throw new RequestRefused(400, "invalid_body");
				}
				if (options.briefGeneration === undefined) throw new RequestRefused(503, "brief_generation_unavailable");
				cache.clear();
				return route.method === "POST" ? options.briefGeneration.start() : options.briefGeneration.status();
			}
			case "open": {
				if (!sessions.isPageToken(bearerSecret(authorization))) throw new RequestRefused(401, "unauthorized");
				if (request.headers.origin !== origin) throw new RequestRefused(403, "origin_required");
				requireJson(request);
				if (body.toString("utf8") !== "{}") throw new RequestRefused(400, "invalid_body");
				if (options.openService === undefined) throw new RequestRefused(503, "service_open_unavailable");
				if (opening) throw new RequestRefused(409, "service_open_in_progress");
				opening = true;
				return options
					.openService(route.service!, origin)
					.then((url) => ({ opened: true, ...(url === undefined ? {} : { url }) }))
					.catch(() => {
						throw new RequestRefused(503, "service_open_failed");
					})
					.finally(() => {
						opening = false;
					});
			}
		}
	};

	const handle = async (
		request: IncomingMessage,
		response: ServerResponse,
		onRoute: (path: string) => void,
	): Promise<void> => {
		const url = request.url ?? "";
		if (Buffer.byteLength(url) > PORTAL_MAX_URL_BYTES) throw new RequestRefused(414, "uri_too_long");
		// Exact Host: blocks DNS rebinding. The portal never answers for another name.
		if (request.headers.host !== host) throw new RequestRefused(400, "invalid_host");
		if (request.headers.origin !== undefined && request.headers.origin !== origin)
			throw new RequestRefused(403, "invalid_origin");
		// Another loopback port is `same-site`, not `same-origin`: only this origin or a direct visit is served.
		const fetchSite = request.headers["sec-fetch-site"];
		const returningDocument =
			request.method === "GET" &&
			url === "/" &&
			request.headers["sec-fetch-mode"] === "navigate" &&
			request.headers["sec-fetch-dest"] === "document";
		if (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none" && !returningDocument)
			throw new RequestRefused(403, "cross_site");
		// No CORS: a preflight is refused, so a cross-origin page can never be allowed in.
		if (request.method === "OPTIONS") throw new RequestRefused(405, "method_not_allowed");
		if (!url.startsWith("/")) throw new RequestRefused(400, "invalid_target");
		const path = url.split("?", 1)[0]!;
		if (path.startsWith("/v1/session/browser/")) {
			if (options.remote) throw new RequestRefused(403, "local_only");
			if (request.method !== "POST") throw new RequestRefused(405, "method_not_allowed");
			const approval = /^\/v1\/session\/browser\/approve\/([A-Za-z0-9_-]{43})$/u.exec(path);
			if (approval) {
				if (!sessions.isInstallProof(request.headers.authorization, origin, "POST", path))
					throw new RequestRefused(401, "unauthorized");
				await readBody(request);
				if (!browserSignIn.approve(approval[1]!)) throw new RequestRefused(401, "invalid_signin_request");
				respond(response, 200, { approved: true });
				return;
			}
			if (request.headers.origin !== origin) throw new RequestRefused(403, "origin_required");
			requireJson(request);
			const body = await readBody(request);
			if (path === "/v1/session/browser/start") {
				if (body.toString() !== "{}") throw new RequestRefused(400, "invalid_body");
				const pending = browserSignIn.begin();
				if (!pending) throw new RequestRefused(429, "too_many_signin_requests");
				respond(response, 200, pending);
				return;
			}
			const claim = /^\/v1\/session\/browser\/claim\/([A-Za-z0-9_-]{43})$/u.exec(path);
			if (!claim) throw new RequestRefused(404, "not_found");
			const secret = parseField(body, "code");
			const status = secret ? browserSignIn.claim(claim[1]!, secret) : "invalid";
			if (status === "invalid") throw new RequestRefused(401, "invalid_signin_request");
			if (status === "pending") respond(response, 202, { pending: true });
			else {
				const grant = sessions.exchange(sessions.mintCode().secret)!;
				respond(response, 200, { token: grant.secret, expiresAt: grant.expiresAt.toISOString() });
			}
			return;
		}
		if (options.remote && options.devices && (path === "/v1/session/device" || path === "/v1/session/pair")) {
			if (request.method !== "POST" || request.headers.origin !== origin)
				throw new RequestRefused(403, "origin_required");
			requireJson(request);
			let cookie: string | undefined;
			if (path.endsWith("/pair")) {
				const code = parseField(await readBody(request), "code");
				const token = code ? options.devices.exchange(code) : undefined;
				if (!token) throw new RequestRefused(401, "invalid_pairing_code");
				cookie = options.devices.cookie(token);
			} else {
				if (!options.devices.identify(request.headers.cookie)) throw new RequestRefused(401, "device_not_enrolled");
				await readBody(request);
				// Each new page on a paired device passes here, so use of the device keeps its pairing alive.
				cookie = options.devices.renew(request.headers.cookie);
			}
			const code = sessions.mintCode();
			const grant = sessions.exchange(code.secret)!;
			respond(
				response,
				200,
				{ token: grant.secret, expiresAt: grant.expiresAt.toISOString() },
				cookie ? { "Set-Cookie": cookie } : {},
			);
			return;
		}
		const asset = options.page?.get(path);
		if (asset !== undefined) {
			onRoute(path);
			if (request.method !== "GET") {
				respond(response, 405, { error: "method_not_allowed" }, { Allow: "GET" });
				return;
			}
			// A static file is the same for every visitor and carries no secret; it needs no credential.
			response.writeHead(200, {
				...SECURITY_HEADERS,
				"Cache-Control": asset.cacheControl,
				"Content-Type": asset.contentType,
				"Content-Length": String(asset.body.byteLength),
			});
			response.end(asset.body);
			return;
		}
		const matched = matchPortalRoute(PORTAL_ROUTES, path);
		if (matched === undefined) throw new RequestRefused(404, "not_found");
		const { route, params } = matched;
		if (options.remote) {
			if (["challenge", "install", "code", "open"].includes(route.auth)) throw new RequestRefused(403, "local_only");
			if (route.auth !== "none" && !options.devices?.identify(request.headers.cookie))
				throw new RequestRefused(401, "device_not_enrolled");
		}
		onRoute(route.path);
		if (request.method !== route.method) {
			respond(response, 405, { error: "method_not_allowed" }, { Allow: route.method });
			return;
		}
		const body = await readBody(
			request,
			route.auth === "inbox-action"
				? 1024 * 1024
				: route.auth === "terminal"
					? 128 * 1024
					: route.auth === "links" || route.auth === "tasks"
						? 16 * 1024
						: PORTAL_MAX_BODY_BYTES,
		);
		respond(response, 200, await authorize(route, request, body, path, params));
	};

	const server: Server = createServer(
		{ headersTimeout: 5_000, requestTimeout: 10_000, maxHeaderSize: 8 * 1024 },
		(request, response) => {
			// Only a path from the route table is logged, never the request URL.
			let matched = "unmatched";
			handle(request, response, (path) => {
				matched = path;
			}).catch((error: unknown) => {
				const refused = error instanceof RequestRefused ? error : new RequestRefused(500, "internal_error");
				if (!(error instanceof RequestRefused)) log({ kind: "error", code: "internal_error", route: matched });
				respond(
					response,
					refused.status,
					{ error: refused.code, ...(refused.detail === undefined ? {} : { message: refused.detail }) },
					refused.status === 413 ? { Connection: "close" } : {},
				);
			});
		},
	);
	server.maxConnections = PORTAL_MAX_CONNECTIONS;
	server.keepAliveTimeout = 5_000;

	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen({ host: PORTAL_HOST, port: options.port, exclusive: true }, () => {
			server.off("error", rejectListen);
			resolveListen();
		});
	});
	const port = (server.address() as AddressInfo).port;
	host = `${PORTAL_HOST}:${port}`;
	origin = `http://${host}`;
	if (options.remote && options.devices) {
		origin = options.devices.origin;
		host = new URL(origin).host;
	}
	log({ kind: "ready", port });
	return {
		port,
		origin,
		close: () =>
			new Promise<void>((resolveClose) => {
				server.close(() => {
					log({ kind: "shutdown" });
					resolveClose();
				});
				server.closeAllConnections();
				options.terminal?.close();
			}),
	};
};
