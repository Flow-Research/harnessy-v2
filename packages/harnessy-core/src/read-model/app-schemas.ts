/**
 * Schemas of the one Harnessy app's read routes: the Inbox, derived Tasks,
 * Jobs, the Life brief and weekly draft, community draft generation and Fathom
 * accounts.
 *
 * Phase A is read-only: an action is a hand-off (a link or an in-app route) or
 * text to copy. There is no `run` action kind yet, so a response that carries
 * one fails validation. All objects are closed and every string is bounded.
 */
import { type Static, type TLiteral, type TSchema, type TUnion, Type } from "typebox";

import { CommunityGenerationSchema, ReadStateSchema } from "./schemas.ts";

export { CommunityGenerationSchema };
export type { CommunityGenerationData } from "./schemas.ts";

const strict = { additionalProperties: false } as const;
const count = Type.Integer({ minimum: 0 });
const instant = Type.String({ format: "date-time" });
const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const day = Type.String({ pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
const code = Type.String({ maxLength: 64 });
/** A union of string literals that keeps its literal type. */
const literals = <const T extends readonly [string, ...string[]]>(values: T) =>
	Type.Union(values.map((value) => Type.Literal(value))) as unknown as TUnion<{
		-readonly [K in keyof T]: TLiteral<T[K]>;
	}>;

/** `handoff`: open the owning service or an in-app screen. `copy`: text to copy. */
export const AppActionSchema = Type.Object(
	{
		kind: literals(["handoff", "copy"] as const),
		label: Type.String({ maxLength: 64 }),
		/** A loopback URL or an in-app route (`#/…`) for a hand-off; the command for a copy. */
		target: Type.String({ maxLength: 512 }),
		note: nullable(Type.String({ maxLength: 160 })),
	},
	strict,
);

export const InboxSeveritySchema = literals(["action_required", "attention", "info"] as const);
export const InboxSourceSchema = literals([
	"community",
	"life",
	"meetings",
	"fathom",
	"jobs",
	"connections",
	"learning",
] as const);

export const InboxItemSchema = Type.Object(
	{
		/** Stable across reads, for example `community:2026-08-24` or `job:<label>:failing`. */
		key: Type.String({ maxLength: 160 }),
		severity: InboxSeveritySchema,
		source: InboxSourceSchema,
		title: Type.String({ maxLength: 160 }),
		context: Type.String({ maxLength: 300 }),
		detail: Type.String({ maxLength: 600 }),
		since: nullable(instant),
		owner: Type.Object(
			{
				service: Type.String({ maxLength: 64 }),
				port: nullable(Type.Integer({ minimum: 1, maximum: 65_535 })),
				label: Type.String({ maxLength: 96 }),
			},
			strict,
		),
		actions: Type.Array(AppActionSchema, { maxItems: 4 }),
	},
	strict,
);

export const InboxListSchema = Type.Object(
	{
		items: Type.Array(InboxItemSchema, { maxItems: 100 }),
		counts: Type.Object({ action_required: count, attention: count, info: count }, strict),
		/** The next scheduled job, for the empty state. */
		nextJob: nullable(Type.Object({ name: Type.String({ maxLength: 64 }), at: instant }, strict)),
		/** Sources that could not be read, as `name:reason` codes. */
		unreadable: Type.Array(Type.String({ maxLength: 96 }), { maxItems: 32 }),
	},
	strict,
);

export const TaskStatusSchema = literals(["todo", "doing", "waiting", "done", "dropped"] as const);
export const TaskOutcomeSchema = literals(["done", "carried", "dropped", "delegated"] as const);
export const TaskSourceKindSchema = literals([
	"brief",
	"reminders",
	"register",
	"status-md",
	"meeting",
	"native",
] as const);
export const TaskGroupSchema = literals(["primary", "other"] as const);

export const TaskSchema = Type.Object(
	{
		/** A store UUID, or the derived content hash before a task is ingested. */
		id: Type.String({
			pattern: "^([a-f0-9]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$",
		}),
		title: Type.String({ maxLength: 300 }),
		status: TaskStatusSchema,
		owner: nullable(Type.String({ maxLength: 64 })),
		due: nullable(day),
		project: nullable(Type.String({ maxLength: 64 })),
		/** The owner's own task (no owner named, or the owner named). */
		mine: Type.Boolean(),
		/** The line did not parse and is shown as written. */
		raw: Type.Boolean(),
		/** The task's line was edited in its source since an earlier read (kept for a day). */
		sourceChanged: Type.Boolean(),
		/** The task's title before that edit, when `sourceChanged`. */
		previousTitle: nullable(Type.String({ maxLength: 300 })),
		/** Lower numbers sort first in the primary list. */
		priority: Type.Integer({ minimum: 0, maximum: 10_000 }),
		/** Today's brief and native or open store items are `primary`; reminders, register and status.md are `other`. */
		group: TaskGroupSchema,
		outcome: nullable(TaskOutcomeSchema),
		carriedFrom: nullable(day),
		/** `followup` for something owed to or by someone else (waiting on, chase, reply); else `task`. */
		kind: literals(["task", "followup"] as const),
		/** What the follow-up is waiting on. */
		waitingOn: nullable(Type.String({ maxLength: 120 })),
		/** An http(s) link to where the follow-up came from (thread, doc, ticket). */
		link: nullable(Type.String({ maxLength: 2048 })),
		/** When a follow-up was resolved, and the note left with it. */
		resolvedAt: nullable(instant),
		resolution: nullable(Type.String({ maxLength: 500 })),
		/** Stable kind+title fingerprint, or null for a native task that has none. */
		fingerprint: nullable(Type.String({ pattern: "^[a-f0-9]{64}$" })),
		inStore: Type.Boolean(),
		/** The fields below come from the store. A row derived from Markdown that is not stored has none of them. */
		createdAt: Type.Optional(instant),
		/** Who set `due`: the user (`human`) or a capture that the user did not confirm (`candidate`). */
		dueAuthority: Type.Optional(nullable(literals(["human", "candidate"] as const))),
		/** Reminders stay silent until this day. */
		snoozedUntil: Type.Optional(nullable(day)),
		/** The last day the user chased the item, and the number of days recorded. */
		chasedAt: Type.Optional(nullable(day)),
		chaseCount: Type.Optional(count),
		/** A rank the user pinned by hand, used until `pinExpiresAt`. */
		manualPriority: Type.Optional(nullable(Type.Integer({ minimum: 0, maximum: 10_000 }))),
		pinExpiresAt: Type.Optional(nullable(instant)),
		importance: Type.Optional(nullable(literals(["I1", "I2", "I3", "I4"] as const))),
		/** When the user last edited the title. */
		editedAt: Type.Optional(nullable(instant)),
		captureKind: Type.Optional(nullable(literals(["action", "summary", "transcript"] as const))),
		source: Type.Object(
			{
				kind: TaskSourceKindSchema,
				path: Type.String({ maxLength: 512 }),
				line: Type.Integer({ minimum: 1 }),
				/** The source file's modified time. */
				revision: instant,
				displayRef: Type.String({ maxLength: 96 }),
			},
			strict,
		),
	},
	strict,
);

export const TaskSourceSchema = Type.Object(
	{
		kind: TaskSourceKindSchema,
		displayRef: Type.String({ maxLength: 96 }),
		state: ReadStateSchema,
		reason: nullable(code),
		count,
		truncated: Type.Boolean(),
	},
	strict,
);

/** How the local task store stands against the hosted store. Absent when the portal has no task store. */
export const TaskSyncSchema = Type.Object(
	{
		/** False when no hosted store is set up: every change stays in the local store. */
		configured: Type.Boolean(),
		/** The last sync that left no queued change, or null when none is recorded. */
		lastSyncedAt: nullable(instant),
		/** Changes applied locally that wait for the hosted store. */
		pending: count,
		/** Queued changes that the hosted store refused for good. */
		rejected: count,
		/**
		 * Queued changes that wait because the hosted store is too old for one of them, with the
		 * capabilities that it does not offer. Null when none wait, or when the portal has not asked yet.
		 */
		heldBack: nullable(Type.Object({ count, missing: Type.Array(code, { maxItems: 16 }) }, strict)),
		/**
		 * The copies of the local store that a sync made in the last 7 days, before it replaced a store with
		 * changes that were never queued: how many, and when the newest was made. Null when there is none.
		 */
		safetyCopies: nullable(Type.Object({ count, newest: instant }, strict)),
		/** The last failed portal write or sync since the portal started. A later success clears it. */
		lastError: nullable(Type.Object({ code, at: instant }, strict)),
		/** The revision of the local store, or null when it cannot be read. */
		revision: nullable(count),
	},
	strict,
);

/** One row of the focus view, as `buildFocus` returns it. */
export const FocusRowSchema = Type.Object(
	{
		id: Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$" }),
		title: Type.String({ maxLength: 300 }),
		kind: literals(["task", "followup"] as const),
		/** A row is always open: `todo`, `doing` or `waiting`. */
		status: TaskStatusSchema,
		owner: nullable(Type.String({ maxLength: 64 })),
		waitingOn: nullable(Type.String({ maxLength: 120 })),
		/** Whose item it is under the owner names: the user's, another person's, or not known. */
		ownerClass: literals(["self", "other", "unknown"] as const),
		counterparty: nullable(Type.String({ maxLength: 120 })),
		/** The stored due date. When `dueValid` is false it is not a real calendar day. */
		due: nullable(day),
		dueValid: Type.Boolean(),
		dueAuthority: nullable(literals(["human", "candidate"] as const)),
		/** False for a date that a capture set and the user did not confirm. */
		dateConfirmed: Type.Boolean(),
		daysLate: count,
		ageDays: count,
		project: nullable(Type.String({ maxLength: 64 })),
		link: nullable(Type.String({ maxLength: 2048 })),
		source: Type.Object({ kind: TaskSourceKindSchema, displayRef: Type.String({ maxLength: 96 }) }, strict),
		/** The pinned rank when a pin is active, else the computed rank. Lower comes first. */
		effectivePriority: Type.Number(),
		computedPriority: Type.Number(),
		quadrant: literals(["Q1", "Q2", "Q3", "Q4"] as const),
		pinned: Type.Boolean(),
		pinExpiresAt: nullable(instant),
		reasonCode: code,
		/** The one short phrase that says why the row is in its group. */
		reason: Type.String({ maxLength: 200 }),
		isNew: Type.Boolean(),
		newToChase: Type.Boolean(),
		chaseCount: count,
		chasedAt: nullable(day),
		createdAt: instant,
		needs: Type.Optional(literals(["owner", "date", "confirm-date"] as const)),
	},
	strict,
);

const focusRows = Type.Array(FocusRowSchema, { maxItems: 500 });

/**
 * The focus view of the stored tasks: ranked groups, built by `buildFocus` in Core. The page shows
 * the rows in this order. A row that exists only as a line in a Markdown file is in no group.
 */
export const FocusSchema = Type.Object(
	{
		/** The same ID means the same groups, order, reasons and warnings. */
		snapshotId: Type.String({ pattern: "^[a-f0-9]{64}$" }),
		revision: count,
		/** The Lagos calendar day of the read. */
		day,
		policyVersion: Type.String({ maxLength: 96 }),
		evaluatedAt: instant,
		/** Where the owner names came from. `login` and `none` give the warning `owner_names_not_configured`. */
		ownerNamesSource: literals(["flag", "config", "env", "login", "none"] as const),
		warnings: Type.Array(code, { maxItems: 16 }),
		groups: Type.Object(
			{
				overdue: focusRows,
				dueToday: focusRows,
				chase: focusRows,
				nextUp: focusRows,
				needsAttention: focusRows,
				new: focusRows,
				waiting: focusRows,
				later: focusRows,
			},
			strict,
		),
		counts: Type.Object(
			{
				overdue: count,
				dueToday: count,
				chase: count,
				nextUp: count,
				needsAttention: count,
				new: count,
				waiting: count,
				later: count,
				snoozed: count,
				open: count,
				mineOpen: count,
				unplaced: count,
			},
			strict,
		),
		/**
		 * The user's open rows that exist only as lines in Markdown files and do not wait on another
		 * person. They are in no group. The Mine tab shows them with Other sources on.
		 */
		otherSources: count,
	},
	strict,
);

export const TaskListSchema = Type.Object(
	{
		tasks: Type.Array(TaskSchema, { maxItems: 500 }),
		sources: Type.Array(TaskSourceSchema, { maxItems: 256 }),
		omitted: count,
		projectsTruncated: Type.Boolean(),
		sync: Type.Optional(TaskSyncSchema),
		/** Absent when the portal has no task store, or when the store cannot be read. */
		focus: Type.Optional(FocusSchema),
	},
	strict,
);

export const JobLivenessSchema = Type.Object(
	{
		host: literals(["127.0.0.1", "::1"] as const),
		port: Type.Integer({ minimum: 1, maximum: 65_535 }),
		open: Type.Boolean(),
	},
	strict,
);

export const JobSchema = Type.Object(
	{
		id: Type.String({ pattern: "^[a-z0-9-]{1,48}$" }),
		name: Type.String({ maxLength: 64 }),
		label: nullable(Type.String({ maxLength: 128 })),
		kind: literals(["timed", "service", "on-demand"] as const),
		schedule: nullable(Type.String({ maxLength: 64 })),
		nextRun: nullable(instant),
		lastActivity: nullable(Type.Object({ at: instant, evidence: Type.Literal("log-mtime") }, strict)),
		/** `null` when launchd could not be read; see `stateReason`. */
		loaded: nullable(Type.Boolean()),
		state: nullable(Type.String({ maxLength: 64 })),
		stateReason: nullable(code),
		pid: nullable(Type.Integer({ minimum: 1 })),
		lastExitCode: nullable(Type.Integer()),
		lastLogCode: nullable(code),
		port: nullable(Type.Integer({ minimum: 1, maximum: 65_535 })),
		liveness: Type.Array(JobLivenessSchema, { maxItems: 2 }),
		health: literals(["ok", "attention", "error", "idle", "unknown"] as const),
		healthReason: Type.String({ maxLength: 96 }),
		/** The LaunchAgent's `ProgramArguments`, environment omitted and possible secrets redacted. */
		programArguments: nullable(Type.Array(Type.String({ maxLength: 512 }), { maxItems: 32 })),
		notes: Type.Array(Type.String({ maxLength: 240 }), { maxItems: 8 }),
		controls: Type.Array(AppActionSchema, { maxItems: 8 }),
		/** Pausing or stopping this job stops publication; the app never offers it. */
		neverPause: Type.Boolean(),
	},
	strict,
);

export const JobListSchema = Type.Object(
	{
		jobs: Type.Array(JobSchema, { maxItems: 16 }),
		timezone: Type.Literal("Africa/Lagos"),
		errorCount: count,
	},
	strict,
);

export const FathomAccountsSchema = Type.Object(
	{
		intervalSeconds: count,
		accounts: Type.Array(
			Type.Object(
				{
					account: Type.String({ maxLength: 64 }),
					pending: nullable(count),
					processed: nullable(count),
					invalid: nullable(count),
					updatedAt: nullable(instant),
					ageSeconds: nullable(count),
					stale: Type.Boolean(),
				},
				strict,
			),
			{ maxItems: 32 },
		),
	},
	strict,
);

export const LifeWeeklyDraftSchema = Type.Object(
	{
		periodId: Type.String({ pattern: "^\\d{4}-W\\d{2}$" }),
		runHash: Type.String({ pattern: "^[a-f0-9]{64}$" }),
		text: Type.String({ maxLength: 64 * 1024 }),
		truncated: Type.Boolean(),
		bytes: count,
		modifiedAt: instant,
	},
	strict,
);

export const LifeBriefDatesSchema = Type.Object(
	{
		dates: Type.Array(Type.Object({ date: day, journaled: Type.Boolean(), bytes: count }, strict), {
			maxItems: 7,
		}),
	},
	strict,
);

export type AppActionData = Static<typeof AppActionSchema>;
export type InboxItemData = Static<typeof InboxItemSchema>;
export type InboxListData = Static<typeof InboxListSchema>;
export type InboxSeverity = Static<typeof InboxSeveritySchema>;
export type TaskData = Static<typeof TaskSchema>;
export type TaskSourceData = Static<typeof TaskSourceSchema>;
export type TaskListData = Static<typeof TaskListSchema>;
export type TaskSyncData = Static<typeof TaskSyncSchema>;
export type FocusRowData = Static<typeof FocusRowSchema>;
export type FocusData = Static<typeof FocusSchema>;
export type JobData = Static<typeof JobSchema>;
export type JobListData = Static<typeof JobListSchema>;
export type FathomAccountsData = Static<typeof FathomAccountsSchema>;
export type LifeWeeklyDraftData = Static<typeof LifeWeeklyDraftSchema>;
export type LifeBriefDatesData = Static<typeof LifeBriefDatesSchema>;
