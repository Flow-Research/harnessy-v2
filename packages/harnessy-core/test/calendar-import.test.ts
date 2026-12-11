import { createHash } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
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
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { Command } from "effect/cli";
import * as Effect from "effect/Effect";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { calendarConsentCommand, calendarEnrollCommand, calendarImportCommand } from "../src/cli/calendar-import.ts";
import { classifyEvent, isJarvisBlock, parseMarkers } from "../src/jarvis/calendar-import/classify.ts";
import { type ConsentRecord, readConsent, recordConsent } from "../src/jarvis/calendar-import/consent.ts";
import { assertReadOnlyCall, type CalendarRead, gwsCalendarReader } from "../src/jarvis/calendar-import/gws-reader.ts";
import { type ImportAccount, importCalendars } from "../src/jarvis/calendar-import/importer.ts";
import { accountKey, accountLabel, actionKey, identityKey, taskKey } from "../src/jarvis/calendar-import/keys.ts";
import {
	type ActionDescriptor,
	keyDecisions,
	resolveLink,
	type TaskLookup,
	tasksFromDescriptors,
} from "../src/jarvis/calendar-import/match.ts";
import {
	type LinkDecision,
	type ObservationStore,
	observationStore,
	type StoredEvent,
} from "../src/jarvis/calendar-import/observations.ts";
import {
	OWNER_FILE_MAX_BYTES,
	readOrCreateSalt,
	readOwnerFile,
	readSalt,
	writeOwnerFile,
} from "../src/jarvis/calendar-import/owner-file.ts";
import {
	type CalendarSignal,
	calendarEvidence,
	calendarImportProvider,
} from "../src/jarvis/calendar-import/provider.ts";
import {
	calendarImportPaths,
	enrollAccount,
	readExpectedPrimaryId,
	runCalendarImport,
} from "../src/jarvis/calendar-import/run.ts";
import { renderCalendarImportPlist } from "../src/jarvis/calendar-import/schedule.ts";
import { calendarPoints } from "../src/jarvis/tasks/priority.ts";
import type { PriorityProviders } from "../src/jarvis/tasks/priority-evidence.ts";

// The CLI builds its own reader. In tests it gets the fake's preload paths, which
// the minimal child environment would otherwise drop. No command can set them.
const preload = vi.hoisted(() => ({ paths: undefined as string[] | undefined }));
vi.mock("../src/jarvis/calendar-import/gws-reader.ts", async (importOriginal) => {
	const real = await importOriginal<typeof import("../src/jarvis/calendar-import/gws-reader.ts")>();
	return {
		...real,
		gwsCalendarReader: (executable: string, digest: string, config: string, paths?: readonly string[]) =>
			real.gwsCalendarReader(executable, digest, config, paths ?? preload.paths),
	};
});

const hour = 3_600_000;
const at = new Date("2026-11-28T12:00:00.000Z");
const iso = (hours: number) => new Date(at.getTime() + hours * hour).toISOString();
const salt = Buffer.alloc(32, 7);
const OWNER = "owner@example.test";
const TASK = "0f8fad5b-d9cb-469f-a165-70867728950e";

const points = (signals: readonly CalendarSignal[] | "unavailable") =>
	signals === "unavailable" ? 0 : Math.max(0, ...signals.map((signal) => calendarPoints(signal, at.getTime())));

const account = (slug: string): ImportAccount => ({ key: accountKey(salt, slug), slug });
const consentFor = (bound: Record<string, string | null>): ReadonlyMap<string, ConsentRecord> =>
	new Map(
		Object.entries(bound).map(([slug, identity]) => {
			const key = accountKey(salt, slug);
			return [
				key,
				{
					account: key,
					identity: identity === null ? null : identityKey(salt, identity),
					binding: identity === null ? ("none" as const) : ("enrolled" as const),
					scope: "calendar.read",
					consentedAt: "2026-11-28T18:47:00+01:00",
					consentedBy: "julian",
					method: "voice",
				},
			];
		}),
	);

type Item = Record<string, unknown>;
const event = (id: string, hours: number, extra: Item = {}): Item => ({
	id,
	iCalUID: `${id}@google.test`,
	status: "confirmed",
	summary: "Planning",
	description: "",
	start: { dateTime: iso(hours) },
	end: { dateTime: iso(hours + 1) },
	organizer: { self: true },
	...extra,
});

const fakeReader =
	(identity: string, items: Item[], calls: string[][] = []): CalendarRead =>
	async (args) => {
		assertReadOnlyCall(args);
		calls.push([...args]);
		if (args[1] === "calendars") return { id: identity };
		// Honour the list options as Google does: without showDeleted, cancelled
		// events are left out; singleEvents must expand recurring series.
		const params = JSON.parse(args[4] ?? "{}") as { showDeleted?: boolean; singleEvents?: boolean };
		if (params.singleEvents !== true) throw new Error("expected expanded events");
		return { items: params.showDeleted === true ? items : items.filter((item) => item.status !== "cancelled") };
	};

const importOne = async (
	items: Item[],
	options: { descriptors?: ActionDescriptor[]; decisions?: LinkDecision[] } = {},
) =>
	importCalendars({
		accounts: [account("work")],
		consent: consentFor({ work: OWNER }),
		readerFor: () => fakeReader(OWNER, items),
		salt,
		now: at,
		...options,
	});

const providerFor = (store: ObservationStore, decisions: LinkDecision[] = [], taskLookup?: TaskLookup) =>
	calendarImportProvider({
		salt,
		observations: () => store,
		decisions: () => decisions,
		...(taskLookup ? { taskLookup } : {}),
	});
const evidenceFor = (store: ObservationStore, actionId: string, decisions: LinkDecision[] = []) =>
	calendarEvidence({ salt, observations: () => store, decisions: () => decisions }, actionId, at);
const accept = (actionId: string, key: string, kind: "accept" | "reject" = "accept"): LinkDecision => ({
	actionId,
	target: { kind: "event", key },
	decision: kind,
	decidedBy: "julian",
	decidedAt: iso(-1),
	closedOccurrences: [],
});
const subject = (actionId: string, tasks: string[] = []) => ({
	action: actionKey(salt, actionId),
	tasks: tasks.map((task) => taskKey(salt, task)),
	sharedTasks: [],
});

describe("read-only boundary", () => {
	it.each([
		["events", "insert"],
		["events", "patch"],
		["events", "update"],
		["events", "delete"],
		["events", "move"],
		["events", "quickAdd"],
		["events", "watch"],
		["events", "import"],
		["acl", "insert"],
		["settings", "watch"],
		["calendarList", "list"],
		["calendars", "update"],
	])("refuses calendar %s %s", (resource, method) => {
		expect(() =>
			assertReadOnlyCall(["calendar", resource, method, "--params", JSON.stringify({ calendarId: "primary" })]),
		).toThrow(/read-only/);
	});
	it("refuses another calendar and extra arguments", () => {
		expect(() => assertReadOnlyCall(["calendar", "events", "list", "--params", '{"calendarId":"x@y"}'])).toThrow(
			/primary/,
		);
		expect(() =>
			assertReadOnlyCall(["calendar", "events", "list", "--params", '{"calendarId":"primary"}', "--json", "{}"]),
		).toThrow(/read-only/);
		expect(() =>
			assertReadOnlyCall(["calendar", "events", "list", "--params", '{"calendarId":"primary"}']),
		).not.toThrow();
	});
});

// The fake gws is the native Node binary with a preloaded script, so the reader's
// native-binary and digest checks run against a real executable.
const nodeBinary = realpathSync(process.execPath);
const nodeDigest = createHash("sha256").update(readFileSync(nodeBinary)).digest("hex");
const networkGuard = fileURLToPath(
	new URL("../../harnessy-local-host/test/support/fixture-network-guard.mjs", import.meta.url),
);
const FAKE_GWS = `import { readFileSync, writeFileSync } from 'node:fs';
const args = ['calendar', ...process.argv.slice(2)];
const config = process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR;
// Only the names of the environment entries are recorded, never their values.
writeFileSync(config + '/request.json', JSON.stringify({ args, envKeys: Object.keys(process.env).sort(), cwd: process.cwd() }));
const fixture = JSON.parse(readFileSync(config + '/fixture.json', 'utf8'));
if (fixture.raw !== undefined) { console.log(fixture.raw); process.exit(fixture.rawExit ?? 0); }
if (fixture.failEvents && args[1] === 'events') process.exit(3);
if (fixture.exit) { console.log(JSON.stringify({ error: { code: fixture.code, message: 'PRIVATE_PROVIDER_DETAIL ${OWNER}' } })); console.error('PRIVATE_PROVIDER_DETAIL'); process.exit(fixture.exit); }
console.log(JSON.stringify(args[1] === 'calendars' ? { id: fixture.identity } : { items: fixture.items }));
process.exit(0);
`;

