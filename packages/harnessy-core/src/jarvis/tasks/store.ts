/**
 * Local, versioned portal task store (`tasks.json` version 1).
 *
 * The store is the source of truth for outcomes, priority, order and native
 * tasks. Briefs, reminders, the action register and project status files stay
 * provenance: this module never writes those Markdown files, and it never
 * writes notes.
 */
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as Result from "effect/Result";

import { normaliseTaskText } from "../../read-model/followups.ts";

export const TASKS_STORE_VERSION = 1;
export const TASKS_MAX = 500;
export const TASK_TITLE_MAX = 300;
export const TASK_OWNER_MAX = 64;
export const TASK_PROJECT_MAX = 64;
export const TASK_PRIORITY_MAX = 10_000;
export const TASK_WAITING_ON_MAX = 120;
export const TASK_LINK_MAX = 2048;
export const TASK_RESOLUTION_MAX = 500;
export const TASKS_FILE_MAX_BYTES = 1024 * 1024;
/** How long a mutation waits for another writer (portal, CLI, brief ingest) before refusing `tasks_busy`. */
export const TASKS_LOCK_WAIT_MS = 5_000;
export const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
export const TASK_FINGERPRINT = /^[a-f0-9]{64}$/u;
export const TASK_DAY = /^\d{4}-\d{2}-\d{2}$/u;

export type TaskStatus = "todo" | "doing" | "waiting" | "done" | "dropped";
export type TaskOutcome = "done" | "carried" | "dropped" | "delegated";
/** A plain task, or a follow-up: something owed by or to someone, tracked until resolved. */
export type TaskKind = "task" | "followup";
/** Follow-up views: open (sorted by priority then due), overdue (open and past due), resolved, or all. */
export type FollowupView = "open" | "overdue" | "resolved" | "all";
export type StoredTaskSourceKind = "brief" | "reminders" | "register" | "status-md" | "meeting" | "native";
/** Who set the due date: the user (`human`) or a capture from text that the user has not confirmed (`candidate`). */
export type TaskDueAuthority = "human" | "candidate";
export type TaskImportance = "I1" | "I2" | "I3" | "I4";
/** Which part of a meeting record an item came from. */
export type TaskCaptureKind = "action" | "summary" | "transcript";

export interface StoredTaskSource {
	readonly kind: StoredTaskSourceKind;
	readonly path: string | null;
	readonly line: number | null;
	readonly displayRef: string;
	readonly briefDate: string | null;
}

export interface StoredTask {
	readonly id: string;
	readonly title: string;
	readonly status: TaskStatus;
	readonly owner: string | null;
	readonly due: string | null;
	readonly project: string | null;
	readonly priority: number;
	readonly outcome: TaskOutcome | null;
	readonly carriedFrom: string | null;
	readonly fingerprint: string | null;
	readonly source: StoredTaskSource;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly kind: TaskKind;
	/** For a follow-up: what or whom it is waiting on (free text). */
	readonly waitingOn: string | null;
	/** An http(s) link to where the follow-up came from (thread, doc, ticket). */
	readonly link: string | null;
	/** When a follow-up was resolved, and the note recorded with it. */
	readonly resolvedAt: string | null;
	readonly resolution: string | null;
	/** Who set `due`. Null when there is no due date, or for a date stored before this field. */
	readonly dueAuthority: TaskDueAuthority | null;
	/** Reminders stay silent until this day (YYYY-MM-DD). */
	readonly snoozedUntil: string | null;
	/** The last day the user chased this item, and how many days were recorded. */
	readonly chasedAt: string | null;
	readonly chaseCount: number;
	/** A rank the user pinned by hand, used until `pinExpiresAt`. */
	readonly manualPriority: number | null;
	readonly pinExpiresAt: string | null;
	readonly importance: TaskImportance | null;
	/** When the user last edited the title. Ingest keeps an edited title. */
	readonly editedAt: string | null;
	readonly captureKind: TaskCaptureKind | null;
}

/** The fields `TasksState.edit` can change. Null clears a field that can be empty. */
export interface TaskEdit {
	readonly title?: string;
	readonly owner?: string | null;
	readonly due?: string | null;
	readonly dueAuthority?: TaskDueAuthority | null;
	readonly project?: string | null;
	readonly link?: string | null;
	readonly waitingOn?: string | null;
	/** Open statuses only. Outcome and resolve close an item. */
	readonly status?: "todo" | "doing" | "waiting";
	readonly importance?: TaskImportance | null;
	readonly snoozedUntil?: string | null;
	readonly manualPriority?: number | null;
	readonly pinExpiresAt?: string | null;
	/** A day (YYYY-MM-DD) on which the user chased the item. */
	readonly chased?: string;
}

/** The derived source that `TasksState.ingest` records on its items. */
export interface IngestSource {
	readonly kind: Exclude<StoredTaskSourceKind, "native">;
	readonly path: string;
	readonly displayRef: string;
	readonly briefDate: string | null;
}

export interface TasksStore {
	readonly version: typeof TASKS_STORE_VERSION;
	/** Per-document revision for optimistic concurrency. Not the schema version. */
	readonly revision: number;
	readonly items: readonly StoredTask[];
}

/** Options shared by store mutations that may be replayed against a remote copy. */
export interface TaskMutationOptions {
	readonly expectedRevision?: number;
}

export interface CloseoutEntry {
	readonly id: string;
	readonly outcome: TaskOutcome;
	readonly owner?: string;
}

/** A follow-up to create: the fields `add` accepts for `kind: "followup"`. */
export interface FollowupInput {
	/** When set, the new follow-up reuses this UUID so an offline close-out can be replayed. */
	readonly id?: string;
	readonly title: string;
	readonly owner?: string | null;
	readonly waitingOn?: string | null;
	readonly due?: string | null;
	/** Who set `due`. A due date with no authority is stored as `human`. */
	readonly dueAuthority?: TaskDueAuthority | null;
	readonly priority?: number;
	readonly link?: string | null;
	readonly project?: string | null;
}

export interface ResolveEntry {
	readonly id: string;
	readonly note?: string | null;
}

export interface IngestCandidate {
	readonly title: string;
	readonly status: TaskStatus;
	readonly owner: string | null;
	readonly due: string | null;
	readonly line: number;
	readonly fingerprint: string;
	readonly displayRef: string;
	/** When set, a newly created item reuses this UUID so an offline ingest can be replayed. */
	readonly id?: string;
	/** Item kind for a new item. Defaults to `followup` for reminders and `task` otherwise. */
	readonly kind?: TaskKind;
	readonly waitingOn?: string | null;
	/** An http(s) link for a new item, such as the meeting recording. */
	readonly link?: string | null;
	readonly project?: string | null;
	/** Which part of a meeting record a new item came from. */
	readonly captureKind?: TaskCaptureKind | null;
	/**
	 * Match a stored item by fingerprint only, never by title. A meeting can state
	 * one title in two places (an action item and a summary line), and these are
	 * two items: neither takes the fingerprint or the source of the other.
	 */
	readonly exactOnly?: boolean;
}

