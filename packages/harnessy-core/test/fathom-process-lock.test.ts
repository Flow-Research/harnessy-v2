import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { updateMeetingCaptureState } from "../src/jarvis/fathom/capture-state.ts";
import { FathomFileStore, fathomAccountKey } from "../src/jarvis/fathom/file-store.ts";
import { tryKernelLock } from "../src/jarvis/fathom/process-lock.ts";
import { TasksState } from "../src/jarvis/tasks/store.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const scratch = () => {
	const root = mkdtempSync(join(tmpdir(), "harnessy-kernel-lock-"));
	roots.push(root);
	return root;
};
const lockModule = pathToFileURL(join(import.meta.dirname, "..", "src", "jarvis", "fathom", "process-lock.ts")).href;
const childArgs = (code: string) => [
	"--experimental-strip-types",
	"--no-warnings",
	"--input-type=module",
	"-e",
	`import { tryKernelLock } from ${JSON.stringify(lockModule)};\n${code}`,
];

/** A child takes the lock and then dies the given way without releasing it. */
const dieHolding = (lockPath: string, how: "exit" | "SIGKILL") => {
	const result = spawnSync(
		process.execPath,
		childArgs(
			`const release = tryKernelLock(${JSON.stringify(lockPath)});
if (release === null) process.exit(3);
${how === "exit" ? "process.exit(0);" : 'process.kill(process.pid, "SIGKILL");'}`,
		),
		{ encoding: "utf8", timeout: 20_000 },
	);
	if (how === "exit") expect(result.status, result.stderr).toBe(0);
	else expect(result.signal, result.stderr).toBe("SIGKILL");
};

const storeModule = pathToFileURL(join(import.meta.dirname, "..", "src", "jarvis", "tasks", "store.ts")).href;
/** Ask a separate process whether it can take the lock now: "held" or "busy". */
const otherProcess = (code: string): string =>
	spawnSync(process.execPath, childArgs(code), { encoding: "utf8", timeout: 20_000 }).stdout.trim();
const otherKernelLock = (lockPath: string) =>
	otherProcess(`const release = tryKernelLock(${JSON.stringify(lockPath)});
process.stdout.write(release === null ? "busy" : "held");`);
const otherTaskLock = (tasksFile: string) =>
	otherProcess(`const { TasksState } = await import(${JSON.stringify(storeModule)});
try { new TasksState(${JSON.stringify(tasksFile)}, undefined, 0).runExclusive(() => undefined); process.stdout.write("held"); }
catch (error) { process.stdout.write(String(error?.code ?? error)); }`);

