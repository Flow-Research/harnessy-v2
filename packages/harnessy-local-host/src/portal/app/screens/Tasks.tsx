/**
 * Tasks. The Focus tab comes first: the stored items that need attention, in
 * ranked groups (see `TasksFocus.tsx`). The other tabs list every task:
 * today's brief items and native store items first; reminders, the
 * first-week register and project status.md lists sit behind Other sources.
 * Follow-ups (things waiting on someone, or owed to someone) have their own
 * tabs: open follow-ups by priority then due date, and the overdue ones.
 * Completion, add, insert, edit, reorder, priority, outcomes and resolving a
 * follow-up go to the task store through the portal, which sends each change to
 * the hosted store or queues it. The header shows the sync state. Source
 * Markdown and notes files are never written from here.
 */
import { type FormEvent, useEffect, useRef, useState } from "react";

import { CommandChip } from "../components/actions.tsx";
import { EmptyState, Stat, StatusDot, type TabItem, Tabs, type Tone, WithTile } from "../components/primitives.tsx";
import { ScreenHeader } from "../components/Shell.tsx";
import type { Task, TaskSync, TasksResponse } from "../lib/api-types.ts";
import { useResource } from "../lib/data.tsx";
import { dayLabel, relativeTime, visibleTitle } from "../lib/format.ts";
import { usePhoneLayout } from "../lib/media.ts";
import { routeHref } from "../lib/router.ts";
import type { SessionClient } from "../lib/session.ts";
import { dueChoices, lagosToday } from "../lib/task-days.ts";
import { FocusView, focusHeaderCounts, usePendingCommit } from "./TasksFocus.tsx";
import "./tasks.css";

export { dueChoices, lagosToday } from "../lib/task-days.ts";

/** A tab that lists tasks with the page's own filters. The Focus tab is not one: it shows what `buildFocus` returns. */
export type TaskTab = "mine" | "waiting" | "followups" | "overdue" | "project" | "done";
export type TaskView = "focus" | TaskTab;

export const TASK_TABS: ReadonlyArray<TaskTab> = ["mine", "waiting", "followups", "overdue", "project", "done"];
/** The route segment that opens a tab with Other sources on (`#/tasks/mine/other`). */
export const TASK_OTHER_SOURCES = "other";

const STATUS_TONE: Readonly<Record<Task["status"], Tone>> = {
	todo: "idle",
	doing: "attention",
	waiting: "idle",
	done: "ok",
	dropped: "idle",
};

const open = (task: Task) => task.status !== "done" && task.status !== "dropped";

/** The owner as the list shows it. An item from the brief or your own list with no owner is yours. */
export const ownerText = (task: Task): string =>
	task.owner ?? (task.source.kind === "brief" || task.source.kind === "native" ? "me" : "unknown");

const SYNC_REASON: Readonly<Record<string, string>> = {
	unreachable: "the task service did not answer",
	sync_unreachable: "the task service did not answer",
	service_too_old: "the task service is too old",
	sync_unauthorized: "the task service refused the token",
	missing_token: "token missing",
	invalid_sync_config: "the sync settings are not valid",
	invalid_queue: "the queue file cannot be read",
	invalid_rejected: "the rejected file cannot be read",
	pre_sync_copy_failed: "the safety copy could not be written",
	stale_revision: "the hosted list changed",
	sync_conflict: "the hosted list changed",
};

/** The sync state as one dot and a few words. */
export const syncStatus = (sync: TaskSync, now: number): { readonly tone: Tone; readonly label: string } => {
	if (!sync.configured) return { tone: "idle", label: "Not syncing (local only)" };
	// Changes that wait for a newer task service are not sent by a sync, so they are counted apart.
	const held = sync.heldBack?.count ?? 0;
	const sendable = Math.max(0, sync.pending - held);
	const waiting = sendable > 0 ? `${sendable} waiting to sync` : undefined;
	if (sync.lastError !== null) {
		const reason = SYNC_REASON[sync.lastError.code] ?? "the task service reported an error";
		return { tone: "danger", label: `Sync failed: ${reason}${waiting === undefined ? "" : `. ${waiting}`}` };
	}
	if (held > 0) {
		const text = held === 1 ? "1 change waits for a service update" : `${held} changes wait for a service update`;
		return { tone: "attention", label: waiting === undefined ? text : `${text}. ${waiting}` };
	}
	if (waiting !== undefined) return { tone: "attention", label: waiting };
	if (sync.lastSyncedAt === null) return { tone: "idle", label: "Not synced yet" };
	return { tone: "ok", label: `Synced ${relativeTime(sync.lastSyncedAt, now)}` };
};