export interface TaskSidecarItem {
	readonly id: string;
	readonly fingerprint: string;
	readonly line: number;
	readonly title: string;
}

export interface TaskSidecar {
	readonly version: 1;
	readonly date: string;
	readonly items: readonly TaskSidecarItem[];
}

/** Calendar date in Africa/Lagos (YYYY-MM-DD). */
export const lagosCalendarDate = (date: Date): string =>
	new Intl.DateTimeFormat("en-CA", {
		timeZone: "Africa/Lagos",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(date);

/** The calendar day `days` after `day` (YYYY-MM-DD). */
export const taskDayAfter = (day: string, days: number): string => {
	const [year, month, date] = day.split("-").map(Number);
	return new Date(Date.UTC(year!, month! - 1, date! + days)).toISOString().slice(0, 10);
};

/**
 * The day a snooze ends: a YYYY-MM-DD date, `tomorrow`, or `monday` (the next
 * Monday after `today`). `today` is a calendar day in Africa/Lagos.
 */
export const snoozeDay = (value: string, today: string): string => {
	const word = value.trim().toLowerCase();
	if (word === "tomorrow") return taskDayAfter(today, 1);
	if (word === "monday") return taskDayAfter(today, (8 - new Date(`${today}T00:00:00.000Z`).getUTCDay()) % 7 || 7);
	if (!TASK_DAY.test(word)) throw new TaskRefused("invalid_snooze");
	return word;
};

/**
 * A dropped item stops ingest from creating the same item again for this long
 * after the drop. The drop time is the `updatedAt` of the dropped item: a later
 * title, link or priority change keeps `updatedAt` on a dropped item, so it
 * does not extend the time.
 */
export const TASK_TOMBSTONE_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Refusal codes that mean "this exact mutation can never succeed". The sync
 * client moves a queued mutation to the rejected file only for these codes.
 * Every other failure (a busy or full store, a server fault, a code that this
 * list does not know) keeps the mutation in the queue for the next sync.
 */
export const TASK_PERMANENT_REFUSAL_CODES: ReadonlySet<string> = new Set([
	"duplicate_id",
	"invalid_body",
	"invalid_chased",
	"invalid_due",
	"invalid_due_authority",
	"invalid_edit",
	"invalid_fingerprint",
	"invalid_id",
	"invalid_importance",
	"invalid_index",
	"invalid_kind",
	"invalid_line",
	"invalid_link",
	"invalid_outcome",
	"invalid_owner",
	"invalid_pin",
	"invalid_priority",
	"invalid_project",
	"invalid_resolution",
	"invalid_snooze",
	"invalid_source",
	"invalid_status",
	"invalid_title",
	"invalid_waiting_on",
	"owner_required",
	"task_closed",
	"task_missing",
]);

/** Default store path: `<home>/.harnessy/portal/tasks.json`. */
export const defaultTasksFile = (homeRoot: string): string => join(homeRoot, ".harnessy", "portal", "tasks.json");

/**
 * A stable fingerprint for matching a restated brief item across days: kind and
 * normalised title, plus the occurrence for a repeated title. The source path is
 * left out so a new day's brief can keep the same id.
 */
export const taskFingerprint = (
	kind: StoredTaskSourceKind,
	text: string,
	occurrence = 0,
	scope: string | null = null,
): string => {
	const scoped = scope === null || scope === "" ? "" : `\0${normaliseTaskText(scope)}`;
	return createHash("sha256")
		.update(`${kind}\0${normaliseTaskText(text)}${occurrence === 0 ? "" : `\0${occurrence}`}${scoped}`)
		.digest("hex");
};

export class TaskRefused extends Error {
	readonly code: string;
	constructor(code: string, message: string = code) {
		super(message);
		this.name = "TaskRefused";
		this.code = code;
	}
}

const STATUSES: ReadonlySet<string> = new Set(["todo", "doing", "waiting", "done", "dropped"]);
const OUTCOMES: ReadonlySet<string> = new Set(["done", "carried", "dropped", "delegated"]);
const KINDS: ReadonlySet<string> = new Set(["brief", "reminders", "register", "status-md", "meeting", "native"]);
const SOURCE_KEYS = "briefDate,displayRef,kind,line,path";
/** The 18 keys that every stored item must have. Items written before follow-ups lack five of them and read as `kind: "task"`. */
const ITEM_KEYS =
	"carriedFrom,createdAt,due,fingerprint,id,kind,link,outcome,owner,priority,project,resolution,resolvedAt,source,status,title,updatedAt,waitingOn";
const TASK_KINDS: ReadonlySet<string> = new Set(["task", "followup"]);
const FOLLOWUP_DEFAULTS = { kind: "task", waitingOn: null, link: null, resolvedAt: null, resolution: null } as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === "string" && TASK_ID.test(value);
const isDay = (value: unknown): value is string => typeof value === "string" && TASK_DAY.test(value);
const isInstant = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));
const isText = (value: unknown, max: number): value is string =>
	typeof value === "string" && value.length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);

const emptyControl = (value: string): boolean => /[\p{Cc}\p{Cf}]/u.test(value);

const boundedText = (value: string, max: number): string | undefined => {
	const text = value.trim();
	return text.length === 0 || text.length > max || emptyControl(text) ? undefined : text;
};

const optionalText = (value: string | null | undefined, max: number, code: string): string | null => {
	if (value === null || value === undefined || value.trim() === "") return null;
	const text = boundedText(value, max);
	if (text === undefined) throw new TaskRefused(code);
	return text;
};

const isLink = (value: unknown): value is string => {
	if (typeof value !== "string" || value.length === 0 || value.length > TASK_LINK_MAX || emptyControl(value))
		return false;
	const parsed = URL.canParse(value) ? new URL(value) : undefined;
	return parsed !== undefined && (parsed.protocol === "https:" || parsed.protocol === "http:");
};

const optionalLink = (value: string | null | undefined): string | null => {
	if (value === null || value === undefined || value.trim() === "") return null;
	const text = value.trim();
	if (!isLink(text)) throw new TaskRefused("invalid_link");
	return text;
};

const optionalDay = (value: string | null | undefined, code: string): string | null => {
	if (value === null || value === undefined || value.trim() === "") return null;
	if (!isDay(value)) throw new TaskRefused(code);
	return value;
};

const isSource = (value: unknown): value is StoredTaskSource => {
	if (!isRecord(value) || Object.keys(value).sort().join(",") !== SOURCE_KEYS) return false;
	if (typeof value.kind !== "string" || !KINDS.has(value.kind)) return false;
	if (value.path !== null && (typeof value.path !== "string" || value.path.length === 0 || value.path.length > 512))
		return false;
	if (value.line !== null && (!Number.isInteger(value.line) || (value.line as number) < 1)) return false;
	if (typeof value.displayRef !== "string" || value.displayRef.length === 0 || value.displayRef.length > 96)
		return false;
	if (value.briefDate !== null && !isDay(value.briefDate)) return false;
	return true;
};

