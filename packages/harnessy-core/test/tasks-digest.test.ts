import { describe, expect, it } from "vitest";

import { buildFocus, type FocusSlot, renderDigest, renderFocusText } from "../src/jarvis/tasks/index.ts";
import { realisticStore, storedTask, storeOf } from "./support/tasks-focus-fixture.ts";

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
				"Next up (4)",
				"• Book the venue · Due tomorrow",
				"• Draft the hiring plan · Yours, from a meeting",
				"• Read the audit report · Yours, from the daily brief",
				"+1 more",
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
			summary: "1 due today still open · 1 due tomorrow · 2 to chase",
		});
		// A candidate date for tomorrow and another person's item are not "due tomorrow".
		const other = text(
			[
				storedTask(1, { due: "2026-12-02", dueAuthority: "candidate" }),
				storedTask(2, { owner: "Seyi", due: "2026-12-02" }),
			],
			"evening",
		);
		expect(other).toMatchObject({ empty: true, summary: "Nothing open for today or tomorrow" });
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

	it("json: the digest fields and the whole focus result", () => {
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
					focus,
				}),
			),
		);
		expect(digest.text).toBe(renderDigest(focus, "evening", "text").output);
	});

	it("gives a readable morning text for a store like the real one", () => {
		const focus = buildFocus(realisticStore(), at, { ownerNames: ["Julian Duru", "julian"] });
		expect(renderDigest(focus, "morning", "text").output).toBe(
			[
				"Nothing overdue, due today or to chase",
				"Next up (6)",
				"• Send the terminal specifications to Ugo · Yours, from a meeting",
				"• Price incident support for Tjaart · Yours, from a meeting",
				"• Finish the funding review and restate the January target · Yours, from the daily brief",
				"+3 more",
				"6 need a date or an owner",
				"1 new since yesterday",
				`Revision 41 · snapshot ${focus.snapshotId.slice(0, 8)}`,
			].join("\n"),
		);
		expect(renderDigest(focus, "midday", "text").empty).toBe(true);
	});
});
