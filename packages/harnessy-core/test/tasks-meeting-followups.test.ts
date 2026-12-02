import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as Result from "effect/Result";
import { afterEach, describe, expect, it } from "vitest";

import { extractNextSteps } from "../src/jarvis/fathom/next-steps.ts";
import {
	captureMeetingFollowups,
	captureMeetingPending,
	capturePublishedBrief,
	flushTasksQueue,
	learnMeetingCapability,
	meetingOwnerNamesNotice,
	meetingPendingPath,
	planMeetingCapture,
	readMeetingPending,
	readMeetingPendingList,
	renderMeetingNotePlan,
	resolveMeetingOwnerNames,
	serviceCapabilitiesPath,
} from "../src/jarvis/tasks/capture.ts";
import { startTasksHttpServer, type TasksHttpServer } from "../src/jarvis/tasks/http.ts";
import {
	defaultMeetingLoginName,
	defaultMeetingOwnerNames,
	MEETING_NEXT_STEPS_CAPABILITY,
	type MeetingFollowupNote,
	meetingBatchNeedsNextSteps,
	meetingFollowupBatch,
	meetingFollowupId,
	meetingFollowupPlan,
	meetingFollowupStatus,
	ownerIsUser,
	parseMeetingFollowupBatch,
	sameCommitment,
} from "../src/jarvis/tasks/meeting-followups.ts";
import { TASK_ID, TasksState } from "../src/jarvis/tasks/store.ts";
import {
	applyQueuedLocally,
	defaultQueuePath,
	enqueueMutation,
	fetchTransport,
	readQueue,
	type TasksTransport,
} from "../src/jarvis/tasks/sync.ts";
import { extractBriefTasks } from "../src/read-model/followups.ts";

const roots: string[] = [];
const servers: TasksHttpServer[] = [];
const token = "test-token-not-a-secret-for-unit-tests";
afterEach(async () => {
	for (const server of servers.splice(0)) await server.close();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const tempRoot = () => {
	const root = mkdtempSync(join(tmpdir(), "harnessy-meeting-followups-"));
	roots.push(root);
	return root;
};

const note = (root: string, overrides: Partial<MeetingFollowupNote> = {}): MeetingFollowupNote => ({
	path: join(root, "private", "acme", "meetings", "2026", "Nov", "27-acme-review-501.md"),
	project: "acme",
	title: "Acme review",
	date: "2026-11-27",
	fingerprint: "fathom:501:2026-11-27T09:40:00Z",
	shareUrl: "https://fathom.video/share/example",
	actionItems: [
		{ text: "Send the pilot plan", owner: "Ada Obi", completed: false, line: 20 },
		{ text: "Book the venue", owner: null, completed: true, line: 21 },
		{ text: "Send the pilot plan", owner: "Ada Obi", completed: false, line: 22 },
	],
	...overrides,
});

/** The user in these tests. Every name is invented. */
const ME = ["Tunde Bello"];
// 2026-11-27 is a Friday.
const SUMMARY = [
	"### Next Steps",
	"",
	"  - [**Tunde:**](https://fathom.video/share/example?tab=summary&timestamp=10.0)",
	"      - [Review the pilot report; send comments by tomorrow.](https://fathom.video/share/example?tab=summary&timestamp=11.0)",
	"      - [Register the pilot domain.](https://fathom.video/share/example?tab=summary&timestamp=12.0)",
	"  - [**Kemi:**](https://fathom.video/share/example?tab=summary&timestamp=13.0)",
	"      - [Write the supplier process by Friday.](https://fathom.video/share/example?tab=summary&timestamp=14.0)",
	"  - [**Tunde & Kemi:**](https://fathom.video/share/example?tab=summary&timestamp=15.0)",
	"      - [Hold a handover call.](https://fathom.video/share/example?tab=summary&timestamp=16.0)",
	"  - [Publish the meeting notes.](https://fathom.video/share/example?tab=summary&timestamp=17.0)",
].join("\n");
const withSummary = (
	root: string,
	summary = SUMMARY,
	overrides: Partial<MeetingFollowupNote> = {},
): MeetingFollowupNote =>
	note(root, { actionItems: [], nextSteps: extractNextSteps(summary, "2026-11-27"), ...overrides });

const BRIEF = `## What Changed

- Nothing new.

## Decisions and Actions for You

1. **Approve the budget.** Today.

## Delegated or Waiting

- Ada Obi — confirm the venue by 2026-12-02.
- Sam Eze — send the signed terms.
`;

describe("meeting follow-ups", () => {
	it("builds one open follow-up per open action, with stable ids and no due date", () => {
		const root = tempRoot();
		const batch = meetingFollowupBatch(note(root));
		expect(batch.items).toHaveLength(2);
		expect(batch.items[0]!.fingerprint).not.toBe(batch.items[1]!.fingerprint);
		for (const item of batch.items) {
			expect(item.id).toMatch(TASK_ID);
			expect(item.id).toBe(meetingFollowupId(item.fingerprint));
			expect(item).not.toHaveProperty("due");
		}
		expect(meetingFollowupBatch(note(root)).items.map((item) => item.id)).toEqual(batch.items.map((item) => item.id));
		expect(batch.displayRef).toBe("meeting 2026-11-27 Acme review");
	});

	it("creates follow-ups with the note as source and the recording as link, once", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		const first = captureMeetingFollowups([note(root)], { tasksFile, ownerNames: ME });
		expect(first).toMatchObject({ notes: 1, created: 2, existing: 0, queued: 0, failed: 0 });
		const items = new TasksState(tasksFile).read().items;
		expect(items).toHaveLength(2);
		for (const item of items) {
			expect(item).toMatchObject({
				kind: "followup",
				// Another person owns the action, so the user waits on that person.
				status: "waiting",
				waitingOn: "Ada Obi",
				captureKind: "action",
				due: null,
				dueAuthority: null,
				owner: "Ada Obi",
				project: "acme",
				link: "https://fathom.video/share/example",
				source: { kind: "meeting", path: note(root).path, briefDate: null },
			});
		}
		expect(captureMeetingFollowups([note(root)], { tasksFile })).toMatchObject({ created: 0, existing: 2 });
		expect(new TasksState(tasksFile).read().items).toHaveLength(2);
	});

	it("never reopens or re-creates a resolved follow-up", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		captureMeetingFollowups([note(root)], { tasksFile });
		const state = new TasksState(tasksFile);
		const [first] = state.read().items;
		state.resolve(first!.id, "Sent");
		captureMeetingFollowups([note(root, { path: join(root, "elsewhere.md") })], { tasksFile });
		const after = state.read().items;
		expect(after).toHaveLength(2);
		expect(after.find((item) => item.id === first!.id)).toMatchObject({ status: "done", resolution: "Sent" });
	});

	it("rejects a batch whose id does not match its fingerprint", () => {
		const batch = meetingFollowupBatch(note(tempRoot()));
		expect(() =>
			parseMeetingFollowupBatch({
				...batch,
				items: [{ ...batch.items[0], id: "11111111-1111-4111-8111-111111111111" }],
			}),
		).toThrow(/invalid_id/u);
		expect(() => parseMeetingFollowupBatch({ ...batch, items: [] })).toThrow(/invalid_body/u);
		expect(parseMeetingFollowupBatch(JSON.parse(JSON.stringify(batch)))).toEqual(batch);
	});
});

describe("brief follow-ups", () => {
	const writeBrief = (root: string, day: string, text = BRIEF) => {
		const path = join(root, "life", "2026", "Nov", `${day}-daily-brief.md`);
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, text);
		return path;
	};

	it("queues the brief text that the local ingest read, also when the brief is replaced during the capture", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		const tokenFile = join(root, "token");
		writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
		const brief = writeBrief(root, "27");
		const newer = BRIEF.replace("Sam Eze — send the signed terms.", "Kemi Ade — send the new terms.");
		// The store reads the clock after the ingest has read the brief: the publisher replaces the file then.
		const clock = () => {
			writeFileSync(brief, newer);
			return new Date("2026-11-27T08:00:00.000Z");
		};
		expect(
			capturePublishedBrief(root, brief, "2026-11-27", {
				tasksFile,
				syncConfig: { endpoint: "http://127.0.0.1:1", tokenFile },
				clock,
			}),
		).toMatchObject({ created: 3, queued: true });
		const local = new TasksState(tasksFile).read().items;
		expect(local.map((item) => item.title)).toContain("send the signed terms.");
		const queued = readQueue(defaultQueuePath(tasksFile)).items;
		expect(queued).toHaveLength(1);
		// One snapshot: the queued text is the text that gave the local items and the allocations.
		expect(queued[0]).toMatchObject({ op: "ingest", markdown: BRIEF });
		expect(
			(queued[0] as { allocations: ReadonlyArray<{ id: string }> }).allocations.map((entry) => entry.id),
		).toEqual(local.map((item) => item.id));
	});

	it("makes Delegated or Waiting items follow-ups and keeps Decisions as tasks", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		const brief = writeBrief(root, "27");
		const result = capturePublishedBrief(root, brief, "2026-11-27", { tasksFile });
		expect(result).toMatchObject({ created: 3, followups: 2, queued: false });
		const items = new TasksState(tasksFile).read().items;
		const followups = items.filter((item) => item.kind === "followup");
		expect(followups.map((item) => [item.title, item.waitingOn, item.status, item.due])).toEqual([
			["confirm the venue by 2026-12-02.", "Ada Obi", "waiting", "2026-12-02"],
			["send the signed terms.", "Sam Eze", "waiting", null],
		]);
		for (const item of followups)
			expect(item.source).toMatchObject({ kind: "brief", briefDate: "2026-11-27", displayRef: "brief 2026-11-27" });
		expect(items.filter((item) => item.kind === "task").map((item) => item.title)).toEqual(["Approve the budget"]);
	});

	it("reads the owner from 'Name owes', 'owed' or 'owns' and keeps the dash form", () => {
		const brief = `## Delegated or Waiting

- Ada Obi owes the signed terms by 2026-12-02.
- Sam owed the dated roadmap milestones; receipt not confirmed.
- Mr. Eze owns the supplier list; Kemi owns the venue.
- Your cousin owns the shortlist.
- Tobi — send the deck.
- nobody owns this lowercase line.
- The plan says Ada owns it later in the sentence, and that is fine.
`;
		const items = extractBriefTasks(brief);
		expect(items.map((item) => [item.owner, item.title])).toEqual([
			["Ada Obi", "Ada Obi owes the signed terms by 2026-12-02."],
			["Sam", "Sam owed the dated roadmap milestones; receipt not confirmed."],
			["Mr. Eze", "Mr. Eze owns the supplier list; Kemi owns the venue."],
			["Your cousin", "Your cousin owns the shortlist."],
			["Tobi", "send the deck."],
			[null, "nobody owns this lowercase line."],
			[null, "The plan says Ada owns it later in the sentence, and that is fine."],
		]);
		expect(items.every((item) => item.followup === true && item.status === "waiting")).toBe(true);
		expect(items[0]!.due).toBe("2026-12-02");
	});

	it("stores the verb-form owner as waitingOn, once", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		const brief = writeBrief(root, "27", "## Delegated or Waiting\n\n- Ada Obi owns the venue booking.\n");
		expect(capturePublishedBrief(root, brief, "2026-11-27", { tasksFile })).toMatchObject({
			created: 1,
			followups: 1,
		});
		expect(new TasksState(tasksFile).read().items[0]).toMatchObject({ kind: "followup", waitingOn: "Ada Obi" });
		expect(capturePublishedBrief(root, brief, "2026-11-27", { tasksFile })).toMatchObject({ created: 0 });
	});

	it("adds nothing for the same brief again or for a restated item the next day", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		capturePublishedBrief(root, writeBrief(root, "27"), "2026-11-27", { tasksFile });
		expect(capturePublishedBrief(root, writeBrief(root, "27"), "2026-11-27", { tasksFile })).toMatchObject({
			created: 0,
		});
		expect(capturePublishedBrief(root, writeBrief(root, "28"), "2026-11-28", { tasksFile })).toMatchObject({
			created: 0,
		});
		expect(new TasksState(tasksFile).read().items).toHaveLength(3);
	});

	it("tells meeting follow-ups and brief follow-ups apart by source kind", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		captureMeetingFollowups([note(root)], { tasksFile });
		capturePublishedBrief(root, writeBrief(root, "27"), "2026-11-27", { tasksFile });
		const kinds = new TasksState(tasksFile)
			.read()
			.items.filter((item) => item.kind === "followup")
			.map((item) => item.source.kind);
		expect(kinds.sort()).toEqual(["brief", "brief", "meeting", "meeting"]);
	});
});