const isRevision = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;

const DUE_AUTHORITIES: ReadonlySet<string> = new Set(["human", "candidate"]);
const IMPORTANCES: ReadonlySet<string> = new Set(["I1", "I2", "I3", "I4"]);
const CAPTURE_KINDS: ReadonlySet<string> = new Set(["action", "summary", "transcript"]);
const REQUIRED_ITEM_KEYS = ITEM_KEYS.split(",");
const FOLLOWUP_KEYS = Object.keys(FOLLOWUP_DEFAULTS);
/** Fields added after the 18 required keys. A reader fills these when a stored item does not have them. */
const NEW_ITEM_DEFAULTS = {
	dueAuthority: null,
	snoozedUntil: null,
	chasedAt: null,
	chaseCount: 0,
	manualPriority: null,
	pinExpiresAt: null,
	importance: null,
	editedAt: null,
	captureKind: null,
} as const;
/** The optional item keys, in the order a new item writes them. */
export const TASK_OPTIONAL_KEYS: ReadonlyArray<string> = Object.keys(NEW_ITEM_DEFAULTS);
const KNOWN_ITEM_KEYS: ReadonlySet<string> = new Set([...REQUIRED_ITEM_KEYS, ...TASK_OPTIONAL_KEYS]);
/** An item keeps at most this many keys that this version does not know. */
export const TASK_UNKNOWN_KEYS_MAX = 16;
/** An unknown key and its value must serialize to fewer bytes than this. */
export const TASK_UNKNOWN_KEY_MAX_BYTES = 256;

const isPriority = (value: unknown): value is number =>
	typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= TASK_PRIORITY_MAX;

/**
 * Read one stored item. The 18 required keys are validated as before. The
 * optional keys are validated when present and get their default when absent.
 * A key this version does not know is kept when it is small and primitive, so
 * an older reader does not remove data that a newer writer added. An item with
 * none of the follow-up keys is the older 13-key shape and reads as a plain task.
 */
const parseItem = (raw: unknown): StoredTask | undefined => {
	if (!isRecord(raw)) return undefined;
	const value: Record<string, unknown> = FOLLOWUP_KEYS.some((key) => Object.hasOwn(raw, key))
		? { ...raw }
		: { ...raw, ...FOLLOWUP_DEFAULTS };
	if (!REQUIRED_ITEM_KEYS.every((key) => Object.hasOwn(value, key))) return undefined;
	if (typeof value.kind !== "string" || !TASK_KINDS.has(value.kind)) return undefined;
	if (value.waitingOn !== null && !isText(value.waitingOn, TASK_WAITING_ON_MAX)) return undefined;
	if (value.link !== null && !isLink(value.link)) return undefined;
	if (value.resolvedAt !== null && !isInstant(value.resolvedAt)) return undefined;
	if (value.resolution !== null && !isText(value.resolution, TASK_RESOLUTION_MAX)) return undefined;
	if (!isId(value.id) || !isText(value.title, TASK_TITLE_MAX)) return undefined;
	if (typeof value.status !== "string" || !STATUSES.has(value.status)) return undefined;
	if (value.owner !== null && !isText(value.owner, TASK_OWNER_MAX)) return undefined;
	if (value.due !== null && !isDay(value.due)) return undefined;
	if (value.project !== null && !isText(value.project, TASK_PROJECT_MAX)) return undefined;
	if (!isPriority(value.priority)) return undefined;
	if (value.outcome !== null && (typeof value.outcome !== "string" || !OUTCOMES.has(value.outcome))) return undefined;
	if (value.carriedFrom !== null && !isDay(value.carriedFrom)) return undefined;
	if (
		value.fingerprint !== null &&
		(typeof value.fingerprint !== "string" || !TASK_FINGERPRINT.test(value.fingerprint))
	)
		return undefined;
	if (!isSource(value.source) || !isInstant(value.createdAt) || !isInstant(value.updatedAt)) return undefined;
	let unknown = 0;
	for (const [key, entry] of Object.entries(value)) {
		if (KNOWN_ITEM_KEYS.has(key)) continue;
		unknown += 1;
		if (unknown > TASK_UNKNOWN_KEYS_MAX) return undefined;
		if (entry !== null && typeof entry !== "string" && typeof entry !== "number" && typeof entry !== "boolean")
			return undefined;
		if (Buffer.byteLength(`${JSON.stringify(key)}:${JSON.stringify(entry)}`, "utf8") >= TASK_UNKNOWN_KEY_MAX_BYTES)
			return undefined;
	}
	for (const [key, fallback] of Object.entries(NEW_ITEM_DEFAULTS))
		if (!Object.hasOwn(value, key)) value[key] = fallback;
	if (
		value.dueAuthority !== null &&
		(typeof value.dueAuthority !== "string" || !DUE_AUTHORITIES.has(value.dueAuthority))
	)
		return undefined;
	if (value.snoozedUntil !== null && !isDay(value.snoozedUntil)) return undefined;
	if (value.chasedAt !== null && !isDay(value.chasedAt)) return undefined;
	if (!isRevision(value.chaseCount)) return undefined;
	if (value.manualPriority !== null && !isPriority(value.manualPriority)) return undefined;
	if (value.pinExpiresAt !== null && !isInstant(value.pinExpiresAt)) return undefined;
	if (value.importance !== null && (typeof value.importance !== "string" || !IMPORTANCES.has(value.importance)))
		return undefined;
	if (value.editedAt !== null && !isInstant(value.editedAt)) return undefined;
	if (value.captureKind !== null && (typeof value.captureKind !== "string" || !CAPTURE_KINDS.has(value.captureKind)))
		return undefined;
	return value as unknown as StoredTask;
};

/** Validate a whole store document. The top level is strict; items are read by `parseItem`. */
export const parseTasksStore = (value: unknown): TasksStore | undefined => {
	if (
		!isRecord(value) ||
		value.version !== TASKS_STORE_VERSION ||
		!Array.isArray(value.items) ||
		value.items.length > TASKS_MAX
	)
		return undefined;
	const keys = Object.keys(value).sort().join(",");
	if (keys !== "items,version" && keys !== "items,revision,version") return undefined;
	const revision = value.revision === undefined ? 0 : value.revision;
	if (!isRevision(revision)) return undefined;
	const items: StoredTask[] = [];
	for (const raw of value.items) {
		const item = parseItem(raw);
		if (item === undefined) return undefined;
		items.push(item);
	}
	const ids = new Set(items.map((item) => item.id));
	if (ids.size !== items.length) return undefined;
	return { version: TASKS_STORE_VERSION, revision, items };
};

const EDIT_KEYS: ReadonlySet<string> = new Set([
	"title",
	"owner",
	"due",
	"dueAuthority",
	"project",
	"link",
	"waitingOn",
	"status",
	"importance",
	"snoozedUntil",
	"manualPriority",
	"pinExpiresAt",
	"chased",
]);
/** A closed item accepts these edits only. Reopening stays with outcome. */
const CLOSED_EDIT_KEYS: ReadonlySet<string> = new Set(["title", "link", "editedAt"]);

