/**
 * An eval case: one input of a pipeline, the result that a person expects, and
 * the terms that decide if an output is that result.
 *
 * A case comes from real use (`miss`: the pipeline lost or mislabelled
 * something and a person recorded it; `sample`: a person labelled a real input
 * in full) or is written by hand (`synthetic`). Real cases hold private text,
 * so they live outside this repository. The repository holds the format, the
 * scorer and synthetic cases only.
 *
 * The expected result is a list of items. An item states its terms, not a full
 * sentence: an output is the item when every term of one alternative occurs in
 * the output text. The score is then a count, with no judgement at run time.
 */

export const EVAL_CASE_SCHEMA = "harnessy.eval-case/v1";

/** The pipelines that have an adapter. A case of another pipeline is refused. */
export const EVAL_PIPELINES = ["meeting-followups"] as const;
export type EvalPipeline = (typeof EVAL_PIPELINES)[number];

export const EVAL_ORIGINS = ["miss", "sample", "synthetic"] as const;
export type EvalOrigin = (typeof EVAL_ORIGINS)[number];

export const EVAL_ID_MAX = 96;
export const EVAL_TERM_MAX = 80;
export const EVAL_ITEMS_MAX = 100;
export const EVAL_ALTERNATIVES_MAX = 8;
export const EVAL_TERMS_MAX = 8;
export const EVAL_PATH_MAX = 1024;
export const EVAL_COMMENT_MAX = 500;

export interface EvalExpectedItem {
	/** A short key, unique in the case. A report names a lost item by this key. */
	readonly id: string;
	/**
	 * Alternatives. An output is this item when all terms of one alternative
	 * occur in its text as whole words, after folding (case, accents and
	 * punctuation removed).
	 */
	readonly match: ReadonlyArray<ReadonlyArray<string>>;
	/** The project that the output must carry. Absent: the project is not scored for this item. */
	readonly project?: string;
	/** Why the item is expected, for the person who reads the case. Not scored. */
	readonly comment?: string;
}

export interface EvalCase {
	readonly schema: typeof EVAL_CASE_SCHEMA;
	readonly id: string;
	readonly pipeline: EvalPipeline;
	readonly origin: EvalOrigin;
	/** The day the case was recorded, YYYY-MM-DD. */
	readonly recorded: string;
	readonly input: {
		/** Path of the meeting note. A relative path starts at the folder of the case file. */
		readonly note: string;
	};
	readonly expected: {
		/**
		 * True when `items` lists every output that is correct for this input.
		 * Only then is an output with no expected item counted as wrong. A case
		 * recorded from one miss is not complete.
		 */
		readonly complete: boolean;
		readonly items: ReadonlyArray<EvalExpectedItem>;
	};
}

