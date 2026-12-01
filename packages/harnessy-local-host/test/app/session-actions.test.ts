import { describe, expect, it, vi } from "vitest";
import { SessionClient, type SessionEnvironment, TOKEN_KEY } from "../../src/portal/app/lib/session.ts";

const token = "t".repeat(43);
const expiresAt = "2026-11-05T12:00:00Z";
const setup = (remote = false, hash = "#/inbox", signedIn = true) => {
	const values = new Map<string, string>();
	if (signedIn) values.set(TOKEN_KEY, JSON.stringify({ token, expiresAt: Date.parse(expiresAt) }));
	const storage = {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: vi.fn((key: string, value: string) => {
			values.set(key, value);
		}),
		removeItem: vi.fn((key: string) => {
			values.delete(key);
		}),
	};
	const fetch = vi
		.fn<SessionEnvironment["fetch"]>()
		.mockResolvedValue({ status: 200, json: async () => ({ ok: true }) });
	const replaceUrl = vi.fn();
	const env = { remote, hash: () => hash, storage, fetch, replaceUrl, now: () => Date.parse("2026-11-04T12:00:00Z") };
	return { client: new SessionClient(env), env, storage, fetch, replaceUrl };
};

describe("session action requests", () => {
	it.each([false, true])(
		"sends exact action payloads with origin-specific credentials (remote=%s)",
		async (remote) => {
			const { client, fetch } = setup(remote);
			const items = [{ key: "life:weekly", revision: "r1" }];
			await client.inboxAction("archive", items);
			await client.inboxAction("restore", items);
			await client.closeWeeklyDraft("a".repeat(64), "The week has passed.");
			await client.terminalAction({ action: "input", id: "session", data: "Ẹ káàárọ̀\r" });
			await client.generateBrief();
			expect(fetch.mock.calls.map(([path, init]) => [path, JSON.parse(init.body!)])).toEqual([
				["/v1/inbox/action", { action: "archive", items }],
				["/v1/inbox/action", { action: "restore", items }],
				[`/v1/life/weekly/${"a".repeat(64)}/close`, { reason: "The week has passed." }],
				["/v1/terminal/action", { action: "input", id: "session", data: "Ẹ káàárọ̀\r" }],
				["/v1/life/brief/generate", {}],
			]);
			for (const [, init] of fetch.mock.calls)
				expect(init).toMatchObject({
					method: "POST",
					credentials: remote ? "same-origin" : "omit",
					redirect: "error",
					cache: "no-store",
					headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
				});
		},
	);

	it("reports stale Inbox selections and weekly conflicts without leaking server error text", async () => {
		const { client, fetch } = setup();
		fetch.mockResolvedValue({ status: 409, json: async () => ({ error: "private internal detail" }) });
		expect(await client.inboxAction("archive", [])).toEqual({
			kind: "error",
			message: expect.stringContaining("selection is retained"),
		});
		expect(await client.closeWeeklyDraft("a".repeat(64), "reason")).toEqual({
			kind: "error",
			message: expect.stringContaining("draft changed"),
		});
		fetch.mockResolvedValue({ status: 503, json: async () => ({ error: "private internal detail" }) });
		expect(await client.closeWeeklyDraft("a".repeat(64), "reason")).toEqual({
			kind: "error",
			message: expect.stringContaining("reason is retained"),
		});
		expect(await client.generateBrief()).toEqual({
			kind: "error",
			message: "Could not start the daily brief. Try again shortly.",
		});
	});

	it.each([
		["terminal_backend_failed", "session backend"],
		["terminal_observer_take_control", "Take control"],
		["exact_conversation_unavailable", "No verified conversation ID"],
		["runner_unavailable", "not installed"],
		["session_directory_missing", "working directory is missing"],
		["terminal_backend_unavailable", "Herdr did not start"],
		["terminal_already_running", "already running. Open its terminal to continue; no new process was started"],
		["terminal_resume_unverified", "session is retained and was not restarted. Check the host"],
		["terminal_identity_unverified", "session is retained. Check the host before attaching"],
		["terminal_transition_in_progress", "Wait for its status to update before changing or ending"],
		["unknown_private_error", "Terminal request failed"],
		[undefined, "Terminal request failed"],
	])("explains terminal failure %s without exposing raw errors", async (error, message) => {
		const { client, fetch } = setup();
		fetch.mockResolvedValue({ status: 409, json: async () => ({ error }) });
		expect(await client.terminalAction({ action: "resume", id: "session" })).toEqual({
			kind: "error",
			message: expect.stringContaining(message!),
		});
	});

	it("explains an unverified end without claiming the session stopped or retrying the destructive action", async () => {
		const { client, fetch } = setup();
		fetch.mockResolvedValue({ status: 409, json: async () => ({ error: "terminal_end_unverified" }) });
		expect(await client.terminalAction({ action: "close", id: "session" })).toEqual({
			kind: "error",
			message:
				"Could not verify that the process ended. The session is retained. Refresh its status and check the host before trying again.",
		});
		expect(fetch).toHaveBeenCalledOnce();
		expect(client.session()?.token).toBe(token);
	});

	it("sends link actions and explains each refusal without exposing server text", async () => {
		const { client, fetch } = setup();
		await client.addLink("Tracker", "https://example.com/");
		await client.addLink("Inside", "https://example.com/in", "folder-1");
		await client.addLinkFolder("Work", null);
		await client.renameLinkItem("folder-1", "Bio");
		await client.moveLinkItem("id-1", "folder-1", 2);
		await client.removeLink("id-1");
		await client.reorderLinks("links", null, ["id-2", "id-1"]);
		await client.reorderLinks("folders", "folder-1", ["folder-2"]);
		await client.openLinkFile("id-3");
		expect(fetch.mock.calls.map(([path, init]) => [path, init.method, JSON.parse(init.body!)])).toEqual([
			["/v1/links/action", "POST", { action: "add", title: "Tracker", url: "https://example.com/", parentId: null }],
			[
				"/v1/links/action",
				"POST",
				{ action: "add", title: "Inside", url: "https://example.com/in", parentId: "folder-1" },
			],
			["/v1/links/action", "POST", { action: "addFolder", name: "Work", parentId: null }],
			["/v1/links/action", "POST", { action: "rename", id: "folder-1", name: "Bio" }],
			["/v1/links/action", "POST", { action: "move", id: "id-1", parentId: "folder-1", index: 2 }],
			["/v1/links/action", "POST", { action: "remove", id: "id-1" }],
			["/v1/links/action", "POST", { action: "reorder", kind: "links", parentId: null, ids: ["id-2", "id-1"] }],
			["/v1/links/action", "POST", { action: "reorder", kind: "folders", parentId: "folder-1", ids: ["folder-2"] }],
			["/v1/links/action", "POST", { action: "open", id: "id-3" }],
		]);
		for (const [error, message] of [
			["invalid_url", "a file path that starts with / or ~/"],
			["file_missing", "no longer at its saved path"],
			["not_a_file", "not a file"],
			["local_only", "computer that runs it"],
			["file_open_unavailable", "cannot open files"],
			["file_open_failed", "Could not open the file"],
			["invalid_title", "up to 120 characters"],
			["links_full", "You have 200 links"],
			["link_missing", "already removed"],
			["links_changed", "changed in another view"],
			["invalid_name", "folder name of 1 to 80"],
			["folders_full", "You have 100 folders"],
			["folder_missing", "That folder was removed"],
			["folder_too_deep", "at most 6 levels deep"],
			["invalid_move", "cannot move into itself"],
			["private internal detail", "Could not save the link"],
		] as const) {
			fetch.mockResolvedValueOnce({ status: 400, json: async () => ({ error }) });
			expect(await client.reorderLinks("links", null, [])).toEqual({
				kind: "error",
				message: expect.stringContaining(message),
			});
		}
		fetch.mockResolvedValueOnce({ status: 503, json: async () => Promise.reject(new Error("not json")) });
		expect(await client.addLink("", "https://example.com/")).toEqual({
			kind: "error",
			message: "Could not save the link. Your entry is kept; try again.",
		});
	});

	it("sends task actions and explains each refusal without exposing server text", async () => {
		const { client, fetch } = setup();
		const id = "00000000-0000-4000-8000-000000000001";
		await client.taskAction({ action: "add", title: "Ship the close-out" });
		await client.taskAction({ action: "insert", title: "Insert me", index: 0 });
		await client.taskAction({ action: "complete", id });
		await client.taskAction({ action: "outcome", id, outcome: "carried" });
		await client.taskAction({ action: "outcome", id, outcome: "delegated", owner: "Seyi" });
		await client.taskAction({ action: "setPriority", id, priority: 10 });
		await client.taskAction({ action: "reorder", ids: [id] });
		expect(fetch.mock.calls.map(([path, init]) => [path, init.method, JSON.parse(init.body!)])).toEqual([
			["/v1/tasks/action", "POST", { action: "add", title: "Ship the close-out" }],
			["/v1/tasks/action", "POST", { action: "insert", title: "Insert me", index: 0 }],
			["/v1/tasks/action", "POST", { action: "complete", id }],
			["/v1/tasks/action", "POST", { action: "outcome", id, outcome: "carried" }],
			["/v1/tasks/action", "POST", { action: "outcome", id, outcome: "delegated", owner: "Seyi" }],
			["/v1/tasks/action", "POST", { action: "setPriority", id, priority: 10 }],
			["/v1/tasks/action", "POST", { action: "reorder", ids: [id] }],
		]);
		// A change that must outlive the page is sent with `keepalive`; no other request has it.
		expect(fetch.mock.calls.every(([, init]) => !("keepalive" in init))).toBe(true);
		await client.taskAction({ action: "complete", id }, { keepalive: true });
		expect(fetch.mock.calls.at(-1)![1]).toMatchObject({ method: "POST", keepalive: true });
		await client.taskAction({ action: "complete", id }, {});
		expect("keepalive" in fetch.mock.calls.at(-1)![1]).toBe(false);
		for (const [error, message] of [
			["invalid_title", "title of 1 to 300"],
			["owner_required", "delegated to"],
			["invalid_priority", "0 to 10000"],
			["tasks_full", "full (500)"],
			["task_missing", "no longer in the list"],
			["tasks_changed", "changed in another view"],
			["tasks_busy", "still saving"],
			["invalid_link", "https:// address"],
			["invalid_waiting_on", "waiting on"],
			["invalid_resolution", "resolution note"],
			["invalid_kind", "follow-up"],
			["invalid_outcome", "done, carried, dropped or delegated"],
			["unwritable", "could not be saved"],
			["private internal detail", "Could not update the task"],
		] as const) {
			fetch.mockResolvedValueOnce({ status: 400, json: async () => ({ error }) });
			expect(await client.taskAction({ action: "add", title: "x" })).toEqual({
				kind: "error",
				message: expect.stringContaining(message),
			});
		}
		fetch.mockResolvedValueOnce({ status: 503, json: async () => Promise.reject(new Error("not json")) });
		expect(await client.taskAction({ action: "add", title: "x" })).toEqual({
			kind: "error",
			message: expect.stringContaining("Could not update the task"),
		});
	});

	it("forgets refused credentials and never sends a later write until signed in again", async () => {
		const { client, fetch, storage } = setup(true);
		fetch.mockResolvedValue({ status: 401, json: async () => ({}) });
		expect(await client.inboxAction("archive", [])).toEqual({ kind: "signed_out" });
		expect(storage.removeItem).toHaveBeenCalledWith(TOKEN_KEY);
		expect(await client.closeWeeklyDraft("a".repeat(64), "reason")).toEqual({ kind: "signed_out" });
		expect(fetch).toHaveBeenCalledOnce();
	});
});