const SyncChip = ({
	sync,
	now,
	busy,
	onSync,
}: {
	sync: TaskSync;
	now: number;
	busy: boolean;
	onSync: (() => void) | undefined;
}) => {
	const status = syncStatus(sync, now);
	return (
		<div className="task-sync">
			<StatusDot tone={status.tone} label={status.label} />
			{/* A write can wait for the task service for some seconds; say that it is in progress. */}
			{busy ? (
				<output>
					<StatusDot tone="attention" label="Saving…" pulse />
				</output>
			) : null}
			{sync.rejected > 0 ? (
				<>
					<StatusDot tone="danger" label={`${sync.rejected} rejected`} />
					<span className="fine-print">
						To see them, run <code>harnessy jarvis tasks rejected list</code>
					</span>
				</>
			) : null}
			{sync.safetyCopies !== null ? (
				<>
					<StatusDot tone="attention" label="A local change was set aside" />
					<span className="fine-print">
						For details, run <code>harnessy jarvis tasks list</code>
					</span>
				</>
			) : null}
			{sync.configured && onSync !== undefined ? (
				<button type="button" className="button button-sm" disabled={busy} onClick={onSync}>
					Sync now
				</button>
			) : null}
		</div>
	);
};

const isOverdue = (task: Task, today: string): boolean =>
	task.kind === "followup" && open(task) && task.due !== null && task.due < today;

/** Open follow-ups: priority first, then the earliest due date (undated last), then list order. */
const byPriorityThenDue = (tasks: ReadonlyArray<Task>): Task[] =>
	tasks
		.map((task, index) => ({ task, index }))
		.sort(
			(a, b) =>
				a.task.priority - b.task.priority ||
				(a.task.due ?? "9999-99-99").localeCompare(b.task.due ?? "9999-99-99") ||
				a.index - b.index,
		)
		.map((entry) => entry.task);

/** The tasks a tab shows, before the Other sources filter. */
export const tasksForTab = (
	tasks: ReadonlyArray<Task>,
	tab: TaskTab,
	today: string = lagosToday(),
): ReadonlyArray<Task> => {
	switch (tab) {
		case "mine":
			return tasks.filter((task) => open(task) && task.mine && task.status !== "waiting");
		case "waiting":
			return tasks.filter((task) => open(task) && (!task.mine || task.status === "waiting"));
		case "followups":
			return byPriorityThenDue(tasks.filter((task) => task.kind === "followup" && open(task)));
		case "overdue":
			return byPriorityThenDue(tasks.filter((task) => isOverdue(task, today)));
		case "project":
			return tasks
				.filter(open)
				.sort((a, b) =>
					a.project === b.project
						? 0
						: a.project === null
							? 1
							: b.project === null
								? -1
								: a.project.localeCompare(b.project),
				);
		case "done":
			return tasks.filter((task) => !open(task));
	}
};

/** Apply the Other sources filter: off shows only the primary group. */
export const tasksForView = (
	tasks: ReadonlyArray<Task>,
	tab: TaskTab,
	otherSources: boolean,
	today: string = lagosToday(),
): ReadonlyArray<Task> => {
	const shown = tasksForTab(tasks, tab, today);
	// Follow-ups come from your list and from reminders; both views show every one.
	if (tab === "followups" || tab === "overdue") return shown;
	// In-store done or dropped items stay visible on Done without the Other sources filter.
	return otherSources ? shown : shown.filter((task) => task.group === "primary" || (!open(task) && task.inStore));
};

const TABS: ReadonlyArray<TabItem<TaskTab>> = [
	{ id: "mine", label: "Mine" },
	{ id: "waiting", label: "Waiting on others" },
	{ id: "followups", label: "Follow-ups" },
	{ id: "overdue", label: "Overdue" },
	{ id: "project", label: "By project" },
	{ id: "done", label: "Done" },
];

/** Open tasks in project groups, in the order `tasksForTab` sorted them; `null` is "No project". */
export const projectGroups = (
	tasks: ReadonlyArray<Task>,
): ReadonlyArray<{ readonly project: string | null; readonly tasks: ReadonlyArray<Task> }> => {
	const groups: Array<{ project: string | null; tasks: Task[] }> = [];
	for (const task of tasks) {
		const last = groups[groups.length - 1];
		if (last !== undefined && last.project === task.project) last.tasks.push(task);
		else groups.push({ project: task.project, tasks: [task] });
	}
	return groups;
};

const TaskTitle = ({ task, expanded, onToggle }: { task: Task; expanded: boolean; onToggle: () => void }) => (
	<>
		<button type="button" className="link-button task-title-button" aria-expanded={expanded} onClick={onToggle}>
			{visibleTitle(task.title)}
		</button>
		{task.kind === "followup" ? <span className="pill">follow-up</span> : null}
		{isOverdue(task, lagosToday()) ? <span className="pill pill-attention">overdue</span> : null}
		{task.kind === "followup" && open(task) && task.waitingOn !== null ? (
			<span className="task-previous muted">waiting on {task.waitingOn}</span>
		) : null}
		{!open(task) && task.resolution !== null ? (
			<span className="task-previous muted">resolved: {task.resolution}</span>
		) : null}
		{task.raw ? <span className="pill">unparsed line</span> : null}
		{task.outcome === "carried" && task.carriedFrom !== null ? (
			<span className="pill">carried from {task.carriedFrom}</span>
		) : null}
		{task.sourceChanged ? (
			<span className="pill pill-attention" title="The line in the source file changed since an earlier read.">
				source changed
			</span>
		) : null}
		{task.sourceChanged && task.previousTitle !== null ? (
			<span className="task-previous muted">was: {visibleTitle(task.previousTitle)}</span>
		) : null}
	</>
);