/** A refusal with a stable code. The message says what to change. */
export class EvalRefused extends Error {
	readonly code: string;
	constructor(code: string, message: string = code) {
		super(message);
		this.name = "EvalRefused";
		this.code = code;
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);
const control = /[\p{Cc}\p{Cf}]/u;
const text = (value: unknown, max: number): value is string =>
	typeof value === "string" && value.trim().length > 0 && value.length <= max && !control.test(value);

export const EVAL_ID = /^[a-z0-9][a-z0-9._-]*$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;

/** Lower case, accents and punctuation removed, one space between words. */
export const foldEvalText = (value: string): string =>
	value
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();

const isRealDay = (day: string): boolean => {
	if (!DAY.test(day)) return false;
	const time = Date.parse(`${day}T00:00:00.000Z`);
	return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
};

const parseItem = (raw: unknown, where: string): EvalExpectedItem => {
	if (!isRecord(raw)) throw new EvalRefused("invalid_item", `${where}: an expected item must be an object.`);
	if (typeof raw.id !== "string" || raw.id.length > EVAL_ID_MAX || !EVAL_ID.test(raw.id))
		throw new EvalRefused("invalid_item_id", `${where}: an item id uses a-z, 0-9, ".", "_" and "-".`);
	if (!Array.isArray(raw.match) || raw.match.length === 0 || raw.match.length > EVAL_ALTERNATIVES_MAX)
		throw new EvalRefused(
			"invalid_match",
			`${where}: item ${raw.id} needs 1 to ${EVAL_ALTERNATIVES_MAX} alternatives.`,
		);
	const match = raw.match.map((alternative): ReadonlyArray<string> => {
		if (!Array.isArray(alternative) || alternative.length === 0 || alternative.length > EVAL_TERMS_MAX)
			throw new EvalRefused(
				"invalid_match",
				`${where}: item ${raw.id} has an alternative with no terms or too many.`,
			);
		return alternative.map((term): string => {
			// A term that folds to nothing would occur in every text.
			if (!text(term, EVAL_TERM_MAX) || foldEvalText(term).length === 0)
				throw new EvalRefused("invalid_match", `${where}: item ${raw.id} has a term with no letter or digit.`);
			return term.trim();
		});
	});
	const given = (key: string): boolean => raw[key] !== undefined && raw[key] !== null;
	if (given("project") && !text(raw.project, EVAL_ID_MAX))
		throw new EvalRefused("invalid_project", `${where}: item ${raw.id} has a project that is not a short text.`);
	if (given("comment") && !text(raw.comment, EVAL_COMMENT_MAX))
		throw new EvalRefused("invalid_comment", `${where}: item ${raw.id} has a comment that is too long or not text.`);
	return {
		id: raw.id,
		match,
		...(given("project") ? { project: (raw.project as string).trim() } : {}),
		...(given("comment") ? { comment: (raw.comment as string).trim() } : {}),
	};
};

/** Validate one case. `where` names the file in a refusal. */
export const parseEvalCase = (value: unknown, where = "case"): EvalCase => {
	if (!isRecord(value)) throw new EvalRefused("invalid_case", `${where}: a case must be a JSON object.`);
	if (value.schema !== EVAL_CASE_SCHEMA)
		throw new EvalRefused("invalid_schema", `${where}: schema must be ${EVAL_CASE_SCHEMA}.`);
	if (typeof value.id !== "string" || value.id.length > EVAL_ID_MAX || !EVAL_ID.test(value.id))
		throw new EvalRefused("invalid_case_id", `${where}: a case id uses a-z, 0-9, ".", "_" and "-".`);
	const pipeline = EVAL_PIPELINES.find((name) => name === value.pipeline);
	if (pipeline === undefined)
		throw new EvalRefused("unknown_pipeline", `${where}: pipeline must be one of: ${EVAL_PIPELINES.join(", ")}.`);
	const origin = EVAL_ORIGINS.find((name) => name === value.origin);
	if (origin === undefined)
		throw new EvalRefused("invalid_origin", `${where}: origin must be one of: ${EVAL_ORIGINS.join(", ")}.`);
	if (typeof value.recorded !== "string" || !isRealDay(value.recorded))
		throw new EvalRefused("invalid_recorded", `${where}: recorded must be a day that exists, as YYYY-MM-DD.`);
	if (!isRecord(value.input) || !text(value.input.note, EVAL_PATH_MAX))
		throw new EvalRefused("invalid_input", `${where}: input.note must be the path of a meeting note.`);
	if (
		!isRecord(value.expected) ||
		typeof value.expected.complete !== "boolean" ||
		!Array.isArray(value.expected.items)
	)
		throw new EvalRefused("invalid_expected", `${where}: expected needs complete (true or false) and items.`);
	if (value.expected.items.length > EVAL_ITEMS_MAX)
		throw new EvalRefused("invalid_expected", `${where}: a case holds at most ${EVAL_ITEMS_MAX} expected items.`);
	// A case with no item and no claim to be complete would score nothing.
	if (value.expected.items.length === 0 && !value.expected.complete)
		throw new EvalRefused("invalid_expected", `${where}: a case with no expected item must be complete.`);
	const items = value.expected.items.map((raw) => parseItem(raw, where));
	const ids = new Set(items.map((item) => item.id));
	if (ids.size !== items.length)
		throw new EvalRefused("duplicate_item_id", `${where}: two expected items have the same id.`);
	return {
		schema: EVAL_CASE_SCHEMA,
		id: value.id,
		pipeline,
		origin,
		recorded: value.recorded,
		input: { note: value.input.note.trim() },
		expected: { complete: value.expected.complete, items },
	};
};
