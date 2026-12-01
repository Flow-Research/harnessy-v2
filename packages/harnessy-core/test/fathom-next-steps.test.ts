import { describe, expect, it } from "vitest";

import { dueFromPhrase, extractNextSteps, isOwnerName, NEXT_STEPS_MAX } from "../src/jarvis/fathom/next-steps.ts";

// Every name and commitment here is invented. 2026-11-30 is a Monday.
const MONDAY = "2026-11-30";
const LINK = "(https://fathom.video/share/example-token?tab=summary&timestamp=120.0)";
const linked = (text: string) => `[${text}]${LINK}`;
const rows = (markdown: string, day: string | null = MONDAY) =>
	extractNextSteps(markdown, day).map((step) => [step.owner, step.text]);

describe("extractNextSteps: owner forms", () => {
	it("reads owner bullets with nested commitments that are wrapped in links", () => {
		const summary = [
			"### Topics",
			"",
			`  - ${linked("**Budget:** The pilot budget is fixed.")}`,
			"",
			"### Next Steps",
			"",
			`  - ${linked("**Tunde:**")}`,
			`      - ${linked("Review the pilot report and the cost sheet; send comments by tomorrow.")}`,
			`      - ${linked("Book the `pilot-hall` room (2 hours); Kemi will pay.")}`,
			`  - ${linked("**Kemi:**")}`,
			`      - ${linked("Write the supplier process (order → delivery → invoice).")}`,
			`  - ${linked("**Bayo (Acme):**")}`,
			`      - ${linked("Prepare the stand for the fair on Wednesday.")}`,
			"",
			"## Action Items",
			"",
			"- [ ] Not a next step (owner: Kemi)",
		].join("\n");
		const steps = extractNextSteps(summary, MONDAY);
		expect(steps.map((step) => [step.owner, step.text, step.due, step.dueText, step.line])).toEqual([
			[
				"Tunde",
				"Review the pilot report and the cost sheet; send comments by tomorrow.",
				"2026-12-01",
				"by tomorrow",
				8,
			],
			["Tunde", "Book the pilot-hall room (2 hours); Kemi will pay.", null, null, 9],
			["Kemi", "Write the supplier process (order → delivery → invoice).", null, null, 11],
			["Bayo (Acme)", "Prepare the stand for the fair on Wednesday.", "2026-12-02", "on Wednesday", 13],
		]);
		expect(steps.every((step) => step.occurrence === 0)).toBe(true);
	});

	it("reads an owner and a commitment on one line, in bold, in a link or plain", () => {
		const summary = [
			"## Next steps",
			`- ${linked("**Ngozi:** Share the draft agenda with Femi.")}`,
			"- **Femi:** Confirm the venue.",
			"- Sade: Send the invoice.",
			`- **${linked("Ireti:** Create the shared folder.").slice(0)}`,
			"- Uche Obi & Sade: Hold a handover call.",
			"- Ngozi and Femi: Agree the budget.",
		].join("\n");
		expect(rows(summary)).toEqual([
			["Ngozi", "Share the draft agenda with Femi."],
			["Femi", "Confirm the venue."],
			["Sade", "Send the invoice."],
			["Ireti", "Create the shared folder."],
			["Uche Obi & Sade", "Hold a handover call."],
			["Ngozi and Femi", "Agree the budget."],
		]);
	});

	it("reads 'Name to do' and 'Name will do' and keeps the sentence", () => {
		const summary = [
			"### Next Steps",
			"- Ngozi to send the signed form to the bank.",
			"- Femi Ade will prepare the demo script.",
			"- Sade & Uche to review the contract.",
			"- Talk to the supplier about the delay.",
			"- Send to legal for a check.",
			"- We will meet again in January.",
			"- Thu, 3 Dec: Ireti to send the approved plan.",
		].join("\n");
		expect(rows(summary)).toEqual([
			["Ngozi", "Ngozi to send the signed form to the bank."],
			["Femi Ade", "Femi Ade will prepare the demo script."],
			["Sade & Uche", "Sade & Uche to review the contract."],
			[null, "Talk to the supplier about the delay."],
			[null, "Send to legal for a check."],
			[null, "We will meet again in January."],
			["Ireti", "Thu, 3 Dec: Ireti to send the approved plan."],
		]);
	});

	it("keeps a joined owner as one text and gives null when no owner is named", () => {
		const summary = [
			"### Next Steps",
			"  - **Ngozi & Femi:**",
			"      - Review the internal documents before they are shared.",
			"  - **[All:](https://fathom.video/share/example-token)**",
			"      - Join the planning call.",
			"  - Publish the meeting notes.",
			"  - **Timeline:**",
			"      - The second phase starts after the audit.",
		].join("\n");
		expect(rows(summary)).toEqual([
			["Ngozi & Femi", "Review the internal documents before they are shared."],
			["All", "Join the planning call."],
			[null, "Publish the meeting notes."],
			[null, "The second phase starts after the audit."],
		]);
	});

	it("treats a bullet under a commitment as detail, also when the commitment ends with a colon", () => {
		const summary = [
			"### Next Steps",
			"  - **Sade:**",
			"      - Ask the vendor to explain:",
			"          - The delivery time.",
			"          - The warranty terms.",
			"      - Share the answers with the team.",
			"  - Publish the notes.",
			"      - In the shared folder.",
		].join("\n");
		expect(rows(summary)).toEqual([
			["Sade", "Ask the vendor to explain"],
			["Sade", "Share the answers with the team."],
			[null, "Publish the notes."],
		]);
	});

	it("reads plain owner lines and ignores prose with no owner", () => {
		const summary = [
			"### Next Steps",
			"",
			"The team agreed the following.",
			"",
			"Ngozi:",
			"- Draft the letter.",
			"",
			"Femi will call the bank.",
		].join("\n");
		expect(rows(summary)).toEqual([
			["Ngozi", "Draft the letter."],
			["Femi", "Femi will call the bank."],
		]);
	});

	it("knows which short texts are names", () => {
		for (const name of [
			"Ada",
			"Ada Obi",
			"Ada O.",
			"Ada (Acme)",
			"Ada (Ward 4)",
			"Ada & Sam",
			"Ada and Sam Eze",
			"All",
			"Design Team",
		])
			expect(isOwnerName(name), name).toBe(true);
		for (const text of [
			"Timeline",
			"Follow-up",
			"Fri, 6 Nov",
			"Speaker 1",
			"the team",
			"Ada &",
			"Next",
			"Ada to send it",
		])
			expect(isOwnerName(text), text).toBe(false);
	});
});

