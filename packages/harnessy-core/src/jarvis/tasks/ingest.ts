/**
 * Ingest today's brief (or another derived source) into the local task store
 * and optionally write a sidecar next to the brief so later scrapes can keep
 * the same UUIDs.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

import type { TaskData } from "../../read-model/app-schemas.ts";
import { type ExtractedTask, extractBriefTasks } from "../../read-model/followups.ts";
import {
	defaultTasksFile,
	type IngestCandidate,
	type IngestSource,
	type StoredTask,
	type StoredTaskSourceKind,
	TASK_DAY,
	TASK_FINGERPRINT,
	TASK_ID,
	TASK_LINK_MAX,
	TASK_OWNER_MAX,
	TASK_PROJECT_MAX,
	TASK_TITLE_MAX,
	TASK_WAITING_ON_MAX,
	TaskRefused,
	type TaskSidecar,
	type TaskStatus,
	TasksState,
	taskFingerprint,
} from "./store.ts";

const MAX_BRIEF_BYTES = 256 * 1024;

const textOf = (task: ExtractedTask): string => `${task.ref ?? ""} ${task.title}`.trim();

/** Candidates for `TasksState.ingest`, with fingerprints unique within the batch. */
export const candidatesFromExtracted = (
	kind: Exclude<StoredTaskSourceKind, "native">,
	extracted: ReadonlyArray<ExtractedTask>,
	displayRef: string,
): ReadonlyArray<IngestCandidate> => {
	const seen = new Map<string, number>();
	return extracted.map((task) => {
		const text = textOf(task);
		const normalised = text.toLowerCase();
		const occurrence = seen.get(normalised) ?? 0;
		seen.set(normalised, occurrence + 1);
		return {
			title: task.title,
			status: task.status,
			owner: task.owner,
			due: task.due,
			line: task.line,
			fingerprint: taskFingerprint(kind, text, occurrence),
			displayRef: task.ref === undefined ? displayRef : `${displayRef} ${task.ref}`.slice(0, 96),
			// A brief's "Delegated or Waiting" items are follow-ups that wait on the person named.
			...(kind === "brief" && task.followup === true
				? { kind: "followup" as const, waitingOn: task.owner === null ? null : task.owner.slice(0, 120) }
				: {}),
		};
	});
};

/** Sidecar path beside a daily brief: `DD-daily-brief.tasks.json`. */
export const briefTasksSidecarPath = (briefPath: string): string => {
	if (briefPath.endsWith("-daily-brief.md")) return `${briefPath.slice(0, -3)}.tasks.json`;
	return join(dirname(briefPath), `${briefPath.split("/").pop() ?? "brief"}.tasks.json`);
};

export interface IngestBriefResult {
	readonly items: readonly StoredTask[];
	readonly created: number;
	readonly matched: number;
	/** Items not created because the user dropped the same item a short time ago. Also counted in `matched`. */
	readonly tombstoned: number;
	readonly sidecar: TaskSidecar;
	readonly sidecarPath: string;
	/** The real path of the brief and the text that this ingest read. A queue entry for the same ingest uses these. */
	readonly path: string;
	readonly markdown: string;
}

/** Read a brief, ingest its action items, and write the sidecar next to it. */
export const ingestBriefFile = (
	state: TasksState,
	briefPath: string,
	options: { readonly date: string; readonly displayRef?: string },
): IngestBriefResult => {
	const path = realpathSync(briefPath);
	const buffer = readFileSync(path);
	if (buffer.byteLength > MAX_BRIEF_BYTES) throw new Error("brief_too_large");
	const markdown = buffer.toString("utf8");
	const extracted = extractBriefTasks(markdown);
	const displayRef = options.displayRef ?? `brief ${options.date}`;
	const candidates = candidatesFromExtracted("brief", extracted, displayRef);
	const sidecarPath = briefTasksSidecarPath(path);
	const result = state.ingest(
		candidates,
		{ kind: "brief", path, displayRef, briefDate: options.date },
		{ date: options.date, path: sidecarPath },
	);
	return {
		items: result.items,
		created: result.created,
		matched: result.matched,
		tombstoned: result.tombstoned,
		sidecar: result.sidecar!,
		sidecarPath,
		path,
		markdown,
	};
};

/** Ingest today's published brief into the store under `homeRoot` (or `HARNESSY_TASKS_FILE`). */
export const ingestPublishedBrief = (
	homeRoot: string,
	briefPath: string,
	date: string,
	clock?: () => Date,
	tasksFile?: string,
): (IngestBriefResult & { readonly tasksFile: string }) | null => {
	if (!existsSync(briefPath)) return null;
	const file = tasksFile ?? (process.env.HARNESSY_TASKS_FILE?.trim() || defaultTasksFile(homeRoot));
	const state = new TasksState(file, clock);
	return { ...ingestBriefFile(state, briefPath, { date }), tasksFile: file };
};

