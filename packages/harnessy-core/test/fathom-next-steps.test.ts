import { describe, expect, it } from "vitest";

import {
	dueFromPhrase,
	extractNextSteps,
	isOwnerName,
	NEXT_STEPS_LINE_MAX,
	NEXT_STEPS_MAX,
	NEXT_STEPS_SECTION_LINES_MAX,
	NEXT_STEPS_SUMMARY_CHARS_MAX,
	NEXT_STEPS_SUMMARY_LINES_MAX,
} from "../src/jarvis/fathom/next-steps.ts";
import { ownersCompatible, sameCommitment } from "../src/jarvis/tasks/meeting-followups.ts";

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

	it("keeps a sentence that ends with a colon, and an owner across a wrapped line", () => {
		const summary = [
			"### Next Steps",
			"- Send these three files to the bank:",
			"    - The audit report.",
			"- Ngozi to prepare:",
			"    - The slides.",
			"- Send the two forms to the school office:",
			"- **Femi:**",
			"    - Review the report and",
			"      send comments to the team.",
			"    - Register the new address.",
		].join("\n");
		expect(rows(summary)).toEqual([
			[null, "Send these three files to the bank"],
			["Ngozi", "Ngozi to prepare"],
			[null, "Send the two forms to the school office"],
			["Femi", "Review the report and"],
			["Femi", "Register the new address."],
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
			"Ireti",
			"Ireti Bassey",
			"Ireti B.",
			"B. Ireti Bassey",
			"Ireti (Lagos office)",
			"Ireti (Floor 2)",
			"Ireti + Uche",
			"Ireti / Uche Bassey",
			"Everyone",
			"Finance Team",
			// A day or a month with a second name is a person.
			"Sunday Adeyemi",
			"May Okafor",
			"April Jones",
			"Friday Okon & June Eze",
			"Jan Wit",
		])
			expect(isOwnerName(name), name).toBe(true);
		for (const text of [
			"Deadlines",
			"Follow-ups",
			"Tue, 8 Dec",
			"Room 4",
			"our team",
			"Ireti +",
			"& Uche",
			// A day or a month alone, also on one side of "&".
			"Friday",
			"May",
			"Sept",
			"Ireti & Friday",
			"May Timeline",
			// Label words in any place.
			"Housekeeping",
			"Open Items",
			"Parking Lot",
			"Hiring Reminders",
			"Outstanding",
			"Team Wins",
			"Admin",
			"General Logistics",
			// Initials alone name nobody.
			"T. B. D.",
			"N. A.",
			"Ireti to call them",
		])
			expect(isOwnerName(text), text).toBe(false);
	});

	it("always reads a known name as an owner", () => {
		const known = new Set(["may", "ops desk", "room 4 crew"]);
		for (const name of ["May", " may ", "Ops  Desk", "Room 4 Crew"])
			expect(isOwnerName(name, false, known), name).toBe(true);
		expect(isOwnerName("June", false, known)).toBe(false);
		const summary = [
			"### Next Steps",
			"- **May:**",
			"    - Send the rota.",
			"- Room 4 Crew: Move the desks.",
			"- **June:**",
			"    - Order the paper.",
			"- **Hiring:**",
			"    - Call the two people.",
		].join("\n");
		const read = (knownNames?: ReadonlyArray<string>) =>
			extractNextSteps(summary, MONDAY, { knownNames }).map((step) => [step.owner, step.text]);
		expect(read()).toEqual([
			[null, "Send the rota."],
			[null, "Room 4 Crew: Move the desks."],
			[null, "Order the paper."],
			[null, "Call the two people."],
		]);
		expect(read(["May", "Room 4 Crew", ""])).toEqual([
			["May", "Send the rota."],
			["Room 4 Crew", "Move the desks."],
			[null, "Order the paper."],
			[null, "Call the two people."],
		]);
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
		// "Next steps" inside a longer title or a sentence opens no section.
		expect(extractNextSteps("### Align on the next steps for the pilot\n- Ngozi: Share the plan.", MONDAY)).toEqual(
			[],
		);
		expect(extractNextSteps("### Next steps were not agreed in this long call\n- Ngozi: Share it.", MONDAY)).toEqual(
			[],
		);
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

	it("reads other spellings of the title", () => {
		for (const title of [
			"### Next Steps & Timeline",
			"## Next Step",
			"## Next Steps and Owners",
			"## 🚀 Next Steps",
			"## Next Steps: owners",
			"## Next Steps (this week)",
			"**Next Steps**",
			"**Next Steps & Owners:**",
		])
			expect(rows(`${title}\n- Ngozi: Share the plan.`), title).toEqual([["Ngozi", "Share the plan."]]);
		// Other words before "Next Steps" name a different section.
		for (const title of [
			"## Roadmap & Next Steps",
			"## Recommended Next Steps",
			"## Action Items & Next Steps",
			"## Next Stepsons",
			"**Plan and Next Steps**",
		])
			expect(rows(`${title}\n- Ngozi: Share the plan.`), title).toEqual([]);
		// A bullet with a commitment after the colon is not a title, so it opens no section and hides nothing.
		expect(rows("- **Next Steps:** Ngozi sends it\n  - Femi: Call the bank.")).toEqual([]);
	});

	it("refuses a label or a possessive as an owner and keeps the items with no owner", () => {
		for (const text of [
			"Ada's Team",
			"Ada’s Team",
			"Project Timeline",
			"Budget",
			"Launch Plan",
			"Key Risks",
			"Ada Goals",
		])
			expect(isOwnerName(text), text).toBe(false);
		for (const text of ["David A.", "Ada O. Obi", "Design Team"]) expect(isOwnerName(text), text).toBe(true);
		const summary = [
			"### Next Steps",
			"- **Ada's Team:**",
			"    - Send the signed form.",
			"- **Project Timeline:**",
			"    - Fix the start day.",
			"- Budget: send the numbers to the bank.",
			"- Ada's lawyer to send the contract.",
		].join("\n");
		expect(rows(summary)).toEqual([
			[null, "Send the signed form."],
			[null, "Fix the start day."],
			[null, "Budget: send the numbers to the bank."],
			[null, "Ada's lawyer to send the contract."],
		]);
	});

	it("keeps an owner from a bold line with no colon, and bullets after text in a list", () => {
		const bold = [
			"**Next Steps**",
			"**Ngozi Ade**",
			"- Send the form.",
			"**Femi:**",
			"- Call the bank.",
			"**Risks**",
			"- No.",
		];
		expect(rows(bold.join("\n"))).toEqual([
			["Ngozi Ade", "Send the form."],
			["Femi", "Call the bank."],
		]);
		const list = ["- **Next Steps**", "  - Sade: Pay the deposit", "and send the receipt.", "  - Review the plan"];
		expect(rows(list.join("\n"))).toEqual([
			["Sade", "Pay the deposit"],
			[null, "Review the plan"],
		]);
	});

	it("keeps a short line that ends with a colon when no bullet is below it", () => {
		const summary = [
			"### Next Steps",
			"- Renew domain:",
			"- Send the contract:",
			"- Timeline:",
			"    - The audit starts after the fair.",
			"- **Ngozi:**",
			"    - Pricing:",
			"- **Femi:**",
			"- Open points:",
		].join("\n");
		expect(rows(summary)).toEqual([
			[null, "Renew domain"],
			[null, "Send the contract"],
			[null, "The audit starts after the fair."],
			["Ngozi", "Pricing"],
			[null, "Open points"],
		]);
	});

	it("removes a checkbox mark and keeps the item open", () => {
		expect(rows("### Next Steps\n- [x] Ngozi: Send the form.\n- [ ] Call the bank.")).toEqual([
			["Ngozi", "Send the form."],
			[null, "Call the bank."],
		]);
	});

	it("names no owner before 'to' or 'will' when the next word is not an action", () => {
		const lines = [
			"Access to staging is needed by the new team.",
			"Unable to attend the review.",
			"Migration to the new cluster.",
			"Ready to ship the release.",
			"NDA to be signed by the vendor.",
			"Migration will finish in the evening.",
		];
		expect(rows(["### Next Steps", ...lines.map((line) => `- ${line}`)].join("\n"))).toEqual(
			lines.map((line) => [null, line]),
		);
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
		// A day that describes a thing is not a deadline. A short day name counts only after "by".
		expect(due("Report on Tuesday meeting outcomes")).toBeNull();
		expect(due("Work on sun protection")).toBeNull();
		expect(due("Decide on Sat nav rollout")).toBeNull();
		expect(due("Send the notes from today call")).toBeNull();
		expect(due("Prepare for tomorrow meeting")).toBeNull();
		expect(due("Meet on Friday afternoon")).toBe("2026-12-04");
		// At a meeting on that same day of the week, "EOD" or "today" means that day. Without them: 7 days later.
		expect(due("Send it by EOD Friday", "2026-12-04")).toBe("2026-12-04");
		expect(due("Send it by COB Friday", "2026-12-04")).toBe("2026-12-04");
		// "EOD" after the day name is the same.
		expect(due("Send it by Wednesday EOD", "2026-12-02")).toBe("2026-12-02");
		expect(due("Send it by Wednesday, end of day", "2026-12-02")).toBe("2026-12-02");
		expect(due("Send it on Wednesday COB", "2026-12-02")).toBe("2026-12-02");
		expect(due("Send it by Wednesday evening", "2026-12-02")).toBe("2026-12-09");
		expect(due("Send it by Thursday EOD", "2026-12-02")).toBe("2026-12-03");
		expect(due("Send it by end of day Friday", "2026-12-04")).toBe("2026-12-04");
		expect(due("Send it today, by Friday", "2026-12-04")).toBe("2026-12-04");
		expect(due("Send it by Friday", "2026-12-04")).toBe("2026-12-11");
		expect(due("Send it by EOD Friday", "2026-12-03")).toBe("2026-12-04");
		// A day and a month next to the day of the week give the date, and the two must agree.
		expect(dueFromPhrase("Send it by Tue 8 Dec.", MONDAY)).toEqual({ due: "2026-12-08", dueText: "by Tue 8 Dec" });
		expect(due("Send it by Wed 9 Dec")).toBe("2026-12-09");
		expect(due("Send it by Wednesday, December 9th")).toBe("2026-12-09");
		expect(due("Send it on Wednesday the 9th of December")).toBe("2026-12-09");
		expect(due("Send it by Tue 9 Dec")).toBeNull();
		expect(due("Send it on Friday, Dec 9")).toBeNull();
		expect(due("Send it (Thursday, Dec 9)")).toBeNull();
		expect(due("Send it Dec 9 (Wednesday)")).toBe("2026-12-09");
		expect(due("Send it Dec 9 (Thursday)")).toBeNull();
		// A negation in the clause, or "after" before the date: not a deadline.
		expect(due("Do not post the minutes on Thursday")).toBeNull();
		// "after" earlier in the same clause: the day belongs to the other thing.
		expect(due("Send the notes after the review on Friday")).toBeNull();
		expect(due("Call the bank after the audit, on Dec 9")).toBe("2026-12-09");
		expect(due("After the audit, send the notes by Friday")).toBe("2026-12-04");
		expect(due("Meet again after lunch tomorrow")).toBeNull();
		// Two days joined by "or".
		expect(due("Send it by Friday or Monday")).toBeNull();
		expect(due("Send it on Tuesday or on Thursday")).toBeNull();
		expect(due("Send it by Dec 3 or Dec 4")).toBeNull();
		expect(due("Send it tomorrow or next week")).toBeNull();
		expect(due("Send it by Friday or sooner")).toBe("2026-12-04");
		expect(due("Send the plan or the draft by Friday")).toBe("2026-12-04");
		// Two days joined by "and" or "&", also when the second day has no "by" or "on".
		expect(dueFromPhrase("Hold reviews on Tuesday and Thursday.", MONDAY)).toBeNull();
		expect(dueFromPhrase("Deliver by Dec 3 and 4.", MONDAY)).toBeNull();
		expect(due("Hold reviews on Tuesday & Thursday")).toBeNull();
		expect(due("Send it tomorrow and on Friday")).toBeNull();
		// An "and" that joins no second day leaves the date.
		expect(due("Send the terms and the pricing by Friday.")).toBe("2026-12-04");
		expect(due("Send the terms by Friday and decide on the pricing")).toBe("2026-12-04");
		expect(due("Send the terms by Friday or decide on the pricing")).toBe("2026-12-04");
		expect(due("Don't publish before Dec 5")).toBeNull();
		expect(due("Publish not before Dec 5")).toBeNull();
		expect(due("Publish after Dec 5")).toBeNull();
		expect(due("Publish no earlier than Dec 5")).toBeNull();
		expect(due("Wait until after Dec 5")).toBeNull();
		expect(due("Never send drafts by tomorrow")).toBeNull();
		expect(due("Do not wait; send it by Friday")).toBe("2026-12-04");
		expect(due("If the form is not ready, send the draft by Friday")).toBe("2026-12-04");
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
		expect(due("Send it by the end of the week after next")).toBeNull();
		// A day of the week next to "next week" is that day of next week.
		expect(dueFromPhrase("Send the plan next week (Wednesday).", MONDAY)).toEqual({
			due: "2026-12-09",
			dueText: "next week (Wednesday",
		});
		expect(due("Send the plan next week (Thursday)")).toBe("2026-12-10");
		expect(due("Send the plan next week on Thursday")).toBe("2026-12-10");
		expect(due("Meet Tuesday next week")).toBe("2026-12-08");
		expect(due("Meet Tuesday, next week")).toBe("2026-12-08");
		expect(due("Send it by Friday next week")).toBe("2026-12-11");
		expect(due("Send it on Sunday next week")).toBe("2026-12-13");
		expect(due("Send it next week, Monday", "2026-12-04")).toBe("2026-12-07");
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
		// A month and a day inside a sentence, with no lead word and no end of clause, is a description.
		expect(due("Reach May 1,000 users")).toBeNull();
		expect(due("Hire Mar 3 engineers")).toBeNull();
		expect(due("Share details for the Dec 20 conference with the team")).toBeNull();
		expect(due("Send the Dec 20 conference details by Friday")).toBe("2026-12-04");
		expect(due("Fix the hosting issue. (Due: Dec 3, 9 a.m.)")).toBe("2026-12-03");
		expect(due("Review the copy on Monday, Dec 7, and send comments")).toBe("2026-12-07");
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
		expect(due("Send it by Friday or by Monday")).toBeNull();
		// Two phrases that name one day.
		expect(due("Send it by Friday, Dec 4")).toBe("2026-12-04");
		// Without a meeting day only an ISO date counts.
		expect(due("Send it by Friday", null)).toBeNull();
		expect(due("Send it by Friday", "2026-13-45")).toBeNull();
	});
});

