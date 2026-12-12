import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NodeServices } from "@effect/platform-node";
import { Effect, Exit } from "effect";
import { Command } from "effect/cli";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

import { evalsCommand, liveEvalsCliDeps, makeEvalsCommand } from "../src/cli/evals.ts";
import { EVAL_CASE_SCHEMA, type EvalCase, EvalRefused, foldEvalText, parseEvalCase } from "../src/evals/case.ts";
import {
	compareEvalReports,
	EVAL_REPORT_SCHEMA,
	evalCaseIdForNote,
	evalCasesDigest,
	loadEvalCases,
	meetingFollowupOutputs,
	parseEvalBaseline,
	parseMatchOption,
	recordMiss,
	runEvalCases,
} from "../src/evals/run.ts";
import { evalMetrics, scoreEvalCase } from "../src/evals/score.ts";

let root: string;
let log: MockInstance<typeof console.log>;

/** A synthetic note in the shape that the Fathom import writes. No real meeting. */
const NOTE = [
	"# Weekly Sync",
	"",
	"## Metadata",
	"",
	"- Date: 2026-11-27",
	"- Source Type: fathom",
	"- Source Ref: fathom:1001",
	"- Project: alpha",
	"- Participants: Ada Obi, Bola Ade",
	"- Fingerprint: fathom:1001:2026-11-27T09:00:00Z",
	"- Recording: https://fathom.video/share/abc",
	"- Recorded By: Ada Obi",
	"",
	"## Executive Summary",
	"",
	"### Topics",
	"",
	"  - **Decision:** Register the new company with the registry.",
	"",
	"### Next Steps",
	"",
	"  - **Ada:**",
	"      - Send the price list to the buyer.",
	"      - Book the hall for the launch.",
	"  - **Bola:**",
	"      - Share the supplier contacts.",
	"",
].join("\n");

const caseOf = (over: Partial<EvalCase> = {}, items?: EvalCase["expected"]["items"], complete = true): unknown => ({
	schema: EVAL_CASE_SCHEMA,
	id: "weekly-sync",
	pipeline: "meeting-followups",
	origin: "synthetic",
	recorded: "2026-11-28",
	input: { note: "notes/weekly-sync.md" },
	expected: {
		complete,
		items: items ?? [
			{ id: "price-list", match: [["price", "list"]], project: "alpha" },
			{ id: "hall", match: [["venue"], ["book", "hall"]], project: "beta" },
			{ id: "contacts", match: [["supplier contacts"]] },
			{ id: "registry", match: [["register", "company"]], project: "alpha", comment: "Stated as a decision." },
		],
	},
	...over,
});

const cases = () => join(root, "cases");
const notePath = () => join(cases(), "notes", "weekly-sync.md");
const writeCase = (name: string, value: unknown) => writeFileSync(join(cases(), name), JSON.stringify(value));
const refusal = (body: () => unknown): string => {
	try {
		body();
	} catch (error) {
		if (error instanceof EvalRefused) return error.code;
		throw error;
	}
	return "no refusal";
};

const cli = (args: ReadonlyArray<string>) =>
	Effect.runPromiseExit(
		Command.runWith(makeEvalsCommand({ today: () => "2026-12-12" }), { version: "test" })(args).pipe(
			Effect.provide(NodeServices.layer),
		),
	);
const lastJson = () => JSON.parse(String(log.mock.calls.at(-1)?.[0]));

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "hsy-evals-"));
	mkdirSync(join(cases(), "notes"), { recursive: true });
	writeFileSync(notePath(), NOTE);
	log = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = undefined;
	rmSync(root, { recursive: true, force: true });
});

