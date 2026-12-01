/**
 * Commitments under the "Next Steps" heading of a meeting summary.
 *
 * Pure: no I/O, no clock. The input is the summary Markdown (or a whole note)
 * and the meeting day. The output is one commitment for each bullet, with the
 * owner that the summary names and a due day only when the text has an
 * explicit date phrase. A phrase that this file does not know gives no date;
 * nothing here guesses.
 *
 * Owner forms:
 * - a bullet or line that is only `Name:`; its nested bullets are that owner's
 *   commitments;
 * - `Name: commitment` on one line;
 * - `Name to do something` and `Name will do something`;
 * - `A & B:` and `A and B:` stay one joined owner text.
 *
 * A bullet nested under a commitment is detail of that commitment and is not
 * an item of its own.
 */
import { normaliseTaskText, plainText } from "../../read-model/followups.ts";
import { TASK_DAY, TASK_OWNER_MAX, TASK_TITLE_MAX, taskDayAfter } from "../tasks/store.ts";

/** Commitments from one note, at most. */
export const NEXT_STEPS_MAX = 30;
/** A shorter text is not a commitment. */
export const NEXT_STEP_TEXT_MIN = 4;
/** A date with no year that is further away than this is not used. */
const DUE_HORIZON_DAYS = 183;

export interface NextStep {
	readonly text: string;
	readonly owner: string | null;
	/** The date phrase that gave `due`, as written. Null when there is no date. */
	readonly dueText: string | null;
	/** YYYY-MM-DD. A candidate: the user has not confirmed it. */
	readonly due: string | null;
	/** 0 for the first commitment with this normalised text in the note, 1 for the next one. */
	readonly occurrence: number;
	/** 1-based line in the given Markdown. */
	readonly line: number;
}

const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/u;
const BULLET = /^(\s*)(?:[-*+]|\d{1,3}[.)])\s+(.*)$/u;
/** A bullet whose whole content is one link, with bold marks inside or outside the link. */
const WHOLE_LINK = /^(\*{0,2})\[(.*)\]\((?:https?:\/\/|mailto:)[^\s)]*\)(\*{0,2})$/u;
const BOLD_LINE = /^\s*(?:\*\*|__)[^*_].*(?:\*\*|__):?\s*$/u;
const TRAILING_TIMESTAMP = /\s*(?:[([]\d{1,2}:\d{2}(?::\d{2})?[)\]]|[-–—@]\s*\d{1,2}:\d{2}(?::\d{2})?)\s*$/u;
const ACTION_PREFIX = /^(?:action\s+items?|action|todo|to-do|task|next\s+steps?)(?::|\s+[–—-]\s)\s*/iu;

/** Plain text of one bullet or line: links, emphasis and control characters removed. */
const plain = (value: string): string => {
	const whole = WHOLE_LINK.exec(value.trim());
	const unwrapped = whole === null ? value : `${whole[1]}${whole[2]}${whole[3]}`;
	return plainText(unwrapped.replace(/[\p{Cc}\p{Cf}]+/gu, " "))
		.replace(/\*\*|__/gu, "")
		.replace(/\s+/gu, " ")
		.trim();
};

/** The text of a commitment: also without a trailing timestamp and an "ACTION ITEM:" prefix. */
const clean = (value: string): string =>
	plain(value).replace(TRAILING_TIMESTAMP, "").replace(ACTION_PREFIX, "").replace(/\s+/gu, " ").trim();

const isNextStepsTitle = (value: string): boolean => /^next\s+steps\s*:?$/iu.test(plain(value));

