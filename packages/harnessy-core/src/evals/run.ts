/**
 * Run eval cases, compare a report with a baseline, and record a miss.
 *
 * A run reads every case file of one folder, gives each input to the real
 * pipeline code, and scores the outputs. It calls no model and no network, and
 * the report holds no time, so the same cases and the same code give the same
 * report. A comparison fails closed: a report for other cases is not
 * comparable, and "not comparable" is not a pass.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import * as Result from "effect/Result";

import { readFathomNoteForCapture } from "../jarvis/fathom/host.ts";
import { meetingFollowupPlan } from "../jarvis/tasks/meeting-followups.ts";
import {
	EVAL_CASE_SCHEMA,
	EVAL_ID,
	EVAL_ID_MAX,
	type EvalCase,
	type EvalExpectedItem,
	EvalRefused,
	parseEvalCase,
} from "./case.ts";
import {
	EVAL_METRIC_NAMES,
	type EvalCaseScore,
	type EvalMetrics,
	type EvalOutput,
	evalMetrics,
	scoreEvalCase,
} from "./score.ts";

export const EVAL_REPORT_SCHEMA = "harnessy.eval-report/v1";
/** A case file larger than this is not read. */
export const EVAL_CASE_MAX_BYTES = 262_144;
export const EVAL_CASES_MAX = 500;

export interface LoadedEvalCase {
	readonly file: string;
	readonly case: EvalCase;
}

export interface EvalReport {
	readonly schema: typeof EVAL_REPORT_SCHEMA;
	/** SHA-256 of the cases that were run. Two reports compare only when it is equal. */
	readonly casesDigest: string;
	readonly cases: ReadonlyArray<{
		readonly id: string;
		readonly pipeline: string;
		readonly origin: string;
		readonly score: EvalCaseScore;
	}>;
	readonly metrics: EvalMetrics;
}

export interface EvalComparison {
	readonly verdict: "pass" | "regression" | "not_comparable";
	readonly reasons: ReadonlyArray<string>;
	readonly metrics: ReadonlyArray<{
		readonly name: string;
		readonly baseline: number | null;
		readonly current: number | null;
	}>;
	/** Expected items that the baseline found and this run lost. */
	readonly newlyMissed: ReadonlyArray<{ readonly case: string; readonly item: string }>;
	/** Found items whose project was right in the baseline and is wrong now. */
	readonly newlyWrongProject: ReadonlyArray<{ readonly case: string; readonly item: string }>;
}

/** What a command prints, and its exit code. */
export interface EvalOutcome {
	readonly report: Readonly<Record<string, unknown>>;
	readonly exitCode: number;
}

const readJson = (file: string): unknown => {
	const content = Result.getOrUndefined(Result.try(() => readFileSync(file, "utf8")));
	if (content === undefined) throw new EvalRefused("file_unreadable", `Cannot read ${file}.`);
	if (Buffer.byteLength(content) > EVAL_CASE_MAX_BYTES)
		throw new EvalRefused("file_too_large", `${file} is larger than ${EVAL_CASE_MAX_BYTES} bytes.`);
	const parsed = Result.try(() => JSON.parse(content) as unknown);
	if (Result.isFailure(parsed)) throw new EvalRefused("invalid_json", `${file} is not JSON.`);
	return parsed.success;
};

/** Every `*.json` file of the folder, in name order. Sub-folders are not read. */
export const loadEvalCases = (casesDir: string): ReadonlyArray<LoadedEvalCase> => {
	const dir = resolve(casesDir);
	const names = Result.getOrUndefined(Result.try(() => readdirSync(dir)));
	if (names === undefined) throw new EvalRefused("cases_unreadable", `Cannot read the cases folder ${dir}.`);
	const files = names.filter((name) => name.endsWith(".json")).sort();
	if (files.length === 0) throw new EvalRefused("no_cases", `${dir} holds no case file (*.json).`);
	if (files.length > EVAL_CASES_MAX)
		throw new EvalRefused("too_many_cases", `${dir} holds more than ${EVAL_CASES_MAX} case files.`);
	const loaded = files.map((name) => {
		const file = join(dir, name);
		return { file, case: parseEvalCase(readJson(file), name) };
	});
	const seen = new Map<string, string>();
	for (const entry of loaded) {
		const earlier = seen.get(entry.case.id);
		if (earlier !== undefined)
			throw new EvalRefused(
				"duplicate_case_id",
				`${basename(earlier)} and ${basename(entry.file)} have the case id ${entry.case.id}.`,
			);
		seen.set(entry.case.id, entry.file);
	}
	return loaded;
};

