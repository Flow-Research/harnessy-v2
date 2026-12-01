/**
 * The reminder text for one slot of the day, built from a focus result.
 *
 * `buildFocus` decides which group an item is in. This module only chooses
 * which groups a slot shows, and writes the lines. It reads no file, no
 * network and no clock, and it sends nothing.
 */
import {
	FOCUS_GROUPS,
	FOCUS_WARNING_TEXT,
	type Focus,
	type FocusGroup,
	type FocusRow,
	type FocusSlot,
	shortDay,
} from "./focus.ts";

export type DigestFormat = "text" | "json";
/** At most this many item lines for each group. The rest is one "+N more" line. */
export const DIGEST_GROUP_LINES_MAX = 5;
/** The morning digest shows this many Next up items. */
export const DIGEST_NEXT_UP_LINES = 3;
/** The morning digest names this many late items that have no owner. */
export const DIGEST_LATE_NO_OWNER_LINES = 3;
/** At midday an overdue item shows only while it is at most this many days late. */
export const DIGEST_MIDDAY_OVERDUE_DAYS = 3;
/** A title is cut to this many characters (code points). */
export const DIGEST_TITLE_MAX = 80;
/** A push body has the summary and at most this many item lines. */
export const DIGEST_PUSH_LINES_MAX = 6;
/** A push body is at most this many bytes of UTF-8. */
export const DIGEST_PUSH_BYTES_MAX = 900;

export interface Digest {
	readonly slot: FocusSlot;
	/** A notification title, under 60 characters. */
	readonly title: string;
	/** One line of counts: the first line of the text. */
	readonly summary: string;
	/** True when the slot has no item to show. A midday reminder is not sent then. */
	readonly empty: boolean;
	/** The lines between the summary and the footer. */
	readonly lines: ReadonlyArray<string>;
	/** The whole plain text: summary, lines and footer. */
	readonly text: string;
	/**
	 * What a phone push sends: the title, and a body of the summary and at most
	 * 6 item lines, at most 900 bytes. It has task titles, names and reasons
	 * only: no link, no project and no source reference. A push must send this
	 * object. It must never send the JSON focus result, which has those fields.
	 */
	readonly push: { readonly title: string; readonly body: string };
	/** `text`, or the JSON document, as `format` asks. */
	readonly output: string;
}

export interface DigestOptions {
	/** Extra plain lines printed before the footer, for example a sync failure. */
	readonly notices?: ReadonlyArray<string>;
}

interface Section {
	readonly heading: string;
	/** The phrase for this section in the summary line, after the count. */
	readonly label: string;
	readonly rows: ReadonlyArray<FocusRow>;
	readonly max: number;
	/** Items that this section stands for and that are not in `rows`. */
	readonly hidden: number;
}

const section = (
	heading: string,
	label: string,
	rows: ReadonlyArray<FocusRow>,
	max = DIGEST_GROUP_LINES_MAX,
	hidden = 0,
): Section => ({ heading, label, rows, max, hidden });

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * One line of plain text from a title, at most `DIGEST_TITLE_MAX` code points.
 * The cut is between whole characters as a reader sees them, so it never
 * leaves half of an emoji or a joiner at the end.
 */
export const cutTitle = (title: string): string => {
	const clean = title
		.replace(/[\p{Cc}\u2028\u2029]/gu, " ")
		// Direction marks and the byte order mark can change how a notification shows the line.
		.replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
	if (Array.from(clean).length <= DIGEST_TITLE_MAX) return clean;
	let kept = "";
	let size = 0;
	for (const { segment } of graphemes.segment(clean)) {
		const next = Array.from(segment).length;
		if (size + next > DIGEST_TITLE_MAX - 1) break;
		kept += segment;
		size += next;
	}
	return `${kept.trimEnd()}…`;
};

const NAMED_IN_REASON: ReadonlySet<string> = new Set(["other_late", "waiting_dated", "waiting_undated"]);

/** One item line: the title, the other person when the reason does not name them, and the reason. */
export const digestLine = (row: FocusRow): string => {
	const person = row.counterparty !== null && !NAMED_IN_REASON.has(row.reasonCode) ? [row.counterparty] : [];
	return `• ${[cutTitle(row.title), ...person, row.reason].join(" · ")}`;
};

const TITLES: Readonly<Record<FocusSlot, string>> = {
	morning: "Tasks this morning",
	midday: "Tasks at midday",
	evening: "Tasks this evening",
	now: "Tasks",
};
const NOTHING: Readonly<Record<FocusSlot, string>> = {
	morning: "Nothing overdue, due today or to chase",
	midday: "Nothing due at midday",
	evening: "Nothing open for today or tomorrow",
	now: "Nothing overdue, due today or to chase",
};

/** The JSON document of a digest: the digest fields and the whole focus result. It is not for a push. */
export const digestDocument = (digest: Omit<Digest, "output">, focus: Focus) => ({
	slot: digest.slot,
	title: digest.title,
	summary: digest.summary,
	empty: digest.empty,
	lines: digest.lines,
	text: digest.text,
	push: digest.push,
	warnings: focus.warnings,
	focus,
});