describe("follow-up sync", () => {
	it("queues new follow-ups, replays them to the primary once, and leaves the queue empty", async () => {
		const root = tempRoot();
		const remoteFile = join(root, "remote.json");
		const tasksFile = join(root, "local.json");
		const tokenFile = join(root, "token");
		writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
		const server = await startTasksHttpServer({ file: remoteFile, token, host: "127.0.0.1", port: 0 });
		servers.push(server);
		const syncConfig = { endpoint: server.url, tokenFile };
		const brief = join(root, "27-daily-brief.md");
		writeFileSync(brief, BRIEF);

		expect(captureMeetingFollowups([note(root)], { tasksFile, syncConfig })).toMatchObject({ created: 2, queued: 1 });
		expect(capturePublishedBrief(root, brief, "2026-11-27", { tasksFile, syncConfig })).toMatchObject({
			queued: true,
		});
		expect(readQueue(defaultQueuePath(tasksFile)).items.map((item) => item.op)).toEqual(["ingestMeeting", "ingest"]);

		expect(await flushTasksQueue({ tasksFile, syncConfig })).toEqual({
			state: "synced",
			replayed: 2,
			remaining: 0,
			rejected: 0,
		});
		const remote = new TasksState(remoteFile).read().items;
		const local = new TasksState(tasksFile).read().items;
		expect(remote.map((item) => item.id).sort()).toEqual(local.map((item) => item.id).sort());
		expect(remote.filter((item) => item.source.kind === "meeting")).toHaveLength(2);
		expect(remote.filter((item) => item.kind === "followup" && item.source.kind === "brief")).toHaveLength(2);
		expect(remote.find((item) => item.source.kind === "meeting")?.link).toBe("https://fathom.video/share/example");

		// A second poll with the same note queues nothing and the primary keeps one copy.
		expect(captureMeetingFollowups([note(root)], { tasksFile, syncConfig })).toMatchObject({ created: 0, queued: 0 });
		expect(await flushTasksQueue({ tasksFile, syncConfig })).toEqual({ state: "skipped", remaining: 0 });
		expect(new TasksState(remoteFile).read().items).toHaveLength(remote.length);

		// Capture queues what it writes, so these syncs make no safety copy. A direct write to the cache
		// before the next capture does get one, although the queue is not empty.
		const copies = () => readdirSync(root).filter((name) => name.includes(".pre-sync-"));
		expect(copies()).toEqual([]);
		new TasksState(tasksFile).add({ title: "Typed in the portal, never queued" });
		const later = { ...note(root), fingerprint: "fathom:456:2026-11-28T09:00:00Z" };
		expect(captureMeetingFollowups([later], { tasksFile, syncConfig })).toMatchObject({ created: 2, queued: 1 });
		expect(await flushTasksQueue({ tasksFile, syncConfig })).toMatchObject({ state: "synced", replayed: 1 });
		expect(copies()).toHaveLength(1);
		expect(readFileSync(join(root, copies()[0]!), "utf8")).toContain("Typed in the portal, never queued");
	});

	it("keeps the queue when the primary is unreachable", async () => {
		const root = tempRoot();
		const tasksFile = join(root, "local.json");
		const tokenFile = join(root, "token");
		writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
		const syncConfig = { endpoint: "http://127.0.0.1:1", tokenFile };
		captureMeetingFollowups([note(root)], { tasksFile, syncConfig });
		const flushed = await flushTasksQueue({ tasksFile, syncConfig });
		expect(flushed).toMatchObject({ state: "failed", remaining: 1 });
		expect(new TasksState(tasksFile).read().items).toHaveLength(2);
	});
});

