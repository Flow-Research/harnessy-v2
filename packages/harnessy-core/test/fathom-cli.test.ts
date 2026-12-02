import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const suppliedCli = process.env.HARNESSY_FATHOM_TEST_CLI;
if (suppliedCli !== undefined && (!isAbsolute(suppliedCli) || !statSync(suppliedCli).isFile()))
	throw new Error("HARNESSY_FATHOM_TEST_CLI must be an existing absolute CLI file");
const cliEntry = suppliedCli === undefined ? join(packageRoot, "src", "cli.ts") : realpathSync(suppliedCli);

// Execute the actual command, real Effect services, file store and native fetch.
// The only transport seam rewrites the fixed production origin to our local server.
const run = async (
	failed: boolean,
	json: boolean,
	hostFailure = false,
	selection = "[personal, flowresearch]",
	accounts: readonly string[] = [],
	extra: { readonly args?: readonly string[]; readonly items?: ReadonlyArray<unknown> } = {},
) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "harnessy-fathom-cli-")));
	const source = join(root, "source");
	mkdirSync(join(root, ".jarvis"), { recursive: true });
	mkdirSync(source);
	writeFileSync(
		join(root, ".jarvis", "config.yaml"),
		`fathom:\n${selection ? `  poll_accounts: ${selection}\n` : ""}  accounts:\n    personal:\n      api_key_env_var: SYNTHETIC_PERSONAL\n    flowresearch:\n      api_key_env_var: SYNTHETIC_FLOW\n    excluded:\n      api_key_env_var: MUST_NOT_READ\nmeeting_publication:\n  source_path: ${source}\n`,
	);
	if (hostFailure) {
		mkdirSync(join(source, "meeting-inbox", "fathom", "personal", "pending"), { recursive: true });
		writeFileSync(join(source, "meeting-inbox", "fathom", "personal", "pending", "malformed.json"), "null");
		// A regular file cannot serve as the canonical note directory.
		writeFileSync(join(source, String(new Date().getUTCFullYear())), "PRIVATE_HOST_ERROR_SENTINEL");
	}
	let requests = 0;
	const server = createServer((request, response) => {
		requests++;
		if (failed && request.headers["x-api-key"] === "synthetic-personal")
			response.writeHead(503).end("PRIVATE_BODY_SENTINEL");
		else
			response.end(
				JSON.stringify({
					items: extra.items ?? (hostFailure ? [{ recording_id: 42, created_at: new Date().toISOString() }] : []),
					limit: 20,
					next_cursor: "",
				}),
			);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("missing server address");
	const origin = `http://127.0.0.1:${address.port}`;
	const code = `
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== "https://api.fathom.ai") throw new Error("unexpected fixture destination");
  return nativeFetch(${JSON.stringify(origin)} + url.pathname + url.search, init);
};`;
	try {
		const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
			const child = spawn(
				process.execPath,
				[
					"--experimental-strip-types",
					"--import",
					`data:text/javascript,${encodeURIComponent(code)}`,
					cliEntry,
					"jarvis",
					"meeting",
					"fathom",
					"poll",
					"--target",
					root,
					"--source-root",
					source,
					...accounts.flatMap((account) => ["--account", account]),
					...(json ? ["--json"] : []),
					...(extra.args ?? []),
				],
				{
					cwd: packageRoot,
					env: {
						// Never reach the OS keychain from a test child.
						PI_AUTH_ENCRYPTION: "off",
						HSY_AUTH_ENCRYPTION: "off",
						HOME: root,
						NODE_NO_WARNINGS: "1",
						SYNTHETIC_PERSONAL: "synthetic-personal",
						SYNTHETIC_FLOW: "synthetic-flow",
					},
					stdio: ["ignore", "pipe", "pipe"],
					timeout: 15000,
				},
			);
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (chunk: Buffer) => {
				stdout += chunk.toString();
			});
			child.stderr.on("data", (chunk: Buffer) => {
				stderr += chunk.toString();
			});
			child.once("error", reject);
			child.once("exit", (code, signal) =>
				signal ? reject(new Error(`child interrupted: ${signal}`)) : resolve({ code, stdout, stderr }),
			);
		});
		const files = readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
			.sort();
		return { ...result, requests, files };
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(root, { recursive: true, force: true });
	}
};

