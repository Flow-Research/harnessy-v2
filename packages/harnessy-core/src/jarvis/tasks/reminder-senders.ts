/**
 * The senders that the CLI gives to `sendDigest` on this machine. They use
 * the task-content path of the notifier.
 *
 * The desktop sender takes only the mode from the notification settings of
 * Harnessy (`--notify`, `NO_NOTIFY`, `HSY_NOTIFY`, the settings file).
 *
 * The push sender never uses the general ntfy settings of Harnessy
 * (`HSY_NOTIFY_NTFY_URL` and the settings file): those are for fixed text,
 * and a reminder carries task titles. It needs its own three settings:
 * `HARNESSY_TASKS_NTFY_URL`, `HARNESSY_TASKS_NTFY_TOPIC` and
 * `HARNESSY_TASKS_NTFY_TOKEN_FILE`. The rules are the rules of the server:
 * `https` (or `http` to this machine), no user name or password in the URL,
 * and a token file.
 */
import { readNotificationSettings, resolveNotifyConfig, settingsPath } from "../../notifications/config.ts";
import { flagSet, startProcess } from "../../notifications/desktop.ts";
import { liveEnvironment } from "../../notifications/notifier.ts";
import { sendTaskContentDesktop } from "../../notifications/task-content.ts";
import { ntfyReminderSender, ntfyTopicTarget, REMINDER_EVENT } from "./reminder-service.ts";
import type { ReminderChannel, ReminderSender } from "./reminders.ts";

/** The ntfy topic for task text on this machine, or undefined when the three settings are not all set and valid. */
export const tasksPushTarget = (
	env: Readonly<Record<string, string | undefined>>,
): { readonly topicUrl: string; readonly tokenFile: string } | undefined => {
	const value = (name: string) => env[name]?.trim() ?? "";
	const tokenFile = value("HARNESSY_TASKS_NTFY_TOKEN_FILE");
	const target = ntfyTopicTarget({ url: value("HARNESSY_TASKS_NTFY_URL"), topic: value("HARNESSY_TASKS_NTFY_TOPIC") });
	return target.ok && tokenFile !== "" ? { topicUrl: target.topicUrl, tokenFile } : undefined;
};

/**
 * `desktop` shows a notification on this machine. `push` is present only when
 * the three task ntfy settings are set and valid. Both send nothing when
 * notifications are off (`NO_NOTIFY`, `HSY_NOTIFY=off`, or `CI` with mode `auto`).
 */
export const liveReminderSenders = (): Readonly<Partial<Record<ReminderChannel, ReminderSender>>> => {
	const environment = liveEnvironment();
	const read = readNotificationSettings(settingsPath(environment.env, environment.home));
	const { mode } = resolveNotifyConfig(undefined, environment.env, read.settings, flagSet(environment.env.CI));
	const target = tasksPushTarget(environment.env);
	const publish =
		target === undefined
			? undefined
			: ntfyReminderSender({
					...target,
					home: environment.home,
					fetch: (url, init) => globalThis.fetch(url, init),
				});
	return {
		desktop: (message) =>
			sendTaskContentDesktop({ mode, environment, start: startProcess }, { event: REMINDER_EVENT, ...message }),
		...(publish === undefined
			? {}
			: {
					push: async (message) =>
						mode === "off" ? { ok: false, code: "notifications_off", delivery: "none" } : publish(message),
				}),
	};
};