describe("meeting Next Steps follow-ups", () => {
	it("stores action items first, then Next Steps commitments, with kind, owner, status and candidate date", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		const both = withSummary(root, SUMMARY, {
			actionItems: [{ text: "Send the signed terms to the bank", owner: "Kemi Ade", completed: false, line: 40 }],
		});
		const result = captureMeetingFollowups([both], { tasksFile, ownerNames: ME });
		expect(result).toMatchObject({ created: 6, existing: 0, failed: 0, duplicates: 0, suggestions: [] });
		const items = new TasksState(tasksFile).read().items;
		expect(
			items.map((item) => [
				item.captureKind,
				item.title,
				item.owner,
				item.status,
				item.waitingOn,
				item.due,
				item.dueAuthority,
			]),
		).toEqual([
			["action", "Send the signed terms to the bank", "Kemi Ade", "waiting", "Kemi Ade", null, null],
			[
				"summary",
				"Review the pilot report; send comments by tomorrow.",
				"Tunde",
				"todo",
				null,
				"2026-11-28",
				"candidate",
			],
			["summary", "Register the pilot domain.", "Tunde", "todo", null, null, null],
			["summary", "Write the supplier process by Friday.", "Kemi", "waiting", "Kemi", "2026-12-04", "candidate"],
			["summary", "Hold a handover call.", "Tunde & Kemi", "todo", null, null, null],
			["summary", "Publish the meeting notes.", null, "todo", null, null, null],
		]);
		for (const item of items)
			expect(item).toMatchObject({
				kind: "followup",
				project: "acme",
				link: "https://fathom.video/share/example",
				source: { kind: "meeting", path: both.path, displayRef: "meeting 2026-11-27 Acme review", briefDate: null },
			});
		expect(items.map((item) => item.source.line)).toEqual([40, 4, 5, 7, 9, 10]);
	});

	it("keeps identity stable across runs and apart from an action item with the same text", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		const first = meetingFollowupBatch(withSummary(root), { ownerNames: ME });
		const second = meetingFollowupBatch(withSummary(root), { ownerNames: ["Somebody Else"] });
		expect(second.items.map((item) => [item.id, item.fingerprint])).toEqual(
			first.items.map((item) => [item.id, item.fingerprint]),
		);
		for (const item of first.items) expect(item.id).toBe(meetingFollowupId(item.fingerprint));
		// The same words as an action item and as a Next Steps line of one note give two ids.
		const action = meetingFollowupBatch(
			note(root, { actionItems: [{ text: "Register the pilot domain.", owner: null, completed: false, line: 3 }] }),
			{ ownerNames: ME },
		).items[0]!;
		const summary = first.items.find((item) => item.title === "Register the pilot domain.")!;
		expect(summary.id).not.toBe(action.id);
		expect(summary.fingerprint).not.toBe(action.fingerprint);
		// A second note with the same lines gives other ids.
		const other = meetingFollowupBatch(
			withSummary(root, SUMMARY, { fingerprint: "fathom:502:2026-11-28T09:00:00Z" }),
			{
				ownerNames: ME,
			},
		);
		expect(other.items.map((item) => item.id).filter((id) => first.items.some((item) => item.id === id))).toEqual([]);
		// Two runs create each item once.
		expect(captureMeetingFollowups([withSummary(root)], { tasksFile, ownerNames: ME })).toMatchObject({ created: 5 });
		expect(captureMeetingFollowups([withSummary(root)], { tasksFile, ownerNames: ME })).toMatchObject({
			created: 0,
			existing: 5,
		});
		expect(new TasksState(tasksFile).read().items).toHaveLength(5);
	});

	it("never re-creates a resolved or dropped Next Steps item", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		captureMeetingFollowups([withSummary(root)], { tasksFile, ownerNames: ME });
		const state = new TasksState(tasksFile);
		const [first, second] = state.read().items;
		state.resolve(first!.id, "Sent");
		state.applyOutcome(second!.id, "dropped");
		expect(captureMeetingFollowups([withSummary(root)], { tasksFile, ownerNames: ME })).toMatchObject({
			created: 0,
			existing: 5,
		});
		const after = state.read().items;
		expect(after).toHaveLength(5);
		expect(after.find((item) => item.id === first!.id)).toMatchObject({ status: "done", resolution: "Sent" });
		expect(after.find((item) => item.id === second!.id)).toMatchObject({ status: "dropped" });
		expect(after.filter((item) => item.status === "done" || item.status === "dropped")).toHaveLength(2);
	});

	it("leaves out a Next Steps commitment that an action item of the same note states", () => {
		const root = tempRoot();
		const steps = (lines: ReadonlyArray<string>) =>
			extractNextSteps(["### Next Steps", ...lines].join("\n"), "2026-11-27");
		const plan = (action: string, owner: string | null, lines: ReadonlyArray<string>) =>
			meetingFollowupPlan(
				note(root, { actionItems: [{ text: action, owner, completed: false, line: 30 }], nextSteps: steps(lines) }),
				{ ownerNames: ME },
			);
		const kept = (action: string, owner: string | null, lines: ReadonlyArray<string>) =>
			plan(action, owner, lines)
				.batch.items.filter((item) => item.captureKind === "summary")
				.map((item) => item.title);
		// Equal after normalising: case, punctuation, whitespace, the owner name, a leading "to".
		expect(kept("Send the price list", "Kemi Ade", ["- **Kemi:** send the  price list."])).toEqual([]);
		expect(kept("Kemi to send the price list", "Kemi Ade", ["- Kemi: Send the price list!"])).toEqual([]);
		expect(kept("Book it", null, ["- Book it."])).toEqual([]);
		// The action item holds the Next Steps text, and that text has 20 characters or more.
		// A Next Steps line that holds the action text and more words can state a second commitment, so it stays.
		expect(
			kept("Send the price list to the bank", null, ["- Kemi: Send the price list to the bank before the audit"]),
		).toHaveLength(1);
		expect(
			kept("Send the contract to the lawyer", "Kemi Ade", [
				"- Kemi to send the contract to the lawyer and book the review call",
			]),
		).toEqual(["Kemi to send the contract to the lawyer and book the review call"]);
		// The action item must start with the Next Steps words, and they must end where a clause ends.
		expect(
			kept("Send the price list to the bank before the audit", null, ["- Send the price list to the bank"]),
		).toHaveLength(1);
		expect(
			kept("Send the price list to the bank, then call the auditor", null, ["- Send the price list to the bank"]),
		).toEqual([]);
		expect(
			kept("Kemi to send the price list to the bank; Bayo checks it", "Kemi Ade", [
				"- **Kemi:** Send the price list to the bank.",
			]),
		).toEqual([]);
		// The same words later in the action item state another thing.
		for (const action of [
			"Cancel the plan to send the signed contract to Bola",
			"Refuse to send the signed contract to Bola",
			"Ask Sam whether to send the signed contract to Bola",
			"Do not send the signed contract to Bola",
			"Follow up with Kemi: send the signed contract to Bola",
			"Send the signed contract to Bola's lawyer",
		])
			expect(kept(action, null, ["- Send the signed contract to Bola"]), action).toEqual([
				"Send the signed contract to Bola",
			]);
		expect(
			plan("Send the price list to the bank", null, ["- Send the price list to the bank."]).duplicates,
		).toHaveLength(1);
		// A short text that is only a part of the other stays.
		expect(kept("Send the list", null, ["- Send the list to the bank"])).toEqual(["Send the list to the bank"]);
		// Whole words only.
		expect(kept("Send the price list to the bank", null, ["- Resend the price list to the banker"])).toHaveLength(1);
		// Different numbers or different months are different commitments.
		expect(kept("Send 3 price lists to the bank", null, ["- Send 5 price lists to the bank"])).toHaveLength(1);
		expect(kept("Send the Q3 price list to the bank", null, ["- Send the Q4 price list to the bank"])).toHaveLength(
			1,
		);
		expect(
			kept("Send the price list to the bank in March", null, ["- Send the price list to the bank in April"]),
		).toHaveLength(1);
		expect(
			kept("Send the price list to the bank", null, ["- Send the price list to the bank by Dec 5"]),
		).toHaveLength(1);
		// Two different people who owe the same words keep one item each.
		expect(
			kept("Review the brand files", "Kemi Ade", [
				"- **Kemi:** Review the brand files.",
				"- **Bayo:** Review the brand files.",
			]),
		).toEqual(["Review the brand files."]);
		expect(kept("Review the brand files", "Sade Obi", ["- **Kemi Ade:** Review the brand files."])).toHaveLength(1);
		// One action item stands for one commitment at most.
		expect(
			kept("Review the brand files", null, ["- Review the brand files.", "- Review the brand files."]),
		).toHaveLength(1);
		// An action item that Fathom marked complete does not stand for an open commitment.
		const done = meetingFollowupPlan(
			note(root, {
				actionItems: [{ text: "Review the brand files", owner: null, completed: true, line: 30 }],
				nextSteps: steps(["- Review the brand files."]),
			}),
			{ ownerNames: ME },
		);
		expect(done.batch.items.map((item) => [item.captureKind, item.status])).toEqual([["summary", "todo"]]);
		expect(done.completed).toEqual([
			{
				text: "Review the brand files",
				actionId: expect.stringMatching(TASK_ID),
				summaryId: done.batch.items[0]!.id,
			},
		]);
		expect(sameCommitment({ text: "Call Ada", owner: null }, { text: "call ada.", owner: "Sam" })).toBe(true);
		// Fathom gave the action item no owner and the summary names one: the follow-up takes that owner.
		const owned = plan("Send the deck", null, ["- **Sam Lee:** Send the deck."]).batch.items;
		expect(owned).toHaveLength(1);
		expect(owned[0]).toMatchObject({
			captureKind: "action",
			owner: "Sam Lee",
			status: "waiting",
			waitingOn: "Sam Lee",
		});
		const mine = plan("Send the deck", null, ["- **Tunde:** Send the deck."]).batch.items[0]!;
		expect(mine).toMatchObject({ owner: "Tunde", status: "todo" });
		expect(mine).not.toHaveProperty("waitingOn");
		expect(plan("Send the deck", "Kemi Ade", ["- **Kemi:** Send the deck."]).batch.items[0]).toMatchObject({
			owner: "Kemi Ade",
		});
		expect(sameCommitment({ text: "", owner: null }, { text: "", owner: null })).toBe(false);
	});

	it("decides the status from the owner and the configured names", () => {
		expect(meetingFollowupStatus(null, ME)).toEqual({ status: "todo" });
		expect(meetingFollowupStatus("Tunde Bello", ME)).toEqual({ status: "todo" });
		expect(meetingFollowupStatus("tunde", ME)).toEqual({ status: "todo" });
		expect(meetingFollowupStatus("Tunde (Acme)", ME)).toEqual({ status: "todo" });
		expect(meetingFollowupStatus("Kemi & Tunde", ME)).toEqual({ status: "todo" });
		expect(meetingFollowupStatus("Kemi and Tunde Bello", ME)).toEqual({ status: "todo" });
		expect(meetingFollowupStatus("All", ME)).toEqual({ status: "todo" });
		expect(meetingFollowupStatus("Team", ME)).toEqual({ status: "todo" });
		expect(meetingFollowupStatus("Kemi", ME)).toEqual({ status: "waiting", waitingOn: "Kemi" });
		expect(meetingFollowupStatus("Kemi & Bayo", ME)).toEqual({ status: "waiting", waitingOn: "Kemi & Bayo" });
		expect(meetingFollowupStatus("Design Team", ME)).toEqual({ status: "waiting", waitingOn: "Design Team" });
		// Only an exact name, or a first name against a configured full name.
		expect(meetingFollowupStatus("Tunde Okafor", ME)).toMatchObject({ status: "waiting" });
		expect(meetingFollowupStatus("Bello", ME)).toMatchObject({ status: "waiting" });
		expect(ownerIsUser("Tunde Bello", ["tunde"])).toBe(false);
		expect(ownerIsUser("Tunde", ["tunde"])).toBe(true);
		expect(ownerIsUser("Tunde", [])).toBe(false);
		expect(defaultMeetingOwnerNames({ HARNESSY_TASKS_OWNER_NAMES: " Tunde Bello , TB ", USER: "x" })).toEqual([
			"Tunde Bello",
			"TB",
		]);
		// The login name is not a configured name.
		expect(defaultMeetingOwnerNames({ FLOW_USER: "tunde", USER: "x" })).toEqual([]);
		expect(defaultMeetingLoginName({ FLOW_USER: "tunde", USER: "x" })).toBe("tunde");
		expect(defaultMeetingLoginName({ USER: "x" })).toBe("x");
		expect(defaultMeetingLoginName({})).toBeNull();
	});

	it("gives the older batch shape when Next Steps capture is off", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		const both = withSummary(root, SUMMARY, { actionItems: note(root).actionItems });
		const off = meetingFollowupBatch(both, { nextSteps: false, ownerNames: ME });
		expect(off.items).toHaveLength(2);
		expect(off.items.map((item) => Object.keys(item).sort())).toEqual(
			off.items.map(() => ["fingerprint", "id", "line", "link", "owner", "project", "title"]),
		);
		expect(meetingBatchNeedsNextSteps(off)).toBe(false);
		expect(meetingBatchNeedsNextSteps(meetingFollowupBatch(both, { ownerNames: ME }))).toBe(true);
		// The ids of action items do not depend on the switch.
		expect(off.items.map((item) => item.id)).toEqual(
			meetingFollowupBatch(both, { ownerNames: ME })
				.items.filter((item) => item.captureKind === "action")
				.map((item) => item.id),
		);
		captureMeetingFollowups([both], { tasksFile, nextSteps: false, ownerNames: ME });
		expect(
			new TasksState(tasksFile)
				.read()
				.items.map((item) => [item.status, item.waitingOn, item.captureKind, item.due]),
		).toEqual([
			["todo", null, null, null],
			["todo", null, null, null],
		]);
	});

	it("validates the newer item fields and never accepts a confirmed date from a capture", () => {
		const root = tempRoot();
		const batch = meetingFollowupBatch(withSummary(root), { ownerNames: ME });
		expect(parseMeetingFollowupBatch(JSON.parse(JSON.stringify(batch)))).toEqual(batch);
		const item = batch.items.find((entry) => entry.due !== undefined)!;
		const refuse = (change: Record<string, unknown>, code: RegExp) =>
			expect(() => parseMeetingFollowupBatch({ ...batch, items: [{ ...item, ...change }] })).toThrow(code);
		refuse({ captureKind: "transcript" }, /invalid_body/u);
		refuse({ status: "done" }, /invalid_status/u);
		refuse({ waitingOn: "" }, /invalid_waiting_on/u);
		refuse({ due: "tomorrow" }, /invalid_due/u);
		refuse({ dueAuthority: "human" }, /invalid_due_authority/u);
		refuse({ due: undefined, dueAuthority: "candidate" }, /invalid_due_authority/u);
		const many = { ...batch, items: Array.from({ length: 81 }, () => batch.items[0]) };
		expect(() => parseMeetingFollowupBatch(many)).toThrow(/invalid_body/u);
	});

	it("reports an open follow-up that Fathom marks complete and closes nothing", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		const steps = extractNextSteps("### Next Steps\n- Kemi: Send the price list.\n- Book the hall.", "2026-11-27");
		const open = note(root, {
			actionItems: [{ text: "Send the price list", owner: "Kemi Ade", completed: false, line: 30 }],
			nextSteps: [],
		});
		captureMeetingFollowups([open], { tasksFile, ownerNames: ME });
		// The same note arrives again with the action marked complete, and with a Next Steps line of the same words.
		const completed = note(root, {
			actionItems: [
				{ text: "Send the price list", owner: "Kemi Ade", completed: true, line: 30 },
				{ text: "Book the hall", owner: null, completed: true, line: 31 },
			],
			nextSteps: steps,
		});
		const planned = planMeetingCapture([completed], { tasksFile, ownerNames: ME })[0]!;
		expect(planned.suggestions.map((entry) => entry.title).sort()).toEqual([
			"Book the hall.",
			"Send the price list",
			"Send the price list.",
		]);
		expect(new TasksState(tasksFile).read().items).toHaveLength(1);
		const result = captureMeetingFollowups([completed], { tasksFile, ownerNames: ME });
		expect(result).toMatchObject({ created: 2, existing: 0 });
		expect(result.suggestions.map((entry) => entry.title).sort()).toEqual([
			"Book the hall.",
			"Send the price list",
			"Send the price list.",
		]);
		const items = new TasksState(tasksFile).read().items;
		expect(items).toHaveLength(3);
		// Nothing is closed, and the row of the action item keeps its own fingerprint and source line.
		expect(items.every((item) => item.status === "waiting" || item.status === "todo")).toBe(true);
		expect(items[0]).toMatchObject({ title: "Send the price list", captureKind: "action", source: { line: 30 } });
		expect(items[0]!.fingerprint).toBe(meetingFollowupBatch(open, { ownerNames: ME }).items[0]!.fingerprint);
		// A closed item gives no suggestion.
		new TasksState(tasksFile).resolve(items[0]!.id, "Done");
		expect(
			captureMeetingFollowups([completed], { tasksFile, ownerNames: ME })
				.suggestions.map((entry) => entry.title)
				.sort(),
		).toEqual(["Book the hall.", "Send the price list."]);
	});

	it("plans without a write and prints kind, owner, status, due and dueText", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		const both = withSummary(root, SUMMARY, {
			actionItems: [{ text: "Register the pilot domain", owner: "Tunde Bello", completed: false, line: 40 }],
		});
		const [plan] = planMeetingCapture([both], { tasksFile, ownerNames: ME });
		expect(readdirSync(root)).toEqual([]);
		expect(renderMeetingNotePlan(plan!)).toEqual([
			"note 2026-11-27 Acme review: 5 to create, 0 stored already, 1 same as an action item",
			"  + action | owner Tunde Bello | todo | due none | dueText none | Register the pilot domain",
			'  + summary | owner Tunde | todo | due 2026-11-28 unconfirmed | dueText "by tomorrow" | Review the pilot report; send comments by tomorrow.',
			'  + summary | owner Kemi | waiting | due 2026-12-04 unconfirmed | dueText "by Friday" | Write the supplier process by Friday.',
			"  + summary | owner Tunde & Kemi | todo | due none | dueText none | Hold a handover call.",
			"  + summary | owner none | todo | due none | dueText none | Publish the meeting notes.",
			"  ~ same as an action item | owner Tunde | Register the pilot domain.",
		]);
		captureMeetingFollowups([both], { tasksFile, ownerNames: ME });
		const [again] = planMeetingCapture([both], { tasksFile, ownerNames: ME });
		expect(again!.items.map((entry) => entry.state)).toEqual([
			"existing",
			"existing",
			"existing",
			"existing",
			"existing",
		]);
	});
});