/** The note of a case: an absolute path, or a path that starts at the folder of the case file. */
export const evalNotePath = (entry: LoadedEvalCase): string =>
	isAbsolute(entry.case.input.note) ? entry.case.input.note : resolve(dirname(entry.file), entry.case.input.note);

/**
 * What the meeting follow-up capture gives for one note: the text and the
 * project of each follow-up, as the Fathom poll would store them. It reads the
 * note file and nothing else.
 */
export const meetingFollowupOutputs = (notePath: string): ReadonlyArray<EvalOutput> => {
	const note = readFathomNoteForCapture(notePath);
	if (note === null)
		throw new EvalRefused(
			"note_unreadable",
			`${notePath} cannot be read as a meeting note that the Fathom import wrote.`,
		);
	// The owner names change the status of an item only, and the status is not scored.
	return meetingFollowupPlan(note, { ownerNames: [], loginName: null }).batch.items.map((item) => ({
		text: item.title,
		project: item.project,
	}));
};

const outputsOf = (entry: LoadedEvalCase): ReadonlyArray<EvalOutput> => meetingFollowupOutputs(evalNotePath(entry));

/** The digest of the parsed cases, in id order. The file names and the folder do not change it. */
export const evalCasesDigest = (cases: ReadonlyArray<EvalCase>): string =>
	createHash("sha256")
		.update(JSON.stringify([...cases].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))))
		.digest("hex");

/** Run every case. A case that cannot run stops the run: a case never leaves the count without a word. */
export const runEvalCases = (loaded: ReadonlyArray<LoadedEvalCase>): EvalReport => {
	const cases = loaded.map((entry) => ({
		id: entry.case.id,
		pipeline: entry.case.pipeline,
		origin: entry.case.origin,
		score: scoreEvalCase(entry.case, outputsOf(entry)),
	}));
	return {
		schema: EVAL_REPORT_SCHEMA,
		casesDigest: evalCasesDigest(loaded.map((entry) => entry.case)),
		cases,
		metrics: evalMetrics(cases.map((entry) => entry.score)),
	};
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value);
const strings = (value: unknown): value is ReadonlyArray<string> =>
	Array.isArray(value) && value.every((entry) => typeof entry === "string");

/** The parts of a stored report that a comparison reads. Anything else in the file is ignored. */
interface BaselineReport {
	readonly casesDigest: string;
	readonly metrics: Readonly<Record<string, number | null>>;
	readonly cases: ReadonlyArray<{
		readonly id: string;
		readonly missed: ReadonlyArray<string>;
		readonly wrongProject: ReadonlyArray<string>;
	}>;
}

