import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { readFathomNoteForCapture } from "../src/jarvis/fathom/host.ts";
import { importRecentFathomNotes, parseFathomNote } from "../src/jarvis/fathom/import-notes.ts";
import { isFathomNoteFingerprint, meetingFollowupPlan } from "../src/jarvis/tasks/meeting-followups.ts";

// Every name and text here is invented. The generator is seeded, so a failure names its case.
const root = mkdtempSync(join(tmpdir(), "harnessy-note-roundtrip-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const random = (seed: number) => {
	let state = seed >>> 0;
	return (): number => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = Math.imul(state ^ (state >>> 15), 1 | state);
		value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
};

const TITLES = [
	"Clinic rota review",
	"# Heading in a title",
	"## Metadata",
	"Next Steps",
	"**Bold** [link](https://example.com/a) and `code`",
	"Plan\n- Fingerprint: fathom:9:2026-01-01T00:00:00Z",
	"Plan\r\n## Executive Summary\r\n- Recorded By: Somebody Else",
	"  spaced   out  ",
	"Zero​width\u0007bell‮flip",
	"",
	"x".repeat(400),
	"Ward 4 (night) — rota & cover: week 49",
];
const NAMES = [
	"Tunde Bello",
	"Kemi (Ward 4)",
	"O'Neil, Sade (Ops)",
	"Bayo\nEze",
	"A (owner: B)",
	"(owner: x)",
	"",
	"Sam\tLee",
	"Ngozi & Femi",
	"Ireti)",
	"y".repeat(90),
];
const ACTION_TEXTS = [
	"Call the agency about cover",
	"Send it (owner: finance)",
	"Decide who is (owner: TBD)",
	"Check the list (two pages)",
	"Empty mark (owner: )",
	"Open bracket (owner: nobody",
	"Trail  spaces ",
	"Line\nbreak in the text",
	"",
	"- [x] looks like a done item",
	"## Action Items",
	"Order 3 tents by Friday (owner: Kemi (Ward 4)) (owner: Sam)",
	"z".repeat(350),
	"Ends with a bracket)",
];
const SUMMARY_LINES = [
	"## Meeting Purpose",
	"[Plan the rota.](https://fathom.video/share/tok-1?tab=summary&timestamp=3.0)",
	"## Next Steps",
	"### Next Steps",
	"## Action Items",
	"## Metadata",
	"## Executive Summary",
	"- [ ] A checkbox line in the summary",
	"  - [**Tunde:**](https://fathom.video/share/tok-1?tab=summary&timestamp=9.0)",
	"      - [Check the December rota; send changes by tomorrow.](https://fathom.video/share/tok-1?tab=summary&timestamp=10.0)",
	"  - **Kemi (Ward 4):** Order the new name badges by Friday.",
	"- Sade to print the rota for the notice board.",
	"- Fingerprint: fathom:1:2026-11-30T00:00:00Z",
	"- Recorded By: Somebody Else",
	"<!-- Imported by Harnessy V2 from x. -->",
	"- Budget:",
	"    - Send the numbers on Dec 9.",
	"",
	"Text with a\rcarriage return and a line separator",
	"**Next steps:**",
	"- Call the agency about cover",
];
const SHARE_URLS = [
	"https://fathom.video/share/tok-1",
	"https://fathom.video/calls/123",
	"https://example.com/share/tok-1",
	"https://fathom.video/share/tok 1",
	"https://fathom.video/share/tok-1\n- Recorded By: Forged Name",
	"http://fathom.video/share/tok-1",
	undefined,
	7,
];
const IDS = [501, 502, 77, "123456", "rec-abc", "12\n- Fingerprint: fathom:1:2026-11-30T00:00:00Z"];
const CREATED = [
	"2026-11-30T11:02:03Z",
	"2026-11-30T11:02:03.123Z",
	"2026-11-30T12:02:03+01:00",
	undefined,
	"not a time",
];

const NOW = new Date("2026-11-30T13:00:00Z");
const OPTIONS = { ownerNames: ["Tunde Bello"], loginName: null } as const;

const payloadFor = (seed: number) => {
	const next = random(seed);
	const pick = <T>(values: ReadonlyArray<T>): T => values[Math.floor(next() * values.length)]!;
	// Most cases get a standard fingerprint, so most cases test the equality.
	const standard = next() < 0.8;
	const actions = Array.from({ length: Math.floor(next() * 6) }, () => ({
		description: pick(ACTION_TEXTS),
		completed: next() < 0.25,
		...(next() < 0.6 ? { assignee: { name: pick(NAMES) } } : next() < 0.5 ? { assignee: null } : {}),
	}));
	return {
		recording_id: standard ? pick([501, 502, 77, "123456"]) : pick(IDS),
		created_at: standard ? pick(CREATED.slice(0, 3)) : pick(CREATED),
		meeting_title: pick(TITLES),
		recording_start_time: "2026-11-30T10:00:00Z",
		share_url: pick(SHARE_URLS),
		...(next() < 0.7
			? { recorded_by: { name: pick(NAMES), email: pick(["tunde@example.com", "other@example.com", ""]) } }
			: {}),
		calendar_invitees: Array.from({ length: Math.floor(next() * 4) }, () => ({ name: pick(NAMES) })),
		...(next() < 0.85
			? {
					default_summary: {
						markdown_formatted: Array.from({ length: Math.floor(next() * 14) }, () => pick(SUMMARY_LINES)).join(
							next() < 0.2 ? "\r\n" : "\n",
						),
					},
				}
			: {}),
		...(next() < 0.85 ? { action_items: actions } : {}),
	};
};

const importOne = (seed: number, ownerEmails?: ReadonlyArray<string>) => {
	const dir = join(root, String(seed), ownerEmails === undefined ? "a" : "b");
	const inboxRoot = join(dir, "inbox");
	mkdirSync(join(inboxRoot, "research", "pending"), { recursive: true });
	const payload = payloadFor(seed);
	writeFileSync(
		join(inboxRoot, "research", "pending", "one.json"),
		JSON.stringify({
			version: 1,
			verified: true,
			account: "research",
			source: "fathom-api",
			fetchedAt: NOW.toISOString(),
			payload,
		}),
	);
	const receipt = importRecentFathomNotes({
		inboxRoot,
		sourceRoot: join(dir, "meetings"),
		project: seed % 5 === 0 ? " clinic\nrota " : "clinic",
		now: NOW,
		...(ownerEmails === undefined ? {} : { ownerEmails: () => ownerEmails }),
	});
	return { payload, note: receipt.notes[0], receipt };
};

describe("a note that the poll writes reads back as the same follow-ups", () => {
	it("gives the same batch from the poll and from the written file, for 400 generated payloads", () => {
		let compared = 0;
		let refused = 0;
		for (let seed = 1; seed <= 400; seed += 1) {
			const { note, payload } = importOne(seed);
			expect(note, `seed ${seed}`).toBeDefined();
			const content = readFileSync(note!.path, "utf8");
			// One title line, one metadata section, and no metadata line that the payload wrote by a line break.
			const lines = content.split("\n");
			expect(lines[0]!.startsWith("# "), `seed ${seed}`).toBe(true);
			expect(
				lines.filter((line) => line === "## Metadata"),
				`seed ${seed}`,
			).toHaveLength(1);
			expect(
				lines.filter((line) => line === "## Executive Summary"),
				`seed ${seed}`,
			).toHaveLength(1);
			const metadata = lines.slice(lines.indexOf("## Metadata") + 1, lines.indexOf("## Executive Summary"));
			for (const key of ["Fingerprint", "Recorded By", "Recording", "Date", "Participants"])
				expect(
					metadata.filter((line) => line.startsWith(`- ${key}: `)).length,
					`seed ${seed} ${key}`,
				).toBeLessThanOrEqual(1);
			expect(
				metadata.every((line) => line === "" || line.startsWith("- ")),
				`seed ${seed}`,
			).toBe(true);
			const read = readFathomNoteForCapture(note!.path);
			if (!isFathomNoteFingerprint(note!.fingerprint)) {
				// A fingerprint that is not `fathom:<digits>:<ISO time>`: the file is not read again at all.
				expect(read, `seed ${seed}`).toBeNull();
				refused += 1;
				continue;
			}
			expect(read, `seed ${seed} ${JSON.stringify(payload).slice(0, 300)}`).not.toBeNull();
			const fromPoll = meetingFollowupPlan(note!, OPTIONS);
			const fromFile = meetingFollowupPlan(read!, OPTIONS);
			expect(fromFile.batch, `seed ${seed}`).toEqual(fromPoll.batch);
			expect(fromFile.duplicates, `seed ${seed}`).toEqual(fromPoll.duplicates);
			expect(fromFile.completed, `seed ${seed}`).toEqual(fromPoll.completed);
			expect(fromFile.dueText, `seed ${seed}`).toEqual(fromPoll.dueText);
			expect([read!.recorder ?? null, read!.title, read!.date, read!.fingerprint], `seed ${seed}`).toEqual([
				note!.recorder,
				note!.title,
				note!.date,
				note!.fingerprint,
			]);
			// The older batch shape reads back the same too.
			expect(meetingFollowupPlan(read!, { ...OPTIONS, nextSteps: false }).batch, `seed ${seed}`).toEqual(
				meetingFollowupPlan(note!, { ...OPTIONS, nextSteps: false }).batch,
			);
			compared += 1;
		}
		expect(compared).toBeGreaterThan(250);
		expect(refused).toBeGreaterThan(10);
	});

	it("takes the recorder as the user only when the email is the user's, or when no email is known", () => {
		const seen = new Set<string>();
		for (let seed = 1; seed <= 120; seed += 1) {
			const { payload } = importOne(seed);
			const by = (payload as { recorded_by?: { name: string; email: string } }).recorded_by;
			const name =
				by?.name
					.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
					.replace(/\s+/gu, " ")
					.trim()
					.slice(0, 64) ?? "";
			const checked = importOne(seed, ["Tunde@Example.com", " "]);
			const expected = name.length === 0 ? "none" : by!.email === "tunde@example.com" ? "verified" : "other";
			expect(checked.note!.recorderCheck, `seed ${seed}`).toBe(expected);
			expect(checked.note!.recorder, `seed ${seed}`).toBe(expected === "verified" ? name : null);
			expect(checked.receipt.recorderAssumed).toBe(0);
			// A colleague's name is not written to the metadata, so a later capture-note does not read it as the user.
			const text = readFileSync(checked.note!.path, "utf8");
			const metadata = text.slice(0, text.indexOf("\n## Executive Summary"));
			expect(metadata.includes("\n- Recorded By: "), `seed ${seed}`).toBe(expected === "verified");
			expect(parseFathomNote(text)?.recorder ?? null, `seed ${seed}`).toBe(
				isFathomNoteFingerprint(checked.note!.fingerprint) ? checked.note!.recorder : null,
			);
			const assumed = importOne(seed + 1000, []);
			const other = (payloadFor(seed + 1000) as { recorded_by?: { name: string } }).recorded_by?.name ?? "";
			expect(assumed.receipt.recorderAssumed, `seed ${seed}`).toBe(
				assumed.note!.recorderCheck === "assumed" ? 1 : 0,
			);
			if (other.replace(/[\p{Cc}\p{Cf}\s]+/gu, "").length > 0) expect(assumed.note!.recorderCheck).toBe("assumed");
			seen.add(expected);
		}
		expect([...seen].sort()).toEqual(["none", "other", "verified"]);
	});

	it("reads the action item line of a note from before the empty owner mark", () => {
		const old = [
			"# Rota",
			"",
			"## Metadata",
			"",
			"- Date: 2026-11-30",
			"- Fingerprint: fathom:1:2026-11-30T11:02:03Z",
			"",
			"## Executive Summary",
			"",
			"Text.",
			"",
			"## Action Items",
			"",
			"- [ ] Call the agency (owner: Sam Lee)",
			"- [x] Print the rota",
			"- [ ] Send it (owner: finance) (owner: )",
			"",
			"<!-- Imported by Harnessy V2 from research/pending/one.json. -->",
			"",
		].join("\n");
		expect(parseFathomNote(old)!.actionItems.map((item) => [item.text, item.owner, item.completed])).toEqual([
			["Call the agency", "Sam Lee", false],
			["Print the rota", null, true],
			["Send it (owner: finance)", null, false],
		]);
	});
});