describe.runIf(process.platform !== "win32")("gws process boundary", () => {
	let root: string;
	let config: string;
	const slug = "sentinel.owner@example.test";
	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "harnessy-calendar-import-")));
		config = join(root, ".config", `gws-${slug}`);
		mkdirSync(config, { recursive: true, mode: 0o700 });
		mkdirSync(join(root, ".config", "gws---help"), { mode: 0o755 });
		writeFileSync(join(root, "fake-gws.mjs"), FAKE_GWS);
		vi.stubEnv("HOME", root);
		vi.stubEnv("GOOGLE_WORKSPACE_CLI_TOKEN", "ambient-token");
		vi.stubEnv("GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE", "/ambient/credentials.json");
		vi.stubEnv("SYNTHETIC_UNRELATED_SECRET", "synthetic-secret-value-5f2");
		vi.stubEnv("NODE_DEBUG", "");
		preload.paths = [networkGuard, join(root, "fake-gws.mjs")];
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		preload.paths = undefined;
		rmSync(root, { recursive: true, force: true });
	});
	const fixture = (value: unknown) => writeFileSync(join(config, "fixture.json"), JSON.stringify(value));
	const reader = () => gwsCalendarReader(nodeBinary, nodeDigest, config);
	const input = { consentedAt: "2026-11-28T18:47:00+01:00", consentedBy: "julian", method: "voice" } as const;
	/** The intended primary ID, supplied the private way: an owner-only file, never argv. */
	const intended = (id: string) => {
		const path = join(root, "intended-id");
		writeFileSync(path, `${id}\n`, { mode: 0o600 });
		chmodSync(path, 0o600);
		return path;
	};
	/** Enrollment: one metadata call, bound only when the folder opens the intended calendar. */
	const bind = () => enrollAccount(root, slug, input, reader(), readExpectedPrimaryId(intended(OWNER)));
	const runOptions = {
		googleExecutable: nodeBinary,
		googleExecutableSha256: nodeDigest,
		now: at,
	};
	/** Run one CLI command and capture everything it writes to stdout and stderr. */
	const cli = async (run: (args: string[]) => Effect.Effect<void, unknown, never>, args: string[]) => {
		const output: string[] = [];
		const capture = (...values: unknown[]) => {
			output.push(values.map(String).join(" "));
			return true;
		};
		vi.spyOn(console, "log").mockImplementation(capture);
		vi.spyOn(console, "error").mockImplementation(capture);
		vi.spyOn(console, "warn").mockImplementation(capture);
		vi.spyOn(process.stdout, "write").mockImplementation(capture);
		vi.spyOn(process.stderr, "write").mockImplementation(capture);
		let failure: unknown;
		try {
			await Effect.runPromise(run(args));
		} catch (cause) {
			failure = cause;
		}
		vi.restoreAllMocks();
		return { output: output.join("\n"), failure: failure === undefined ? "" : String(failure) };
	};
	const importCli = (args: string[]) =>
		Command.runWith(calendarImportCommand, { version: "test" })(args).pipe(Effect.provide(NodeServices.layer));
	const consentCli = (args: string[]) =>
		Command.runWith(calendarConsentCommand, { version: "test" })(args).pipe(Effect.provide(NodeServices.layer));
	const enrollCli = (args: string[]) =>
		Command.runWith(calendarEnrollCommand, { version: "test" })(args).pipe(Effect.provide(NodeServices.layer));
	const enrollArgs = (path: string) => [
		"--slug",
		slug,
		"--consented-at",
		"2026-11-28T18:47:00+01:00",
		"--consented-by",
		"julian",
		"--method",
		"voice",
		"--expected-id-file",
		path,
		...importArgs,
	];
	const importArgs = ["--google-executable", nodeBinary, "--google-executable-sha256", nodeDigest];

	it("passes gws only the entries it needs and asks for JSON output", async () => {
		fixture({ identity: OWNER, items: [] });
		await reader()(["calendar", "events", "list", "--params", JSON.stringify({ calendarId: "primary" })]);
		const request = JSON.parse(readFileSync(join(config, "request.json"), "utf8"));
		// NODE_OPTIONS is the test preload; the real commands never set it.
		const allowed = [
			"GOOGLE_WORKSPACE_CLI_CONFIG_DIR",
			"GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND",
			"HOME",
			"NODE_OPTIONS",
			"PATH",
			"TMPDIR",
		];
		// macOS adds __CF_USER_TEXT_ENCODING to every new process itself.
		for (const key of request.envKeys) if (key !== "__CF_USER_TEXT_ENCODING") expect(allowed).toContain(key);
		expect(request.envKeys).not.toContain("GOOGLE_WORKSPACE_CLI_TOKEN");
		expect(request.envKeys).not.toContain("SYNTHETIC_UNRELATED_SECRET");
		expect(realpathSync(request.cwd)).toBe(config);
		expect(request.args.slice(-2)).toEqual(["--format", "json"]);
	});
	it.each(["child_process", "CHILD_PROCESS", "net,child*", "*"])(
		"refuses to start gws when NODE_DEBUG is %s, and prints no folder name or secret",
		async (sections) => {
			fixture({ identity: OWNER, items: [event("one", 3)] });
			await bind();
			rmSync(join(config, "request.json"));
			vi.stubEnv("NODE_DEBUG", sections);
			const runs = [
				await cli(importCli, [...importArgs, "--dry-run"]),
				await cli(enrollCli, enrollArgs(intended(OWNER))),
			];
			await expect(
				reader()(["calendar", "calendars", "get", "--params", '{"calendarId":"primary"}']),
			).rejects.toThrow(/child-process debugging/);
			for (const run of runs) {
				expect(run.failure).toContain("child-process debugging");
				expect(`${run.output}\n${run.failure}`).not.toMatch(/sentinel\.owner|synthetic-secret-value|ambient-token/);
			}
			expect(existsSync(join(config, "request.json"))).toBe(false);
		},
	);
	it.each([
		[401, "auth"],
		[403, "scope"],
		[500, "failed"],
	])("maps provider error %i to %s and withholds the output", async (code, reason) => {
		fixture({ exit: 2, code });
		const failure = await reader()(["calendar", "calendars", "get", "--params", '{"calendarId":"primary"}']).catch(
			(cause: unknown) => cause,
		);
		expect(failure).toMatchObject({ reason });
		expect(String(failure)).not.toMatch(/PRIVATE_PROVIDER_DETAIL|owner@example/);
	});
	it.each([
		["success", 0],
		["failure", 2],
	])("classifies a null provider error on %s exit as a plain failure", async (_label, rawExit) => {
		fixture({ raw: JSON.stringify({ error: null }), rawExit });
		const failure = await reader()(["calendar", "calendars", "get", "--params", '{"calendarId":"primary"}']).catch(
			(cause: unknown) => cause,
		);
		expect(failure).toMatchObject({ reason: "failed" });
		expect(failure).not.toBeInstanceOf(TypeError);
	});
	it("refuses scripts of any interpreter, a wrong digest, a shared folder and a write", () => {
		for (const line of ["#!/usr/bin/env node\n", `#!${process.execPath}\n`, "#!/bin/sh\n"]) {
			const script = join(root, "script");
			writeFileSync(script, line, { mode: 0o700 });
			const digest = createHash("sha256").update(line).digest("hex");
			expect(() => gwsCalendarReader(script, digest, config)).toThrow(/native gws binary/);
		}
		expect(() => gwsCalendarReader(nodeBinary, "0".repeat(64), config)).toThrow(/approved SHA-256/);
		chmodSync(config, 0o755);
		expect(() => reader()).toThrow(/owner-only/);
		chmodSync(config, 0o700);
		return expect(reader()(["calendar", "events", "insert", "--params", '{"calendarId":"primary"}'])).rejects.toThrow(
			/read-only/,
		);
	});
	it("refuses a binary replaced between two runs before it executes", async () => {
		fixture({ identity: OWNER, items: [] });
		const copy = join(root, "gws-copy");
		copyFileSync(nodeBinary, copy);
		chmodSync(copy, 0o700);
		const first = gwsCalendarReader(copy, nodeDigest, config);
		await first(["calendar", "calendars", "get", "--params", '{"calendarId":"primary"}']);
		rmSync(join(config, "request.json"));
		appendFileSync(copy, Buffer.from([0]));
		await expect(first(["calendar", "calendars", "get", "--params", '{"calendarId":"primary"}'])).rejects.toThrow(
			/approved SHA-256/,
		);
		expect(() => gwsCalendarReader(copy, nodeDigest, config)).toThrow(/approved SHA-256/);
		expect(existsSync(join(config, "request.json"))).toBe(false);
	});

	it("keeps sentinels and the address-shaped folder name out of CLI streams, reports and files", async () => {
		const sentinels = [
			slug,
			OWNER,
			"SENTINEL_TITLE_9d1",
			"SENTINEL_DESCRIPTION_4be",
			"SENTINEL_LOCATION_77a",
			"sentinel-attendee@example.test",
			"sentinel-organizer@example.test",
			"PRIVATE_DESCRIPTION_123",
			"PRIVATE_TITLE_MARKER_456",
			"raw-event-id-sentinel",
			"raw-series-sentinel",
			"raw-ical-sentinel",
		];
		// The CLI runs on the real clock, so these events are placed relative to it.
		const live = Date.now();
		const soon = (hours: number) => new Date(live + hours * hour).toISOString();
		fixture({ identity: OWNER, items: [] });
		const consentRun = await cli(enrollCli, enrollArgs(intended(OWNER)));
		expect(consentRun.failure).toBe("");
		expect(consentRun.output).toContain('"bound": true');
		fixture({
			identity: OWNER,
			items: [
				{
					id: "raw-event-id-sentinel",
					iCalUID: "raw-ical-sentinel@google.test",
					recurringEventId: "raw-series-sentinel",
					originalStartTime: { dateTime: soon(5) },
					status: "confirmed",
					summary: "SENTINEL_TITLE_9d1 board review Action ID: PRIVATE_TITLE_MARKER_456",
					description: "SENTINEL_DESCRIPTION_4be\nJarvis-Action: alpha\nAction ID: PRIVATE_DESCRIPTION_123",
					location: "SENTINEL_LOCATION_77a",
					start: { dateTime: soon(5) },
					end: { dateTime: soon(6) },
					organizer: { self: true, email: "sentinel-organizer@example.test" },
					attendees: [
						{ email: "sentinel-attendee@example.test", responseStatus: "accepted" },
						{ email: OWNER, self: true, responseStatus: "accepted" },
					],
				},
				event("external-invite", 0, {
					start: { dateTime: soon(7) },
					end: { dateTime: soon(8) },
					organizer: { self: false, email: "sentinel-organizer@example.test" },
					attendees: [{ self: true, responseStatus: "accepted" }],
					description: "Action ID: PRIVATE_DESCRIPTION_123",
				}),
			],
		});
		writeFileSync(
			calendarImportPaths(root).actions,
			JSON.stringify([{ actionId: "beta", deliverable: ["board review"], actorOrProject: ["SENTINEL_TITLE_9d1"] }]),
			{ mode: 0o600 },
		);
		const dry = await cli(importCli, [...importArgs, "--dry-run"]);
		// The dry run must have worked before its streams prove anything.
		expect(dry.failure).toBe("");
		const dryReport = JSON.parse(dry.output);
		expect(dryReport).toMatchObject({ dryRun: true });
		expect(dryReport.totals).toMatchObject({ accountsRead: 1, events: 2 });
		const real = await cli(importCli, [...importArgs]);
		expect(real.failure).toBe("");
		const report = JSON.parse(real.output);
		expect(report.totals).toMatchObject({ accountsRead: 1, events: 2, eligible: 2 });
		expect(report.totals.links).toMatchObject({ verified: 3, candidate: 2 });
		const paths = calendarImportPaths(root);
		const outputs = [consentRun.output, dry.output, dry.failure, real.output, real.failure];
		// actions.json is the person's own input; every file the importer writes is scanned.
		for (const name of readdirSync(paths.root))
			if (name !== "actions.json") outputs.push(readFileSync(join(paths.root, name), "utf8"));
		for (const output of outputs) for (const sentinel of sentinels) expect(output).not.toContain(sentinel);
		const store = JSON.parse(readOwnerFile(paths.observations, "observations file") ?? "");
		const provider = calendarImportProvider({
			salt: readSalt(paths.salt) ?? Buffer.alloc(0),
			observations: () => store,
			decisions: () => [],
		});
		const queried = new Date();
		const livePoints = (signals: readonly CalendarSignal[] | "unavailable") =>
			signals === "unavailable"
				? -1
				: Math.max(0, ...signals.map((signal) => calendarPoints(signal, queried.getTime())));
		expect(livePoints(await provider.calendar("alpha", queried))).toBe(450);
		expect(livePoints(await provider.calendar("PRIVATE_DESCRIPTION_123", queried))).toBe(450);
	});

	it("prints fixed messages for malformed consent and decision files", async () => {
		const paths = calendarImportPaths(root);
		fixture({ identity: OWNER, items: [] });
		await bind();
		const consent = readFileSync(paths.consent, "utf8");
		writeFileSync(paths.consent, `{"SECRET_FRAGMENT_31": ${consent}`, { mode: 0o600 });
		const brokenConsent = await cli(importCli, [...importArgs, "--dry-run"]);
		expect(brokenConsent.failure).toContain("consent file is not valid");
		writeFileSync(paths.consent, consent, { mode: 0o600 });
		writeFileSync(paths.decisions, '{"version":1,"decisions":[{"SECRET_FRAGMENT_32":', { mode: 0o600 });
		const brokenDecisions = await cli(importCli, [...importArgs, "--dry-run"]);
		expect(brokenDecisions.failure).toContain("decisions file is not valid");
		for (const run of [brokenConsent, brokenDecisions])
			expect(`${run.output}\n${run.failure}`).not.toMatch(/SECRET_FRAGMENT|owner@example|sentinel\.owner/);
	});

	it("dry run reads and counts but writes no importer state; a stored partial import is refused", async () => {
		fixture({ identity: OWNER, items: [event("one", 3)] });
		await bind();
		const paths = calendarImportPaths(root);
		const options = { home: root, googleExecutable: nodeBinary, googleExecutableSha256: nodeDigest, now: at };
		const report = await runCalendarImport({ ...options, dryRun: true });
		expect(report.totals).toMatchObject({ accountsRead: 1, events: 1 });
		expect(readdirSync(paths.root).sort()).toEqual(["consent.json", "salt"]);
		const label = report.accounts.find((summary) => summary.state === "read")?.account ?? "";
		expect(label).toMatch(/^[a-f0-9]{12}$/);
		await expect(runCalendarImport({ ...options, dryRun: false, accounts: [label] })).rejects.toThrow(/--dry-run/);
		expect((await runCalendarImport({ ...options, dryRun: true, accounts: [label] })).totals.accountsRead).toBe(1);
	});

	it("does not enroll a folder that already opens a different login", async () => {
		fixture({ identity: "someone-else@example.test", items: [event("one", 3)] });
		// The folder was approved, but it opens another calendar before enrollment.
		const mismatch = await cli(enrollCli, enrollArgs(intended(OWNER)));
		expect(mismatch.failure).toContain("does not match the intended ID; nothing was recorded");
		expect(`${mismatch.output}\n${mismatch.failure}`).not.toMatch(/owner@example|someone-else|sentinel\.owner/);
		expect(readConsent(calendarImportPaths(root).consent).size).toBe(0);
		expect(JSON.parse(readFileSync(join(config, "request.json"), "utf8")).args.slice(0, 3)).toEqual([
			"calendar",
			"calendars",
			"get",
		]);
		// Consent alone leaves the account unbound, and an unbound account is never read.
		const consentOnly = await cli(consentCli, enrollArgs("unused").slice(0, 8));
		expect(consentOnly.failure).toBe("");
		expect(consentOnly.output).toContain('"bound": false');
		rmSync(join(config, "request.json"));
		const unbound = await runCalendarImport({ ...runOptions, home: root, dryRun: true });
		expect(unbound.accounts[0]).toMatchObject({ state: "unavailable", reason: "unbound" });
		expect(existsSync(join(config, "request.json"))).toBe(false);
		// Equality (case-insensitive) binds, and the import then reads.
		fixture({ identity: OWNER, items: [event("one", 3)] });
		expect(
			await enrollAccount(root, slug, input, reader(), readExpectedPrimaryId(intended(OWNER.toUpperCase()))),
		).toEqual({ account: expect.stringMatching(/^[a-f0-9]{12}$/), matches: true, bound: true });
		expect((await runCalendarImport({ ...runOptions, home: root, dryRun: true })).totals.accountsRead).toBe(1);
		expect(readFileSync(calendarImportPaths(root).consent, "utf8")).not.toContain("@");
	});
	it("treats a binding written before enrollment existed as unbound, with no event-list call", async () => {
		fixture({ identity: OWNER, items: [event("one", 3)] });
		const paths = calendarImportPaths(root);
		mkdirSync(paths.root, { recursive: true, mode: 0o700 });
		const stateSalt = readOrCreateSalt(paths.salt);
		const legacy = `${JSON.stringify(
			{
				version: 2,
				accounts: [
					{
						account: accountKey(stateSalt, slug),
						identity: identityKey(stateSalt, OWNER),
						scope: "calendar.read",
						consentedAt: "2026-11-28T18:47:00+01:00",
						consentedBy: "julian",
						method: "voice",
					},
				],
			},
			null,
			2,
		)}\n`;
		writeFileSync(paths.consent, legacy, { mode: 0o600 });
		chmodSync(paths.consent, 0o600);
		const before = await runCalendarImport({ ...runOptions, home: root, dryRun: false });
		expect(before.accounts[0]).toMatchObject({ state: "unavailable", reason: "unbound", events: 0 });
		expect(existsSync(join(config, "request.json"))).toBe(false);
		expect(readFileSync(paths.consent, "utf8")).toBe(legacy);
		expect(evidenceFor(JSON.parse(readFileSync(paths.observations, "utf8")), "x").state).toBe("unavailable");
		// The operator enrolls with the intended ID; only then are events listed.
		expect(await bind()).toMatchObject({ matches: true, bound: true });
		const after = await runCalendarImport({ ...runOptions, home: root, dryRun: true });
		expect(after.accounts[0]).toMatchObject({ state: "read", events: 1 });
		expect(JSON.parse(readFileSync(paths.consent, "utf8")).version).toBe(3);
	});
	it("takes the intended ID only from a private input", () => {
		const path = intended(OWNER);
		chmodSync(path, 0o644);
		expect(() => readExpectedPrimaryId(path)).toThrow(/owner-only/);
		writeFileSync(path, `${OWNER}\nsecond@example.test\n`, { mode: 0o600 });
		chmodSync(path, 0o600);
		expect(() => readExpectedPrimaryId(path)).toThrow(/one primary calendar ID on one line/);
		try {
			readExpectedPrimaryId(path);
		} catch (cause) {
			expect(String(cause)).not.toContain(OWNER);
		}
		expect(() => readExpectedPrimaryId(join(root, "absent"))).toThrow(/one primary calendar ID/);
		// The CLI has no flag that takes the ID itself.
		expect(enrollArgs("FILE")).not.toContain(OWNER);
	});

	it("keeps manual candidates on a scheduled refresh, which reads the same actions file", async () => {
		fixture({
			identity: OWNER,
			items: [event("review", 5, { summary: "Board review with Acme" })],
		});
		await bind();
		const paths = calendarImportPaths(root);
		writeFileSync(
			paths.actions,
			JSON.stringify([{ actionId: "gamma", deliverable: ["board review"], actorOrProject: ["acme"] }]),
			{ mode: 0o600 },
		);
		const manual = await runCalendarImport({ ...runOptions, home: root, dryRun: false });
		expect(manual.totals.links).toMatchObject({ candidate: 1 });
		const store = () => JSON.parse(readOwnerFile(paths.observations, "observations file") ?? "") as ObservationStore;
		const storedSalt = readSalt(paths.salt) ?? Buffer.alloc(0);
		const state = () =>
			calendarEvidence({ salt: storedSalt, observations: store, decisions: () => [] }, "gamma", at).state;
		expect(state()).toBe("candidate");
		// The scheduled job passes no actions path, exactly as the plist below does.
		const plist = renderCalendarImportPlist({
			nodePath: nodeBinary,
			cliPath: join(root, "cli.js"),
			googleExecutable: nodeBinary,
			googleExecutableSha256: nodeDigest,
			home: root,
		});
		expect(plist).not.toContain("--actions");
		const scheduled = await runCalendarImport({ ...runOptions, home: root, dryRun: false });
		expect(scheduled.totals.links).toMatchObject({ candidate: 1 });
		expect(state()).toBe("candidate");
	});

	it("recovers from an oversized earlier store", async () => {
		fixture({ identity: OWNER, items: [event("one", 3)] });
		await bind();
		const paths = calendarImportPaths(root);
		writeFileSync(paths.observations, "x".repeat(OWNER_FILE_MAX_BYTES + 1), { mode: 0o600 });
		const report = await runCalendarImport({
			home: root,
			googleExecutable: nodeBinary,
			googleExecutableSha256: nodeDigest,
			dryRun: false,
			now: at,
		});
		expect(report.totals.events).toBe(1);
		expect(readOwnerFile(paths.observations, "observations file")?.length).toBeLessThan(OWNER_FILE_MAX_BYTES);
	});
});

