/**
 * Local, deterministic event classification. The input text stays in memory.
 * Only the derived relation and keyed hashes of marker values leave this module.
 * No outside model or network classifier is used.
 */
import { actionKey, taskKey } from "./keys.ts";

/** `conflict`: Julian set contradictory `Jarvis-Relation` values on one event. */
export type EventRelation = "preparation" | "agenda" | "none" | "conflict";

/** An explicit link written into the event. The value is stored only as a keyed hash. */
export interface LinkMarker {
	readonly kind: "action" | "task";
	readonly key: string;
	/** Set only when the marker label names the relation (`Jarvis-Prep`, `Jarvis-Agenda`). */
	readonly relation?: "preparation" | "agenda";
}

/**
 * At most this many distinct markers, and this many candidates, are stored per
 * event. An event with more is stored as incomplete and never verifies a link:
 * dropping the rest could hide a contradicting marker.
 */
export const MAX_LINKS_PER_EVENT = 64;

const ACTION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
// A complete marker token: a label at a word start, a colon, and one value token
// that ends at whitespace, punctuation or the end of the text.
const MARKER_SOURCE =
	"(?:^|(?<=[\\s>(\\[]))(jarvis-prep|jarvis-agenda|jarvis-action|action id|jarvis-task|task id)\\s*:\\s*([A-Za-z0-9][A-Za-z0-9._:-]{0,127})(?=$|[\\s,;)\\]<\"'])";
const marker = () => new RegExp(MARKER_SOURCE, "giu");

