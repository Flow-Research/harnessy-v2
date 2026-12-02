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
 * an item of its own. A short line that ends with a colon and is not a name
 * ("Timeline:") is a group line: it is not an item, and its nested bullets are
 * items with no owner.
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

/**
 * Limits on the input. The summary comes from the meeting provider, so its
 * text is not trusted: every pattern below runs on one bounded line, and a
 * larger input is cut, never refused.
 */
export const NEXT_STEPS_LINE_MAX = 2000;
export const NEXT_STEPS_SUMMARY_CHARS_MAX = 200_000;
export const NEXT_STEPS_SUMMARY_LINES_MAX = 5000;
export const NEXT_STEPS_SECTION_LINES_MAX = 400;
/** Open group lines, at most. A deeper group line opens no new group. */
const LABEL_DEPTH_MAX = 16;

/** `## Title` or `## Title ##`. One pass over the line; the closing hashes are cut with string operations. */
const HEADING = /^[ \t]{0,3}(#{1,6})(?:[ \t]+([\s\S]*))?$/u;
const headingOf = (raw: string): { readonly level: number; readonly title: string } | null => {
	const found = HEADING.exec(raw);
	if (found === null) return null;
	let title = (found[2] ?? "").trimEnd();
	let end = title.length;
	while (end > 0 && title[end - 1] === "#") end -= 1;
	title = title.slice(0, end).trim();
	return { level: found[1]!.length, title };
};

/** A list item. The content group cannot fail once it starts, so the match is one pass. */
const BULLET = /^([ \t]*)(?:[-*+]|\d{1,3}[.)])[ \t]+(\S[\s\S]*)?$/u;
const bulletOf = (raw: string): { readonly indent: number; readonly content: string } | null => {
	const found = BULLET.exec(raw);
	return found === null ? null : { indent: found[1]!.replace(/\t/gu, "    ").length, content: found[2] ?? "" };
};

/** A line that is bold from start to end, with an optional colon after it. String operations only. */
const isBoldLine = (raw: string): boolean => {
	const line = raw.trim();
	const body = line.endsWith(":") ? line.slice(0, -1) : line;
	return (
		body.length >= 5 &&
		(body.startsWith("**") || body.startsWith("__")) &&
		(body.endsWith("**") || body.endsWith("__")) &&
		body[2] !== "*" &&
		body[2] !== "_"
	);
};

/** The link target and the bold marks after it: `(https://…)` or `(https://…)**`. Anchored, with a negated class. */
const LINK_TAIL = /^\((?:https?:\/\/|mailto:)[^\s)]*\)(\*{0,2})$/u;

/**
 * A bullet whose whole content is one link, with bold marks inside or outside
 * the link: the link text with those marks. Other text is returned as it is.
 */
const unwrapWholeLink = (value: string): string => {
	const text = value.trim();
	const stars = text.startsWith("**") ? 2 : text.startsWith("*") ? 1 : 0;
	if (text[stars] !== "[") return value;
	const close = text.lastIndexOf("](");
	if (close <= stars) return value;
	const tail = LINK_TAIL.exec(text.slice(close + 1));
	return tail === null ? value : `${text.slice(0, stars)}${text.slice(stars + 1, close)}${tail[1]}`;
};

/** A time at the end of a trimmed, single-spaced text: " (12:34)", " [00:12:34]", " - 12:34", " @ 12:34". */
const TRAILING_TIMESTAMP = / ?(?:[([]\d{1,2}:\d{2}(?::\d{2})?[)\]]|[-–—@] ?\d{1,2}:\d{2}(?::\d{2})?)$/u;
/** On single-spaced text. */
const ACTION_PREFIX = /^(?:action items?|action|todo|to-do|task|next steps?)(?::| [–—-] ) ?/iu;

/** Plain text of one bullet or line: links, emphasis and control characters removed, single spaces. */
const plain = (value: string): string =>
	plainText(unwrapWholeLink(value).replace(/[\p{Cc}\p{Cf}]+/gu, " "))
		.replace(/\*\*|__/gu, "")
		.replace(/\s+/gu, " ")
		.trim();

