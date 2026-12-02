import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { stageLocalServiceRuntime } from "../../../scripts/stage-local-service-runtime.mjs";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = resolve(packageRoot, "../..");
const coreRoot = join(repoRoot, "packages", "harnessy-core");
const sdkRoot = join(repoRoot, "packages", "harnessy-sdk");
const fixtureRoot = mkdtempSync(join(realpathSync(tmpdir()), "harnessy-local-host-fixture-"));
const tarballRoot = join(fixtureRoot, "tarballs");
const consumerRoot = join(fixtureRoot, "consumer");
const protectedRoot = join(fixtureRoot, "read-only-inputs");
const cacheRoot = join(fixtureRoot, "npm-cache");
const fixtureNode = join(fixtureRoot, "node");
const installedModules = process.argv[2];
if (process.argv.length > 3) throw new Error("Expected at most one installed node_modules directory");

const assert = (condition, message) => {
	if (!condition) throw new Error(message);
};

const makePrivateDirectory = (path) => {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	if (process.platform !== "win32") chmodSync(path, 0o700);
};

const withTemporaryMode = (path, mode, operation) => {
	const originalMode = statSync(path).mode & 0o7777;
	chmodSync(path, mode);
	try {
		const before = treeSnapshot(protectedRoot);
		const result = operation();
		assert(
			JSON.stringify(treeSnapshot(protectedRoot)) === JSON.stringify(before),
			"Rejected input changed protected source/config/state bytes or metadata",
		);
		return result;
	} finally {
		chmodSync(path, originalMode);
	}
};

const run = (command, args, cwd, expectedStatus = 0) => {
	const result = spawnSync(command === process.execPath ? fixtureNode : command, args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: {
			...process.env,
			HARNESSY_FIXTURE_SECRET_CANARY: "must-not-leak",
			NODE_NO_WARNINGS: "1",
			npm_config_update_notifier: "false",
			PI_AUTH_ENCRYPTION: "off", HSY_AUTH_ENCRYPTION: "off",
		},
	});
	assert(result.status === expectedStatus, `${command} exited ${String(result.status)}: ${result.stderr}`);
	assert(!result.stdout.includes("must-not-leak"), `${command} leaked an environment secret to stdout`);
	assert(!result.stderr.includes("must-not-leak"), `${command} leaked an environment secret to stderr`);
	return result;
};

const pack = (root) => {
	const result = run(
		"npm",
		["pack", "--ignore-scripts", "--json", "--pack-destination", tarballRoot, "--cache", cacheRoot],
		root,
	);
	const parsed = JSON.parse(result.stdout);
	const packed = parsed[0];
	assert(packed !== undefined && typeof packed.filename === "string", `npm pack returned no artifact for ${root}`);
	return { ...packed, tarball: join(tarballRoot, packed.filename) };
};

const extract = (tarball, target) => {
	makePrivateDirectory(target);
	run("tar", ["-xzf", tarball, "--strip-components=1", "-C", target], fixtureRoot);
	if (process.platform !== "win32") chmodSync(target, 0o700);
};

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

const copiedRuntimePackages = new Set();
const copyRuntimePackage = (name) => {
	if (copiedRuntimePackages.has(name)) return;
	copiedRuntimePackages.add(name);
	const source = join(repoRoot, "node_modules", ...name.split("/"));
	const target = join(consumerRoot, "node_modules", ...name.split("/"));
	assert(existsSync(source), `Installed runtime package is missing: ${name}`);
	mkdirSync(dirname(target), { recursive: true });
	cpSync(source, target, { recursive: true });
	const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
	for (const dependency of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
		if (existsSync(join(repoRoot, "node_modules", ...dependency.split("/")))) copyRuntimePackage(dependency);
	}
};

const treeSnapshot = (root) => {
	const entries = [];
	const visit = (path) => {
		let stat = lstatSync(path, { bigint: true });
		const relativePath = relative(root, path) || ".";
		const metadata = () =>
			`${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.birthtimeNs}:${stat.dev}:${stat.ino}:${stat.nlink}`;
		if (stat.isDirectory()) {
			const names = readdirSync(path).sort();
			stat = lstatSync(path, { bigint: true });
			entries.push([relativePath, `directory:${metadata()}`]);
			for (const name of names) visit(join(path, name));
			return;
		}
		const digest = sha256(path);
		stat = lstatSync(path, { bigint: true });
		entries.push([relativePath, `file:${metadata()}:${digest}`]);
	};
	visit(root);
	return entries;
};

const parseSingleJson = (result, command) => {
	assert(result.stderr === "", `${command} wrote unexpected stderr: ${result.stderr}`);
	const lines = result.stdout.trimEnd().split("\n");
	assert(lines.length === 1 && lines[0] !== "", `${command} did not emit exactly one JSON document`);
	return JSON.parse(lines[0]);
};

const assertRejectedInput = (result, command) => {
	assert(result.stdout === "", `${command} wrote stdout for a rejected input`);
	const error = parseSingleJson({ ...result, stdout: result.stderr, stderr: "" }, command);
	assert(error.error === "local_host_command_failed", `${command} did not emit the bounded CLI error`);
	assert(error.code === "unsafe_input", `${command} did not report the content-free unsafe-input code`);
};

