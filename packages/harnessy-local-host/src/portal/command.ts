/**
 * `harnessy-portal` commands: `serve`, `status`, `open` and `service-plan`.
 *
 * `service-plan` prints the LaunchAgent and installs nothing. The default state
 * directory (`~/.harnessy/portal`) is never created here; a state directory is
 * created only when it is named with `--state-dir` or `HARNESSY_PORTAL_STATE_DIR`.
 */
import { request } from "node:http";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DEFAULT_READ_TIMEOUT_MS, type LaunchdProbe } from "@harnessy/core/read-model";
import { homeTasksSyncConfig, TasksState } from "@harnessy/core/tasks";
import * as Result from "effect/Result";

import { isPortalServerProof, portalClientProofHeader } from "./auth.ts";
import { createInstalledBriefGeneration } from "./brief-generation.ts";
import { DeviceAccess } from "./device-access.ts";
import { InboxState } from "./inbox-state.ts";
import { renderPortalLaunchAgent } from "./launchd-plan.ts";
import { LinksState } from "./links-state.ts";
import { ManagedTerminal } from "./managed-terminal.ts";
import { createPortalServiceOpener } from "./open-service.ts";
import { OWNER_JOBS_FILE } from "./owner-jobs.ts";
import { loadPortalPageAssets } from "./page-assets.ts";
import {
	PORTAL_DEFAULT_PORT,
	PORTAL_HOST,
	type PortalServer,
	type PortalServerOptions,
	startPortalServer,
} from "./server.ts";
import { createPortalSources } from "./sources.ts";
import { TasksSyncStatus } from "./tasks-sync-status.ts";
import {
	newPortalSecret,
	PortalStateError,
	preparePortalStateDir,
	readOrCreatePortalInstallToken,
	readPortalInstallToken,
} from "./token-store.ts";
import { createWeeklyDraftCloser, createWeeklyRunInspector } from "./weekly-close.ts";

/** The app screens `open --route` can land on. */
export const PORTAL_OPEN_ROUTES = [
	"inbox",
	"today",
	"tasks",
	"jobs",
	"reviews",
	"learning",
	"connections",
	"links",
	"terminal",
] as const;
export type PortalOpenRoute = (typeof PORTAL_OPEN_ROUTES)[number];

export const PORTAL_USAGE =
	"harnessy-portal serve [--port N] [--state-dir DIR] [--home-root DIR] [--workspace-root DIR] | " +
	`status [--port N] [--state-dir DIR] | open [--port N] [--state-dir DIR] [--route ${PORTAL_OPEN_ROUTES.join("|")}] [--print] | ` +
	"signin --request ID [--port N] [--state-dir DIR] | service-plan [--port N] [--state-dir DIR]";

const OPTIONS = {
	port: { type: "string" },
	"state-dir": { type: "string" },
	"home-root": { type: "string" },
	"workspace-root": { type: "string" },
	host: { type: "string" },
	print: { type: "boolean" },
	route: { type: "string" },
	request: { type: "string" },
} as const;

export interface PortalCommandIo {
	readonly env: NodeJS.ProcessEnv;
	readonly homeDir: string;
	readonly write: (text: string) => void;
	readonly version: string;
	/** The installed `portal-cli.js`, for `service-plan`. */
	readonly cliPath: string;
	readonly nodePath: string;
	readonly probe: LaunchdProbe;
	/** Open a URL in the browser (`open` without `--print`). */
	readonly openUrl: (url: string) => void;
	/** Open (or with `reveal`, only show) a saved file link's path; rejects when the opener cannot start. */
	readonly openFile?: (path: string, reveal: boolean) => Promise<void>;
	/** Time limit for one request to the portal (default 5 s). */
	readonly requestTimeoutMs?: number;
}

export type PortalCommandResult =
	| { readonly kind: "done" }
	| { readonly kind: "serving"; readonly server: PortalServer };

const fail = (code: string): never => {
	throw new PortalStateError(code);
};

const parsePort = (value: string | undefined, allowEphemeral: boolean): number => {
	if (value === undefined) return PORTAL_DEFAULT_PORT;
	const port = /^\d{1,5}$/u.test(value) ? Number(value) : Number.NaN;
	if (!(port >= (allowEphemeral ? 0 : 1) && port <= 65_535)) fail("invalid_port");
	return port;
};

const absolute = (value: string | undefined): string | undefined => {
	if (value === undefined) return undefined;
	if (resolve(value) !== value) fail("path_not_absolute");
	return value;
};

interface ClientResponse {
	readonly status: number;
	readonly body: unknown;
}

