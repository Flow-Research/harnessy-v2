/**
 * The one path for a notification whose text comes from the task store.
 *
 * The ordinary notifier asks its callers for fixed text, short ids, PR numbers
 * and SHAs only (see `Notification` in `notifier.ts`). A task reminder cannot
 * obey that: its title and body hold the titles that the user wrote. The owner
 * decided on 1 December 2026 that a reminder may carry task titles. This
 * module is the explicit path for that content, so that no caller passes task
 * text through the ordinary notifier and calls it fixed text.
 *
 * What stays the same as the ordinary notifier:
 * - these `redact` rules run on the title and on each body line: configured
 *   and registered secrets, URL credentials, known token formats, long opaque
 *   strings, the home directory (it becomes `~`), and control and
 *   direction-changing characters;
 * - text reaches a desktop notifier only as separate process arguments or
 *   environment variables, never as a shell string;
 * - the ntfy token is only in the `Authorization` header, and a failure is
 *   reported as fixed text without the URL, the token or a response body;
 * - a click target must pass `allowedClickUrl`.
 *
 * What differs, on purpose:
 * - the two generic rules are left out: "`key: value` is a secret" and "any
 *   absolute path is private". They made ordinary titles unreadable ("Reset
 *   password: staging for Ngozi", "Review /docs page"). A token in a known
 *   format, or a long opaque string, is still redacted;
 * - the body keeps its line breaks, and is bounded at 12 lines and 900 bytes
 *   of UTF-8 (the ordinary bound is one line of 400 characters);
 * - the title has no "Harnessy: " prefix, and a title that is not ASCII is
 *   sent to ntfy as an RFC 2047 encoded word, not with `?` in place of each
 *   such character;
 * - each call sends on one channel and returns that channel's outcome, and
 *   an ntfy send is one attempt with no retry, so the caller can record what
 *   was sent and decide when to try again;
 * - nothing is printed to the terminal, and the ntfy priority is `default`.
 */
import type { NotifyMode } from "./config.ts";
import { desktopBackend, hasDisplay, type NotifyEnvironment, type StartProcess } from "./desktop.ts";
import { allowedClickUrl, type Fetch, postOnce } from "./remote.ts";
import { cleanLines, cleanText, encodedHeaderText, headerText, TASK_CONTENT_LIMITS } from "./sanitize.ts";

/** A notification with user content from the task store. */
export interface TaskContentNotification {
	/** Short machine name such as `tasks_digest`; anything else becomes `notification`. */
	readonly event: string;
	readonly title: string;
	/** One or more lines. */
	readonly body: string;
	/** A click target. A value that `allowedClickUrl` refuses is left out. */
	readonly url?: string;
}

/** A cleaned task-content notification, ready to leave the process. */
export interface OutgoingTaskContent {
	readonly event: string;
	readonly title: string;
	readonly body: string;
	readonly url?: string;
}

/**
 * What one channel did. `code` is fixed text: never a URL, a token, a title or
 * a response body. `delivery` is `none` when the notification certainly did
 * not arrive, and `unknown` when it may have arrived. A caller must not send
 * again after `unknown`.
 */
export type ChannelOutcome =
	| { readonly ok: true }
	| { readonly ok: false; readonly code: string; readonly delivery: "none" | "unknown" };

const EVENT = /^[a-z][a-z0-9_]{0,39}$/u;
export const TASK_CONTENT_TIMEOUT_MS = 5_000;

/** Clean every field. See the module comment for the rules. */
export const prepareTaskContent = (
	notification: TaskContentNotification,
	home: string,
	secrets: ReadonlyArray<string>,
): OutgoingTaskContent => {
	const options = { home, secrets, rules: "task-content" as const };
	const url = allowedClickUrl(notification.url);
	return {
		event: EVENT.test(notification.event) ? notification.event : "notification",
		title: cleanText(notification.title, TASK_CONTENT_LIMITS.title, options) || "Harnessy",
		body: cleanLines(notification.body, TASK_CONTENT_LIMITS.bodyLines, TASK_CONTENT_LIMITS.bodyBytes, options),
		...(url === undefined ? {} : { url }),
	};
};

