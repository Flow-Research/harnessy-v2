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
 */

import { loadTasksAuthToken, startTasksHttpServer, TASKS_SERVICE_PORT } from "./http.ts";

const file = process.env.TASKS_FILE?.trim() || "/data/tasks.json";
const host = process.env.HOST?.trim() || "0.0.0.0";
const port = Number(process.env.PORT ?? TASKS_SERVICE_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
	console.error("invalid_port");
	process.exit(1);
}

const token = loadTasksAuthToken();
const server = await startTasksHttpServer({
	file,
	token,
	host,
	port,
	enablePriorityBatch: process.env.TASKS_ENABLE_PRIORITY_BATCH === "1",
	build: process.env.TASKS_BUILD,
});
console.log(`tasks-service listening on ${server.url}`);
