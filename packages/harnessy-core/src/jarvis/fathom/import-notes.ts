import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	linkSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { fathomLink } from "../tasks/meeting-followups.ts";
import type { FathomImportEnvelope } from "./ingest.ts";
import { extractNextSteps, type NextStep } from "./next-steps.ts";
import { type MeetingRoute, type MeetingRouteRules, routeMeeting } from "./routes.ts";

export interface FathomNoteImportOptions {
	readonly accounts?: ReadonlyArray<string>;
	/** `Project:` for every note when `routing` is absent. */
	readonly project?: string | null;
	readonly inboxRoot: string;
	/** The one meetings folder (`flow/meetings`). Every note is written here. */
	readonly sourceRoot: string;
	/**
	 * Set each note's `Project:` tag (and alias tags) from the route rules. The
	 * folder never changes: publication reads only `sourceRoot` and publishes a
	 * note only when its `Project:` tag is the configured project.
	 */
	readonly routing?: MeetingRouteRules;
	readonly now?: Date;
	readonly lookbackHours?: number;
	readonly limit?: number;
	/** Write no note and no folder. The receipt lists the notes that an import would write. */
	readonly dryRun?: boolean;
	/** Envelopes that are not in the inbox, for a dry run that fetched them without a write. */
	readonly extraEnvelopes?: ReadonlyArray<{ readonly source: string; readonly envelope: FathomImportEnvelope }>;
}

/** One open or completed Fathom action item, as written to `## Action Items`. */
export interface FathomActionItem {
	readonly text: string;
	readonly owner: string | null;
	readonly completed: boolean;
}

/** A note written by this import, with what follow-up ingest needs. */
export interface ImportedFathomNote {
	readonly path: string;
	readonly project: string | null;
	readonly route: MeetingRoute | null;
	readonly title: string;
	readonly date: string;
	readonly fingerprint: string;
	readonly shareUrl: string | null;
	/** `recorded_by.name` of the payload: the person whose Fathom account recorded the meeting. */
	readonly recorder: string | null;
	/** With the 1-based line of each item in the written note. */
	readonly actionItems: ReadonlyArray<FathomActionItem & { readonly line: number }>;
	/** The commitments under "Next Steps" in the summary, with the line of each in the written note. */
	readonly nextSteps: ReadonlyArray<NextStep>;
}

export interface FathomNoteImportReceipt {
	readonly imported: number;
	readonly existing: number;
	readonly skipped: number;
	readonly paths: ReadonlyArray<string>;
	readonly notes: ReadonlyArray<ImportedFathomNote>;
}

const safeSlug = (value: string) =>
	value
		.normalize("NFKD")
		.replace(/[^\p{Letter}\p{Number}]+/gu, "-")
		.replace(/^-+|-+$/g, "")
		.toLowerCase()
		.slice(0, 96) || "fathom-meeting";

const isoDate = (payload: Record<string, unknown>): string | null => {
	for (const key of ["recording_start_time", "scheduled_start_time", "created_at"]) {
		const value = payload[key];
		if (typeof value !== "string") continue;
		const date = new Date(value);
		if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
	}
	return null;
};

const oneLine = (value: string, max: number): string =>
	value
		.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim()
		.slice(0, max);

const titleOf = (payload: Record<string, unknown>): string =>
	String(payload.meeting_title ?? payload.title ?? `Fathom Meeting ${payload.recording_id}`).trim();

const participantsOf = (payload: Record<string, unknown>): ReadonlyArray<string> =>
	Array.isArray(payload.calendar_invitees)
		? payload.calendar_invitees
				.map((item) =>
					item && typeof item === "object" ? String((item as Record<string, unknown>).name ?? "").trim() : "",
				)
				.filter(Boolean)
		: [];

const summaryOf = (payload: Record<string, unknown>): string =>
	payload.default_summary && typeof payload.default_summary === "object"
		? String((payload.default_summary as Record<string, unknown>).markdown_formatted ?? "").trim()
		: "";

const httpsUrl = (value: unknown): string | null => {
	if (typeof value !== "string" || value.length > 2048 || !URL.canParse(value)) return null;
	return new URL(value).protocol === "https:" ? value : null;
};

