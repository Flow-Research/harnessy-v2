# Pipeline evals

A pipeline eval is a repeatable test that scores the output of one pipeline against results that a person recorded. The command is `harnessy evals`. The first pipeline with an adapter is `meeting-followups`: the capture of follow-ups from a meeting note.

The engineering loop measures if a code change is faster or breaks tests. A pipeline eval measures a different thing: if the pipeline gives the correct result for a real input.

## Eval case

An eval case is one JSON file with the schema `harnessy.eval-case/v1`. It has three parts:

- `input.note`: the path of the meeting note. A relative path starts at the folder of the case file.
- `expected.items`: the follow-ups that a person expects. Each item has an `id`, the `match` terms, and an optional `project`.
- `expected.complete`: `true` only if `items` lists every correct follow-up of the note.

An output is an expected item if it contains all terms of one alternative in `match`. Terms match whole words. Case, accents and punctuation do not count. One output is used for one expected item only.

```json
{
	"schema": "harnessy.eval-case/v1",
	"id": "weekly-sync",
	"pipeline": "meeting-followups",
	"origin": "miss",
	"recorded": "2026-12-12",
	"input": { "note": "../meetings/weekly-sync.md" },
	"expected": {
		"complete": false,
		"items": [{ "id": "registry", "match": [["register", "company"], ["registry"]], "project": "alpha" }]
	}
}
```

The `origin` is `miss` (a person recorded a lost or mislabelled output), `sample` (a person labelled a real input in full) or `synthetic`.

Do not put a real case in this repository. A real case contains private meeting text. Keep real cases in a private folder. The repository tests use synthetic notes only.

## Metrics

| Metric | Meaning | Not measured (`null`) when |
|---|---|---|
| `recall` | Expected items that the pipeline gave, divided by all expected items. | No case has an expected item. |
| `precision` | Outputs that are an expected item, divided by all outputs. Complete cases only. | No case is complete. |
| `projectAccuracy` | Found items with the stated project, divided by found items that state a project. | No found item states a project. |

The counts of all cases are added before the division. A run calls no model and no network. The report contains no time. Thus the same cases and the same code give the same report.

## Commands

Record a lost follow-up. The command makes the case file of the note if the note has none:

```bash
harnessy evals miss --cases <private folder> --note <note.md> \
  --item registry --match "register+company|registry" --project alpha
```

In `--match`, `+` joins terms that must all occur and `|` separates alternatives. The output field `foundToday` is `true` if the current capture gives the item. Use it to make sure that the terms are not too loose.

Run all cases and write a report:

```bash
harnessy evals run --cases <private folder> --out baseline.json
```

Compare a change with a baseline of the same cases:

```bash
harnessy evals run --cases <private folder> --baseline baseline.json
```

The exit code is 0 if the comparison passes. The exit code is 1 for `regression` and for `not_comparable`. The exit code is 2 for a refusal, for example a case file that is not valid.

A comparison is a `regression` if one of these conditions is true:

- A metric is lower than in the baseline.
- A metric that the baseline measured is not measured now.
- An item that the baseline found is lost.
- A project that was correct in the baseline is wrong now.

A better total does not hide a lost item. A comparison is `not_comparable` if the cases are not the same as the cases of the baseline. In that condition, make a new baseline with the new cases on the code before the change.

## Limits

- One adapter exists: `meeting-followups`. It reads the note file as the Fathom poll does. It does not read the transcript.
- A case that cannot run stops the run. No case is skipped.
- The metrics are not in the engineering loop metric registry, and no CI job runs them.
- No screen records a miss. Use `harnessy evals miss`.
