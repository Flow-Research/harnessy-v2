/**
 * The Focus tab of the Tasks page: the stored tasks that need attention, in the
 * groups and the order that `buildFocus` in Core returns. This file never sorts
 * or filters a group; it only shows or hides rows that are already ranked.
 *
 * Each action goes through the task actions that the page already has
 * (`complete`, `outcome`, `edit`) and the page reads the list again after a
 * write, so a row always shows what the store holds. A refused write shows its
 * error and changes nothing.
 *
 * Done and Drop are delayed: the row leaves the list at once, and the write is
 * sent when the Undo time ends (see `usePendingCommit`). Undo sends nothing.
 */
import { ChevronDown, ChevronRight, MoreHorizontal } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";

import { DetailPane } from "../components/DetailPane.tsx";
import { StatusDot } from "../components/primitives.tsx";
import type { Focus, FocusRow, Task } from "../lib/api-types.ts";
import { dayLabel, plural, visibleTitle } from "../lib/format.ts";
import { isTyping, useScreenKeys } from "../lib/keys.tsx";
import { useWideLayout } from "../lib/media.ts";
import { routeHref } from "../lib/router.ts";
import { dayAfter, dueChoices, nextMonday } from "../lib/task-days.ts";

export type FocusGroupId = keyof Focus["groups"];
type Body = Record<string, unknown>;
type MenuKind = "snooze" | "date" | "delegate" | "more";

/** The keys of the Focus tab. They are off while a field has the focus. */
export const FOCUS_KEYS = {
	down: "j",
	up: "k",
	open: "Enter",
	done: "x",
	snooze: "s",
	snoozeTomorrow: "t",
	snoozeMonday: "m",
	date: "d",
	delegate: "a",
	chased: "c",
	drop: "#",
	edit: "e",
	add: "n",
	undo: "z",
	help: "?",
} as const;

/** How long the Undo control of a done or dropped row stays. The write is sent when this time ends. */
export const FOCUS_UNDO_MS = 6_000;
/** How many rows the "Needs a date or an owner" group shows before "Show all". */
export const FOCUS_NEEDS_SHOWN = 10;
/** How long a pin lasts. */
export const FOCUS_PIN_DAYS = 7;

/** A Done or a Drop that is not sent yet. */
export interface PendingCommit {
	/** The row that is hidden while the commit waits. */
	readonly id: string;
	readonly body: Body;
	/** The text beside the Undo control. */
	readonly text: string;
	/** Called when the commit is not sent, because a commit before it was refused. */
	readonly unsent?: () => void;
}

/** What the error says after it when a held Done or Drop was not sent. The Tasks screen adds the same words. */
const FOCUS_UNSENT = "Your other change was not sent.";

/**
 * Hold one Done or Drop for `FOCUS_UNDO_MS` before it is sent, so Undo has nothing to take back.
 *
 * - `start` holds a commit. A commit that is already held is sent first.
 * - `undo` forgets the held commit. Nothing is sent.
 * - `flush` sends the held commit now. The page calls it before each other write, before a sync
 *   and when the Focus tab is left. It resolves after the held commit and each commit that is
 *   already on its way have an answer, and to false when one of them was refused.
 * - When the page is hidden or closed, or the Tasks screen goes away, the held commit is sent with
 *   `leave`, which must not need the page to stay open.
 * - One rule of order for the Undo time and `flush`, while the page is alive: a commit is sent only
 *   after each commit that is already on its way was accepted. When one of them is refused, the commit
 *   is not sent: its row comes back and its `unsent` is called. The commits that were on their way when
 *   a commit was held count until it is sent, also when their answer came before the end of its Undo time.
 * - A commit that goes with `leave` does not wait for an earlier one: a page that closes runs no later
 *   step, so a commit that waits there is lost. A commit that already waits for an earlier one when the
 *   page is hidden or closed goes with `leave` at that moment, for the same reason. When the user comes
 *   back, the rule of order applies again to each later commit.
 *
 * `send` and `leave` must resolve only after the list was read again. `hidden` is the held row and
 * each row whose write is on its way: a row is in it from the moment its commit is held until the
 * write has an answer and the new list is shown. So the row cannot be acted on a second time while
 * the old list still has it. A refused write takes the row out of `hidden`, so it comes back.
 */
