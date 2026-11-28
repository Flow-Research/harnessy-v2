/**
 * A cross-process lock that the operating system releases when the holder exits.
 *
 * It uses the same pattern as the task store (`TasksState`): a SQLite database
 * file held in a `BEGIN EXCLUSIVE` transaction. SQLite takes a POSIX advisory
 * lock on the file. The kernel drops that lock when the process exits, also
 * after a crash, a `kill -9` or a launchd restart. So there is no owner record,
 * no age check, no process id and no take-over step, and a reused process id
 * cannot keep a lock. The lock file itself stays on disk; only the lock on it
 * matters. A lock file is never deleted by this module.
 *
 * Within one process, a second connection to the same file is also refused, so
 * a paused holder in the same process keeps the lock.
 */
import { closeSync, constants, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as Result from "effect/Result";

export type ReleaseLock = () => void;

const isBusy = (error: unknown): boolean => /\b(?:busy|locked)\b/iu.test(String((error as Error)?.message ?? error));

/**
 * Take the lock at `lockPath`, waiting up to `waitMs` for another holder.
 * Returns a release function, or null when another holder keeps the lock for
 * the whole wait. Any other error (an unwritable folder, a file that is not a
 * SQLite database) is thrown.
 */
export const tryKernelLock = (lockPath: string, waitMs = 0): ReleaseLock | null => {
	mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
	// Create the lock file only when it is missing. Never open and close an
	// existing one: closing any descriptor of a file drops this process's POSIX
	// locks on it, including a lock SQLite holds for another call here.
	const created = Result.try(() =>
		closeSync(
			openSync(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600),
		),
	);
	if (Result.isFailure(created) && (created.failure as NodeJS.ErrnoException).code !== "EEXIST") throw created.failure;
	if (!lstatSync(lockPath).isFile()) throw new Error("lock file is not a regular file");
	const database = new DatabaseSync(lockPath, { allowExtension: false });
	const taken = Result.try(() => {
		database.exec(`PRAGMA busy_timeout=${Math.max(0, Math.trunc(waitMs))}`);
		database.exec("BEGIN EXCLUSIVE");
	});
	if (Result.isFailure(taken)) {
		database.close();
		if (isBusy(taken.failure)) return null;
		throw taken.failure;
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		Result.try(() => database.exec("ROLLBACK"));
		database.close();
	};
};

/** Run `action` under the lock, waiting up to `waitMs`; throws `busyCode` when it stays taken. */
export const withKernelLock = <A>(lockPath: string, waitMs: number, busyCode: string, action: () => A): A => {
	const release = tryKernelLock(lockPath, waitMs);
	if (release === null) throw new Error(busyCode);
	try {
		return action();
	} finally {
		release();
	}
};
