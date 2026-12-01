import { headerText, MIN_SECRET_LENGTH } from "./sanitize.ts";

/** The subset of `fetch` the remote senders use; tests pass a fake. */
export type Fetch = (
	url: string,
	init: {
		readonly method: "POST";
		readonly headers: Readonly<Record<string, string>>;
		readonly body: string;
		readonly signal: AbortSignal;
		readonly redirect: "error";
	},
) => Promise<{ readonly status: number }>;

/** A sanitized notification, ready to leave the machine. */
export interface OutgoingNotification {
	readonly event: string;
	readonly title: string;
	readonly message: string;
	readonly nextStep: string;
	/** True for events that need the person to act; ntfy shows these with high priority. */
	readonly needsYou: boolean;
	/** Where a click on the notification goes. Present only after `allowedClickUrl` accepted it. */
	readonly url?: string;
}

/** Wait before the single retry of a failed remote send. */
export const RETRY_DELAY_MS = 500;

/**
 * True for an `https:` URL, or an `http:` URL whose host is this machine.
 * URLs with a user name or password are refused: a token belongs in the
 * header setting, never inside a URL that could be logged.
 */
export const allowedPushUrl = (value: string): boolean => {
	if (!URL.canParse(value)) return false;
	const url = new URL(value);
	if (url.username !== "" || url.password !== "") return false;
	return (
		url.protocol === "https:" ||
		(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
	);
};

/** The longest click URL, in characters, after it is normalised. */
export const CLICK_URL_MAX = 2048;

/**
 * The normalised form of a click target, or undefined when the value is
 * refused. The rule is the rule for a push URL: `https:`, or `http:` only to
 * this machine, and no user name or password. Every other scheme (`file:`,
 * `javascript:`, an app scheme) is refused, because a click opens the target.
 * The result is the parsed `href`, which is visible ASCII with no control
 * character, so it is safe as one process argument and as one header value.
 */
export const allowedClickUrl = (value: string | undefined): string | undefined => {
	if (value === undefined || !allowedPushUrl(value)) return undefined;
	const href = new URL(value).href;
	return href.length <= CLICK_URL_MAX && /^[!-~]+$/u.test(href) ? href : undefined;
};

/** True when a click target is on this machine. Such a target is useless on a phone. */
export const isLoopbackUrl = (value: string): boolean =>
	URL.canParse(value) && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(value).hostname);

/**
 * A token must be one visible ASCII word, so it cannot inject another header,
 * and long enough that the sanitiser redacts it wherever it appears.
 */
export const allowedToken = (value: string): boolean =>
	/^[!-~]{1,512}$/u.test(value) && value.length >= MIN_SECRET_LENGTH;

export interface SendResult {
	readonly ok: boolean;
	/** Fixed text: an HTTP status or a failure class, never the URL, the token or a response body. */
	readonly detail: string;
}

/** Error codes of a connection that was never made, so no request was written. */
const NOT_CONNECTED: ReadonlySet<string> = new Set([
	"ECONNREFUSED",
	"ENOTFOUND",
	"EAI_AGAIN",
	"EHOSTUNREACH",
	"ENETUNREACH",
]);

const errorCode = (error: unknown): string | undefined => {
	// Node fetch wraps the connection error in a TypeError with a cause.
	const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
	return cause instanceof Error && "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
};

/**
 * POST exactly once, bounded by `timeoutMs`. `retry` says that the failure is
 * one a later attempt can pass: a network error, a timeout, HTTP 429 or a 5xx.
 *
 * `delivery` says what a failure means for the message. `none`: the service
 * certainly did not take it (a 4xx answer, or a connection that was never
 * made). `unknown`: the service may have taken it (a timeout, a network error
 * after the request was sent, a 5xx, a redirect or another answer).
 */
export const postOnce = (
	fetch: Fetch,
	url: string,
	headers: Readonly<Record<string, string>>,
	body: string,
	timeoutMs: number,
): Promise<SendResult & { readonly retry: boolean; readonly delivery: "none" | "unknown" }> =>
	Promise.resolve()
		.then(() =>
			fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(timeoutMs), redirect: "error" }),
		)
		.then(
			(response) => ({
				ok: response.status >= 200 && response.status < 300,
				detail: `HTTP ${response.status}`,
				retry: response.status === 429 || response.status >= 500,
				delivery: response.status >= 400 && response.status < 500 ? ("none" as const) : ("unknown" as const),
			}),
			(error: unknown) => {
				const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
				return {
					ok: false,
					detail: timedOut ? "timed out" : "network error",
					retry: true,
					delivery:
						!timedOut && NOT_CONNECTED.has(errorCode(error) ?? "") ? ("none" as const) : ("unknown" as const),
				};
			},
		);

/**
 * POST once, and retry once after `RETRY_DELAY_MS` on a network error, a
 * timeout, HTTP 429 or a 5xx. Other statuses are final. Each attempt is
 * bounded by `timeoutMs`.
 */
export const postWithRetry = async (
	fetch: Fetch,
	sleep: (ms: number) => Promise<void>,
	url: string,
	headers: Readonly<Record<string, string>>,
	body: string,
	timeoutMs: number,
): Promise<SendResult> => {
	const attempt = () => postOnce(fetch, url, headers, body, timeoutMs);
	const first = await attempt();
	if (first.ok || !first.retry) return { ok: first.ok, detail: first.detail };
	await sleep(RETRY_DELAY_MS);
	const second = await attempt();
	return { ok: second.ok, detail: second.detail };
};

/**
 * ntfy publish: the message (with its next step) is the body; title,
 * priority and tags go in headers; the access token, when set, only in the
 * `Authorization` header. A click target goes in the `Click` header.
 */
export const ntfyRequest = (
	notification: OutgoingNotification,
	token: string | undefined,
): { readonly headers: Readonly<Record<string, string>>; readonly body: string } => ({
	headers: {
		"Content-Type": "text/plain; charset=utf-8",
		Title: headerText(`Harnessy: ${notification.title}`),
		Priority: notification.needsYou ? "high" : "default",
		Tags: headerText(`harnessy,${notification.event}`),
		...(notification.url === undefined ? {} : { Click: notification.url }),
		...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
	},
	body:
		notification.nextStep === "" ? notification.message : `${notification.message}\nNext: ${notification.nextStep}`,
});

/** Generic webhook: one JSON object with exactly these fields, and `url` when the notification has a click target. */
export const webhookRequest = (
	notification: OutgoingNotification,
	now: number,
): { readonly headers: Readonly<Record<string, string>>; readonly body: string } => ({
	headers: { "Content-Type": "application/json" },
	body: JSON.stringify({
		event: notification.event,
		title: notification.title,
		message: notification.message,
		next_step: notification.nextStep,
		...(notification.url === undefined ? {} : { url: notification.url }),
		ts: new Date(now).toISOString(),
	}),
});