/** Fathom `action_items`, bounded: at most 50 items of 300 characters. */
export const fathomActionItems = (payload: Record<string, unknown>): ReadonlyArray<FathomActionItem> => {
	if (!Array.isArray(payload.action_items)) return [];
	const items: FathomActionItem[] = [];
	for (const raw of payload.action_items) {
		if (!raw || typeof raw !== "object") continue;
		const item = raw as Record<string, unknown>;
		const text = oneLine(String(item.description ?? ""), 300);
		if (text.length === 0) continue;
		const assignee =
			item.assignee && typeof item.assignee === "object" ? (item.assignee as Record<string, unknown>) : {};
		const owner = typeof assignee.name === "string" ? oneLine(assignee.name, 64) : "";
		items.push({ text, owner: owner.length > 0 ? owner : null, completed: item.completed === true });
		if (items.length >= 50) break;
	}
	return items;
};

const actionItemLine = (item: FathomActionItem): string =>
	`- [${item.completed ? "x" : " "}] ${item.text}${item.owner === null ? "" : ` (owner: ${item.owner})`}`;

const actionItemsMarkdown = (items: ReadonlyArray<FathomActionItem>): string =>
	items.length === 0 ? "" : `## Action Items\n\n${items.map(actionItemLine).join("\n")}\n\n`;

/** Lines of the `## Action Items` bullets in `content`, in item order. */
const actionItemLines = (content: string, items: ReadonlyArray<FathomActionItem>): ReadonlyArray<number> => {
	const lines = content.split("\n");
	const start = lines.indexOf("## Action Items");
	return items.map((_item, index) => start + 3 + index);
};

const IMPORT_COMMENT = /^<!-- Imported by Harnessy V2 from [^>]{0,600}\. -->$/u;

/**
 * Where the parts of a written note start (line indexes, -1 when absent).
 * `actions` is the note's own `## Action Items` section: the last section of
 * the file, with only item lines, empty lines and the import comment below
 * it. A heading with these words inside the summary body is not that section.
 */
const noteSections = (
	lines: ReadonlyArray<string>,
): { readonly metadata: number; readonly summary: number; readonly actions: number } => {
	const metadata = lines.indexOf("## Metadata");
	const summary = lines.indexOf("## Executive Summary");
	const last = lines.lastIndexOf("## Action Items");
	const own =
		last > summary &&
		summary >= 0 &&
		lines
			.slice(last + 1)
			.every(
				(line) =>
					line === "" || line.startsWith("- [ ] ") || line.startsWith("- [x] ") || IMPORT_COMMENT.test(line),
			);
	return { metadata, summary, actions: own ? last : -1 };
};

/**
 * The Next Steps commitments of a written note, with the line of each in the
 * note. Only the text between `## Executive Summary` and `## Action Items` is
 * read, so the title and the metadata of a note are never taken for a
 * commitment. The poll and `capture-note` both call this on the note text, so
 * they get the same items.
 */
export const noteNextSteps = (content: string, date: string | null): ReadonlyArray<NextStep> => {
	const lines = content.split(/\r?\n/u);
	const { summary, actions } = noteSections(lines);
	if (summary < 0) return [];
	return extractNextSteps(lines.slice(summary + 1, actions < 0 ? lines.length : actions).join("\n"), date).map(
		(step) => ({ ...step, line: step.line + summary + 1 }),
	);
};

/** The route for one Fathom payload, scored on the same fields the import writes. */
export const routeFathomPayload = (rules: MeetingRouteRules, payload: Record<string, unknown>): MeetingRoute =>
	routeMeeting(rules, {
		title: titleOf(payload),
		participants: participantsOf(payload),
		summary: summaryOf(payload),
		actionItems: fathomActionItems(payload).map((item) => item.text),
	});

const fingerprintOf = (payload: Record<string, unknown>): string =>
	`fathom:${payload.recording_id}:${String(payload.created_at ?? "")}`;