describe("device session restoration", () => {
	it.each([false, true])(
		"restores a remote device with cookies and removes a pairing secret before sending (pair=%s)",
		async (pair) => {
			const { client, fetch, replaceUrl, storage } = setup(true, pair ? `#pair=${token}` : "#/terminal", false);
			fetch.mockImplementation(async () => {
				if (pair) expect(replaceUrl).toHaveBeenCalledWith("/#/today");
				return { status: 200, json: async () => ({ token, expiresAt }) };
			});
			await client.restoreDevice();
			expect(fetch).toHaveBeenCalledWith(pair ? "/v1/session/pair" : "/v1/session/device", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(pair ? { code: token } : {}),
				credentials: "same-origin",
				cache: "no-store",
				redirect: "error",
			});
			expect(client.session()?.token).toBe(token);
			expect(storage.setItem).toHaveBeenCalledWith(TOKEN_KEY, expect.any(String));
			if (!pair) expect(replaceUrl).not.toHaveBeenCalled();
		},
	);

	it.each([{}, { token: "bad", expiresAt }, { token }, { token, expiresAt: "never" }])(
		"rejects malformed remote credentials %j",
		async (body) => {
			const { client, fetch, storage } = setup(true, "#/inbox", false);
			fetch.mockResolvedValue({ status: 200, json: async () => body });
			await client.restoreDevice();
			expect(client.session()).toBeUndefined();
			expect(storage.setItem).not.toHaveBeenCalled();
		},
	);

	it("stays signed out after refused or offline device restoration and skips local restoration", async () => {
		const { client, fetch } = setup(true, "#/inbox", false);
		fetch.mockResolvedValueOnce({ status: 403, json: async () => ({}) }).mockRejectedValueOnce(new Error("offline"));
		await client.restoreDevice();
		await client.restoreDevice();
		expect(client.session()).toBeUndefined();
		const local = setup(false, "#/inbox", false);
		await local.client.restoreDevice();
		expect(local.fetch).not.toHaveBeenCalled();
		await expect(client.beginBrowserSignIn()).rejects.toThrow("Use device pairing");
	});
});