describe("consent and identity", () => {
	it("refuses an account without consent, and an unbound account, before any call", async () => {
		const calls: string[][] = [];
		const result = await importCalendars({
			accounts: [account("work"), account("other"), account("unbound")],
			consent: consentFor({ work: OWNER, unbound: null }),
			readerFor: () => fakeReader(OWNER, [], calls),
			salt,
			now: at,
		});
		expect(result.accounts.map((summary) => [summary.state, summary.reason])).toEqual([
			["read", undefined],
			["unavailable", "no-consent"],
			["unavailable", "unbound"],
		]);
		expect(calls.map((call) => call[1])).toEqual(["calendars", "events"]);
		expect(result.accounts[1]?.account).toBe(accountLabel(accountKey(salt, "other")));
	});
	it("makes only the metadata call when the primary calendar does not match the approved identity", async () => {
		const calls: string[][] = [];
		const result = await importCalendars({
			accounts: [account("work")],
			consent: consentFor({ work: OWNER }),
			readerFor: () => fakeReader("someone-else@example.test", [event("x", 3)], calls),
			salt,
			now: at,
		});
		expect(result.accounts[0]).toMatchObject({ state: "unavailable", reason: "identity-changed", events: 0 });
		expect(calls).toHaveLength(1);
		expect(calls[0]?.slice(0, 3)).toEqual(["calendar", "calendars", "get"]);
	});
	it("skips a second folder for the same account", async () => {
		const result = await importCalendars({
			accounts: [account("work"), account("copy")],
			consent: consentFor({ work: OWNER, copy: OWNER }),
			readerFor: () => fakeReader(OWNER, []),
			salt,
			now: at,
		});
		expect(result.accounts.map((summary) => summary.reason)).toEqual([undefined, "duplicate-account"]);
	});
	it.each([
		["the failed folder first", ["broken", "alias"]],
		["the working folder first", ["alias", "broken"]],
	])("covers an identity by the folder that actually read it, with %s", async (_label, order) => {
		const failing: CalendarRead = async (args) => {
			assertReadOnlyCall(args);
			if (args[1] === "calendars") return { id: OWNER };
			throw new Error("listing failed");
		};
		const result = await importCalendars({
			accounts: order.map(account),
			consent: consentFor({ broken: OWNER, alias: OWNER }),
			readerFor: (slug) => (slug === "broken" ? failing : fakeReader(OWNER, [event("e", 5)])),
			salt,
			now: at,
		});
		const bySlug = Object.fromEntries(order.map((slug, index) => [slug, result.accounts[index]]));
		expect(bySlug.alias).toMatchObject({ state: "read", events: 1 });
		expect(bySlug.broken).toMatchObject({ state: "unavailable", reason: "duplicate-account" });
		expect(evidenceFor(result.store, "unseen").state).toBe("checked_no_match");
		// Without an alias the failed identity still blocks proof of absence.
		const alone = await importCalendars({
			accounts: [account("broken"), account("work")],
			consent: consentFor({ broken: "broken@example.test", work: OWNER }),
			readerFor: (slug) =>
				slug === "broken"
					? async (args) => {
							if (args[1] === "calendars") return { id: "broken@example.test" };
							throw new Error("listing failed");
						}
					: fakeReader(OWNER, []),
			salt,
			now: at,
		});
		expect(alone.accounts[0]).toMatchObject({ reason: "failed" });
		expect(evidenceFor(alone.store, "unseen").state).toBe("unavailable");
	});
	it("stores consent owner-only with opaque keys and reads it back", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "harnessy-calendar-consent-")));
		try {
			const path = join(root, "state", "consent.json");
			recordConsent(path, [...consentFor({ "person.name@example.test": OWNER }).values()]);
			expect(readFileSync(path, "utf8")).not.toContain("@");
			expect(readConsent(path).size).toBe(1);
			chmodSync(path, 0o644);
			expect(() => readConsent(path)).toThrow(/owner-only/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("local classification", () => {
	it("hashes complete marker tokens from plain or HTML text", () => {
		expect(parseMarkers(`Notes<br>Jarvis-Prep: alpha<br>Task ID: ${TASK}<br>Action ID: beta.`, salt)).toEqual([
			{ kind: "action", key: actionKey(salt, "alpha"), relation: "preparation" },
			{ kind: "task", key: taskKey(salt, TASK) },
			{ kind: "action", key: actionKey(salt, "beta") },
		]);
		expect(parseMarkers("Task ID: not-a-uuid, xAction ID: glued, Action ID: half/token", salt)).toEqual([]);
	});
	it("does not store a marker value from a title or an outside invite", async () => {
		const { store } = await importOne([
			event("title", 5, { summary: "Action ID: PRIVATE_DESCRIPTION_123" }),
			event("invite", 6, { organizer: { self: false }, description: "Action ID: PRIVATE_DESCRIPTION_123" }),
		]);
		expect(JSON.stringify(store)).not.toContain("PRIVATE_DESCRIPTION_123");
		expect(store.events.map((stored) => stored.markers.length)).toEqual([1, 1]);
	});
	it("resolves a contradicting ninth marker as a conflict and a ninth candidate as a candidate", async () => {
		const others = Array.from({ length: 7 }, (_, index) => `Jarvis-Action: filler-${index}`).join("\n");
		const { store } = await importOne([
			event("many", 3, { description: `Jarvis-Prep: zeta\n${others}\nJarvis-Agenda: zeta` }),
		]);
		expect(store.events[0]?.markers).toHaveLength(9);
		expect(evidenceFor(store, "zeta").state).toBe("conflict");
		expect(points(await providerFor(store).calendar("zeta", at))).toBe(0);
		const descriptors = Array.from({ length: 9 }, (_, index) => ({
			actionId: `cand-${index}`,
			deliverable: ["board review"],
			actorOrProject: ["acme"],
		}));
		const candidates = await importOne([event("c", 3, { summary: "Board review with Acme" })], { descriptors });
		expect(evidenceFor(candidates.store, "cand-8").state).toBe("candidate");
	});
	it("marks an event with more links than are stored as incomplete, never verified or absent", async () => {
		const many = Array.from({ length: 70 }, (_, index) => `Jarvis-Action: bulk-${index}`).join("\n");
		const { store } = await importOne([event("bulk", 3, { description: `Jarvis-Prep: eta\n${many}` })]);
		expect(store.events[0]).toMatchObject({ incomplete: true });
		expect(store.events[0]?.markers).toHaveLength(64);
		expect(evidenceFor(store, "eta").state).toBe("conflict");
		expect(evidenceFor(store, "bulk-69").state).toBe("conflict");
		expect(points(await providerFor(store).calendar("eta", at))).toBe(0);
	});
	it.each([
		["Agenda mention only. No preparation required.", 50],
		["No prep needed, just a status sync", 50],
		["Nothing to prepare for this one", 50],
		["Preparation is not required", 50],
		["We don't need to prepare anything", 50],
		["Please prepare the deck before the call", 450],
		["Preparation required: bring the figures", 450],
	])("classifies %j with a linked marker at one hour as %i points", async (text, expected) => {
		const { store } = await importOne([
			event("cue", 1, { summary: "Weekly call", description: `${text}\nJarvis-Action: kappa` }),
		]);
		expect(points(await providerFor(store).calendar("kappa", at))).toBe(expected);
	});
	// Review round 5 regressions: an explicit instruction wins over topic words.
	it.each([
		["Weekly call", "Agenda mention only. No preparation required.", 50],
		["Weekly call", "Please prepare the deck before the call.", 450],
		["Board review", "Agenda mention only. No preparation required.", 50],
		["Weekly call", "Agenda mention only. No need to prepare the deck.", 50],
		["Board review", "No preparation required. Please prepare the slides for the investor.", 450],
		["Investor deck review", "FYI only.", 50],
	])("scores title %j with %j at %i points", async (summary, text, expected) => {
		const { store } = await importOne([event("rule", 1, { summary, description: `${text}\nJarvis-Action: lambda` })]);
		expect(points(await providerFor(store).calendar("lambda", at))).toBe(expected);
	});
	// Review round 6: every row, judged clause by clause.
	it.each([
		["Weekly call", "Agenda mention only. No preparation required.", 50],
		["Weekly call", "Please prepare the deck before the call.", 450],
		["Board review", "Agenda mention only. No preparation required.", 50],
		["Weekly call", "Agenda mention only. No need to prepare the deck.", 50],
		["Board review", "Preparation is not necessary.", 50],
		["Board review", "We don\u2019t need to prepare anything.", 50],
		["Board review", "No preparation required. Please prepare the slides for the investor.", 450],
		["Board review", "FYI only. No need to bring the deck.", 50],
		["Board review", "Agenda item only. You do not need to come prepared.", 50],
		["Board review", "Preparation isn\u2019t required.", 50],
		["Weekly call", "No preparation required for attendees. Julian must submit the report before the meeting.", 450],
	])("round 6: title %j with %j scores %i", async (summary, text, expected) => {
		const { store } = await importOne([event("r6", 1, { summary, description: `${text}\nJarvis-Action: mu` })]);
		expect(points(await providerFor(store).calendar("mu", at))).toBe(expected);
	});
	it("lets a Jarvis-Relation marker on Julian's own event override the free text", async () => {
		const { store } = await importOne([
			event("down", 1, {
				summary: "Board review",
				description: "Please prepare the deck.\nJarvis-Relation: agenda\nJarvis-Action: nu",
			}),
			event("up", 30, {
				summary: "Weekly call",
				description: "FYI only.\nJarvis-Relation: preparation\nJarvis-Action: xi",
			}),
			event("both", 2, {
				summary: "Weekly call",
				description: "Jarvis-Relation: preparation\nJarvis-Relation: agenda\nJarvis-Action: omicron",
			}),
		]);
		expect(points(await providerFor(store).calendar("nu", at))).toBe(50);
		expect(points(await providerFor(store).calendar("xi", at))).toBe(300);
		// Contradictory declarations are a conflict (0); see the round 7 test.
		expect(evidenceFor(store, "omicron").state).toBe("conflict");
		expect(classifyEvent("Weekly call", "Jarvis-Relation: preparation", false)).toBe("agenda");
		expect(classifyEvent("Weekly call", "FYI only. Jarvis-Relation: preparation", true)).toBe("preparation");
	});
	// Review round 7.
	it.each([
		["Maya", 50],
		["Julian", 450],
	])("FYI only for Julian, then %s must submit the report, scores %i", async (assignee, expected) => {
		const { store } = await importOne([
			event("r7a", 1, {
				summary: "Weekly call",
				description: `FYI only for Julian. ${assignee} must submit the report before the meeting.\nJarvis-Action: rho`,
			}),
		]);
		expect(points(await providerFor(store).calendar("rho", at))).toBe(expected);
	});
	it.each([
		"No preparation required for attendees, but Julian must submit the report before the meeting.",
		"No preparation required for attendees; Julian must submit the report before the meeting.",
		"No preparation required for attendees and Julian must submit the report before the meeting.",
	])("splits a coordinated instruction with its own subject: %j scores 450", async (text) => {
		const { store } = await importOne([
			event("r7b", 1, { summary: "Weekly call", description: `${text}\nJarvis-Action: sigma` }),
		]);
		expect(points(await providerFor(store).calendar("sigma", at))).toBe(450);
	});
	it.each([
		["preparation first", "Jarvis-Relation: preparation\nJarvis-Relation: agenda", "conflict", 0],
		["agenda first", "Jarvis-Relation: agenda\nJarvis-Relation: preparation", "conflict", 0],
		["repeated preparation", "Jarvis-Relation: preparation\nJarvis-Relation: preparation", "verified", 450],
		["repeated agenda", "Jarvis-Relation: agenda\njarvis-relation: AGENDA", "verified", 50],
	])("treats Jarvis-Relation markers (%s) as %s worth %i", async (_label, markers, state, expected) => {
		const { store } = await importOne([
			event("r7c", 1, { summary: "Weekly call", description: `${markers}\nJarvis-Action: tau` }),
		]);
		expect(evidenceFor(store, "tau").state).toBe(state);
		expect(points(await providerFor(store).calendar("tau", at))).toBe(expected);
	});
	// Review round 8: a relation conflict belongs to the meeting occurrence.
	it.each([
		["organizer account first", ["organizer", "attendee"]],
		["attendee account first", ["attendee", "organizer"]],
	])("keeps a relation conflict across meeting copies (%s)", async (_label, order) => {
		const ATTENDEE = "attendee@example.test";
		const organizerCopy = event("shared", 1, {
			summary: "Weekly call",
			description: "Jarvis-Relation: preparation\nJarvis-Relation: agenda\nJarvis-Action: upsilon",
		});
		const attendeeCopy = event("shared", 1, {
			summary: "Weekly call",
			organizer: { self: false },
			attendees: [{ self: true, responseStatus: "accepted" }],
		});
		const separate = event("separate", 5, {
			summary: "Weekly call",
			description: "Please prepare the deck.\nJarvis-Action: upsilon",
		});
		const { store } = await importCalendars({
			accounts: order.map(account),
			consent: consentFor({ organizer: OWNER, attendee: ATTENDEE }),
			readerFor: (slug) =>
				slug === "organizer" ? fakeReader(OWNER, [organizerCopy, separate]) : fakeReader(ATTENDEE, [attendeeCopy]),
			salt,
			now: at,
		});
		const copies = store.events.filter((stored) => stored.start === iso(1));
		expect(copies).toHaveLength(2);
		expect(new Set(copies.map((stored) => stored.copyGroup)).size).toBe(1);
		const attendeeStored = copies.find((stored) => !stored.organizerSelf);
		// The accepted link names the action but does not resolve the relation conflict.
		const decisions = [accept("upsilon", attendeeStored?.key ?? "")];
		const signals = await providerFor(store, decisions).calendar("upsilon", at);
		expect(signals).toEqual([{ start: iso(5), relation: "preparation" }]);
		expect(points(signals)).toBe(450);
		// Without the separate meeting, the occurrence gives no signal and reports a conflict.
		const only = { ...store, events: store.events.filter((stored) => stored.start === iso(1)) };
		expect(evidenceFor(only, "upsilon", decisions).state).toBe("conflict");
		expect(points(await providerFor(only, decisions).calendar("upsilon", at))).toBe(0);
	});
	// Review round 9: relation evidence is gathered per action and occurrence.
	const SECOND = "second@example.test";
	const decide = (actionId: string, key: string, relation?: "preparation" | "agenda"): LinkDecision => ({
		...accept(actionId, key),
		...(relation ? { relation } : {}),
	});
	const twoCopies = async (order: readonly string[], first: Item, second: Item, extra: Item[] = []) => {
		const { store } = await importCalendars({
			accounts: order.map(account),
			consent: consentFor({ organizer: OWNER, attendee: SECOND }),
			readerFor: (slug) =>
				slug === "organizer" ? fakeReader(OWNER, [first, ...extra]) : fakeReader(SECOND, [second]),
			salt,
			now: at,
		});
		const copies = store.events.filter((stored) => stored.start === iso(1));
		const byAccount = (slug: string) => copies.find((stored) => stored.account === accountKey(salt, slug));
		return { store, organizerCopy: byAccount("organizer"), attendeeCopy: byAccount("attendee") };
	};
	const organizerMeeting = (description = "") => event("meet", 1, { summary: "Weekly call", description });
	const attendeeMeeting = () =>
		event("meet", 1, {
			summary: "Weekly call",
			organizer: { self: false },
			attendees: [{ self: true, responseStatus: "accepted" }],
		});
	const orders = [
		["organizer first", ["organizer", "attendee"]],
		["attendee first", ["attendee", "organizer"]],
	] as const;
	describe.each(orders)("review round 9 table (%s)", (_label, order) => {
		it("conflicting organizer markers and an accepted attendee link give conflict and 0", async () => {
			const { store, attendeeCopy } = await twoCopies(
				order,
				organizerMeeting("Jarvis-Relation: preparation\nJarvis-Relation: agenda\nJarvis-Action: phi"),
				attendeeMeeting(),
			);
			const decisions = [decide("phi", attendeeCopy?.key ?? "")];
			expect(evidenceFor(store, "phi", decisions).state).toBe("conflict");
			expect(points(await providerFor(store, decisions).calendar("phi", at))).toBe(0);
		});
		it("the same case with a separate preparation meeting scores only that meeting (450)", async () => {
			const { store, attendeeCopy } = await twoCopies(
				order,
				organizerMeeting("Jarvis-Relation: preparation\nJarvis-Relation: agenda\nJarvis-Action: phi"),
				attendeeMeeting(),
				[
					event("later", 5, {
						summary: "Weekly call",
						description: "Please prepare the deck.\nJarvis-Action: phi",
					}),
				],
			);
			const decisions = [decide("phi", attendeeCopy?.key ?? "")];
			expect(await providerFor(store, decisions).calendar("phi", at)).toEqual([
				{ start: iso(5), relation: "preparation" },
			]);
		});
		it("opposing decisions on one copy give conflict and 0", async () => {
			const { store, attendeeCopy } = await twoCopies(order, organizerMeeting(), attendeeMeeting());
			const key = attendeeCopy?.key ?? "";
			const decisions = [decide("phi", key, "preparation"), decide("phi", key, "agenda")];
			expect(evidenceFor(store, "phi", decisions).state).toBe("conflict");
			expect(points(await providerFor(store, decisions).calendar("phi", at))).toBe(0);
		});
		it("the same decisions split across copies give conflict and 0", async () => {
			const { store, organizerCopy, attendeeCopy } = await twoCopies(order, organizerMeeting(), attendeeMeeting());
			const decisions = [
				decide("phi", attendeeCopy?.key ?? "", "preparation"),
				decide("phi", organizerCopy?.key ?? "", "agenda"),
			];
			expect(evidenceFor(store, "phi", decisions).state).toBe("conflict");
			expect(points(await providerFor(store, decisions).calendar("phi", at))).toBe(0);
		});
		it("matching agenda decisions across copies give one agenda signal (50)", async () => {
			const { store, organizerCopy, attendeeCopy } = await twoCopies(order, organizerMeeting(), attendeeMeeting());
			const decisions = [
				decide("phi", attendeeCopy?.key ?? "", "agenda"),
				decide("phi", organizerCopy?.key ?? "", "agenda"),
			];
			expect(await providerFor(store, decisions).calendar("phi", at)).toEqual([
				{ start: iso(1), relation: "agenda" },
			]);
		});
	});
	it("gives the same result for every combination of markers and decisions on two copies, in both orders", async () => {
		type Choice = "preparation" | "agenda" | "none";
		const choices: Choice[] = ["preparation", "agenda", "none"];
		const label = { preparation: "Jarvis-Prep", agenda: "Jarvis-Agenda", none: "Jarvis-Action" } as const;
		// Julian organises both copies, so every marker is explicit evidence.
		const copy = (choice: Choice) =>
			event("meet", 1, { summary: "Weekly call", description: `${label[choice]}: chi` });
		let cases = 0;
		for (const markerA of choices)
			for (const markerB of choices)
				for (const decisionA of choices)
					for (const decisionB of choices) {
						const named = new Set([markerA, markerB, decisionA, decisionB].filter((choice) => choice !== "none"));
						// No named relation: the free text ("Weekly call") reads as agenda.
						const expected = named.size > 1 ? 0 : named.has("preparation") ? 450 : 50;
						for (const [, order] of orders) {
							const { store, organizerCopy, attendeeCopy } = await twoCopies(
								order,
								copy(markerA),
								copy(markerB),
							);
							const decisions = [
								...(decisionA === "none" ? [] : [decide("chi", organizerCopy?.key ?? "", decisionA)]),
								...(decisionB === "none" ? [] : [decide("chi", attendeeCopy?.key ?? "", decisionB)]),
							];
							const signals = await providerFor(store, decisions).calendar("chi", at);
							expect({ markerA, markerB, decisionA, decisionB, order, points: points(signals) }).toEqual({
								markerA,
								markerB,
								decisionA,
								decisionB,
								order,
								points: expected,
							});
							expect(signals === "unavailable" ? 0 : signals.length).toBeLessThanOrEqual(1);
							if (expected === 0) expect(evidenceFor(store, "chi", decisions).state).toBe("conflict");
							cases++;
						}
					}
		expect(cases).toBe(162);
	});
	// Review round 10: one merge of all evidence per action and occurrence.
	const seriesMeeting = (hours: number, extra: Item = {}) =>
		event(`rec-${hours}`, hours, {
			iCalUID: "rec@google.test",
			recurringEventId: "rec",
			originalStartTime: { dateTime: iso(hours) },
			summary: "Weekly call",
			...extra,
		});
	const attendeeSide = { organizer: { self: false }, attendees: [{ self: true, responseStatus: "accepted" }] };
	describe.each(orders)("review round 10 (%s)", (_label, order) => {
		const read = async (organizerItems: Item[], attendeeItems: Item[]) =>
			(
				await importCalendars({
					accounts: order.map(account),
					consent: consentFor({ organizer: OWNER, attendee: SECOND }),
					readerFor: (slug) =>
						slug === "organizer" ? fakeReader(OWNER, organizerItems) : fakeReader(SECOND, attendeeItems),
					salt,
					now: at,
				})
			).store;
		const copyOf = (store: ObservationStore, slug: string, hours: number) =>
			store.events.find((stored) => stored.account === accountKey(salt, slug) && stored.start === iso(hours));
		it.each(["organizer", "attendee"])(
			"a rejection on the %s copy opposes the organizer's explicit link: conflict, 0",
			async (rejectedOn) => {
				const store = await read(
					[seriesMeeting(1, { description: "Jarvis-Prep: psi" })],
					[seriesMeeting(1, attendeeSide)],
				);
				const decisions = [accept("psi", copyOf(store, rejectedOn, 1)?.key ?? "", "reject")];
				expect(evidenceFor(store, "psi", decisions).state).toBe("conflict");
				expect(points(await providerFor(store, decisions).calendar("psi", at))).toBe(0);
			},
		);
		it("a series closure suppresses the occurrence on every copy, and the later occurrence stays eligible", async () => {
			const store = await read(
				[
					seriesMeeting(1, { description: "Please prepare the deck." }),
					seriesMeeting(5, { description: "Please prepare the deck." }),
				],
				[seriesMeeting(1, attendeeSide)],
			);
			const organizerFirst = copyOf(store, "organizer", 1);
			const decisions: LinkDecision[] = [
				{
					...accept("psi", ""),
					target: { kind: "series", key: organizerFirst?.series ?? "" },
					closedOccurrences: [iso(1)],
				},
				accept("psi", copyOf(store, "attendee", 1)?.key ?? ""),
			];
			expect(await providerFor(store, decisions).calendar("psi", at)).toEqual([
				{ start: iso(5), relation: "preparation" },
			]);
		});
	});
	it("merges two copies exactly like one copy holding the union of their evidence", async () => {
		type Choice = "link" | "accept" | "reject" | "close" | "prep" | "agenda" | "none";
		const choices: Choice[] = ["link", "accept", "reject", "close", "prep", "agenda", "none"];
		const markerOf = {
			link: "Jarvis-Action: zeta",
			prep: "Jarvis-Prep: zeta",
			agenda: "Jarvis-Agenda: zeta",
		} as const;
		const markers = (picks: Choice[]) =>
			picks.flatMap((pick) => (pick in markerOf ? [markerOf[pick as keyof typeof markerOf]] : [])).join("\n");
		const decisionsFor = (picks: Choice[], stored: StoredEvent | undefined): LinkDecision[] =>
			picks.flatMap((pick): LinkDecision[] => {
				const key = stored?.key ?? "";
				if (pick === "accept") return [accept("zeta", key)];
				if (pick === "reject") return [accept("zeta", key, "reject")];
				if (pick === "close")
					return [
						{
							...accept("zeta", ""),
							target: { kind: "series", key: stored?.series ?? "" },
							closedOccurrences: [stored?.occurrence ?? ""],
						},
					];
				return [];
			});
		const outcome = async (store: ObservationStore, decisions: LinkDecision[]) => ({
			state: evidenceFor(store, "zeta", decisions).state,
			points: points(await providerFor(store, decisions).calendar("zeta", at)),
		});
		let cases = 0;
		for (const a of choices)
			for (const b of choices) {
				// The reference: one copy that holds the evidence of both.
				const single = await importOne([seriesMeeting(1, { description: markers([a, b]) })]);
				const reference = await outcome(single.store, decisionsFor([a, b], single.store.events[0]));
				for (const [, order] of orders) {
					const { store } = await importCalendars({
						accounts: order.map(account),
						consent: consentFor({ organizer: OWNER, attendee: SECOND }),
						readerFor: (slug) =>
							slug === "organizer"
								? fakeReader(OWNER, [seriesMeeting(1, { description: markers([a]) })])
								: fakeReader(SECOND, [seriesMeeting(1, { description: markers([b]) })]),
						salt,
						now: at,
					});
					const copyA = store.events.find((stored) => stored.account === accountKey(salt, "organizer"));
					const copyB = store.events.find((stored) => stored.account === accountKey(salt, "attendee"));
					expect(new Set(store.events.map((stored) => stored.copyGroup)).size).toBe(1);
					const merged = await outcome(store, [...decisionsFor([a], copyA), ...decisionsFor([b], copyB)]);
					expect({ a, b, order, ...merged }).toEqual({ a, b, order, ...reference });
					cases++;
				}
			}
		expect(cases).toBe(98);
	});
	// Review round 11: the organizer copy decides the schedule of an occurrence.
	const THIRD = "third@example.test";
	const permutations = <T>(items: readonly T[]): T[][] =>
		items.length <= 1
			? [[...items]]
			: items.flatMap((item, index) =>
					permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]),
				);
	const identities: Record<string, string> = { organizer: OWNER, attendeeA: SECOND, attendeeB: THIRD };
	const occurrence = (hours: number, extra: Item = {}) =>
		event(`occ-${hours}`, hours, {
			iCalUID: "occ@google.test",
			recurringEventId: "occ",
			originalStartTime: { dateTime: iso(1) },
			summary: "Weekly call",
			...extra,
		});
	const asAttendee = (response: string): Item => ({
		organizer: { self: false },
		attendees: [{ self: true, responseStatus: response }],
	});
	const readAccounts = async (itemsBySlug: Record<string, Item[]>, order: readonly string[]) =>
		(
			await importCalendars({
				accounts: order.map(account),
				consent: consentFor(Object.fromEntries(order.map((slug) => [slug, identities[slug] ?? OWNER]))),
				readerFor: (slug) => fakeReader(identities[slug] ?? OWNER, itemsBySlug[slug] ?? []),
				salt,
				now: at,
			})
		).store;
	const copyIn = (store: ObservationStore, slug: string) =>
		store.events.find((stored) => stored.account === accountKey(salt, slug));
	describe.each(permutations(["organizer", "attendeeA", "attendeeB"]).map((order) => [order.join(", "), order]))(
		"review round 11 (order %s)",
		(_label, order) => {
			it("uses the organizer's moved start, not an earlier attendee copy (150)", async () => {
				const store = await readAccounts(
					{
						organizer: [occurrence(96, { description: "Jarvis-Prep: omega" })],
						attendeeA: [occurrence(1, asAttendee("accepted"))],
						attendeeB: [occurrence(1, asAttendee("accepted"))],
					},
					order as string[],
				);
				expect(await providerFor(store).calendar("omega", at)).toEqual([
					{ start: iso(96), relation: "preparation" },
				]);
			});
			it("gives no signal when the organizer copy is cancelled, even if attendee copies are confirmed", async () => {
				const store = await readAccounts(
					{
						organizer: [occurrence(1, { status: "cancelled", description: "Jarvis-Prep: omega" })],
						attendeeA: [occurrence(1, asAttendee("accepted"))],
						attendeeB: [occurrence(1, asAttendee("accepted"))],
					},
					order as string[],
				);
				expect(points(await providerFor(store).calendar("omega", at))).toBe(0);
			});
		},
	);
	it("resolves start, cancellation and attendance across copies like the reference model, in every account order", async () => {
		type Organizer = { start: number; status: "confirmed" | "cancelled" } | null;
		type Attendee = { start: number; response: "accepted" | "declined" };
		const organizers: Organizer[] = [
			null,
			...[1, 96].flatMap((start) => (["confirmed", "cancelled"] as const).map((status) => ({ start, status }))),
		];
		const attendees: Attendee[] = [1, 96].flatMap((start) =>
			(["accepted", "declined"] as const).map((response) => ({ start, response })),
		);
		// The reference model: the organizer copy decides start and cancellation;
		// without it, copies must agree on the start; a decline stays local.
		const expected = (organizer: Organizer, a: Attendee, b: Attendee) => {
			if (organizer) {
				if (organizer.status === "cancelled") return 0;
				return organizer.start === 1 ? 450 : 150;
			}
			if (a.start !== b.start) return 0;
			if (a.response !== "accepted" && b.response !== "accepted") return 0;
			return a.start === 1 ? 450 : 150;
		};
		let cases = 0;
		for (const organizer of organizers)
			for (const a of attendees)
				for (const b of attendees) {
					const items: Record<string, Item[]> = {
						attendeeA: [occurrence(a.start, asAttendee(a.response))],
						attendeeB: [occurrence(b.start, asAttendee(b.response))],
					};
					if (organizer)
						items.organizer = [
							occurrence(organizer.start, { status: organizer.status, description: "Jarvis-Prep: omega" }),
						];
					const slugs = Object.keys(items);
					for (const order of permutations(slugs)) {
						const store = await readAccounts(items, order);
						// The attendee link: a human acceptance that names preparation.
						const decisions = [
							{ ...accept("omega", copyIn(store, "attendeeA")?.key ?? ""), relation: "preparation" as const },
						];
						const score = points(await providerFor(store, decisions).calendar("omega", at));
						expect({ organizer, a, b, order, score }).toEqual({
							organizer,
							a,
							b,
							order,
							score: expected(organizer, a, b),
						});
						if (!organizer && a.start !== b.start)
							expect(evidenceFor(store, "omega", decisions).state).toBe("conflict");
						cases++;
					}
				}
		// 16 pairs without an organizer x 2 orders, and 64 with one x 6 orders.
		expect(cases).toBe(16 * 2 + 64 * 6);
	});
	// Review round 12: one-time UID groups, cancellation records, live attendance.
	describe.each(permutations(["organizer", "attendeeA", "attendeeB"]).map((order) => [order.join(", "), order]))(
		"review round 12 (order %s)",
		(_label, order) => {
			const once = (hours: number, extra: Item = {}) =>
				event(`once-${hours}`, hours, { iCalUID: "once@google.test", summary: "Weekly call", ...extra });
			const linkOn = (store: ObservationStore, slug: string, hours: number) =>
				store.events.find((stored) => stored.account === accountKey(salt, slug) && stored.start === iso(hours))
					?.key ?? "";
			it("groups a moved one-time meeting by its UID: one signal at the organizer's start (150)", async () => {
				const store = await readAccounts(
					{
						organizer: [once(96, { description: "Jarvis-Prep: kappa" })],
						attendeeA: [once(1, asAttendee("accepted"))],
						attendeeB: [once(1, asAttendee("accepted"))],
					},
					order as string[],
				);
				expect(new Set(store.events.map((stored) => stored.copyGroup)).size).toBe(1);
				const decisions = [accept("kappa", linkOn(store, "attendeeA", 1))];
				const signals = await providerFor(store, decisions).calendar("kappa", at);
				expect(signals).toEqual([{ start: iso(96), relation: "preparation" }]);
				expect(points(signals)).toBe(150);
			});
			it("receives an organizer cancellation of a one-time meeting and suppresses stale copies", async () => {
				const store = await readAccounts(
					{
						organizer: [once(1, { status: "cancelled", description: "Jarvis-Prep: kappa" })],
						attendeeA: [once(1, asAttendee("accepted"))],
						attendeeB: [once(1, asAttendee("accepted"))],
					},
					order as string[],
				);
				const decisions = [accept("kappa", linkOn(store, "attendeeA", 1), "accept")];
				expect(points(await providerFor(store, decisions).calendar("kappa", at))).toBe(0);
			});
			it("keeps a sparse organizer cancellation and leaves the later occurrence eligible", async () => {
				const sparse: Item = {
					id: "occ_1",
					status: "cancelled",
					recurringEventId: "occ",
					originalStartTime: { dateTime: iso(1) },
				};
				const later = event("occ_49", 49, {
					iCalUID: "occ@google.test",
					recurringEventId: "occ",
					originalStartTime: { dateTime: iso(49) },
					summary: "Weekly call",
					description: "Jarvis-Prep: kappa",
				});
				const store = await readAccounts(
					{
						organizer: [sparse, later],
						attendeeA: [occurrence(1, asAttendee("accepted"))],
						attendeeB: [occurrence(1, asAttendee("accepted"))],
					},
					order as string[],
				);
				const kept = store.events.find((stored) => stored.start === null);
				expect(kept).toMatchObject({ status: "cancelled", organizerSelf: true, end: null });
				const decisions = [accept("kappa", linkOn(store, "attendeeA", 1))];
				expect(await providerFor(store, decisions).calendar("kappa", at)).toEqual([
					{ start: iso(49), relation: "preparation" },
				]);
			});
			it("withholds a confirmed copy that an unresolved sparse cancellation could cancel", async () => {
				const store = await readAccounts(
					{
						organizer: [
							{
								id: "occ_1",
								status: "cancelled",
								recurringEventId: "occ",
								originalStartTime: { dateTime: iso(1) },
							},
						],
						attendeeA: [occurrence(1, asAttendee("accepted"))],
						attendeeB: [occurrence(1, asAttendee("accepted"))],
					},
					order as string[],
				);
				// Event IDs are per calendar: the record is unresolved, not matched by bare ID.
				expect(store.events.filter((stored) => stored.unresolved)).toHaveLength(1);
				const decisions = [accept("kappa", linkOn(store, "attendeeA", 1))];
				expect(evidenceFor(store, "kappa", decisions).state).toBe("conflict");
				expect(points(await providerFor(store, decisions).calendar("kappa", at))).toBe(0);
			});
			it.each([
				["cancelled attendee copies cannot supply attendance", "cancelled", 0],
				["a confirmed accepted attendee copy does", "confirmed", 450],
			] as const)("with the organizer copy declined, %s", async (_case, attendeeStatus, expected) => {
				const store = await readAccounts(
					{
						organizer: [
							occurrence(1, {
								description: "Jarvis-Prep: kappa",
								attendees: [{ self: true, responseStatus: "declined" }],
							}),
						],
						attendeeA: [occurrence(1, { ...asAttendee("accepted"), status: attendeeStatus })],
						attendeeB: [occurrence(1, { ...asAttendee("accepted"), status: "cancelled" })],
					},
					order as string[],
				);
				expect(points(await providerFor(store).calendar("kappa", at))).toBe(expected);
			});
		},
	);
	// Review round 13: sparse cancellations across successive imports.
	describe.each([
		["forward", ["organizer", "attendeeA", "attendeeB"]],
		["reversed", ["attendeeB", "attendeeA", "organizer"]],
	] as const)("review round 13 (second import %s)", (_label, secondOrder) => {
		const firstOrder = ["organizer", "attendeeA", "attendeeB"];
		const importTwice = async (first: Record<string, Item[]>, second: Record<string, Item[]>) => {
			const run = (items: Record<string, Item[]>, order: readonly string[], previous?: ObservationStore) =>
				importCalendars({
					accounts: order.map(account),
					consent: consentFor(Object.fromEntries(order.map((slug) => [slug, identities[slug] ?? OWNER]))),
					readerFor: (slug) => fakeReader(identities[slug] ?? OWNER, items[slug] ?? []),
					salt,
					now: at,
					...(previous ? { previous } : {}),
				});
			const one = await run(first, firstOrder);
			return (await run(second, [...secondOrder], one.store)).store;
		};
		const attendeeKey = (store: ObservationStore, slug: string) =>
			store.events.find((stored) => stored.account === accountKey(salt, slug) && stored.status !== "cancelled")
				?.key ?? "";
		it("matches an organizer's sparse cancellation through the previous import, though IDs differ per calendar", async () => {
			const meeting = (id: string, extra: Item = {}) =>
				event(id, 1, { iCalUID: "shared@google.test", summary: "Weekly call", ...extra });
			const attendees = {
				attendeeA: [meeting("a-local", asAttendee("accepted"))],
				attendeeB: [meeting("b-local", asAttendee("accepted"))],
			};
			const store = await importTwice(
				{ organizer: [meeting("org-local", { description: "Jarvis-Prep: lambda" })], ...attendees },
				{ organizer: [{ id: "org-local", status: "cancelled" }], ...attendees },
			);
			const cancellation = store.events.find((stored) => stored.status === "cancelled");
			expect(cancellation).toMatchObject({ organizerSelf: true, unresolved: false, start: null });
			expect(new Set(store.events.map((stored) => stored.copyGroup)).size).toBe(1);
			const decisions = [accept("lambda", attendeeKey(store, "attendeeA"))];
			expect(evidenceFor(store, "lambda", decisions).state).toBe("checked_no_match");
			expect(points(await providerFor(store, decisions).calendar("lambda", at))).toBe(0);
		});
		it("never attaches a cancellation by a bare event ID shared by two calendars' different meetings", async () => {
			// Two calendars use the local ID "dup" for different meetings. A third
			// calendar, never seen before, returns a sparse cancellation "dup".
			const store = await importTwice(
				{
					attendeeA: [event("dup", 1, { iCalUID: "first@google.test", ...asAttendee("accepted") })],
					attendeeB: [event("dup", 1, { iCalUID: "second@google.test", ...asAttendee("accepted") })],
				},
				{
					organizer: [{ id: "dup", status: "cancelled" }],
					attendeeA: [event("dup", 1, { iCalUID: "first@google.test", ...asAttendee("accepted") })],
					attendeeB: [event("dup", 1, { iCalUID: "second@google.test", ...asAttendee("accepted") })],
				},
			);
			expect(store.events.filter((stored) => stored.unresolved)).toHaveLength(1);
			for (const slug of ["attendeeA", "attendeeB"]) {
				const decisions = [accept("lambda", attendeeKey(store, slug))];
				expect({ slug, state: evidenceFor(store, "lambda", decisions).state }).toEqual({ slug, state: "conflict" });
				expect(points(await providerFor(store, decisions).calendar("lambda", at))).toBe(0);
			}
		});
		it("scores again once the ambiguous cancellation is gone, and leaves a meeting its account shows live", async () => {
			const store = await importTwice(
				{},
				{
					organizer: [
						{ id: "gone", status: "cancelled" },
						event("live", 1, { description: "Jarvis-Prep: lambda" }),
					],
				},
			);
			expect(await providerFor(store).calendar("lambda", at)).toEqual([{ start: iso(1), relation: "preparation" }]);
			const cleared = await importTwice({}, { attendeeA: [event("x", 1, { ...asAttendee("accepted") })] });
			const decisions = [accept("lambda", attendeeKey(cleared, "attendeeA"))];
			// "Planning" names no preparation, so the restored signal is an agenda mention.
			expect(points(await providerFor(cleared, decisions).calendar("lambda", at))).toBe(50);
		});
	});
	it("treats observations stored before version 3 as unavailable until the next import", async () => {
		const { store } = await importOne([event("old", 1, { description: "Jarvis-Prep: kappa" })]);
		expect(points(await providerFor(store).calendar("kappa", at))).toBe(450);
		const old = { ...store, version: 2 as const };
		expect(observationStore.parse(old).version).toBe(2);
		expect(await providerFor(old).calendar("kappa", at)).toBe("unavailable");
	});
	it("asks for cancellation records with a read-only list call and no extra fields", async () => {
		const calls: string[][] = [];
		await importCalendars({
			accounts: [account("work")],
			consent: consentFor({ work: OWNER }),
			readerFor: () => fakeReader(OWNER, [], calls),
			salt,
			now: at,
		});
		const list = calls.find((call) => call[1] === "events");
		expect(list?.slice(0, 4)).toEqual(["calendar", "events", "list", "--params"]);
		const params = JSON.parse(list?.[4] ?? "{}") as Record<string, unknown>;
		expect(params).toMatchObject({ showDeleted: true, singleEvents: true, calendarId: "primary" });
		expect(params.fields).toBe(
			"nextPageToken,items(id,iCalUID,status,summary,description,start,end,recurringEventId,originalStartTime,organizer/self,attendees(self,responseStatus),eventType)",
		);
	});
	it("ignores a Jarvis-Relation marker in someone else's invite", async () => {
		const { store } = await importOne([
			event("outside", 1, {
				summary: "Weekly call",
				description: "FYI only.\nJarvis-Relation: preparation",
				organizer: { self: false },
				attendees: [{ self: true, responseStatus: "accepted" }],
			}),
		]);
		const decisions = [accept("pi", store.events[0]?.key ?? "")];
		expect(points(await providerFor(store, decisions).calendar("pi", at))).toBe(50);
	});
	it("classifies natural-language text only, not marker values", async () => {
		expect(classifyEvent("Investor demo", "")).toBe("preparation");
		expect(classifyEvent("Weekly sync", "")).toBe("agenda");
		expect(classifyEvent("Lunch", "Action ID: board-report")).toBe("none");
		expect(isJarvisBlock("Jarvis: Plan", `Task ID: ${TASK}\nReason: Focus`)).toBe(true);
		const { store } = await importOne([
			event("a", 10, { summary: "Weekly sync", description: "Action ID: board-report" }),
			event("b", 10, { summary: "Weekly sync", description: "Action ID: zz-plain" }),
		]);
		expect(points(await providerFor(store).calendar("board-report", at))).toBe(50);
		expect(points(await providerFor(store).calendar("zz-plain", at))).toBe(50);
	});
});