/** Validate a stored report for use as a baseline. */
export const parseEvalBaseline = (value: unknown, where = "baseline"): BaselineReport => {
	const refuse = (detail: string): never => {
		throw new EvalRefused("invalid_baseline", `${where}: ${detail}`);
	};
	if (!isRecord(value) || value.schema !== EVAL_REPORT_SCHEMA) return refuse(`schema must be ${EVAL_REPORT_SCHEMA}.`);
	if (typeof value.casesDigest !== "string" || !/^[0-9a-f]{64}$/u.test(value.casesDigest))
		return refuse("casesDigest must be a SHA-256 in hex.");
	const stored = value.metrics;
	if (!isRecord(stored)) return refuse("metrics is missing.");
	const metrics: Record<string, number | null> = {};
	for (const name of EVAL_METRIC_NAMES) {
		const entry = stored[name];
		if (
			!isRecord(entry) ||
			!(entry.value === null || (typeof entry.value === "number" && Number.isFinite(entry.value)))
		)
			return refuse(`metrics.${name}.value must be a number or null.`);
		metrics[name] = entry.value;
	}
	if (!Array.isArray(value.cases)) return refuse("cases is missing.");
	const cases = value.cases.map((raw: unknown) => {
		if (!isRecord(raw) || typeof raw.id !== "string" || !isRecord(raw.score))
			return refuse("a case has no id or no score.");
		const wrong = raw.score.wrongProject;
		if (!strings(raw.score.missed) || !Array.isArray(wrong))
			return refuse(`case ${raw.id} has no missed or wrongProject list.`);
		const wrongProject = wrong.map((entry: unknown) =>
			isRecord(entry) && typeof entry.id === "string"
				? entry.id
				: refuse(`case ${raw.id} has a wrongProject entry with no id.`),
		);
		return { id: raw.id, missed: raw.score.missed, wrongProject };
	});
	return { casesDigest: value.casesDigest, metrics, cases };
};

/**
 * Compare a run with a baseline of the same cases.
 *
 * `regression` when a metric is lower, when a metric that the baseline
 * measured is not measured now, when an item that the baseline found is lost,
 * or when a project that was right is wrong. A better total does not hide a
 * lost item. `not_comparable` when the cases are not the same.
 */
export const compareEvalReports = (baseline: BaselineReport, current: EvalReport): EvalComparison => {
	const metrics = EVAL_METRIC_NAMES.map((name) => ({
		name,
		baseline: baseline.metrics[name] ?? null,
		current: current.metrics[name].value,
	}));
	if (baseline.casesDigest !== current.casesDigest)
		return {
			verdict: "not_comparable",
			reasons: [
				"The baseline was made with other cases. Make a new baseline with the same cases, on the code before the change.",
			],
			metrics,
			newlyMissed: [],
			newlyWrongProject: [],
		};
	const before = new Map(baseline.cases.map((entry) => [entry.id, entry]));
	const newlyMissed: Array<{ case: string; item: string }> = [];
	const newlyWrongProject: Array<{ case: string; item: string }> = [];
	for (const entry of current.cases) {
		const old = before.get(entry.id);
		const oldMissed = new Set(old?.missed ?? []);
		const oldWrong = new Set(old?.wrongProject ?? []);
		for (const item of entry.score.missed) if (!oldMissed.has(item)) newlyMissed.push({ case: entry.id, item });
		// An item that the baseline lost had no project to judge, so it is not "newly wrong".
		for (const wrong of entry.score.wrongProject)
			if (!oldWrong.has(wrong.id) && !oldMissed.has(wrong.id))
				newlyWrongProject.push({ case: entry.id, item: wrong.id });
	}
	const reasons = [
		...metrics.flatMap((entry) =>
			entry.baseline === null
				? []
				: entry.current === null
					? [`${entry.name} was ${entry.baseline} and is not measured now.`]
					: entry.current < entry.baseline
						? [`${entry.name} fell from ${entry.baseline} to ${entry.current}.`]
						: [],
		),
		...newlyMissed.map((entry) => `Case ${entry.case} lost the item ${entry.item}.`),
		...newlyWrongProject.map((entry) => `Case ${entry.case} gives the item ${entry.item} a wrong project now.`),
	];
	return { verdict: reasons.length === 0 ? "pass" : "regression", reasons, metrics, newlyMissed, newlyWrongProject };
};