describe("extractNextSteps: text", () => {
	it("removes links, bold, italics, a trailing timestamp and an action prefix", () => {
		const summary = [
			"### Next Steps",
			"- **ACTION ITEM:** Send the *final* [price list](https://example.com/list) to   Kemi (12:34)",
			"- Action item: Update the `README` file [00:45:10]",
			"- Call the bank before 9:00",
			"- Ok.",
			"- ",
			`- ${linked("")}`,
		].join("\n");
		expect(rows(summary)).toEqual([
			[null, "Send the final price list to Kemi"],
			[null, "Update the README file"],
			[null, "Call the bank before 9:00"],
		]);
	});

	it("stops at 30 items and cuts a long text on a word boundary", () => {
		const many = [
			"### Next Steps",
			...Array.from({ length: 40 }, (_, index) => `- Finish work package number ${index + 1}`),
		];
		const steps = extractNextSteps(many.join("\n"), MONDAY);
		expect(steps).toHaveLength(NEXT_STEPS_MAX);
		expect(steps[29]!.text).toBe("Finish work package number 30");
		const long = `### Next Steps\n- ${"Review the long supplier agreement ".repeat(12)}today`;
		const [cut] = extractNextSteps(long, MONDAY);
		expect(cut!.text.length).toBeLessThanOrEqual(300);
		expect(cut!.text.length).toBeGreaterThan(220);
		expect(cut!.text.endsWith("agreement") || cut!.text.endsWith("supplier") || /\w$/u.test(cut!.text)).toBe(true);
		expect(long.includes(`${cut!.text} `)).toBe(true);
	});

	it("counts a repeated text within one note", () => {
		const summary = [
			"### Next Steps",
			"- **Ngozi:**",
			"    - Follow up with the printer.",
			"- **Femi:**",
			"    - Follow up with the printer.",
			"    - follow up with the   printer.",
			"    - Pay the deposit.",
		].join("\n");
		expect(extractNextSteps(summary, MONDAY).map((step) => [step.owner, step.occurrence])).toEqual([
			["Ngozi", 0],
			["Femi", 1],
			["Femi", 2],
			["Femi", 0],
		]);
	});
});

