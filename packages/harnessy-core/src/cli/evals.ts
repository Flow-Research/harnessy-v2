/**
 * `harnessy evals`: run eval cases of a pipeline against the code of this
 * build, compare the result with a baseline, and record a miss as a case.
 * The commands print JSON. They call no model and no network.
 */
import { Console, Effect, Option } from "effect";
import { Command, Flag } from "effect/cli";

import { causeMessage, HarnessError } from "../errors.ts";
import { EvalRefused } from "../evals/case.ts";
import { type EvalOutcome, recordMiss, runEvals } from "../evals/run.ts";

export interface EvalsCliDeps {
	/** The day of a new record, YYYY-MM-DD. */
	readonly today: () => string;
}

export const liveEvalsCliDeps: EvalsCliDeps = { today: () => new Date().toISOString().slice(0, 10) };

const casesFlag = Flag.String("cases").pipe(
	Flag.withDescription(
		"Folder of case files (*.json). Real cases hold private text: keep the folder out of a shared repository.",
	),
);

/** Print the report and set the exit code. A refusal prints its code and message, with exit code 2. */
const finish = (body: () => EvalOutcome) =>
	Effect.try({ try: body, catch: (cause) => cause }).pipe(
		Effect.catch((cause) =>
			cause instanceof EvalRefused
				? Effect.succeed<EvalOutcome>({
						report: { ok: false, error: cause.code, message: cause.message },
						exitCode: 2,
					})
				: Effect.fail(new HarnessError({ message: causeMessage(cause), cause })),
		),
		Effect.flatMap((outcome) =>
			Console.log(JSON.stringify({ ok: outcome.exitCode !== 2, ...outcome.report }, null, 2)).pipe(
				Effect.andThen(
					Effect.sync(() => {
						if (outcome.exitCode !== 0) process.exitCode = outcome.exitCode;
					}),
				),
			),
		),
	);

/** Build `harnessy evals`; tests pass a fixed day. */
export const makeEvalsCommand = (deps: EvalsCliDeps = liveEvalsCliDeps) => {
	const run = Command.make(
		"run",
		{
			cases: casesFlag,
			baseline: Flag.String("baseline").pipe(
				Flag.optional,
				Flag.withDescription(
					"Report of an earlier run of the same cases. The exit code is 1 when a metric is lower, an item is lost, a project is newly wrong, or the cases are not the same.",
				),
			),
			out: Flag.String("out").pipe(Flag.optional, Flag.withDescription("File to write the report of this run to.")),
		},
		({ cases, baseline, out }) =>
			finish(() =>
				runEvals({
					casesDir: cases,
					...(Option.isSome(baseline) ? { baseline: baseline.value } : {}),
					...(Option.isSome(out) ? { out: out.value } : {}),
				}),
			),
	).pipe(
		Command.withDescription(
			"Run every case of the folder and print recall, precision and project accuracy, with the lost items of each case. Stores nothing unless --out is given.",
		),
	);

	const miss = Command.make(
		"miss",
		{
			cases: casesFlag,
			note: Flag.String("note").pipe(
				Flag.withDescription("Path of the meeting note whose follow-up was lost or got a wrong project."),
			),
			item: Flag.String("item").pipe(
				Flag.withDescription(
					'Short key of the expected follow-up, unique for the note. Example: "cac-registration".',
				),
			),
			match: Flag.String("match").pipe(
				Flag.withDescription(
					'Terms that a correct follow-up holds. "+" joins terms that must all occur; "|" separates alternatives. Example: "cac|register+company".',
				),
			),
			project: Flag.String("project").pipe(
				Flag.optional,
				Flag.withDescription("The project that the follow-up must carry. Without it the project is not scored."),
			),
			comment: Flag.String("comment").pipe(
				Flag.optional,
				Flag.withDescription("Why the follow-up is expected. Not scored."),
			),
		},
		({ cases, note, item, match, project, comment }) =>
			finish(() =>
				recordMiss({
					casesDir: cases,
					note,
					item,
					match,
					today: deps.today(),
					...(Option.isSome(project) ? { project: project.value } : {}),
					...(Option.isSome(comment) ? { comment: comment.value } : {}),
				}),
			),
	).pipe(
		Command.withDescription(
			"Record a lost or mislabelled meeting follow-up as an expected item of the case of its note. Makes the case file when the note has none.",
		),
	);

	return Command.make("evals").pipe(
		Command.withDescription(
			"Score a pipeline against recorded cases: run them, compare with a baseline, and record a miss as a new case",
		),
		Command.withSubcommands([run, miss] as const),
	);
};

export const evalsCommand = makeEvalsCommand();
