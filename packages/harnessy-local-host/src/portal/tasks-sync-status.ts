/**
 * What the last task writes and syncs of this portal process found, for the
 * Tasks page: the last failure, and the queued changes that wait for a newer
 * task service. Both are kept in memory only: a portal restart clears them, and
 * a later write or sync that reaches the hosted store sets them again.
 */
import type { TasksHeldBack } from "@harnessy/core/tasks";

export interface TasksSyncFailure {
	/** A fixed code such as `unreachable` or `service_too_old`; never free text from a request. */
	readonly code: string;
	/** When the failure was recorded (ISO time, UTC). */
	readonly at: string;
}

export class TasksSyncStatus {
	#last: TasksSyncFailure | null = null;
	#heldBack: TasksHeldBack | null = null;

	read(): TasksSyncFailure | null {
		return this.#last;
	}

	fail(code: string, at: Date): void {
		this.#last = { code: code.slice(0, 64), at: at.toISOString() };
	}

	/** The queued changes that the last reachable service could not take, or null. */
	heldBack(): TasksHeldBack | null {
		return this.#heldBack;
	}

	/** The hosted store answered: no failure, and `heldBack` is what it could not take. */
	reached(heldBack: TasksHeldBack | undefined): void {
		this.#last = null;
		this.#heldBack =
			heldBack === undefined
				? null
				: { count: heldBack.count, missing: heldBack.missing.slice(0, 16).map((name) => name.slice(0, 64)) };
	}
}