describe("matcher states", () => {
	const descriptors: ActionDescriptor[] = [
		{ actionId: "cand", deliverable: ["budget"], actorOrProject: ["acme"] },
		{ actionId: "weak", deliverable: ["roadmap"], actorOrProject: ["globex"] },
	];
	it("proposes a candidate only on a deliverable and an actor or project, with exact words", async () => {
		const { store } = await importOne(
			[
				event("both", 10, { summary: "Acme budget review" }),
				event("deliverable-only", 11, { summary: "Roadmap review" }),
				event("similar", 12, { summary: "Acme budgets" }),
			],
			{ descriptors },
		);
		expect(store.events.map((stored) => stored.candidates)).toEqual([[actionKey(salt, "cand")], [], []]);
		expect(evidenceFor(store, "cand")).toEqual({ state: "candidate", signals: [] });
		expect(evidenceFor(store, "weak")).toEqual({ state: "checked_no_match", signals: [] });
	});
	it("verifies an accepted candidate and flags a rejected explicit link as a conflict", async () => {
		const { store } = await importOne(
			[
				event("both", 10, { summary: "Acme budget review" }),
				event("marked", 20, { description: "Action ID: gamma" }),
			],
			{ descriptors },
		);
		const [both, marked] = store.events as [StoredEvent, StoredEvent];
		expect(resolveLink(both, subject("cand"), keyDecisions(salt, [accept("cand", both.key)]))).toMatchObject({
			state: "verified",
			relation: "preparation",
		});
		expect(
			resolveLink(marked, subject("gamma"), keyDecisions(salt, [accept("gamma", marked.key, "reject")])),
		).toMatchObject({
			state: "conflict",
		});
		const twoRelations = {
			...marked,
			markers: [
				{ kind: "action" as const, key: actionKey(salt, "gamma"), relation: "agenda" as const },
				{ kind: "action" as const, key: actionKey(salt, "gamma"), relation: "preparation" as const },
			],
		};
		expect(resolveLink(twoRelations, subject("gamma"), [])).toMatchObject({ state: "conflict" });
	});
	it("keys a recurring series by hashed series and original start; closing one occurrence leaves later ones open", async () => {
		const series = (id: string, hours: number) =>
			event(id, hours, {
				recurringEventId: "series-1",
				originalStartTime: { dateTime: iso(hours) },
				summary: "Weekly sync",
			});
		const { store } = await importOne([series("s1", 10), series("s2", 34)]);
		const [first, second] = store.events as [StoredEvent, StoredEvent];
		expect(first.series).toBe(second.series);
		expect(first.series).toMatch(/^[a-f0-9]{64}$/);
		const accepted: LinkDecision = {
			...accept("delta", ""),
			target: { kind: "series", key: first.series ?? "" },
			closedOccurrences: [first.occurrence ?? ""],
		};
		const keyed = keyDecisions(salt, [accepted]);
		expect(resolveLink(first, subject("delta"), keyed).state).toBe("closed");
		expect(resolveLink(second, subject("delta"), keyed)).toMatchObject({ state: "verified", relation: "agenda" });
		expect(await providerFor(store, [accepted]).calendar("delta", at)).toEqual([
			{ start: second.start, relation: "agenda" },
		]);
	});
	it.each([
		["missing", {}],
		["malformed", { originalStartTime: { dateTime: "not-a-time" } }],
	])("uses no series evidence when the original start is %s", async (_label, extra) => {
		const moved = event("moved", 30, {
			recurringEventId: "series-2",
			originalStartTime: { dateTime: iso(10) },
			summary: "Investor prep",
		});
		const odd = event("odd", 10, { recurringEventId: "series-2", summary: "Investor prep", ...extra });
		const open = event("open", 50, {
			recurringEventId: "series-2",
			originalStartTime: { dateTime: iso(50) },
			summary: "Investor prep",
		});
		const { store } = await importOne([moved, odd, open]);
		const [storedMoved, storedOdd, storedOpen] = store.events as [StoredEvent, StoredEvent, StoredEvent];
		expect(storedOdd.occurrence).toBeNull();
		const accepted: LinkDecision = {
			...accept("eps", ""),
			target: { kind: "series", key: storedMoved.series ?? "" },
			closedOccurrences: [iso(10)],
		};
		const keyed = keyDecisions(salt, [accepted]);
		expect(resolveLink(storedOdd, subject("eps"), keyed).state).toBe("checked_no_match");
		expect(resolveLink(storedMoved, subject("eps"), keyed).state).toBe("closed");
		expect(resolveLink(storedOpen, subject("eps"), keyed)).toMatchObject({
			state: "verified",
			relation: "preparation",
		});
		expect(points(await providerFor(store, [accepted]).calendar("eps", at))).toBe(300);
	});
	it("keeps event decisions and occurrence closures when another folder reads the same calendar", async () => {
		const items = [
			event("one-off", 3, { summary: "Investor prep" }),
			event("weekly-1", 5, {
				recurringEventId: "weekly",
				originalStartTime: { dateTime: iso(5) },
				summary: "Investor prep",
			}),
		];
		const failing: CalendarRead = async () => {
			throw new Error("folder unavailable");
		};
		const run = (working: string) =>
			importCalendars({
				accounts: [account("first"), account("second")],
				consent: consentFor({ first: OWNER, second: OWNER }),
				readerFor: (slug) => (slug === working ? fakeReader(OWNER, items) : failing),
				salt,
				now: at,
			});
		const before = await run("first");
		const after = await run("second");
		expect(after.store.events.map((stored) => [stored.key, stored.series, stored.copyGroup])).toEqual(
			before.store.events.map((stored) => [stored.key, stored.series, stored.copyGroup]),
		);
		expect(after.store.events[0]?.account).not.toBe(before.store.events[0]?.account);
		const [oneOff, weekly] = before.store.events as [StoredEvent, StoredEvent];
		const decisions: LinkDecision[] = [
			accept("theta", oneOff.key),
			{
				...accept("iota", ""),
				target: { kind: "series", key: weekly.series ?? "" },
				closedOccurrences: [weekly.occurrence ?? ""],
			},
		];
		for (const { store } of [before, after]) {
			expect(points(await providerFor(store, decisions).calendar("theta", at))).toBe(450);
			expect(await providerFor(store, decisions).calendar("iota", at)).toEqual([]);
		}
	});
	it("gives candidates for a task marker shared by several actions until one is picked", async () => {
		const shared = "6ba7b810-9dad-41d1-80b4-00c04fd430c8";
		const lookup = tasksFromDescriptors([
			{ actionId: "prepare-deck", taskIds: [shared], deliverable: [], actorOrProject: [] },
			{ actionId: "file-receipt", taskIds: [shared], deliverable: [], actorOrProject: [] },
			{ actionId: "solo", taskIds: [TASK], deliverable: [], actorOrProject: [] },
		]);
		const { store } = await importOne([
			event("task", 1, { summary: "Deck prep", description: `Jarvis-Task: ${shared}\nJarvis-Task: ${TASK}` }),
		]);
		const evidence = (actionId: string, decisions: LinkDecision[] = []) =>
			calendarEvidence(
				{ salt, observations: () => store, decisions: () => decisions, taskLookup: lookup },
				actionId,
				at,
			);
		// Ambiguous: neither action is named, so both are candidates worth 0.
		expect(evidence("prepare-deck").state).toBe("candidate");
		expect(evidence("file-receipt").state).toBe("candidate");
		expect(points(await providerFor(store, [], lookup).calendar("prepare-deck", at))).toBe(0);
		// A task that belongs to one action still verifies directly.
		expect(points(await providerFor(store, [], lookup).calendar("solo", at))).toBe(450);
		// An accepted mapping picks one action; the other stays a candidate.
		const picked = [accept("prepare-deck", store.events[0]?.key ?? "")];
		expect(points(await providerFor(store, picked, lookup).calendar("prepare-deck", at))).toBe(450);
		expect(evidence("file-receipt", picked).state).toBe("candidate");
		// An action marker picks one as well.
		const marked = await importOne([
			event("marked", 1, {
				summary: "Deck prep",
				description: `Jarvis-Task: ${shared}\nJarvis-Action: file-receipt`,
			}),
		]);
		expect(points(await providerFor(marked.store, [], lookup).calendar("file-receipt", at))).toBe(450);
		expect(points(await providerFor(marked.store, [], lookup).calendar("prepare-deck", at))).toBe(0);
	});
	it("gives the summary and the provider the same task lookup", async () => {
		const item = event("task", 30, { description: `Task ID: ${TASK}`, summary: "Pitch" });
		const descriptorsWithTask: ActionDescriptor[] = [
			{ actionId: "epsilon", taskIds: [TASK], deliverable: [], actorOrProject: [] },
		];
		const result = await importOne([item], { descriptors: descriptorsWithTask });
		expect(result.accounts[0]?.links).toMatchObject({ verified: 1, checked_no_match: 0 });
		const provider = providerFor(
			result.store,
			[],
			tasksFromDescriptors([{ actionId: "epsilon", taskIds: [TASK], deliverable: [], actorOrProject: [] }]),
		);
		expect(points(await provider.calendar("epsilon", at))).toBe(300);
		const unknown = await importOne([item]);
		expect(unknown.accounts[0]?.links).toMatchObject({ verified: 0, checked_no_match: 1 });
		expect(await providerFor(unknown.store).calendar("epsilon", at)).toEqual([]);
	});
});

