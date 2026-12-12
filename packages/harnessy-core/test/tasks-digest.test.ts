import { describe, expect, it } from "vitest";
import { briefTodayLines } from "../src/jarvis/tasks/digest.ts";
import { buildFocus, cutTitle, type FocusSlot, renderDigest, renderFocusText } from "../src/jarvis/tasks/index.ts";
import { cleanLines, TASK_CONTENT_LIMITS } from "../src/notifications/sanitize.ts";
import { realisticStore, realisticStoreWithDates, storedTask, storeOf } from "./support/tasks-focus-fixture.ts";

// 10:00 in Africa/Lagos on 1 December 2026.
const at = new Date("2026-12-01T09:00:00.000Z");
const me = ["Julian Duru"];
const text = (items: Parameters<typeof storeOf>[0], slot: FocusSlot, when = at) =>
	renderDigest(buildFocus(storeOf(items), when, { ownerNames: me, slot }), slot, "text");

const day = [
	storedTask(1, { title: "Pay the cloud invoice", due: "2026-11-28" }),
	storedTask(2, { title: "Old tax filing", due: "2026-11-20" }),
	storedTask(3, { title: "Send the board note", due: "2026-12-01" }),
	storedTask(4, { title: "Signed SOW", kind: "followup", owner: "Tjaart", due: "2026-11-26" }),
	storedTask(5, {
		title: "Dated roadmap",
		kind: "followup",
		owner: "Seyi",
		due: "2026-11-30",
		updatedAt: "2026-12-01T08:30:00.000Z",
	}),
	storedTask(6, { title: "Book the venue", due: "2026-12-02" }),
	storedTask(7, { title: "Draft the hiring plan", sourceKind: "meeting", owner: "Julian" }),
	storedTask(8, { title: "Read the audit report", sourceKind: "brief" }),
	storedTask(9, { title: "Tidy the notes" }),
	storedTask(10, { title: "Unowned meeting item", sourceKind: "meeting" }),
	storedTask(11, { title: "Website copy", kind: "followup", owner: "Rapture", createdAt: "2026-12-01T06:00:00.000Z" }),
];