export const usePendingCommit = (
	send: (body: Body) => Promise<boolean>,
	leave: ((body: Body) => Promise<boolean>) | undefined,
): {
	readonly pending: PendingCommit | null;
	readonly hidden: ReadonlySet<string>;
	readonly start: (commit: PendingCommit) => void;
	readonly undo: () => void;
	readonly flush: () => Promise<boolean>;
} => {
	const [pending, setPending] = useState<PendingCommit | null>(null);
	const [settling, setSettling] = useState<ReadonlyArray<string>>([]);
	const held = useRef<PendingCommit | null>(null);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const sender = useRef(send);
	sender.current = send;
	const leaver = useRef(leave);
	leaver.current = leave;
	/** Take the held commit to send it. Its row stays hidden until `settled` runs. */
	const take = (): PendingCommit | null => {
		const commit = held.current;
		held.current = null;
		clearTimeout(timer.current);
		if (commit !== null) setSettling((ids) => [...ids, commit.id]);
		setPending(null);
		return commit;
	};
	const settled = (id: string) =>
		setSettling((ids) => {
			const at = ids.indexOf(id);
			return at === -1 ? ids : [...ids.slice(0, at), ...ids.slice(at + 1)];
		});
	/** Each commit that is sent and has no answer yet. `flush` waits for all of them. */
	const flying = useRef(new Set<Promise<boolean>>());
	/** The commits that were on their way when the held commit was held. Their answers stay here after they left `flying`. */
	const before = useRef<ReadonlyArray<Promise<boolean>>>([]);
	/** One function for each commit that waits for an earlier one: it starts that commit now, with `leave`. */
	const waiting = useRef(new Set<() => void>());
	const deliver = (
		commit: PendingCommit,
		run: (body: Body) => Promise<boolean>,
		/** True when the page is hidden or goes away: the write starts now, also behind an earlier commit. */
		leaving = false,
	): Promise<boolean> => {
		const earlier = [...new Set([...before.current, ...flying.current])];
		let started: Promise<boolean> | undefined;
		const go = (by: (body: Body) => Promise<boolean>): Promise<boolean> => {
			started ??= by(commit.body).catch(() => false);
			return started;
		};
		const rush = () => {
			if (leaver.current !== undefined) void go(leaver.current);
		};
		if (!leaving && earlier.length > 0) waiting.current.add(rush);
		// With nothing on its way the write starts now, with no later step.
		const answer =
			leaving || earlier.length === 0
				? go(run)
				: Promise.all(earlier).then((saved) => {
						waiting.current.delete(rush);
						// The page was left in the meantime, and the write went then.
						if (started !== undefined) return started;
						if (!saved.includes(false)) return go(run);
						commit.unsent?.();
						return false;
					});
		const sent: Promise<boolean> = answer.then((saved) => {
			flying.current.delete(sent);
			settled(commit.id);
			return saved;
		});
		flying.current.add(sent);
		return sent;
	};
	const flush = (): Promise<boolean> => {
		const commit = take();
		if (commit !== null) void deliver(commit, sender.current);
		return Promise.all(flying.current).then((saved) => !saved.includes(false));
	};
	const flusher = useRef(flush);
	flusher.current = flush;
	// biome-ignore lint/correctness/useExhaustiveDependencies: `take` and `deliver` read refs only; the listeners are set one time
	useEffect(() => {
		const left = () => {
			// A commit that waits for an earlier one would start in a later step, which a closed page does not run.
			for (const rush of [...waiting.current]) rush();
			const commit = take();
			if (commit === null) return;
			const run = leaver.current;
			if (run === undefined) settled(commit.id);
			else void deliver(commit, run, true);
		};
		const hidden = () => {
			if (document.visibilityState === "hidden") left();
		};
		document.addEventListener("visibilitychange", hidden);
		window.addEventListener("pagehide", left);
		return () => {
			document.removeEventListener("visibilitychange", hidden);
			window.removeEventListener("pagehide", left);
			// The screen goes away (another route): the commit must still reach the store.
			left();
		};
	}, []);
	const hidden = new Set(settling);
	if (pending !== null) hidden.add(pending.id);
	return {
		pending,
		hidden,
		start: (commit) => {
			const earlier = take();
			held.current = commit;
			setPending(commit);
			timer.current = setTimeout(() => void flusher.current(), FOCUS_UNDO_MS);
			if (earlier !== null) void deliver(earlier, sender.current);
			before.current = [...flying.current];
		},
		undo: () => {
			held.current = null;
			clearTimeout(timer.current);
			setPending(null);
		},
		flush,
	};
};

/** The four counts of the header, less the rows that wait for their commit or whose write is on its way. */
export const focusHeaderCounts = (
	focus: Focus,
	hidden: ReadonlySet<string>,
): { readonly overdue: number; readonly dueToday: number; readonly chase: number; readonly mineOpen: number } => {
	const holds = (group: FocusGroupId): number => focus.groups[group].filter((row) => hidden.has(row.id)).length;
	const mine = FOCUS_SECTIONS.reduce(
		(count, section) =>
			count + focus.groups[section.id].filter((row) => hidden.has(row.id) && row.ownerClass === "self").length,
		0,
	);
	return {
		overdue: focus.counts.overdue - holds("overdue"),
		dueToday: focus.counts.dueToday - holds("dueToday"),
		chase: focus.counts.chase - holds("chase"),
		mineOpen: focus.counts.mineOpen - mine,
	};
};

interface Section {
	readonly id: FocusGroupId;
	readonly title: string;
	readonly note?: string;
	/** The text of the empty group. A group with no text is hidden when it is empty. */
	readonly empty?: string;
	/** Closed until the user opens it. */
	readonly closed?: boolean;
}

/** The groups in the order of the page. */
export const FOCUS_SECTIONS: ReadonlyArray<Section> = [
	{ id: "overdue", title: "Overdue", empty: "Nothing overdue." },
	{ id: "dueToday", title: "Due today", empty: "Nothing due today." },
	{ id: "chase", title: "Chase", note: "Others are late", empty: "Nobody is late." },
	{ id: "nextUp", title: "Next up", empty: "No open tasks of yours." },
	{ id: "needsAttention", title: "Needs a date or an owner", empty: "Every item has a date and an owner." },
	{ id: "new", title: "New since yesterday" },
	{ id: "waiting", title: "Waiting on others", closed: true },
	{ id: "later", title: "Later", closed: true },
];

/** The groups that ask for action now. When all are empty the page shows one calm line in their place. */
const URGENT: ReadonlyArray<FocusGroupId> = ["overdue", "dueToday", "chase"];

/**
 * The importance rules of the priority engine. I1 protects a documented operating, funding or
 * research objective. I2 is a material financial, contractual or asset decision. I3 fulfils or
 * tracks a named external deliverable. I4 gates an agreed milestone or a named delivery sequence.
 */
export const FOCUS_IMPORTANCE: ReadonlyArray<{
	readonly value: "I1" | "I2" | "I3" | "I4";
	readonly label: string;
	readonly hint: string;
}> = [
	{
		value: "I1",
		label: "Objective (I1)",
		hint: "Protects a documented operating, funding or research objective.",
	},
	{
		value: "I2",
		label: "Money or contract (I2)",
		hint: "A material financial, contractual or asset decision.",
	},
	{
		value: "I3",
		label: "External deliverable (I3)",
		hint: "Fulfils or tracks a named external deliverable.",
	},
	{ value: "I4", label: "Milestone (I4)", hint: "Gates an agreed milestone or a named delivery sequence." },
];

