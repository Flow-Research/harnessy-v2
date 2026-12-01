/**
 * Durable follow-ups from one meeting note.
 *
 * Two parts of a note give follow-ups: Fathom's own action items, and the
 * commitments under "Next Steps" in the summary. The Fathom poll calls this
 * for each note it has just written; it never scans the archive. Identity is
 * the note fingerprint plus the normalised text (and its occurrence when a
 * meeting repeats a text), so a second poll, a queued replay or the VPS copy
 * all reach the same item. A summary item hashes one more component, so it
 * never has the id of an action item with the same text.
 *
 * Rules that keep commitments safe:
 * - An item whose id or fingerprint is stored, in any status, is left alone.
 * - Nothing here closes an item. An action item that Fathom marks complete
 *   gives a suggestion for the user, never a status change.
 * - Status and fields never move from one stored row to another.
 * - A due day from the text is a candidate until the user confirms it.
 */
import { createHash } from "node:crypto";
import process from "node:process";

import { normaliseTaskText, plainText } from "../../read-model/followups.ts";
import {
	type IngestCandidate,
	type StoredTask,
	TASK_DAY,
	TASK_FINGERPRINT,
	TASK_ID,
	TASK_LINK_MAX,
	TASK_OWNER_MAX,
	TASK_PROJECT_MAX,
	TASK_TITLE_MAX,
	TASK_WAITING_ON_MAX,
	TaskRefused,
	type TasksState,
	taskFingerprint,
} from "./store.ts";

/** Action items from one note, at most. This is also the largest batch that an older service accepts. */
export const MEETING_ACTION_ITEMS_MAX = 50;
/** Next Steps commitments from one note, at most. */
export const MEETING_SUMMARY_ITEMS_MAX = 30;
export const MEETING_FOLLOWUP_BATCH_MAX = MEETING_ACTION_ITEMS_MAX + MEETING_SUMMARY_ITEMS_MAX;
/** The service capability that a batch with Next Steps items or the newer item fields needs. */
export const MEETING_NEXT_STEPS_CAPABILITY = "meeting-next-steps";

export interface MeetingFollowupNote {
	readonly path: string;
	readonly project: string | null;
	readonly title: string;
	readonly date: string;
	/** The note's `Fingerprint:` metadata, for example `fathom:123:2026-11-27T09:00:00Z`. */
	readonly fingerprint: string;
	readonly shareUrl: string | null;
	readonly actionItems: ReadonlyArray<{
		readonly text: string;
		readonly owner: string | null;
		readonly completed: boolean;
		/** 1-based line of the item in the note. */
		readonly line: number;
	}>;
	/** The commitments under "Next Steps" in the summary, as `extractNextSteps` returns them. */
	readonly nextSteps?: ReadonlyArray<{
		readonly text: string;
		readonly owner: string | null;
		readonly due: string | null;
		readonly dueText: string | null;
		readonly occurrence: number;
		readonly line: number;
	}>;
}

export interface MeetingFollowupItem {
	readonly id: string;
	readonly title: string;
	readonly owner: string | null;
	readonly line: number;
	readonly fingerprint: string;
	readonly link: string | null;
	readonly project: string | null;
	/** `action`: a Fathom action item. `summary`: a Next Steps commitment. Absent in the older batch shape. */
	readonly captureKind?: "action" | "summary";
	/** `waiting` when another person owns the item. Absent in the older batch shape, which means `todo`. */
	readonly status?: "todo" | "waiting";
	readonly waitingOn?: string;
	/** A day from the text of the commitment. The user has not confirmed it. */
	readonly due?: string;
	readonly dueAuthority?: "candidate";
}

/** One note's follow-ups: the unit that is applied locally, queued and sent to the VPS. */
export interface MeetingFollowupBatch {
	readonly path: string;
	readonly displayRef: string;
	readonly items: ReadonlyArray<MeetingFollowupItem>;
}