/** First words that start a label, never a person's name. Lower case. */
const LABEL_WORDS = new Set(
	(
		"a an the this that these those it he she they we i you who what when why how " +
		"no not none nobody nothing someone somebody anyone each any every tbd tba unknown unassigned " +
		"timeline follow-up followup follow note notes action actions next decision decisions owner owners " +
		"deadline deadlines proposal post-review status update updates blocker blockers risk risks goal goals " +
		"summary context agenda topic topics open pending immediate short-term long-term ongoing general other " +
		"misc option problem solution scope process rationale challenge precedent phase step stage milestone " +
		"priority before after during then also today tomorrow week month date due by on " +
		"monday tuesday wednesday thursday friday saturday sunday mon tue tues wed thu thur thurs fri sat sun " +
		"january february march april may june july august september october november december " +
		"jan feb mar apr jun jul aug sep sept oct nov dec"
	).split(" "),
);
/** Verbs that start an instruction ("Talk to the team"). They are not an owner before "to" or "will". */
const INSTRUCTION_VERBS = new Set(
	(
		"add adhere agree aim apply arrange ask attend back be begin book bring build call check circle close come " +
		"commit confirm connect contact continue coordinate create decide define deliver demo deploy design discuss " +
		"do document draft email engage ensure escalate expect explore finalize finalise find finish fix forward " +
		"get give go hand help hold hope implement introduce invite join keep learn link listen look loop make " +
		"meet merge migrate move need notify offer organize organise plan point prepare present proceed propose " +
		"provide publish push reach refer register remain remember reply report request research resolve respond " +
		"return revert review revise run schedule seek send set share ship sign speak start stay stick submit " +
		"subscribe switch sync talk test text try update upgrade upload use verify volunteer wait want wish work write"
	).split(" "),
);