describe("exact points through the v3 calendar buckets", () => {
	const marked = (id: string, hours: number, marker: string, extra: Item = {}) =>
		event(id, hours, { description: `${marker}: ${id}`, ...extra });
	it.each([
		["prep-24h", marked("prep-24h", 24, "Jarvis-Prep"), 450],
		["prep-24h-01", marked("prep-24h-01", 24.01, "Jarvis-Prep"), 300],
		["prep-72h", marked("prep-72h", 72, "Jarvis-Prep"), 300],
		["prep-72h-01", marked("prep-72h-01", 72.01, "Jarvis-Prep"), 150],
		["prep-168h", marked("prep-168h", 168, "Jarvis-Prep"), 150],
		["agenda-100h", marked("agenda-100h", 100, "Jarvis-Agenda"), 50],
		["agenda-168h", marked("agenda-168h", 168, "Jarvis-Agenda"), 50],
		["prep-169h", marked("prep-169h", 169, "Jarvis-Prep"), 0],
		["past", marked("past", -2, "Jarvis-Prep"), 0],
		["canceled", marked("canceled", 5, "Jarvis-Prep", { status: "cancelled" }), 0],
		["tentative-event", marked("tentative-event", 5, "Jarvis-Prep", { status: "tentative" }), 0],
		[
			"jarvis-block",
			event("jarvis-block", 5, {
				summary: "Jarvis: Plan",
				description: `Task ID: ${TASK}\nReason: Focus\nJarvis-Prep: jarvis-block`,
			}),
			0,
		],
	] as const)("%s gives %i", async (actionId, item, expected) => {
		const { store } = await importOne([item]);
		expect(points(await providerFor(store).calendar(actionId, at))).toBe(expected);
	});
	it.each([
		["accepted", 450],
		["declined", 0],
		["tentative", 0],
		["needsAction", 0],
	] as const)("an accepted link on an invitation with reply %s gives %i", async (reply, expected) => {
		const { store } = await importOne([
			event("invite", 5, {
				organizer: { self: false },
				summary: "Board review",
				attendees: [{ self: true, responseStatus: reply }],
			}),
		]);
		const key = store.events[0]?.key ?? "";
		expect(points(await providerFor(store, [accept("linked", key)]).calendar("linked", at))).toBe(expected);
	});
	it("treats a marker in someone else's invite as a candidate scored 0", async () => {
		const { store } = await importOne([
			event("invite", 5, { organizer: { self: false }, description: "Jarvis-Prep: outside" }),
		]);
		expect(evidenceFor(store, "outside")).toEqual({ state: "candidate", signals: [] });
		expect(points(await providerFor(store).calendar("outside", at))).toBe(0);
	});
	it("gives a heuristic candidate 0 until accepted", async () => {
		const { store } = await importOne([event("x", 5, { summary: "Acme budget review" })], {
			descriptors: [{ actionId: "cand", deliverable: ["budget"], actorOrProject: ["acme"] }],
		});
		expect(await providerFor(store).calendar("cand", at)).toEqual([]);
	});
	it("uses the classifier when the marker names no relation", async () => {
		const { store } = await importOne([
			event("a", 30, { summary: "Investor demo", description: "Action ID: classified" }),
			event("b", 10, { summary: "Lunch", description: "Action ID: plain" }),
		]);
		expect(points(await providerFor(store).calendar("classified", at))).toBe(300);
		expect(points(await providerFor(store).calendar("plain", at))).toBe(50);
	});
	it.each([
		["declined copy first", ["a", "b"]],
		["organised copy first", ["b", "a"]],
	])("keeps one signal per meeting copy after matching (%s)", async (_label, order) => {
		const copies: Record<string, Item> = {
			a: event("a-copy", 5, {
				iCalUID: "same@google.test",
				organizer: { self: false },
				attendees: [{ self: true, responseStatus: "declined" }],
			}),
			b: event("b-copy", 5, { iCalUID: "same@google.test", description: "Jarvis-Prep: dup" }),
		};
		const result = await importCalendars({
			accounts: order.map((slug) => account(slug)),
			consent: consentFor({ a: "a@example.test", b: "b@example.test" }),
			readerFor: (slug) => fakeReader(`${slug}@example.test`, [copies[slug] ?? {}]),
			salt,
			now: at,
		});
		expect(new Set(result.store.events.map((stored) => stored.copyGroup)).size).toBe(1);
		expect(result.accounts.reduce((sum, summary) => sum + summary.flags.copies, 0)).toBe(1);
		const signals = await providerFor(result.store).calendar("dup", at);
		expect(signals).toHaveLength(1);
		expect(points(signals)).toBe(450);
	});
});

