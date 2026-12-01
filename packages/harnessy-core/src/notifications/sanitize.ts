/**
 * Notification text leaves the machine (ntfy, webhooks) or shows on a lock
 * screen, so every field passes through here first. Callers should still put
 * only fixed text, short ids, PR numbers and SHAs in a notification; this is
 * the safety net for anything that slips through.
 */

/** Longest title, message and next step, in UTF-16 code units, after cleaning. */
export const TEXT_LIMITS = { title: 80, message: 400, nextStep: 200 } as const;

/** Control characters (Unicode Cc) and line separators, which become spaces. */
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
/** Format characters (Unicode Cf: zero-width, direction-changing) and lone surrogates (Cs), which could disguise text; removed. */
const INVISIBLE = /[\p{Cf}\p{Cs}]/gu;

/** `user:password@` inside a URL. */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]*@/giu;

/** `token=...`, `api_key: ...`, `password=...` and similar assignments, and `Bearer <value>`. */
const SECRET_ASSIGNMENT =
	/\b(?:(access[_-]?token|api[_-]?key|authorization|client[_-]?secret|key|passw(?:or)?d|pwd|secret|session|signature|sig|token)(\s*[=:]\s*)|(bearer)(\s+))(?!<redacted>)[^\s&"',;)]+/giu;

/** Well-known credential formats. */
const KNOWN_TOKEN =
	/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{16,}|tk_[A-Za-z0-9]{16,}|npm_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/gu;

/** Long opaque runs of letters and digits, which are usually keys. */
const OPAQUE = /[A-Za-z0-9_+/=-]{32,}/gu;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** An absolute path token: POSIX `/x`, Windows `C:\x` or `C:/x`, or a UNC `\\host\share`. */
const ABSOLUTE_PATH = /(^|[\s"'`(<[=])((?:\/|[A-Za-z]:[\\/]|\\\\)[^\s"'`)>\];,]*)/gu;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** Both slash spellings of the home directory, longest first, so `C:\Users\me` and `C:/Users/me` both match. */
const homeSpellings = (home: string): ReadonlyArray<string> => {
	const trimmed = home.replace(/[\\/]+$/u, "");
	if (trimmed.length < 2) return [];
	return [...new Set([trimmed, trimmed.replaceAll("\\", "/"), trimmed.replaceAll("/", "\\")])];
};

/**
 * Shortest configured secret that is redacted. Shorter values would mangle
 * ordinary words, so a configured token must be at least this long to be
 * accepted at all (see `allowedToken`), and every accepted token is redacted.
 */
export const MIN_SECRET_LENGTH = 8;

/** Secrets learnt while running, such as a GitHub App installation token. */
const registered = new Set<string>();

/**
 * Add a value that `redact` and `redactSecrets` remove from now on, in this
 * process. Values shorter than `MIN_SECRET_LENGTH` are ignored.
 */
export const registerSecret = (secret: string): void => {
	if (secret.length >= MIN_SECRET_LENGTH) registered.add(secret);
};

const withoutSecrets = (text: string, secrets: Iterable<string>): string => {
	let out = text;
	for (const secret of secrets)
		if (secret.length >= MIN_SECRET_LENGTH) out = out.replace(new RegExp(escapeRegExp(secret), "gu"), "<redacted>");
	return out;
};

/** Replace only the registered secrets, keeping paths: for log lines and reports. */
export const redactSecrets = (text: string): string => withoutSecrets(text, registered);

export interface SanitizeOptions {
	/** The user's home directory; paths under it become `~`. */
	readonly home?: string;
	/** Exact values that must never appear, such as a configured access token. */
	readonly secrets?: ReadonlyArray<string>;
	/**
	 * `task-content` is for text that the user wrote in the task store. It
	 * leaves out the two generic rules, `key: value` and "any absolute path",
	 * because they make an ordinary title unreadable ("Reset password: staging"
	 * or "Review /docs page"). Every other rule still applies. The default is `all`.
	 */
	readonly rules?: "all" | "task-content";
}

/**
 * Replace secrets and private paths in `text`:
 * configured and registered secret values, URL credentials, `key=value` secrets, known token
 * formats and long opaque strings become `<redacted>`; the home directory
 * becomes `~`; any other absolute path becomes `<path>`. Control and
 * direction-changing characters are removed.
 */
export const redact = (text: string, options: SanitizeOptions = {}): string => {
	// Secrets first, on the raw text, so a multi-line one such as a PEM key still matches.
	let out = withoutSecrets(text, [...(options.secrets ?? []), ...registered])
		.replace(INVISIBLE, "")
		.replace(CONTROL, " ")
		.replace(URL_USERINFO, "$1");
	if (options.rules !== "task-content") out = out.replace(SECRET_ASSIGNMENT, "$1$2$3$4<redacted>");
	out = out
		.replace(KNOWN_TOKEN, "<redacted>")
		.replace(OPAQUE, (run) => (UUID.test(run) || !/\d/u.test(run) || !/[A-Za-z]/u.test(run) ? run : "<redacted>"));
	for (const home of homeSpellings(options.home ?? ""))
		out = out.replace(new RegExp(`${escapeRegExp(home)}(?=$|[\\\\/\\s"'\`)>\\]])`, "giu"), "~");
	if (options.rules === "task-content") return out;
	// After `~` replacement, so `~/x` stays readable and other absolute paths are hidden.
	return out.replace(ABSOLUTE_PATH, (_match, before: string, path: string) =>
		// `//host` is the rest of a URL such as `https://host`, which the boundary already excludes.
		path === "/" ? `${before}${path}` : `${before}<path>`,
	);
};

/**
 * `redact`, then collapse whitespace, drop leading dashes (a notifier could
 * read them as an option) and cut to `limit` characters.
 */
export const cleanText = (text: string, limit: number, options: SanitizeOptions = {}): string => {
	const clean = redact(text, options)
		.replace(/\s+/gu, " ")
		.trim()
		.replace(/^-+\s*/u, "");
	return clean.length <= limit ? clean : `${clean.slice(0, limit - 3).trimEnd()}...`;
};

/** HTTP header values must be visible ASCII; anything else becomes `?`. */
export const headerText = (text: string): string => text.replace(/[^\u0020-\u007e]/gu, "?");

/**
 * Bounds for a notification whose text comes from the task store: the title
 * in UTF-16 code units, the body in lines and in bytes of UTF-8.
 */
export const TASK_CONTENT_LIMITS = { title: 80, bodyLines: 12, bodyBytes: 900 } as const;

/**
 * Clean a body that has more than one line. Each line passes through
 * `redact` with the rule set of `options`. The differences from `cleanText`
 * are these: a line break stays a line break, empty lines are dropped, and
 * the bound is `maxLines` lines and `maxBytes` bytes of UTF-8. Whole lines are
 * dropped from the end to keep the bound. Only a first line that is itself
 * too long is cut.
 */
export const cleanLines = (text: string, maxLines: number, maxBytes: number, options: SanitizeOptions = {}): string => {
	// Secrets first, on the whole text, so a secret that spans lines still matches.
	const safe = withoutSecrets(text, [...(options.secrets ?? []), ...registered]);
	const lines = safe
		.split(/\r\n|[\n\r\p{Zl}\p{Zp}]/u)
		.map((line) => redact(line, options).replace(/\s+/gu, " ").trim())
		.filter((line) => line !== "")
		.slice(0, maxLines);
	// A notifier could read a leading dash as an option.
	if (lines[0] !== undefined) lines[0] = lines[0].replace(/^-+\s*/u, "");
	const kept: string[] = [];
	let bytes = 0;
	for (const line of lines) {
		const size = Buffer.byteLength(line, "utf8") + (kept.length === 0 ? 0 : 1);
		if (bytes + size > maxBytes) break;
		kept.push(line);
		bytes += size;
	}
	if (kept.length > 0 || lines[0] === undefined) return kept.join("\n");
	let cut = "";
	for (const char of Array.from(lines[0])) {
		if (Buffer.byteLength(cut + char, "utf8") > maxBytes - 3) break;
		cut += char;
	}
	return `${cut.trimEnd()}...`;
};

/**
 * One HTTP header value that can carry any text. Visible ASCII is sent as it
 * is. Other text is sent as an RFC 2047 encoded word (UTF-8, base64), which
 * is visible ASCII and which ntfy decodes.
 */
export const encodedHeaderText = (text: string): string =>
	/^[ -~]*$/u.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, "utf8").toString("base64")}?=`;