describe("eval case format", () => {
	it("accepts a full case and trims its texts", () => {
		const parsed = parseEvalCase(caseOf());
		expect(parsed.expected.items).toHaveLength(4);
		expect(parsed.expected.items[3]).toEqual({
			id: "registry",
			match: [["register", "company"]],
			project: "alpha",
			comment: "Stated as a decision.",
		});
		expect(parsed.expected.items[2]).toEqual({ id: "contacts", match: [["supplier contacts"]] });
	});

	it("refuses each malformed part with its own code", () => {
		const item = { id: "a", match: [["x"]] };
		const bad: ReadonlyArray<readonly [string, unknown]> = [
			["invalid_case", []],
			["invalid_schema", caseOf({ schema: "other" as never })],
			["invalid_case_id", caseOf({ id: "Has Space" })],
			["unknown_pipeline", caseOf({ pipeline: "brief" as never })],
			["invalid_origin", caseOf({ origin: "guess" as never })],
			["invalid_recorded", caseOf({ recorded: "2026-02-30" })],
			["invalid_recorded", caseOf({ recorded: "yesterday" })],
			["invalid_input", caseOf({ input: { note: " " } })],
			["invalid_expected", caseOf({ expected: { complete: "yes", items: [] } as never })],
			[
				"invalid_expected",
				caseOf(
					{},
					Array.from({ length: 101 }, (_, n) => ({ id: `i${n}`, match: [["x"]] })),
				),
			],
			["invalid_expected", caseOf({}, [], false)],
			["invalid_item", caseOf({}, ["text" as never])],
			["invalid_item_id", caseOf({}, [{ id: "Bad Id", match: [["x"]] }])],
			["invalid_match", caseOf({}, [{ id: "a", match: [] }])],
			["invalid_match", caseOf({}, [{ id: "a", match: [[]] }])],
			["invalid_match", caseOf({}, [{ id: "a", match: [["..."]] }])],
			["invalid_project", caseOf({}, [{ ...item, project: "" }])],
			["invalid_comment", caseOf({}, [{ ...item, comment: "x".repeat(501) }])],
			["duplicate_item_id", caseOf({}, [item, item])],
		];
		for (const [code, value] of bad) expect(refusal(() => parseEvalCase(value))).toBe(code);
		// A complete case with no item is valid: the pipeline must give nothing.
		expect(parseEvalCase(caseOf({}, [], true)).expected.items).toEqual([]);
	});

	it("folds case, accents and punctuation", () => {
		expect(foldEvalText("  Café-CAC: (Abuja)! ")).toBe("cafe cac abuja");
	});
});

describe("eval scoring", () => {
	const outputs = [
		{ text: "Send the price list to the buyer.", project: "alpha" },
		{ text: "Book the hall for the launch.", project: "alpha" },
		{ text: "Share the supplier contacts.", project: null },
	];

	it("counts found, lost, unexpected and wrong-project items", () => {
		const score = scoreEvalCase(parseEvalCase(caseOf()), outputs);
		expect(score).toEqual({
			expected: 4,
			produced: 3,
			found: 3,
			missed: ["registry"],
			unexpected: [],
			projectScored: 2,
			projectCorrect: 1,
			wrongProject: [{ id: "hall", expected: "beta", actual: "alpha" }],
		});
		expect(evalMetrics([score])).toEqual({
			recall: { value: 0.75, count: 3, of: 4 },
			precision: { value: 1, count: 3, of: 3 },
			projectAccuracy: { value: 0.5, count: 1, of: 2 },
		});
	});

	it("matches whole words only, and gives one output to one item", () => {
		const one = parseEvalCase(
			caseOf({}, [
				{ id: "first", match: [["list"]] },
				{ id: "second", match: [["list"]] },
				{ id: "part", match: [["hal"]] },
			]),
		);
		const score = scoreEvalCase(one, outputs);
		expect(score.found).toBe(1);
		expect(score.missed).toEqual(["second", "part"]);
		expect(score.unexpected).toEqual(["Book the hall for the launch.", "Share the supplier contacts."]);
	});

	it("does not judge extra outputs of a case that is not complete, and reports unmeasured metrics as null", () => {
		const partial = scoreEvalCase(parseEvalCase(caseOf({}, [{ id: "hall", match: [["hall"]] }], false)), outputs);
		expect(partial.unexpected).toBeNull();
		expect(evalMetrics([partial])).toEqual({
			recall: { value: 1, count: 1, of: 1 },
			precision: { value: null, count: 0, of: 0 },
			projectAccuracy: { value: null, count: 0, of: 0 },
		});
		expect(evalMetrics([]).recall.value).toBeNull();
	});
});