/** One request to the local portal. The response body is read up to 1 MiB. */
const send = (
	port: number,
	method: "GET" | "POST",
	path: string,
	headers: Readonly<Record<string, string>>,
	body: string,
	timeoutMs: number,
): Promise<ClientResponse> =>
	new Promise((resolveCall, rejectCall) => {
		const outgoing = request(
			{
				host: PORTAL_HOST,
				port,
				method,
				path,
				timeout: timeoutMs,
				headers: { ...headers, Host: `${PORTAL_HOST}:${port}`, "Content-Length": String(Buffer.byteLength(body)) },
			},
			(incoming) => {
				const chunks: Buffer[] = [];
				let size = 0;
				incoming.on("data", (chunk: Buffer) => {
					size += chunk.byteLength;
					if (size <= 1024 * 1024) chunks.push(chunk);
				});
				incoming.on("end", () => {
					try {
						resolveCall({
							status: incoming.statusCode!,
							body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
						});
					} catch {
						rejectCall(new PortalStateError("portal_response_invalid"));
					}
				});
			},
		);
		outgoing.on("timeout", () => outgoing.destroy());
		outgoing.on("error", () => rejectCall(new PortalStateError("portal_unreachable")));
		outgoing.end(body);
	});

const expectOk = (response: ClientResponse): unknown => {
	if (response.status !== 200) fail(response.status === 401 ? "portal_unauthorized" : "portal_request_failed");
	return response.body;
};

/**
 * One request made with the install token, which is never sent. The listener must first prove,
 * for a fresh nonce and this exact origin, that it holds the token; only then does the client send
 * a single-use proof for this method and path. A process that merely holds the port learns nothing reusable.
 */
const callWithInstallProof = async (
	port: number,
	token: string,
	method: "GET" | "POST",
	path: string,
	timeoutMs: number,
): Promise<unknown> => {
	const origin = `http://${PORTAL_HOST}:${port}`;
	const nonce = newPortalSecret();
	const issued = expectOk(
		await send(
			port,
			"POST",
			"/v1/session/challenge",
			{ "Content-Type": "application/json" },
			JSON.stringify({ nonce }),
			timeoutMs,
		),
	) as { readonly challenge?: unknown; readonly proof?: unknown } | null;
	const challenge = issued?.challenge;
	const proof = issued?.proof;
	if (
		typeof challenge !== "string" ||
		!/^[A-Za-z0-9_-]{43}$/u.test(challenge) ||
		typeof proof !== "string" ||
		!isPortalServerProof(token, nonce, challenge, origin, proof)
	)
		fail("portal_unverified");
	const header = portalClientProofHeader(token, challenge as string, origin, method, path);
	return expectOk(await send(port, method, path, { Authorization: header }, "", timeoutMs));
};