/** The owner as a row shows it: "me", the other person's name, or "unknown". */
export const focusOwnerText = (row: FocusRow): string =>
	row.ownerClass === "self" ? "me" : row.ownerClass === "unknown" ? "unknown" : (row.counterparty ?? "someone else");

const HELP: ReadonlyArray<readonly [string, string]> = [
	[`${FOCUS_KEYS.down} / ${FOCUS_KEYS.up} or the arrow keys`, "Move to the next or the previous row"],
	[FOCUS_KEYS.open, "Open the detail"],
	[FOCUS_KEYS.done, "Mark done"],
	[
		`${FOCUS_KEYS.snooze} then ${FOCUS_KEYS.snoozeTomorrow} or ${FOCUS_KEYS.snoozeMonday}`,
		"Snooze until tomorrow or Monday",
	],
	[FOCUS_KEYS.date, "Set a date"],
	[FOCUS_KEYS.delegate, "Delegate"],
	[FOCUS_KEYS.chased, "Chased (rows under Chase)"],
	[FOCUS_KEYS.drop, "Drop"],
	[FOCUS_KEYS.edit, "Edit"],
	[FOCUS_KEYS.add, "Add a task"],
	[FOCUS_KEYS.undo, "Undo a Done, a Drop or a snooze, while its notice shows"],
	[FOCUS_KEYS.help, "Show or hide this list"],
];

/** What a row can do. Each one sends existing task actions and then the page reads the list again. */
interface RowHandlers {
	readonly done: (row: FocusRow) => void;
	readonly drop: (row: FocusRow) => void;
	readonly snooze: (row: FocusRow, until: string) => void;
	readonly setDate: (row: FocusRow, due: string | null) => void;
	readonly confirmDate: (row: FocusRow) => void;
	readonly delegate: (row: FocusRow, owner: string) => void;
	readonly chased: (row: FocusRow) => void;
	readonly edit: (row: FocusRow, set: Body) => void;
	readonly openDetail: (row: FocusRow, edit: boolean) => void;
	/** Put the keyboard cursor on the row. */
	readonly arm: (row: FocusRow) => void;
	readonly menu: (row: FocusRow, kind: MenuKind | null, returnFocus?: boolean) => void;
}

const chaseText = (row: FocusRow): string | undefined =>
	row.chaseCount === 0
		? undefined
		: `chased ${row.chaseCount === 1 ? "once" : `${row.chaseCount} times`}${row.chasedAt === null ? "" : `, last ${dayLabel(row.chasedAt)}`}`;

/** The due date of a row. A late date says "late"; a captured date says "unconfirmed" and one click confirms it. */
const DueChip = ({ row, busy, onConfirm }: { row: FocusRow; busy: boolean; onConfirm: (() => void) | undefined }) => {
	if (row.due === null) return <span className="focus-chip focus-chip-idle">no date</span>;
	if (!row.dueValid) return <span className="focus-chip focus-chip-danger">date not valid</span>;
	const day = dayLabel(row.due);
	if (!row.dateConfirmed)
		return onConfirm === undefined ? (
			<span className="focus-chip focus-chip-unconfirmed">{day} unconfirmed</span>
		) : (
			<button
				type="button"
				className="focus-chip focus-chip-unconfirmed"
				aria-label={`${day} unconfirmed. Confirm this date for ${visibleTitle(row.title)}`}
				title="Confirm this date"
				disabled={busy}
				onClick={onConfirm}
			>
				{day} unconfirmed
			</button>
		);
	return row.daysLate > 0 ? (
		<span className="focus-chip focus-chip-danger">{day}, late</span>
	) : (
		<span className="focus-chip">{day}</span>
	);
};

const SourceChip = ({ row }: { row: FocusRow }) =>
	row.link !== null && /^https?:\/\//iu.test(row.link) ? (
		<a
			className="source-chip focus-source"
			href={row.link}
			target="_blank"
			rel="noopener noreferrer"
			aria-label={`Open the source of ${visibleTitle(row.title)}: ${row.source.displayRef}`}
		>
			{row.source.displayRef}
		</a>
	) : (
		<span className="source-chip focus-source">{row.source.displayRef}</span>
	);

