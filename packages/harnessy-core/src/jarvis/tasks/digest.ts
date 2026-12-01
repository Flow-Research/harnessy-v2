/**
 * The reminder text for one slot of the day, built from a focus result.
 *
 * `buildFocus` decides which group an item is in. This module only chooses
 * which groups a slot shows, and writes the lines. It reads no file, no
 * network and no clock, and it sends nothing.
 */
import { FOCUS_GROUPS, type Focus, type FocusGroup, type FocusRow, type FocusSlot, shortDay } from "./focus.ts";

export type DigestFormat = "text" | "json";
/** At most this many item lines for each group. The rest is one "+N more" line. */
export const DIGEST_GROUP_LINES_MAX = 5;
/** The morning digest shows this many Next up items. */
export const DIGEST_NEXT_UP_LINES = 3;
/** At midday an overdue item shows only while it is at most this many days late. */
export const DIGEST_MIDDAY_OVERDUE_DAYS = 3;
export const DIGEST_TITLE_MAX = 80;

export interface Digest {
	readonly slot: FocusSlot;
	/** A notification title, under 60 characters. */
	readonly title: string;
	/** One line of counts: a notification body, and the first line of the text. */
	readonly summary: string;
	/** True when the slot has no item to show. A midday reminder is not sent then. */
	readonly empty: boolean;
	/** The lines between the summary and the footer. */
	readonly lines: ReadonlyArray<string>;
	/** The whole plain text: summary, lines and footer. */
	readonly text: string;
	/** `text`, or the JSON document, as `format` asks. */
	readonly output: string;
}

interface Section {
	readonly heading: string;
	/** The phrase for this section in the summary line, after the count. */
	readonly label: string;
	readonly rows: ReadonlyArray<FocusRow>;
	/** The number of items the section stands for, when `rows` is only the first part. */
	readonly total: number;
	readonly max: number;
}

const section = (
	heading: string,
	label: string,
	rows: ReadonlyArray<FocusRow>,
	total = rows.length,
	max = DIGEST_GROUP_LINES_MAX,
): Section => ({ heading, label, rows, total, max });

const cut = (title: string): string => {
	const clean = title
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	return clean.length > DIGEST_TITLE_MAX ? `${clean.slice(0, DIGEST_TITLE_MAX - 1).trimEnd()}…` : clean;
};

/** One item line: the title, the owner when it is not the user and the reason does not name the owner, and the reason. */
export const digestLine = (row: FocusRow): string => {
	const owner = row.ownerClass !== "self" && row.owner !== null && row.reasonCode !== "other_late" ? [row.owner] : [];
	return `• ${[cut(row.title), ...owner, row.reason].join(" · ")}`;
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

/** The JSON document of a digest: the digest fields and the whole focus result. */
export const digestDocument = (digest: Omit<Digest, "output">, focus: Focus) => ({
	slot: digest.slot,
	title: digest.title,
	summary: digest.summary,
	empty: digest.empty,
	lines: digest.lines,
	text: digest.text,
	focus,
});

export const renderDigest = (focus: Focus, slot: FocusSlot, format: DigestFormat): Digest => {
	const { groups, counts } = focus;
	const morning = slot === "morning" || slot === "now";
	// The summary line counts the first three sections of each slot.
	const sections: Section[] = morning
		? [
				section("Overdue", "overdue", groups.overdue),
				section("Due today", "due today", groups.dueToday),
				section("To chase", "to chase", groups.chase),
				section(
					"Next up",
					"next up",
					groups.nextUp.slice(0, DIGEST_NEXT_UP_LINES),
					counts.nextUp,
					DIGEST_NEXT_UP_LINES,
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
						groups.chase.filter((row) => row.sinceMorning),
					),
				]
			: [
					section("Due today, still open", "due today still open", groups.dueToday),
					section("Due tomorrow", "due tomorrow", focus.dueTomorrow),
					section("To chase", "to chase", groups.chase),
				];

	const lines: string[] = [];
	for (const part of sections) {
		if (part.total === 0) continue;
		lines.push(`${part.heading} (${part.total})`);
		const shown = part.rows.slice(0, part.max);
		for (const row of shown) lines.push(digestLine(row));
		if (part.total > shown.length) lines.push(`+${part.total - shown.length} more`);
	}
	const empty = lines.length === 0;
	if (morning) {
		const fresh = Object.values(groups)
			.flat()
			.filter((row) => row.isNew).length;
		if (counts.needsAttention > 0)
			lines.push(`${counts.needsAttention} ${counts.needsAttention === 1 ? "needs" : "need"} a date or an owner`);
		if (fresh > 0) lines.push(`${fresh} new since yesterday`);
	}

	const counted = sections
		.slice(0, 3)
		.filter((part) => part.total > 0)
		.map((part) => `${part.total} ${part.label}`);
	const summary = counted.length > 0 ? counted.join(" · ") : NOTHING[slot];
	const title = `${TITLES[slot]} · ${shortDay(focus.day)}`;
	const footer = `Revision ${focus.revision} · snapshot ${focus.snapshotId.slice(0, 8)}`;
	const text = [summary, ...lines, footer].join("\n");
	const digest = { slot, title, summary, empty, lines, text };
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
};

/** Every focus group with all its rows, as plain text. Each line ends with the quadrant and the rank. */
export const renderFocusText = (focus: Focus): string => {
	const lines = [`Focus for ${focus.day} · ${focus.counts.open} open · ${focus.counts.snoozed} snoozed`];
	for (const group of FOCUS_GROUPS) {
		lines.push(`${GROUP_HEADINGS[group]} (${focus.counts[group]})`);
		for (const row of focus.groups[group])
			lines.push(`${digestLine(row)} · ${row.quadrant} ${row.effectivePriority}`);
	}
	lines.push(`Revision ${focus.revision} · snapshot ${focus.snapshotId.slice(0, 8)}`);
	return lines.join("\n");
};
