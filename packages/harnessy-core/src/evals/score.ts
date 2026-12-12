/**
 * The score of one eval case, and the metrics of a set of cases.
 *
 * Scoring is a count. An expected item is found when an output holds all terms
 * of one of its alternatives. One output stands for at most one expected item.
 * Nothing here calls a model, so the same case and the same outputs always
 * give the same score.
 */
import { type EvalCase, type EvalExpectedItem, foldEvalText } from "./case.ts";

/** One thing that the pipeline gave for the input of a case. */
export interface EvalOutput {
	readonly text: string;
	readonly project: string | null;
}

export interface EvalCaseScore {
	readonly expected: number;
	readonly produced: number;
	readonly found: number;
	/** Ids of the expected items that no output holds. */
	readonly missed: ReadonlyArray<string>;
	/** Outputs that are no expected item. Null when the case is not complete, so they cannot be judged. */
	readonly unexpected: ReadonlyArray<string> | null;
	/** Found items that state a project. */
	readonly projectScored: number;
	readonly projectCorrect: number;
	readonly wrongProject: ReadonlyArray<{
		readonly id: string;
		readonly expected: string;
		readonly actual: string | null;
	}>;
}

/** True when every term of one alternative occurs in `folded` as whole words. */
const holds = (folded: string, item: EvalExpectedItem): boolean =>
	item.match.some((alternative) => alternative.every((term) => ` ${folded} `.includes(` ${foldEvalText(term)} `)));

/**
 * Score the outputs of one case. Expected items are taken in case order, and
 * each takes the first output, in output order, that holds it and that no
 * earlier item took. The order makes the result the same on every run.
 */
export const scoreEvalCase = (evalCase: EvalCase, outputs: ReadonlyArray<EvalOutput>): EvalCaseScore => {
	const folded = outputs.map((output) => foldEvalText(output.text));
	const taken = new Set<number>();
	const missed: string[] = [];
	const wrongProject: Array<EvalCaseScore["wrongProject"][number]> = [];
	let projectScored = 0;
	for (const item of evalCase.expected.items) {
		const at = folded.findIndex((value, index) => !taken.has(index) && holds(value, item));
		if (at < 0) {
			missed.push(item.id);
			continue;
		}
		taken.add(at);
		if (item.project === undefined) continue;
		projectScored += 1;
		const actual = outputs[at]!.project;
		if (actual !== item.project) wrongProject.push({ id: item.id, expected: item.project, actual });
	}
	return {
		expected: evalCase.expected.items.length,
		produced: outputs.length,
		found: taken.size,
		missed,
		unexpected: evalCase.expected.complete
			? outputs.filter((_, index) => !taken.has(index)).map((output) => output.text)
			: null,
		projectScored,
		projectCorrect: projectScored - wrongProject.length,
		wrongProject,
	};
};

/** A metric with the two counts behind it. `value` is null when the lower count is zero: not measured. */
export interface EvalMetric {
	readonly value: number | null;
	readonly count: number;
	readonly of: number;
}

export interface EvalMetrics {
	/** Share of expected items that the pipeline gave. */
	readonly recall: EvalMetric;
	/** Share of outputs that are an expected item. Complete cases only. */
	readonly precision: EvalMetric;
	/** Share of found items with the stated project. */
	readonly projectAccuracy: EvalMetric;
}

export const EVAL_METRIC_NAMES = ["recall", "precision", "projectAccuracy"] as const;

const metric = (count: number, of: number): EvalMetric => ({
	value: of === 0 ? null : Math.round((count / of) * 10_000) / 10_000,
	count,
	of,
});

/** Metrics over all cases: counts are summed first, so a large case weighs more than a small one. */
export const evalMetrics = (scores: ReadonlyArray<EvalCaseScore>): EvalMetrics => {
	const sum = (pick: (score: EvalCaseScore) => number): number =>
		scores.reduce((total, score) => total + pick(score), 0);
	const complete = scores.filter((score) => score.unexpected !== null);
	return {
		recall: metric(
			sum((score) => score.found),
			sum((score) => score.expected),
		),
		precision: metric(
			complete.reduce((total, score) => total + score.found, 0),
			complete.reduce((total, score) => total + score.produced, 0),
		),
		projectAccuracy: metric(
			sum((score) => score.projectCorrect),
			sum((score) => score.projectScored),
		),
	};
};