describe("extractNextSteps: sections", () => {
	it("gives nothing for a summary with no Next Steps section", () => {
		expect(
			extractNextSteps("### Topics\n\n- **Ngozi:** Share the plan.\n\n### Decisions\n- Ship it.", MONDAY),
		).toEqual([]);
		expect(extractNextSteps("", MONDAY)).toEqual([]);
		expect(extractNextSteps("### Next Steps & Timeline\n- Ngozi: Share the plan.", MONDAY)).toEqual([]);
		expect(extractNextSteps("- **Next Steps:** Ngozi will share the plan.", MONDAY)).toEqual([]);
	});

	it("ends at the next heading of the same or a higher level, not at a lower one", () => {
		const summary = [
			"### Next Steps",
			"- First item here.",
			"#### This week",
			"- Second item here.",
			"### Risks",
			"- Not an item.",
			"## NEXT STEPS:",
			"- Third item here.",
			"## Action Items",
			"- [ ] Not an item either",
			"# Next Steps",
			"- Fourth item here.",
		].join("\n");
		expect(rows(summary).map((row) => row[1])).toEqual([
			"First item here.",
			"Second item here.",
			"Third item here.",
			"Fourth item here.",
		]);
	});

	it("reads a bold line and a bold bullet that say Next steps", () => {
		const bold = [
			"**Decisions**",
			"- Not an item.",
			"**Next steps:**",
			"- Ngozi: Send the form.",
			"**Risks**",
			"- Not an item.",
		];
		expect(rows(bold.join("\n"))).toEqual([["Ngozi", "Send the form."]]);
		const bullet = [
			"- **Topics:**",
			"  - Not an item.",
			"- **Next Steps:**",
			"  - Femi: Call the bank.",
			"- **Risks:**",
			"  - No.",
		];
		expect(rows(bullet.join("\n"))).toEqual([["Femi", "Call the bank."]]);
	});
});