const exactHostInventory = [
	"LICENSE",
	"README.md",
	"dist/application.d.ts",
	"dist/application.js",
	"dist/cli.d.ts",
	"dist/cli.js",
	"dist/community-background.d.ts",
	"dist/community-background.js",
	"dist/community-publication-cli.d.ts",
	"dist/community-publication-cli.js",
	"dist/community-publication-command.d.ts",
	"dist/community-publication-command.js",
	"dist/community-review-open-cli.d.ts",
	"dist/community-review-open-cli.js",
	"dist/community-service-enrollment.d.ts",
	"dist/community-service-enrollment.js",
	"dist/community-stop-event.d.ts",
	"dist/community-stop-event.js",
	"dist/index.d.ts",
	"dist/index.js",
	"dist/input.d.ts",
	"dist/input.js",
	"dist/meeting-command-input.d.ts",
	"dist/meeting-command-input.js",
	"dist/meeting-full-review-cli.d.ts",
	"dist/meeting-full-review-cli.js",
	"dist/meeting-full-review-command.d.ts",
	"dist/meeting-full-review-command.js",
	"dist/meeting-full-review-stop-notification.d.ts",
	"dist/meeting-full-review-stop-notification.js",
	"dist/meeting-import-cli.d.ts",
	"dist/meeting-import-cli.js",
	"dist/meeting-import-command.d.ts",
	"dist/meeting-import-command.js",
	"dist/meeting-import-runtime.d.ts",
	"dist/meeting-import-runtime.js",
	"dist/meeting-review-cli.d.ts",
	"dist/meeting-review-cli.js",
	"dist/meeting-review-open-cli.d.ts",
	"dist/meeting-review-open-cli.js",
	"dist/meeting-review-command.d.ts",
	"dist/meeting-review-command.js",
	"dist/meeting-review-runtime.d.ts",
	"dist/meeting-review-runtime.js",
	"dist/meeting-runtime.d.ts",
	"dist/meeting-runtime.js",
	"dist/meeting-service-enrollment.d.ts",
	"dist/meeting-service-enrollment.js",
	"dist/meeting-service-recovery.d.ts",
	"dist/meeting-service-recovery.js",
	"dist/meeting-setup-cli.d.ts",
	"dist/meeting-setup-cli.js",
	"dist/meeting-setup-consent.d.ts",
	"dist/meeting-setup-consent.js",
	"dist/meeting-setup-input.d.ts",
	"dist/meeting-setup-input.js",
	"dist/meeting-smoke-cli.d.ts",
	"dist/meeting-smoke-cli.js",
	"dist/meeting-smoke-command.d.ts",
	"dist/meeting-smoke-command.js",
	"dist/meeting-worker-cli.d.ts",
	"dist/meeting-worker-cli.js",
	"dist/meeting-worker-command.d.ts",
	"dist/meeting-worker-command.js",
	"dist/owner-service-signing.d.ts",
	"dist/owner-service-signing.js",
	"dist/portal-cli.d.ts",
	"dist/portal-cli.js",
	"resources/macos/portal-launcher.applescript",
	"resources/macos/install-launcher.mjs",
	"dist/portal/browser-signin.d.ts",
	"dist/portal/browser-signin.js",
	"dist/portal/device-access.d.ts",
	"dist/portal/device-access.js",
	"dist/portal/inbox-revision.d.ts",
	"dist/portal/inbox-revision.js",
	"dist/portal/inbox-state.d.ts",
	"dist/portal/inbox-state.js",
	"dist/portal/managed-terminal.d.ts",
	"dist/portal/managed-terminal.js",
	"dist/portal/terminal-contract.d.ts",
	"dist/portal/terminal-contract.js",
	"dist/portal/tmux-sessions.d.ts",
	"dist/portal/tmux-sessions.js",
	"dist/portal/weekly-close.d.ts",
	"dist/portal/weekly-close.js",
	"dist/portal/auth.d.ts",
	"dist/portal/auth.js",
	"dist/portal/app/lib/safe-href.d.ts",
	"dist/portal/app/lib/safe-href.js",
	"dist/portal/brief-generation.d.ts",
	"dist/portal/brief-generation.js",
	"dist/portal/command.d.ts",
	"dist/portal/command.js",
	"dist/portal/connections.d.ts",
	"dist/portal/connections.js",
	"dist/portal/handoff.d.ts",
	"dist/portal/handoff.js",
	"dist/portal/inbox.d.ts",
	"dist/portal/inbox.js",
	"dist/portal/jobs.d.ts",
	"dist/portal/jobs.js",
	"dist/portal/launchd-plan.d.ts",
	"dist/portal/launchd-plan.js",
	"dist/portal/learning.d.ts",
	"dist/portal/learning.js",
	"dist/portal/links-state.d.ts",
	"dist/portal/links-state.js",
	"dist/portal/liveness.d.ts",
	"dist/portal/liveness.js",
	"dist/portal/open-service.d.ts",
	"dist/portal/open-service.js",
	"dist/portal/openapi.d.ts",
	"dist/portal/openapi.js",
	"dist/portal/owner-jobs.d.ts",
	"dist/portal/owner-jobs.js",
	"dist/portal/page-assets.d.ts",
	"dist/portal/page-assets.js",
	"dist/portal/process.d.ts",
	"dist/portal/process.js",
	"dist/portal/pty-bridge.d.ts",
	"dist/portal/pty-bridge.js",
	"dist/portal/routes.d.ts",
	"dist/portal/routes.js",
	"dist/portal/server.d.ts",
	"dist/portal/server.js",
	"dist/portal/sources.d.ts",
	"dist/portal/sources.js",
	"dist/portal/task-changes.d.ts",
	"dist/portal/task-changes.js",
	"dist/portal/tasks-sync-status.d.ts",
	"dist/portal/tasks-sync-status.js",
	"dist/portal/terminal.d.ts",
	"dist/portal/terminal.js",
	"dist/portal/token-store.d.ts",
	"dist/portal/token-store.js",
	"dist/review-open.d.ts",
	"dist/review-open.js",
	"dist/schema.d.ts",
	"dist/schema.js",
	"dist/wiki-cli.js",
	"dist/wiki-cli.d.ts",
	"dist/wiki-command.js",
	"dist/wiki-command.d.ts",
	"dist/wiki/evidence.js",
	"dist/wiki/evidence.d.ts",
	"dist/wiki/model.js",
	"dist/wiki/model.d.ts",
	"dist/wiki/service.js",
	"dist/wiki/service.d.ts",
	"dist/wiki/store.js",
	"dist/wiki/store.d.ts",
	"dist/wiki/synthesis.js",
	"dist/wiki/synthesis.d.ts",
	"package.json",
].sort();