export interface MeetingFollowupResult {
	readonly created: number;
	readonly existing: number;
	readonly items: ReadonlyArray<StoredTask>;
}

export interface MeetingFollowupOptions {
	/**
	 * False gives the batch shape from before Next Steps capture: action items
	 * only, every item `todo`, no capture kind. Default true.
	 */
	readonly nextSteps?: boolean;
	/** Names that mean the user in an owner text. Default: `defaultMeetingOwnerNames()`. */
	readonly ownerNames?: ReadonlyArray<string>;
}

/** What one note gives, with the detail that a dry run prints. Nothing here reads or writes the store. */
export interface MeetingFollowupPlan {
	readonly batch: MeetingFollowupBatch;
	/** The date phrase behind each `due`, by item id. */
	readonly dueText: Readonly<Record<string, string>>;
	/** Next Steps commitments left out because an action item of the same note states them. */
	readonly duplicates: ReadonlyArray<{
		readonly text: string;
		readonly owner: string | null;
		readonly line: number;
		/** The id of the action-item follow-up that stands for this commitment. */
		readonly sameAs: string;
	}>;
	/**
	 * Action items that Fathom marked complete. `actionId` is the id that the
	 * action item has when it is stored; `summaryId` is the Next Steps item of
	 * this batch with the same text, when there is one. They become suggestions.
	 */
	readonly completed: ReadonlyArray<{
		readonly text: string;
		readonly actionId: string;
		readonly summaryId: string | null;
	}>;
}

