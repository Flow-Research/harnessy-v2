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

import { fathomLink, isFathomNoteFingerprint } from "../tasks/meeting-followups.ts";
import type { FathomImportEnvelope } from "./ingest.ts";
import { extractNextSteps, type NextStep, type NextStepsOptions } from "./next-steps.ts";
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
	/**
	 * The email addresses of the user for one account label, in lower case: the
	 * account's own address and `fathom.owner_emails`. With one or more, the
	 * recorder of a meeting is the user only when `recorded_by.email` is one of
	 * them. With none (or no function), the recorder is taken as the user and
	 * the receipt counts the note in `recorderAssumed`.
	 */
	readonly ownerEmails?: (account: string) => ReadonlyArray<string>;
	/** Names that are always an owner in a Next Steps line (`fathom.known_names`). */
	readonly knownNames?: ReadonlyArray<string>;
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
	/**
	 * `recorded_by.name` of the payload, when the recorder is the user: the email
	 * of the recorder is one of the user's addresses, or no address is known.
	 * Null for a meeting that another person recorded.
	 */
	readonly recorder: string | null;
	/** `verified`: by email. `assumed`: no address was known. `other`: another person. `none`: no recorder. */
	readonly recorderCheck: "verified" | "assumed" | "other" | "none";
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
	/** Notes whose recorder was taken as the user with no email to check it. */
	readonly recorderAssumed: number;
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

/** One line: a title with a line break cannot write a second metadata line. */
const titleOf = (payload: Record<string, unknown>): string =>
	oneLine(String(payload.meeting_title ?? payload.title ?? ""), 300) ||
	oneLine(`Fathom Meeting ${payload.recording_id}`, 300) ||
	"Fathom meeting";

const participantsOf = (payload: Record<string, unknown>): ReadonlyArray<string> =>
	Array.isArray(payload.calendar_invitees)
		? payload.calendar_invitees
				.map((item) =>
					item && typeof item === "object"
						? oneLine(String((item as Record<string, unknown>).name ?? ""), 120)
						: "",
				)
				.filter(Boolean)
		: [];

const summaryOf = (payload: Record<string, unknown>): string =>
	payload.default_summary && typeof payload.default_summary === "object"
		? String((payload.default_summary as Record<string, unknown>).markdown_formatted ?? "").trim()
		: "";

const httpsUrl = (value: unknown): string | null => {
	if (typeof value !== "string" || value.length > 2048 || !URL.canParse(value)) return null;
	// A space or a control character is not in an address that this code writes to a note.
	if (/[\s\p{Cc}\p{Cf}]/u.test(value)) return null;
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
		// "(owner:" marks the owner in the note line, so it is not kept inside a name.
		const owner = typeof assignee.name === "string" ? oneLine(assignee.name.replaceAll("(owner:", "(owner"), 64) : "";
		items.push({ text, owner: owner.length > 0 ? owner : null, completed: item.completed === true });
		if (items.length >= 50) break;
	}
	return items;
};

/**
 * One action item as a note line. An item with no owner whose own text ends
 * with "(owner: …)" gets the empty mark ` (owner: )`, so a reader does not
 * take the end of the text for an owner.
 */
const actionItemLine = (item: FathomActionItem): string => {
	const mark =
		item.owner !== null
			? ` (owner: ${item.owner})`
			: item.text.endsWith(")") && item.text.includes(" (owner: ")
				? " (owner: )"
				: "";
	return `- [${item.completed ? "x" : " "}] ${item.text}${mark}`;
};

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
export const noteNextSteps = (
	content: string,
	date: string | null,
	options: NextStepsOptions = {},
): ReadonlyArray<NextStep> => {
	const lines = content.split(/\r?\n/u);
	const { summary, actions } = noteSections(lines);
	if (summary < 0) return [];
	return extractNextSteps(lines.slice(summary + 1, actions < 0 ? lines.length : actions).join("\n"), date, {
		knownNames: options.knownNames,
	}).map((step) => ({ ...step, line: step.line + summary + 1 }));
};

/** The route for one Fathom payload, scored on the same fields the import writes. */
export const routeFathomPayload = (rules: MeetingRouteRules, payload: Record<string, unknown>): MeetingRoute =>
	routeMeeting(rules, {
		title: titleOf(payload),
		participants: participantsOf(payload),
		summary: summaryOf(payload),
		actionItems: fathomActionItems(payload).map((item) => item.text),
	});