describe("dueFromPhrase", () => {
	const due = (text: string, day: string | null = MONDAY) => dueFromPhrase(text, day)?.due ?? null;

	it("reads today and tomorrow from the meeting day", () => {
		expect(dueFromPhrase("Send comments by tomorrow.", MONDAY)).toEqual({
			due: "2026-12-01",
			dueText: "by tomorrow",
		});
		expect(due("Send the list tomorrow")).toBe("2026-12-01");
		expect(due("Send the list by EOD tomorrow")).toBe("2026-12-01");
		expect(due("Pay the fee today")).toBe(MONDAY);
		expect(due("Pay the fee by EOD today")).toBe(MONDAY);
		// Month end and year end.
		expect(due("Send it tomorrow", "2026-02-28")).toBe("2026-03-01");
		expect(due("Send it tomorrow", "2028-02-28")).toBe("2028-02-29");
		expect(due("Send it tomorrow", "2026-12-31")).toBe("2027-01-01");
		expect(due("Read tomorrow's agenda")).toBeNull();
		expect(due("Read today's notes")).toBeNull();
	});

	it("reads a weekday after by, on or this as the next such day", () => {
		expect(dueFromPhrase("Send the terms by Friday.", MONDAY)).toEqual({ due: "2026-12-04", dueText: "by Friday" });
		expect(due("Meet on Friday")).toBe("2026-12-04");
		expect(due("Ship this Friday")).toBe("2026-12-04");
		expect(due("Ship by EOD Friday")).toBe("2026-12-04");
		// The meeting's own weekday is 7 days later.
		expect(due("Report by Monday")).toBe("2026-12-07");
		expect(due("Report by Friday", "2026-12-04")).toBe("2026-12-11");
		// From other weekdays, across a month end and a year end.
		expect(due("Report by Monday", "2026-12-05")).toBe("2026-12-07");
		expect(due("Report by Sunday", "2026-12-05")).toBe("2026-12-06");
		expect(due("Report on Tuesday", "2026-12-06")).toBe("2026-12-08");
		expect(due("Report by Friday", "2026-12-30")).toBe("2027-01-01");
		expect(due("Report by Wed", "2026-11-26")).toBe("2026-12-02");
		// No lead word, or a vague one: no date.
		expect(due("Call for Tuesday morning")).toBeNull();
		expect(due("Report by next Friday")).toBeNull();
		expect(due("Prepare for Friday's review")).toBeNull();
	});

	it("reads next week as the Monday after and end of week as that Friday", () => {
		expect(dueFromPhrase("Prepare the demo for next week.", MONDAY)).toEqual({
			due: "2026-12-07",
			dueText: "next week",
		});
		expect(due("Demo next week", "2026-12-04")).toBe("2026-12-07");
		expect(due("Demo next week", "2026-12-06")).toBe("2026-12-07");
		expect(due("Demo next week", "2026-12-30")).toBe("2027-01-04");
		expect(due("Send it by end of week")).toBe("2026-12-04");
		expect(due("Send it by the end of the week", "2026-12-02")).toBe("2026-12-04");
		expect(due("Send it by EOW", "2026-12-04")).toBe("2026-12-04");
		expect(due("Send it by end-of-week", "2026-12-31")).toBe("2027-01-01");
		// On a weekend the Friday of that week has passed.
		expect(due("Send it by EOW", "2026-12-05")).toBeNull();
		expect(due("Send it by end of week", "2026-12-06")).toBeNull();
		expect(due("Send it early next week")).toBeNull();
		expect(due("Send it by the end of next week")).toBeNull();
		expect(due("Prepare next week's agenda")).toBeNull();
	});

	it("reads a month and a day as the next such day on or after the meeting", () => {
		expect(dueFromPhrase("Deliver the report (Dec 3).", MONDAY)).toEqual({ due: "2026-12-03", dueText: "Dec 3" });
		expect(due("Deliver it by 5 December")).toBe("2026-12-05");
		expect(due("Deliver it on the 5th of December")).toBe("2026-12-05");
		expect(due("Deliver it (due: December 5th)")).toBe("2026-12-05");
		expect(due("Deliver it on Nov 30")).toBe(MONDAY);
		expect(due("Deliver it by Jan 5")).toBe("2027-01-05");
		expect(due("Deliver it by Jan 5", "2026-12-31")).toBe("2027-01-05");
		expect(due("Deliver it by Dec 5, 2026")).toBe("2026-12-05");
		expect(due("Deliver it by 5 Jan 2027")).toBe("2027-01-05");
		expect(due("Deliver it by Feb 29", "2027-12-01")).toBe("2028-02-29");
		expect(due("Pick it up on Saturday, Dec 5")).toBe("2026-12-05");
		expect(due("Plan for May 4")).toBe("2027-05-04");
		// Not a real day, a past year, a far day, a month with a year only, a range: no date.
		expect(due("Deliver it by Feb 30")).toBeNull();
		expect(due("Deliver it by Feb 29")).toBeNull();
		expect(due("Deliver it by Dec 5, 2025")).toBeNull();
		expect(due("As in the Nov 3 letter")).toBeNull();
		expect(due("Scout events for December 2026 onward")).toBeNull();
		expect(due("Travel Dec 3-5")).toBeNull();
		expect(due("We may 5 times retry")).toBeNull();
	});

	it("reads an ISO date and refuses a day that does not exist", () => {
		expect(dueFromPhrase("Confirm by 2026-12-09.", MONDAY)).toEqual({ due: "2026-12-09", dueText: "2026-12-09" });
		expect(due("Confirm by 2026-12-09", null)).toBe("2026-12-09");
		expect(due("Confirm by 2026-02-30")).toBeNull();
		expect(due("As agreed on 2026-11-01")).toBeNull();
	});

	it("gives no date for a phrase it does not know, and never guesses", () => {
		for (const text of [
			"Send the plan soon",
			"Send the plan early next month",
			"Ship in Q1",
			"Reply in two weeks",
			"Pay on the 5th",
			"Finish this week",
			"Finish by the weekend",
			"Send it tonight",
			"Send it ASAP",
			"Reply by 12/5",
			"Sync on 5 key points",
		])
			expect(due(text), text).toBeNull();
		// Two phrases that name different days.
		expect(due("Meet on Monday, Dec 7, or Thursday, Dec 10")).toBeNull();
		expect(due("Send it by Friday next week")).toBeNull();
		// Two phrases that name one day.
		expect(due("Send it by Friday, Dec 4")).toBe("2026-12-04");
		// Without a meeting day only an ISO date counts.
		expect(due("Send it by Friday", null)).toBeNull();
		expect(due("Send it by Friday", "2026-13-45")).toBeNull();
	});
});