const markdownFor = (
	envelope: FathomImportEnvelope,
	date: string,
	source: string,
	project: string | null | undefined,
	tags: ReadonlyArray<string>,
	actionItems: ReadonlyArray<FathomActionItem>,
): string => {
	const payload = envelope.payload as Record<string, unknown>;
	const title = titleOf(payload);
	const summary = summaryOf(payload);
	const participants = participantsOf(payload).join(", ");
	const executiveSummary =
		summary.length > 0 ? summary.replace(/^## /gmu, "### ") : `Imported Fathom meeting: ${title}.`;
	const projectLine = project?.trim() ? `- Project: ${project.trim().replace(/[\r\n]+/gu, " ")}\n` : "";
	// Two optional lines for `capture-note`: the recording link and the recorder, as the poll used them.
	const link = shareUrlOf(payload);
	const recorder = recorderOf(payload);
	const captureLines = `${link === null || fathomLink(link) === null || /\s/u.test(link) ? "" : `- Recording: ${link}\n`}${recorder === null ? "" : `- Recorded By: ${recorder}\n`}`;
	return `# ${title}\n\n## Metadata\n\n- Date: ${date}\n- Source Type: fathom\n- Source Ref: fathom:${payload.recording_id}\n${projectLine}- Participants: ${participants || "Unknown"}\n- Tags: ${["fathom", ...tags].join(", ")}\n- Fingerprint: ${fingerprintOf(payload)}\n${captureLines}\n## Executive Summary\n\n${executiveSummary}\n\n${actionItemsMarkdown(actionItems)}<!-- Imported by Harnessy V2 from ${source}. -->\n`;
};

const shareUrlOf = (payload: Record<string, unknown>): string | null =>
	httpsUrl(payload.share_url) ?? httpsUrl(payload.url);

/** `recorded_by.name`: the owner of the Fathom account that recorded the meeting. */
const recorderOf = (payload: Record<string, unknown>): string | null => {
	const by = payload.recorded_by;
	const name = by && typeof by === "object" ? (by as Record<string, unknown>).name : undefined;
	const text = typeof name === "string" ? oneLine(name, 64) : "";
	return text.length > 0 ? text : null;
};

const pendingFiles = (root: string, accounts?: ReadonlyArray<string>): string[] => {
	if (!existsSync(root)) return [];
	const result: string[] = [];
	for (const account of readdirSync(root, { withFileTypes: true })) {
		if (!account.isDirectory() || (accounts !== undefined && !accounts.includes(account.name))) continue;
		const pending = join(root, account.name, "pending");
		if (!existsSync(pending)) continue;
		for (const entry of readdirSync(pending, { withFileTypes: true })) {
			if (entry.isFile() && entry.name.endsWith(".json")) result.push(join(pending, entry.name));
		}
	}
	return result.sort();
};

const parseEnvelope = (raw: string): FathomImportEnvelope | null => {
	const exit = Effect.runSyncExit(
		Effect.try({
			try: () => JSON.parse(raw) as FathomImportEnvelope,
			catch: () => null,
		}),
	);
	return Exit.isSuccess(exit) ? exit.value : null;
};

/** Promote only recent, verified Fathom envelopes into the canonical note source. */
export const importRecentFathomNotes = (options: FathomNoteImportOptions): FathomNoteImportReceipt => {
	const sourceRoot = resolve(options.sourceRoot);
	const inboxRoot = resolve(options.inboxRoot);
	const now = options.now ?? new Date();
	const lookbackHours = Math.max(1, Math.min(168, Math.trunc(options.lookbackHours ?? 72)));
	const floor = now.getTime() - lookbackHours * 60 * 60 * 1000;
	const paths: string[] = [];
	const notes: ImportedFathomNote[] = [];
	let imported = 0;
	let existing = 0;
	let skipped = 0;
	// Inspect every pending envelope before applying the import cap. Hash-based
	// filenames are not chronological; slicing first can starve new calls behind
	// an old backlog.
	const planned = new Set<string>();
	const sources: ReadonlyArray<{ readonly source: string; readonly read: () => FathomImportEnvelope | null }> = [
		...pendingFiles(inboxRoot, options.accounts).map((file) => ({
			source: relative(inboxRoot, file),
			read: () => parseEnvelope(readFileSync(file, "utf8")),
		})),
		...(options.extraEnvelopes ?? []).map((extra) => ({ source: extra.source, read: () => extra.envelope })),
	];
	for (const { source, read } of sources) {
		const envelope = read();
		if (envelope === null) {
			skipped += 1;
			continue;
		}
		if (envelope.verified !== true || envelope.source !== "fathom-api" || !envelope.payload?.recording_id) {
			skipped += 1;
			continue;
		}
		const date = isoDate(envelope.payload as Record<string, unknown>);
		const started = date === null ? Number.NaN : new Date(`${date}T00:00:00.000Z`).getTime();
		if (date === null || started < floor - 24 * 60 * 60 * 1000) {
			skipped += 1;
			continue;
		}
		const payload = envelope.payload as Record<string, unknown>;
		const title = titleOf(payload);
		const rawId = String(payload.recording_id);
		// Preserve existing safe filenames; provider IDs must never introduce paths.
		const recordingId = /^[A-Za-z0-9_-]{1,128}$/.test(rawId)
			? rawId
			: `~${createHash("sha256").update(rawId).digest("hex")}`;
		const dateObject = new Date(`${date}T00:00:00.000Z`);
		const month = dateObject.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
		// Keep the original filename rule: changing it would re-import old notes.
		const slugTitle = String(payload.meeting_title ?? payload.title ?? "fathom-meeting");
		const filename = `${date.slice(8)}-${safeSlug(slugTitle)}-${recordingId}.md`;
		const actionItems = fathomActionItems(payload);
		const route = options.routing === undefined ? null : routeFathomPayload(options.routing, payload);
		const project = route === null ? (options.project ?? null) : route.project;
		const directory = join(sourceRoot, date.slice(0, 4), month);
		const destination = join(directory, filename);
		if (existsSync(destination) || planned.has(destination)) {
			existing += 1;
			continue;
		}
		const content = markdownFor(envelope, date, source, project, route?.aliasTags ?? [], actionItems);
		if (options.dryRun === true) planned.add(destination);
		else {
			mkdirSync(directory, { recursive: true, mode: 0o700 });
			const temporary = `${destination}.${randomUUID()}.tmp`;
			const fd = openSync(temporary, "wx", 0o600);
			try {
				writeFileSync(fd, content);
				fsyncSync(fd);
				const linked = Effect.runSyncExit(
					Effect.try({ try: () => linkSync(temporary, destination), catch: (error) => error }),
				);
				if (Exit.isFailure(linked)) {
					const error = Cause.squash(linked.cause);
					if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
					existing += 1;
					continue;
				}
			} finally {
				closeSync(fd);
				unlinkSync(temporary);
			}
		}
		paths.push(destination);
		const lines = actionItemLines(content, actionItems);
		notes.push({
			path: destination,
			project,
			route,
			title,
			date,
			fingerprint: fingerprintOf(payload),
			shareUrl: shareUrlOf(payload),
			recorder: recorderOf(payload),
			actionItems: actionItems.map((item, index) => ({ ...item, line: lines[index]! })),
			// Read from the note text, so a later `capture-note` on the file gives the same items.
			nextSteps: noteNextSteps(content, date),
		});
		imported += 1;
		if (imported >= Math.max(1, Math.min(100, options.limit ?? 100))) break;
	}
	return { imported, existing, skipped, paths, notes };
};

/** A Fathom note file as follow-up capture needs it. Read from the Markdown that the import wrote. */
export interface ParsedFathomNote {
	readonly title: string;
	readonly date: string;
	readonly project: string | null;
	/** The `Fingerprint:` metadata line. The ids of the note's follow-ups hash it. */
	readonly fingerprint: string;
	readonly shareUrl: string | null;
	/** The `Recorded By:` metadata line. Notes written before that line have none. */
	readonly recorder: string | null;
	readonly actionItems: ReadonlyArray<FathomActionItem & { readonly line: number }>;
	readonly nextSteps: ReadonlyArray<NextStep>;
}

/** A note file larger than this is not a note that the import wrote. */
export const FATHOM_NOTE_MAX_BYTES = 2 * 1024 * 1024;
/** `fathom:<recording id>:<created_at>`, as the import writes it for a Fathom recording. */
const NOTE_FINGERPRINT = /^fathom:\d{1,20}:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
/** A summary link to the recording: the share address, then the query or the end of the link. */
const SUMMARY_SHARE_LINK = /\]\((https:\/\/fathom\.video\/share\/[A-Za-z0-9_-]{1,200})[?)]/u;

