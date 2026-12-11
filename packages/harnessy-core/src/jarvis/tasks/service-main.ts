/**
 * Process entry for the hosted task service.
 *
 * Environment:
 * - TASKS_FILE (default: /data/tasks.json)
 * - TASKS_AUTH_TOKEN or TASKS_TOKEN_FILE (mode 0600; the value is never logged)
 * - TASKS_ENABLE_PRIORITY_BATCH (default: off). Only 1 enables hosted priority batches.
 * - TASKS_BUILD (default: dev). A short build label, shown by GET /health.
 * - PORT (default: 8787)
 * - HOST (default: 0.0.0.0)
 * - TASKS_REMINDER_SLOTS, TASKS_NTFY_URL, TASKS_NTFY_TOPIC, TASKS_NTFY_TOKEN_FILE and
 *   TASKS_OWNER_NAMES: the phone push. It is off unless all five are set and valid.
 *   TASKS_PORTAL_URL, TASKS_NTFY_ALLOW_INTERNAL_HTTP and TASKS_NTFY_INTERNAL_HOSTS are optional.
 *   See `reminder-service.ts`.
 */

import { loadTasksAuthToken, startTasksHttpServer, TASKS_SERVICE_PORT } from "./http.ts";
import {
	briefSummaryPath,
	ntfyReminderSender,
	readServiceReminderSetup,
	startReminderTimer,
	writeBriefSummary,
} from "./reminder-service.ts";

const file = process.env.TASKS_FILE?.trim() || "/data/tasks.json";
const host = process.env.HOST?.trim() || "0.0.0.0";
const port = Number(process.env.PORT ?? TASKS_SERVICE_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
	console.error("invalid_port");
	process.exit(1);
}

const token = loadTasksAuthToken();
const reminders = readServiceReminderSetup(process.env, file);
const server = await startTasksHttpServer({
	file,
	token,
	host,
	port,
	enablePriorityBatch: process.env.TASKS_ENABLE_PRIORITY_BATCH === "1",
	build: process.env.TASKS_BUILD,
	reminders: reminders.enabled
		? { enabled: true, stateFile: reminders.settings.stateFile, slotMinutes: reminders.settings.slotMinutes }
		: { enabled: false },
	// The lines are kept only for the morning push, so a service with no reminders keeps nothing.
	...(reminders.enabled
		? {
				onBrief: ({ date, markdown }: { date: string; markdown: string }) =>
					writeBriefSummary(briefSummaryPath(file), date, markdown),
			}
		: {}),
});
console.log(`tasks-service listening on ${server.url}`);
if (reminders.enabled) {
	startReminderTimer({
		settings: reminders.settings,
		now: () => new Date(),
		push: ntfyReminderSender({
			topicUrl: reminders.settings.topicUrl,
			tokenFile: reminders.settings.tokenFile,
			fetch: (url, init) => globalThis.fetch(url, init),
		}),
		log: (line) => console.log(line),
	});
	console.log("tasks-service reminders: on");
	if (reminders.settings.internalHttp)
		console.log("tasks-service reminders: plain http to an internal ntfy host is allowed");
} else console.log(`tasks-service reminders: off (${reminders.reason})`);