/** One line, as the note stores it and as the follow-up ids hash it. */
const fingerprintOf = (payload: Record<string, unknown>): string =>
	oneLine(`fathom:${payload.recording_id}:${String(payload.created_at ?? "")}`, 300);

/** A heading of level 2 in a summary, as the Next Steps reader knows a heading. */
const SUMMARY_LEVEL_TWO = /^[ \t]{0,3}##(?=[ \t]|$)/mu;
/** The marks of a summary heading of level 2 to 5. Bounded counts only, so one pass over each line. */
const SUMMARY_HEADING = /^([ \t]{0,3})(#{2,5})(?=[ \t]|$)/gmu;
/** Written where a summary was cut. A quote line is never read as a commitment. */
const SUMMARY_CUT_NOTICE =
	"\n\n> The import cut the summary here. The summary from Fathom is larger than a note can hold.";

const markdownFor = (
	envelope: FathomImportEnvelope,
	date: string,
	source: string,
	project: string | null | undefined,
	tags: ReadonlyArray<string>,
	actionItems: ReadonlyArray<FathomActionItem>,
	recorder: string | null,
): string => {
	const payload = envelope.payload as Record<string, unknown>;
	const title = titleOf(payload);
	const summary = summaryOf(payload);
	const participants = participantsOf(payload).join(", ");
	// A level 2 heading of the summary must go below `## Executive Summary`. Every heading of level 2 to 5
	// goes one level down with it, so a subsection (`### This week` below `## Next Steps`) stays a subsection
	// and a sibling heading stays a sibling. Level 6 is the lowest level and stays.
	const executiveSummary =
		summary.length === 0
			? `Imported Fathom meeting: ${title}.`
			: SUMMARY_LEVEL_TWO.test(summary)
				? summary.replace(SUMMARY_HEADING, "$1#$2")
				: summary;
	const projectLine = project ? `- Project: ${project}\n` : "";
	// Two lines for `capture-note`: the recording link (or "none") and the recorder, as the poll used them.
	const captureLines = `- Recording: ${fathomLink(shareUrlOf(payload)) ?? "none"}\n${recorder === null ? "" : `- Recorded By: ${recorder}\n`}`;
	const note = (body: string): string =>
		`# ${title}\n\n## Metadata\n\n- Date: ${date}\n- Source Type: fathom\n- Source Ref: ${oneLine(`fathom:${payload.recording_id}`, 200)}\n${projectLine}- Participants: ${participants || "Unknown"}\n- Tags: ${["fathom", ...tags].join(", ")}\n- Fingerprint: ${fingerprintOf(payload)}\n${captureLines}\n## Executive Summary\n\n${body}\n\n${actionItemsMarkdown(actionItems)}<!-- Imported by Harnessy V2 from ${source}. -->\n`;
	const whole = note(executiveSummary);
	const excess = Buffer.byteLength(whole, "utf8") - FATHOM_NOTE_MAX_BYTES;
	if (excess <= 0) return whole;
	// `parseFathomNote` refuses a larger file, so the summary is cut: at a character, and at the end of a line
	// when there is one. The Action Items section and the metadata stay whole.
	const bytes = Buffer.from(executiveSummary, "utf8");
	let keep = Math.max(0, bytes.length - excess - Buffer.byteLength(SUMMARY_CUT_NOTICE, "utf8"));
	while (keep > 0 && (bytes[keep]! & 0xc0) === 0x80) keep -= 1;
	const kept = bytes.subarray(0, keep).toString("utf8");
	const lineEnd = kept.lastIndexOf("\n");
	return note(`${(lineEnd > 0 ? kept.slice(0, lineEnd) : kept).trimEnd()}${SUMMARY_CUT_NOTICE}`);
};

const shareUrlOf = (payload: Record<string, unknown>): string | null =>
	httpsUrl(payload.share_url) ?? httpsUrl(payload.url);

/**
 * The recorder of the meeting (`recorded_by`), and whether the recorder is the
 * user. On a team plan a poll also lists the meetings that a colleague
 * recorded, so the name counts only when the email is one of the user's.
 */
const recorderOf = (
	payload: Record<string, unknown>,
	emails: ReadonlyArray<string>,
): Pick<ImportedFathomNote, "recorder" | "recorderCheck"> => {
	const by = payload.recorded_by && typeof payload.recorded_by === "object" ? payload.recorded_by : {};
	const field = (key: string): string => {
		const value = (by as Record<string, unknown>)[key];
		return typeof value === "string" ? oneLine(value, key === "name" ? 64 : 254) : "";
	};
	const name = field("name");
	if (name.length === 0) return { recorder: null, recorderCheck: "none" };
	const known = emails.map((email) => email.trim().toLowerCase()).filter((email) => email.length > 0);
	if (known.length === 0) return { recorder: name, recorderCheck: "assumed" };
	return known.includes(field("email").toLowerCase())
		? { recorder: name, recorderCheck: "verified" }
		: { recorder: null, recorderCheck: "other" };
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
	let recorderAssumed = 0;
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
		const project = oneLine((route === null ? options.project : route.project) ?? "", 200) || null;
		const recorded = recorderOf(payload, options.ownerEmails?.(envelope.account) ?? []);
		const directory = join(sourceRoot, date.slice(0, 4), month);
		const destination = join(directory, filename);
		if (existsSync(destination) || planned.has(destination)) {
			existing += 1;
			continue;
		}
		const content = markdownFor(
			envelope,
			date,
			source,
			project,
			route?.aliasTags ?? [],
			actionItems,
			recorded.recorder,
		);
		// The parts other than the summary are too large: capture could never read this note, so it is not written.
		if (Buffer.byteLength(content, "utf8") > FATHOM_NOTE_MAX_BYTES) {
			skipped += 1;
			continue;
		}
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
			...recorded,
			actionItems: actionItems.map((item, index) => ({ ...item, line: lines[index]! })),
			// Read from the note text, so a later `capture-note` on the file gives the same items.
			nextSteps: noteNextSteps(content, date, options),
		});
		if (recorded.recorderCheck === "assumed") recorderAssumed += 1;
		imported += 1;
		if (imported >= Math.max(1, Math.min(100, options.limit ?? 100))) break;
	}
	return { imported, existing, skipped, paths, notes, recorderAssumed };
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

