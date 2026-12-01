/**
 * The senders that the CLI gives to `sendDigest` on this machine. They use
 * the notification settings of Harnessy (`HSY_NOTIFY`, `NO_NOTIFY`,
 * `HSY_NOTIFY_NTFY_URL`, `HSY_NOTIFY_NTFY_TOKEN` and the settings file), and
 * the task-content path of the notifier.
 */
import { readNotificationSettings, resolveNotifyConfig, settingsPath } from "../../notifications/config.ts";
import { flagSet, startProcess } from "../../notifications/desktop.ts";
import { liveEnvironment } from "../../notifications/notifier.ts";
import { sendTaskContentDesktop, sendTaskContentNtfy } from "../../notifications/task-content.ts";
import { REMINDER_EVENT } from "./reminder-service.ts";
import type { ReminderChannel, ReminderSender } from "./reminders.ts";

/**
 * `desktop` shows a notification on this machine. `push` publishes to the
 * ntfy topic of the notification settings, and fails with
 * `push_not_configured` when there is none. Both send nothing when
 * notifications are off (`NO_NOTIFY`, `HSY_NOTIFY=off`, or `CI` with mode `auto`).
 */
export const liveReminderSenders = (): Readonly<Record<ReminderChannel, ReminderSender>> => {
	const environment = liveEnvironment();
	const read = readNotificationSettings(settingsPath(environment.env, environment.home));
	const config = resolveNotifyConfig(undefined, environment.env, read.settings, flagSet(environment.env.CI));
	return {
		desktop: (message) =>
			sendTaskContentDesktop(
				{ mode: config.mode, environment, start: startProcess },
				{ event: REMINDER_EVENT, ...message },
			),
		push: async (message) => {
			if (config.mode === "off") return { ok: false, code: "notifications_off" };
			if (config.ntfy === undefined) return { ok: false, code: "push_not_configured" };
			return sendTaskContentNtfy(
				{
					fetch: (url, init) => globalThis.fetch(url, init),
					url: config.ntfy.url,
					token: config.ntfy.token,
					home: environment.home,
				},
				{ event: REMINDER_EVENT, ...message },
			);
		},
	};
};