const writePrivate = (file: string, value: unknown): void => {
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(value, null, "\t")}\n`, { mode: 0o600 });
	renameSync(temporary, file);
};

export interface RunEvalsOptions {
	readonly casesDir: string;
	/** A report of an earlier run. With it, the exit code is 1 unless the comparison passes. */
	readonly baseline?: string;
	/** Where to write the report of this run. */
	readonly out?: string;
}

/** `harnessy evals run`. */
export const runEvals = (options: RunEvalsOptions): EvalOutcome => {
	const report = runEvalCases(loadEvalCases(options.casesDir));
	if (options.out !== undefined) writePrivate(resolve(options.out), report);
	if (options.baseline === undefined) return { report: { ...report }, exitCode: 0 };
	const comparison = compareEvalReports(
		parseEvalBaseline(readJson(resolve(options.baseline)), basename(options.baseline)),
		report,
	);
	return { report: { ...report, comparison }, exitCode: comparison.verdict === "pass" ? 0 : 1 };
};

/** `a+b|c`: alternatives are separated by `|`, and the terms of one alternative by `+`. */
export const parseMatchOption = (value: string): ReadonlyArray<ReadonlyArray<string>> =>
	value
		.split("|")
		.map((alternative) =>
			alternative
				.split("+")
				.map((term) => term.trim())
				.filter((term) => term.length > 0),
		)
		.filter((alternative) => alternative.length > 0);

/** A case id from the file name of a note: lower case, other characters become `-`. */
export const evalCaseIdForNote = (notePath: string): string =>
	basename(notePath)
		.replace(/\.md$/iu, "")
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/gu, "-")
		.replace(/^[^a-z0-9]+/u, "")
		.slice(0, EVAL_ID_MAX);

export interface RecordMissOptions {
	readonly casesDir: string;
	/** The meeting note whose follow-up was lost or mislabelled. */
	readonly note: string;
	/** The key of the expected item, unique in the case of this note. */
	readonly item: string;
	/** Terms in the `a+b|c` form. */
	readonly match: string;
	readonly project?: string;
	readonly comment?: string;
	/** The day of the record, YYYY-MM-DD. */
	readonly today: string;
}

/**
 * `harnessy evals miss`: add one expected item to the case of a note, and
 * make the case when the note has none. The case is not complete: it states
 * what was lost, not all that is correct. The report says if the pipeline
 * gives the item today, so a term that already matches is seen at once.
 */
export const recordMiss = (options: RecordMissOptions): EvalOutcome => {
	const casesDir = resolve(options.casesDir);
	const note = resolve(options.note);
	// Refuses a file that is not a meeting note, before anything is written.
	const outputs = meetingFollowupOutputs(note);
	const id = evalCaseIdForNote(note);
	if (!EVAL_ID.test(id)) throw new EvalRefused("invalid_case_id", `No case id can be made from the name of ${note}.`);
	const file = join(casesDir, `${id}.json`);
	const item = {
		id: options.item,
		match: parseMatchOption(options.match),
		...(options.project === undefined ? {} : { project: options.project }),
		...(options.comment === undefined ? {} : { comment: options.comment }),
	};
	const created = !existsSync(file);
	const earlier = created ? null : { file, case: parseEvalCase(readJson(file), basename(file)) };
	if (earlier !== null && evalNotePath(earlier) !== note)
		throw new EvalRefused("case_of_another_note", `${basename(file)} is the case of another note.`);
	// The whole case is parsed again, so a bad item or a second use of an id is refused here.
	const next = parseEvalCase(
		{
			schema: EVAL_CASE_SCHEMA,
			id,
			pipeline: "meeting-followups",
			origin: earlier?.case.origin ?? "miss",
			recorded: earlier?.case.recorded ?? options.today,
			input: { note: earlier?.case.input.note ?? relative(casesDir, note) },
			expected: {
				complete: earlier?.case.expected.complete ?? false,
				items: [...(earlier?.case.expected.items ?? []), item],
			},
		},
		basename(file),
	);
	const stored: EvalExpectedItem = next.expected.items.at(-1)!;
	const score = scoreEvalCase({ ...next, expected: { complete: false, items: [stored] } }, outputs);
	writePrivate(file, next);
	return {
		report: {
			case: id,
			file,
			created,
			item: stored,
			items: next.expected.items.length,
			// True when the pipeline gives this item today: then the terms match an output that exists.
			foundToday: score.found === 1,
			wrongProjectToday: score.wrongProject.length === 1,
		},
		exitCode: 0,
	};
};