/** The text of a commitment: also without a trailing timestamp and an "ACTION ITEM:" prefix. */
const clean = (value: string): string =>
	plain(value).replace(CHECKBOX, "").replace(TRAILING_TIMESTAMP, "").trimEnd().replace(ACTION_PREFIX, "").trim();

/** A checkbox at the start of a list item. The mark is not part of the text, and it closes nothing. */
const CHECKBOX = /^\[[ xX]\] /u;
/** The first word of a plain suffix after "Next Steps": "& Timeline", "and Owners", "/ Actions", "(this week)". */
const TITLE_SUFFIX = /^(?:[&+/(,–—-]|and\b)/iu;

/**
 * True for a title that is "Next Steps" (or "Next Step"), with an optional
 * plain suffix: "Next steps:", "Next Steps & Timeline", "Next Steps and
 * Owners". A heading can also have a suffix after a colon ("Next Steps:
 * owners"). An emoji can come first. Other words cannot: "Roadmap & Next
 * Steps" and "Recommended Next Steps" are other sections. A title has at most
 * six words.
 */
const isNextStepsTitle = (value: string, heading = false): boolean => {
	const text = plain(value).replace(/^[^\p{L}\p{N}]+/u, "");
	const words = /^next steps?(?![\p{L}\p{N}])/iu.exec(text);
	if (words === null || text.length > 80 || text.split(" ").length > 6) return false;
	const rest = text.slice(words[0].length).trim();
	if (rest === "" || rest === ":") return true;
	if (rest.startsWith(":")) return heading;
	return TITLE_SUFFIX.test(rest) && (heading || !rest.includes(": "));
};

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
		"housekeeping reminder reminders logistics hiring outstanding wins miscellaneous others admin " +
		"followups follow-ups items parking lot " +
		"plan plans budget target targets completion roadmap overview background deliverable deliverables " +
		"dependency dependencies question questions pricing"
	).split(" "),
);
/**
 * Names of days and months. Many are also first names ("Sunday Adeyemi", "May
 * Okafor", "April Jones"), so one of them with a second name is an owner. One
 * of them alone ("Friday:") is a label.
 */
const DATE_WORDS = new Set(
	(
		"monday tuesday wednesday thursday friday saturday sunday mon tue tues wed thu thur thurs fri sat sun " +
		"january february march april may june july august september october november december " +
		"jan feb mar apr jun jul aug sep sept oct nov dec"
	).split(" "),
);
/** Verbs that start an instruction ("Talk to the team"). They are not an owner before "to" or "will". */
const INSTRUCTION_VERBS = new Set(
	(
		"add adhere agree aim apply arrange ask attend back begin book bring build call check circle close come " +
		"commit confirm connect contact continue coordinate create decide define deliver demo deploy design discuss " +
		"do document draft email engage ensure escalate expect explore finalize finalise find finish fix forward " +
		"get give go hand help hold hope implement introduce invite join keep learn link listen look loop make " +
		"meet merge migrate move need notify offer organize organise plan point prepare present proceed propose " +
		"provide publish push reach refer register remain remember reply report request research resolve respond " +
		"return revert review revise run schedule seek send set share ship sign speak start stay stick submit " +
		"subscribe switch sync talk test text try update upgrade upload use verify volunteer wait want wish work write " +
		"buy chair circulate collect compile complete follow handle host lead measure order own pay pick print wire"
	).split(" "),
);

/** First words of a sentence about a thing or a state, not about a person: "Ready to ship", "Access to staging". */
const THING_WORDS = new Set(
	(
		"unable able ready free happy likely expected required scheduled supposed set access migration deployment " +
		"release launch integration payment contract budget pricing design development testing research support " +
		"marketing engineering finance legal sales product work time plan plans"
	).split(" "),
);
/** A thing word, or a word in capital letters only ("NDA", "GPU"). Used before "to" and "will" only. */
const isThing = (word: string): boolean =>
	THING_WORDS.has(word.toLowerCase()) || (word.length >= 3 && word === word.toUpperCase());