/**
 * Validate an edit from the CLI, the sync queue or an HTTP body, with the same
 * limits as `add`. The result holds only the keys that were given.
 */
export const parseTaskEdit = (value: unknown): TaskEdit => {
	if (!isRecord(value)) throw new TaskRefused("invalid_edit");
	const given = Object.keys(value).filter((key) => value[key] !== undefined);
	if (given.length === 0 || given.some((key) => !EDIT_KEYS.has(key))) throw new TaskRefused("invalid_edit");
	const has = (key: string): boolean => value[key] !== undefined;
	const text = (key: string, max: number, code: string): string | null => {
		const entry = value[key];
		if (entry !== null && typeof entry !== "string") throw new TaskRefused(code);
		return optionalText(entry, max, code);
	};
	const edit: { -readonly [K in keyof TaskEdit]: TaskEdit[K] } = {};
	if (has("title")) {
		const title = typeof value.title === "string" ? boundedText(value.title, TASK_TITLE_MAX) : undefined;
		if (title === undefined) throw new TaskRefused("invalid_title");
		edit.title = title;
	}
	if (has("owner")) edit.owner = text("owner", TASK_OWNER_MAX, "invalid_owner");
	if (has("due")) {
		if (value.due !== null && typeof value.due !== "string") throw new TaskRefused("invalid_due");
		edit.due = optionalDay(value.due, "invalid_due");
	}
	if (has("dueAuthority")) {
		const authority = value.dueAuthority;
		if (authority !== null && authority !== "human" && authority !== "candidate")
			throw new TaskRefused("invalid_due_authority");
		// A cleared due date has no authority.
		if (authority !== null && edit.due === null) throw new TaskRefused("invalid_due_authority");
		edit.dueAuthority = authority;
	}
	if (has("project")) edit.project = text("project", TASK_PROJECT_MAX, "invalid_project");
	if (has("link")) {
		if (value.link !== null && typeof value.link !== "string") throw new TaskRefused("invalid_link");
		edit.link = optionalLink(value.link);
	}
	if (has("waitingOn")) edit.waitingOn = text("waitingOn", TASK_WAITING_ON_MAX, "invalid_waiting_on");
	if (has("status")) {
		const status = value.status;
		if (status !== "todo" && status !== "doing" && status !== "waiting") throw new TaskRefused("invalid_status");
		edit.status = status;
	}
	if (has("importance")) {
		const importance = value.importance;
		if (
			importance !== null &&
			importance !== "I1" &&
			importance !== "I2" &&
			importance !== "I3" &&
			importance !== "I4"
		)
			throw new TaskRefused("invalid_importance");
		edit.importance = importance;
	}
	if (has("snoozedUntil")) {
		if (value.snoozedUntil !== null && !isDay(value.snoozedUntil)) throw new TaskRefused("invalid_snooze");
		edit.snoozedUntil = value.snoozedUntil;
	}
	if (has("manualPriority")) {
		if (value.manualPriority !== null && !isPriority(value.manualPriority)) throw new TaskRefused("invalid_priority");
		edit.manualPriority = value.manualPriority;
	}
	if (has("pinExpiresAt")) {
		const expires = value.pinExpiresAt;
		// An exact ISO instant, as `Date.prototype.toISOString` writes it.
		if (expires !== null && (!isInstant(expires) || new Date(expires).toISOString() !== expires))
			throw new TaskRefused("invalid_pin");
		// Removing the pin removes its expiry.
		if (expires !== null && edit.manualPriority === null) throw new TaskRefused("invalid_pin");
		edit.pinExpiresAt = expires;
	}
	if (has("chased")) {
		if (!isDay(value.chased)) throw new TaskRefused("invalid_chased");
		edit.chased = value.chased;
	}
	return edit;
};

const applyEdit = (item: StoredTask, edit: TaskEdit, now: string): StoredTask => {
	const next: { -readonly [K in keyof StoredTask]: StoredTask[K] } = { ...item };
	if (edit.title !== undefined && edit.title !== item.title) {
		next.title = edit.title;
		next.editedAt = now;
	}
	if (edit.owner !== undefined) {
		// A delegated item waits on its owner, so the owner cannot be removed.
		if (edit.owner === null && item.outcome === "delegated") throw new TaskRefused("owner_required");
		next.owner = edit.owner;
	}
	if (edit.project !== undefined) next.project = edit.project;
	if (edit.link !== undefined) next.link = edit.link;
	if (edit.waitingOn !== undefined) next.waitingOn = edit.waitingOn;
	if (edit.status !== undefined) next.status = edit.status;
	if (edit.importance !== undefined) next.importance = edit.importance;
	if (edit.snoozedUntil !== undefined) next.snoozedUntil = edit.snoozedUntil;
	if (edit.due !== undefined) {
		next.due = edit.due;
		// A date that the user sets is confirmed unless the edit says who set it.
		next.dueAuthority = edit.due === null ? null : edit.dueAuthority === undefined ? "human" : edit.dueAuthority;
	} else if (edit.dueAuthority !== undefined) {
		if (edit.dueAuthority !== null && item.due === null) throw new TaskRefused("invalid_due_authority");
		next.dueAuthority = edit.dueAuthority;
	}
	if (edit.manualPriority !== undefined) {
		next.manualPriority = edit.manualPriority;
		if (edit.manualPriority === null) next.pinExpiresAt = null;
	}
	if (edit.pinExpiresAt !== undefined) {
		if (edit.pinExpiresAt !== null && next.manualPriority === null) throw new TaskRefused("invalid_pin");
		// A pin that has already ended is refused. The same stored value is a no-op.
		if (edit.pinExpiresAt !== null && edit.pinExpiresAt !== item.pinExpiresAt && edit.pinExpiresAt <= now)
			throw new TaskRefused("invalid_pin");
		next.pinExpiresAt = edit.pinExpiresAt;
	}
	if (edit.chased !== undefined) {
		// One day of tolerance: the clock of the sender can be a little ahead of this clock at midnight.
		if (edit.chased > taskDayAfter(lagosCalendarDate(new Date(now)), 1)) throw new TaskRefused("invalid_chased");
		// Only a later day counts. A replay of an earlier or equal day changes nothing.
		if (item.chasedAt === null || edit.chased > item.chasedAt) {
			next.chasedAt = edit.chased;
			next.chaseCount = item.chaseCount + 1;
		}
	}
	const changed = (Object.keys(next) as Array<keyof StoredTask>).filter((key) => next[key] !== item[key]);
	if (changed.length === 0) return item;
	// A closed item takes a new title or link only. An edit that would change nothing else is not refused,
	// so the replay of an edit that was applied before the item was closed stays a no-op.
	if (!isOpen(item) && changed.some((key) => !CLOSED_EDIT_KEYS.has(key))) throw new TaskRefused("task_closed");
	// `updatedAt` of a dropped item is the time of the drop (see TASK_TOMBSTONE_MS).
	if (item.status !== "dropped") next.updatedAt = now;
	return next;
};