describe("Next Steps follow-ups and the service capability", () => {
	const setup = async () => {
		const root = tempRoot();
		const remoteFile = join(root, "remote.json");
		const tasksFile = join(root, "local.json");
		const tokenFile = join(root, "token");
		writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
		const server = await startTasksHttpServer({ file: remoteFile, token, host: "127.0.0.1", port: 0 });
		servers.push(server);
		return { root, remoteFile, tasksFile, syncConfig: { endpoint: server.url, tokenFile } };
	};
	const OLD_KEYS = ["fingerprint", "id", "line", "link", "owner", "project", "title"];
	/**
	 * A service from before this capability. It offers edit and promote, and its
	 * follow-up ingest knows only the older item keys: any other key would be lost.
	 */
	const oldService = (calls: string[]): TasksTransport => ({
		request: async (request) => {
			calls.push(`${request.method} ${request.path}`);
			if (request.path === "/v1/health")
				return { status: 200, body: { ok: true, capabilities: ["edit", "promote"] } };
			if (request.path === "/v1/followups/ingest") {
				const items = (request.body as { items: ReadonlyArray<Record<string, unknown>> }).items;
				for (const item of items) expect(Object.keys(item).sort()).toEqual(OLD_KEYS);
			}
			return fetchTransport.request(request);
		},
	});

	it("lists the capability in the health answer and stores the newer fields from the ingest route", async () => {
		const { root, remoteFile, syncConfig } = await setup();
		const health = (await (await fetch(`${syncConfig.endpoint}/v1/health`)).json()) as { capabilities: string[] };
		expect(health.capabilities).toContain(MEETING_NEXT_STEPS_CAPABILITY);
		const batch = meetingFollowupBatch(withSummary(root), { ownerNames: ME });
		const post = (body: unknown) =>
			fetch(`${syncConfig.endpoint}/v1/followups/ingest`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "if-match": "0" },
				body: JSON.stringify(body),
			});
		const response = await post(batch);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ ok: true, created: 5, unchanged: 0 });
		const stored = new TasksState(remoteFile).read().items;
		expect(
			stored.map((item) => [item.captureKind, item.status, item.waitingOn, item.due, item.dueAuthority]),
		).toEqual([
			["summary", "todo", null, "2026-11-28", "candidate"],
			["summary", "todo", null, null, null],
			["summary", "waiting", "Kemi", "2026-12-04", "candidate"],
			["summary", "todo", null, null, null],
			["summary", "todo", null, null, null],
		]);
		const bad = await fetch(`${syncConfig.endpoint}/v1/followups/ingest`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "if-match": "1" },
			body: JSON.stringify({ ...batch, items: [{ ...batch.items[0], dueAuthority: "human" }] }),
		});
		expect(bad.status).toBeGreaterThanOrEqual(400);
		expect(await bad.json()).toMatchObject({ ok: false, error: "invalid_due_authority" });
		expect(new TasksState(remoteFile).read().items).toHaveLength(5);
	});

	it("holds back a Next Steps batch for an old service, lets earlier writes go, and replays after the upgrade", async () => {
		const { root, remoteFile, tasksFile, syncConfig } = await setup();
		const state = new TasksState(tasksFile);
		// An older-shape batch is queued first, then a Next Steps batch, then a later note in the older shape.
		const early = note(root, { fingerprint: "fathom:400:2026-11-26T09:00:00Z" });
		expect(captureMeetingFollowups([early], { tasksFile, syncConfig, nextSteps: false })).toMatchObject({
			queued: 1,
		});
		expect(captureMeetingFollowups([withSummary(root)], { tasksFile, syncConfig, ownerNames: ME })).toMatchObject({
			created: 5,
			queued: 1,
		});
		const late = note(root, { fingerprint: "fathom:600:2026-11-29T09:00:00Z" });
		expect(captureMeetingFollowups([late], { tasksFile, syncConfig, nextSteps: false })).toMatchObject({ queued: 1 });
		expect(state.read().items).toHaveLength(9);
		const calls: string[] = [];
		const held = await flushTasksQueue({ tasksFile, syncConfig, transport: oldService(calls) });
		expect(held).toMatchObject({
			state: "synced",
			replayed: 1,
			remaining: 2,
			rejected: 0,
			heldBack: { count: 2, missing: [MEETING_NEXT_STEPS_CAPABILITY] },
		});
		// The earlier write reached the old service. The Next Steps batch was not sent, and the later batch waits behind it.
		expect(calls.filter((call) => call === "POST /v1/followups/ingest")).toHaveLength(1);
		expect(new TasksState(remoteFile).read().items).toHaveLength(2);
		expect(readQueue(defaultQueuePath(tasksFile)).items.map((item) => item.op)).toEqual([
			"ingestMeeting",
			"ingestMeeting",
		]);
		// Nothing is lost on this machine: the held items are in the cache again after the sync, from the queue.
		expect(state.read().items).toHaveLength(9);
		expect(state.read().items.filter((item) => item.captureKind === "summary")).toHaveLength(5);
		// After the upgrade the same queue replays in order.
		expect(await flushTasksQueue({ tasksFile, syncConfig })).toEqual({
			state: "synced",
			replayed: 2,
			remaining: 0,
			rejected: 0,
		});
		const remote = new TasksState(remoteFile).read().items;
		expect(remote).toHaveLength(9);
		expect(
			remote.filter((item) => item.captureKind === "summary").map((item) => [item.title, item.status, item.due]),
		).toEqual([
			["Review the pilot report; send comments by tomorrow.", "todo", "2026-11-28"],
			["Register the pilot domain.", "todo", null],
			["Write the supplier process by Friday.", "waiting", "2026-12-04"],
			["Hold a handover call.", "todo", null],
			["Publish the meeting notes.", "todo", null],
		]);
		expect(remote.map((item) => item.id).sort()).toEqual(
			state
				.read()
				.items.map((item) => item.id)
				.sort(),
		);
	});

	it("sends an older-shape batch to an old service without a capability check", async () => {
		const { root, remoteFile, tasksFile, syncConfig } = await setup();
		expect(captureMeetingFollowups([note(root)], { tasksFile, syncConfig, nextSteps: false })).toMatchObject({
			created: 2,
			queued: 1,
		});
		const calls: string[] = [];
		expect(await flushTasksQueue({ tasksFile, syncConfig, transport: oldService(calls) })).toEqual({
			state: "synced",
			replayed: 1,
			remaining: 0,
			rejected: 0,
		});
		expect(calls).not.toContain("GET /v1/health");
		expect(new TasksState(remoteFile).read().items.map((item) => [item.status, item.captureKind])).toEqual([
			["todo", null],
			["todo", null],
		]);
	});

	it("never gives the fingerprint or the source line of a stored row to another item, also for an older-shape batch", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		// The Next Steps line is stored while its action item is complete in Fathom.
		const first = note(root, {
			actionItems: [{ text: "Send deck", owner: null, completed: true, line: 9 }],
			nextSteps: extractNextSteps("### Next Steps\n- Send deck", "2026-11-27"),
		});
		captureMeetingFollowups([first], { tasksFile, ownerNames: ME });
		const before = new TasksState(tasksFile).read().items;
		expect(before.map((item) => [item.captureKind, item.source.line])).toEqual([["summary", 2]]);
		// Later the same note gives the action item as open, in the older batch shape.
		const reopened = note(root, { actionItems: [{ text: "Send deck", owner: null, completed: false, line: 9 }] });
		expect(captureMeetingFollowups([reopened], { tasksFile, nextSteps: false })).toMatchObject({ created: 1 });
		const after = new TasksState(tasksFile).read().items;
		expect(after).toHaveLength(2);
		expect(after[0]).toEqual(before[0]);
		expect(after[1]).toMatchObject({ title: "Send deck", source: { line: 9 }, captureKind: null });
	});

	it("knows the user by the login name alone, by the recorder, or by a configured name", () => {
		const root = tempRoot();
		// Only the login name: the first word of a full name is enough, so the user's own item is not `waiting`.
		expect(meetingFollowupStatus("Tunde Bello", [], "tunde")).toEqual({ status: "todo" });
		expect(meetingFollowupStatus("Tunde", [], "TUNDE")).toEqual({ status: "todo" });
		expect(meetingFollowupStatus("Kemi & Tunde Bello", [], "tunde")).toEqual({ status: "todo" });
		expect(meetingFollowupStatus("Kemi Ade", [], "tunde")).toEqual({ status: "waiting", waitingOn: "Kemi Ade" });
		expect(meetingFollowupStatus("Bello Tunde", [], "tunde")).toMatchObject({ status: "waiting" });
		expect(meetingFollowupStatus("Tunde Bello", [], null)).toMatchObject({ status: "waiting" });
		// With a configured or a recorder name the strict rule stays, and the login name is not used.
		expect(meetingFollowupStatus("Tunde Okafor", ["Tunde Bello"], "tunde")).toMatchObject({ status: "waiting" });
		expect(meetingFollowupStatus("Tunde Bello", ["tunde"], "tunde")).toMatchObject({ status: "waiting" });
		const mine = { text: "Order the tents", owner: "Tunde Bello", completed: false, line: 30 };
		const other = { text: "Book the hall", owner: "Tunde Okafor", completed: false, line: 31 };
		const statuses = (extra: Partial<MeetingFollowupNote>, options: Parameters<typeof meetingFollowupPlan>[1]) => {
			const plan = meetingFollowupPlan(note(root, { actionItems: [mine, other], ...extra }), options);
			return [plan.ownerNamesSource, ...plan.batch.items.map((item) => item.status)];
		};
		expect(statuses({}, { ownerNames: [], loginName: "tunde" })).toEqual(["login", "todo", "todo"]);
		expect(statuses({ recorder: "Tunde Bello" }, { ownerNames: [], loginName: "tunde" })).toEqual([
			"names",
			"todo",
			"waiting",
		]);
		expect(statuses({ recorder: "Tunde Bello" }, { ownerNames: ["TB"], loginName: null })).toEqual([
			"names",
			"todo",
			"waiting",
		]);
		expect(statuses({ recorder: "Kemi Ade" }, { ownerNames: ["Tunde Okafor"], loginName: "tunde" })).toEqual([
			"names",
			"waiting",
			"todo",
		]);
		expect(statuses({}, { ownerNames: [], loginName: null })).toEqual(["none", "waiting", "waiting"]);
		expect(meetingOwnerNamesNotice(["names", "login"])).toBe("Owner names are not configured; using the login name.");
		expect(meetingOwnerNamesNotice(["names"])).toBeNull();
		// The sources, in order: the option, the configuration, the sync configuration file, the environment.
		const syncConfigFile = join(root, "tasks-sync.json");
		writeFileSync(
			syncConfigFile,
			JSON.stringify({ endpoint: "https://x.example", tokenFile: "t", ownerNames: [" Sync Name ", 7, ""] }),
		);
		const env = { HARNESSY_TASKS_OWNER_NAMES: "Env Name", USER: "tunde" };
		const resolved = (input: Parameters<typeof resolveMeetingOwnerNames>[0]) => {
			const names = resolveMeetingOwnerNames({ env, ...input });
			return [names.source, names.ownerNames, names.loginName];
		};
		expect(resolved({ explicit: ["Flag Name", " "], configured: ["Config Name"], syncConfigFile })).toEqual([
			"option",
			["Flag Name"],
			"tunde",
		]);
		expect(resolved({ explicit: [""], configured: ["Config Name"], syncConfigFile })).toEqual([
			"config",
			["Config Name"],
			"tunde",
		]);
		expect(resolved({ syncConfigFile })).toEqual(["sync-config", ["Sync Name"], "tunde"]);
		expect(resolved({ syncConfigFile: join(root, "absent.json") })).toEqual(["env", ["Env Name"], "tunde"]);
		writeFileSync(syncConfigFile, "{ not json");
		expect(resolved({ syncConfigFile, env: { USER: "tunde" } })).toEqual(["none", [], "tunde"]);
	});

	it("gives the date of a Next Steps line that is left out to its action item", () => {
		const root = tempRoot();
		const tasksFile = join(root, "tasks.json");
		const both = note(root, {
			actionItems: [
				{ text: "Send the price list by Friday", owner: "Kemi Ade", completed: false, line: 30 },
				{ text: "Book the hall", owner: null, completed: false, line: 31 },
			],
			nextSteps: extractNextSteps(
				"### Next Steps\n- Kemi: Send the price list by Friday.\n- Book the hall.",
				"2026-11-27",
			),
		});
		const plan = meetingFollowupPlan(both, { ownerNames: ME });
		expect(plan.duplicates).toHaveLength(2);
		expect(plan.batch.items.map((item) => [item.captureKind, item.due, item.dueAuthority])).toEqual([
			["action", "2026-12-04", "candidate"],
			["action", undefined, undefined],
		]);
		expect(plan.dueText[plan.batch.items[0]!.id]).toBe("by Friday");
		captureMeetingFollowups([both], { tasksFile, ownerNames: ME });
		expect(new TasksState(tasksFile).read().items.map((item) => [item.due, item.dueAuthority])).toEqual([
			["2026-12-04", "candidate"],
			[null, null],
		]);
	});

	it("refuses an impossible date, a waitingOn without waiting, and a link that is not the recording", () => {
		const root = tempRoot();
		const batch = meetingFollowupBatch(withSummary(root), { ownerNames: ME });
		const dated = batch.items.find((entry) => entry.due !== undefined && entry.status === "waiting")!;
		const refuse = (change: Record<string, unknown>, code: RegExp) =>
			expect(() => parseMeetingFollowupBatch({ ...batch, items: [{ ...dated, ...change }] })).toThrow(code);
		refuse({ due: "2026-02-30" }, /invalid_due/u);
		refuse({ due: "2026-13-01" }, /invalid_due/u);
		refuse({ status: "todo" }, /invalid_waiting_on/u);
		refuse({ status: undefined }, /invalid_waiting_on/u);
		refuse({ link: "https://example.com/share/example" }, /invalid_link/u);
		refuse({ link: "http://fathom.video/share/example" }, /invalid_link/u);
		refuse({ link: "https://fathom.video.example.com/share/x" }, /invalid_link/u);
		expect(parseMeetingFollowupBatch({ ...batch, items: [{ ...dated, link: null }] }).items[0]!.link).toBeNull();
		// The client stores no other link either, and cleans the title before it builds the reference.
		const odd = meetingFollowupBatch(
			withSummary(root, SUMMARY, { shareUrl: "https://example.com/x", title: "Acme\u200b review\u0007 call\u202e" }),
			{ ownerNames: ME },
		);
		expect(odd.items.every((item) => item.link === null)).toBe(true);
		expect(odd.displayRef).toBe("meeting 2026-11-27 Acme review call");
		expect(parseMeetingFollowupBatch(JSON.parse(JSON.stringify(odd)))).toEqual(odd);
		// An item with no owner stays with no owner: nothing presents it as the user's.
		const unowned = batch.items.find((item) => item.title === "Publish the meeting notes.")!;
		expect(unowned).toMatchObject({ owner: null, status: "todo" });
		expect(unowned).not.toHaveProperty("waitingOn");
	});
});