/** A UUID (version 8, RFC 9562) derived from the fingerprint, so every copy mints the same id. */
export const meetingFollowupId = (fingerprint: string): string => {
	const hex = createHash("sha256").update(`harnessy-meeting-followup\0${fingerprint}`).digest("hex").slice(0, 32);
	const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/**
 * The fingerprint of a Next Steps item. An action-item fingerprint hashes a
 * text that starts with `meeting\0`; this one starts with `meeting-summary\0`,
 * so the two can never be equal for the same text in the same note.
 */
export const meetingSummaryFingerprint = (noteFingerprint: string, text: string, occurrence: number): string =>
	createHash("sha256")
		.update(
			`meeting-summary\0${normaliseTaskText(text)}${occurrence === 0 ? "" : `\0${occurrence}`}\0${normaliseTaskText(noteFingerprint)}`,
		)
		.digest("hex");

/**
 * Names that mean the user: `HARNESSY_TASKS_OWNER_NAMES` (comma-separated),
 * else the login name from `FLOW_USER` or `USER`.
 */
export const defaultMeetingOwnerNames = (env: NodeJS.ProcessEnv = process.env): ReadonlyArray<string> => {
	const listed = (env.HARNESSY_TASKS_OWNER_NAMES ?? "")
		.split(",")
		.map((name) => name.trim())
		.filter((name) => name.length > 0);
	if (listed.length > 0) return listed;
	const login = (env.FLOW_USER ?? env.USER ?? "").trim();
	return login.length === 0 ? [] : [login];
};

/** Lower case, accents and punctuation removed, one space between words. */
const fold = (value: string): string =>
	value
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();

const withoutBrackets = (value: string): string => value.replace(/\([^()]*\)/gu, " ");

/**
 * True when `owner` names the user: the folded texts are equal, or the owner
 * is one word and is the first word of a configured name of several words
 * ("Ada" for the configured name "Ada Obi"). Nothing else matches: a
 * configured "ada" does not claim "Ada Obi".
 */
export const ownerIsUser = (owner: string, ownerNames: ReadonlyArray<string>): boolean => {
	const own = fold(withoutBrackets(owner));
	if (own.length === 0) return false;
	return ownerNames.some((name) => {
		const configured = fold(name);
		if (configured.length === 0) return false;
		if (own === configured) return true;
		return !own.includes(" ") && configured.includes(" ") && configured.split(" ")[0] === own;
	});
};

/** An owner text that means every person in the meeting, the user too. */
const GROUP_OWNER = /^(?:all|all .+|everyone|everybody|both|team|the team|whole team|the whole team|we|us)$/u;

/**
 * `waiting` on the owner when the owner is another person. `todo` when there
 * is no owner, when the owner is the user, when a joined owner ("A & B", "A
 * and B") includes the user, and when the owner is the whole group ("All").
 */
export const meetingFollowupStatus = (
	owner: string | null,
	ownerNames: ReadonlyArray<string>,
): { readonly status: "todo" | "waiting"; readonly waitingOn?: string } => {
	if (owner === null || owner.trim().length === 0) return { status: "todo" };
	// One pass with no optional whitespace around the separators; each part is trimmed after the split.
	const parts = owner
		.slice(0, TASK_WAITING_ON_MAX)
		.replace(/\s+/gu, " ")
		.split(/[&+/,]| and /iu)
		.filter((part) => part.trim().length > 0);
	if (ownerIsUser(owner, ownerNames) || parts.some((part) => ownerIsUser(part, ownerNames))) return { status: "todo" };
	if (GROUP_OWNER.test(fold(withoutBrackets(owner)))) return { status: "todo" };
	return { status: "waiting", waitingOn: owner.trim().slice(0, TASK_WAITING_ON_MAX) };
};

const MONTH_NUMBERS: Readonly<Record<string, number>> = {
	january: 1,
	jan: 1,
	february: 2,
	feb: 2,
	march: 3,
	mar: 3,
	april: 4,
	apr: 4,
	may: 5,
	june: 6,
	jun: 6,
	july: 7,
	jul: 7,
	august: 8,
	aug: 8,
	september: 9,
	sept: 9,
	sep: 9,
	october: 10,
	oct: 10,
	november: 11,
	nov: 11,
	december: 12,
	dec: 12,
};

/** The text that two statements of one commitment share: no owner name at the start, no leading "to". */
const commitmentKey = (text: string, owner: string | null): string => {
	let key = fold(plainText(text));
	const name = owner === null ? "" : fold(withoutBrackets(owner));
	for (const lead of [name, name.split(" ")[0] ?? ""]) {
		if (lead.length > 0 && key.startsWith(`${lead} `)) {
			key = key.slice(lead.length + 1);
			break;
		}
	}
	return key.replace(/^(?:to|will) /u, "");
};

const numbersOf = (key: string): string => [...new Set(key.match(/\p{N}+/gu) ?? [])].sort().join(" ");
const monthsOf = (key: string): string =>
	[...new Set(key.split(" ").flatMap((word) => MONTH_NUMBERS[word] ?? []))].sort((a, b) => a - b).join(" ");

/**
 * Two owners can be one person when either is unknown, the names are equal,
 * or one is a single first name that starts the other ("Ada" and "Ada Obi").
 * Two different full names are two people.
 */
export const ownersCompatible = (a: string | null, b: string | null): boolean => {
	if (a === null || b === null) return true;
	const left = fold(withoutBrackets(a)).split(" ").filter(Boolean);
	const right = fold(withoutBrackets(b)).split(" ").filter(Boolean);
	if (left.length === 0 || right.length === 0) return true;
	if (left.join(" ") === right.join(" ")) return true;
	if (left.length === 1) return right[0] === left[0];
	if (right.length === 1) return left[0] === right[0];
	return false;
};

type Commitment = { readonly text: string; readonly owner: string | null };

/** Equal after normalising, with the same numbers, the same months and owners that can be one person. */
const equalCommitment = (a: Commitment, b: Commitment): boolean => {
	if (!ownersCompatible(a.owner, b.owner)) return false;
	const left = commitmentKey(a.text, a.owner);
	const right = commitmentKey(b.text, b.owner);
	if (left.length === 0 || numbersOf(left) !== numbersOf(right) || monthsOf(left) !== monthsOf(right)) return false;
	return left === right;
};

/** A contained text must have this many characters before "one text contains the other" counts. */
export const MEETING_CONTAINED_TEXT_MIN = 20;

/**
 * True when the Next Steps line `step` states nothing more than the action
 * item `action`: the two are equal after normalising (case, punctuation,
 * whitespace, an owner name at the start, a leading "to"), or the action text
 * holds the step text as whole words and the step text has at least 20
 * characters. A step that holds the action text and more words ("… and book
 * the call") can state a second commitment, so it is kept. Never true when
 * the texts name different numbers or different months, or when the owners
 * are two different people. In doubt the answer is false: two visible items
 * are better than one lost commitment.
 */
export const sameCommitment = (action: Commitment, step: Commitment): boolean => {
	if (equalCommitment(action, step)) return true;
	if (!ownersCompatible(action.owner, step.owner)) return false;
	const long = commitmentKey(action.text, action.owner);
	const short = commitmentKey(step.text, step.owner);
	if (numbersOf(long) !== numbersOf(short) || monthsOf(long) !== monthsOf(short)) return false;
	return short.length >= MEETING_CONTAINED_TEXT_MIN && ` ${long} `.includes(` ${short} `);
};

const boundedOwner = (owner: string | null): string | null =>
	owner === null || owner.trim().length === 0 ? null : owner.trim().slice(0, TASK_OWNER_MAX);

/**
 * Everything one note gives: action items first, then Next Steps commitments
 * that no action item of the note states. One action item stands for at most
 * one Next Steps commitment.
 */
export const meetingFollowupPlan = (
	note: MeetingFollowupNote,
	options: MeetingFollowupOptions = {},
): MeetingFollowupPlan => {
	const current = options.nextSteps !== false;
	const ownerNames = options.ownerNames ?? defaultMeetingOwnerNames();
	const link = note.shareUrl;
	const project = note.project === null ? null : note.project.slice(0, TASK_PROJECT_MAX);
	const seen = new Map<string, number>();
	const items: MeetingFollowupItem[] = [];
	const dueText: Record<string, string> = {};
	const duplicates: Array<MeetingFollowupPlan["duplicates"][number]> = [];
	const actions: Array<{
		readonly id: string;
		readonly action: MeetingFollowupNote["actionItems"][number];
		used: boolean;
	}> = [];
	for (const action of note.actionItems) {
		const key = normaliseTaskText(action.text);
		if (key.length === 0) continue;
		const occurrence = seen.get(key) ?? 0;
		seen.set(key, occurrence + 1);
		const fingerprint = taskFingerprint("meeting", action.text, occurrence, note.fingerprint);
		const id = meetingFollowupId(fingerprint);
		actions.push({ id, action, used: false });
		if (action.completed) continue;
		if (items.length >= MEETING_ACTION_ITEMS_MAX) break;
		const owner = action.owner === null ? null : action.owner.slice(0, TASK_OWNER_MAX);
		items.push({
			id,
			title: action.text.slice(0, TASK_TITLE_MAX),
			owner,
			line: action.line,
			fingerprint,
			link,
			project,
			// Fathom gives an action item no due date, so there is none here.
			...(current ? { captureKind: "action" as const, ...meetingFollowupStatus(owner, ownerNames) } : {}),
		});
	}
	const stored = new Set(items.map((item) => item.id));
	const completed: Array<{ text: string; actionId: string; summaryId: string | null }> = actions
		.filter((entry) => entry.action.completed)
		.map((entry) => ({ text: entry.action.text, actionId: entry.id, summaryId: null }));
	let summaryCount = 0;
	for (const step of current ? (note.nextSteps ?? []) : []) {
		if (summaryCount >= MEETING_SUMMARY_ITEMS_MAX) break;
		if (normaliseTaskText(step.text).length === 0) continue;
		const owner = boundedOwner(step.owner);
		const same = actions.find(
			(entry) => !entry.used && stored.has(entry.id) && sameCommitment(entry.action, { text: step.text, owner }),
		);
		if (same !== undefined) {
			same.used = true;
			duplicates.push({ text: step.text, owner, line: step.line, sameAs: same.id });
			// Fathom gave the action item no owner and the summary names one: the follow-up takes that owner.
			const at = items.findIndex((item) => item.id === same.id);
			if (same.action.owner === null && owner !== null && at >= 0) {
				const { status: _status, waitingOn: _waitingOn, ...rest } = items[at]!;
				items[at] = { ...rest, owner, ...meetingFollowupStatus(owner, ownerNames) };
			}
			continue;
		}
		const fingerprint = meetingSummaryFingerprint(note.fingerprint, step.text, step.occurrence);
		const id = meetingFollowupId(fingerprint);
		const due = step.due !== null && TASK_DAY.test(step.due) ? step.due : null;
		items.push({
			id,
			title: step.text.slice(0, TASK_TITLE_MAX),
			owner,
			line: step.line,
			fingerprint,
			link,
			project,
			captureKind: "summary",
			...meetingFollowupStatus(owner, ownerNames),
			...(due === null ? {} : { due, dueAuthority: "candidate" as const }),
		});
		summaryCount += 1;
		if (due !== null && step.dueText !== null) dueText[id] = step.dueText;
		// The same words as an action item that Fathom marked complete: the item stays open and gets a suggestion.
		const done = completed.find(
			(entry) =>
				entry.summaryId === null && equalCommitment({ text: entry.text, owner: null }, { text: step.text, owner }),
		);
		if (done !== undefined) done.summaryId = id;
	}
	return {
		batch: { path: note.path, displayRef: `meeting ${note.date} ${note.title}`.slice(0, 96), items },
		dueText,
		duplicates,
		completed,
	};
};

/** The batch for one note: open action items, then Next Steps commitments, in note order. */
export const meetingFollowupBatch = (
	note: MeetingFollowupNote,
	options: MeetingFollowupOptions = {},
): MeetingFollowupBatch => meetingFollowupPlan(note, options).batch;

/** True when the batch carries Next Steps items or item fields that only a newer service stores. */
export const meetingBatchNeedsNextSteps = (batch: MeetingFollowupBatch): boolean =>
	batch.items.length > MEETING_ACTION_ITEMS_MAX ||
	batch.items.some((item) =>
		[item.captureKind, item.status, item.waitingOn, item.due, item.dueAuthority].some(
			(value) => value !== undefined && value !== null,
		),
	);

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);
const control = /[\p{Cc}\p{Cf}]/u;
const text = (value: unknown, max: number): value is string =>
	typeof value === "string" && value.trim().length > 0 && value.length <= max && !control.test(value);