/** Words that join two owners. The joined text stays one owner. */
const JOINERS = new Set(["&", "and", "+", "/"]);
const NAME_WORD = /^\p{Lu}[\p{L}\p{M}.'’-]*$/u;

/** A name as `fathom.known_names` and the owner test compare it: trimmed, lower case, single spaces. */
const nameKey = (value: string): string => value.trim().replace(/\s+/gu, " ").toLowerCase();

/**
 * True for a short text that reads as one or more names: "Ngozi", "Ngozi
 * Eze", "Ngozi (Acme)", "Ngozi & Femi", "All", "Design Team". Not a name: a
 * text with a digit, a lower-case word, a possessive or a label word
 * ("Timeline", "Open Items"); a day or a month alone ("Friday"); initials
 * alone ("T. B. D."). A name in `known` (see `nameKey`) is always a name.
 */
export const isOwnerName = (value: string, noVerbs = false, known?: ReadonlySet<string>): boolean => {
	if (known?.has(nameKey(value)) === true && value.length <= TASK_OWNER_MAX) return true;
	const text = value
		.replace(/\([^()]{1,40}\)/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	if (text.length === 0 || value.length > TASK_OWNER_MAX || /\p{N}/u.test(text)) return false;
	const words = text.split(" ").map((word) => word.replace(/,$/u, ""));
	if (words.length > 7) return false;
	// The words of the name that is being read: one name for each side of "&" or "and".
	let part: string[] = [];
	const isName = (): boolean =>
		part.length > 0 &&
		// Initials alone name nobody, and a day or a month alone is a label.
		!part.every((word) => /^\p{Lu}\.$/u.test(word)) &&
		!(part.length === 1 && DATE_WORDS.has(part[0]!.toLowerCase().replace(/[.'’]+$/u, "")));
	for (const word of words) {
		if (JOINERS.has(word)) {
			if (!isName()) return false;
			part = [];
			continue;
		}
		// A possessive is part of a phrase about a thing ("Ngozi's team"), not a name.
		if (!NAME_WORD.test(word) || /['’]s$/iu.test(word)) return false;
		const lower = word.toLowerCase().replace(/[.'’]+$/u, "");
		// A label word in any place makes the text a label ("Project Timeline"). An initial ("A.") is not a word.
		if (!/^\p{Lu}\.$/u.test(word) && LABEL_WORDS.has(lower)) return false;
		if (part.length === 0 && noVerbs && (INSTRUCTION_VERBS.has(lower) || isThing(word))) return false;
		part.push(word);
	}
	return isName();
};

const NAME = "\\p{Lu}[\\p{L}\\p{M}.'’-]*";
const NAMES = `${NAME}(?: ${NAME}){0,2}`;
/** "Ada to send …", "Ada Obi will send …", "Ada & Sam to review …". The word after "to" is lower case. */
const OWNER_VERB = new RegExp(`^(${NAMES}(?:(?: ?[&+/] ?| and )${NAMES}){0,2}) (?:to|will) (\\p{Ll}+)`, "u");

/**
 * "Ada to send …", "Ada Obi will send …", "Ada & Sam to review …". The word
 * after "to" or "will" must be a known action verb, so "Access to staging" and
 * "Migration will finish" name no owner: a commitment with no owner is better
 * than one that waits on a person who does not exist. The text is
 * single-spaced. Only its start is read: an owner has at most 64 characters.
 */
const ownerByVerb = (text: string, known?: ReadonlySet<string>): string | null => {
	const found = OWNER_VERB.exec(text.slice(0, 256));
	return found !== null && INSTRUCTION_VERBS.has(found[2]!) && isOwnerName(found[1]!, true, known) ? found[1]! : null;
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
const FULL_WEEKDAY = "sunday|monday|tuesday|wednesday|thursday|friday|saturday";
/** A word after "today" or "on Tuesday" that makes the day a description, not a deadline: "on Tuesday meeting notes". */
const NOT_AN_EVENT =
	"(?! (?:call|meeting|session|sync|standup|stand-up|notes|agenda|demo|review|discussion|workshop|event|class|lecture)\\b)";
const END_OF_DAY = "((?:eod|cob|end of day) )?";

const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/gu;
const TOMORROW = new RegExp(`\\b(?:by )?${END_OF_DAY}tomorrow\\b(?!['’])${NOT_AN_EVENT}`, "giu");
const TODAY = new RegExp(`\\b(?:by )?${END_OF_DAY}today\\b(?!['’])${NOT_AN_EVENT}`, "giu");
/** "by Friday", also with a short day name ("by Fri"). Group 1: "EOD". Group 2: the day. */
const BY_WEEKDAY = new RegExp(`\\bby ${END_OF_DAY}(${WEEKDAY})\\b(?!['’])`, "giu");
/** "on Friday", "this Friday": the full day name only, and not before a word such as "meeting". */
const ON_WEEKDAY = new RegExp(`\\b(?:on|this) ${END_OF_DAY}(${FULL_WEEKDAY})\\b(?!['’])${NOT_AN_EVENT}`, "giu");
const END_OF_WEEK = /\b(?:by )?(?:the )?(?:end[\s-]of[\s-](?:the[\s-]|this[\s-])?week|eow)\b(?! after\b)/giu;
const NEXT_WEEK = /\bnext week\b(?!['’])/giu;
/** A word before "next week" that makes it vague: "early next week", "end of next week". */
const VAGUE_LEAD = /(?:early|earlier|late|later|mid|middle of|end of|sometime|some time|week after) $/iu;
/** A day of the week before "next week": "Thursday next week", "by Thursday, next week". */
const WEEKDAY_BEFORE = new RegExp(`(?:\\b(?:by|on|this) )?\\b(${WEEKDAY}),? $`, "iu");
/** A day of the week after a phrase: " (Thursday", " on Thursday", ", Thursday". */
const WEEKDAY_AFTER = new RegExp(`^,? ?\\(?(?:on )?(${WEEKDAY})\\b(?!['’])`, "iu");
/** Before "<month> <day>": a word or a mark that makes it a deadline ("by Dec 5", "(Dec 5)", "due: Dec 5", "Friday, Dec 5"). */
const DATE_LEAD = /(?:\b(?:by|on|before|until|due|eod|cob)|[:,]) $|\($/iu;
const MONTH_DAY = new RegExp(
	`\\b(${MONTH})\\b\\.? (\\d{1,2})(?!\\d)(?:st|nd|rd|th)?(?![\\p{L}\\d%:])(?!,\\d)(?! ?[-–] ?\\d)(?:,? (\\d{4})\\b)?`,
	"giu",
);
const DAY_MONTH = new RegExp(
	`\\b(?:by|on|before|due|until) (?:the )?(\\d{1,2})(?:st|nd|rd|th)? (?:of )?(${MONTH})\\b\\.?(?:,? (\\d{4})\\b)?`,
	"giu",
);
/** A day and a month directly after a day of the week: " 9 Dec", ", Dec 9", " the 9th of December 2026". */
const DATE_AFTER_WEEKDAY = new RegExp(
	`^,? (?:(?:the )?(\\d{1,2})(?:st|nd|rd|th)? (?:of )?(${MONTH})\\b\\.?|(${MONTH})\\b\\.? (\\d{1,2})(?!\\d)(?:st|nd|rd|th)?)(?:,? (\\d{4})\\b)?`,
	"iu",
);
/** A word that turns a date into "not on this day", in the clause before the date. */
/**
 * A word that turns a date into "not on this day" or "later than this day", in
 * the clause before the date: "do not send on Friday", "after the review on
 * Friday", "no earlier than Dec 5".
 */
const NEGATION = /\b(?:not|never|don['’]?t|cannot|can['’]t|won['’]t|shouldn['’]t|no earlier than|after)\b/iu;
/** "EOD" after the day name: "by Wednesday EOD". */
const END_OF_DAY_AFTER = /^,? (?:eod|cob|end of day)\b/iu;
/**
 * A second day after "or", "and" or "&": "by Friday or Monday", "on Tuesday and
 * Thursday", "on Dec 5 or 6". The text names two days, so none is taken. A day
 * word must be a whole word: "and decide" does not name December.
 */
const ANOTHER_DAY = new RegExp(
	`^,? (?:or|and|&) (?:by |on |this |next |the )?(?:(?:${WEEKDAY}|${MONTH}|tomorrow|today|week)\\b|\\d)`,
	"iu",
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
 * meeting day. The meeting day is the note's `Date:` field, which is the UTC
 * day on which the recording started; for a meeting between midnight and
 * 01:00 in Africa/Lagos it is the day before the Lagos day. Null when the
 * text has no known phrase, when a phrase cannot be resolved, or when two
 * phrases name different days.
 *
 * Known phrases: an ISO date; "today"; "tomorrow"; "by", "on" or "this" with a
 * weekday (the next such day after the meeting; the meeting's own weekday is 7
 * days later, or the same day with "EOD", "COB" or "end of day" before or
 * after the day name, or with "today");
 * "next week" (the Monday after the meeting, or the named day of that week:
 * "next week (Thursday)"); "end of week" and "EOW" (the Friday of the
 * meeting's week); "<month> <day>" and "by <day> <month>", with an optional
 * year (without a year: the next such day on or after the meeting, within
 * about six months). A day of the week next to a day and a month must agree
 * with it ("by Wed 9 Dec"), and then the day and month give the date.
 *
 * No date when the clause has a negation or the word "after" before the
 * phrase, and when "or", "and" or "&" joins the phrase to a second day.
 */
export const dueFromPhrase = (
	input: string,
	meetingDate: string | null,
): { readonly due: string; readonly dueText: string } | null => {
	// A commitment has at most 300 characters. A longer text from another caller is cut before any pattern runs.
	// The date patterns expect single spaces, so they hold no repeated whitespace.
	const text = input.slice(0, 1000).replace(/\s+/gu, " ");
	const found: Array<{ readonly day: string; readonly phrase: string; readonly index: number }> = [];
	/** Parts of the text that one phrase has used, so a second pattern does not read them again. */
	const used: Array<readonly [number, number]> = [];
	let unresolved = false;
	const today = meetingDate !== null && isRealDay(meetingDate) ? meetingDate : null;
	const isUsed = (start: number, end: number): boolean => used.some(([from, to]) => start < to && end > from);
	const add = (start: number, end: number, day: string | null): void => {
		used.push([start, end]);
		const before = text.slice(0, start);
		const clause = before.slice(
			Math.max(before.lastIndexOf("."), before.lastIndexOf(";"), before.lastIndexOf(",")) + 1,
		);
		if (day === null || NEGATION.test(clause) || ANOTHER_DAY.test(text.slice(end, end + 40))) unresolved = true;
		else
			found.push({
				day,
				phrase: text
					.slice(start, end)
					.trim()
					.replace(/[.,;]$/u, ""),
				index: start,
			});
	};
	const whole = (match: RegExpExecArray): readonly [number, number] => [match.index, match.index + match[0].length];
	for (const match of text.matchAll(ISO_DATE)) {
		const day = `${match[1]}-${match[2]}-${match[3]}`;
		add(...whole(match), isRealDay(day) && (today === null || day >= today) ? day : null);
	}
	if (today !== null) {
		const weekday = weekdayOf(today);
		/** The day for a month and a day. Null: not resolved. Undefined: not a date ("may" as a verb). */
		const monthDay = (monthWord: string, dayWord: string, yearWord?: string): string | null | undefined => {
			// "may" is a month only with a capital letter: "we may 5 …" is not a date.
			if (monthWord.toLowerCase() === "may" && monthWord !== "May") return undefined;
			const month = MONTHS[monthWord.toLowerCase()]!;
			const date = Number(dayWord);
			if (yearWord !== undefined) {
				const day = `${yearWord}-${pad(month)}-${pad(date)}`;
				return isRealDay(day) && day >= today ? day : null;
			}
			const year = Number(today.slice(0, 4));
			const thisYear = `${year}-${pad(month)}-${pad(date)}`;
			const day = thisYear >= today ? thisYear : `${year + 1}-${pad(month)}-${pad(date)}`;
			return isRealDay(day) && daysBetween(today, day) <= DUE_HORIZON_DAYS ? day : null;
		};
		const dayOfWeek = (word: string): number => WEEKDAYS[word.toLowerCase()]!;
		// "next week", with the day of that week when the text names one next to it.
		for (const match of text.matchAll(NEXT_WEEK)) {
			const [start, end] = whole(match);
			const head = text.slice(0, start);
			if (VAGUE_LEAD.test(head)) {
				add(start, end, null);
				continue;
			}
			const monday = taskDayAfter(today, (8 - weekday) % 7 || 7);
			const before = WEEKDAY_BEFORE.exec(head.slice(-24));
			const after = WEEKDAY_AFTER.exec(text.slice(end, end + 24));
			const named = before ?? after;
			add(
				before === null ? start : start - before[0].length,
				after === null ? end : end + after[0].length,
				named === null ? monday : taskDayAfter(monday, (dayOfWeek(named[1]!) + 6) % 7),
			);
		}
		for (const pattern of [BY_WEEKDAY, ON_WEEKDAY])
			for (const match of text.matchAll(pattern)) {
				const [start, end] = whole(match);
				if (isUsed(start, end)) continue;
				const target = dayOfWeek(match[2]!);
				// A day and a month next to the day of the week give the date. The two must agree.
				const dated = DATE_AFTER_WEEKDAY.exec(text.slice(end, end + 40));
				if (dated !== null) {
					const day = monthDay(dated[2] ?? dated[3]!, dated[1] ?? dated[4]!, dated[5]);
					if (day !== undefined) {
						add(start, end + dated[0].length, day !== null && weekdayOf(day) === target ? day : null);
						continue;
					}
				}
				// The meeting's own weekday is next week, but "by EOD Friday" at a Friday meeting is that day.
				const sameDay =
					match[1] !== undefined || END_OF_DAY_AFTER.test(text.slice(end, end + 16)) || /\btoday\b/iu.test(text);
				add(start, end, taskDayAfter(today, (target - weekday + 7) % 7 || (sameDay ? 0 : 7)));
			}
		for (const match of text.matchAll(TOMORROW)) add(...whole(match), taskDayAfter(today, 1));
		for (const match of text.matchAll(TODAY)) add(...whole(match), today);
		// On a Saturday or Sunday the Friday of that week has passed, so the phrase is not resolved.
		for (const match of text.matchAll(END_OF_WEEK))
			add(...whole(match), weekday >= 1 && weekday <= 5 ? taskDayAfter(today, 5 - weekday) : null);
		for (const match of text.matchAll(MONTH_DAY)) {
			const [start, end] = whole(match);
			if (isUsed(start, end)) continue;
			// "Dec 5" alone in a sentence can be a description ("the Dec 5 event"). It is a deadline only after
			// a lead word or mark, after a day of the week, or at the end of a clause.
			const head = text.slice(Math.max(0, start - 24), start);
			const before = WEEKDAY_BEFORE.exec(head);
			const after = WEEKDAY_AFTER.exec(text.slice(end, end + 24));
			const next = text[end];
			if (
				!(
					before !== null ||
					after !== null ||
					DATE_LEAD.test(head) ||
					next === undefined ||
					".,;:)!?".includes(next)
				)
			)
				continue;
			const day = monthDay(match[1]!, match[2]!, match[3]);
			if (day === undefined) continue;
			const named = before ?? after;
			add(start, end, day !== null && named !== null && weekdayOf(day) !== dayOfWeek(named[1]!) ? null : day);
		}
		for (const match of text.matchAll(DAY_MONTH)) {
			const [start, end] = whole(match);
			if (isUsed(start, end)) continue;
			const day = monthDay(match[2]!, match[1]!, match[3]);
			if (day !== undefined) add(start, end, day);
		}
	}
	if (unresolved || found.length === 0 || new Set(found.map((entry) => entry.day)).size !== 1) return null;
	const first = found.reduce((a, b) => (b.index < a.index ? b : a));
	return { due: first.day, dueText: first.phrase };
};

export interface NextStepsOptions {
	/** Names that are always an owner, also when they read as a label or a date (`fathom.known_names`). */
	readonly knownNames?: ReadonlyArray<string>;
}

type Section =
	| { readonly kind: "heading"; readonly level: number }
	| { readonly kind: "bold" }
	| { readonly kind: "bullet"; readonly indent: number };

/**
 * The commitments of every "Next Steps" section in `markdown`, in order. A
 * section starts at a heading of any level, at a bold line or at a bold bullet
 * that says "Next Steps". It ends at the next heading of the same or a higher
 * level.
 *
 * The input is bounded: the first 200,000 characters and 5,000 lines are read,
 * a line with more than 2,000 characters is skipped, and one section is read
 * for 400 lines. What is found before a limit is returned.
 */
export const extractNextSteps = (
	markdown: string,
	meetingDate: string | null,
	options: NextStepsOptions = {},
): ReadonlyArray<NextStep> => {
	const known = new Set((options.knownNames ?? []).map(nameKey).filter((name) => name.length > 0));
	const steps: NextStep[] = [];
	const seen = new Map<string, number>();
	let section = null as Section | null;
	/**
	 * Open group lines, outermost first. `indent` is -1 for a line that is not a
	 * bullet. `used` is true when a bullet came below the line.
	 */
	let labels: Array<{
		readonly indent: number;
		readonly owner: string | null;
		readonly text: string;
		readonly line: number;
		used: boolean;
	}> = [];
	let sectionLines = 0;
	/** The indent of the last commitment bullet. A deeper bullet is detail of it. */
	let itemIndent: number | null = null;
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
	/**
	 * Close the group lines at `indent` or deeper. A group line that got no
	 * bullet below it ("Renew the domain:") was a commitment, so it becomes
	 * an item and is not lost.
	 */
	const closeLabels = (indent: number): void => {
		const kept = labels.filter((entry) => entry.indent < indent);
		for (const [position, entry] of labels.entries()) {
			if (position < kept.length || entry.used) continue;
			const owner =
				labels
					.slice(0, position)
					.reverse()
					.find((outer) => outer.owner !== null)?.owner ?? null;
			// One word below an owner ("Pricing:") reads as a name, but it is that owner's commitment.
			// A name with no owner above it and no bullet below it states nothing.
			if (entry.owner === null || owner !== null) push(entry.text, owner, entry.line);
		}
		labels = kept;
	};
	const open = (next: Section | null): void => {
		closeLabels(Number.NEGATIVE_INFINITY);
		section = next;
		itemIndent = null;
		sectionLines = 0;
	};
	/** `Name: commitment`, or a line that names its owner with "to" or "will". */
	const inline = (text: string): { readonly owner: string | null; readonly body: string } | null => {
		// The text is single-spaced, so "Name: body" has one space after the first colon.
		const colon = text.indexOf(":");
		const lead =
			colon >= 1 && colon <= 64 && text[colon + 1] === " " && colon + 2 < text.length
				? { name: text.slice(0, colon).trim(), body: text.slice(colon + 2) }
				: null;
		if (lead !== null && isOwnerName(lead.name, false, known)) return { owner: lead.name, body: lead.body };
		// A label that is not a name ("Fri, 6 Nov: Ada to send …") stays in the text.
		const owner = ownerByVerb(text, known) ?? (lead === null ? null : ownerByVerb(lead.body, known));
		return owner === null ? null : { owner, body: text };
	};
	/** `Name:` alone. Null when the text is not a line of that form. */
	const groupLine = (text: string): { readonly owner: string | null; readonly stem: string } | null => {
		if (!text.endsWith(":")) return null;
		const stem = text.slice(0, -1).trim();
		return { owner: isOwnerName(stem, false, known) ? stem : null, stem };
	};
	const lines = markdown.slice(0, NEXT_STEPS_SUMMARY_CHARS_MAX).split(/\r?\n/u, NEXT_STEPS_SUMMARY_LINES_MAX);
	for (const [index, raw] of lines.entries()) {
		if (steps.length >= NEXT_STEPS_MAX) break;
		// A line this long is not a commitment. It is skipped before any pattern reads it.
		if (raw.length > NEXT_STEPS_LINE_MAX) continue;
		if (section !== null) {
			sectionLines += 1;
			if (sectionLines > NEXT_STEPS_SECTION_LINES_MAX) open(null);
		}
		const current: Section | null = section;
		const heading = headingOf(raw);
		if (heading !== null) {
			if (isNextStepsTitle(heading.title, true)) open({ kind: "heading", level: heading.level });
			else if (current !== null && (current.kind !== "heading" || heading.level <= current.level)) open(null);
			continue;
		}
		const bullet = bulletOf(raw);
		if (bullet === null) {
			if (raw.trim().length === 0) continue;
			const bold = isBoldLine(raw);
			if (bold && isNextStepsTitle(raw)) {
				open({ kind: "bold" });
				continue;
			}
			const start = raw.trimStart();
			if (current === null || ["<!--", "|", ">", "---", "***", "```"].some((mark) => start.startsWith(mark)))
				continue;
			// Text between the bullets of a list continues a bullet. It is not an item and it ends nothing.
			if (current.kind === "bullet" || (start.length < raw.length && !bold)) continue;
			const text = clean(raw);
			// An owner line: "Ada:", "**Ada:**" or a bold "**Ada Obi**" with no colon.
			const group =
				groupLine(text) ?? (bold && isOwnerName(text, false, known) ? { owner: text, stem: text } : null);
			// A section that a bold line opened ends at the next bold line that is not an owner line.
			if (current.kind === "bold" && bold && group?.owner == null) {
				open(null);
				continue;
			}
			closeLabels(Number.NEGATIVE_INFINITY);
			itemIndent = null;
			if (group !== null) {
				labels = [{ indent: -1, owner: group.owner, text: group.stem, line: index + 1, used: false }];
				continue;
			}
			// Prose without a named owner is not a commitment.
			const named = inline(text);
			if (named !== null) push(named.body, named.owner, index + 1);
			continue;
		}
		const indent = bullet.indent;
		if (current === null || (current.kind === "bullet" && indent <= current.indent)) {
			open(isNextStepsTitle(bullet.content) ? { kind: "bullet", indent } : null);
			continue;
		}
		closeLabels(indent);
		for (const entry of labels) entry.used = true;
		if (itemIndent !== null && indent > itemIndent) continue;
		itemIndent = null;
		const text = clean(bullet.content);
		if (text.length === 0) continue;
		const inherited = [...labels].reverse().find((entry) => entry.owner !== null)?.owner ?? null;
		const group = groupLine(text);
		// A group line ("Ada:", "Timeline:"): its nested bullets are the commitments. A line that ends with a
		// colon and reads as a sentence, or that is below an owner, is a commitment with detail below it.
		const sentence = text.split(" ").length > 4 || inline(text) !== null;
		if (
			group !== null &&
			(group.owner !== null || (inherited === null && !sentence)) &&
			labels.length < LABEL_DEPTH_MAX
		) {
			labels.push({ indent, owner: group.owner, text: group.stem, line: index + 1, used: false });
			continue;
		}
		const named = inline(text);
		push(named?.body ?? text, named?.owner ?? inherited, index + 1);
		itemIndent = indent;
	}
	closeLabels(Number.NEGATIVE_INFINITY);
	return steps;
};