describe("renderDigest", () => {
	it("morning: overdue, due today, chase, the top 3 of next up and two counts", () => {
		const digest = text(day, "morning");
		expect(digest.output).toBe(
			[
				"2 overdue · 1 due today · 2 to chase",
				"Overdue (2)",
				"• Old tax filing · Overdue 11 days",
				"• Pay the cloud invoice · Overdue 3 days",
				"Due today (1)",
				"• Send the board note · Due today",
				"To chase (2)",
				"• Signed SOW · Tjaart is 5 days late",
				"• Dated roadmap · Seyi is 1 day late",
				"Next up (3)",
				"• Book the venue · Due tomorrow",
				"• Draft the hiring plan · Yours, from a meeting",
				"• Read the audit report · Yours, from the daily brief",
				"+1 more of yours",
				"1 needs a date or an owner",
				"1 new since yesterday",
				`Revision 41 · snapshot ${buildFocus(storeOf(day), at, { ownerNames: me }).snapshotId.slice(0, 8)}`,
			].join("\n"),
		);
		expect(digest).toMatchObject({
			slot: "morning",
			title: "Tasks this morning · 1 Dec",
			summary: "2 overdue · 1 due today · 2 to chase",
			empty: false,
		});
		expect(digest.text).toBe(digest.output);
		expect(digest.lines[0]).toBe("Overdue (2)");
	});

	it("now: the morning content with no slot wording", () => {
		const now = text(day, "now");
		expect(now.title).toBe("Tasks · 1 Dec");
		expect(now.lines).toEqual(text(day, "morning").lines);
		expect(now.output).not.toMatch(/morning/iu);
	});

	it("midday: overdue in its first 3 days, due today, and chase items new since 08:00", () => {
		const digest = text(day, "midday");
		expect(digest.lines).toEqual([
			"Overdue (1)",
			"• Pay the cloud invoice · Overdue 3 days",
			"Due today (1)",
			"• Send the board note · Due today",
			"New to chase (1)",
			"• Dated roadmap · Seyi is 1 day late",
		]);
		expect(digest).toMatchObject({
			title: "Tasks at midday · 1 Dec",
			summary: "1 overdue · 1 due today · 1 new to chase",
			empty: false,
		});
		// The next day the invoice is 4 days late: it repeats in the morning only.
		const next = new Date("2026-12-02T12:00:00.000Z");
		expect(text(day, "midday", next).output).not.toContain("Pay the cloud invoice");
		expect(text(day, "morning", next).output).toContain("• Pay the cloud invoice · Overdue 4 days");
	});

	it("midday: reports empty when nothing is due and no chase is new", () => {
		const digest = text(
			[storedTask(2, { due: "2026-11-20" }), storedTask(4, { owner: "Tjaart", due: "2026-11-26" }), storedTask(9)],
			"midday",
		);
		expect(digest).toMatchObject({ empty: true, summary: "Nothing due at midday", lines: [] });
		expect(digest.output.split("\n")).toHaveLength(2);
		expect(text([], "morning")).toMatchObject({ empty: true, summary: "Nothing overdue, due today or to chase" });
	});

	it("evening: due today still open, due tomorrow, and the chase list", () => {
		const digest = text(day, "evening");
		expect(digest.lines).toEqual([
			"Overdue (2)",
			"• Old tax filing · Overdue 11 days",
			"• Pay the cloud invoice · Overdue 3 days",
			"Due today, still open (1)",
			"• Send the board note · Due today",
			"Due tomorrow (1)",
			"• Book the venue · Due tomorrow",
			"To chase (2)",
			"• Signed SOW · Tjaart is 5 days late",
			"• Dated roadmap · Seyi is 1 day late",
		]);
		expect(digest).toMatchObject({
			title: "Tasks this evening · 1 Dec",
			summary: "2 overdue · 1 due today still open · 1 due tomorrow · 2 to chase",
		});
		// A candidate date for tomorrow and another person's item are not "due tomorrow".
		const other = text(
			[
				storedTask(1, { due: "2026-12-02", dueAuthority: "candidate" }),
				storedTask(2, { owner: "Seyi", due: "2026-12-02" }),
			],
			"evening",
		);
		expect(other).toMatchObject({ empty: true, summary: "Nothing due today or tomorrow, nothing to chase" });
	});

	it("shows at most 5 lines for a group, then +N more", () => {
		const many = Array.from({ length: 8 }, (_, i) => storedTask(i + 1, { due: "2026-11-30" }));
		const digest = text(many, "morning");
		expect(digest.lines).toEqual([
			"Overdue (8)",
			...[1, 2, 3, 4, 5].map((n) => `• Item ${n} · Overdue 1 day`),
			"+3 more",
		]);
		expect(text(many.slice(0, 5), "morning").output).not.toContain("more");
	});

	it("cuts a long title at 80 characters and names an owner that the reason does not name", () => {
		const long = "A very long title that goes on and on. ".repeat(4);
		const digest = text(
			[
				storedTask(1, { title: long, due: "2026-12-01" }),
				storedTask(2, { title: "Line\nbreak\ttitle", due: "2026-12-01" }),
			],
			"morning",
		);
		const first = digest.lines[1]!.slice(2).split(" · ")[0]!;
		expect(first).toHaveLength(80);
		expect(first.endsWith("…")).toBe(true);
		expect(digest.lines[2]).toBe("• Line break title · Due today");
		const focus = buildFocus(storeOf([storedTask(3, { title: "Terms", owner: "Abiola" })]), at, { ownerNames: me });
		expect(renderFocusText(focus)).toContain("• Terms · Abiola · No date for 11 days · Q4 10000");
	});

	it("keeps the title under 60 characters and the text free of Markdown formatting", () => {
		for (const slot of ["morning", "midday", "evening", "now"] as const) {
			for (const items of [day, realisticStore().items, []]) {
				const digest = text(items, slot);
				expect(digest.title.length).toBeLessThan(60);
				expect(digest.summary.length).toBeLessThan(80);
				expect(digest.summary).not.toContain("\n");
				for (const line of digest.output.split("\n")) {
					expect(line.length).toBeGreaterThan(0);
					expect(line.length).toBeLessThanOrEqual(140);
					expect(line).not.toMatch(/^\s*([-*#>]|\d+\.)\s/u);
					expect(line).not.toMatch(/\*\*|__|`|\[[^\]]*\]\(|^\s*\|/u);
				}
			}
		}
	});

	it("json: the digest fields, the push object and the whole focus result", () => {
		const focus = buildFocus(storeOf(day), at, { ownerNames: me });
		const digest = renderDigest(focus, "evening", "json");
		const parsed = JSON.parse(digest.output) as Record<string, unknown>;
		expect(parsed).toEqual(
			JSON.parse(
				JSON.stringify({
					slot: "evening",
					title: digest.title,
					summary: digest.summary,
					empty: false,
					lines: digest.lines,
					text: digest.text,
					push: digest.push,
					warnings: [],
					focus,
				}),
			),
		);
		expect(digest.text).toBe(renderDigest(focus, "evening", "text").output);
	});

	it("gives a push object with the summary and at most 6 item lines, in at most 900 bytes", () => {
		const many = Array.from({ length: 9 }, (_, i) =>
			storedTask(i + 1, {
				title: `Item ${i + 1} about the plan`,
				due: "2026-11-30",
				project: "secret-project",
				link: "https://example.com/private",
			}),
		);
		const digest = text(many, "morning");
		expect(digest.push.title).toBe("Tasks this morning · 1 Dec");
		const body = digest.push.body.split("\n");
		expect(body[0]).toBe(digest.summary);
		// Five overdue lines are shown, then the Next up header and lines are not items of this store.
		expect(body.slice(1).every((line) => line.startsWith("• "))).toBe(true);
		expect(body.length).toBeLessThanOrEqual(7);
		expect(digest.push.body).not.toMatch(/secret-project|example\.com|Revision|snapshot|list/u);
		// Long titles with characters of several bytes: the body stops on a line boundary.
		const wide = Array.from({ length: 8 }, (_, i) =>
			storedTask(i + 1, { title: "é".repeat(200), due: "2026-12-01" }),
		);
		const long = text(wide, "morning").push.body;
		expect(Buffer.byteLength(long, "utf8")).toBeLessThanOrEqual(900);
		expect(long.split("\n").length).toBeGreaterThan(1);
		expect(
			long
				.split("\n")
				.slice(1)
				.every((line) => line.endsWith("· Due today")),
		).toBe(true);
		expect(text([], "midday").push).toEqual({ title: "Tasks at midday · 1 Dec", body: "Nothing due at midday" });
	});

	it("names up to 3 late items that have no owner in the morning, and counts them in the first line", () => {
		const late = Array.from({ length: 4 }, (_, i) =>
			storedTask(i + 1, { title: `Unowned ${i + 1}`, sourceKind: "meeting", due: `2026-11-2${i}` }),
		);
		const digest = text([...late, storedTask(9, { title: "No owner, no date", sourceKind: "meeting" })], "morning");
		expect(digest.summary).toBe("4 late with no owner");
		expect(digest.push.body.split("\n")[0]).toBe("4 late with no owner");
		expect(digest.lines).toEqual([
			"Late with no owner (4)",
			"• Unowned 1 · Owner unknown, 11 days late",
			"• Unowned 2 · Owner unknown, 10 days late",
			"• Unowned 3 · Owner unknown, 9 days late",
			"+1 more",
			"5 need a date or an owner",
		]);
		expect(digest.empty).toBe(false);
	});

	it("is empty only when the slot has no line a person must act on", () => {
		const cases = {
			overdue: [storedTask(1, { title: "Late", due: "2026-11-30" })],
			lateNoOwner: [storedTask(1, { title: "Late", sourceKind: "meeting", due: "2026-11-30" })],
			waiting: [storedTask(1, { title: "On track", owner: "Seyi", due: "2026-12-10" })],
			nothing: [],
		};
		const result = (items: Parameters<typeof storeOf>[0], slot: FocusSlot) => {
			const digest = text(items, slot);
			return [digest.empty, digest.summary];
		};
		expect(result(cases.overdue, "morning")).toEqual([false, "1 overdue"]);
		expect(result(cases.overdue, "midday")).toEqual([false, "1 overdue"]);
		// The evening does not say that nothing is open while an item is overdue.
		expect(result(cases.overdue, "evening")).toEqual([false, "1 overdue"]);
		expect(text(cases.overdue, "evening").lines).toEqual(["Overdue (1)", "• Late · Overdue 1 day"]);
		expect(result(cases.overdue, "now")).toEqual([false, "1 overdue"]);

		expect(result(cases.lateNoOwner, "morning")).toEqual([false, "1 late with no owner"]);
		expect(result(cases.lateNoOwner, "now")).toEqual([false, "1 late with no owner"]);
		// Only the morning lists these items. The other slots have no line for them.
		expect(result(cases.lateNoOwner, "midday")).toEqual([true, "Nothing due at midday"]);
		expect(result(cases.lateNoOwner, "evening")).toEqual([true, "Nothing due today or tomorrow, nothing to chase"]);

		expect(result(cases.waiting, "morning")).toEqual([
			true,
			"Nothing overdue, due today or to chase · 1 waiting on others",
		]);
		expect(result(cases.waiting, "midday")).toEqual([true, "Nothing due at midday"]);
		expect(result(cases.waiting, "evening")).toEqual([true, "Nothing due today or tomorrow, nothing to chase"]);

		expect(result(cases.nothing, "morning")).toEqual([true, "Nothing overdue, due today or to chase"]);
		expect(result(cases.nothing, "midday")).toEqual([true, "Nothing due at midday"]);
		expect(result(cases.nothing, "evening")).toEqual([true, "Nothing due today or tomorrow, nothing to chase"]);
		expect(result(cases.nothing, "now")).toEqual([true, "Nothing overdue, due today or to chase"]);
	});

	it("counts every item of the user that is not listed in the Next up line", () => {
		const digest = text(
			[
				...Array.from({ length: 7 }, (_, i) => storedTask(i + 1, { sourceKind: "meeting", owner: "Julian" })),
				// Three dated items of the user, created today: they rank below the seven and are in New.
				...[11, 12, 13].map((n) => storedTask(n, { due: "2026-12-30", createdAt: "2026-12-01T08:00:00.000Z" })),
				storedTask(20, {}),
				storedTask(21, { due: "2026-11-30" }),
				storedTask(22, { due: "2026-11-28", snoozedUntil: "2026-12-09" }),
				storedTask(23, { owner: "Seyi" }),
			],
			"morning",
		);
		// 12 items of the user are open and not snoozed. One is listed as overdue and three under Next up.
		expect(digest.lines).toEqual([
			"Overdue (1)",
			"• Item 21 · Overdue 1 day",
			"Next up (3)",
			"• Item 1 · Yours, from a meeting",
			"• Item 2 · Yours, from a meeting",
			"• Item 3 · Yours, from a meeting",
			"+8 more of yours",
			"2 need a date or an owner",
			"3 new since yesterday",
		]);
	});

	it("takes the Today lines of a brief as plain text, at most three and each at most 120 characters", () => {
		const brief = [
			"# Daily brief",
			"",
			"## Today",
			"",
			"- **Sauri Metals:** send the term sheet by `13 Dec`.",
			"* Garden: confirm the launch date.",
			"",
			`3. ${"x".repeat(300)}`,
			"- A fourth line.",
			"",
			"## Decisions for you",
			"- Not a Today line.",
		].join("\n");
		expect(briefTodayLines(brief)).toEqual([
			"Sauri Metals: send the term sheet by 13 Dec.",
			"Garden: confirm the launch date.",
			`${"x".repeat(119)}…`,
		]);
		// An underscore stays, so a token in a line still matches the redaction rules of the push sender.
		const token = `tk_${"a1B2".repeat(4)}`;
		const [line] = briefTodayLines(`## Today\n- Rotate ${token} today.\n`);
		expect(line).toBe(`Rotate ${token} today.`);
		expect(cleanLines(line!, TASK_CONTENT_LIMITS.bodyLines, TASK_CONTENT_LIMITS.bodyBytes)).not.toContain(token);
		expect(briefTodayLines("## Threads\n- Not today.\n")).toEqual([]);
		expect(briefTodayLines("## today\r\n- Windows line ends.\r\n")).toEqual(["Windows line ends."]);
	});

	it("puts the lines of the brief after the summary, inside the limits of the push sender", () => {
		const titled = (title: string) =>
			Array.from({ length: 8 }, (_, i) => storedTask(i + 1, { title, owner: "Julian Duru", due: "2026-12-01" }));
		const focusOf = (title: string, source: "config" | "login" = "config") =>
			buildFocus(storeOf(titled(title)), at, { ownerNames: ["Julian Duru"], ownerNamesSource: source });
		const short = focusOf("Send the note");
		const plain = renderDigest(short, "morning", "text").push.body.split("\n");
		const body = renderDigest(short, "morning", "text", {
			brief: ["Send the term sheet.", "Confirm the launch date."],
		}).push.body.split("\n");
		expect(body.slice(0, 5)).toEqual([
			"8 due today",
			"Brief today:",
			"– Send the term sheet.",
			"– Confirm the launch date.",
			"Tasks:",
		]);
		expect(body.slice(5)).toEqual(plain.slice(1));
		expect(renderDigest(short, "morning", "text", { brief: [] }).push.body.split("\n")).toEqual(plain);
		// The sender keeps at most 12 lines and 900 bytes, and drops lines from the end. The body must pass it whole,
		// with its Check line, for the longest brief and the longest titles.
		for (const title of ["Send the note", "é".repeat(200)]) {
			const full = renderDigest(focusOf(title, "login"), "morning", "text", {
				brief: Array.from({ length: 9 }, () => "é".repeat(120)),
				checks: ["sync failed"],
			}).push.body;
			expect(cleanLines(full, TASK_CONTENT_LIMITS.bodyLines, TASK_CONTENT_LIMITS.bodyBytes)).toBe(full);
			expect(full.split("\n").at(-1)).toBe("Check: owner names not set; sync failed");
			expect(full.split("\n")[1]).toBe("Brief today:");
			expect(full.split("\n").filter((line) => line.startsWith("– ")).length).toBeGreaterThanOrEqual(1);
		}
		// A brief with only a line that is too long for the limit adds no heading.
		const none = renderDigest(short, "morning", "text", { brief: ["é".repeat(400)] }).push.body.split("\n");
		expect(none).toEqual(plain);
	});

	it("puts one Check line in the push body when there is a warning, and keeps the summary", () => {
		const items = Array.from({ length: 8 }, (_, i) =>
			storedTask(i + 1, { title: "é".repeat(200), owner: "Julian Duru", due: "2026-12-01" }),
		);
		const login = buildFocus(storeOf(items), at, { ownerNames: ["Julian Duru"], ownerNamesSource: "login" });
		const quiet = renderDigest(login, "morning", "text", {}).push.body.split("\n");
		expect(quiet.at(-1)).toBe("Check: owner names not set");
		const both = renderDigest(login, "morning", "text", {
			notices: ["Sync failed (timeout). Showing the local copy from an unknown time."],
			checks: ["sync failed"],
		}).push.body;
		expect(both.split("\n").at(-1)).toBe("Check: owner names not set; sync failed");
		expect(both.split("\n")[0]).toBe("8 due today");
		expect(Buffer.byteLength(both, "utf8")).toBeLessThanOrEqual(900);
		// The Check line takes room from the item lines, never from the summary.
		const configured = buildFocus(storeOf(items), at, { ownerNames: ["Julian Duru"], ownerNamesSource: "config" });
		const plain = renderDigest(configured, "morning", "text").push.body.split("\n");
		expect(plain.some((line) => line.startsWith("Check:"))).toBe(false);
		expect(both.split("\n").length).toBeLessThanOrEqual(plain.length + 1);
		const short = renderDigest(buildFocus(storeOf([]), at, { ownerNames: [] }), "midday", "text").push.body;
		expect(short).toBe("Nothing due at midday\nCheck: owner names not set");
	});

	it("counts the Waiting group in the morning summary and does not list it or the Later group", () => {
		const digest = text(
			[
				storedTask(1, { title: "Board pack", owner: "Seyi", due: "2026-12-10" }),
				storedTask(2, {
					title: "Venue quote",
					kind: "followup",
					owner: "Abiola",
					createdAt: "2026-11-27T09:00:00.000Z",
				}),
				...Array.from({ length: 7 }, (_, i) => storedTask(10 + i, { sourceKind: "meeting", owner: "Julian" })),
				storedTask(20, { title: "Far away", due: "2026-12-30" }),
				storedTask(21, { title: "Also far away", due: "2026-12-31" }),
			],
			"morning",
		);
		expect(digest.summary).toBe("Nothing overdue, due today or to chase · 2 waiting on others");
		// Three items are shown. Four more are in Next up and two are in Later.
		expect(digest.lines).toEqual([
			"Next up (3)",
			"• Item 10 · Yours, from a meeting",
			"• Item 11 · Yours, from a meeting",
			"• Item 12 · Yours, from a meeting",
			"+6 more of yours",
		]);
		expect(digest.output).not.toMatch(/Board pack|Venue quote|Far away/u);
		expect(text([storedTask(1, { owner: "Seyi", due: "2026-12-10" })], "evening").summary).toBe(
			"Nothing due today or tomorrow, nothing to chase",
		);
	});

	it("prints the owner warning and extra notices before the footer", () => {
		const store = storeOf([storedTask(1, { owner: "Julian Duru", due: "2026-11-28" })]);
		const focus = buildFocus(store, at, { ownerNames: ["root"], ownerNamesSource: "login" });
		const digest = renderDigest(focus, "morning", "text", {
			notices: ["Sync failed (timeout). Showing the local copy."],
		});
		expect(digest.output.split("\n")).toEqual([
			"1 to chase",
			"To chase (1)",
			"• Item 1 · Julian Duru is 3 days late",
			"Owner names are not set. Items may be sorted under the wrong person.",
			"Sync failed (timeout). Showing the local copy.",
			expect.stringMatching(/^Revision 41 · snapshot [a-f0-9]{8}$/u),
		]);
		expect(digest.lines).toHaveLength(2);
		expect((JSON.parse(renderDigest(focus, "morning", "json").output) as { warnings: string[] }).warnings).toEqual([
			"owner_names_not_configured",
		]);
		expect(
			renderFocusText(focus, { notices: ["A notice."] })
				.split("\n")
				.slice(-3, -1),
		).toEqual(["Owner names are not set. Items may be sorted under the wrong person.", "A notice."]);
		const configured = buildFocus(store, at, { ownerNames: me, ownerNamesSource: "config" });
		expect(renderDigest(configured, "morning", "text").output).not.toContain("Owner names");
	});

	it("cuts a title between whole characters, also with emoji", () => {
		const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
		const flag = "\u{1F1F3}\u{1F1EC}";
		const points = (value: string) => Array.from(value).length;
		for (let pad = 70; pad <= 80; pad++) {
			for (const emoji of [family, flag, "\u{1F44D}\u{1F3FD}", "e\u0301", "\u{1F600}"]) {
				const cut = cutTitle(`${"a".repeat(pad)}${emoji}${emoji}${emoji} and the rest of a long title`);
				expect(points(cut)).toBeLessThanOrEqual(80);
				// With the u flag this class matches only half of a surrogate pair.
				expect(cut).not.toMatch(/[\uD800-\uDFFF]/u);
				expect(cut.endsWith("…")).toBe(true);
				// No joiner, half of a flag or lone skin tone or accent is left before the cut mark.
				const body = cut.slice(0, -1);
				expect(body.endsWith("\u200D") || body.endsWith("\uFE0F")).toBe(false);
				// What follows the padding is whole emoji, then plain text of the title.
				let rest = body.slice(pad);
				while (rest.startsWith(emoji)) rest = rest.slice(emoji.length);
				expect(" and the rest of a long title".startsWith(rest)).toBe(true);
			}
		}
		// A short title with emoji is not changed, and the joiner inside it stays.
		expect(cutTitle(`Call ${family}`)).toBe(`Call ${family}`);
		expect(points(cutTitle("\u{1F600}".repeat(80)))).toBe(80);
		expect(cutTitle("\u{1F600}".repeat(81))).toBe(`${"\u{1F600}".repeat(79)}…`);
		expect(cutTitle("Left\u202Eright\u0007 mark")).toBe("Leftright mark");
	});

	it("gives a readable morning text for a store like the real one", () => {
		const focus = buildFocus(realisticStore(), at, { ownerNames: ["Julian Duru"], ownerNamesSource: "config" });
		expect(renderDigest(focus, "morning", "text").output).toBe(
			[
				"Nothing overdue, due today or to chase · 3 waiting on others",
				"Next up (3)",
				"• Send the terminal specifications to Ugo · Yours, from a meeting",
				"• Price incident support for Tjaart · Yours, from a meeting",
				"• Finish the funding review and restate the January target · Yours, from the daily brief",
				"+3 more of yours",
				"6 need a date or an owner",
				"1 new since yesterday",
				`Revision 41 · snapshot ${focus.snapshotId.slice(0, 8)}`,
			].join("\n"),
		);
		expect(renderDigest(focus, "midday", "text").empty).toBe(true);
	});

	it("gives a readable morning text after three dates are confirmed", () => {
		const focus = buildFocus(realisticStoreWithDates(), at, {
			ownerNames: ["Julian Duru"],
			ownerNamesSource: "config",
		});
		expect(focus.counts).toMatchObject({ overdue: 1, dueToday: 1, chase: 1, nextUp: 4, unplaced: 0 });
		expect(renderDigest(focus, "morning", "text").output).toBe(
			[
				"1 overdue · 1 due today · 1 to chase · 3 waiting on others",
				"Overdue (1)",
				"• Finish the funding review and restate the January target · Overdue 3 days",
				"Due today (1)",
				"• Close the Compound Bridge commercial response · Due today",
				"To chase (1)",
				"• Dated roadmap and agent settings note · Seyi is 5 days late",
				"Next up (3)",
				"• Send the terminal specifications to Ugo · Yours, from a meeting",
				"• Price incident support for Tjaart · Yours, from a meeting",
				"• Resolve the outstanding capital and ownership answers · Yours, from the daily brief",
				"+1 more of yours",
				"5 need a date or an owner",
				"1 new since yesterday",
				`Revision 44 · snapshot ${focus.snapshotId.slice(0, 8)}`,
			].join("\n"),
		);
	});
});