const optional = (value: unknown, max: number, code: string): string | null => {
	if (value === null || value === undefined) return null;
	if (!text(value, max)) throw new TaskRefused(code);
	return value;
};

/** Validate a batch from the queue or the HTTP body. The store validates the link again. */
export const parseMeetingFollowupBatch = (value: unknown): MeetingFollowupBatch => {
	if (!isRecord(value) || !text(value.path, 512) || !text(value.displayRef, 96) || !Array.isArray(value.items))
		throw new TaskRefused("invalid_body");
	if (value.items.length === 0 || value.items.length > MEETING_FOLLOWUP_BATCH_MAX)
		throw new TaskRefused("invalid_body");
	const items = value.items.map((raw): MeetingFollowupItem => {
		if (!isRecord(raw)) throw new TaskRefused("invalid_body");
		if (typeof raw.id !== "string" || !TASK_ID.test(raw.id)) throw new TaskRefused("invalid_id");
		if (typeof raw.fingerprint !== "string" || !TASK_FINGERPRINT.test(raw.fingerprint))
			throw new TaskRefused("invalid_fingerprint");
		if (raw.id !== meetingFollowupId(raw.fingerprint)) throw new TaskRefused("invalid_id");
		if (!text(raw.title, TASK_TITLE_MAX)) throw new TaskRefused("invalid_title");
		if (!Number.isInteger(raw.line) || (raw.line as number) < 1) throw new TaskRefused("invalid_line");
		const given = (key: string): boolean => raw[key] !== undefined && raw[key] !== null;
		if (given("captureKind") && raw.captureKind !== "action" && raw.captureKind !== "summary")
			throw new TaskRefused("invalid_body");
		if (given("status") && raw.status !== "todo" && raw.status !== "waiting") throw new TaskRefused("invalid_status");
		if (given("waitingOn") && !text(raw.waitingOn, TASK_WAITING_ON_MAX)) throw new TaskRefused("invalid_waiting_on");
		if (given("due") && (typeof raw.due !== "string" || !TASK_DAY.test(raw.due)))
			throw new TaskRefused("invalid_due");
		// A captured day is never confirmed here. Only the user confirms a day, with an edit.
		if (given("dueAuthority") && (raw.dueAuthority !== "candidate" || !given("due")))
			throw new TaskRefused("invalid_due_authority");
		return {
			id: raw.id,
			title: raw.title.trim(),
			owner: optional(raw.owner, TASK_OWNER_MAX, "invalid_owner"),
			line: raw.line as number,
			fingerprint: raw.fingerprint,
			link: optional(raw.link, TASK_LINK_MAX, "invalid_link"),
			project: optional(raw.project, TASK_PROJECT_MAX, "invalid_project"),
			...(given("captureKind") ? { captureKind: raw.captureKind as "action" | "summary" } : {}),
			...(given("status") ? { status: raw.status as "todo" | "waiting" } : {}),
			...(given("waitingOn") ? { waitingOn: (raw.waitingOn as string).trim() } : {}),
			...(given("due") ? { due: raw.due as string, dueAuthority: "candidate" as const } : {}),
		};
	});
	return { path: value.path, displayRef: value.displayRef, items };
};