/** A note file larger than this is not a note that the import wrote: the import cuts a summary to stay below it. */
export const FATHOM_NOTE_MAX_BYTES = 2 * 1024 * 1024;
/** A summary link to the recording: the share address, then the query or the end of the link. */
const SUMMARY_SHARE_LINK = /\]\((https:\/\/fathom\.video\/share\/[A-Za-z0-9_-]{1,200})[?)]/u;

/**
 * One line that `actionItemLine` wrote: `- [ ] text` or `- [x] text (owner: Name)`.
 * The owner is the text after the last " (owner: ", so a text that holds such
 * words itself keeps them. The empty mark ` (owner: )` means "no owner"; the
 * import writes it when the text of an item with no owner ends with "(owner:
 * …)". A note from before that mark can hold such a text with no mark, and
 * then the end of the text is read as the owner.
 */
const parseActionItemLine = (line: string): FathomActionItem | null => {
	if (!line.startsWith("- [ ] ") && !line.startsWith("- [x] ")) return null;
	const rest = line.slice(6);
	const at = rest.endsWith(")") ? rest.lastIndexOf(" (owner: ") : -1;
	const owner = at < 0 ? "" : rest.slice(at + 9, -1).trim();
	// ` (owner: )` is the mark for "no owner" on a text that itself ends with "(owner: …)".
	const marked = at >= 0 && owner.length <= 64;
	const text = marked ? rest.slice(0, at) : rest;
	if (text.trim().length === 0) return null;
	return { text, owner: marked && owner.length > 0 ? owner : null, completed: line[3] === "x" };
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
export const parseFathomNote = (content: string, options: NextStepsOptions = {}): ParsedFathomNote | null => {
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
		!isFathomNoteFingerprint(fingerprint) ||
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
	const project = oneLine(field("Project") ?? "", 200);
	const recording = field("Recording");
	const recorder = oneLine(field("Recorded By") ?? "", 64);
	return {
		title: title.length > 0 ? title : "Fathom meeting",
		date,
		project: project.length === 0 ? null : project,
		fingerprint,
		// A note with a `Recording:` line has its link there ("none" for no link). An older note has the summary link.
		shareUrl: fathomLink(recording ?? linked ?? null),
		recorder: recorder.length > 0 ? recorder : null,
		actionItems,
		nextSteps: noteNextSteps(content, date, options),
	};
};