export interface TaskContentDesktopDeps {
	readonly mode: NotifyMode;
	readonly environment: NotifyEnvironment;
	readonly start: StartProcess;
	readonly timeoutMs?: number;
}

/**
 * Show one desktop notification. Mode `off` and mode `terminal` send nothing
 * and say so, and mode `auto` needs a display, as in the ordinary notifier.
 * Only terminal-notifier and notify-send get the line breaks; the other
 * notifiers get one line with " / " between the lines.
 */
export const sendTaskContentDesktop = async (
	deps: TaskContentDesktopDeps,
	notification: TaskContentNotification,
): Promise<ChannelOutcome> => {
	const none = (code: string): ChannelOutcome => ({ ok: false, code, delivery: "none" });
	if (deps.mode === "off") return none("notifications_off");
	if (deps.mode === "terminal") return none("desktop_disabled");
	if (deps.mode === "auto" && !hasDisplay(deps.environment)) return none("no_display");
	const backend = desktopBackend(deps.environment);
	if (backend === undefined) return none("no_desktop_notifier");
	const outgoing = prepareTaskContent(notification, deps.environment.home, []);
	const multiline = backend.name === "terminal-notifier" || backend.name === "notify-send";
	const body = multiline ? outgoing.body : outgoing.body.replaceAll("\n", " / ");
	const outcome = await deps.start(backend.file, backend.args(outgoing.title, body, outgoing.event, outgoing.url), {
		env: backend.env(outgoing.title, body),
		timeoutMs: deps.timeoutMs ?? TASK_CONTENT_TIMEOUT_MS,
	});
	if (outcome.ok) return { ok: true };
	// A notifier that timed out or was stopped can already have shown the notification.
	const shown = outcome.detail === "timed out" || outcome.detail === "stopped by a signal";
	return {
		ok: false,
		code: `desktop_${outcome.detail.replaceAll(" ", "_")}`,
		delivery: shown ? "unknown" : "none",
	};
};

/** The ntfy request of a task-content notification. The token is only in the `Authorization` header. */
export const ntfyTaskContentRequest = (
	outgoing: OutgoingTaskContent,
	token: string | undefined,
): { readonly headers: Readonly<Record<string, string>>; readonly body: string } => ({
	headers: {
		"Content-Type": "text/plain; charset=utf-8",
		Title: encodedHeaderText(outgoing.title),
		Priority: "default",
		Tags: headerText(`harnessy,${outgoing.event}`),
		...(outgoing.url === undefined ? {} : { Click: outgoing.url }),
		...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
	},
	body: outgoing.body,
});

export interface TaskContentNtfyDeps {
	readonly fetch: Fetch;
	/** The topic URL. The caller has checked it with `allowedPushUrl`. */
	readonly url: string;
	readonly token?: string;
	/** The home directory, for the path rule. Empty where there is none to hide. */
	readonly home: string;
	readonly timeoutMs?: number;
}

/**
 * Publish once to ntfy. There is no retry here: after a timeout the first
 * request can still have arrived, and a retry would then show the reminder
 * twice. The outcome says if the caller may try again (`delivery: "none"`).
 */
export const sendTaskContentNtfy = async (
	deps: TaskContentNtfyDeps,
	notification: TaskContentNotification,
): Promise<ChannelOutcome> => {
	const outgoing = prepareTaskContent(notification, deps.home, deps.token === undefined ? [] : [deps.token]);
	const request = ntfyTaskContentRequest(outgoing, deps.token);
	const result = await postOnce(
		deps.fetch,
		deps.url,
		request.headers,
		request.body,
		deps.timeoutMs ?? TASK_CONTENT_TIMEOUT_MS,
	);
	if (result.ok) return { ok: true };
	const code =
		result.detail === "network error" && result.delivery === "none"
			? "ntfy_not_connected"
			: `ntfy_${result.detail.toLowerCase().replaceAll(" ", "_")}`;
	return { ok: false, code, delivery: result.delivery };
};