/**
 * Add the batch's new follow-ups in one locked write. An item whose id or
 * fingerprint is already stored, in any status, is left alone: a resolved
 * follow-up is never reopened and an open one is never duplicated.
 */
export const applyMeetingFollowupBatch = (
	state: TasksState,
	batch: MeetingFollowupBatch,
	expectedRevision?: number,
): MeetingFollowupResult =>
	state.runExclusive(() => {
		const store = state.read();
		if (expectedRevision !== undefined && store.revision !== expectedRevision)
			throw new TaskRefused("stale_revision");
		const ids = new Set(store.items.map((item) => item.id));
		const fingerprints = new Set(
			store.items.flatMap((item) => (item.fingerprint === null ? [] : [item.fingerprint])),
		);
		const fresh = batch.items.filter((item) => !ids.has(item.id) && !fingerprints.has(item.fingerprint));
		const existing = batch.items.length - fresh.length;
		if (fresh.length === 0) return { created: 0, existing, items: [] };
		const candidates: IngestCandidate[] = fresh.map((item) => ({
			id: item.id,
			title: item.title,
			status: item.status ?? "todo",
			owner: item.owner,
			due: item.due ?? null,
			line: item.line,
			fingerprint: item.fingerprint,
			displayRef: batch.displayRef,
			kind: "followup",
			link: item.link,
			project: item.project,
			...(item.waitingOn === undefined ? {} : { waitingOn: item.waitingOn }),
			...(item.captureKind === undefined ? {} : { captureKind: item.captureKind }),
			// A meeting item is matched by fingerprint only. A title match would give the fingerprint and the
			// source line of one stored row to another commitment with the same words.
			exactOnly: true,
		}));
		const result = state.ingest(candidates, {
			kind: "meeting",
			path: batch.path,
			displayRef: batch.displayRef,
			briefDate: null,
		});
		return { created: result.created, existing: existing + result.matched, items: result.items };
	});