describe("kernel lock", () => {
	it("keeps a held lock from another process after a second call in the holder's process (R4 finding 1)", () => {
		const lock = join(scratch(), "poll.lock.sqlite");
		const release = tryKernelLock(lock);
		expect(release).not.toBeNull();
		expect(otherKernelLock(lock)).toBe("busy");
		// A second call in the same process is refused, and must not drop A's kernel lock.
		expect(tryKernelLock(lock)).toBeNull();
		expect(otherKernelLock(lock)).toBe("busy");
		release!();
		expect(otherKernelLock(lock)).toBe("held");
	});

	it("keeps the task store lock from another process after a second store call in the holder's process (R4 finding 1)", () => {
		const tasksFile = join(scratch(), "tasks.json");
		const holder = new TasksState(tasksFile, undefined, 0);
		holder.runExclusive(() => {
			expect(otherTaskLock(tasksFile)).toBe("tasks_busy");
			expect(() => new TasksState(tasksFile, undefined, 0).runExclusive(() => undefined)).toThrow("tasks_busy");
			expect(otherTaskLock(tasksFile)).toBe("tasks_busy");
		});
		expect(otherTaskLock(tasksFile)).toBe("held");
	});

	it("refuses a second holder in the same process however long the first holds it", () => {
		const lock = join(scratch(), "poll.lock.sqlite");
		const release = tryKernelLock(lock);
		expect(release).not.toBeNull();
		expect(tryKernelLock(lock)).toBeNull();
		release!();
		const again = tryKernelLock(lock);
		expect(again).not.toBeNull();
		again!();
	});

	it("is free at once after the holder exits or is killed, with no cleanup", () => {
		const lock = join(scratch(), "poll.lock.sqlite");
		for (const how of ["exit", "SIGKILL"] as const) {
			dieHolding(lock, how);
			const release = tryKernelLock(lock);
			expect(release, how).not.toBeNull();
			release!();
		}
	});

	it("keeps the lock while a live child holds it, and gives it up when the child is stopped", async () => {
		const lock = join(scratch(), "poll.lock.sqlite");
		const child = spawn(
			process.execPath,
			childArgs(`const release = tryKernelLock(${JSON.stringify(lock)});
// Keep the handle reachable: a collected handle closes and frees the lock.
globalThis.heldLock = release;
process.stdout.write(release === null ? "busy\\n" : "held\\n");
setInterval(() => {}, 1000);`),
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		const first = await new Promise<string>((resolve) =>
			child.stdout.once("data", (chunk: Buffer) => resolve(String(chunk))),
		);
		expect(first.trim()).toBe("held");
		expect(tryKernelLock(lock)).toBeNull();
		// As launchd does on a restart: stop the owning process, then start a new one.
		child.kill("SIGTERM");
		await new Promise((resolve) => child.once("exit", resolve));
		const release = tryKernelLock(lock);
		expect(release).not.toBeNull();
		release!();
	});

	it("never lets two processes hold the lock at the same time", async () => {
		const root = scratch();
		const lock = join(root, "contended.lock.sqlite");
		const log = join(root, "intervals.log");
		writeFileSync(log, "");
		const worker = `import { appendFileSync } from "node:fs";
const spin = (ms) => { const end = Date.now() + ms; while (Date.now() < end) {} };
for (let round = 0; round < 6; round += 1) {
  const release = tryKernelLock(${JSON.stringify(lock)}, 20000);
  if (release === null) process.exit(4);
  const start = process.hrtime.bigint();
  spin(15);
  const end = process.hrtime.bigint();
  appendFileSync(${JSON.stringify(log)}, start + " " + end + "\\n");
  release();
}`;
		const children = Array.from({ length: 4 }, () =>
			spawn(process.execPath, childArgs(worker), { stdio: ["ignore", "ignore", "pipe"] }),
		);
		const codes = await Promise.all(
			children.map((child) => new Promise<number | null>((resolve) => child.once("exit", resolve))),
		);
		expect(codes).toEqual([0, 0, 0, 0]);
		const intervals = readFileSync(log, "utf8")
			.trim()
			.split("\n")
			.map((line) => line.split(" ").map((value) => BigInt(value)) as [bigint, bigint])
			.sort((a, b) => (a[0] < b[0] ? -1 : 1));
		expect(intervals).toHaveLength(24);
		for (let index = 1; index < intervals.length; index += 1)
			expect(intervals[index]![0] >= intervals[index - 1]![1]).toBe(true);
	}, 60_000);

	it("recovers the account and checkpoint locks after a process is killed while it holds them", async () => {
		const root = scratch();
		const state = join(root, "poll-state-v2.json");
		// A poll killed inside its checkpoint write and inside its account page.
		dieHolding(`${state}.lock.sqlite`, "SIGKILL");
		dieHolding(join(root, `poll-${fathomAccountKey("research")}.lock.sqlite`), "SIGKILL");
		writeFileSync(`${state}.orphan.tmp`, "partial");
		const store = new FathomFileStore({ inboxRoot: join(root, "inbox"), stateRoot: root });
		const release = await store.lockAccount("research");
		for (const account of ["research", "personal"]) {
			await store.loadCheckpoint(account);
			await store.saveCheckpoint(account, {
				cursor: null,
				windowCreatedAfter: null,
				seen: { [`${account}-1`]: "a".repeat(64) },
				updatedAt: "2026-11-28T18:00:00.000Z",
			});
		}
		release();
		const saved = JSON.parse(readFileSync(state, "utf8"));
		expect(Object.keys(saved.accounts).sort()).toEqual(
			[fathomAccountKey("personal"), fathomAccountKey("research")].sort(),
		);
		await expect(store.lockAccount("research").then((free) => free())).resolves.toBeUndefined();
	});

	it("recovers the capture state lock after its holder is killed", () => {
		const root = scratch();
		const state = join(root, "meeting-capture-state-v1.json");
		dieHolding(`${state}.lock.sqlite`, "SIGKILL");
		expect(updateMeetingCaptureState(state, {}, new Date()).notes).toEqual({});
	});
});