export const runPortalCommand = async (
	args: ReadonlyArray<string>,
	io: PortalCommandIo,
): Promise<PortalCommandResult> => {
	const parsed = Result.try(() =>
		parseArgs({ args: [...args], allowPositionals: true, strict: true, options: OPTIONS }),
	);
	if (Result.isFailure(parsed)) return fail("invalid_arguments");
	const { values, positionals } = parsed.success;
	const [command, ...extra] = positionals;
	if (command === undefined || extra.length > 0) return fail("invalid_command");
	const only = (allowed: ReadonlyArray<string>) => {
		for (const key of Object.keys(values)) if (!allowed.includes(key)) fail("invalid_arguments");
	};
	const explicitStateDir = absolute(values["state-dir"]) ?? absolute(io.env.HARNESSY_PORTAL_STATE_DIR || undefined);
	const stateDir = explicitStateDir ?? join(io.homeDir, ".harnessy", "portal");
	const timeoutMs = io.requestTimeoutMs ?? 5_000;

	switch (command) {
		case "signin": {
			only(["port", "state-dir", "request"]);
			if (!values.request || !/^[A-Za-z0-9_-]{43}$/u.test(values.request)) fail("invalid_signin_request");
			await callWithInstallProof(
				parsePort(values.port, false),
				readPortalInstallToken(stateDir),
				"POST",
				`/v1/session/browser/approve/${values.request}`,
				timeoutMs,
			);
			return { kind: "done" };
		}
		case "serve": {
			only(["port", "state-dir", "home-root", "workspace-root", "host"]);
			if (values.host !== undefined && values.host !== PORTAL_HOST) fail("host_refused");
			const port = parsePort(values.port, true);
			const root = preparePortalStateDir(stateDir, { create: explicitStateDir !== undefined });
			const installToken = readOrCreatePortalInstallToken(root);
			const workspaceRoot = absolute(values["workspace-root"]);
			const tasks = new TasksState(join(root, "tasks.json"));
			const tasksSync = () => homeTasksSyncConfig(absolute(values["home-root"]) ?? io.homeDir, io.env);
			const tasksSyncStatus = new TasksSyncStatus();
			const sources = createPortalSources({
				homeRoot: absolute(values["home-root"]) ?? io.homeDir,
				...(workspaceRoot === undefined ? {} : { workspaceRoot }),
				env: io.env,
				probe: io.probe,
				timeoutMs: DEFAULT_READ_TIMEOUT_MS,
				clock: () => new Date(),
				ownerJobsPath: join(root, OWNER_JOBS_FILE),
				tasks,
				tasksSync,
				tasksSyncStatus,
			});
			const options: PortalServerOptions = {
				tasksSync,
				tasksSyncStatus,
				inboxState: new InboxState(join(root, "inbox-archive.json")),
				links: new LinksState(join(root, "links.json"), undefined, io.homeDir),
				tasks,
				openFile: io.openFile,
				devices: io.env.HARNESSY_PORTAL_REMOTE_ORIGIN
					? new DeviceAccess(
							root,
							io.env.HARNESSY_PORTAL_REMOTE_ORIGIN,
							undefined,
							io.env.HARNESSY_PORTAL_DEVICE_DAYS ? Number(io.env.HARNESSY_PORTAL_DEVICE_DAYS) : undefined,
						)
					: undefined,
				installToken,
				closeWeeklyDraft: createWeeklyDraftCloser({
					homeRoot: absolute(values["home-root"]) ?? io.homeDir,
					workspaceRoot,
					user: io.env.FLOW_USER ?? io.env.USER,
				}),
				inspectWeeklyRun: createWeeklyRunInspector({
					homeRoot: absolute(values["home-root"]) ?? io.homeDir,
					workspaceRoot,
					user: io.env.FLOW_USER ?? io.env.USER,
				}),
				sources,
				version: io.version,
				port,
				page: loadPortalPageAssets(),
				terminal: new ManagedTerminal(join(root, "terminals"), workspaceRoot ?? io.homeDir, io.env),
				briefGeneration: createInstalledBriefGeneration({
					homeRoot: absolute(values["home-root"]) ?? io.homeDir,
					workspaceRoot,
					env: io.env,
					nodePath: io.nodePath,
					cliPath: io.cliPath,
				}),
				openService: createPortalServiceOpener({
					homeRoot: absolute(values["home-root"]) ?? io.homeDir,
					...(workspaceRoot === undefined ? {} : { workspaceRoot }),
					env: io.env,
					nodePath: io.nodePath,
					cliPath: io.cliPath,
				}),
				log: (entry) => io.write(`${JSON.stringify(entry)}\n`),
			};
			const server = await startPortalServer(options);
			if (!options.devices) return { kind: "serving", server };
			try {
				const remote = await startPortalServer({
					...options,
					remote: true,
					port: parsePort(io.env.HARNESSY_PORTAL_REMOTE_PORT ?? "8791", false),
				});
				return {
					kind: "serving",
					server: {
						...server,
						close: async () => {
							await remote.close();
							await server.close();
						},
					},
				};
			} catch (error) {
				await server.close();
				throw error;
			}
		}
		case "status": {
			only(["port", "state-dir"]);
			const port = parsePort(values.port, false);
			const token = readPortalInstallToken(stateDir);
			const healthz = expectOk(await send(port, "GET", "/v1/healthz", {}, "", timeoutMs));
			const health = await callWithInstallProof(port, token, "GET", "/v1/health", timeoutMs);
			io.write(`${JSON.stringify({ ok: true, port, healthz, health }, null, 2)}\n`);
			return { kind: "done" };
		}
		case "open": {
			only(["port", "state-dir", "print", "route"]);
			const route = values.route;
			if (route !== undefined && !(PORTAL_OPEN_ROUTES as ReadonlyArray<string>).includes(route))
				fail("invalid_route");
			const port = parsePort(values.port, false);
			const token = readPortalInstallToken(stateDir);
			const body = (await callWithInstallProof(port, token, "POST", "/v1/session/code", timeoutMs)) as {
				readonly code: string;
			};
			// A fragment never reaches a server or a log.
			const url = `http://${PORTAL_HOST}:${port}/#code=${body.code}${route === undefined ? "" : `&route=${route}`}`;
			if (values.print === true) io.write(`${url}\n`);
			else io.openUrl(url);
			return { kind: "done" };
		}
		case "service-plan": {
			only(["port", "state-dir"]);
			io.write(
				renderPortalLaunchAgent({
					nodePath: io.nodePath,
					cliPath: io.cliPath,
					port: parsePort(values.port, false),
					stateDir,
				}),
			);
			return { kind: "done" };
		}
		default:
			return fail("invalid_command");
	}
};