let completed = false;
try {
	// Signed runtime validation rejects group-writable executable ancestors (for example Homebrew's Cellar).
	// Use the same Node bytes in our private fixture root without changing machine permissions or weakening validation.
	cpSync(realpathSync(process.execPath), fixtureNode);
	chmodSync(fixtureNode, 0o500);
	assert(sha256(fixtureNode) === sha256(process.execPath), "Fixture Node bytes differ from the invoking runtime");
	makePrivateDirectory(tarballRoot);
	makePrivateDirectory(protectedRoot);
	makePrivateDirectory(join(protectedRoot, "notes"));
	const sourcePath = join(protectedRoot, "notes");
	const statePath = join(protectedRoot, "state");
	const configPath = join(protectedRoot, "config.json");
	const futureActivationReceiptPath = join(protectedRoot, "future-activation-receipt.json");
	writeFileSync(
		join(sourcePath, "meeting.md"),
		"# Weekly Sync\n\n## Metadata\n- Project: alpha\n- Date: 2026-09-03\n- Fingerprint: weekly-sync\n\n## Executive Summary\nRead-only packed fixture.\n\n## Meeting Purpose\nV1 remains the sole writer.\n",
		{ mode: 0o640 },
	);
	writeFileSync(
		configPath,
		`${JSON.stringify({
			enabled: true,
			project: "alpha",
			sourcePath,
			statePath,
			backfillDays: 365,
			cutoverDate: "2026-01-01",
			maxFileBytes: 32_000,
			maxFiles: 100,
			leaseSeconds: 60,
			reminderSeconds: 3_600,
			reviewHost: "127.0.0.1",
			reviewPort: 0,
			reviewSessionSeconds: 900,
			reviewMaxSessions: 64,
			reviewMaxBodyBytes: 4_096,
			googleOwnerEmail: "owner@example.test",
			googleDriveFolder: "folder-id",
			discordChannelId: "channel-id",
		})}\n`,
		{ mode: 0o600 },
	);

	const hostPack = pack(packageRoot);
	const corePack = pack(coreRoot);
	const packedPaths = hostPack.files.map((file) => file.path).sort();
	// The app bundle's file names carry content hashes, so its inventory is its own manifest:
	// exactly the manifest, plus every file it lists, with nothing else under dist/portal-app/.
	const appManifestPath = join(packageRoot, "dist", "portal-app", "asset-manifest.json");
	const appManifest = JSON.parse(readFileSync(appManifestPath, "utf8"));
	assert(appManifest.schema === "harnessy.portal.asset-manifest.v1", "App bundle manifest schema drifted");
	const appInventory = ["dist/portal-app/asset-manifest.json", ...Object.keys(appManifest.files).map((path) => `dist/portal-app/${path}`)].sort();
	assert(appInventory.includes("dist/portal-app/index.html"), "App bundle manifest does not list index.html");
	assert(
		JSON.stringify(packedPaths.filter((path) => path.startsWith("dist/portal-app/"))) === JSON.stringify(appInventory),
		`Packed app bundle differs from its manifest: ${JSON.stringify(packedPaths.filter((path) => path.startsWith("dist/portal-app/")))}`,
	);
	assert(
		JSON.stringify(packedPaths.filter((path) => !path.startsWith("dist/portal-app/"))) === JSON.stringify(exactHostInventory),
		`Packed local-host inventory drifted: ${JSON.stringify(packedPaths)}`,
	);
	assert(!packedPaths.some((path) => path.endsWith(".map")), "Packed local-host leaked source maps");
	const packedCli = hostPack.files.find((file) => file.path === "dist/cli.js");
	assert(packedCli?.mode === 0o755, `Packed CLI mode is ${String(packedCli?.mode)}, expected 0755`);

	const installedHostRoot = join(consumerRoot, "node_modules", "@harnessy", "local-host");
	const installedCoreRoot = join(consumerRoot, "node_modules", "@harnessy", "core");
	extract(hostPack.tarball, installedHostRoot);
	extract(corePack.tarball, installedCoreRoot);
	makePrivateDirectory(join(installedHostRoot, "dist"));
	copyRuntimePackage("effect");
	copyRuntimePackage("marked");
	run(process.execPath, [join(packageRoot, "test/support/packed-wiki.mjs"), consumerRoot], consumerRoot);
	assert(!lstatSync(installedHostRoot).isSymbolicLink(), "Extracted local host must not resolve to workspace source");
	assert(!lstatSync(installedCoreRoot).isSymbolicLink(), "Extracted Core must not resolve to workspace source");

	const manifest = JSON.parse(readFileSync(join(installedHostRoot, "package.json"), "utf8"));
	assert(manifest.private === true, "Packed local host must remain private");
	assert(manifest.bin?.["harnessy-local-host"] === "dist/cli.js", "Packed local-host bin target drifted");
	assert(manifest.bin?.["harnessy-community-publication"] === "dist/community-publication-cli.js", "Packed community bin target drifted");
	assert(
		manifest.bin?.["harnessy-community-review-open"] === "dist/community-review-open-cli.js",
		"Packed community review-open bin target drifted",
	);
	assert(
		manifest.bin?.["harnessy-meeting-full-review"] === "dist/meeting-full-review-cli.js",
		"Packed full-review bin target drifted",
	);
	assert(manifest.bin?.["harnessy-meeting-import"] === "dist/meeting-import-cli.js", "Packed import bin target drifted");
	assert(manifest.bin?.["harnessy-meeting-smoke"] === "dist/meeting-smoke-cli.js", "Packed smoke bin target drifted");
	assert(manifest.bin?.["harnessy-meeting-worker"] === "dist/meeting-worker-cli.js", "Packed worker bin target drifted");
	assert(manifest.bin?.["harnessy-meeting-review"] === "dist/meeting-review-cli.js", "Packed review bin target drifted");
	assert(manifest.bin?.["harnessy-meeting-setup"] === "dist/meeting-setup-cli.js", "Packed setup bin target drifted");
	assert(
		manifest.bin?.["harnessy-meeting-review-open"] === "dist/meeting-review-open-cli.js",
		"Packed review-open bin target drifted",
	);
	assert(
		JSON.stringify(manifest.dependencies) ===
			JSON.stringify({ "@harnessy/core": "0.0.3", "@harnessy/sdk": "0.0.3", effect: "4.1.3" }),
		"Packed local-host runtime dependencies are not the Core/SDK/Effect cohort",
	);
	assert(
		manifest.exports?.["./meeting-runtime"]?.import === "./dist/meeting-runtime.js",
		"Guarded programmatic runtime must have its own explicit export",
	);
	assert(
		manifest.exports?.["./meeting-import-runtime"]?.import === "./dist/meeting-import-runtime.js",
		"Offline import runtime must have its own explicit export",
	);
	const cliPath = join(installedHostRoot, manifest.bin["harnessy-local-host"]);
	assert((statSync(cliPath).mode & 0o111) !== 0, "Extracted CLI is not executable");
	const effectManifest = JSON.parse(readFileSync(join(consumerRoot, "node_modules", "effect", "package.json"), "utf8"));
	assert(effectManifest.version === "4.1.3", "Extracted fixture Effect cohort drifted");

	// Prepare one isolated backup from the preserved Python V1 schema, then exercise the actual packed
	// importer before the SDK or any provider composition is installed.
	assert(!existsSync(join(consumerRoot, "node_modules/@harnessy/sdk")), "Importer fixture must run without SDK installed");
	const importRoot = join(fixtureRoot, "offline-import");
	const importBackupRoot = join(importRoot, "backup");
	const importSnapshotRoot = join(importRoot, "source-snapshot");
	const importOutputRoot = join(importRoot, "output");
	const attestedV1SourceRoot = join(importRoot, "attested-v1-source");
	const attestedV1StatePath = join(importRoot, "attested-v1-state");
	for (const path of [importRoot, importBackupRoot, importSnapshotRoot, importOutputRoot]) {
		makePrivateDirectory(path);
	}
	const relativeNotePath = join("team", "meeting.md");
	makePrivateDirectory(join(importSnapshotRoot, "team"));
	const snapshotNotePath = join(importSnapshotRoot, relativeNotePath);
	const attestedNotePath = join(attestedV1SourceRoot, relativeNotePath);
	const importMarkdown =
		"# Import Fixture\n\n## Metadata\n- Project: alpha\n- Date: 2026-09-04\n- Fingerprint: packed-import\n\n## Executive Summary\nPrepare this offline snapshot only.\n\n## Meeting Purpose\nVerify the packed importer.\n";
	writeFileSync(snapshotNotePath, importMarkdown, { mode: 0o600 });
	const importSourceHash = createHash("sha256").update(importMarkdown).digest("hex");
	const importItemId = createHash("sha256").update("alpha:packed-import").digest("hex").slice(0, 24);
	const importBackupPath = join(importBackupRoot, "queue.sqlite3");
	const preservedV1StorePath = join(
		repoRoot,
		"packages/capability-harnessy-v1-full/resources/source/jarvis-cli/src/jarvis/meetings/publication/store.py",
	);
	const preservedV1Schema = /\n_SCHEMA = """\n([\s\S]*?)\n"""/u.exec(
		readFileSync(preservedV1StorePath, "utf8"),
	)?.[1];
	assert(preservedV1Schema !== undefined, "Preserved Python V1 schema is missing");
	const v1Database = new DatabaseSync(importBackupPath, { allowExtension: false });
	try {
		v1Database.exec(preservedV1Schema);
		v1Database
			.prepare(`INSERT INTO publication_items
			(item_id,note_path,title,meeting_date,project,source_hash,approved_hash,
			discord_summary_override,status,google_doc_id,google_doc_url,discord_channel_id,
			discord_message_id,error_stage,error_message,attempts,next_attempt_at,last_notified_at,
			lease_until,created_at,updated_at,approved_at,published_at,rejected_at)
			VALUES (${Array.from({ length: 24 }, () => "?").join(",")})`)
			.run(
				importItemId,
				attestedNotePath,
				"PRIVATE IMPORT TITLE",
				"2026-09-04",
				"alpha",
				importSourceHash,
				null,
				null,
				"pending_review",
				null,
				null,
				null,
				null,
				null,
				null,
				0,
				null,
				null,
				null,
				"2026-09-05T12:00:00+00:00",
				"2026-09-05T12:00:00+00:00",
				null,
				null,
				null,
			);
	} finally {
		v1Database.close();
	}
	if (process.platform !== "win32") chmodSync(importBackupPath, 0o400);
	const importInputsBefore = JSON.stringify([treeSnapshot(importBackupRoot), treeSnapshot(importSnapshotRoot)]);
	const importCliPath = join(installedHostRoot, manifest.bin["harnessy-meeting-import"]);
	assert((statSync(importCliPath).mode & 0o777) === 0o755, "Packed import CLI is not executable");
	const imported = parseSingleJson(
		run(
			process.execPath,
			[
				importCliPath,
				"--backup",
				importBackupPath,
				"--backup-sha256",
				sha256(importBackupPath),
				"--source-snapshot",
				importSnapshotRoot,
				"--v1-source",
				attestedV1SourceRoot,
				"--project",
				"alpha",
				"--v1-state",
				attestedV1StatePath,
				"--output-directory",
				importOutputRoot,
			],
			consumerRoot,
		),
		"offline-import",
	);
	assert(
		JSON.stringify(Object.keys(imported).sort()) ===
			JSON.stringify(["items", "kind", "operationalEvidence", "sha256"]),
		"Packed importer returned an expanded result",
	);
	assert(
		imported.kind === "harnessy.meeting-publication.import-prepared" &&
			imported.items === 1 &&
			imported.operationalEvidence === false,
		"Packed importer did not prepare exactly one inert item",
	);
	const importedCandidatePath = join(importOutputRoot, "meeting-publication.sqlite3");
	assert(
		JSON.stringify(readdirSync(importOutputRoot)) === JSON.stringify(["meeting-publication.sqlite3"]),
		"Packed importer created more than its single inert candidate",
	);
	assert(sha256(importedCandidatePath) === imported.sha256, "Packed importer returned the wrong candidate digest");
	assert((statSync(importedCandidatePath).mode & 0o777) === 0o600, "Prepared candidate is not private");
	const importedDatabase = new DatabaseSync(importedCandidatePath, { readOnly: true });
	try {
		const item = importedDatabase
			.prepare("SELECT item_id,note_path,project,source_hash,status FROM publication_items")
			.get();
		assert(
			item?.item_id === importItemId &&
				item.note_path === attestedNotePath &&
				item.project === "alpha" &&
				item.source_hash === importSourceHash &&
				item.status === "pending_review",
			"Packed importer did not preserve the exact V1 item/revision projection",
		);
	} finally {
		importedDatabase.close();
	}
	assert(
		!readFileSync(importedCandidatePath).toString("latin1").includes("PRIVATE IMPORT TITLE"),
		"Packed importer retained private V1 title bytes",
	);
	assert(
		JSON.stringify([treeSnapshot(importBackupRoot), treeSnapshot(importSnapshotRoot)]) === importInputsBefore,
		"Packed importer changed its offline backup or source snapshot",
	);
	assert(!existsSync(attestedV1SourceRoot), "Packed importer opened or created the attested original source root");
	assert(!existsSync(attestedV1StatePath), "Packed importer opened or created the attested V1 state root");

	const nowArgs = ["--config", configPath, "--now-ms", "1788523200000", "--since-days", "365"];
	if (process.platform !== "win32") {
		withTemporaryMode(configPath, 0o644, () =>
			assertRejectedInput(
				run(process.execPath, [cliPath, "status", ...nowArgs], consumerRoot, 1),
				"group-readable-config",
			),
		);

		withTemporaryMode(sourcePath, 0o770, () =>
			assertRejectedInput(
				run(process.execPath, [cliPath, "scan-dry", ...nowArgs], consumerRoot, 1),
				"group-writable-source",
			),
		);

		withTemporaryMode(cliPath, 0o775, () =>
			assertRejectedInput(
				run(
					process.execPath,
					[
						cliPath,
						"export",
						...nowArgs,
						"--host-executable",
						cliPath,
						"--future-activation-receipt",
						futureActivationReceiptPath,
						"--working-directory",
						protectedRoot,
					],
					consumerRoot,
					1,
				),
				"group-writable-host-artifact",
			),
		);
	}
	assert((statSync(configPath).mode & 0o777) === 0o600, "Config mode was not restored after negative checks");
	assert((statSync(sourcePath).mode & 0o777) === 0o700, "Source mode was not restored after negative checks");
	assert((statSync(cliPath).mode & 0o777) === 0o755, "Host mode was not restored after negative checks");
	assert(!existsSync(statePath), "Rejected inputs created the state directory");
	assert(!existsSync(futureActivationReceiptPath), "Rejected inputs created the future activation receipt");

	const before = treeSnapshot(protectedRoot);
	const status = parseSingleJson(run(process.execPath, [cliPath, "status", ...nowArgs], consumerRoot), "status");
	assert(status.activated === false && status.writeAllowed === false, "Built status did not fail closed");
	const inspection = parseSingleJson(
		run(process.execPath, [cliPath, "inspect", ...nowArgs], consumerRoot),
		"inspect",
	);
	assert(inspection.activated === false && inspection.validation.ready === false, "Built inspect did not fail closed");
	const scan = parseSingleJson(run(process.execPath, [cliPath, "scan-dry", ...nowArgs], consumerRoot), "scan-dry");
	assert(scan.dryRun === true && scan.created === 0 && scan.changed === 0, "Built scan-dry reported mutation");
	const preflight = parseSingleJson(
		run(process.execPath, [cliPath, "offline-preflight", ...nowArgs], consumerRoot),
		"offline-preflight",
	);
	assert(preflight.ready === false, "Built offline-preflight did not preserve V1 ownership");
	const exported = run(
		process.execPath,
		[
			cliPath,
			"export",
			...nowArgs,
			"--host-executable",
			cliPath,
			"--future-activation-receipt",
			futureActivationReceiptPath,
			"--working-directory",
			protectedRoot,
		],
		consumerRoot,
	);
	const envelope = parseSingleJson(exported, "export");
	assert(envelope.receipt.activated === false, "Built export emitted an active receipt");
	assert(envelope.receipt.binding.configPath === configPath, "Receipt config binding drifted");
	assert(envelope.receipt.binding.hostExecutablePath === cliPath, "Receipt executable binding drifted");
	assert(JSON.stringify(treeSnapshot(protectedRoot)) === JSON.stringify(before), "Read-only commands changed inputs");
	assert(!existsSync(statePath), "Read-only commands created the state directory");
	assert(!existsSync(futureActivationReceiptPath), "Export created the future activation receipt");

	const receiptPath = join(fixtureRoot, "planning-receipt.json");
	writeFileSync(receiptPath, exported.stdout, { mode: 0o600 });
	const verification = parseSingleJson(
		run(process.execPath, [cliPath, "verify", "--receipt", receiptPath], consumerRoot),
		"verify",
	);
	assert(verification.valid === true && verification.activated === false, "Built verify did not fail closed");
	if (process.platform !== "win32") {
		withTemporaryMode(receiptPath, 0o644, () =>
			assertRejectedInput(
				run(process.execPath, [cliPath, "verify", "--receipt", receiptPath], consumerRoot, 1),
				"group-readable-receipt",
			),
		);
		const restoredVerification = parseSingleJson(
			run(process.execPath, [cliPath, "verify", "--receipt", receiptPath], consumerRoot),
			"restored-receipt",
		);
		assert(
			restoredVerification.receiptSha256 === verification.receiptSha256,
			"Receipt verification changed after its private mode was restored",
		);
	}

	for (const verb of ["activate", "install", "enable", "start", "run", "worker", "serve", "review-serve", "publish"]) {
		const rejected = run(process.execPath, [cliPath, verb], consumerRoot, 1);
		assert(rejected.stdout === "", `${verb} wrote stdout`);
		const error = parseSingleJson({ ...rejected, stdout: rejected.stderr, stderr: "" }, verb);
		assert(error.code === "invalid_command", `${verb} was not rejected as an unknown command`);
	}

	// The state-only consumer also runs with no SDK or provider installation.
	const reviewCliPath = join(installedHostRoot, manifest.bin["harnessy-meeting-review"]);
	assert((statSync(reviewCliPath).mode & 0o777) === 0o755, "Packed review CLI is not executable");
	for (const args of [[], ["--receipt", "must-not-leak"], ["--authorization", "relative"]]) {
		const rejected = run(process.execPath, [reviewCliPath, ...args], consumerRoot, 1);
		assert(rejected.stdout === "" && rejected.stderr === '{"error":"meeting_review_failed","code":"invalid_arguments"}\n',
			"Review argv rejection was not content-free");
	}
	const reviewed = parseSingleJson(run(process.execPath, [
		join(packageRoot, "test/support/packed-meeting-review.mjs"),
		consumerRoot, join(fixtureRoot, "review-fixture-inputs"),
	], consumerRoot), "runtime-authorized-review");
	assert(reviewed.approved === true && reviewed.sourceUnchanged === true && reviewed.v1Unchanged === true && reviewed.sdkInstalled === false,
		"Packed state-only review did not preserve its boundary");
	assert(reviewed.cliSignal === "SIGTERM" && reviewed.exitCode === 143,
		"Packed review CLI did not verify signal cleanup");
	assert(JSON.stringify(treeSnapshot(protectedRoot)) === JSON.stringify(before), "Review changed planning inputs");

	// All planning and review commands above ran without the SDK installed. Loading the
	// operational export is explicit and still must reject absent authorization.
	const sdkPack = pack(sdkRoot);
	extract(sdkPack.tarball, join(consumerRoot, "node_modules", "@harnessy", "sdk"));
	copyRuntimePackage("@libsql/client");
	copyRuntimePackage("drizzle-orm");
	const communityCliPath = join(installedHostRoot, manifest.bin["harnessy-community-publication"]);
	assert((statSync(communityCliPath).mode & 0o777) === 0o755, "Packed community CLI is not executable");
	for (const args of [[], ["--token", "must-not-leak"], ["--authorization", "relative.json"], ["--approve", "true"]]) {
		const rejected = run(process.execPath, [communityCliPath, ...args], consumerRoot, 1);
		assert(rejected.stdout === "" && rejected.stderr === '{"error":"community_publication_failed","code":"invalid_arguments"}\n', `Community argv rejection was not content-free: ${JSON.stringify({ args, stdout: rejected.stdout, stderr: rejected.stderr })}`);
	}
	const setupCliPath = join(installedHostRoot, manifest.bin["harnessy-meeting-setup"]);
	assert((statSync(setupCliPath).mode & 0o777) === 0o755, "Packed setup CLI is not executable");
	for (const args of [[], ["--token", "must-not-leak"], ["--input", "relative.json"], ["--resume-google"], ["--resume-google", "--input", "relative.json"], ["--resume-google", "--token", "must-not-leak"]]) {
		const result = run(process.execPath, [setupCliPath, ...args], consumerRoot, 1);
		assert(result.stdout === "", "Rejected setup input wrote stdout");
		assert(result.stderr === '{"error":"meeting_setup_failed","next":"Inspect preserved setup state before retrying; no activation occurred."}\n', "Setup input rejection was not content-free");
	}
	const smokeCliPath = join(installedHostRoot, manifest.bin["harnessy-meeting-smoke"]);
	assert((statSync(smokeCliPath).mode & 0o777) === 0o755, "Packed smoke CLI is not executable");
	const workerCliPath = join(installedHostRoot, manifest.bin["harnessy-meeting-worker"]);
	assert((statSync(workerCliPath).mode & 0o777) === 0o755, "Packed worker CLI is not executable");
	const fullReviewCliPath = join(installedHostRoot, manifest.bin["harnessy-meeting-full-review"]);
	const reviewOpenCliPath = join(installedHostRoot, manifest.bin["harnessy-meeting-review-open"]);
	assert((statSync(fullReviewCliPath).mode & 0o777) === 0o755, "Packed full-review CLI is not executable");
	assert((statSync(reviewOpenCliPath).mode & 0o777) === 0o755, "Packed review-open CLI is not executable");
	const reviewOpenRejected = run(process.execPath, [reviewOpenCliPath], consumerRoot, 1);
	assert(reviewOpenRejected.stdout === "" && reviewOpenRejected.stderr === '{"error":"meeting_review_open_failed"}\n', "Review-open argv rejection was not content-free");
	const communityReviewOpenCliPath = join(installedHostRoot, manifest.bin["harnessy-community-review-open"]);
	assert((statSync(communityReviewOpenCliPath).mode & 0o777) === 0o755, "Packed community review-open CLI is not executable");
	const communityReviewOpenRejected = run(process.execPath, [communityReviewOpenCliPath], consumerRoot, 1);
	assert(
		communityReviewOpenRejected.stdout === "" &&
			communityReviewOpenRejected.stderr === '{"error":"community_review_open_failed"}\n',
		"Community review-open argv rejection was not content-free",
	);
	const smokeArgs = ["--authorization", join(protectedRoot, "missing-auth.json"), "--trusted-keyring", join(protectedRoot, "missing-trust.json"), "--trusted-keyring-device", "0", "--trusted-keyring-inode", "0", "--trusted-keyring-sha256", "0".repeat(64)];
	for (const args of [[], ["--receipt", "must-not-leak"], smokeArgs.slice(0, -2), [...smokeArgs, "--activate", "true"], [...smokeArgs.slice(0, 9), "must-not-leak"], ["--authorization", ...smokeArgs.slice(1, 2), "--authorization", ...smokeArgs.slice(3)]]) {
		const result = run(process.execPath, [smokeCliPath, ...args], consumerRoot, 1);
		assert(result.stdout === "", "Rejected smoke arguments wrote stdout");
		assert(result.stderr === '{"error":"meeting_smoke_failed","code":"invalid_arguments"}\n', "Smoke argv rejection was not content-free");
	}
	for (const args of [[], ["--receipt", "must-not-leak"], smokeArgs.slice(0, -2), [...smokeArgs, "--activate", "true"], [...smokeArgs.slice(0, 9), "must-not-leak"]]) {
		const result = run(process.execPath, [workerCliPath, ...args], consumerRoot, 1);
		assert(result.stdout === "", "Rejected worker arguments wrote stdout");
		assert(result.stderr === '{"error":"meeting_worker_failed","code":"invalid_arguments"}\n', "Worker argv rejection was not content-free");
	}
	for (const args of [[], ["--receipt", "must-not-leak"], smokeArgs.slice(0, -2), [...smokeArgs, "--activate", "true"], [...smokeArgs.slice(0, 9), "must-not-leak"], ["--notify-on-stop"], ["--notify-on-stop", "--notify-on-stop", ...smokeArgs], [...smokeArgs, "--notify-on-stop"]]) {
		const result = run(process.execPath, [fullReviewCliPath, ...args], consumerRoot, 1);
		assert(result.stdout === "", "Rejected full-review arguments wrote stdout");
		assert(
			result.stderr === '{"error":"meeting_full_review_failed","code":"invalid_arguments"}\n',
			"Full-review argv rejection was not content-free",
		);
	}
	const runtimeProbe = join(consumerRoot, "runtime-probe.mjs");
	writeFileSync(runtimeProbe, `
import { Effect } from "effect";
import { runLocalHostMeetingSmoke } from "@harnessy/local-host/meeting-runtime";
const result = await Effect.runPromise(Effect.result(runLocalHostMeetingSmoke({
  authorizationPath: ${JSON.stringify(join(protectedRoot, "missing-authorization.json"))},
  trustedKeyring: { path: ${JSON.stringify(join(protectedRoot, "missing-trust.json"))}, device: "0", inode: "0", sha256: "0".repeat(64) }
})));
if (result._tag !== "Failure") throw new Error("Missing authorization did not fail closed");
console.log(JSON.stringify({ denied: true }));
`, { mode: 0o600 });
	const denied = parseSingleJson(run(process.execPath, [runtimeProbe], consumerRoot), "runtime-missing-authorization");
	assert(denied.denied === true, "Packed runtime did not reject absent authorization");
	assert(JSON.stringify(treeSnapshot(protectedRoot)) === JSON.stringify(before), "Denied runtime changed inputs");
	const operationalRoot = installedModules === undefined ? consumerRoot
		: stageLocalServiceRuntime(installedModules, join(fixtureRoot, "service")).root;
	if (installedModules !== undefined) {
		// Verify every staged byte against the actual combined release installation.
		for (const [path, metadata] of treeSnapshot(join(operationalRoot, "node_modules"))) {
			if (!metadata.startsWith("file:")) continue;
			assert(sha256(join(installedModules, path)) === sha256(join(operationalRoot, "node_modules", path)),
				`Staged service package bytes differ from the combined installation: ${path}`);
		}
	}
	const serviceBefore = treeSnapshot(join(operationalRoot, "node_modules"));
	const positive = parseSingleJson(
		run(process.execPath, [
			join(packageRoot, "test", "support", "packed-meeting-runtime-smoke.mjs"),
			operationalRoot,
			join(fixtureRoot, "authorized-fixture-inputs"),
		], operationalRoot),
		"runtime-authorized-loopback",
	);
	assert(positive.published === true && positive.providerRequests > 0, "Packed runtime did not publish through loopback providers");
	assert(
		positive.community?.published === true && positive.community.installedCommand === true &&
			positive.community.combinedMeetingOwner === true &&
			positive.community.combinedRevocation === true &&
			positive.community.combinedDrain === true &&
			positive.community.servicePreparation === true && positive.community.serviceEnrollment === true &&
			positive.community.serviceRevocation === true &&
			positive.community.replayRejected === true && positive.community.receiptsPreserved === true &&
			positive.community.providerRequests > 0,
		"Packed community command did not preserve exact authority, receipts and single-use publication",
	);
	assert(
		positive.reconnect?.installedSdk === true && positive.reconnect.freshSetup === true && positive.reconnect.googleSetupContinuation === true && positive.reconnect.googleSetupCliContinuation === true && positive.reconnect.nativeConsent === true &&
			positive.reconnect.revokedBeforeCommit === true && positive.reconnect.exactConnection === true &&
			positive.reconnect.wrongIdentityRejected === true && positive.reconnect.replayRejected === true &&
			positive.reconnect.reopened === true && positive.reconnect.publicationWrites === 0,
		"Packed SDK native reconnect did not preserve its authority and ownership boundaries",
	);
	assert(
		positive.worker?.published === 1 &&
			positive.worker.remainingAfterFirst === 1 &&
			positive.worker.failed === 1 &&
			positive.worker.retryCheckpoint === true &&
			positive.worker.notificationReviewOpen === true &&
			positive.worker.uncertainDeliveryStopped === true &&
			positive.worker.freshOwnerStopped === true &&
			positive.worker.providerRequests > 0,
		"Packed worker did not preserve its signed batch, safe retry and uncertainty stop",
	);
	assert(
		positive.fullReview?.edited === true &&
			positive.fullReview.approved === 2 &&
			positive.fullReview.published === 2 &&
			positive.fullReview.purposeBound === true &&
			positive.fullReview.boundedDispatches === 2 &&
			positive.fullReview.providerRequests > 0 &&
			positive.fullReview.leaseReleased === true &&
			positive.fullReview.serviceCleanRestarts === 2 &&
			positive.fullReview.serviceRevocationRejected === true &&
			positive.fullReview.installedOwnerEnrollment === true &&
			positive.fullReview.serviceReceiptsPreserved === true,
		"Packed full review did not edit, approve, and dispatch through its installed session",
	);
	assert(JSON.stringify(treeSnapshot(protectedRoot)) === JSON.stringify(before), "Smoke runtime changed planning inputs");
	assert(JSON.stringify(treeSnapshot(join(operationalRoot, "node_modules"))) === JSON.stringify(serviceBefore),
		"Operational fixture changed its delivered service artifact");

	console.log(
		`Harnessy local-host packed fixture passed (${packedPaths.length} files; six read-only commands; offline import; isolated review; guarded loopback publication, bounded worker, and full review dispatch; service layout: ${installedModules === undefined ? "fixture" : "combined release"}).`,
	);
	completed = true;
} finally {
	if (process.platform !== "win32" && existsSync(fixtureRoot)) chmodSync(fixtureRoot, 0o700);
	// A failed OS-owned fixture may still need its executable for safe cleanup.
	if (completed || process.env.HARNESSY_TEST_LAUNCHD !== "1") rmSync(fixtureRoot, { recursive: true, force: true });
	else console.error(`Preserved isolated launchd fixture for inspection: ${fixtureRoot}`);
}