describe("Next Steps follow-ups before the task service is upgraded", () => {
	const setup = async () => {
		const root = tempRoot();
		const remoteFile = join(root, "remote.json");
		const tasksFile = join(root, "local.json");
		const tokenFile = join(root, "token");
		writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
		const server = await startTasksHttpServer({ file: remoteFile, token, host: "127.0.0.1", port: 0 });
		servers.push(server);
		return { root, remoteFile, tasksFile, syncConfig: { endpoint: server.url, tokenFile } };
	};
	const OLD_KEYS = ["fingerprint", "id", "line", "link", "owner", "project", "title"];
	/** A service from before the capability: any item key that it does not know would be lost. */
	const oldService = (calls: string[]): TasksTransport => ({
		request: async (request) => {
			calls.push(`${request.method} ${request.path}`);
			if (request.path === "/v1/health")
				return { status: 200, body: { ok: true, capabilities: ["edit", "promote"] } };
			if (request.path === "/v1/followups/ingest") {
				const items = (request.body as { items: ReadonlyArray<Record<string, unknown>> }).items;
				for (const item of items) expect(Object.keys(item).sort()).toEqual(OLD_KEYS);
			}
			return fetchTransport.request(request);
		},
	});
	const down: TasksTransport = {
		request: async () => {
			throw new TypeError("fetch failed");
		},
	};
	const both = (root: string) =>
		withSummary(root, SUMMARY, {
			actionItems: [
				{ text: "Register the pilot domain", owner: "Tunde Bello", completed: false, line: 40 },
				{ text: "Send the signed terms", owner: "Kemi Ade", completed: false, line: 41 },
			],
		});

	it("learns the capability from the service only, and never from an earlier answer", async () => {
		const { tasksFile, syncConfig } = await setup();
		expect(await learnMeetingCapability({ tasksFile })).toEqual({ capable: true, source: "local" });
		expect(await learnMeetingCapability({ tasksFile, syncConfig, transport: down })).toEqual({
			capable: false,
			source: "no-answer",
		});
		// A dry run saves nothing.
		expect(await learnMeetingCapability({ tasksFile, syncConfig, persist: false })).toEqual({
			capable: true,
			source: "service",
		});
		expect(readdirSync(join(tasksFile, ".."))).not.toContain("local.json.service-capabilities.json");
		expect(await learnMeetingCapability({ tasksFile, syncConfig, transport: oldService([]) })).toEqual({
			capable: false,
			source: "service",
		});
		expect(await learnMeetingCapability({ tasksFile, syncConfig })).toEqual({ capable: true, source: "service" });
		const saved = serviceCapabilitiesPath(tasksFile);
		expect(statSync(saved).mode & 0o777).toBe(0o600);
		expect(JSON.parse(readFileSync(saved, "utf8")).capabilities).toContain(MEETING_NEXT_STEPS_CAPABILITY);
		// The service was rolled back, or a proxy answers for it. The saved "capable" is not used: this pass defers.
		const noUsableAnswer: ReadonlyArray<TasksTransport> = [
			down,
			{ request: async () => ({ status: 502, body: { ok: false, unparsed: true } }) },
			{ request: async () => ({ status: 200, body: { ok: false, unparsed: true } }) },
			{ request: async () => ({ status: 503, body: { ok: false, error: "busy" } }) },
		];
		for (const transport of noUsableAnswer)
			expect(await learnMeetingCapability({ tasksFile, syncConfig, transport })).toEqual({
				capable: false,
				source: "no-answer",
			});
		// The saved answer stays for reports.
		expect(JSON.parse(readFileSync(saved, "utf8")).capabilities).toContain(MEETING_NEXT_STEPS_CAPABILITY);
	});

	it("keeps the older shape for an old service, lists the note as pending, and holds nothing back", async () => {
		const { root, remoteFile, tasksFile, syncConfig } = await setup();
		const state = new TasksState(tasksFile);
		const calls: string[] = [];
		const transport = oldService(calls);
		const { capable } = await learnMeetingCapability({ tasksFile, syncConfig, transport });
		expect(capable).toBe(false);
		const [planned] = planMeetingCapture([both(root)], { tasksFile, ownerNames: ME, serviceCapable: capable });
		expect(planned).toMatchObject({ deferred: true });
		expect(renderMeetingNotePlan(planned!).filter((line) => line.startsWith("  +"))).toHaveLength(2);
		expect(renderMeetingNotePlan(planned!).some((line) => line.includes("does not offer meeting-next-steps"))).toBe(
			true,
		);
		const first = captureMeetingFollowups([both(root)], {
			tasksFile,
			syncConfig,
			ownerNames: ME,
			serviceCapable: capable,
		});
		expect(first).toMatchObject({ created: 2, queued: 1, failed: 0, deferred: 1, duplicates: 0 });
		// Exactly what the release before Next Steps stored: action items, `todo`, no newer field.
		expect(
			state.read().items.map((item) => [item.title, item.status, item.waitingOn, item.captureKind, item.due]),
		).toEqual([
			["Register the pilot domain", "todo", null, null, null],
			["Send the signed terms", "todo", null, null, null],
		]);
		// The pending list holds the path, the fingerprint and times. It holds no meeting text. Mode 0600.
		const pendingFile = meetingPendingPath(tasksFile);
		expect(pendingFile).toBe(join(root, "local.json.meeting-capture-pending.json"));
		expect(meetingPendingPath(join(root, "tasks.json"))).toBe(join(root, "meeting-capture-pending.json"));
		expect(JSON.parse(readFileSync(pendingFile, "utf8"))).toEqual({
			version: 1,
			items: [
				{
					path: both(root).path,
					fingerprint: "fathom:501:2026-11-27T09:40:00Z",
					firstSeenAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
					attempts: 0,
					lastFailedDay: null,
				},
			],
			stuck: [],
			stuckDropped: 0,
		});
		expect(readFileSync(pendingFile, "utf8")).not.toMatch(/pilot|Register|signed/u);
		expect(statSync(pendingFile).mode & 0o777).toBe(0o600);
		// A second pass with the same note adds no second entry.
		expect(
			captureMeetingFollowups([both(root)], { tasksFile, syncConfig, ownerNames: ME, serviceCapable: false }),
		).toMatchObject({
			created: 0,
			deferred: 1,
		});
		expect(readMeetingPending(tasksFile)).toHaveLength(1);
		// A write that is queued after the meeting syncs: nothing waits for a newer service.
		applyQueuedLocally(state, () => {
			state.add({ id: "abababab-abab-4bab-8bab-abababababab", title: "Typed after the meeting" });
			enqueueMutation(
				defaultQueuePath(tasksFile),
				{ op: "add", fields: { id: "abababab-abab-4bab-8bab-abababababab", title: "Typed after the meeting" } },
				state,
			);
		});
		expect(await flushTasksQueue({ tasksFile, syncConfig, transport })).toEqual({
			state: "synced",
			replayed: 2,
			remaining: 0,
			rejected: 0,
		});
		expect(new TasksState(remoteFile).read().items.map((item) => item.title)).toEqual([
			"Register the pilot domain",
			"Send the signed terms",
			"Typed after the meeting",
		]);
		expect(calls.filter((call) => call === "POST /v1/followups/ingest")).toHaveLength(1);

		// The service is upgraded. The pending note is captured once, through the note reader.
		expect((await learnMeetingCapability({ tasksFile, syncConfig })).capable).toBe(true);
		const reads: string[] = [];
		const readNote = (entry: { path: string }) => {
			reads.push(entry.path);
			return both(root);
		};
		const later = captureMeetingPending({ tasksFile, syncConfig, ownerNames: ME }, readNote);
		expect(later).toMatchObject({
			captured: 1,
			remaining: 0,
			result: { created: 4, existing: 2, failed: 0, duplicates: 1 },
		});
		expect(reads).toEqual([both(root).path]);
		expect(readMeetingPending(tasksFile)).toEqual([]);
		const items = state.read().items.filter((item) => item.source.kind === "meeting");
		// The two action items keep their ids and their rows. The Next Steps items are added; the one that an
		// action item states is not.
		const ids = meetingFollowupBatch(both(root), { ownerNames: ME }).items.map((item) => item.id);
		expect(items.map((item) => item.id)).toEqual(ids);
		expect(items.map((item) => [item.captureKind, item.title, item.status])).toEqual([
			[null, "Register the pilot domain", "todo"],
			[null, "Send the signed terms", "todo"],
			["summary", "Review the pilot report; send comments by tomorrow.", "todo"],
			["summary", "Write the supplier process by Friday.", "waiting"],
			["summary", "Hold a handover call.", "todo"],
			["summary", "Publish the meeting notes.", "todo"],
		]);
		expect(await flushTasksQueue({ tasksFile, syncConfig })).toMatchObject({
			state: "synced",
			replayed: 1,
			remaining: 0,
		});
		expect(new TasksState(remoteFile).read().items.filter((item) => item.captureKind === "summary")).toHaveLength(4);
		expect(captureMeetingPending({ tasksFile, syncConfig, ownerNames: ME }, readNote)).toMatchObject({
			captured: 0,
			remaining: 0,
		});
		expect(state.read().items).toHaveLength(7);
	});

	it("queues the follow-ups of a pending note on the next pass when the first queue write failed", async () => {
		const { root, remoteFile, tasksFile, syncConfig } = await setup();
		const state = new TasksState(tasksFile);
		const transport = oldService([]);
		expect(
			captureMeetingFollowups([both(root)], { tasksFile, syncConfig, ownerNames: ME, serviceCapable: false }),
		).toMatchObject({ created: 2, queued: 1, deferred: 1 });
		expect(await flushTasksQueue({ tasksFile, syncConfig, transport })).toMatchObject({ state: "synced" });
		const readNote = () => both(root);
		// The queue file cannot be written: its directory is a file. The local write is done before that.
		const broken = captureMeetingPending(
			{ tasksFile, syncConfig, ownerNames: ME, queuePath: join(syncConfig.tokenFile, "queue.json") },
			readNote,
		);
		expect(broken).toMatchObject({ captured: 0, remaining: 1, result: { queued: 0, failed: 1 } });
		const summaryIds = state
			.read()
			.items.filter((item) => item.captureKind === "summary")
			.map((item) => item.id);
		expect(summaryIds).toHaveLength(4);
		expect(readQueue(defaultQueuePath(tasksFile)).items).toEqual([]);
		// The entry says which stored follow-ups have no queue entry. It holds ids, and no meeting text.
		expect(readMeetingPending(tasksFile)).toMatchObject([{ path: both(root).path, queueOwed: summaryIds }]);
		expect(readFileSync(meetingPendingPath(tasksFile), "utf8")).not.toMatch(/pilot|Register|signed|supplier/u);
		// The next pass creates nothing, and it still queues the follow-ups that the failed pass stored.
		const retried = captureMeetingPending({ tasksFile, syncConfig, ownerNames: ME }, readNote);
		expect(retried).toMatchObject({ captured: 1, remaining: 0, result: { created: 0, queued: 1, failed: 0 } });
		const queued = readQueue(defaultQueuePath(tasksFile)).items;
		expect(queued).toHaveLength(1);
		expect(queued[0]).toMatchObject({ op: "ingestMeeting" });
		expect(
			(queued[0] as { batch: { items: ReadonlyArray<{ id: string }> } }).batch.items.map((item) => item.id),
		).toEqual(summaryIds);
		expect(await flushTasksQueue({ tasksFile, syncConfig })).toMatchObject({ state: "synced", remaining: 0 });
		expect(new TasksState(remoteFile).read().items.filter((item) => item.captureKind === "summary")).toHaveLength(4);
		// Nothing is queued a second time.
		expect(captureMeetingPending({ tasksFile, syncConfig, ownerNames: ME }, readNote)).toMatchObject({
			captured: 0,
			result: { queued: 0 },
		});
		expect(captureMeetingFollowups([both(root)], { tasksFile, syncConfig, ownerNames: ME })).toMatchObject({
			created: 0,
			queued: 0,
		});
		expect(readQueue(defaultQueuePath(tasksFile)).items).toEqual([]);
	});

	it("keeps the owed ids that a deferred pass did not queue", async () => {
		const { root, remoteFile, tasksFile, syncConfig } = await setup();
		const state = new TasksState(tasksFile);
		expect(
			captureMeetingFollowups([both(root)], { tasksFile, syncConfig, ownerNames: ME, serviceCapable: false }),
		).toMatchObject({ created: 2, queued: 1, deferred: 1 });
		expect(await flushTasksQueue({ tasksFile, syncConfig, transport: oldService([]) })).toMatchObject({
			state: "synced",
		});
		const readNote = () => both(root);
		// The full capture stores the Next Steps items, and its queue write fails.
		captureMeetingPending(
			{ tasksFile, syncConfig, ownerNames: ME, queuePath: join(syncConfig.tokenFile, "queue.json") },
			readNote,
		);
		const summaryIds = state
			.read()
			.items.filter((item) => item.captureKind === "summary")
			.map((item) => item.id);
		expect(readMeetingPending(tasksFile)).toMatchObject([{ queueOwed: summaryIds }]);
		// The service gives no answer, so this pass uses the older shape. It queues no Next Steps item.
		expect(
			captureMeetingFollowups([both(root)], { tasksFile, syncConfig, ownerNames: ME, serviceCapable: false }),
		).toMatchObject({ created: 0, failed: 0 });
		expect(readMeetingPending(tasksFile)).toMatchObject([{ queueOwed: summaryIds }]);
		// The later full capture creates nothing and still queues them.
		expect(captureMeetingPending({ tasksFile, syncConfig, ownerNames: ME }, readNote)).toMatchObject({
			captured: 1,
			remaining: 0,
			result: { created: 0, queued: 1, failed: 0 },
		});
		expect(await flushTasksQueue({ tasksFile, syncConfig })).toMatchObject({ state: "synced", remaining: 0 });
		expect(new TasksState(remoteFile).read().items.filter((item) => item.captureKind === "summary")).toHaveLength(4);
	});

	it("keeps the entry and its owed ids when a pass runs with no sync", async () => {
		const { root, remoteFile, tasksFile, syncConfig } = await setup();
		const state = new TasksState(tasksFile);
		captureMeetingFollowups([both(root)], { tasksFile, syncConfig, ownerNames: ME, serviceCapable: false });
		await flushTasksQueue({ tasksFile, syncConfig, transport: oldService([]) });
		const readNote = () => both(root);
		// The full capture stores the Next Steps items, and its queue write fails.
		captureMeetingPending(
			{ tasksFile, syncConfig, ownerNames: ME, queuePath: join(syncConfig.tokenFile, "queue.json") },
			readNote,
		);
		const summaryIds = state
			.read()
			.items.filter((item) => item.captureKind === "summary")
			.map((item) => item.id);
		expect(readMeetingPending(tasksFile)).toMatchObject([{ queueOwed: summaryIds }]);
		// A pass with no sync queues nothing. The entry stays, with the ids that the queue still needs.
		expect(captureMeetingPending({ tasksFile, ownerNames: ME }, readNote)).toMatchObject({
			captured: 0,
			remaining: 1,
			result: { created: 0, queued: 0, failed: 0 },
		});
		expect(readMeetingPending(tasksFile)).toMatchObject([{ queueOwed: summaryIds }]);
		// The next pass with sync queues them.
		expect(captureMeetingPending({ tasksFile, syncConfig, ownerNames: ME }, readNote)).toMatchObject({
			captured: 1,
			remaining: 0,
			result: { created: 0, queued: 1, failed: 0 },
		});
		expect(await flushTasksQueue({ tasksFile, syncConfig })).toMatchObject({ state: "synced", remaining: 0 });
		expect(new TasksState(remoteFile).read().items.filter((item) => item.captureKind === "summary")).toHaveLength(4);
		// A pending note with no owed id leaves the list on a pass with no sync, as before.
		const plain = await setup();
		captureMeetingFollowups([both(plain.root)], {
			tasksFile: plain.tasksFile,
			syncConfig: plain.syncConfig,
			ownerNames: ME,
			serviceCapable: false,
		});
		expect(
			captureMeetingPending({ tasksFile: plain.tasksFile, ownerNames: ME }, () => both(plain.root)),
		).toMatchObject({ captured: 1, remaining: 0 });
	});

	it("reads a pending list from before the queue mark, and drops a mark that is not a list of ids", async () => {
		const { root, tasksFile } = await setup();
		const entry = {
			path: both(root).path,
			fingerprint: "fathom:501:2026-11-27T09:40:00Z",
			firstSeenAt: "2026-12-01T08:00:00.000Z",
			attempts: 0,
			lastFailedDay: null,
		};
		const write = (extra: object) =>
			writeFileSync(
				meetingPendingPath(tasksFile),
				JSON.stringify({ version: 1, items: [{ ...entry, ...extra }], stuck: [], stuckDropped: 0 }),
			);
		write({});
		expect(readMeetingPending(tasksFile)).toEqual([entry]);
		expect(Object.keys(readMeetingPending(tasksFile)[0]!)).not.toContain("queueOwed");
		for (const queueOwed of [true, "id", [], [7, null, ""]]) {
			write({ queueOwed });
			expect(Object.keys(readMeetingPending(tasksFile)[0]!)).not.toContain("queueOwed");
		}
		write({ queueOwed: ["one", 7, "two"] });
		expect(readMeetingPending(tasksFile)[0]!.queueOwed).toEqual(["one", "two"]);
	});

	const at =
		(day: string, time = "08:00:00") =>
		() =>
			new Date(`${day}T${time}.000Z`);

	it("moves a pending note that cannot be read to the stuck list after three days with a failed pass", async () => {
		const { root, tasksFile } = await setup();
		const list = () => readMeetingPendingList(tasksFile);
		captureMeetingFollowups([both(root)], {
			tasksFile,
			ownerNames: ME,
			serviceCapable: false,
			clock: at("2026-12-01"),
		});
		const missing = () => null;
		const pass = (day: string, time?: string, read: Parameters<typeof captureMeetingPending>[1] = missing) =>
			captureMeetingPending({ tasksFile, ownerNames: ME, clock: at(day, time) }, read);
		// Two passes on one day count one time.
		expect(pass("2026-12-01")).toMatchObject({ captured: 0, remaining: 1, stuck: 0, newlyStuck: [] });
		expect(pass("2026-12-01", "20:00:00")).toMatchObject({ remaining: 1, stuck: 0 });
		expect(list().items[0]).toMatchObject({ attempts: 1, lastFailedDay: "2026-12-01" });
		// Another fingerprint in the file, and a reader that throws, are failed passes too.
		expect(
			pass("2026-12-02", undefined, () => ({ ...both(root), fingerprint: "fathom:9:2026-11-27T09:40:00Z" })),
		).toMatchObject({
			remaining: 1,
			stuck: 0,
		});
		expect(list().items[0]).toMatchObject({ attempts: 2, lastFailedDay: "2026-12-02" });
		// The third day: the entry is stuck. It is named in this pass and kept in the file.
		const third = pass("2026-12-03", undefined, () => {
			throw new Error("unreadable");
		});
		expect(third).toMatchObject({
			captured: 0,
			remaining: 0,
			stuck: 1,
			newlyStuck: [both(root).path],
			stuckDropped: 0,
		});
		expect(list()).toMatchObject({
			items: [],
			stuck: [
				{
					path: both(root).path,
					fingerprint: "fathom:501:2026-11-27T09:40:00Z",
					attempts: 3,
					stuckAt: "2026-12-03T08:00:00.000Z",
				},
			],
		});
		// A later pass has nothing to do and names nothing again.
		expect(readMeetingPending(tasksFile)).toEqual([]);
		expect(pass("2026-12-04")).toMatchObject({ captured: 0, remaining: 0, stuck: 1, newlyStuck: [] });
		// A full capture of the same note (capture-note --apply) takes it off the stuck list.
		expect(captureMeetingFollowups([both(root)], { tasksFile, ownerNames: ME })).toMatchObject({
			created: 4,
			failed: 0,
		});
		expect(list()).toMatchObject({ items: [], stuck: [] });
	});

	it("moves a pending note to the stuck list after seven days, and keeps one that can be read", async () => {
		const { root, tasksFile } = await setup();
		const gone = { ...both(root), path: join(root, "gone.md"), fingerprint: "fathom:777:2026-11-20T09:00:00Z" };
		captureMeetingFollowups([gone, both(root)], {
			tasksFile,
			ownerNames: ME,
			serviceCapable: false,
			clock: at("2026-12-01"),
		});
		const read = (entry: { path: string }) => (entry.path === gone.path ? null : both(root));
		// Day 8: one failed pass only, but the entry is seven days old. The other note is captured.
		const pass = captureMeetingPending({ tasksFile, ownerNames: ME, clock: at("2026-12-08") }, read);
		expect(pass).toMatchObject({ captured: 1, remaining: 0, stuck: 1, newlyStuck: [gone.path] });
		expect(readMeetingPendingList(tasksFile).stuck.map((entry) => [entry.path, entry.attempts])).toEqual([
			[gone.path, 1],
		]);
		// The stuck list keeps its newest 200 entries and counts the others.
		const many = Array.from({ length: 205 }, (_, index) => ({
			...both(root),
			path: join(root, `lost-${index}.md`),
			fingerprint: `fathom:${1000 + index}:2026-11-20T09:00:00Z`,
		}));
		captureMeetingFollowups(many, { tasksFile, ownerNames: ME, serviceCapable: false, clock: at("2026-12-01") });
		const swept = captureMeetingPending({ tasksFile, ownerNames: ME, clock: at("2026-12-09") }, () => null);
		expect(swept.newlyStuck).toHaveLength(205);
		expect(swept).toMatchObject({ remaining: 0, stuck: 200, stuckDropped: 6 });
		expect(readMeetingPendingList(tasksFile).stuck.at(-1)!.path).toBe(join(root, "lost-204.md"));
	});

	it("reports a damaged list, a full list and a list that cannot be written, and still stores the action items", async () => {
		const { root, tasksFile } = await setup();
		const store = { tasksFile, ownerNames: ME, serviceCapable: false } as const;
		// A damaged list is moved aside, the result names the moved file, and a new list starts.
		writeFileSync(meetingPendingPath(tasksFile), "{ not json");
		expect(readMeetingPending(tasksFile)).toEqual([]);
		const damaged = captureMeetingFollowups([both(root)], store);
		expect(damaged).toMatchObject({ deferred: 1, failed: 0, failures: [] });
		expect(damaged.pendingDamaged).toMatch(/local\.json\.meeting-capture-pending\.json\.damaged-\d+$/u);
		expect(readFileSync(damaged.pendingDamaged!, "utf8")).toBe("{ not json");
		expect(readMeetingPending(tasksFile)).toHaveLength(1);
		expect(captureMeetingFollowups([both(root)], store)).not.toHaveProperty("pendingDamaged");
		// A full list drops no entry. The new note is not listed; the result says so, and its action items are stored.
		const full = join(root, "full.json");
		writeFileSync(
			meetingPendingPath(full),
			JSON.stringify({
				version: 1,
				items: Array.from({ length: 500 }, (_, index) => ({
					path: join(root, `note-${index}.md`),
					fingerprint: `fathom:${index}:2026-11-01T09:00:00Z`,
					firstSeenAt: "2026-11-30T09:00:00.000Z",
					attempts: 0,
					lastFailedDay: null,
				})),
				stuck: [],
				stuckDropped: 0,
			}),
		);
		const before = readFileSync(meetingPendingPath(full), "utf8");
		const refused = captureMeetingFollowups([both(root)], { ...store, tasksFile: full });
		expect(refused).toMatchObject({
			created: 2,
			deferred: 0,
			failed: 1,
			failures: [{ path: both(root).path, code: "pending_full" }],
		});
		expect(readFileSync(meetingPendingPath(full), "utf8")).toBe(before);
		expect(readMeetingPending(full)[0]!.path).toBe(join(root, "note-0.md"));
		// A list that cannot be written: the same, with its own code. A later capture-note adds the Next Steps.
		const blocked = join(root, "blocked.json");
		mkdirSync(meetingPendingPath(blocked));
		const unwritable = captureMeetingFollowups([both(root)], { ...store, tasksFile: blocked });
		expect(unwritable).toMatchObject({
			created: 2,
			deferred: 0,
			failed: 1,
			failures: [{ path: both(root).path, code: "pending_unwritable" }],
		});
		expect(captureMeetingFollowups([both(root)], { tasksFile: blocked, ownerNames: ME })).toMatchObject({
			created: 4,
			existing: 2,
			failed: 0,
		});
		// A note whose fingerprint the note reader refuses is never listed: a later pass could not read it.
		const odd = { ...both(root), fingerprint: "fathom:rec-abc:" };
		const other = join(root, "odd.json");
		expect(captureMeetingFollowups([odd], { ...store, tasksFile: other })).toMatchObject({
			created: 2,
			deferred: 0,
			failed: 1,
			failures: [{ path: odd.path, code: "fingerprint_not_standard" }],
		});
		expect(readMeetingPending(other)).toEqual([]);
		// With a capable service the same note is captured in full, with no failure.
		expect(
			captureMeetingFollowups([odd], { tasksFile: join(root, "odd-capable.json"), ownerNames: ME }),
		).toMatchObject({
			created: 6,
			failed: 0,
		});
		// With Next Steps capture off there is nothing to wait for.
		const off = join(root, "off.json");
		expect(
			captureMeetingFollowups([both(root)], { tasksFile: off, nextSteps: false, serviceCapable: false }),
		).toMatchObject({
			deferred: 0,
			failed: 0,
		});
		expect(readMeetingPending(off)).toEqual([]);
	});

	it("never replaces a pending list that is there and cannot be read", async () => {
		// The administrator reads every file, so the case cannot be made.
		if (process.getuid?.() === 0) return;
		const { root, tasksFile } = await setup();
		const store = { tasksFile, ownerNames: ME, serviceCapable: false } as const;
		expect(captureMeetingFollowups([both(root)], store)).toMatchObject({ deferred: 1, failed: 0 });
		const listPath = meetingPendingPath(tasksFile);
		const before = readFileSync(listPath, "utf8");
		const later = { ...both(root), path: join(root, "later.md"), fingerprint: "fathom:502:2026-11-28T09:40:00Z" };
		chmodSync(listPath, 0o000);
		const result = Result.try(() => captureMeetingFollowups([later], store));
		chmodSync(listPath, 0o600);
		// The new note is not listed, its action items are stored, and the earlier entry is still in the list.
		expect(Result.getOrThrow(result)).toMatchObject({
			created: 2,
			deferred: 0,
			failed: 1,
			failures: [{ path: later.path, code: "pending_unwritable" }],
		});
		expect(readFileSync(listPath, "utf8")).toBe(before);
		expect(readMeetingPending(tasksFile).map((entry) => entry.path)).toEqual([both(root).path]);
	});

	it("does not count a note as deferred when the reader of the list would drop its entry", async () => {
		const { root, tasksFile } = await setup();
		const store = { tasksFile, ownerNames: ME, serviceCapable: false } as const;
		const path = (length: number) => join(root, "n".repeat(length - root.length - 4)).concat(".md");
		const long = { ...both(root), path: path(513) };
		expect(long.path).toHaveLength(513);
		// The store takes a source path of 512 characters at most, so it refuses the action items too.
		expect(captureMeetingFollowups([long], store)).toMatchObject({
			created: 0,
			deferred: 0,
			failed: 1,
			failures: [
				{ path: long.path, code: "pending_entry_invalid" },
				{ path: long.path, code: "invalid_source" },
			],
		});
		expect(readMeetingPendingList(tasksFile)).toMatchObject({ items: [], stuck: [] });
		// The longest path that the reader takes is listed, and it reads back.
		const limit = { ...both(root), path: path(512), fingerprint: "fathom:502:2026-11-28T09:40:00Z" };
		expect(captureMeetingFollowups([limit], store)).toMatchObject({ deferred: 1, failed: 0 });
		expect(readMeetingPending(tasksFile).map((entry) => entry.path)).toEqual([limit.path]);
	});

	it("reports a pending list that cannot be updated, and does not stop the pass", async () => {
		if (process.getuid?.() === 0) return;
		const { root } = await setup();
		const cache = join(root, "cache");
		mkdirSync(cache);
		const tasksFile = join(cache, "tasks.json");
		captureMeetingFollowups([both(root)], {
			tasksFile,
			ownerNames: ME,
			serviceCapable: false,
			clock: at("2026-12-01"),
		});
		const before = readFileSync(meetingPendingPath(tasksFile), "utf8");
		// The note file is gone and the list is seven days old, so the pass wants to move the entry to the stuck list.
		chmodSync(cache, 0o500);
		const pass = Result.try(() =>
			captureMeetingPending({ tasksFile, ownerNames: ME, clock: at("2026-12-09") }, () => null),
		);
		chmodSync(cache, 0o700);
		const result = Result.getOrThrow(pass);
		expect(result).toMatchObject({ captured: 0, remaining: 1, stuck: 0, newlyStuck: [] });
		expect(typeof result.updateFailed).toBe("string");
		// The entry is unchanged, so the next pass tries it again; a pass with no failure has no such field.
		expect(readFileSync(meetingPendingPath(tasksFile), "utf8")).toBe(before);
		const next = captureMeetingPending({ tasksFile, ownerNames: ME, clock: at("2026-12-09") }, () => null);
		expect(next).toMatchObject({ remaining: 0, stuck: 1, newlyStuck: [both(root).path] });
		expect(next).not.toHaveProperty("updateFailed");
	});
});