/**
 * One line that `actionItemLine` wrote: `- [ ] text` or `- [x] text (owner: Name)`.
 * The owner is the text after the last " (owner: ", so a text that holds such
 * words itself keeps them when the item has an owner. A text that ends with
 * "(owner: …)" on an item with no owner cannot be told apart in the file.
 */
const parseActionItemLine = (line: string): FathomActionItem | null => {
	if (!line.startsWith("- [ ] ") && !line.startsWith("- [x] ")) return null;
	const rest = line.slice(6);
	const at = rest.endsWith(")") ? rest.lastIndexOf(" (owner: ") : -1;
	const owner = at < 0 ? "" : rest.slice(at + 9, -1).trim();
	const text = owner.length > 0 && owner.length <= 64 ? rest.slice(0, at) : rest;
	if (text.trim().length === 0) return null;
	return { text, owner: text === rest ? null : owner, completed: line[3] === "x" };
};

/**
 * Read a note that `importRecentFathomNotes` wrote. The file is not trusted:
 * the result is null when the text is larger than 2 MB, has no `## Metadata`
 * section before `## Executive Summary`, or has no `Date:` and no
 * `Fingerprint:` of the form `fathom:<digits>:<ISO time>` in that section.
 * Without these the follow-up ids of the poll cannot be derived, so nothing is
 * captured. The link comes from the `Recording:` metadata line, or from the
 * first link of the summary that is exactly a Fathom share address; never
 * from the title.
 */