describe("eval run", () => {
	it("gives the real capture output of a note to the scorer", () => {
		expect(meetingFollowupOutputs(notePath())).toEqual([
			{ text: "Send the price list to the buyer.", project: "alpha" },
			{ text: "Book the hall for the launch.", project: "alpha" },
			{ text: "Share the supplier contacts.", project: "alpha" },
		]);
		writeCase("weekly-sync.json", caseOf());
		const report = runEvalCases(loadEvalCases(cases()));
		expect(report.schema).toBe(EVAL_REPORT_SCHEMA);
		expect(report.cases[0]!.score.missed).toEqual(["registry"]);
		expect(report.metrics.recall.value).toBe(0.75);
		// The same cases and the same code give the same report.
		expect(runEvalCases(loadEvalCases(cases()))).toEqual(report);
	});

	it("reads an absolute note path, and stops when a note is not a meeting note", () => {
		writeCase("weekly-sync.json", caseOf({ input: { note: notePath() } }));
		expect(runEvalCases(loadEvalCases(cases())).cases).toHaveLength(1);
		writeFileSync(notePath(), "# Not a meeting note\n");
		expect(refusal(() => runEvalCases(loadEvalCases(cases())))).toBe("note_unreadable");
		expect(refusal(() => meetingFollowupOutputs(join(root, "missing.md")))).toBe("note_unreadable");
	});

	it("refuses a folder that cannot give a trusted set of cases", () => {
		expect(refusal(() => loadEvalCases(join(root, "missing")))).toBe("cases_unreadable");
		expect(refusal(() => loadEvalCases(cases()))).toBe("no_cases");
		writeFileSync(join(cases(), "broken.json"), "{");
		expect(refusal(() => loadEvalCases(cases()))).toBe("invalid_json");
		writeFileSync(join(cases(), "broken.json"), `"${"x".repeat(262_144)}"`);
		expect(refusal(() => loadEvalCases(cases()))).toBe("file_too_large");
		rmSync(join(cases(), "broken.json"));
		mkdirSync(join(cases(), "folder.json"));
		expect(refusal(() => loadEvalCases(cases()))).toBe("file_unreadable");
		rmSync(join(cases(), "folder.json"), { recursive: true });
		writeCase("a.json", caseOf());
		writeCase("b.json", caseOf());
		expect(refusal(() => loadEvalCases(cases()))).toBe("duplicate_case_id");
		for (let n = 0; n < 501; n += 1) writeFileSync(join(cases(), `many-${n}.json`), "{}");
		expect(refusal(() => loadEvalCases(cases()))).toBe("too_many_cases");
	});

	it("gives one digest to the same cases in any order", () => {
		const a = parseEvalCase(caseOf({ id: "a" }));
		const b = parseEvalCase(caseOf({ id: "b" }));
		expect(evalCasesDigest([a, b])).toBe(evalCasesDigest([b, a]));
		expect(evalCasesDigest([a, b, a])).not.toBe(evalCasesDigest([a, b]));
		expect(evalCasesDigest([a])).not.toBe(evalCasesDigest([b]));
	});
});