/** Edit a stored item. A closed item keeps its owner and dates; only its title can change. */
const TaskEdit = ({
	task,
	onAct,
	busy,
}: {
	task: Task;
	onAct: (body: Record<string, unknown>) => void;
	busy: boolean;
}) => {
	const [title, setTitle] = useState(task.title);
	const [owner, setOwner] = useState(task.owner ?? "");
	const [waitingOn, setWaitingOn] = useState(task.waitingOn ?? "");
	const [date, setDate] = useState("");
	const editable = open(task);
	const set: Record<string, unknown> = {};
	if (title.trim() !== "" && title.trim() !== task.title) set.title = title.trim();
	if (editable && owner.trim() !== (task.owner ?? "")) set.owner = owner.trim() === "" ? null : owner.trim();
	if (editable && waitingOn.trim() !== (task.waitingOn ?? ""))
		set.waitingOn = waitingOn.trim() === "" ? null : waitingOn.trim();
	// A due-date choice also saves what is typed in the fields above, so that text is not lost.
	const setDue = (due: string | null) => onAct({ action: "edit", id: task.id, set: { ...set, due } });
	const save = (event: FormEvent) => {
		event.preventDefault();
		if (Object.keys(set).length > 0) onAct({ action: "edit", id: task.id, set });
	};
	return (
		<div className="task-actions">
			<form className="task-edit" onSubmit={save}>
				<label className="task-field">
					<span className="label">Title</span>
					<input
						className="input"
						value={title}
						onChange={(event) => setTitle(event.target.value)}
						maxLength={300}
					/>
				</label>
				{editable ? (
					<>
						<label className="task-field">
							<span className="label">Owner (empty: no owner)</span>
							<input
								className="input"
								value={owner}
								onChange={(event) => setOwner(event.target.value)}
								maxLength={64}
							/>
						</label>
						<label className="task-field">
							<span className="label">Waiting on</span>
							<input
								className="input"
								value={waitingOn}
								onChange={(event) => setWaitingOn(event.target.value)}
								maxLength={120}
							/>
						</label>
					</>
				) : null}
				<div className="task-action-row">
					<button type="submit" className="button button-sm" disabled={busy || Object.keys(set).length === 0}>
						Save changes
					</button>
				</div>
			</form>
			{editable ? (
				<>
					<p className="label">Due date: {task.due === null ? "none" : dayLabel(task.due)}</p>
					<div className="task-action-row">
						{dueChoices(lagosToday()).map((choice) => (
							<button
								key={choice.label}
								type="button"
								className="button button-sm"
								disabled={busy || task.due === choice.day}
								onClick={() => setDue(choice.day)}
							>
								{choice.label}
							</button>
						))}
						<button
							type="button"
							className="button button-sm"
							disabled={busy || task.due === null}
							onClick={() => setDue(null)}
						>
							Clear
						</button>
					</div>
					<div className="task-action-row">
						<label className="task-field">
							<span className="label">Another date</span>
							<input
								className="input"
								type="date"
								value={date}
								onChange={(event) => setDate(event.target.value)}
							/>
						</label>
						<button
							type="button"
							className="button button-sm"
							disabled={busy || !/^\d{4}-\d{2}-\d{2}$/u.test(date)}
							onClick={() => setDue(date)}
						>
							Set date
						</button>
					</div>
				</>
			) : null}
		</div>
	);
};