/** The small menu of a row: snooze days, due dates, the delegate field or the other actions. */
const RowMenu = ({
	kind,
	row,
	day,
	busy,
	on,
}: {
	kind: MenuKind;
	row: FocusRow;
	day: string;
	busy: boolean;
	on: RowHandlers;
}) => {
	const ref = useRef<HTMLDivElement>(null);
	const handlers = useRef(on);
	handlers.current = on;
	const [owner, setOwner] = useState("");
	const [date, setDate] = useState("");
	// The menu takes the focus when it opens, or when its content changes to another kind.
	// biome-ignore lint/correctness/useExhaustiveDependencies: `kind` is the reason to move the focus again
	useEffect(() => {
		ref.current?.querySelector<HTMLElement>("input, button:not([disabled])")?.focus();
	}, [kind]);
	useEffect(() => {
		const outside = (event: PointerEvent) => {
			if (!(event.target instanceof Element)) return;
			// The opener closes the menu with its own click.
			if (ref.current?.contains(event.target) === true || event.target.closest("[data-focus-opener]") !== null)
				return;
			handlers.current.menu(row, null);
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [row]);
	const title = visibleTitle(row.title);
	const delegate = (event: FormEvent) => {
		event.preventDefault();
		if (owner.trim() !== "") on.delegate(row, owner.trim());
	};
	return (
		// biome-ignore lint/a11y/useSemanticElements: a small group of controls beside a row, not a form field set
		<div
			ref={ref}
			className="focus-menu"
			role="group"
			aria-label={
				kind === "snooze"
					? `Snooze ${title}`
					: kind === "date"
						? `Set a date for ${title}`
						: kind === "delegate"
							? `Delegate ${title}`
							: `More actions for ${title}`
			}
			onKeyDown={(event) => {
				if (event.key === "Escape") {
					event.preventDefault();
					event.stopPropagation();
					on.menu(row, null, true);
				} else if (
					(event.key === "ArrowDown" || event.key === "ArrowUp") &&
					!(event.target instanceof HTMLInputElement)
				) {
					event.preventDefault();
					event.stopPropagation();
					const items = [...ref.current!.querySelectorAll<HTMLElement>("button:not([disabled]), input")];
					const at = items.indexOf(event.target as HTMLElement);
					items[(at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
				}
			}}
		>
			{kind === "snooze" ? (
				<>
					<p className="label">Snooze until</p>
					<button
						type="button"
						className="button button-sm button-block"
						disabled={busy}
						onClick={() => on.snooze(row, dayAfter(day, 1))}
					>
						Tomorrow <kbd>{FOCUS_KEYS.snoozeTomorrow}</kbd>
					</button>
					<button
						type="button"
						className="button button-sm button-block"
						disabled={busy}
						onClick={() => on.snooze(row, nextMonday(day))}
					>
						Monday <kbd>{FOCUS_KEYS.snoozeMonday}</kbd>
					</button>
				</>
			) : kind === "date" ? (
				<>
					<p className="label">Due date</p>
					{dueChoices(day).map((choice) => (
						<button
							key={choice.label}
							type="button"
							className="button button-sm button-block"
							disabled={busy || (row.due === choice.day && row.dateConfirmed)}
							onClick={() => on.setDate(row, choice.day)}
						>
							{choice.label}
						</button>
					))}
					<label className="task-field">
						<span className="label">Another date</span>
						<input className="input" type="date" value={date} onChange={(event) => setDate(event.target.value)} />
					</label>
					<button
						type="button"
						className="button button-sm button-block"
						disabled={busy || !/^\d{4}-\d{2}-\d{2}$/u.test(date)}
						onClick={() => on.setDate(row, date)}
					>
						Set date
					</button>
					<button
						type="button"
						className="button button-sm button-block"
						disabled={busy || row.due === null}
						onClick={() => on.setDate(row, null)}
					>
						Clear
					</button>
				</>
			) : kind === "delegate" ? (
				<form className="focus-menu-form" onSubmit={delegate}>
					<label className="task-field">
						<span className="label">Delegate to</span>
						<input
							className="input"
							value={owner}
							onChange={(event) => setOwner(event.target.value)}
							maxLength={64}
						/>
					</label>
					<button type="submit" className="button button-sm button-block" disabled={busy || owner.trim() === ""}>
						Delegate
					</button>
				</form>
			) : (
				<>
					<button type="button" className="button button-sm button-block" onClick={() => on.menu(row, "delegate")}>
						Delegate…
					</button>
					<button
						type="button"
						className="button button-sm button-block"
						disabled={busy}
						onClick={() => on.drop(row)}
					>
						Drop
					</button>
					<button type="button" className="button button-sm button-block" onClick={() => on.openDetail(row, true)}>
						Edit
					</button>
				</>
			)}
		</div>
	);
};

const FocusItem = ({
	row,
	group,
	day,
	phone,
	writable,
	busy,
	cursor,
	menu,
	on,
}: {
	row: FocusRow;
	group: FocusGroupId;
	day: string;
	phone: boolean;
	writable: boolean;
	busy: boolean;
	cursor: boolean;
	menu: MenuKind | null;
	on: RowHandlers;
}) => {
	const title = visibleTitle(row.title);
	const chase = chaseText(row);
	const opener = (kind: MenuKind) => ({
		"aria-haspopup": true as const,
		"aria-expanded": menu === kind,
		"data-focus-opener": `${kind}:${row.id}`,
		onClick: () => on.menu(row, menu === kind ? null : kind),
	});
	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: the keyboard path is the focus handler; a press only moves the cursor
		<li
			className={`${phone ? "stack-card focus-row" : "focus-row"}${cursor ? " focus-cursor" : ""}`}
			data-focus-row={row.id}
			data-focus-current={cursor ? "true" : undefined}
			// The keys act on the row that the user is on: keyboard focus in a row, or a press on it, moves the cursor there.
			onFocus={() => on.arm(row)}
			onClick={(event) => {
				if (!(event.target instanceof Element) || event.target.closest("button, a, input") === null) on.arm(row);
			}}
		>
			{writable ? (
				<button
					type="button"
					className="focus-check"
					aria-label={`Mark ${title} done`}
					disabled={busy}
					onClick={() => on.done(row)}
				/>
			) : null}
			<div className="focus-body">
				<div className="focus-title-line">
					<button type="button" className="link-button focus-title" onClick={() => on.openDetail(row, false)}>
						{title}
					</button>
					{row.isNew ? <span className="focus-chip focus-chip-ok">new</span> : null}
					{row.pinned ? <span className="focus-chip">pinned</span> : null}
				</div>
				<div className="focus-meta">
					<span className="focus-reason">{row.reason}</span>
					<span className="focus-chip" title="Owner">
						{focusOwnerText(row)}
					</span>
					<DueChip row={row} busy={busy} onConfirm={writable ? () => on.confirmDate(row) : undefined} />
					<span className="focus-age" title={`Created ${plural(row.ageDays, "day")} ago`}>
						{row.ageDays}d
					</span>
					{chase === undefined ? null : <span className="focus-chip">{chase}</span>}
					<SourceChip row={row} />
				</div>
			</div>
			{writable && !phone ? (
				<div className="focus-actions">
					<button
						type="button"
						className="button button-sm button-quiet"
						aria-label={`Snooze ${title}`}
						{...opener("snooze")}
					>
						Snooze
					</button>
					<button
						type="button"
						className="button button-sm button-quiet"
						aria-label={`Set a date for ${title}`}
						{...opener("date")}
					>
						Date
					</button>
					{group === "chase" ? (
						<button
							type="button"
							className="button button-sm button-quiet"
							aria-label={`Mark ${title} chased`}
							disabled={busy}
							onClick={() => on.chased(row)}
						>
							Chased
						</button>
					) : null}
					<button
						type="button"
						className="icon-button"
						aria-label={`More actions for ${title}`}
						{...opener("more")}
					>
						<MoreHorizontal size={16} strokeWidth={1.5} aria-hidden="true" />
					</button>
					{menu === null ? null : <RowMenu kind={menu} row={row} day={day} busy={busy} on={on} />}
				</div>
			) : null}
		</li>
	);
};

/** The detail of one row: every action as a button, the edit form, the pin and the importance. */
const FocusDetail = ({
	row,
	group,
	task,
	day,
	wide,
	writable,
	busy,
	error,
	on,
	onClose,
	editForm,
}: {
	row: FocusRow;
	group: FocusGroupId;
	task: Task | undefined;
	day: string;
	wide: boolean;
	writable: boolean;
	busy: boolean;
	error: string | undefined;
	on: RowHandlers;
	onClose: () => void;
	editForm: (task: Task) => ReactNode;
}) => {
	const [owner, setOwner] = useState("");
	const chase = chaseText(row);
	const importance = task?.importance ?? null;
	const head = (
		<>
			<div className="focus-pane-head">
				<h2 className="detail-title">{visibleTitle(row.title)}</h2>
				{/* The sheet has its own close button. */}
				{wide ? (
					<button type="button" className="button button-sm button-quiet" onClick={onClose}>
						Close
					</button>
				) : null}
			</div>
			<p className="text-2">{row.reason}</p>
			<div className="focus-meta">
				<span className="focus-chip" title="Owner">
					{focusOwnerText(row)}
				</span>
				<DueChip row={row} busy={busy} onConfirm={writable ? () => on.confirmDate(row) : undefined} />
				<span className="focus-age">{row.ageDays}d</span>
				{row.isNew ? <span className="focus-chip focus-chip-ok">new</span> : null}
				{row.pinned ? <span className="focus-chip">pinned</span> : null}
				{chase === undefined ? null : <span className="focus-chip">{chase}</span>}
				<SourceChip row={row} />
			</div>
		</>
	);
	if (!writable) return head;
	return (
		<>
			{head}
			{error === undefined ? null : (
				<p className="form-error" role="alert">
					{error}
				</p>
			)}
			<div className="focus-pane-actions">
				<button type="button" className="button button-primary" disabled={busy} onClick={() => on.done(row)}>
					Done
				</button>
				<button type="button" className="button" disabled={busy} onClick={() => on.snooze(row, dayAfter(day, 1))}>
					Snooze until tomorrow
				</button>
				<button type="button" className="button" disabled={busy} onClick={() => on.snooze(row, nextMonday(day))}>
					Snooze until Monday
				</button>
				{group === "chase" ? (
					<button type="button" className="button" disabled={busy} onClick={() => on.chased(row)}>
						Chased
					</button>
				) : null}
				{row.due !== null && row.dueValid && !row.dateConfirmed ? (
					<button type="button" className="button" disabled={busy} onClick={() => on.confirmDate(row)}>
						Confirm the date
					</button>
				) : null}
				<button type="button" className="button button-danger" disabled={busy} onClick={() => on.drop(row)}>
					Drop
				</button>
			</div>
			{task === undefined ? null : editForm(task)}
			<form
				className="task-action-row"
				onSubmit={(event) => {
					event.preventDefault();
					if (owner.trim() !== "") on.delegate(row, owner.trim());
				}}
			>
				<label className="task-field">
					<span className="label">Delegate to</span>
					<input
						className="input"
						value={owner}
						onChange={(event) => setOwner(event.target.value)}
						maxLength={64}
					/>
				</label>
				<button type="submit" className="button button-sm" disabled={busy || owner.trim() === ""}>
					Delegate
				</button>
			</form>
			<div className="task-action-row">
				{row.pinned ? (
					<button
						type="button"
						className="button button-sm"
						disabled={busy}
						onClick={() => on.edit(row, { manualPriority: null, pinExpiresAt: null })}
					>
						Unpin
					</button>
				) : (
					<button
						type="button"
						className="button button-sm"
						disabled={busy}
						onClick={() =>
							on.edit(row, {
								manualPriority: 1,
								pinExpiresAt: new Date(Date.now() + FOCUS_PIN_DAYS * 86_400_000).toISOString(),
							})
						}
					>
						Pin to top
					</button>
				)}
				<span className="fine-print">
					{row.pinned
						? row.pinExpiresAt === null
							? "Pinned."
							: `Pinned until ${dayLabel(row.pinExpiresAt.slice(0, 10))}.`
						: `A pin lasts ${FOCUS_PIN_DAYS} days.`}
				</span>
			</div>
			<label className="field">
				Importance
				<span className="select">
					<select
						value={importance ?? ""}
						disabled={busy}
						onChange={(event) =>
							on.edit(row, { importance: event.target.value === "" ? null : event.target.value })
						}
					>
						<option value="">None</option>
						{FOCUS_IMPORTANCE.map((entry) => (
							<option key={entry.value} value={entry.value}>
								{entry.label}
							</option>
						))}
					</select>
				</span>
				<span className="field-hint">
					{FOCUS_IMPORTANCE.find((entry) => entry.value === importance)?.hint ??
						"No importance rule is recorded for this item."}
				</span>
			</label>
		</>
	);
};

interface Notice {
	readonly text: string;
	readonly undo?: ReadonlyArray<Body>;
}

export const FocusView = ({
	focus,
	tasks,
	writable,
	busy,
	error,
	phone,
	adding,
	pending,
	hidden,
	act,
	onCommit,
	onUndo,
	onAdd,
	editForm,
}: {
	focus: Focus;
	/** The merged list, for the store fields that a focus row does not carry. */
	tasks: ReadonlyArray<Task>;
	/** False for a page that can only read. */
	writable: boolean;
	busy: boolean;
	error: string | undefined;
	phone: boolean;
	/** Send the changes in order. Resolves to true when all were saved. The page reads the list again. */
	act: (bodies: ReadonlyArray<Body>) => Promise<boolean>;
	/** The add form is open. The action keys are off while it is. */
	adding: boolean;
	/** The Done or Drop that waits to be sent, for the Undo notice. */
	pending: PendingCommit | null;
	/** The rows that are not shown: the one that waits, and each one whose write is on its way. */
	hidden: ReadonlySet<string>;
	/** Hold a Done or a Drop until the Undo time ends. */
	onCommit: (commit: PendingCommit) => void;
	onUndo: () => void;
	onAdd: () => void;
	editForm: (task: Task) => ReactNode;
}) => {
	const wide = useWideLayout();
	const [cursor, setCursor] = useState<string | undefined>(undefined);
	const [menu, setMenu] = useState<{ readonly id: string; readonly kind: MenuKind } | null>(null);
	const [detail, setDetail] = useState<{ readonly id: string; readonly edit: boolean } | null>(null);
	const [showAll, setShowAll] = useState(false);
	const [toggled, setToggled] = useState<Readonly<Partial<Record<FocusGroupId, boolean>>>>({});
	const [notice, setNotice] = useState<Notice | null>(null);
	/** A held Done or Drop was not sent, because the one before it was refused. The error says so. */
	const [unsent, setUnsent] = useState(false);
	const shownError =
		error === undefined || !unsent || error.endsWith(FOCUS_UNSENT) ? error : `${error} ${FOCUS_UNSENT}`;
	const [help, setHelp] = useState(false);
	const pane = useRef<HTMLDivElement>(null);
	const lastIndex = useRef(0);

	// A row whose Done or Drop waits, or is on its way, is not shown until the list has its result.
	const rowsOf = (id: FocusGroupId): ReadonlyArray<FocusRow> =>
		hidden.size === 0 ? focus.groups[id] : focus.groups[id].filter((row) => !hidden.has(row.id));
	const calm = URGENT.every((id) => rowsOf(id).length === 0);
	const sections = FOCUS_SECTIONS.filter(
		(section) => !(calm && URGENT.includes(section.id)) && !(section.id === "new" && rowsOf("new").length === 0),
	).map((section) => {
		const all = rowsOf(section.id);
		// Only the two closed groups collapse on a wide page; on a phone every group does.
		const collapsible = section.closed === true || phone;
		const open = collapsible ? (toggled[section.id] ?? section.closed !== true) : true;
		const limited = section.id === "needsAttention" && !showAll && all.length > FOCUS_NEEDS_SHOWN;
		return { ...section, all, collapsible, open, limited, rows: limited ? all.slice(0, FOCUS_NEEDS_SHOWN) : all };
	});
	/** The rows that the cursor can reach: the shown rows of the open groups, in page order. */
	const reachable = sections.flatMap((section) =>
		section.open ? section.rows.map((row) => ({ row, group: section.id })) : [],
	);
	const placed = FOCUS_SECTIONS.flatMap((section) => rowsOf(section.id).map((row) => ({ row, group: section.id })));
	const found = cursor === undefined ? -1 : reachable.findIndex((entry) => entry.row.id === cursor);
	if (found >= 0) lastIndex.current = found;
	// A row that left the page takes the cursor with it. No action key works until the user moves
	// the cursor again, so a held or repeated key cannot act on the row that took the place.
	const current = found >= 0 ? reachable[found] : undefined;
	const detailEntry = detail === null ? undefined : placed.find((entry) => entry.row.id === detail.id);

	useEffect(() => {
		if (notice === null) return undefined;
		const timer = setTimeout(() => setNotice(null), FOCUS_UNDO_MS);
		return () => clearTimeout(timer);
	}, [notice]);
	// A row that is done, dropped or snoozed is in no group, so its detail closes.
	useEffect(() => {
		if (detail !== null && detailEntry === undefined) setDetail(null);
	}, [detail, detailEntry]);
	const currentId = current?.row.id;
	useEffect(() => {
		if (currentId !== undefined)
			document.querySelector<HTMLElement>(`[data-focus-row="${currentId}"]`)?.scrollIntoView?.({ block: "nearest" });
	}, [currentId]);
	const detailId = detailEntry?.row.id;
	const detailEdit = detail?.edit === true;
	useEffect(() => {
		if (detailId === undefined) return;
		// Edit starts in the first field. Otherwise the side pane takes the focus; the sheet takes its own.
		if (detailEdit) pane.current?.querySelector<HTMLElement>("input")?.focus();
		else if (wide) pane.current?.focus();
	}, [detailId, detailEdit, wide]);

	/** Send a change. `leaves` is for a change that takes the row off the page: the cursor goes with it. */
	const send = async (row: FocusRow, bodies: ReadonlyArray<Body>, after?: Notice, leaves = false): Promise<void> => {
		setCursor(leaves ? undefined : row.id);
		setMenu(null);
		setNotice(null);
		setUnsent(false);
		if ((await act(bodies)) && after !== undefined) setNotice(after);
	};
	/** Take the row off the page now and hold its write until the Undo time ends. */
	const commit = (row: FocusRow, body: Body, text: string) => {
		setCursor(undefined);
		setMenu(null);
		setNotice(null);
		setUnsent(false);
		onCommit({ id: row.id, body, text, unsent: () => setUnsent(true) });
	};
	const closeDetail = () => {
		const id = detail?.id;
		setDetail(null);
		if (wide && id !== undefined)
			document.querySelector<HTMLElement>(`[data-focus-row="${id}"] .focus-title`)?.focus();
	};
	const on: RowHandlers = {
		done: (row) => commit(row, { action: "complete", id: row.id }, `Done: ${visibleTitle(row.title)}`),
		drop: (row) =>
			commit(row, { action: "outcome", id: row.id, outcome: "dropped" }, `Dropped: ${visibleTitle(row.title)}`),
		snooze: (row, until) =>
			void send(
				row,
				[{ action: "edit", id: row.id, set: { snoozedUntil: until } }],
				{
					text: `Snoozed until ${dayLabel(until)}: ${visibleTitle(row.title)}`,
					// Undo puts back the snooze day that the item had before.
					undo: [
						{
							action: "edit",
							id: row.id,
							set: { snoozedUntil: tasks.find((task) => task.id === row.id)?.snoozedUntil ?? null },
						},
					],
				},
				true,
			),
		setDate: (row, due) =>
			void send(row, [
				{ action: "edit", id: row.id, set: due === null ? { due: null } : { due, dueAuthority: "human" } },
			]),
		confirmDate: (row) =>
			void send(row, [{ action: "edit", id: row.id, set: { due: row.due, dueAuthority: "human" } }]),
		delegate: (row, owner) => void send(row, [{ action: "outcome", id: row.id, outcome: "delegated", owner }]),
		chased: (row) => {
			const until = dayAfter(focus.day, 2);
			// The store counts one chase for each day, so the notice does not state a count.
			void send(
				row,
				[{ action: "edit", id: row.id, set: { chased: focus.day, snoozedUntil: until } }],
				{ text: "Marked as chased. Hidden for 2 days." },
				true,
			);
		},
		edit: (row, set) => void send(row, [{ action: "edit", id: row.id, set }]),
		openDetail: (row, edit) => {
			setCursor(row.id);
			setMenu(null);
			setDetail({ id: row.id, edit });
		},
		arm: (row) => setCursor(row.id),
		menu: (row, kind, returnFocus = false) => {
			if (kind !== null) setCursor(row.id);
			const open = menu;
			setMenu(kind === null ? null : { id: row.id, kind });
			if (returnFocus && open !== null)
				document.querySelector<HTMLElement>(`[data-focus-opener="${open.kind}:${open.id}"]`)?.focus();
		},
	};

	const canUndo = pending !== null || (notice?.undo !== undefined && !busy);
	const undo = () => {
		if (pending !== null) onUndo();
		else if (notice?.undo !== undefined) {
			const bodies = notice.undo;
			setNotice(null);
			void act(bodies);
		}
	};
	const message = pending?.text ?? notice?.text;

	useScreenKeys((event) => {
		if (event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
		const target = event.target instanceof Element ? event.target : null;
		const step =
			event.key === FOCUS_KEYS.down || event.key === "ArrowDown"
				? 1
				: event.key === FOCUS_KEYS.up || event.key === "ArrowUp"
					? -1
					: 0;
		// A key that is held down repeats. Only a move may repeat; an action runs one time for each press.
		if (event.repeat && step === 0) return;
		// Undo works from anywhere on the tab while its notice shows.
		if (event.key === FOCUS_KEYS.undo) {
			if (!canUndo) return;
			event.preventDefault();
			undo();
			return;
		}
		// The snooze menu has the focus while it is open, so its two day keys are read first.
		if (
			menu?.kind === "snooze" &&
			(event.key === FOCUS_KEYS.snoozeTomorrow || event.key === FOCUS_KEYS.snoozeMonday)
		) {
			const entry = placed.find((candidate) => candidate.row.id === menu.id);
			if (entry === undefined || busy) return;
			event.preventDefault();
			on.snooze(entry.row, event.key === FOCUS_KEYS.snoozeTomorrow ? dayAfter(focus.day, 1) : nextMonday(focus.day));
			return;
		}
		// A menu, the detail and a dialog keep their own keys.
		if (menu !== null || target?.closest(".focus-menu, .detail, [role='dialog'], form") != null) return;
		// Enter and Space on a control press that control.
		if ((event.key === "Enter" || event.key === " ") && target?.closest("a, button, summary") != null) return;
		if (event.key === FOCUS_KEYS.help) {
			event.preventDefault();
			setHelp((shown) => !shown);
			return;
		}
		// Escape from the list closes the side detail, then the list of keys.
		if (event.key === "Escape") {
			if (detailEntry !== undefined && wide) closeDetail();
			else if (help) setHelp(false);
			else return;
			event.preventDefault();
			return;
		}
		if (step !== 0) {
			if (reachable.length === 0) return;
			event.preventDefault();
			// With no cursor, the move shows it on the first row, or where the cursor was last.
			const at = current === undefined ? Math.min(lastIndex.current, reachable.length - 1) : found + step;
			setCursor(reachable[Math.max(0, Math.min(reachable.length - 1, at))]!.row.id);
			return;
		}
		if (event.key === FOCUS_KEYS.open) {
			if (current === undefined) return;
			event.preventDefault();
			on.openDetail(current.row, false);
			return;
		}
		// The keys that change something are off while the detail, the list of keys or the add form is
		// open, and while a write is in progress.
		if (!writable || busy || detailEntry !== undefined || help || adding) return;
		if (event.key === FOCUS_KEYS.add) {
			event.preventDefault();
			onAdd();
			return;
		}
		// Every other key acts on the row under the cursor, so it needs a cursor that is shown.
		if (current === undefined) return;
		const { row, group } = current;
		const run =
			event.key === FOCUS_KEYS.edit
				? () => on.openDetail(row, true)
				: event.key === FOCUS_KEYS.done
					? () => on.done(row)
					: event.key === FOCUS_KEYS.drop
						? () => on.drop(row)
						: event.key === FOCUS_KEYS.chased && group === "chase"
							? () => on.chased(row)
							: event.key === FOCUS_KEYS.snooze ||
									event.key === FOCUS_KEYS.date ||
									event.key === FOCUS_KEYS.delegate
								? // A phone row has no menus; its actions are in the detail.
									phone
									? () => on.openDetail(row, false)
									: () =>
											on.menu(
												row,
												event.key === FOCUS_KEYS.snooze
													? "snooze"
													: event.key === FOCUS_KEYS.date
														? "date"
														: "delegate",
											)
								: undefined;
		if (run === undefined) return;
		event.preventDefault();
		run();
	});

	return (
		<div className="focus">
			{focus.warnings.includes("owner_names_not_configured") ? (
				<p className="banner banner-attention">
					Owner names are not set, so items may be sorted under the wrong person. Add <code>ownerNames</code> to
					the tasks sync configuration.
				</p>
			) : null}
			{/* One live region for the whole life of the tab: only its text changes, so a screen reader says it. */}
			<output className="visually-hidden focus-live">{message ?? ""}</output>
			{message === undefined ? null : (
				<div className="focus-notice">
					<span aria-hidden="true">{message}</span>
					{pending !== null || notice?.undo !== undefined ? (
						<button
							type="button"
							className="button button-sm"
							title={`Undo (${FOCUS_KEYS.undo})`}
							disabled={!canUndo}
							onClick={undo}
						>
							Undo
						</button>
					) : null}
				</div>
			)}
			{shownError !== undefined && detailEntry === undefined ? (
				<p className="form-error" role="alert">
					{shownError}
				</p>
			) : null}
			<div className={detailEntry === undefined ? "focus-layout" : "focus-layout split"}>
				<div className="focus-groups">
					{calm ? (
						<p className="focus-calm">
							<StatusDot tone="ok" label="Nothing needs you right now." />
						</p>
					) : null}
					{sections.map((section) => (
						<section key={section.id} className="focus-group" aria-labelledby={`focus-group-${section.id}`}>
							<h2 className="focus-group-title" id={`focus-group-${section.id}`}>
								{section.collapsible ? (
									<button
										type="button"
										className="focus-group-toggle"
										aria-expanded={section.open}
										onClick={() => setToggled({ ...toggled, [section.id]: !section.open })}
									>
										{section.open ? (
											<ChevronDown size={16} strokeWidth={1.5} aria-hidden="true" />
										) : (
											<ChevronRight size={16} strokeWidth={1.5} aria-hidden="true" />
										)}
										{section.title}
										<span className="tab-count">{section.all.length}</span>
									</button>
								) : (
									<>
										{section.title}
										<span className="tab-count">{section.all.length}</span>
									</>
								)}
								{section.note === undefined ? null : <span className="focus-group-note">{section.note}</span>}
							</h2>
							{!section.open ? null : section.all.length === 0 ? (
								<p className="focus-empty">{section.empty ?? "Nothing here."}</p>
							) : (
								<>
									<ul className={phone ? "stack-cards" : "focus-rows"} aria-label={section.title}>
										{section.rows.map((row) => (
											<FocusItem
												key={row.id}
												row={row}
												group={section.id}
												day={focus.day}
												phone={phone}
												writable={writable}
												busy={busy}
												cursor={current?.row.id === row.id}
												menu={menu?.id === row.id ? menu.kind : null}
												on={on}
											/>
										))}
									</ul>
									{section.limited ? (
										<button type="button" className="button button-sm" onClick={() => setShowAll(true)}>
											Show all {section.all.length}
										</button>
									) : null}
								</>
							)}
						</section>
					))}
					{focus.otherSources > 0 ? (
						<p className="fine-print">
							<a href={routeHref("tasks", "mine", "other")}>
								{focus.otherSources === 1
									? "1 of your items is in other sources"
									: `${focus.otherSources} of your items are in other sources`}
							</a>
						</p>
					) : null}
					<div className="focus-foot">
						<button
							type="button"
							className="button button-sm button-quiet"
							aria-expanded={help}
							onClick={() => setHelp(!help)}
						>
							Keyboard shortcuts <kbd>{FOCUS_KEYS.help}</kbd>
						</button>
						{focus.counts.snoozed > 0 ? (
							<span className="fine-print">{plural(focus.counts.snoozed, "snoozed item")} not shown.</span>
						) : null}
					</div>
					{help ? (
						<section className="focus-help" aria-label="Keyboard shortcuts">
							<dl className="facts">
								{HELP.map(([keys, text]) => (
									<div key={keys} className="focus-help-row">
										<dt>
											<kbd>{keys}</kbd>
										</dt>
										<dd>{text}</dd>
									</div>
								))}
							</dl>
						</section>
					) : null}
				</div>
				{detailEntry === undefined ? null : (
					<DetailPane label="Task detail" open onClose={closeDetail}>
						{/* biome-ignore lint/a11y/noStaticElementInteractions: Escape closes the side pane; its Close button is the other path */}
						<div
							ref={pane}
							className="focus-pane"
							tabIndex={-1}
							onKeyDown={(event) => {
								// The sheet closes itself on Escape.
								if (event.key === "Escape" && wide) {
									event.preventDefault();
									closeDetail();
								}
							}}
						>
							<FocusDetail
								// A new row starts with empty fields.
								key={detailEntry.row.id}
								row={detailEntry.row}
								group={detailEntry.group}
								task={tasks.find((task) => task.id === detailEntry.row.id)}
								day={focus.day}
								wide={wide}
								writable={writable}
								busy={busy}
								error={shownError}
								on={on}
								onClose={closeDetail}
								editForm={editForm}
							/>
						</div>
					</DetailPane>
				)}
			</div>
		</div>
	);
};
