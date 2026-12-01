/**
 * The last failed task write or sync of this portal process, for the Tasks
 * page. It is kept in memory only: a portal restart clears it, and a later
 * write or sync that reaches the hosted store clears it too.
 */
export interface TasksSyncFailure {
	/** A fixed code such as `unreachable` or `service_too_old`; never free text from a request. */
	readonly code: string;
	/** When the failure was recorded (ISO time, UTC). */
	readonly at: string;
}

export class TasksSyncStatus {
	#last: TasksSyncFailure | null = null;

	read(): TasksSyncFailure | null {
		return this.#last;
	}

	fail(code: string, at: Date): void {
		this.#last = { code: code.slice(0, 64), at: at.toISOString() };
	}

	clear(): void {
		this.#last = null;
	}
}