const TaskDetail = ({
	task,
	client,
	onAct,
	busy,
	error,
}: {
	task: Task;
	client: SessionClient | undefined;
	onAct: (body: Record<string, unknown>) => void;
	busy: boolean;
	error: string | undefined;
}) => {
	const [owner, setOwner] = useState("");
	const [note, setNote] = useState("");
	return (
		<>
			{task.link !== null && /^https?:\/\//iu.test(task.link) ? (
				<p>
					<a href={task.link} target="_blank" rel="noopener noreferrer">
						Open the link
					</a>{" "}
					<span className="muted mono">{task.link}</span>
				</p>
			) : null}
			{task.resolvedAt !== null ? (
				<p className="muted">
					Resolved {dayLabel(lagosToday(new Date(task.resolvedAt)))}
					{task.resolution !== null ? `: ${task.resolution}` : ""}
				</p>
			) : null}
			{task.source.kind !== "native" ? (
				<>
					<p className="label">Open the source</p>
					<CommandChip
						command={`${task.source.path}:${task.source.line}`}
						note="Path and line; open it in your editor."
					/>
				</>
			) : (
				<p className="muted">This task lives in the local store. It is not a line in a source file.</p>
			)}
			<p className="label">Copy the task</p>
			<CommandChip command={task.title} />
			{client !== undefined && task.inStore ? (
				// A saved title, owner or waiting-on text remounts the form, so its fields show what the store holds.
				// A new due date does not: text that is typed and not saved stays in the fields.
				<TaskEdit
					key={`${task.title}\n${task.owner ?? ""}\n${task.waitingOn ?? ""}`}
					task={task}
					onAct={onAct}
					busy={busy}
				/>
			) : null}
			{client !== undefined && open(task) ? (
				<div className="task-actions">
					{task.kind === "followup" ? (
						<div className="task-action-row">
							<label className="task-field">
								<span className="label">Resolution note (optional)</span>
								<input
									className="input"
									value={note}
									onChange={(event) => setNote(event.target.value)}
									maxLength={500}
								/>
							</label>
							<button
								type="button"
								className="button button-sm"
								disabled={busy}
								onClick={() =>
									onAct(
										note.trim() === ""
											? { action: "resolve", id: task.id }
											: { action: "resolve", id: task.id, note: note.trim() },
									)
								}
							>
								Resolve
							</button>
						</div>
					) : null}
					<p className="label">Record an outcome</p>
					<div className="task-action-row">
						<button
							type="button"
							className="button button-sm"
							disabled={busy}
							onClick={() => onAct({ action: "outcome", id: task.id, outcome: "done" })}
						>
							Done
						</button>
						<button
							type="button"
							className="button button-sm"
							disabled={busy}
							onClick={() => onAct({ action: "outcome", id: task.id, outcome: "carried" })}
						>
							Carry
						</button>
						<button
							type="button"
							className="button button-sm"
							disabled={busy}
							onClick={() => onAct({ action: "outcome", id: task.id, outcome: "dropped" })}
						>
							Drop
						</button>
					</div>
					<div className="task-action-row">
						<label className="task-field">
							<span className="label">Delegate to</span>
							<input
								className="input"
								value={owner}
								onChange={(event) => setOwner(event.target.value)}
								maxLength={64}
							/>
						</label>
						<button
							type="button"
							className="button button-sm"
							disabled={busy || owner.trim() === ""}
							onClick={() =>
								onAct({ action: "outcome", id: task.id, outcome: "delegated", owner: owner.trim() })
							}
						>
							Delegate
						</button>
					</div>
				</div>
			) : null}
			{client !== undefined && error !== undefined ? (
				<p className="tone-danger" role="alert">
					{error}
				</p>
			) : null}
		</>
	);
};

const dueText = (task: Task): string => (task.due === null ? "–" : dayLabel(task.due));

const TaskRow = ({
	task,
	expanded,
	onToggle,
	client,
	onAct,
	onMove,
	busy,
	error,
	canMove,
}: {
	task: Task;
	expanded: boolean;
	onToggle: () => void;
	client: SessionClient | undefined;
	onAct: (body: Record<string, unknown>) => void;
	onMove: (id: string, direction: -1 | 1) => void;
	busy: boolean;
	error: string | undefined;
	canMove: boolean;
}) => (
	<>
		<tr className={task.raw ? "task-raw" : undefined}>
			<td className="task-check-cell">
				{client !== undefined && open(task) ? (
					<button
						type="button"
						className="task-check"
						aria-label={`Mark ${visibleTitle(task.title)} done`}
						disabled={busy}
						onClick={() => onAct({ action: "complete", id: task.id })}
					/>
				) : (
					<span className="task-check task-check-static" aria-hidden="true" />
				)}
			</td>
			<td>
				<TaskTitle task={task} expanded={expanded} onToggle={onToggle} />
			</td>
			<td className="text-2">{ownerText(task)}</td>
			<td className="text-2">{dueText(task)}</td>
			<td>
				<StatusDot tone={STATUS_TONE[task.status]} label={task.status} />
			</td>
			<td>
				{client !== undefined && task.inStore ? (
					<label className="task-priority">
						<span className="visually-hidden">Priority</span>
						<input
							// Remount when the stored priority changes (a move can change it), so the shown value follows.
							key={task.priority}
							className="input task-priority-input"
							type="number"
							min={0}
							max={10000}
							defaultValue={task.priority}
							disabled={busy}
							onBlur={(event) => {
								const value = Number(event.target.value);
								if (Number.isInteger(value) && value !== task.priority)
									onAct({ action: "setPriority", id: task.id, priority: value });
							}}
						/>
					</label>
				) : (
					<span className="text-2">{task.priority}</span>
				)}
			</td>
			<td>
				<span className="source-chip">{task.source.displayRef}</span>
			</td>
			<td>
				{canMove ? (
					<div className="task-reorder">
						<button
							type="button"
							className="button button-sm"
							disabled={busy}
							aria-label="Move up"
							onClick={() => onMove(task.id, -1)}
						>
							Up
						</button>
						<button
							type="button"
							className="button button-sm"
							disabled={busy}
							aria-label="Move down"
							onClick={() => onMove(task.id, 1)}
						>
							Down
						</button>
					</div>
				) : null}
			</td>
		</tr>
		{expanded ? (
			<tr className="task-detail">
				<td colSpan={8}>
					<TaskDetail task={task} client={client} onAct={onAct} busy={busy} error={error} />
				</td>
			</tr>
		) : null}
	</>
);