describe("actual Fathom CLI aggregate exit status", () => {
	it("uses explicit scheduler accounts when legacy configuration has no poll selection", async () => {
		const result = await run(false, true, false, "", ["personal", "flowresearch"]);
		expect(result.code, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, accounts: ["personal", "flowresearch"] });
		expect(result.requests).toBe(2);
	});
	it.each(["", "[]", "[unknown]", "['../personal']"])(
		"rejects invalid account selection before provider traffic: %s",
		async (selection) => {
			const result = await run(false, true, false, selection);
			expect(result.code).toBe(1);
			expect(result.requests).toBe(0);
			expect(result.stdout + result.stderr).not.toContain("synthetic-personal");
		},
	);
	it("keeps all-success JSON and exit zero", async () => {
		const result = await run(false, true);
		expect(result.code, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toMatchObject({ ok: true });
		expect(result.requests).toBe(2);
	});
	it.each([true, false])("reports mixed account failure and exits nonzero (json=%s)", async (json) => {
		const result = await run(true, json);
		expect(result.code).toBe(1);
		expect(result.requests).toBe(2);
		if (json) {
			const receipt = JSON.parse(result.stdout);
			expect(receipt.ok).toBe(false);
			expect(receipt.results[0].failure.code).toBe("provider");
			expect(receipt.results[1].failure).toBeNull();
		} else expect(result.stdout).toContain("failed (provider)");
		expect(result.stdout + result.stderr).not.toContain("PRIVATE_BODY_SENTINEL");
		expect(result.stdout + result.stderr).not.toContain("synthetic-personal");
	});
	it("prints the follow-ups of a new note in a dry run and writes no file", async () => {
		// Invented people and commitments.
		const recorded = new Date(Date.now() - 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/u, "Z");
		const link = (text: string) => `[${text}](https://fathom.video/share/example-77?tab=summary&timestamp=9.0)`;
		const items = [
			{
				recording_id: 77,
				meeting_title: "Garden shed plan",
				recording_start_time: recorded,
				created_at: recorded,
				share_url: "https://fathom.video/share/example-77",
				default_summary: {
					markdown_formatted: [
						"## Next Steps",
						"",
						`  - ${link("**Tunde:**")}`,
						`      - ${link("Measure the shed floor; send the numbers by tomorrow.")}`,
						`  - ${link("**Kemi:**")}`,
						`      - ${link("Buy the roof panels.")}`,
					].join("\n"),
				},
			},
		];
		const dry = await run(false, false, false, "[personal]", [], {
			args: ["--dry-run", "--owner-names", "Tunde Bello"],
			items,
		});
		expect(dry.code, dry.stderr).toBe(0);
		const lines = dry.stdout.trim().split("\n");
		expect(lines[0]).toBe("Fathom V2 poll (dry run, nothing written): personal");
		expect(lines[1]).toBe("personal: fetched 1, new 1, duplicates 0");
		expect(lines[2]).toBe("notes: would import 1");
		expect(lines[3]).toMatch(
			/^note \d{4}-\d{2}-\d{2} Garden shed plan: 2 to create, 0 stored already, 0 same as an action item$/u,
		);
		expect(lines[4]).toMatch(
			/^ {2}\+ summary \| owner Tunde \| todo \| due \d{4}-\d{2}-\d{2} unconfirmed \| dueText "by tomorrow" \| Measure the shed floor; send the numbers by tomorrow\.$/u,
		);
		expect(lines[5]).toBe("  + summary | owner Kemi | waiting | due none | dueText none | Buy the roof panels.");
		expect(lines).toHaveLength(6);
		expect(dry.files).toEqual([".jarvis/config.yaml"]);
		// The same pass without --dry-run writes the envelope, the checkpoint, the note and the tasks.
		const real = await run(false, false, false, "[personal]", [], { args: ["--owner-names", "Tunde Bello"], items });
		expect(real.code, real.stderr).toBe(0);
		expect(real.stdout).toContain("follow-ups: created 2, existing 0, queued 0");
		expect(real.files.filter((file) => file.endsWith("-garden-shed-plan-77.md"))).toHaveLength(1);
		expect(real.files).toContain(".harnessy/portal/tasks.json");
		expect(real.files.length).toBeGreaterThan(3);
	});
	it("sanitizes a thrown note-import host failure and exits nonzero", async () => {
		const result = await run(false, true, true);
		expect(result.code).toBe(1);
		expect(result.stdout + result.stderr).toContain("Fathom poll host operation failed");
		expect(result.stdout + result.stderr).not.toContain("PRIVATE_HOST_ERROR_SENTINEL");
	});
});
