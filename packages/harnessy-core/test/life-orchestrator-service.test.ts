import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { NodeServices } from "@effect/platform-node";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { HarnessError } from "../src/errors.ts";
import { resolveLifeOrchestratorSettings } from "../src/jarvis/life-orchestrator/config.ts";
import { canonicalLifeBriefPath, scanDeliveredLifeBriefs } from "../src/jarvis/life-orchestrator/history.ts";
import { runLifeDaily } from "../src/jarvis/life-orchestrator/service.ts";
import { LifeReadingLedger } from "../src/jarvis/life-orchestrator/store.ts";
import { CommandRunner } from "../src/runtime/command-runner.ts";

const roots: Array<string> = [];
const makeRoot = () => {
	const root = mkdtempSync(join(realpathSync(tmpdir()), "harnessy-life-service-"));
	roots.push(root);
	return root;
};

afterEach(() => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const dailyFixture = `import datetime
import json
import os
import pathlib
import shutil
import runpy
import sys

args = sys.argv[1:]
life = pathlib.Path(os.environ["AGENTS_LIFE_DIR"])
today = datetime.date.fromisoformat(args[args.index("--date") + 1])
canonical = life / today.strftime("%Y") / today.strftime("%b") / today.strftime("%d-daily-brief.md")
if "--preview-output" in args:
    path = pathlib.Path(args[args.index("--preview-output") + 1])
    path.parent.mkdir(parents=True, exist_ok=True)
    (path.parent / ".provider-env.json").write_text(json.dumps({
        "provider": os.environ.get("HARNESSY_AI_PROVIDER"),
        "model": os.environ.get("HARNESSY_AI_CODEX_DEFAULT_MODEL"),
    }))
    path.write_text("# Daily Brief\\n\\n## Worth Reading\\n\\n- [Old](https://example.test/repeated)\\n\\n## Reflection\\n\\nKeep going.\\n")
    raise SystemExit(0)
if "--publish-preview" in args:
    sys.dont_write_bytecode = True
    adapter = runpy.run_path(${JSON.stringify(fileURLToPath(new URL("../../capability-harnessy-v1-full/resources/source/tools/flow-install/skills/life-orchestrator/scripts/daily-brief", import.meta.url)))})
    boundary = adapter["main"].__globals__
    def hygiene(path):
        raise AssertionError("Reviewed artifact must not be cleaned again")
    def journal(path, today):
        shutil.copy2(path, life / "delivered.md")
        return True
    boundary["clean_text_hygiene"] = hygiene
    boundary["jarvis_journal"] = journal
    boundary["send_notification"] = lambda brief: None
    adapter["main"]()
    raise SystemExit(0)
raise SystemExit(2)
`;

/** Fails the first `failures` preview attempts with `stderr`, then behaves as {@link dailyFixture}. */
const failingPreviewFixture = (failures: number, stderr: string) => `import os as _os
import pathlib as _pathlib
import sys as _sys

_life = _pathlib.Path(_os.environ["AGENTS_LIFE_DIR"])
_life.mkdir(parents=True, exist_ok=True)
for _flag, _name in (("--preview-output", "preview-attempts"), ("--publish-preview", "publish-attempts")):
    if _flag in _sys.argv:
        _count = _life / _name
        _attempt = int(_count.read_text()) + 1 if _count.exists() else 1
        _count.write_text(str(_attempt))
        if _flag == "--preview-output" and _attempt <= ${failures}:
            _sys.stderr.write(${JSON.stringify(stderr)})
            raise SystemExit(1)
${dailyFixture}`;

const timeoutStderr = [
	"Collecting state...",
	"Generating brief with Harnessy AI runner...",
	"Error: failed to generate brief via Harnessy AI runner",
	"codex failed: timeout - timed out after 600s",
	"Error: failed to generate brief",
	"",
].join("\n");

const retryLine = "Daily brief: provider attempt 1 of 2 timed out; attempt 2 starts now and is the last.";

const retrySetup = (failures: number, stderr: string, providerRetry?: boolean) => {
	const root = makeRoot();
	const project = join(root, "project");
	const scripts = join(root, "compatibility");
	mkdirSync(project, { recursive: true });
	mkdirSync(scripts, { recursive: true });
	writeFileSync(join(scripts, "daily-brief"), failingPreviewFixture(failures, stderr));
	const settings = resolveLifeOrchestratorSettings({
		projectRoot: project,
		homeRoot: root,
		compatibilityRoot: scripts,
		user: "test",
	});
	const now = new Date("2026-09-08T04:30:00.000Z");
	const logged = vi.spyOn(globalThis.console, "error").mockImplementation(() => undefined);
	const run = () =>
		Effect.runPromise(
			runLifeDaily(settings, { now, ...(providerRetry === undefined ? {} : { providerRetry }) }).pipe(
				Effect.provide(CommandRunner.layer),
				Effect.provide(NodeServices.layer),
			),
		);
	const attempts = (name: string) => {
		const path = join(settings.paths.lifeDirectory, name);
		return existsSync(path) ? Number(readFileSync(path, "utf8")) : 0;
	};
	const leftovers = () =>
		existsSync(settings.paths.reviewDirectory)
			? readdirSync(settings.paths.reviewDirectory).filter((entry) => entry.endsWith(".md"))
			: [];
	return { settings, now, logged, run, attempts, leftovers };
};

describe("Life Orchestrator daily provider timeout retry", () => {
	it("publishes one brief and logs one line when the second attempt succeeds", async () => {
		const { settings, now, logged, run, attempts, leftovers } = retrySetup(1, timeoutStderr);

		const result = await run();

		const canonical = canonicalLifeBriefPath(settings.paths.lifeDirectory, now);
		expect(result).toMatchObject({ published: true, briefPath: canonical });
		expect(readFileSync(canonical, "utf8")).toContain("# Daily Brief");
		expect(attempts("preview-attempts")).toBe(2);
		expect(attempts("publish-attempts")).toBe(1);
		expect(leftovers().filter((entry) => entry.endsWith(".generated.md"))).toEqual([]);
		expect(leftovers()).toHaveLength(1);
		expect(logged.mock.calls).toEqual([[retryLine]]);
	});

	it("fails with the unchanged compatibility error after two timeouts", async () => {
		const { settings, now, logged, run, attempts, leftovers } = retrySetup(2, timeoutStderr);

		const failure = await run().then(
			() => undefined,
			(error: unknown) => error,
		);

		expect(failure).toMatchObject({
			code: "compatibility_failed",
			message: `Daily preview compatibility adapter failed: ${timeoutStderr.trim()}`,
		});
		expect(attempts("preview-attempts")).toBe(2);
		expect(attempts("publish-attempts")).toBe(0);
		expect(existsSync(canonicalLifeBriefPath(settings.paths.lifeDirectory, now))).toBe(false);
		expect(leftovers()).toEqual([]);
		expect(logged.mock.calls).toEqual([[retryLine]]);
		const ledger = await Effect.runPromise(LifeReadingLedger.open(settings.paths.databasePath));
		try {
			expect(await Effect.runPromise(ledger.counts())).toMatchObject({ reserved: 0 });
		} finally {
			ledger.close();
		}
	});

	it("does not retry a timeout when the caller turns the retry off", async () => {
		const { logged, run, attempts, leftovers } = retrySetup(1, timeoutStderr, false);

		await expect(run()).rejects.toThrow(`Daily preview compatibility adapter failed: ${timeoutStderr.trim()}`);
		expect(attempts("preview-attempts")).toBe(1);
		expect(attempts("publish-attempts")).toBe(0);
		expect(leftovers()).toEqual([]);
		expect(logged).not.toHaveBeenCalled();
	});

	it.each([
		["an authentication failure", "codex failed: auth - Provider authentication failed.\n"],
		["a mixed fallback failure", "codex failed: timeout - timed out after 600s\nclaude failed: cli_error - exit 1\n"],
		["output with no provider failure line", "Error: collect-state timed out after 180s\n"],
	])("does not retry %s", async (_name, stderr) => {
		const { logged, run, attempts } = retrySetup(1, stderr);

		await expect(run()).rejects.toThrow(`Daily preview compatibility adapter failed: ${stderr.trim()}`);
		expect(attempts("preview-attempts")).toBe(1);
		expect(attempts("publish-attempts")).toBe(0);
		expect(logged).not.toHaveBeenCalled();
	});
});

describe("Life Orchestrator daily service", () => {
	it("backfills only briefs with confirmed journal delivery markers", () => {
		const root = makeRoot();
		const brief = join(root, "2026", "Sep", "08-daily-brief.md");
		mkdirSync(dirname(brief), { recursive: true });
		writeFileSync(brief, "# Daily Brief\n\n## Worth Reading\n\n- [Old](https://example.test/delivered)\n");

		expect(scanDeliveredLifeBriefs(root)).toMatchObject({
			result: { briefsScanned: 1, linksFound: 0 },
			entries: [],
		});

		writeFileSync(`${brief}.journaled`, "{}");
		expect(scanDeliveredLifeBriefs(root)).toMatchObject({
			result: { briefsScanned: 1, linksFound: 1 },
			entries: [{ url: "https://example.test/delivered", briefPath: brief }],
		});
	});

	it("publishes exactly the V2-reserved reading and consumes it only after the journal marker", async () => {
		const root = makeRoot();
		const project = join(root, "project");
		const scripts = join(root, "compatibility");
		mkdirSync(project, { recursive: true });
		mkdirSync(scripts, { recursive: true });
		writeFileSync(join(scripts, "daily-brief"), dailyFixture);
		const settings = resolveLifeOrchestratorSettings({
			projectRoot: project,
			homeRoot: root,
			compatibilityRoot: scripts,
			user: "test",
		});
		const ledger = await Effect.runPromise(LifeReadingLedger.open(settings.paths.databasePath));
		try {
			await Effect.runPromise(
				ledger.upsertCandidates(
					[
						{
							url: "https://doi.org/10.1000/unlocking-ai",
							title: "Brand new paper",
							topic: "Systems",
							publishedAt: "2026-09-01T00:00:00.000Z",
							sourceName: "Research Press",
							sourceKind: "crossref",
							sourceId: "doi:10.1000/brand-new",
						},
					],
					new Date().toISOString(),
				),
			);
		} finally {
			ledger.close();
		}

		const now = new Date("2026-09-08T04:30:00.000Z");
		const exited = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
		expect(exited.status).toBe(0);
		mkdirSync(settings.paths.stateDirectory, { recursive: true });
		writeFileSync(join(settings.paths.stateDirectory, "daily-2026-09-08.lock"), JSON.stringify({ pid: exited.pid }));
		const result = await Effect.runPromise(
			runLifeDaily(settings, { now }).pipe(Effect.provide(CommandRunner.layer), Effect.provide(NodeServices.layer)),
		);
		const canonical = canonicalLifeBriefPath(settings.paths.lifeDirectory, now);
		const markdown = readFileSync(canonical, "utf8");
		expect(JSON.parse(readFileSync(join(settings.paths.reviewDirectory, ".provider-env.json"), "utf8"))).toEqual({
			provider: "codex",
			model: "gpt-6-astra",
		});
		expect(result).toMatchObject({ published: true, selected: 1, shortage: true, briefPath: canonical });
		expect(markdown).toContain("[Brand new paper](<https://doi.org/10.1000/unlocking-ai>)");
		expect(readFileSync(join(settings.paths.lifeDirectory, "delivered.md"), "utf8")).toBe(markdown);
		expect(markdown).not.toContain("example.test/repeated");

		const reopened = await Effect.runPromise(LifeReadingLedger.open(settings.paths.databasePath));
		try {
			expect(await Effect.runPromise(reopened.counts())).toMatchObject({ delivered: 1, available: 0, reserved: 0 });
		} finally {
			reopened.close();
		}
	});

	it("publishes the configured Gitcoin curriculum two readings at a time without repeats", async () => {
		const root = makeRoot();
		const project = join(root, "project");
		const scripts = join(root, "compatibility");
		const lifeDirectory = join(root, ".agents", "life");
		mkdirSync(project, { recursive: true });
		mkdirSync(scripts, { recursive: true });
		mkdirSync(lifeDirectory, { recursive: true });
		writeFileSync(join(scripts, "daily-brief"), dailyFixture);
		writeFileSync(
			join(lifeDirectory, "config.json"),
			JSON.stringify({
				reading: {
					curricula: [{ id: "gitcoin-funding-mechanisms", enabled: true, max_per_brief: 2 }],
				},
			}),
		);
		const settings = resolveLifeOrchestratorSettings({
			projectRoot: project,
			homeRoot: root,
			compatibilityRoot: scripts,
			user: "test",
		});

		const first = await Effect.runPromise(
			runLifeDaily(settings, { now: new Date("2026-09-13T04:30:00.000Z") }).pipe(
				Effect.provide(CommandRunner.layer),
				Effect.provide(NodeServices.layer),
			),
		);
		const firstMarkdown = readFileSync(first.briefPath, "utf8");
		expect(first).toMatchObject({ published: true, selected: 2, shortage: false });
		expect(firstMarkdown).toContain("[Direct Grants](<https://gitcoin.co/mechanisms/direct-grants>)");
		expect(firstMarkdown).toContain("[Bounties](<https://gitcoin.co/mechanisms/bounties>)");

		const second = await Effect.runPromise(
			runLifeDaily(settings, { now: new Date("2026-09-14T04:30:00.000Z") }).pipe(
				Effect.provide(CommandRunner.layer),
				Effect.provide(NodeServices.layer),
			),
		);
		const secondMarkdown = readFileSync(second.briefPath, "utf8");
		expect(secondMarkdown).toContain(
			"[Milestone&#45;Based Funding](<https://gitcoin.co/mechanisms/milestone-based-funding>)",
		);
		expect(secondMarkdown).toContain(
			"[Requests for Proposals &#40;RFPs&#41;](<https://gitcoin.co/mechanisms/requests-for-proposals>)",
		);
		expect(secondMarkdown).not.toContain("https://gitcoin.co/mechanisms/direct-grants");
		expect(secondMarkdown).not.toContain("https://gitcoin.co/mechanisms/bounties");
	});

	it("regenerates a journaled brief only when V2 force is explicit", async () => {
		const root = makeRoot();
		const project = join(root, "project");
		const scripts = join(root, "compatibility");
		mkdirSync(project, { recursive: true });
		mkdirSync(scripts, { recursive: true });
		writeFileSync(join(scripts, "daily-brief"), dailyFixture);
		const settings = resolveLifeOrchestratorSettings({
			projectRoot: project,
			homeRoot: root,
			compatibilityRoot: scripts,
			user: "test",
		});
		const now = new Date("2026-09-08T04:30:00.000Z");
		const canonical = canonicalLifeBriefPath(settings.paths.lifeDirectory, now);
		mkdirSync(dirname(canonical), { recursive: true });
		writeFileSync(canonical, "# Existing brief\n\n## Worth Reading\n");
		writeFileSync(`${canonical}.journaled`, "{}");

		const ledger = await Effect.runPromise(LifeReadingLedger.open(settings.paths.databasePath));
		try {
			await Effect.runPromise(
				ledger.upsertCandidates(
					[
						{
							url: "https://doi.org/10.1000/forced-refresh",
							title: "Forced refresh paper",
							topic: "Systems",
							publishedAt: "2026-09-02T00:00:00.000Z",
							sourceName: "Research Press",
							sourceKind: "crossref",
							sourceId: "doi:10.1000/forced-refresh",
						},
					],
					new Date().toISOString(),
				),
			);
		} finally {
			ledger.close();
		}

		const skipped = await Effect.runPromise(
			runLifeDaily(settings, { now }).pipe(Effect.provide(CommandRunner.layer), Effect.provide(NodeServices.layer)),
		);
		expect(skipped).toMatchObject({ published: true, selected: 0, briefPath: canonical });
		expect(readFileSync(canonical, "utf8")).toContain("Existing brief");

		const refreshed = await Effect.runPromise(
			runLifeDaily(settings, { now, force: true }).pipe(
				Effect.provide(CommandRunner.layer),
				Effect.provide(NodeServices.layer),
			),
		);
		expect(refreshed).toMatchObject({ published: true, selected: 1, briefPath: canonical });
		expect(readFileSync(canonical, "utf8")).toContain(
			"[Forced refresh paper](<https://doi.org/10.1000/forced-refresh>)",
		);
	});

	it("rejects oversized compatibility output before saving a review preview", async () => {
		const root = makeRoot();
		const project = join(root, "project");
		const scripts = join(root, "compatibility");
		mkdirSync(project, { recursive: true });
		mkdirSync(scripts, { recursive: true });
		writeFileSync(join(scripts, "daily-brief"), dailyFixture);
		const settings = resolveLifeOrchestratorSettings({
			projectRoot: project,
			homeRoot: root,
			compatibilityRoot: scripts,
			user: "test",
		});
		const now = new Date("2026-09-08T04:30:00.000Z");

		await expect(
			Effect.runPromise(
				runLifeDaily(settings, { now, maximumOutputBytes: 32 }).pipe(
					Effect.provide(CommandRunner.layer),
					Effect.provide(NodeServices.layer),
				),
			),
		).rejects.toThrow("32-byte limit");
		expect(existsSync(canonicalLifeBriefPath(settings.paths.lifeDirectory, now))).toBe(false);
		expect(
			existsSync(settings.paths.reviewDirectory)
				? readdirSync(settings.paths.reviewDirectory).filter((entry) => entry.endsWith(".md"))
				: [],
		).toEqual([]);

		const ledger = await Effect.runPromise(LifeReadingLedger.open(settings.paths.databasePath));
		try {
			expect(await Effect.runPromise(ledger.counts())).toMatchObject({ reserved: 0 });
		} finally {
			ledger.close();
		}
	});

	it("removes the reserved output file when compatibility preview execution fails", async () => {
		const root = makeRoot();
		const project = join(root, "project");
		const scripts = join(root, "compatibility");
		mkdirSync(project, { recursive: true });
		mkdirSync(scripts, { recursive: true });
		writeFileSync(join(scripts, "daily-brief"), "raise SystemExit(0)\n");
		const settings = resolveLifeOrchestratorSettings({
			projectRoot: project,
			homeRoot: root,
			compatibilityRoot: scripts,
			user: "test",
		});

		await expect(
			Effect.runPromise(
				runLifeDaily(settings, { now: new Date("2026-09-08T04:30:00.000Z") }).pipe(
					Effect.provideService(CommandRunner, {
						run: () => Effect.fail(new HarnessError({ message: "synthetic runner failure" })),
					}),
				),
			),
		).rejects.toThrow("Unable to start Daily brief preview");
		expect(
			existsSync(settings.paths.reviewDirectory)
				? readdirSync(settings.paths.reviewDirectory).filter((entry) => entry.endsWith(".generated.md"))
				: [],
		).toEqual([]);
	});

	it.each(["active", "incomplete", "recovery"])(
		"preserves the %s lock when another daily run is rejected",
		async (state) => {
			const root = makeRoot();
			const project = join(root, "project");
			const scripts = join(root, "compatibility");
			mkdirSync(project, { recursive: true });
			mkdirSync(scripts, { recursive: true });
			writeFileSync(join(scripts, "daily-brief"), dailyFixture);
			const settings = resolveLifeOrchestratorSettings({
				projectRoot: project,
				homeRoot: root,
				compatibilityRoot: scripts,
			});
			mkdirSync(settings.paths.stateDirectory, { recursive: true });
			const path = join(settings.paths.stateDirectory, "daily-2026-09-08.lock");
			const owner = state === "active" ? JSON.stringify({ pid: process.pid }) : "{}";
			writeFileSync(path, owner);
			if (state === "recovery") writeFileSync(`${path}.recovery`, "another recovery owns this guard\n");

			await expect(
				Effect.runPromise(
					runLifeDaily(settings, { now: new Date("2026-09-08T04:30:00.000Z") }).pipe(
						Effect.provide(CommandRunner.layer),
						Effect.provide(NodeServices.layer),
					),
				),
			).rejects.toThrow(state === "active" ? "already active" : "Unable to acquire");
			expect(readFileSync(path, "utf8")).toBe(owner);
			if (state === "recovery")
				expect(readFileSync(`${path}.recovery`, "utf8")).toBe("another recovery owns this guard\n");
		},
	);
});