const pushBody = (summary: string, lines: ReadonlyArray<string>): string => {
	const kept = [summary];
	let bytes = Buffer.byteLength(summary, "utf8");
	for (const line of lines.filter((entry) => entry.startsWith("• ")).slice(0, DIGEST_PUSH_LINES_MAX)) {
		bytes += 1 + Buffer.byteLength(line, "utf8");
		if (bytes > DIGEST_PUSH_BYTES_MAX) break;
		kept.push(line);
	}
	return kept.join("\n");
};

export const renderDigest = (
	focus: Focus,
	slot: FocusSlot,
	format: DigestFormat,
	options: DigestOptions = {},
): Digest => {
	const { groups, counts } = focus;
	const morning = slot === "morning" || slot === "now";
	const nextUp = groups.nextUp.slice(0, DIGEST_NEXT_UP_LINES);
	// The summary line counts the first three sections of each slot.
	const sections: Section[] = morning
		? [
				section("Overdue", "overdue", groups.overdue),
				section("Due today", "due today", groups.dueToday),
				section("To chase", "to chase", groups.chase),
				section(
					"Late with no owner",
					"late with no owner",
					groups.needsAttention.filter((row) => row.reasonCode === "owner_unknown_late"),
					DIGEST_LATE_NO_OWNER_LINES,
				),
				// The header counts the items shown. "+N more" counts the rest of Next up and the Later group.
				section(
					"Next up",
					"next up",
					nextUp,
					DIGEST_NEXT_UP_LINES,
					groups.nextUp.length - nextUp.length + counts.later,
				),
			]
		: slot === "midday"
			? [
					section(
						"Overdue",
						"overdue",
						groups.overdue.filter((row) => row.daysLate <= DIGEST_MIDDAY_OVERDUE_DAYS),
					),
					section("Due today", "due today", groups.dueToday),
					section(
						"New to chase",
						"new to chase",
						groups.chase.filter((row) => row.newToChase),
					),
				]
			: [
					section("Due today, still open", "due today still open", groups.dueToday),
					section("Due tomorrow", "due tomorrow", focus.dueTomorrow),
					section("To chase", "to chase", groups.chase),
				];

	const lines: string[] = [];
	for (const part of sections) {
		if (part.rows.length === 0) continue;
		const shown = part.rows.slice(0, part.max);
		const more = part.rows.length - shown.length + part.hidden;
		lines.push(`${part.heading} (${part.hidden > 0 ? shown.length : part.rows.length})`);
		for (const row of shown) lines.push(digestLine(row));
		if (more > 0) lines.push(`+${more} more`);
	}
	const empty = lines.length === 0;
	if (morning) {
		const fresh = FOCUS_GROUPS.flatMap((group) => groups[group]).filter((row) => row.isNew).length;
		if (counts.needsAttention > 0)
			lines.push(`${counts.needsAttention} ${counts.needsAttention === 1 ? "needs" : "need"} a date or an owner`);
		if (fresh > 0) lines.push(`${fresh} new since yesterday`);
	}

	const counted = sections
		.slice(0, 3)
		.filter((part) => part.rows.length > 0)
		.map((part) => `${part.rows.length} ${part.label}`);
	// The Waiting group is not listed. The morning summary gives only its count.
	const waiting = morning && counts.waiting > 0 ? [`${counts.waiting} waiting on others`] : [];
	const summary = [...(counted.length > 0 ? counted : [NOTHING[slot]]), ...waiting].join(" · ");
	const title = `${TITLES[slot]} · ${shortDay(focus.day)}`;
	const notices = [...focus.warnings.map((code) => FOCUS_WARNING_TEXT[code]), ...(options.notices ?? [])];
	const footer = `Revision ${focus.revision} · snapshot ${focus.snapshotId.slice(0, 8)}`;
	const text = [summary, ...lines, ...notices, footer].join("\n");
	const digest = { slot, title, summary, empty, lines, text, push: { title, body: pushBody(summary, lines) } };
	return {
		...digest,
		output: format === "json" ? JSON.stringify(digestDocument(digest, focus), null, 2) : digest.text,
	};
};

const GROUP_HEADINGS: Readonly<Record<FocusGroup, string>> = {
	overdue: "Overdue",
	dueToday: "Due today",
	chase: "To chase",
	nextUp: "Next up",
	needsAttention: "Needs a date or an owner",
	new: "New since yesterday",
	waiting: "Waiting on others, on track",
	later: "Later",
};

/** Every focus group with all its rows, as plain text. Each line ends with the quadrant and the rank. */
export const renderFocusText = (focus: Focus, options: DigestOptions = {}): string => {
	const lines = [`Focus for ${focus.day} · ${focus.counts.open} open · ${focus.counts.snoozed} snoozed`];
	for (const group of FOCUS_GROUPS) {
		lines.push(`${GROUP_HEADINGS[group]} (${focus.counts[group]})`);
		for (const row of focus.groups[group])
			lines.push(`${digestLine(row)} · ${row.quadrant} ${row.effectivePriority}`);
	}
	lines.push(...focus.warnings.map((code) => FOCUS_WARNING_TEXT[code]), ...(options.notices ?? []));
	lines.push(`Revision ${focus.revision} · snapshot ${focus.snapshotId.slice(0, 8)}`);
	return lines.join("\n");
};