describe("extractNextSteps: untrusted input", () => {
	// The summary text comes from outside. Each case must end fast and must not throw.
	const LIMIT_MS = 200;
	const timed = <T>(run: () => T): T => {
		const start = performance.now();
		const result = run();
		expect(performance.now() - start).toBeLessThan(LIMIT_MS);
		return result;
	};
	const wrap = (line: string) =>
		["### Next Steps", "- Ngozi: First real item.", line, "- Femi: Last real item."].join("\n");
	const realItems = [
		["Ngozi", "First real item."],
		["Femi", "Last real item."],
	];

	it("skips a very long line of spaces and hashes, as a heading, a bullet or text", () => {
		for (const line of [
			`## ${" #".repeat(50_000)}`,
			`##${" ".repeat(100_000)}x`,
			`${"# ".repeat(50_000)}`,
			`- ${" #".repeat(50_000)}`,
			`${" ".repeat(100_000)}#`,
			`- ${" ".repeat(100_000)}\u2028x`,
		])
			expect(timed(() => rows(wrap(line)))).toEqual(realItems);
		// The same shapes at the longest length that is still read.
		for (const line of [
			`## ${" #".repeat(NEXT_STEPS_LINE_MAX / 2 - 2)}`,
			`- ${" #".repeat(NEXT_STEPS_LINE_MAX / 2 - 2)}`,
			`- ${" ".repeat(NEXT_STEPS_LINE_MAX - 4)}\u2028x`,
			" ".repeat(NEXT_STEPS_LINE_MAX),
		])
			expect(() => timed(() => rows(wrap(line)))).not.toThrow();
		// Closing hashes are cut from a heading, also many of them.
		expect(rows(`## Next Steps ${"#".repeat(500)}   \n- Ngozi: First real item.`)).toEqual([realItems[0]]);
	});

	it("skips or reads fast a long line of brackets and stars", () => {
		for (const unit of ["[(*", "](", "[", "**", "](https://x", " *a", "[a](", "(owner: "]) {
			expect(timed(() => rows(wrap(`- ${unit.repeat(Math.ceil(100_000 / unit.length))}`)))).toEqual(realItems);
			const read = timed(() => rows(wrap(`- ${unit.repeat(Math.floor((NEXT_STEPS_LINE_MAX - 2) / unit.length))}`)));
			expect(read[0]).toEqual(realItems[0]);
			expect(read.at(-1)).toEqual(realItems[1]);
			expect(read.length).toBeLessThanOrEqual(3);
			for (const [, text] of read) expect((text as string).length).toBeLessThanOrEqual(300);
		}
	});

	it("reads fast a line of repeated owner words", () => {
		for (const unit of [
			"a and ",
			"A and ",
			"Ada & ",
			"Ada Obi ",
			"Ada to ",
			"by on this by ",
			"Dec 5 by Friday next week ",
		]) {
			expect(timed(() => rows(wrap(`- ${unit.repeat(Math.ceil(100_000 / unit.length))}`)))).toEqual(realItems);
			const line = unit.repeat(Math.floor((NEXT_STEPS_LINE_MAX - 2) / unit.length));
			const read = timed(() => extractNextSteps(wrap(`- ${line}`), MONDAY));
			expect(read).toHaveLength(3);
			expect(read[1]!.text.length).toBeLessThanOrEqual(300);
			expect(read[1]!.owner === null || read[1]!.owner.length <= 64).toBe(true);
		}
		expect(timed(() => dueFromPhrase("by ".repeat(40_000), MONDAY))).toBeNull();
		expect(timed(() => dueFromPhrase(`by${" ".repeat(100_000)}Friday`, MONDAY))).toBeNull();
		expect(timed(() => isOwnerName("A and ".repeat(20_000)))).toBe(false);
		const long = { text: "a and ".repeat(20_000), owner: `${"(".repeat(50_000)}Ada` };
		expect(timed(() => sameCommitment(long, { text: "Send the list", owner: "Ada" }))).toBe(false);
		// A first name and a text that starts with it can be one person. Only the time matters here.
		expect(timed(() => ownersCompatible(long.owner, "Ada & ".repeat(20_000)))).toBe(true);
		expect(timed(() => ownersCompatible(long.owner, "Sam & ".repeat(20_000)))).toBe(false);
	});

	it("reads deeply nested bullets and many group lines without a slow pass", () => {
		const nested = [
			"### Next Steps",
			...Array.from({ length: 1500 }, (_, depth) => `${" ".repeat(depth)}- Ada${depth}:`),
		];
		// Sixteen group lines are open at most. The next one is read as a commitment, and deeper bullets are its detail.
		expect(timed(() => rows(nested.join("\n")))).toEqual([[null, "Ada16"]]);
		const names = [
			"### Next Steps",
			...Array.from({ length: 4000 }, (_, depth) => `${" ".repeat(depth % 1900)}- Ada:`),
		];
		expect(timed(() => rows(`${names.join("\n")}\n`))).toEqual([]);
		const deep = [
			"### Next Steps",
			"- Ngozi:",
			...Array.from({ length: 300 }, (_, depth) => `${"  ".repeat(depth + 1)}- Step at depth ${depth}`),
		];
		// The first bullet is the commitment. Each deeper bullet is detail of the one above it.
		expect(timed(() => rows(deep.join("\n")))).toEqual([["Ngozi", "Step at depth 0"]]);
	});

	it("cuts a huge summary and still returns the items before the cut", () => {
		const filler = Array.from(
			{ length: 30_000 },
			(_, index) => `Line ${index} of a long summary with some more words in it.`,
		);
		const late = ["### Next Steps", "- Femi: Too far down to be read."];
		const early = ["### Next Steps", "- Ngozi: First real item.", "### Topics"];
		const huge = [...early, ...filler, ...late].join("\n");
		expect(huge.length).toBeGreaterThan(NEXT_STEPS_SUMMARY_CHARS_MAX * 5);
		expect(timed(() => rows(huge))).toEqual([realItems[0]]);
		// Many short lines: only the first 5,000 lines are read.
		const short = [...early, ...Array.from({ length: NEXT_STEPS_SUMMARY_LINES_MAX }, () => "x"), ...late].join("\n");
		expect(short.length).toBeLessThan(NEXT_STEPS_SUMMARY_CHARS_MAX);
		expect(timed(() => rows(short))).toEqual([realItems[0]]);
		// One section is read for 400 lines.
		const section = [
			"### Next Steps",
			"- Ngozi: First real item.",
			...Array.from({ length: NEXT_STEPS_SECTION_LINES_MAX }, () => "Some prose with no owner."),
			"- Femi: Below the section limit.",
			"### Next Steps",
			"- Sade: A later section is read again.",
		].join("\n");
		expect(timed(() => rows(section))).toEqual([realItems[0], ["Sade", "A later section is read again."]]);
		// A cut in the middle of a line, and a summary of one character repeated: no throw.
		expect(() =>
			timed(() => rows(`### Next Steps\n- Ngozi: First real item.\n${"- Femi: x".repeat(40_000)}`)),
		).not.toThrow();
		expect(timed(() => rows("#".repeat(1_000_000)))).toEqual([]);
		expect(timed(() => rows("\n".repeat(1_000_000)))).toEqual([]);
		expect(timed(() => rows(`### Next Steps\n${"- Ngozi: Send the same form.\n".repeat(50_000)}`))).toHaveLength(
			NEXT_STEPS_MAX,
		);
	});
});