describe("eval comparison", () => {
	const report = () => {
		writeCase("weekly-sync.json", caseOf());
		return runEvalCases(loadEvalCases(cases()));
	};
	const stored = (value: unknown) => parseEvalBaseline(JSON.parse(JSON.stringify(value)));

	it("passes on the same result and on a better one", () => {
		const base = report();
		expect(compareEvalReports(stored(base), base).verdict).toBe("pass");
		// The capture now gives the lost item too.
		writeFileSync(
			notePath(),
			NOTE.replace("  - **Bola:**", "      - Register the company with the registry.\n  - **Bola:**"),
		);
		const better = runEvalCases(loadEvalCases(cases()));
		const comparison = compareEvalReports(stored(base), better);
		expect(comparison.verdict).toBe("pass");
		expect(comparison.metrics[0]).toEqual({ name: "recall", baseline: 0.75, current: 1 });
	});

	it("reports a lost item, a lower metric and a newly wrong project", () => {
		const base = report();
		writeFileSync(
			notePath(),
			NOTE.replace("      - Send the price list to the buyer.\n", "").replace(
				"- Project: alpha",
				"- Project: gamma",
			),
		);
		const worse = compareEvalReports(stored(base), runEvalCases(loadEvalCases(cases())));
		expect(worse.verdict).toBe("regression");
		expect(worse.newlyMissed).toEqual([{ case: "weekly-sync", item: "price-list" }]);
		// "hall" was wrong before, so it is not newly wrong. "price-list" is lost, so its project is not judged.
		expect(worse.newlyWrongProject).toEqual([]);
		expect(worse.reasons).toContain("recall fell from 0.75 to 0.5.");
		expect(worse.reasons).toContain("Case weekly-sync lost the item price-list.");
	});

	it("does not let a better total hide a newly wrong project or an unmeasured metric", () => {
		const base = report();
		// One more item is found, and the project of an item that was right is now wrong.
		writeFileSync(
			notePath(),
			NOTE.replace("  - **Bola:**", "      - Register the company with the registry.\n  - **Bola:**").replace(
				"- Project: alpha",
				"- Project: beta",
			),
		);
		const mixed = compareEvalReports(stored(base), runEvalCases(loadEvalCases(cases())));
		expect(mixed.verdict).toBe("regression");
		expect(mixed.newlyWrongProject).toEqual([{ case: "weekly-sync", item: "price-list" }]);
		const unmeasured = compareEvalReports(stored(base), {
			...base,
			metrics: { ...base.metrics, precision: { value: null, count: 0, of: 0 } },
		});
		expect(unmeasured.reasons).toEqual(["precision was 1 and is not measured now."]);
	});

	it("is not comparable when the cases are not the same, and refuses a file that is not a report", () => {
		const base = report();
		writeCase("weekly-sync.json", caseOf({}, [{ id: "hall", match: [["hall"]] }]));
		const other = compareEvalReports(stored(base), runEvalCases(loadEvalCases(cases())));
		expect(other.verdict).toBe("not_comparable");
		expect(other.newlyMissed).toEqual([]);
		const entry = base.cases[0]!;
		const bad: ReadonlyArray<unknown> = [
			null,
			{ ...base, schema: "other" },
			{ ...base, casesDigest: "abc" },
			{ ...base, metrics: null },
			{ ...base, metrics: { ...base.metrics, recall: { value: "high" } } },
			{ ...base, cases: null },
			{ ...base, cases: [{ id: 1 }] },
			{ ...base, cases: [{ ...entry, score: { ...entry.score, missed: [1] } }] },
			{ ...base, cases: [{ ...entry, score: { ...entry.score, wrongProject: [{}] } }] },
		];
		for (const value of bad) expect(refusal(() => parseEvalBaseline(value))).toBe("invalid_baseline");
	});
});