/** Find or ingest one derived task so an action can use a stable UUID. */
export const ensureStoredTask = (state: TasksState, task: TaskData, briefDate: string | null = null): StoredTask => {
	const store = state.read();
	const byId = store.items.find((item) => item.id === task.id);
	if (byId !== undefined) return byId;
	if (task.fingerprint !== null) {
		const byFingerprint = store.items.find(
			(item) => item.fingerprint === task.fingerprint && item.status !== "done" && item.status !== "dropped",
		);
		if (byFingerprint !== undefined) return byFingerprint;
	}
	if (task.source.kind === "native") throw new TaskRefused("task_missing");
	const kind = task.source.kind;
	const text = task.title;
	const fingerprint = task.fingerprint ?? taskFingerprint(kind, text);
	const result = state.ingest(
		[
			{
				title: task.title,
				status: task.status,
				owner: task.owner,
				due: task.due,
				line: task.source.line,
				fingerprint,
				displayRef: task.source.displayRef,
			},
		],
		{
			kind,
			path: task.source.path,
			displayRef: task.source.displayRef,
			briefDate: kind === "brief" ? briefDate : null,
		},
	);
	const created = result.items[0];
	if (created === undefined) throw new TaskRefused("task_missing");
	return created;
};

/** One item derived from a Markdown source, to store with a client-minted id. */
export interface PromoteRequest {
	readonly candidate: IngestCandidate & { readonly id: string };
	readonly source: IngestSource;
}

const PROMOTE_STATUSES: ReadonlyArray<TaskStatus> = ["todo", "doing", "waiting", "done", "dropped"];
const PROMOTE_SOURCES: ReadonlyArray<IngestSource["kind"]> = ["brief", "reminders", "register", "status-md", "meeting"];
const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown, max: number): value is string =>
	typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value);
const optionalText = (value: unknown, max: number, code: string): string | null => {
	if (value === null || value === undefined) return null;
	if (!isText(value, max)) throw new TaskRefused(code);
	return value.trim();
};

/** Validate a promote request from the sync queue or an HTTP body. The store validates the link again. */
export const parsePromote = (value: unknown): PromoteRequest => {
	if (!isRecord(value) || !isRecord(value.candidate) || !isRecord(value.source)) throw new TaskRefused("invalid_body");
	const { candidate, source } = value;
	if (typeof candidate.id !== "string" || !TASK_ID.test(candidate.id)) throw new TaskRefused("invalid_id");
	if (typeof candidate.fingerprint !== "string" || !TASK_FINGERPRINT.test(candidate.fingerprint))
		throw new TaskRefused("invalid_fingerprint");
	if (!isText(candidate.title, TASK_TITLE_MAX)) throw new TaskRefused("invalid_title");
	const status = PROMOTE_STATUSES.find((entry) => entry === candidate.status);
	if (status === undefined) throw new TaskRefused("invalid_status");
	if (
		candidate.due !== null &&
		candidate.due !== undefined &&
		!(typeof candidate.due === "string" && TASK_DAY.test(candidate.due))
	)
		throw new TaskRefused("invalid_due");
	if (typeof candidate.line !== "number" || !Number.isInteger(candidate.line) || candidate.line < 1)
		throw new TaskRefused("invalid_line");
	if (candidate.kind !== undefined && candidate.kind !== "task" && candidate.kind !== "followup")
		throw new TaskRefused("invalid_kind");
	const kind = PROMOTE_SOURCES.find((entry) => entry === source.kind);
	if (kind === undefined || !isText(source.path, 512) || !isText(source.displayRef, 96))
		throw new TaskRefused("invalid_source");
	if (
		source.briefDate !== null &&
		source.briefDate !== undefined &&
		!(typeof source.briefDate === "string" && TASK_DAY.test(source.briefDate))
	)
		throw new TaskRefused("invalid_source");
	return {
		candidate: {
			id: candidate.id,
			title: candidate.title.trim(),
			status,
			owner: optionalText(candidate.owner, TASK_OWNER_MAX, "invalid_owner"),
			due: candidate.due ?? null,
			line: candidate.line,
			fingerprint: candidate.fingerprint,
			displayRef: optionalText(candidate.displayRef, 96, "invalid_source") ?? source.displayRef,
			...(candidate.kind === undefined ? {} : { kind: candidate.kind }),
			waitingOn: optionalText(candidate.waitingOn, TASK_WAITING_ON_MAX, "invalid_waiting_on"),
			link: optionalText(candidate.link, TASK_LINK_MAX, "invalid_link"),
			project: optionalText(candidate.project, TASK_PROJECT_MAX, "invalid_project"),
		},
		source: { kind, path: source.path, displayRef: source.displayRef, briefDate: source.briefDate ?? null },
	};
};

/**
 * Store one derived item under its client-minted id and keep its source. An
 * item with the same id, or an open item with the same fingerprint, is returned
 * as it is and nothing is written. The store's ingest rules apply to the rest,
 * so the result can be an existing item with a different id.
 */
export const promoteTask = (
	state: TasksState,
	request: PromoteRequest,
	expectedRevision?: number,
): { readonly item: StoredTask; readonly created: boolean } =>
	state.runExclusive(() => {
		const store = state.read();
		if (expectedRevision !== undefined && store.revision !== expectedRevision)
			throw new TaskRefused("stale_revision");
		const existing =
			store.items.find((item) => item.id === request.candidate.id) ??
			store.items.find(
				(item) =>
					item.fingerprint === request.candidate.fingerprint &&
					item.status !== "done" &&
					item.status !== "dropped",
			);
		if (existing !== undefined) return { item: existing, created: false };
		const result = state.ingest([request.candidate], request.source);
		const item = result.items[0];
		if (item === undefined) throw new TaskRefused("task_missing");
		return { item, created: result.created === 1 };
	});