/** Google stores some descriptions as HTML. Reduce them to plain text before matching. */
export function plainText(value: string): string {
	return value
		.replace(/<\s*(br|\/p|\/div|\/li)\s*\/?>/giu, "\n")
		.replace(/<[^>]*>/gu, " ")
		.replace(/&nbsp;/gu, " ")
		.replace(/&lt;/gu, "<")
		.replace(/&gt;/gu, ">")
		.replace(/&quot;/gu, '"')
		.replace(/&#39;/gu, "'")
		.replace(/&amp;/gu, "&");
}

/** Parse every distinct explicit link marker and return keyed hashes of their values. */
export function parseMarkers(text: string, salt: Buffer): LinkMarker[] {
	const markers: LinkMarker[] = [];
	const seen = new Set<string>();
	for (const match of plainText(text).matchAll(marker())) {
		const label = (match[1] ?? "").toLowerCase();
		const id = (match[2] ?? "").replace(/[.:]+$/u, "");
		const kind = label === "jarvis-task" || label === "task id" ? "task" : "action";
		if (kind === "task" ? !TASK_ID.test(id) : !ACTION_ID.test(id)) continue;
		const relation = label === "jarvis-prep" ? "preparation" : label === "jarvis-agenda" ? "agenda" : undefined;
		const value: LinkMarker = {
			kind,
			key: kind === "task" ? taskKey(salt, id) : actionKey(salt, id),
			...(relation ? { relation } : {}),
		};
		const dedupe = `${value.kind}|${value.key}|${value.relation ?? ""}`;
		if (seen.has(dedupe)) continue;
		seen.add(dedupe);
		markers.push(value);
	}
	return markers;
}

/** Remove marker spans, so an ID such as `board-report` cannot act as a preparation word. */
export function withoutMarkers(text: string): string {
	return plainText(text).replace(marker(), " ");
}

const PREPARATION =
	/\b(prep|prepare|preparation|present|presentation|presenting|demo|pitch|review|deliver|delivery|deliverable|deadline|due|submit|submission|interview|workshop|board|investor|launch|report|proposal|deck|walkthrough|sign-?off)\b/iu;
const AGENDA =
	/\b(agenda|discuss|discussion|sync|stand-?up|check-?in|catch-?up|1:1|one-on-one|weekly|retro|update)\b/iu;

/**
 * Lowercase, straight quotes, and expanded negative contractions, so "isn’t",
 * "don't" and "can't" all read as "... not".
 */
export function normalizeText(text: string): string {
	return text
		.toLowerCase()
		.replace(/[‘’‛′]/gu, "'")
		.replace(/[“”″]/gu, '"')
		.replace(/\bcan't\b/gu, "can not")
		.replace(/\bwon't\b/gu, "will not")
		.replace(/\b(\w+)n't\b/gu, "$1 not");
}

// A subject followed by a modal or auxiliary: "maya must", "you do not", "we need".
const SUBJECT_VERB = "(?:must|should|needs?|has|have|will|do|does|can|may)\\b";
// Coordination that can change the subject: ", but ..." always, and "and" only
// when a new subject and verb follow ("..., and Julian must ...").
const COORDINATION = new RegExp(`,?\\s+but\\s+|,?\\s+and\\s+(?=[a-z][\\w-]*\\s+${SUBJECT_VERB})`, "u");

/**
 * Sentences and clauses. Each instruction is judged inside its own clause, and a
 * coordinated instruction with its own subject is a clause of its own.
 */
export function clausesOf(text: string): string[] {
	return text
		.split(/[.!?;\n]+/u)
		.flatMap((sentence) => sentence.split(COORDINATION))
		.map((clause) => clause.trim())
		.filter(Boolean);
}

// Words that ask for work before the meeting.
const INSTRUCTION =
	/\b(?:prep|prepare|prepared|preparing|preparation|bring|submit|send|deliver|draft|finali[sz]e|complete|read)\b/u;
// Words that make a clause an instruction rather than a topic: a request, an
// obligation, or a requirement.
const DIRECTIVE =
	/\b(?:please|must|should|need|needs|needed|required|require|requires|necessary|have\s+to|has\s+to|due|come\s+prepared)\b/u;
// An imperative clause starts with the instruction verb ("bring the figures").
const IMPERATIVE = /^(?:prep|prepare|bring|submit|send|deliver|draft|finali[sz]e|complete|read)\b/u;
const NEGATION = /\b(?:no|not|never|without|nothing|none)\b/u;
const AGENDA_ONLY =
	/\b(?:agenda\s+(?:mention\s+|item\s+)?only|for\s+(?:your\s+)?information\s+only|fyi\s+only|no\s+action\s+(?:is\s+)?(?:needed|required))\b/u;
// Who a clause is about. Julian is "Julian", "you", "I", "we" or "everyone";
// a clause with no stated subject (an imperative or a passive) is for Julian too.
const JULIAN_WORDS = new Set(["julian", "you", "your", "i", "me", "my", "we", "everyone", "all", "please"]);
// Words before a verb that are not a person: "preparation is", "it will".
const NOT_A_PERSON = new Set(["it", "this", "that", "there", "which", "nothing", "no", "prep", "preparation"]);
const LEADING_SUBJECT = new RegExp(`^([a-z][\\w-]*)\\s+${SUBJECT_VERB}`, "u");
// An exemption's scope: "FYI only for Julian", "not required for attendees".
const SCOPE = /\bfor\s+(?:the\s+)?(?:other\s+)?([a-z][\w-]*)/u;
const SCOPE_IGNORED = new Set(["your", "information", "this", "that", "the", "a", "an", "now"]);

/**
 * Whether a clause concerns Julian. A named person or group other than Julian
 * ("Maya must ...", "... for attendees") makes it about someone else.
 */
function concernsJulian(clause: string, exemption: boolean): boolean {
	const subject = LEADING_SUBJECT.exec(clause)?.[1];
	if (subject !== undefined && !NOT_A_PERSON.has(subject)) return JULIAN_WORDS.has(subject);
	if (exemption) {
		const scope = [...clause.matchAll(new RegExp(SCOPE.source, "gu"))]
			.map((match) => match[1] ?? "")
			.find((word) => !SCOPE_IGNORED.has(word));
		if (scope !== undefined) return JULIAN_WORDS.has(scope);
	}
	return true;
}

type ClauseKind = "instruction" | "exemption" | "topic";
interface Clause {
	readonly kind: ClauseKind;
	/** Whether the clause concerns Julian (or names nobody), as opposed to other people only. */
	readonly forJulian: boolean;
}

/** Judge one clause by its own negation and subject. */
export function judgeClause(clause: string): Clause {
	if (AGENDA_ONLY.test(clause)) return { kind: "exemption", forJulian: concernsJulian(clause, true) };
	if (!INSTRUCTION.test(clause)) return { kind: "topic", forJulian: concernsJulian(clause, false) };
	if (NEGATION.test(clause)) return { kind: "exemption", forJulian: concernsJulian(clause, true) };
	if (DIRECTIVE.test(clause) || IMPERATIVE.test(clause))
		return { kind: "instruction", forJulian: concernsJulian(clause, false) };
	return { kind: "topic", forJulian: concernsJulian(clause, false) };
}

// A structured relation set by Julian. It overrides free text.
const RELATION_MARKER = /(?:^|(?<=[\s>([]))jarvis-relation\s*:\s*(preparation|agenda)(?=$|[\s,;.)\]<"'])/giu;

/**
 * Preparation-needed, agenda mention, or neither. A `Jarvis-Relation:` marker on
 * an event Julian organised decides directly; two different values are
 * contradictory and give `conflict`, which the matcher scores 0. Otherwise each clause is judged on its own:
 * - an affirmative instruction for Julian, or with no stated subject, gives preparation;
 * - else an exemption for Julian, or with no stated subject, gives agenda. An
 *   exemption scoped to others ("for attendees") cancels nothing;
 * - else the topic words decide.
 * This free-text reading is a heuristic.
 */
export type DeclaredRelation = "preparation" | "agenda" | "conflict";

/**
 * The relation Julian declared with `Jarvis-Relation:` markers on an event he
 * organised: one value, `conflict` for two different values, or null. Markers
 * in someone else's invite declare nothing.
 */
export function declaredRelation(title: string, description: string, organizerSelf: boolean): DeclaredRelation | null {
	if (!organizerSelf) return null;
	const raw = withoutMarkers(`${title}\n${description}`);
	const relations = new Set(
		[...plainText(raw).matchAll(RELATION_MARKER)].map((match) => (match[1] ?? "").toLowerCase()),
	);
	if (relations.size === 0) return null;
	return relations.size > 1 ? "conflict" : relations.has("preparation") ? "preparation" : "agenda";
}

export function classifyEvent(title: string, description: string, organizerSelf = false): EventRelation {
	const declared = declaredRelation(title, description, organizerSelf);
	if (declared !== null) return declared;
	const raw = withoutMarkers(`${title}\n${description}`);
	const text = normalizeText(plainText(raw).replace(RELATION_MARKER, " "));
	const clauses = clausesOf(text).map((clause) => ({ clause, ...judgeClause(clause) }));
	if (clauses.some((entry) => entry.kind === "instruction" && entry.forJulian)) return "preparation";
	if (clauses.some((entry) => entry.kind === "exemption" && entry.forJulian)) return "agenda";
	// Topic words only from clauses that are not about other people's exemptions or tasks.
	const topics = clauses
		.filter((entry) => entry.kind === "topic" || entry.forJulian)
		.map((entry) => entry.clause)
		.join("\n");
	if (PREPARATION.test(topics)) return "preparation";
	return AGENDA.test(topics) ? "agenda" : "none";
}

/** Jarvis's own scheduled work blocks (`calendar/gws-provider.ts`). They are excluded as self-made copies of tasks. */
export function isJarvisBlock(title: string, description: string): boolean {
	return title.startsWith("Jarvis: ") && /^Task ID: [0-9a-f-]{36}\nReason: /iu.test(description);
}