describe("native sign-in response validation", () => {
	it.each([
		{ status: 503, body: {} },
		{ status: 200, body: { id: "bad", claim: token } },
		{ status: 200, body: { id: token, claim: "bad" } },
	])("rejects invalid start response %j", async ({ status, body }) => {
		const { client, fetch } = setup(false, "#/inbox", false);
		fetch.mockResolvedValue({ status, json: async () => body });
		await expect(client.beginBrowserSignIn()).rejects.toThrow("Could not start sign-in");
		expect(client.session()).toBeUndefined();
	});

	it.each([
		{ token: "bad", expiresAt },
		{ token, expiresAt: "never" },
	])("rejects an invalid claim response %j", async (body) => {
		const { client, fetch } = setup(false, "#/inbox", false);
		fetch.mockResolvedValue({ status: 200, json: async () => body });
		await expect(client.claimBrowserSignIn(token, token)).rejects.toThrow("Invalid sign-in response");
		expect(client.session()).toBeUndefined();
	});

	it("retains a valid native session in memory when storage is blocked", async () => {
		const { client, fetch, storage } = setup(false, "#/inbox", false);
		storage.setItem.mockImplementation(() => {
			throw new Error("storage blocked");
		});
		fetch.mockResolvedValue({ status: 200, json: async () => ({ token, expiresAt }) });
		expect(await client.claimBrowserSignIn(token, token)).toBe(true);
		expect(client.session()?.token).toBe(token);
	});
});
