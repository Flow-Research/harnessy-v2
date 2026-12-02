/**
 * Calendar days of the Tasks page. Due dates, snooze days and chase days are
 * Africa/Lagos days in the form YYYY-MM-DD.
 */

/** Today's calendar date in Lagos, as YYYY-MM-DD; due dates are Lagos days. */
export const lagosToday = (now: Date = new Date()): string =>
	new Intl.DateTimeFormat("en-CA", {
		timeZone: "Africa/Lagos",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).format(now);

/** The calendar day `days` after `day` (YYYY-MM-DD). */
export const dayAfter = (day: string, days: number): string => {
	const [year, month, date] = day.split("-").map(Number);
	return new Date(Date.UTC(year!, month! - 1, date! + days)).toISOString().slice(0, 10);
};

/** The next Monday after `today`. */
export const nextMonday = (today: string): string =>
	dayAfter(today, (8 - new Date(`${today}T00:00:00.000Z`).getUTCDay()) % 7 || 7);

/**
 * The quick due dates, as Lagos days. Friday is the next Friday after `today`,
 * and Next week is the next Monday after `today`.
 */
export const dueChoices = (today: string): ReadonlyArray<{ readonly label: string; readonly day: string }> => {
	const weekday = new Date(`${today}T00:00:00.000Z`).getUTCDay();
	return [
		{ label: "Today", day: today },
		{ label: "Tomorrow", day: dayAfter(today, 1) },
		{ label: "Friday", day: dayAfter(today, (5 - weekday + 7) % 7 || 7) },
		{ label: "Next week", day: nextMonday(today) },
	];
};
