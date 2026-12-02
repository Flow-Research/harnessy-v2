import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = join(dirname(fileURLToPath(import.meta.url)), "ci-retry.sh");

// The fake command counts its runs in a file and fails until the given run number.
const retry = (t, { succeedOn, exitCode = 7, env = {} }) => {
	const directory = mkdtempSync(join(tmpdir(), "ci-retry-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const counter = join(directory, "runs");
	writeFileSync(counter, "");
	const command = `printf x >> "$1"; [ "$(wc -c < "$1")" -ge "$2" ] || exit "$3"`;
	const result = spawnSync("bash", [script, "bash", "-c", command, "fake", counter, String(succeedOn), String(exitCode)], {
		encoding: "utf8",
		env: { ...process.env, CI_RETRY_DELAY_SECONDS: "0", ...env },
	});
	return { status: result.status, stderr: result.stderr, runs: readFileSync(counter, "utf8").length };
};

test("a command that succeeds runs once", (t) => {
	const result = retry(t, { succeedOn: 1 });
	assert.deepEqual([result.status, result.runs, result.stderr], [0, 1, ""]);
});

test("a command that fails twice succeeds on the third attempt", (t) => {
	const result = retry(t, { succeedOn: 3 });
	assert.deepEqual([result.status, result.runs], [0, 3]);
	assert.match(result.stderr, /attempt 2 of 3 failed with exit code 7; retrying/);
});

test("a command that always fails stops after three attempts with its own exit code", (t) => {
	const result = retry(t, { succeedOn: 99, exitCode: 42 });
	assert.deepEqual([result.status, result.runs], [42, 3]);
	assert.match(result.stderr, /attempt 3 of 3 failed with exit code 42/);
});

test("the attempt limit is configurable and invalid limits are rejected before the command runs", (t) => {
	assert.deepEqual(retry(t, { succeedOn: 99, env: { CI_RETRY_ATTEMPTS: "1" } }).runs, 1);
	for (const env of [{ CI_RETRY_ATTEMPTS: "0" }, { CI_RETRY_ATTEMPTS: "many" }, { CI_RETRY_DELAY_SECONDS: "-1" }]) {
		const result = retry(t, { succeedOn: 1, env });
		assert.deepEqual([result.status, result.runs], [2, 0]);
	}
});

test("a missing command is a usage error", () => {
	assert.equal(spawnSync("bash", [script], { encoding: "utf8" }).status, 2);
});