describe("engine interface", () => {
	it("satisfies PriorityProviders['calendar'] from the merged priority engine", async () => {
		const provider = calendarImportProvider({ salt, observations: () => undefined, decisions: () => [] });
		expectTypeOf(provider.calendar).toEqualTypeOf<PriorityProviders["calendar"]>();
		const engine: Pick<PriorityProviders, "calendar"> = provider;
		expect(await engine.calendar("any", at)).toBe("unavailable");
	});
});

describe("availability", () => {
	it("is unavailable when stale, missing, from the future, or when an unread account could hide a match", async () => {
		const { store } = await importOne([]);
		expect(await providerFor(store).calendar("none", at)).toEqual([]);
		expect(await providerFor(store).calendar("none", new Date(at.getTime() + 3 * hour))).toBe("unavailable");
		expect(await providerFor(store).calendar("none", new Date(at.getTime() - hour))).toBe("unavailable");
		expect(
			await calendarImportProvider({ salt, observations: () => undefined, decisions: () => [] }).calendar("x", at),
		).toBe("unavailable");
		const partial = await importCalendars({
			accounts: [account("work"), account("blocked")],
			consent: consentFor({ work: OWNER, blocked: "blocked@example.test" }),
			readerFor: (slug) =>
				slug === "work"
					? fakeReader(OWNER, [event("e", 5, { description: "Jarvis-Prep: seen" })])
					: () => Promise.reject(new Error("no login")),
			salt,
			now: at,
		});
		expect(partial.accounts.map((summary) => summary.reason)).toEqual([undefined, "failed"]);
		expect(await providerFor(partial.store).calendar("unseen", at)).toBe("unavailable");
		expect(points(await providerFor(partial.store).calendar("seen", at))).toBe(450);
	});
	it("ignores folders outside the consent set once an approved account was read", async () => {
		const result = await importCalendars({
			accounts: [account("work"), account("stranger")],
			consent: consentFor({ work: OWNER }),
			readerFor: () => fakeReader(OWNER, []),
			salt,
			now: at,
		});
		expect(result.accounts.map((summary) => summary.reason)).toEqual([undefined, "no-consent"]);
		expect(evidenceFor(result.store, "x").state).toBe("checked_no_match");
		const unbound = await importCalendars({
			accounts: [account("work"), account("pending")],
			consent: consentFor({ work: OWNER, pending: null }),
			readerFor: () => fakeReader(OWNER, []),
			salt,
			now: at,
		});
		expect(evidenceFor(unbound.store, "x").state).toBe("unavailable");
	});
	it("is unavailable when no account was checked", async () => {
		const empty = await importCalendars({
			accounts: [],
			consent: new Map(),
			readerFor: () => fakeReader(OWNER, []),
			salt,
			now: at,
		});
		expect(evidenceFor(empty.store, "x").state).toBe("unavailable");
		const refused = await importCalendars({
			accounts: [account("work")],
			consent: new Map(),
			readerFor: () => fakeReader(OWNER, []),
			salt,
			now: at,
		});
		expect(evidenceFor(refused.store, "x").state).toBe("unavailable");
	});
	it("reports a change only when the opaque observations change", async () => {
		const first = await importOne([event("a", 5)]);
		const same = await importCalendars({
			accounts: [account("work")],
			consent: consentFor({ work: OWNER }),
			readerFor: () => fakeReader(OWNER, [event("a", 5)]),
			salt,
			previousFingerprint: first.store.fingerprint,
			now: at,
		});
		expect(same.changed).toBe(false);
	});
});