const TaskCard = ({
	task,
	expanded,
	onToggle,
	client,
	onAct,
	onMove,
	busy,
	error,
	canMove,
}: {
	task: Task;
	expanded: boolean;
	onToggle: () => void;
	client: SessionClient | undefined;
	onAct: (body: Record<string, unknown>) => void;
	onMove: (id: string, direction: -1 | 1) => void;
	busy: boolean;
	error: string | undefined;
	canMove: boolean;
}) => (
	<li className={task.raw ? "stack-card task-raw" : "stack-card"}>
		<div className="stack-card-title">
			<TaskTitle task={task} expanded={expanded} onToggle={onToggle} />
		</div>
		<div className="stack-card-meta">
			{client !== undefined && open(task) ? (
				<button
					type="button"
					className="task-check"
					aria-label={`Mark ${visibleTitle(task.title)} done`}
					disabled={busy}
					onClick={() => onAct({ action: "complete", id: task.id })}
				/>
			) : null}
			<span className="text-2">{ownerText(task)}</span>
			<span className="text-2">Due {dueText(task)}</span>
			<StatusDot tone={STATUS_TONE[task.status]} label={task.status} />
			<span className="source-chip">{task.source.displayRef}</span>
		</div>
		{canMove ? (
			<div className="task-reorder">
				<button type="button" className="button button-sm" disabled={busy} onClick={() => onMove(task.id, -1)}>
					Up
				</button>
				<button type="button" className="button button-sm" disabled={busy} onClick={() => onMove(task.id, 1)}>
					Down
				</button>
			</div>
		) : null}
		{expanded ? (
			<div className="stack-card-detail">
				<TaskDetail task={task} client={client} onAct={onAct} busy={busy} error={error} />
			</div>
		) : null}
	</li>
);