const EMPTY: TasksStore = { version: TASKS_STORE_VERSION, revision: 0, items: [] };

/** Reopening a resolved follow-up clears its resolution. */
const REOPENED = { resolvedAt: null, resolution: null } as const;

/** A follow-up closed by any path records when; the first time is kept on replay. */
const closedAt = (item: StoredTask, updatedAt: string): { resolvedAt: string | null } => ({
	resolvedAt: item.kind === "followup" ? (item.resolvedAt ?? updatedAt) : item.resolvedAt,
});

/** Same follow-up for close-out replay: same normalised title and counterparty. */
const sameFollowup = (item: StoredTask, title: string, owner: string | null): boolean =>
	item.kind === "followup" &&
	normaliseTaskText(item.title) === normaliseTaskText(title) &&
	(item.owner ?? "").toLowerCase() === (owner ?? "").toLowerCase();

const applyOutcomeFields = (
	item: StoredTask,
	outcome: TaskOutcome,
	owner: string | null,
	date: string,
	updatedAt: string,
): StoredTask => {
	switch (outcome) {
		case "done":
			return {
				...item,
				...closedAt(item, updatedAt),
				status: "done",
				outcome: "done",
				carriedFrom: null,
				updatedAt,
			};
		case "dropped":
			return {
				...item,
				...closedAt(item, updatedAt),
				status: "dropped",
				outcome: "dropped",
				carriedFrom: null,
				updatedAt,
			};
		case "carried":
			return { ...item, ...REOPENED, status: "todo", outcome: "carried", carriedFrom: date, updatedAt };
		case "delegated": {
			if (owner === null) throw new TaskRefused("owner_required");
			return { ...item, ...REOPENED, status: "waiting", owner, outcome: "delegated", carriedFrom: null, updatedAt };
		}
	}
};

const outcomeUnchanged = (item: StoredTask, next: StoredTask): boolean =>
	item.status === next.status &&
	item.outcome === next.outcome &&
	item.owner === next.owner &&
	item.carriedFrom === next.carriedFrom &&
	item.resolvedAt === next.resolvedAt &&
	item.resolution === next.resolution;

const resolvedFields = (item: StoredTask, resolution: string | null, updatedAt: string): StoredTask =>
	item.status === "done" && item.resolvedAt !== null && item.resolution === resolution
		? item
		: {
				...item,
				status: "done",
				outcome: "done",
				carriedFrom: null,
				resolvedAt: updatedAt,
				resolution,
				updatedAt,
			};

const isOpen = (item: { readonly status: TaskStatus }): boolean => item.status !== "done" && item.status !== "dropped";

/**
 * Follow-ups for a view, sorted by priority (lower first), then due date
 * (earliest first, undated last), then stored order. `today` is a Lagos
 * calendar date; overdue means open with a due date before today.
 */
export const followupsForView = <
	T extends {
		readonly kind: TaskKind;
		readonly status: TaskStatus;
		readonly priority: number;
		readonly due: string | null;
		readonly resolvedAt: string | null;
	},
>(
	items: readonly T[],
	view: FollowupView,
	today: string,
): T[] => {
	const followups = items.filter((item) => item.kind === "followup");
	const shown =
		view === "open"
			? followups.filter(isOpen)
			: view === "overdue"
				? followups.filter((item) => isOpen(item) && item.due !== null && item.due < today)
				: view === "resolved"
					? followups.filter((item) => !isOpen(item))
					: followups;
	const order = new Map(items.map((item, index) => [item, index] as const));
	if (view === "resolved") return [...shown].sort((a, b) => (b.resolvedAt ?? "").localeCompare(a.resolvedAt ?? ""));
	return [...shown].sort(
		(a, b) =>
			a.priority - b.priority ||
			(a.due ?? "9999-12-31").localeCompare(b.due ?? "9999-12-31") ||
			order.get(a)! - order.get(b)!,
	);
};

const placeItem = (items: readonly StoredTask[], item: StoredTask, index: number | undefined): StoredTask[] => {
	const rest = items.filter((other) => other.id !== item.id);
	if (index === undefined || index >= rest.length) return [...rest, item];
	const at = Math.max(0, index);
	return [...rest.slice(0, at), item, ...rest.slice(at)];
};

export class TasksState {
	readonly file: string;
	readonly #clock: () => Date;
	readonly #lockWaitMs: number;
	#lockDepth = 0;

	constructor(file: string, clock: () => Date = () => new Date(), lockWaitMs: number = TASKS_LOCK_WAIT_MS) {
		this.file = file;
		this.#clock = clock;
		this.#lockWaitMs = Math.max(0, Math.trunc(lockWaitMs));
	}