describe("owner files", () => {
	let root: string;
	beforeAll(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "harnessy-calendar-files-")));
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	it("writes and reads a file at the limit and refuses one byte more, keeping the previous file", () => {
		const path = join(root, "state", "observations.json");
		writeOwnerFile(path, "x".repeat(OWNER_FILE_MAX_BYTES), "observations file");
		expect(readOwnerFile(path, "observations file")?.length).toBe(OWNER_FILE_MAX_BYTES);
		writeOwnerFile(path, "small", "observations file");
		expect(() => writeOwnerFile(path, "x".repeat(OWNER_FILE_MAX_BYTES + 1), "observations file")).toThrow(
			/too large; the previous file is kept/,
		);
		expect(readOwnerFile(path, "observations file")).toBe("small");
	});
});

describe("schedule definition", () => {
	it("renders a launchd job that runs the importer every 30 minutes with the approved digest", () => {
		const plist = renderCalendarImportPlist({
			nodePath: "/opt/node",
			cliPath: "/opt/cli.js",
			googleExecutable: "/opt/gws",
			googleExecutableSha256: "a".repeat(64),
			home: "/Users/someone",
		});
		expect(plist).toContain("<string>com.flow-harness.calendar-import</string>");
		expect(plist).toContain("<string>import</string>");
		expect(plist).toContain(`<string>--google-executable-sha256</string>\n\t\t<string>${"a".repeat(64)}</string>`);
		expect(plist).toContain("<integer>1800</integer>");
		expect(plist).toContain("<key>Umask</key>\n\t<integer>63</integer>");
		expect(plist).not.toContain("--dry-run");
		expect(() =>
			renderCalendarImportPlist({
				nodePath: "node",
				cliPath: "/c",
				googleExecutable: "/g",
				googleExecutableSha256: "a".repeat(64),
				home: "/h",
			}),
		).toThrow(/absolute/);
	});
});