const AddForm = ({
	onAdd,
	busy,
	open: openForm,
	onOpenChange: setOpen,
}: {
	/** Resolves to true when the add is confirmed. */
	onAdd: (body: Record<string, unknown>) => Promise<boolean>;
	busy: boolean;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) => {
	const [title, setTitle] = useState("");
	const titleField = useRef<HTMLInputElement>(null);
	// The form opens from its button or from the `n` key; both start in the title field.
	useEffect(() => {
		if (openForm) titleField.current?.focus();
	}, [openForm]);
	// The id of this entry, made at its first submission. A submission that is sent again after a
	// failure has the same id, so the store keeps one item. A new title is a new entry.
	const [entryId, setEntryId] = useState<string | undefined>(undefined);
	const [owner, setOwner] = useState("");
	const [due, setDue] = useState("");
	const [priority, setPriority] = useState("0");
	const [index, setIndex] = useState("");
	const [followup, setFollowup] = useState(false);
	const [waitingOn, setWaitingOn] = useState("");
	const [link, setLink] = useState("");
	const submit = (event: FormEvent) => {
		event.preventDefault();
		const body: Record<string, unknown> = { action: "add", title: title.trim() };
		if (owner.trim() !== "") body.owner = owner.trim();
		if (due.trim() !== "") body.due = due.trim();
		if (followup) {
			body.kind = "followup";
			if (waitingOn.trim() !== "") body.waitingOn = waitingOn.trim();
			if (link.trim() !== "") body.link = link.trim();
		}
		const priorityValue = Number(priority);
		if (Number.isInteger(priorityValue)) body.priority = priorityValue;
		if (index.trim() !== "") {
			const value = Number(index);
			if (Number.isInteger(value)) {
				body.action = "insert";
				body.index = value;
			}
		}
		const id = entryId ?? globalThis.crypto.randomUUID();
		setEntryId(id);
		body.id = id;
		void onAdd(body).then((saved) => {
			// A failed add keeps the entry and its id, so the same item can be sent again.
			if (!saved) return;
			// Start the next add clean, so an owner, due date or position is never reused unseen.
			setTitle("");
			setEntryId(undefined);
			setOwner("");
			setDue("");
			setPriority("0");
			setIndex("");
			setFollowup(false);
			setWaitingOn("");
			setLink("");
			setOpen(false);
		});
	};
	if (!openForm)
		return (
			<button type="button" className="button" onClick={() => setOpen(true)}>
				Add task
			</button>
		);
	return (
		<form className="task-add" onSubmit={submit}>
			<label className="task-field">
				<span className="label">Title</span>
				<input
					ref={titleField}
					className="input"
					value={title}
					onChange={(event) => {
						setTitle(event.target.value);
						setEntryId(undefined);
					}}
					required
					maxLength={300}
				/>
			</label>
			<label className="task-filter">
				<input type="checkbox" checked={followup} onChange={(event) => setFollowup(event.target.checked)} />
				Follow-up
			</label>
			<label className="task-field">
				<span className="label">{followup ? "Who it is with (optional)" : "Owner (optional)"}</span>
				<input className="input" value={owner} onChange={(event) => setOwner(event.target.value)} maxLength={64} />
			</label>
			<label className="task-field">
				<span className="label">Due (YYYY-MM-DD)</span>
				<input className="input" value={due} onChange={(event) => setDue(event.target.value)} />
			</label>
			{followup ? (
				<>
					<label className="task-field">
						<span className="label">Waiting on (optional)</span>
						<input
							className="input"
							value={waitingOn}
							onChange={(event) => setWaitingOn(event.target.value)}
							maxLength={120}
						/>
					</label>
					<label className="task-field">
						<span className="label">Link (optional, https://…)</span>
						<input
							className="input"
							type="url"
							value={link}
							onChange={(event) => setLink(event.target.value)}
							maxLength={2048}
						/>
					</label>
				</>
			) : null}
			<label className="task-field">
				<span className="label">Priority (lower first)</span>
				<input
					className="input"
					type="number"
					min={0}
					max={10000}
					value={priority}
					onChange={(event) => setPriority(event.target.value)}
				/>
			</label>
			<label className="task-field">
				<span className="label">Insert at position (optional)</span>
				<input
					className="input"
					inputMode="numeric"
					value={index}
					onChange={(event) => setIndex(event.target.value)}
				/>
			</label>
			<div className="task-action-row">
				<button type="submit" className="button" disabled={busy || title.trim() === ""}>
					Save
				</button>
				<button type="button" className="button button-sm" onClick={() => setOpen(false)}>
					Cancel
				</button>
			</div>
		</form>
	);
};

export const TasksScreen = ({ rest, client }: { rest: ReadonlyArray<string>; client?: SessionClient }) => {
	const tasks = useResource<TasksResponse>("/v1/tasks");
	const [expanded, setExpanded] = useState<string | undefined>(undefined);
	const [otherSources, setOtherSources] = useState(false);
	const [adding, setAdding] = useState(false);
	// The Focus tab links to the tasks that are not in the store: `#/tasks/mine/other`.
	const wantsOther = rest[1] === TASK_OTHER_SOURCES;
	useEffect(() => {
		if (wantsOther) setOtherSources(true);
	}, [wantsOther]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | undefined>(undefined);
	// The error is about a delayed Done or Drop, not about the row whose detail is open.
	const [commitFailed, setCommitFailed] = useState(false);
	// The rows whose Done or Drop is stored while the read after it failed: the list that is shown
	// is the old one and still has them. They stay away until a later read gives the new list.
	const [unread, setUnread] = useState<ReadonlyArray<string>>([]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: `fetchedAt` changes with each new list
	useEffect(() => {
		if (tasks.status === "ok") setUnread((ids) => (ids.length === 0 ? ids : []));
	}, [tasks.status, tasks.fetchedAt]);
	const toggle = (id: string) => setExpanded(expanded === id ? undefined : id);
	const phone = usePhoneLayout();
	const tile = tasks.data?.tiles.tasks;
	const all = tile?.state === "ok" ? (tile.data?.tasks ?? []) : [];
	const focus = tile?.state === "ok" ? tile.data?.focus : undefined;
	// Focus is the default tab. A portal with no task store has no focus view, so its page opens on Mine.
	const view: TaskView =
		TASK_TABS.find((id) => id === rest[0]) ??
		(rest[0] !== "focus" && tile?.state === "ok" && focus === undefined ? "mine" : "focus");
	const tab: TaskTab = view === "focus" ? "mine" : view;
	/**
	 * Send each change in order, stopping at the first refusal, then read the list again. The page
	 * stays busy until the new list is shown, so no control can act on a row that the list no longer
	 * has. After a refusal the answer does not wait for that read. `held` is the row of a delayed
	 * Done or Drop: when its change is stored and that read fails, the row stays away.
	 */
	const sendAll = (bodies: ReadonlyArray<Record<string, unknown>>, held?: unknown): Promise<boolean> => {
		if (client === undefined) return Promise.resolve(false);
		setBusy(true);
		setError(undefined);
		setCommitFailed(false);
		const run = async () => {
			let changed = false;
			let saved = true;
			for (const body of bodies) {
				const result = await client.taskAction(body);
				if (result.kind !== "ok") {
					// A refused write can still have stored a derived row or changed the queue.
					changed = true;
					saved = false;
					if (result.kind === "error") setError(result.message);
					break;
				}
				changed = true;
				// A row derived from Markdown gets a store id on its first action; keep its detail open.
				const stored = (result.body as { item?: { id?: unknown } } | null)?.item?.id;
				if (typeof stored === "string" && typeof body.id === "string" && stored !== body.id)
					setExpanded((current) => (current === body.id ? stored : current));
			}
			const shown = (changed ? tasks.refresh() : Promise.resolve(true)).then((read) => {
				if (!read && saved && typeof held === "string") setUnread((ids) => [...ids, held]);
				setBusy(false);
			});
			if (saved) await shown;
			return saved;
		};
		return run();
	};
	// A Done or a Drop on the Focus tab waits for its Undo time. When the page is hidden or closed,
	// or the screen goes away, it is sent with `keepalive`, which does not need the page to stay.
	const commit = usePendingCommit(
		(body) =>
			sendAll([body], body.id).then((saved) => {
				if (!saved) setCommitFailed(true);
				return saved;
			}),
		client === undefined
			? undefined
			: async (body) => {
					const result = await client.taskAction(body, { keepalive: true });
					// The user is away. The alert and the row are there when the user comes back.
					if (result.kind === "error") {
						setError(result.message);
						setCommitFailed(true);
					}
					const read = await tasks.refresh();
					const held = body.id;
					if (!read && result.kind === "ok" && typeof held === "string") setUnread((ids) => [...ids, held]);
					return result.kind === "ok";
				},
	);
	/** A waiting Done or Drop goes first, so the store gets the changes in the order the user made them. */
	const actAll = async (bodies: ReadonlyArray<Record<string, unknown>>): Promise<boolean> => {
		if (await commit.flush()) return sendAll(bodies);
		// The waiting change was refused, so the change that the user just made was not sent. Say so.
		setError((message) => (message === undefined ? message : `${message} Your other change was not sent.`));
		return false;
	};
	const act = (body: Record<string, unknown>) => actAll([body]);
	// Another tab does not show the Undo control, so the waiting change is sent when the Focus tab is left.
	const flushPending = useRef(commit.flush);
	flushPending.current = commit.flush;
	useEffect(() => {
		if (view !== "focus") void flushPending.current();
	}, [view]);
	const hidden = unread.length === 0 ? commit.hidden : new Set([...commit.hidden, ...unread]);
	const counts = focus === undefined ? undefined : focusHeaderCounts(focus, hidden);
	// A row whose Done or Drop waits, is on its way, or is not in a new list yet, is in no tab and in no count.
	const listed = hidden.size === 0 ? all : all.filter((task) => !hidden.has(task.id));
	const move = (id: string, direction: -1 | 1) => {
		// The neighbour is the next stored row you can see in this view and group;
		// primary rows always sort above other-source rows, so a move never crosses.
		const visible = tasksForView(all, tab, otherSources).filter((task) => task.inStore);
		const index = visible.findIndex((task) => task.id === id);
		const moving = visible[index];
		if (moving === undefined) return;
		const neighbour = visible[index + direction];
		if (neighbour === undefined || neighbour.group !== moving.group) return;
		// Send every stored id (hidden ones too), with the task placed beside its neighbour.
		const ids = all.filter((task) => task.inStore && task.id !== id).map((task) => task.id);
		const at = ids.indexOf(neighbour.id) + (direction === 1 ? 1 : 0);
		ids.splice(at, 0, id);
		// The list sorts by priority before stored order, so a move past a task of
		// another priority takes that task's priority; otherwise it would not show.
		actAll(
			moving.priority === neighbour.priority
				? [{ action: "reorder", ids }]
				: [
						{ action: "setPriority", id: moving.id, priority: neighbour.priority },
						{ action: "reorder", ids },
					],
		);
	};
	return (
		<div className="screen task-screen">
			<ScreenHeader title="Tasks" />
			{/* On a phone this row stays at the top of the Focus tab while the groups scroll. */}
			<div className={view === "focus" ? "task-head task-head-pinned" : "task-head"}>
				{tile?.state === "ok" && tile.data?.sync !== undefined ? (
					<SyncChip
						sync={tile.data.sync}
						now={tasks.fetchedAt ?? Date.now()}
						busy={busy}
						onSync={client === undefined ? undefined : () => act({ action: "sync" })}
					/>
				) : null}
				{view === "focus" && counts !== undefined ? (
					<div className="stats stats-inline">
						<Stat value={counts.overdue} label="Overdue" tone={counts.overdue > 0 ? "danger" : undefined} />
						<Stat value={counts.dueToday} label="Due today" />
						<Stat value={counts.chase} label="To chase" />
						<Stat value={counts.mineOpen} label="Open for me" title="stored items, not snoozed" />
					</div>
				) : null}
			</div>
			<div className="screen-header task-header-actions">
				{client !== undefined ? <AddForm onAdd={act} busy={busy} open={adding} onOpenChange={setAdding} /> : null}
				{/*
				 * A refusal for a row with an open detail shows in that detail. A refused Done or Drop of
				 * the Focus tab is about another row, so it shows here. The Focus tab shows its own.
				 */}
				{error !== undefined && view !== "focus" && (commitFailed || !all.some((task) => task.id === expanded)) ? (
					<p className="form-error" role="alert">
						{error}
					</p>
				) : null}
				{unread.length > 0 ? (
					<p className="form-error" role="alert">
						Your change is saved, but the list could not be read again.{" "}
						<button type="button" className="button button-sm" onClick={() => void tasks.refresh()}>
							Read again
						</button>
					</p>
				) : null}
			</div>
			<Tabs<TaskView>
				label="Task views"
				items={[
					{ id: "focus", label: "Focus" },
					...TABS.map((item) => ({ ...item, count: tasksForView(listed, item.id, otherSources).length })),
				]}
				current={view}
				hrefOf={(id) => routeHref("tasks", id)}
			/>
			{view === "focus" ? (
				<>
					{tasks.status === "loading" ? <p className="muted">Loading</p> : null}
					<WithTile tile={tile}>
						{(data) =>
							data.focus === undefined ? (
								<EmptyState title="The focus view needs the task store.">
									<p>
										This portal has no task store that can be read.{" "}
										<a href={routeHref("tasks", "mine")}>Mine</a> lists the tasks from the source files.
									</p>
								</EmptyState>
							) : (
								<FocusView
									focus={data.focus}
									tasks={listed}
									writable={client !== undefined}
									busy={busy}
									error={error}
									phone={phone}
									adding={adding}
									pending={commit.pending}
									hidden={hidden}
									act={actAll}
									onCommit={commit.start}
									onUndo={commit.undo}
									onAdd={() => setAdding(true)}
									editForm={(task) => (
										// A saved title, owner or waiting-on text remounts the form, as in the other tabs.
										<TaskEdit
											key={`${task.title}\n${task.owner ?? ""}\n${task.waitingOn ?? ""}`}
											task={task}
											onAct={act}
											busy={busy}
										/>
									)}
								/>
							)
						}
					</WithTile>
				</>
			) : (
				<>
					<div className="task-toolbar">
						<label className="task-filter">
							<input
								type="checkbox"
								checked={otherSources}
								onChange={(event) => setOtherSources(event.target.checked)}
							/>
							Other sources
						</label>
						<p className="banner">
							Today&apos;s brief and your list come first. Reminders, the first-week register and project status
							files are under Other sources. Changes are saved to your task list, never to those files.
						</p>
					</div>
					{tasks.status === "loading" ? <p className="muted">Loading</p> : null}
					<WithTile tile={tile}>
						{(data) => {
							const shown = tasksForView(listed, tab, otherSources);
							const canReorder = tab === "mine" || tab === "waiting";
							return (
								<>
									{shown.length === 0 ? (
										<EmptyState
											title={
												tab === "overdue"
													? "No overdue follow-ups."
													: tab === "followups"
														? "No open follow-ups."
														: "No tasks here."
											}
										/>
									) : phone ? (
										<div className="stack-groups">
											{tab === "project" ? (
												projectGroups(shown).map((group) => (
													<section
														key={group.project === null ? "no-project" : `project:${group.project}`}
													>
														<h2 className="stack-group-title">
															{group.project ?? "No project"}
															<span className="tab-count"> {group.tasks.length}</span>
														</h2>
														<ul className="stack-cards" aria-label={group.project ?? "No project"}>
															{group.tasks.map((task) => (
																<TaskCard
																	key={task.id}
																	task={task}
																	expanded={expanded === task.id}
																	onToggle={() => toggle(task.id)}
																	client={client}
																	onAct={act}
																	onMove={move}
																	busy={busy}
																	error={expanded === task.id && !commitFailed ? error : undefined}
																	canMove={false}
																/>
															))}
														</ul>
													</section>
												))
											) : (
												<ul className="stack-cards" aria-label="Tasks">
													{shown.map((task) => (
														<TaskCard
															key={task.id}
															task={task}
															expanded={expanded === task.id}
															onToggle={() => toggle(task.id)}
															client={client}
															onAct={act}
															onMove={move}
															busy={busy}
															error={expanded === task.id && !commitFailed ? error : undefined}
															canMove={canReorder && task.inStore}
														/>
													))}
												</ul>
											)}
										</div>
									) : (
										<div className="table-scroll card">
											<table className="table">
												<thead>
													<tr>
														<th scope="col">
															<span className="visually-hidden">Done</span>
														</th>
														<th scope="col">Task</th>
														<th scope="col">Owner</th>
														<th scope="col">Due</th>
														<th scope="col">Status</th>
														<th scope="col">Priority</th>
														<th scope="col">Source</th>
														<th scope="col">
															<span className="visually-hidden">Order</span>
														</th>
													</tr>
												</thead>
												{tab === "project" ? (
													projectGroups(shown).map((group) => (
														<tbody
															key={group.project === null ? "no-project" : `project:${group.project}`}
														>
															<tr className="group-row">
																<th scope="colgroup" colSpan={8}>
																	{group.project ?? "No project"}
																	<span className="tab-count"> {group.tasks.length}</span>
																</th>
															</tr>
															{group.tasks.map((task) => (
																<TaskRow
																	key={task.id}
																	task={task}
																	expanded={expanded === task.id}
																	onToggle={() => toggle(task.id)}
																	client={client}
																	onAct={act}
																	onMove={move}
																	busy={busy}
																	error={expanded === task.id && !commitFailed ? error : undefined}
																	canMove={false}
																/>
															))}
														</tbody>
													))
												) : (
													<tbody>
														{shown.map((task) => (
															<TaskRow
																key={task.id}
																task={task}
																expanded={expanded === task.id}
																onToggle={() => toggle(task.id)}
																client={client}
																onAct={act}
																onMove={move}
																busy={busy}
																error={expanded === task.id && !commitFailed ? error : undefined}
																canMove={canReorder && task.inStore}
															/>
														))}
													</tbody>
												)}
											</table>
										</div>
									)}
									<details className="sources">
										<summary>Sources ({data.sources.length})</summary>
										<ul className="plain-list">
											{data.sources.map((source) => (
												<li key={`${source.kind}-${source.displayRef}`} className="split-line">
													<span className="mono">{source.displayRef}</span>
													<StatusDot
														tone={
															source.state === "ok"
																? "ok"
																: source.state === "missing"
																	? "idle"
																	: "danger"
														}
														label={
															source.state === "ok"
																? `${source.count} found`
																: (source.reason ?? source.state)
														}
													/>
												</li>
											))}
										</ul>
										{data.omitted > 0 ? <p className="fine-print">{data.omitted} more not shown.</p> : null}
									</details>
								</>
							);
						}}
					</WithTile>
				</>
			)}
		</div>
	);
};