/** Words that join two owners. The joined text stays one owner. */
const JOINERS = new Set(["&", "and", "+", "/"]);
const NAME_WORD = /^\p{Lu}[\p{L}\p{M}.'’-]*$/u;

/**
 * True for a short text that reads as one or more names: "Ada", "Ada Obi",
 * "Ada (Acme)", "Ada & Sam", "All", "Design Team". A text with a digit, a
 * lower-case word or a label word ("Timeline") is not a name.
 */
export const isOwnerName = (value: string, noVerbs = false): boolean => {
	const text = value
		.replace(/\([^()]{1,40}\)/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	if (text.length === 0 || value.length > TASK_OWNER_MAX || /\p{N}/u.test(text)) return false;
	const words = text.split(" ").map((word) => word.replace(/,$/u, ""));
	if (words.length > 7) return false;
	let expectName = true;
	for (const word of words) {
		if (JOINERS.has(word)) {
			if (expectName) return false;
			expectName = true;
			continue;
		}
		if (!NAME_WORD.test(word)) return false;
		const lower = word.toLowerCase().replace(/[.'’]+$/u, "");
		if (expectName && (LABEL_WORDS.has(lower) || (noVerbs && INSTRUCTION_VERBS.has(lower)))) return false;
		expectName = false;
	}
	return !expectName;
};

const NAME = "\\p{Lu}[\\p{L}\\p{M}.'’-]*";
const NAMES = `${NAME}(?:\\s+${NAME}){0,2}`;
/** "Ada to send …", "Ada Obi will send …", "Ada & Sam to review …". The word after "to" is lower case. */
const OWNER_VERB = new RegExp(
	`^(${NAMES}(?:(?:\\s*[&+/]\\s*|\\s+and\\s+)${NAMES}){0,2})\\s+(?:to|will)\\s+\\p{Ll}`,
	"u",
);

const ownerByVerb = (text: string): string | null => {
	const found = OWNER_VERB.exec(text);
	return found !== null && isOwnerName(found[1]!, true) ? found[1]!.replace(/\s+/gu, " ") : null;
};

const boundedOwner = (owner: string | null): string | null => (owner === null ? null : owner.slice(0, TASK_OWNER_MAX));

/** Cut at the title limit, on a word boundary when one is near. */
const boundedText = (value: string): string => {
	if (value.length <= TASK_TITLE_MAX) return value;
	const cut = value.slice(0, TASK_TITLE_MAX);
	const space = cut.lastIndexOf(" ");
	return (space >= TASK_TITLE_MAX - 80 ? cut.slice(0, space) : cut).trimEnd();
};

const MONTHS: Readonly<Record<string, number>> = {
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
const MONTH = Object.keys(MONTHS)
	.sort((a, b) => b.length - a.length)
	.join("|");
const WEEKDAYS: Readonly<Record<string, number>> = {
	sunday: 0,
	sun: 0,
	monday: 1,
	mon: 1,
	tuesday: 2,
	tues: 2,
	tue: 2,
	wednesday: 3,
	wed: 3,
	thursday: 4,
	thurs: 4,
	thur: 4,
	thu: 4,
	friday: 5,
	fri: 5,
	saturday: 6,
	sat: 6,
};
const WEEKDAY = Object.keys(WEEKDAYS)
	.sort((a, b) => b.length - a.length)
	.join("|");
const END_OF_DAY = "(?:(?:eod|cob|end\\s+of\\s+day)\\s+)?";

const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/gu;
const TOMORROW = new RegExp(`\\b(?:by\\s+)?${END_OF_DAY}tomorrow\\b(?!['’])`, "giu");
const TODAY = new RegExp(`\\b(?:by\\s+)?${END_OF_DAY}today\\b(?!['’])`, "giu");
const ON_WEEKDAY = new RegExp(`\\b(?:by|on|this)\\s+${END_OF_DAY}(${WEEKDAY})\\b(?!['’])`, "giu");
const END_OF_WEEK = /\b(?:by\s+)?(?:the\s+)?(?:end[\s-]of[\s-](?:the[\s-]|this[\s-])?week|eow)\b/giu;
const NEXT_WEEK = /\bnext\s+week\b(?!['’])/giu;
/** A word before "next week" that makes it vague: "early next week", "end of next week". */
const VAGUE_LEAD = /(?:early|earlier|late|later|mid|middle\s+of|end\s+of|sometime|some\s+time|week\s+after)\s+$/iu;
const MONTH_DAY = new RegExp(
	`\\b(${MONTH})\\b\\.?\\s+(\\d{1,2})(?!\\d)(?:st|nd|rd|th)?(?![\\p{L}\\d%:])(?!\\s*[-–]\\s*\\d)(?:,?\\s+(\\d{4})\\b)?`,
	"giu",
);
const DAY_MONTH = new RegExp(
	`\\b(?:by|on|before|due|until)\\s+(?:the\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH})\\b\\.?(?:,?\\s+(\\d{4})\\b)?`,
	"giu",
);

const isRealDay = (day: string): boolean => {
	if (!TASK_DAY.test(day)) return false;
	const time = Date.parse(`${day}T00:00:00.000Z`);
	return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
};
const pad = (value: number): string => String(value).padStart(2, "0");
const weekdayOf = (day: string): number => new Date(`${day}T00:00:00.000Z`).getUTCDay();
const daysBetween = (from: string, to: string): number =>
	Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000);

/**
 * The due day that an explicit date phrase in `text` names, relative to the
 * meeting day (a calendar day in Africa/Lagos, as the note's `Date:` field
 * gives it). Null when the text has no known phrase, when a phrase cannot be
 * resolved, or when two phrases name different days.
 *
 * Known phrases: an ISO date; "today"; "tomorrow"; "by", "on" or "this" with a
 * weekday (the next such day after the meeting; the meeting's own weekday is 7
 * days later); "next week" (the Monday after the meeting); "end of week" and
 * "EOW" (the Friday of the meeting's week); "<month> <day>" and "by <day>
 * <month>", with an optional year (without a year: the next such day on or
 * after the meeting, within about six months).
 */
export const dueFromPhrase = (
	text: string,
	meetingDate: string | null,
): { readonly due: string; readonly dueText: string } | null => {
	const found: Array<{ readonly day: string; readonly phrase: string; readonly index: number }> = [];
	let unresolved = false;
	const today = meetingDate !== null && isRealDay(meetingDate) ? meetingDate : null;
	const add = (match: RegExpExecArray, day: string | null): void => {
		if (day === null) unresolved = true;
		else found.push({ day, phrase: match[0].trim(), index: match.index });
	};
	for (const match of text.matchAll(ISO_DATE)) {
		const day = `${match[1]}-${match[2]}-${match[3]}`;
		add(match, isRealDay(day) && (today === null || day >= today) ? day : null);
	}
	if (today !== null) {
		const weekday = weekdayOf(today);
		const monthDay = (match: RegExpExecArray, monthWord: string, dayWord: string, yearWord?: string): void => {
			// "may" is a month only with a capital letter: "we may 5 …" is not a date.
			if (monthWord.toLowerCase() === "may" && monthWord !== "May") return;
			const month = MONTHS[monthWord.toLowerCase()]!;
			const date = Number(dayWord);
			if (yearWord !== undefined) {
				const day = `${yearWord}-${pad(month)}-${pad(date)}`;
				add(match, isRealDay(day) && day >= today ? day : null);
				return;
			}
			const year = Number(today.slice(0, 4));
			const thisYear = `${year}-${pad(month)}-${pad(date)}`;
			const day = thisYear >= today ? thisYear : `${year + 1}-${pad(month)}-${pad(date)}`;
			add(match, isRealDay(day) && daysBetween(today, day) <= DUE_HORIZON_DAYS ? day : null);
		};
		for (const match of text.matchAll(TOMORROW)) add(match, taskDayAfter(today, 1));
		for (const match of text.matchAll(TODAY)) add(match, today);
		for (const match of text.matchAll(ON_WEEKDAY))
			add(match, taskDayAfter(today, (WEEKDAYS[match[1]!.toLowerCase()]! - weekday + 7) % 7 || 7));
		// On a Saturday or Sunday the Friday of that week has passed, so the phrase is not resolved.
		for (const match of text.matchAll(END_OF_WEEK))
			add(match, weekday >= 1 && weekday <= 5 ? taskDayAfter(today, 5 - weekday) : null);
		for (const match of text.matchAll(NEXT_WEEK))
			add(match, VAGUE_LEAD.test(text.slice(0, match.index)) ? null : taskDayAfter(today, (8 - weekday) % 7 || 7));
		for (const match of text.matchAll(MONTH_DAY)) monthDay(match, match[1]!, match[2]!, match[3]);
		for (const match of text.matchAll(DAY_MONTH)) monthDay(match, match[2]!, match[1]!, match[3]);
	}
	if (unresolved || found.length === 0 || new Set(found.map((entry) => entry.day)).size !== 1) return null;
	const first = found.reduce((a, b) => (b.index < a.index ? b : a));
	return { due: first.day, dueText: first.phrase };
};

type Section =
	| { readonly kind: "heading"; readonly level: number }
	| { readonly kind: "bold" }
	| { readonly kind: "bullet"; readonly indent: number };

const indentOf = (space: string): number => space.replace(/\t/gu, "    ").length;

/**
 * The commitments of every "Next Steps" section in `markdown`, in order. A
 * section starts at a heading of any level, at a bold line or at a bold bullet
 * that says "Next Steps". It ends at the next heading of the same or a higher
 * level.
 */
export const extractNextSteps = (markdown: string, meetingDate: string | null): ReadonlyArray<NextStep> => {
	const steps: NextStep[] = [];
	const seen = new Map<string, number>();
	let section = null as Section | null;
	/** Open group lines, outermost first. `indent` is -1 for a line that is not a bullet. */
	let labels: Array<{ readonly indent: number; readonly owner: string | null }> = [];
	/** The indent of the last commitment bullet. A deeper bullet is detail of it. */
	let itemIndent: number | null = null;
	const open = (next: Section): void => {
		section = next;
		labels = [];
		itemIndent = null;
	};
	const push = (body: string, owner: string | null, line: number): void => {
		const text = boundedText(body.replace(/:$/u, "").trim());
		if (text.length < NEXT_STEP_TEXT_MIN || steps.length >= NEXT_STEPS_MAX) return;
		const key = normaliseTaskText(text);
		if (key.length === 0) return;
		const occurrence = seen.get(key) ?? 0;
		seen.set(key, occurrence + 1);
		const due = dueFromPhrase(text, meetingDate);
		steps.push({
			text,
			owner: boundedOwner(owner),
			dueText: due?.dueText ?? null,
			due: due?.due ?? null,
			occurrence,
			line,
		});
	};
	/** `Name: commitment`, or a line that names its owner with "to" or "will". */
	const inline = (text: string): { readonly owner: string | null; readonly body: string } | null => {
		const lead = /^([^:]{1,64}):\s+(\S.*)$/u.exec(text);
		if (lead !== null && isOwnerName(lead[1]!.trim())) return { owner: lead[1]!.trim(), body: lead[2]! };
		// A label that is not a name ("Fri, 6 Nov: Ada to send …") stays in the text.
		const owner = ownerByVerb(text) ?? (lead === null ? null : ownerByVerb(lead[2]!));
		return owner === null ? null : { owner, body: text };
	};
	/** `Name:` alone. Null when the text is not a line of that form. */
	const groupLine = (text: string): { readonly owner: string | null } | null => {
		if (!text.endsWith(":")) return null;
		const stem = text.slice(0, -1).trim();
		return { owner: isOwnerName(stem) ? stem : null };
	};
	for (const [index, raw] of markdown.split(/\r?\n/u).entries()) {
		const current: Section | null = section;
		const heading = HEADING.exec(raw);
		if (heading !== null) {
			const level = heading[1]!.length;
			if (isNextStepsTitle(heading[2]!)) open({ kind: "heading", level });
			else if (current !== null && (current.kind !== "heading" || level <= current.level)) section = null;
			continue;
		}
		const bullet = BULLET.exec(raw);
		if (bullet === null) {
			if (raw.trim().length === 0) continue;
			if (BOLD_LINE.test(raw) && isNextStepsTitle(raw)) {
				open({ kind: "bold" });
				continue;
			}
			if (current === null || /^\s*(?:<!--|\||>|---|\*\*\*|```)/u.test(raw)) continue;
			const text = clean(raw);
			const group = groupLine(text);
			// A section that a bold line or a bullet opened ends at other text that is not an owner line.
			if (current.kind === "bullet" || (current.kind === "bold" && BOLD_LINE.test(raw) && group?.owner == null)) {
				section = null;
				continue;
			}
			itemIndent = null;
			labels = group === null ? [] : [{ indent: -1, owner: group.owner }];
			if (group !== null) continue;
			// Prose without a named owner is not a commitment.
			const named = inline(text);
			if (named !== null) push(named.body, named.owner, index + 1);
			continue;
		}
		const indent = indentOf(bullet[1]!);
		if (current === null || (current.kind === "bullet" && indent <= current.indent)) {
			section = null;
			if (isNextStepsTitle(bullet[2]!)) open({ kind: "bullet", indent });
			continue;
		}
		labels = labels.filter((entry) => entry.indent < indent);
		if (itemIndent !== null && indent > itemIndent) continue;
		itemIndent = null;
		const text = clean(bullet[2]!);
		if (text.length === 0) continue;
		const inherited = [...labels].reverse().find((entry) => entry.owner !== null)?.owner ?? null;
		const group = groupLine(text);
		// A group line: its nested bullets are the commitments. Under an owner, a line that ends with a colon
		// and is not a name is a commitment with detail below it.
		if (group !== null && (group.owner !== null || inherited === null)) {
			labels.push({ indent, owner: group.owner });
			continue;
		}
		const named = inline(text);
		push(named?.body ?? text, named?.owner ?? inherited, index + 1);
		itemIndent = indent;
	}
	return steps;
};