describe("recording a miss", () => {
	const miss = (over: Partial<Parameters<typeof recordMiss>[0]> = {}) =>
		recordMiss({
			casesDir: cases(),
			note: notePath(),
			item: "registry",
			match: "register+company | registry",
			today: "2026-12-12",
			...over,
		});

	it("parses the match option", () => {
		expect(parseMatchOption("cac | register + company||+")).toEqual([["cac"], ["register", "company"]]);
		expect(evalCaseIdForNote("/x/12 Weekly_Sync (A).MD")).toBe("12-weekly_sync-a-");
	});

	it("makes a private case that is not complete, then adds a second item to it", () => {
		const first = miss({ project: "alpha", comment: "Stated as a decision." });
		const file = join(cases(), "weekly-sync.json");
		expect(first.report).toMatchObject({ case: "weekly-sync", file, created: true, items: 1, foundToday: false });
		expect(statSync(file).mode & 0o777).toBe(0o600);
		const stored = parseEvalCase(JSON.parse(readFileSync(file, "utf8")));
		expect(stored).toMatchObject({ origin: "miss", recorded: "2026-12-12", input: { note: "notes/weekly-sync.md" } });
		expect(stored.expected).toEqual({
			complete: false,
			items: [
				{
					id: "registry",
					match: [["register", "company"], ["registry"]],
					project: "alpha",
					comment: "Stated as a decision.",
				},
			],
		});
		// An item that the capture gives today, with another project than the one stated.
		const second = miss({ item: "hall", match: "hall", project: "beta", today: "2026-12-13" });
		expect(second.report).toMatchObject({ created: false, items: 2, foundToday: true, wrongProjectToday: true });
		expect(parseEvalCase(JSON.parse(readFileSync(file, "utf8"))).recorded).toBe("2026-12-12");
		expect(runEvalCases(loadEvalCases(cases())).metrics.recall).toEqual({ value: 0.5, count: 1, of: 2 });
	});

	it("refuses a second use of an item id, a bad term, another note's case and a file that is not a note", () => {
		miss();
		expect(refusal(() => miss())).toBe("duplicate_item_id");
		expect(refusal(() => miss({ item: "other", match: " + | " }))).toBe("invalid_match");
		expect(refusal(() => miss({ item: "Bad Id" }))).toBe("invalid_item_id");
		mkdirSync(join(root, "elsewhere"));
		writeFileSync(join(root, "elsewhere", "weekly-sync.md"), NOTE);
		expect(refusal(() => miss({ note: join(root, "elsewhere", "weekly-sync.md"), item: "x" }))).toBe(
			"case_of_another_note",
		);
		writeFileSync(join(root, "plain.md"), "# Plain\n");
		expect(refusal(() => miss({ note: join(root, "plain.md") }))).toBe("note_unreadable");
		writeFileSync(join(root, "---.md"), NOTE);
		expect(refusal(() => miss({ note: join(root, "---.md") }))).toBe("invalid_case_id");
	});
});

describe("harnessy evals CLI", () => {
	it("runs, writes the report and gates on a baseline", async () => {
		writeCase("weekly-sync.json", caseOf());
		const out = join(root, "reports", "base.json");
		expect(Exit.isSuccess(await cli(["run", "--cases", cases(), "--out", out]))).toBe(true);
		expect(lastJson()).toMatchObject({ ok: true, schema: EVAL_REPORT_SCHEMA, metrics: { recall: { value: 0.75 } } });
		expect(process.exitCode).toBeUndefined();
		expect(statSync(out).mode & 0o777).toBe(0o600);

		expect(Exit.isSuccess(await cli(["run", "--cases", cases(), "--baseline", out]))).toBe(true);
		expect(lastJson().comparison.verdict).toBe("pass");
		expect(process.exitCode).toBeUndefined();

		writeFileSync(notePath(), NOTE.replace("      - Book the hall for the launch.\n", ""));
		expect(Exit.isSuccess(await cli(["run", "--cases", cases(), "--baseline", out]))).toBe(true);
		expect(lastJson()).toMatchObject({ ok: true, comparison: { verdict: "regression" } });
		expect(process.exitCode).toBe(1);
	});

	it("records a miss, and prints a refusal with exit code 2", async () => {
		const args = ["miss", "--cases", cases(), "--note", notePath(), "--item", "registry", "--match", "registry"];
		expect(Exit.isSuccess(await cli([...args, "--project", "alpha", "--comment", "A decision."]))).toBe(true);
		expect(lastJson()).toMatchObject({ ok: true, created: true, item: { project: "alpha", comment: "A decision." } });
		expect(process.exitCode).toBeUndefined();
		expect(Exit.isSuccess(await cli(args))).toBe(true);
		expect(lastJson()).toMatchObject({ ok: false, error: "duplicate_item_id" });
		expect(process.exitCode).toBe(2);
	});

	it("fails on an error that is not a refusal, and has a live day", async () => {
		writeCase("weekly-sync.json", caseOf());
		// The report cannot be written below a file.
		const exit = await cli(["run", "--cases", cases(), "--out", join(notePath(), "report.json")]);
		expect(Exit.isFailure(exit)).toBe(true);
		expect(liveEvalsCliDeps.today()).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
		expect(evalsCommand).toBeDefined();
	});
});