export const parseFathomNote = (content: string): ParsedFathomNote | null => {
	if (Buffer.byteLength(content, "utf8") > FATHOM_NOTE_MAX_BYTES) return null;
	const lines = content.split(/\r?\n/u);
	const sections = noteSections(lines);
	if (sections.metadata < 0 || sections.summary < sections.metadata) return null;
	const metadata = lines.slice(sections.metadata + 1, sections.summary);
	const field = (name: string): string | null => {
		const line = metadata.find((entry) => entry.startsWith(`- ${name}: `));
		return line === undefined ? null : line.slice(name.length + 4).trim();
	};
	const fingerprint = field("Fingerprint");
	const date = field("Date");
	if (
		fingerprint === null ||
		!NOTE_FINGERPRINT.test(fingerprint) ||
		date === null ||
		!/^\d{4}-\d{2}-\d{2}$/u.test(date)
	)
		return null;
	const heading = lines.slice(0, sections.metadata).find((line) => line.startsWith("# "));
	const title = oneLine((heading ?? "").slice(2), 300);
	const actionItems: Array<FathomActionItem & { readonly line: number }> = [];
	for (let index = sections.actions < 0 ? lines.length : sections.actions + 1; index < lines.length; index += 1) {
		// The import writes an item of at most 300 characters and an owner of at most 64.
		if (lines[index]!.length > 1000) continue;
		const item = parseActionItemLine(lines[index]!);
		if (item !== null) actionItems.push({ ...item, line: index + 1 });
	}
	const summaryEnd = sections.actions < 0 ? lines.length : sections.actions;
	const linked = lines
		.slice(sections.summary + 1, summaryEnd)
		.flatMap((line) => (line.length > 4000 ? [] : (SUMMARY_SHARE_LINK.exec(line)?.[1] ?? [])))[0];
	const project = field("Project");
	const recorder = oneLine(field("Recorded By") ?? "", 64);
	return {
		title: title.length > 0 ? title : "Fathom meeting",
		date,
		project: project === null || project.length === 0 ? null : project,
		fingerprint,
		shareUrl: fathomLink(field("Recording")) ?? fathomLink(linked ?? null),
		recorder: recorder.length > 0 ? recorder : null,
		actionItems,
		nextSteps: noteNextSteps(content, date),
	};
};