	/** The store, or an empty version-1 document when the file is absent. */
	read(): TasksStore {
		const opened = Result.try(() => openSync(this.file, constants.O_RDONLY | constants.O_NOFOLLOW));
		if (Result.isFailure(opened)) {
			if ((opened.failure as NodeJS.ErrnoException).code === "ENOENT") return EMPTY;
			throw new TaskRefused("unreadable");
		}
		const fd = opened.success;
		const loaded = Result.try(() => {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.size > TASKS_FILE_MAX_BYTES) throw new TaskRefused("unreadable");
			const store = parseTasksStore(JSON.parse(readFileSync(fd, "utf8")));
			if (store === undefined) throw new TaskRefused("unreadable");
			return store;
		});
		closeSync(fd);
		if (Result.isFailure(loaded)) {
			if (loaded.failure instanceof TaskRefused) throw loaded.failure;
			throw new TaskRefused("unreadable");
		}
		return loaded.success;
	}

	/**
	 * Add a native task. `index` inserts at that position (0 is first); omit it
	 * to append.
	 */
	add(fields: {
		readonly title: string;
		readonly owner?: string | null;
		readonly due?: string | null;
		readonly dueAuthority?: TaskDueAuthority | null;
		readonly project?: string | null;
		readonly priority?: number;
		readonly index?: number;
		readonly status?: TaskStatus;
		readonly kind?: TaskKind;
		readonly waitingOn?: string | null;
		readonly link?: string | null;
		readonly id?: string;
		readonly expectedRevision?: number;
	}): StoredTask {
		const item = this.#newItem(fields);
		if (
			fields.index !== undefined &&
			(!Number.isInteger(fields.index) || fields.index < 0 || fields.index > TASKS_MAX)
		)
			throw new TaskRefused("invalid_index");
		return this.#locked(() => {
			const store = this.read();
			this.#guardRevision(store, fields.expectedRevision);
			const existing = store.items.find((row) => row.id === item.id);
			if (existing !== undefined) return existing;
			if (store.items.length >= TASKS_MAX) throw new TaskRefused("tasks_full");
			this.#write(this.#bumped(store, placeItem(store.items, item, fields.index)));
			return item;
		});
	}

	/** Add a follow-up (a native item with `kind: "followup"`). */
	addFollowup(
		fields: FollowupInput & { readonly index?: number; readonly id?: string; readonly expectedRevision?: number },
	): StoredTask {
		return this.add({ ...fields, kind: "followup" });
	}

	/** Validate fields and build a new native item (not yet written). */
	#newItem(fields: {
		readonly title: string;
		readonly owner?: string | null;
		readonly due?: string | null;
		readonly dueAuthority?: TaskDueAuthority | null;
		readonly project?: string | null;
		readonly priority?: number;
		readonly status?: TaskStatus;
		readonly kind?: TaskKind;
		readonly waitingOn?: string | null;
		readonly link?: string | null;
		readonly id?: string;
	}): StoredTask {
		if (fields.id !== undefined && !isId(fields.id)) throw new TaskRefused("invalid_id");
		const title = boundedText(fields.title, TASK_TITLE_MAX);
		if (title === undefined) throw new TaskRefused("invalid_title");
		const owner = optionalText(fields.owner, TASK_OWNER_MAX, "invalid_owner");
		const due = optionalDay(fields.due, "invalid_due");
		const authority = fields.dueAuthority ?? null;
		if (authority !== null && (!DUE_AUTHORITIES.has(authority) || due === null))
			throw new TaskRefused("invalid_due_authority");
		const project = optionalText(fields.project, TASK_PROJECT_MAX, "invalid_project");
		const priority = fields.priority ?? 100;
		if (!Number.isInteger(priority) || priority < 0 || priority > TASK_PRIORITY_MAX)
			throw new TaskRefused("invalid_priority");
		const kind = fields.kind ?? "task";
		if (!TASK_KINDS.has(kind)) throw new TaskRefused("invalid_kind");
		const waitingOn = optionalText(fields.waitingOn, TASK_WAITING_ON_MAX, "invalid_waiting_on");
		const link = optionalLink(fields.link);
		const now = this.#clock().toISOString();
		return {
			id: fields.id ?? randomUUID(),
			title,
			status: fields.status ?? (kind === "followup" && waitingOn !== null ? "waiting" : "todo"),
			owner,
			due,
			project,
			priority,
			outcome: null,
			carriedFrom: null,
			fingerprint: null,
			source: { kind: "native", path: null, line: null, displayRef: "native", briefDate: null },
			createdAt: now,
			updatedAt: now,
			kind,
			waitingOn,
			link,
			resolvedAt: null,
			resolution: null,
			...NEW_ITEM_DEFAULTS,
			// A date typed with the item is confirmed unless the caller says it was captured.
			dueAuthority: due === null ? null : (authority ?? "human"),
		};
	}

	/**
	 * Change fields of one item. An edit that changes nothing writes nothing. A
	 * done or dropped item accepts a new title or link only (`task_closed`).
	 */
	edit(id: string, set: TaskEdit, expectedRevision?: number): StoredTask {
		const edit = parseTaskEdit(set);
		return this.#update(id, (item, updatedAt) => applyEdit(item, edit, updatedAt), expectedRevision);
	}

	/** Resolve a follow-up (or any task): done, with when and an optional note. Re-resolving with the same note is a no-op. */
	resolve(id: string, note?: string | null, expectedRevision?: number): StoredTask {
		const resolution = optionalText(note, TASK_RESOLUTION_MAX, "invalid_resolution");
		return this.#update(id, (item, updatedAt) => resolvedFields(item, resolution, updatedAt), expectedRevision);
	}

	setPriority(id: string, priority: number, expectedRevision?: number): StoredTask {
		if (!Number.isInteger(priority) || priority < 0 || priority > TASK_PRIORITY_MAX)
			throw new TaskRefused("invalid_priority");
		return this.#update(
			id,
			// `updatedAt` of a dropped item is the time of the drop (see TASK_TOMBSTONE_MS).
			(item, updatedAt) => ({
				...item,
				priority,
				updatedAt: item.status === "dropped" ? item.updatedAt : updatedAt,
			}),
			expectedRevision,
		);
	}

	/** Put every item in `ids` order. `ids` must name each current item exactly once. */
	reorder(ids: readonly string[], expectedRevision?: number): void {
		this.#locked(() => {
			const store = this.read();
			this.#guardRevision(store, expectedRevision);
			const byId = new Map(store.items.map((item) => [item.id, item]));
			if (ids.length !== byId.size || new Set(ids).size !== ids.length || !ids.every((id) => byId.has(id)))
				throw new TaskRefused("tasks_changed");
			const items = ids.map((id) => byId.get(id)!);
			this.#write(this.#bumped(store, items));
		});
	}

	applyOutcome(
		id: string,
		outcome: TaskOutcome,
		options: { readonly owner?: string | null; readonly date?: string; readonly expectedRevision?: number } = {},
	): StoredTask {
		if (!OUTCOMES.has(outcome)) throw new TaskRefused("invalid_outcome");
		const date = options.date ?? lagosCalendarDate(this.#clock());
		if (!isDay(date)) throw new TaskRefused("invalid_due");
		const owner =
			outcome === "delegated"
				? optionalText(options.owner, TASK_OWNER_MAX, "invalid_owner")
				: options.owner === undefined
					? undefined
					: optionalText(options.owner, TASK_OWNER_MAX, "invalid_owner");
		if (outcome === "delegated" && (owner === null || owner === undefined)) throw new TaskRefused("owner_required");
		return this.#update(
			id,
			(item, updatedAt) => {
				const next = applyOutcomeFields(item, outcome, owner ?? item.owner, date, updatedAt);
				return outcomeUnchanged(item, next) ? item : next;
			},
			options.expectedRevision,
		);
	}

	/** Apply many outcomes in one write. The whole batch is refused if any entry is invalid. */
	closeout(
		entries: readonly CloseoutEntry[],
		date?: string,
		extras: {
			readonly followups?: readonly FollowupInput[];
			readonly resolve?: readonly ResolveEntry[];
			readonly expectedRevision?: number;
		} = {},
	): {
		readonly updated: readonly StoredTask[];
		readonly unchanged: number;
		readonly created: readonly StoredTask[];
	} {
		const creates = (extras.followups ?? []).map((fields) => this.#newItem({ ...fields, kind: "followup" }));
		const resolves = (extras.resolve ?? []).map((entry) => ({
			id: entry.id,
			resolution: optionalText(entry.note, TASK_RESOLUTION_MAX, "invalid_resolution"),
		}));
		if (entries.length === 0 && creates.length === 0 && resolves.length === 0)
			return { updated: [], unchanged: 0, created: [] };
		const ids = [...entries.map((entry) => entry.id), ...resolves.map((entry) => entry.id)];
		if (new Set(ids).size !== ids.length) throw new TaskRefused("duplicate_id");
		const day = date ?? lagosCalendarDate(this.#clock());
		if (!isDay(day)) throw new TaskRefused("invalid_due");
		return this.#locked(() => {
			const store = this.read();
			this.#guardRevision(store, extras.expectedRevision);
			const byId = new Map(store.items.map((item) => [item.id, item]));
			const now = this.#clock().toISOString();
			const updated: StoredTask[] = [];
			let unchanged = 0;
			const nextById = new Map(byId);
			for (const entry of entries) {
				if (!OUTCOMES.has(entry.outcome)) throw new TaskRefused("invalid_outcome");
				const item = nextById.get(entry.id);
				if (item === undefined) throw new TaskRefused("task_missing");
				const owner =
					entry.outcome === "delegated"
						? optionalText(entry.owner, TASK_OWNER_MAX, "invalid_owner")
						: optionalText(entry.owner, TASK_OWNER_MAX, "invalid_owner");
				if (entry.outcome === "delegated" && owner === null) throw new TaskRefused("owner_required");
				const next = applyOutcomeFields(item, entry.outcome, owner ?? item.owner, day, now);
				if (outcomeUnchanged(item, next)) {
					unchanged += 1;
					continue;
				}
				nextById.set(item.id, next);
				updated.push(next);
			}
			for (const entry of resolves) {
				const item = nextById.get(entry.id);
				if (item === undefined) throw new TaskRefused("task_missing");
				const next = resolvedFields(item, entry.resolution, now);
				if (next === item) {
					unchanged += 1;
					continue;
				}
				nextById.set(item.id, next);
				updated.push(next);
			}
			// A replayed payload must not add the same follow-up again: one already open,
			// or created on this close-out day, with the same title and counterparty is kept.
			const fresh: StoredTask[] = [];
			for (const candidate of creates) {
				const existing = [...store.items, ...fresh].some(
					(item) =>
						sameFollowup(item, candidate.title, candidate.owner) &&
						(isOpen(item) || lagosCalendarDate(new Date(item.createdAt)) === day),
				);
				if (existing) unchanged += 1;
				else fresh.push(candidate);
			}
			if (store.items.length + fresh.length > TASKS_MAX) throw new TaskRefused("tasks_full");
			if (updated.length > 0 || fresh.length > 0)
				this.#write(this.#bumped(store, [...store.items.map((item) => nextById.get(item.id) ?? item), ...fresh]));
			return { updated, unchanged, created: fresh };
		});
	}

	/**
	 * Align derived source items with the store: reuse a UUID when a fingerprint or
	 * a single open title matches, otherwise mint one. Never writes source Markdown.
	 */
	ingest(
		candidates: readonly IngestCandidate[],
		source: IngestSource,
		sidecar?: { readonly date: string; readonly path: string },
		expectedRevision?: number,
	): {
		readonly items: readonly StoredTask[];
		readonly created: number;
		readonly matched: number;
		/** Candidates not created because a recently dropped item has the same fingerprint. Also counted in `matched`. */
		readonly tombstoned: number;
		readonly sidecar?: TaskSidecar;
	} {
		if (source.path.length > 512) throw new TaskRefused("invalid_source");
		return this.#locked(() => {
			const store = this.read();
			this.#guardRevision(store, expectedRevision);
			let items = [...store.items];
			let changed = false;
			const used = new Set<string>();
			const openByFingerprint = new Map<string, StoredTask[]>();
			const closedByFingerprint = new Map<string, StoredTask[]>();
			for (const item of items) {
				if (item.fingerprint === null) continue;
				const target =
					item.status === "done" || item.status === "dropped" ? closedByFingerprint : openByFingerprint;
				const list = target.get(item.fingerprint) ?? [];
				list.push(item);
				target.set(item.fingerprint, list);
			}
			const titleIndex = new Map<string, StoredTask[]>();
			for (const item of items) {
				if (item.status === "done" || item.status === "dropped") continue;
				const key = `${item.source.kind}\0${normaliseTaskText(item.title)}`;
				const list = titleIndex.get(key) ?? [];
				list.push(item);
				titleIndex.set(key, list);
			}
			const clock = this.#clock();
			const now = clock.toISOString();
			const sidecarItems: TaskSidecarItem[] = [];
			let created = 0;
			let matched = 0;
			let tombstoned = 0;
			const sameBrief = (item: StoredTask): boolean =>
				(source.briefDate !== null && item.source.briefDate === source.briefDate) ||
				item.source.path === source.path;
			const unused = (item: StoredTask): boolean => !used.has(item.id);
			for (const candidate of candidates) {
				const closedSame = (closedByFingerprint.get(candidate.fingerprint) ?? []).find(
					(item) => unused(item) && sameBrief(item),
				);
				if (closedSame !== undefined) {
					used.add(closedSame.id);
					matched += 1;
					sidecarItems.push({
						id: closedSame.id,
						fingerprint: candidate.fingerprint,
						line: candidate.line,
						title: closedSame.title,
					});
					continue;
				}
				const existing = (openByFingerprint.get(candidate.fingerprint) ?? []).find(unused);
				const titleKey = `${source.kind}\0${normaliseTaskText(candidate.title)}`;
				// Briefs restate titles across days; other sources (status-md, register,
				// reminders) only match a title within the same file.
				const titleMatches =
					candidate.exactOnly === true
						? []
						: (titleIndex.get(titleKey) ?? []).filter(
								(item) => unused(item) && (source.kind === "brief" || item.source.path === source.path),
							);
				const uniqueTitle = existing === undefined && titleMatches.length === 1 ? titleMatches[0] : undefined;
				const nativeMatches =
					existing === undefined && uniqueTitle === undefined && source.kind === "brief"
						? (titleIndex.get(`native\0${normaliseTaskText(candidate.title)}`) ?? []).filter(unused)
						: [];
				const uniqueNative = nativeMatches.length === 1 ? nativeMatches[0] : undefined;
				const current = existing ?? uniqueTitle ?? uniqueNative;
				if (current !== undefined) {
					used.add(current.id);
					matched += 1;
					const next: StoredTask = {
						...current,
						// A title that the user edited is kept; the source title does not replace it.
						title: current.editedAt === null ? candidate.title.slice(0, TASK_TITLE_MAX) : current.title,
						owner: current.owner ?? candidate.owner,
						// A date taken from the source text is not confirmed by the user.
						...(current.due === null && candidate.due !== null
							? { due: candidate.due, dueAuthority: "candidate" as const }
							: {}),
						link: current.link ?? optionalLink(candidate.link),
						fingerprint: candidate.fingerprint,
						source: {
							kind: source.kind,
							path: source.path,
							line: candidate.line,
							displayRef: candidate.displayRef.slice(0, 96),
							briefDate: source.briefDate,
						},
						updatedAt: now,
					};
					items = items.map((item) => (item.id === current.id ? next : item));
					changed = true;
					sidecarItems.push({
						id: current.id,
						fingerprint: candidate.fingerprint,
						line: candidate.line,
						title: next.title,
					});
					const list = openByFingerprint.get(candidate.fingerprint);
					if (list)
						openByFingerprint.set(
							candidate.fingerprint,
							list.filter((item) => item.id !== current.id),
						);
					continue;
				}
				// Tombstone: the user dropped this item a short time ago. Do not create it
				// again and do not reopen it. Every earlier match keeps its behaviour.
				const tombstone = (closedByFingerprint.get(candidate.fingerprint) ?? []).find(
					(item) => item.status === "dropped" && clock.getTime() - Date.parse(item.updatedAt) <= TASK_TOMBSTONE_MS,
				);
				if (tombstone !== undefined) {
					used.add(tombstone.id);
					matched += 1;
					tombstoned += 1;
					sidecarItems.push({
						id: tombstone.id,
						fingerprint: candidate.fingerprint,
						line: candidate.line,
						title: tombstone.title,
					});
					continue;
				}
				if (items.length >= TASKS_MAX) throw new TaskRefused("tasks_full");
				created += 1;
				if (candidate.id !== undefined && !isId(candidate.id)) throw new TaskRefused("invalid_id");
				// The given id belongs to another stored item (this candidate did not match it). The new item gets a
				// new id and the caller reads it from the result; the batch is not refused.
				const idTaken = candidate.id !== undefined && items.some((row) => row.id === candidate.id);
				const kind: TaskKind = candidate.kind ?? (source.kind === "reminders" ? "followup" : "task");
				if (!TASK_KINDS.has(kind)) throw new TaskRefused("invalid_kind");
				const captureKind = candidate.captureKind ?? null;
				if (captureKind !== null && !CAPTURE_KINDS.has(captureKind)) throw new TaskRefused("invalid_body");
				const item: StoredTask = {
					id: candidate.id === undefined || idTaken ? randomUUID() : candidate.id,
					title: candidate.title.slice(0, TASK_TITLE_MAX),
					status: candidate.status,
					owner: candidate.owner,
					due: candidate.due,
					project: optionalText(candidate.project, TASK_PROJECT_MAX, "invalid_project"),
					priority: 100 + sidecarItems.length,
					outcome: null,
					carriedFrom: null,
					fingerprint: candidate.fingerprint,
					source: {
						kind: source.kind,
						path: source.path,
						line: candidate.line,
						displayRef: candidate.displayRef.slice(0, 96),
						briefDate: source.briefDate,
					},
					createdAt: now,
					updatedAt: now,
					// Reminders' "Current Follow-Ups" are follow-ups; a candidate may say so too.
					kind,
					waitingOn: optionalText(candidate.waitingOn, TASK_WAITING_ON_MAX, "invalid_waiting_on"),
					link: optionalLink(candidate.link),
					resolvedAt: null,
					resolution: null,
					...NEW_ITEM_DEFAULTS,
					dueAuthority: candidate.due === null ? null : "candidate",
					captureKind,
				};
				items = [...items, item];
				changed = true;
				sidecarItems.push({
					id: item.id,
					fingerprint: candidate.fingerprint,
					line: candidate.line,
					title: item.title,
				});
			}
			// A batch that only meets closed or dropped items changes nothing: no write and no new revision.
			if (changed) this.#write(this.#bumped(store, items));
			const sidecarDocument: TaskSidecar | undefined =
				sidecar === undefined ? undefined : { version: 1, date: sidecar.date, items: sidecarItems };
			if (sidecar !== undefined && sidecarDocument !== undefined) this.#writeSidecar(sidecar.path, sidecarDocument);
			return {
				items: sidecarItems.map((entry) => items.find((item) => item.id === entry.id)!),
				created,
				matched,
				tombstoned,
				sidecar: sidecarDocument,
			};
		});
	}

	#update(
		id: string,
		update: (item: StoredTask, updatedAt: string) => StoredTask,
		expectedRevision?: number,
	): StoredTask {
		return this.#locked(() => {
			const store = this.read();
			this.#guardRevision(store, expectedRevision);
			const current = store.items.find((item) => item.id === id);
			if (current === undefined) throw new TaskRefused("task_missing");
			const next = update(current, this.#clock().toISOString());
			if (next === current) return current;
			this.#write(
				this.#bumped(
					store,
					store.items.map((item) => (item.id === id ? next : item)),
				),
			);
			return next;
		});
	}

	/**
	 * Write a complete snapshot, including its revision, without bumping.
	 * Used by the sync client to install the remote primary copy as the local cache.
	 */
	installSnapshot(store: TasksStore): void {
		const parsed = parseTasksStore(JSON.parse(JSON.stringify(store)));
		if (parsed === undefined) throw new TaskRefused("unwritable");
		this.#locked(() => {
			this.#write(parsed);
		});
	}

	/**
	 * Hold the store's cross-process lock for a synchronous action that may also
	 * update the sync queue. Nested store writes in the same process reuse the lock.
	 */
	runExclusive<A>(action: () => A): A {
		return this.#locked(action);
	}

	#guardRevision(store: TasksStore, expected?: number): void {
		if (expected !== undefined && store.revision !== expected) throw new TaskRefused("stale_revision");
	}

	#bumped(store: TasksStore, items: readonly StoredTask[]): TasksStore {
		return { version: TASKS_STORE_VERSION, revision: store.revision + 1, items };
	}

	/**
	 * Run one read-modify-write holding the store's cross-process lock, so the
	 * portal, the CLI and brief ingest never lose each other's updates. Uses the
	 * same SQLite `BEGIN EXCLUSIVE` lock file pattern as the community generation
	 * record. Refuses `tasks_busy` when another writer holds it past the wait.
	 */
	#locked<A>(action: () => A): A {
		if (this.#lockDepth > 0) return action();
		const lockPath = `${this.file}.lock`;
		const prepared = Result.try(() => {
			mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
			closeSync(openSync(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600));
			return new DatabaseSync(lockPath, { allowExtension: false });
		});
		if (Result.isFailure(prepared)) throw new TaskRefused("unwritable");
		const database = prepared.success;
		try {
			const locked = Result.try(() => {
				database.exec(`PRAGMA busy_timeout=${this.#lockWaitMs}`);
				database.exec("BEGIN EXCLUSIVE");
			});
			if (Result.isFailure(locked)) throw new TaskRefused("tasks_busy");
			this.#lockDepth += 1;
			try {
				return action();
			} finally {
				this.#lockDepth -= 1;
				database.exec("ROLLBACK");
			}
		} finally {
			database.close();
		}
	}

	#writeSidecar(path: string, sidecar: TaskSidecar): void {
		this.#atomicWrite(path, sidecar);
	}

	#write(store: TasksStore): void {
		const payload = { version: TASKS_STORE_VERSION, revision: store.revision, items: store.items };
		if (parseTasksStore(JSON.parse(JSON.stringify(payload))) === undefined) throw new TaskRefused("unwritable");
		if (Buffer.byteLength(`${JSON.stringify(payload)}\n`, "utf8") > TASKS_FILE_MAX_BYTES)
			throw new TaskRefused("unwritable");
		this.#atomicWrite(this.file, payload);
	}

	#atomicWrite(file: string, value: unknown): void {
		mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		const temp = `${file}.${randomUUID()}.tmp`;
		const written = Result.try(() => {
			writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
			renameSync(temp, file);
		});
		Result.try(() => unlinkSync(temp));
		if (Result.isFailure(written)) throw new TaskRefused("unwritable");
	}
}
