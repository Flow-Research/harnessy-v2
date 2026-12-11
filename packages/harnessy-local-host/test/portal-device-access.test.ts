import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { DeviceAccess } from "../src/portal/device-access.ts";
import { startPortalServer } from "../src/portal/server.ts";
import { createPortalSources } from "../src/portal/sources.ts";
import { cleanupPortalFixtures, tempDir } from "./support/portal-fixture.ts";
import { rawRequest } from "./support/portal-http.ts";

afterEach(cleanupPortalFixtures);
it("persists only hashes, consumes pairing once, expires and revokes devices", () => {
	const root = tempDir("devices");
	let now = 1000;
	let devices = new DeviceAccess(root, "https://fixture.example", () => now);
	const code = devices.pair("Phone").url.split("#pair=")[1]!;
	const token = devices.exchange(code)!;
	expect(devices.exchange(code)).toBeUndefined();
	expect(readFileSync(devices.file, "utf8")).not.toContain(token);
	const cookie = devices.cookie(token);
	expect(cookie).toContain("Secure; HttpOnly; SameSite=Strict");
	devices = new DeviceAccess(root, "https://fixture.example", () => now);
	const id = devices.identify(cookie)!;
	expect(id).toBeTruthy();
	devices.revoke(id);
	expect(devices.identify(cookie)).toBeUndefined();
	const expired = devices.pair("Expired").url.split("#pair=")[1]!;
	now += 60001;
	expect(devices.exchange(expired)).toBeUndefined();
	const fresh = devices.exchange(devices.pair("Fresh").url.split("#pair=")[1]!)!;
	now += 91 * 86400000;
	expect(devices.identify(devices.cookie(fresh))).toBeUndefined();
});

it("renews a device in use, at most once a day, and never an expired or revoked device", () => {
	const root = tempDir("devices-renew");
	const day = 86400000;
	let now = 1000;
	const devices = new DeviceAccess(root, "https://fixture.example", () => now, 30);
	const token = devices.exchange(devices.pair("Phone").url.split("#pair=")[1]!)!;
	const cookie = devices.cookie(token);
	expect(cookie).toContain(`Max-Age=${30 * 86400}`);
	expect(devices.renew(cookie)).toBeUndefined();
	now += 12 * 60 * 60 * 1000;
	expect(devices.renew(cookie)).toBeUndefined();
	now += 20 * day;
	expect(devices.renew(cookie)).toBe(cookie);
	expect(devices.list()[0]!.expiresAt).toBe(now + 30 * day);
	expect(readFileSync(devices.file, "utf8")).not.toContain(token);
	// Day 45 after pairing: only the renewal keeps the device signed in.
	now += 25 * day;
	expect(devices.identify(cookie)).toBeTruthy();
	now += 31 * day;
	expect(devices.renew(cookie)).toBeUndefined();
	expect(devices.identify(cookie)).toBeUndefined();
	const other = devices.exchange(devices.pair("Other").url.split("#pair=")[1]!)!;
	const revoked = devices.exchange(devices.pair("Revoked").url.split("#pair=")[1]!)!;
	devices.revoke(devices.list()[1]!.id);
	now += 2 * day;
	expect(devices.renew(devices.cookie(revoked))).toBeUndefined();
	expect(devices.renew(undefined)).toBeUndefined();
	// Steady use renews the pairing until one year after pairing, and never past it.
	const used = devices.cookie(other);
	const pairedAt = now - 2 * day;
	while (devices.identify(used)) {
		devices.renew(used);
		now += 20 * day;
	}
	expect(devices.list()).toEqual([]);
	expect(now - pairedAt).toBeGreaterThan(365 * day);
	expect(now - pairedAt).toBeLessThanOrEqual(385 * day);
	// A lifetime of one day renews after half a day, so a device in use stays paired.
	const daily = new DeviceAccess(tempDir("devices-daily"), "https://fixture.example", () => now, 1);
	const dailyCookie = daily.cookie(daily.exchange(daily.pair("Daily").url.split("#pair=")[1]!)!);
	now += 6 * 60 * 60 * 1000;
	expect(daily.renew(dailyCookie)).toBeUndefined();
	now += 7 * 60 * 60 * 1000;
	expect(daily.renew(dailyCookie)).toBe(dailyCookie);
	now += 20 * 60 * 60 * 1000;
	expect(daily.identify(dailyCookie)).toBeTruthy();
	// A device stored before `pairedAt` existed was paired 30 days before its expiry: the cap counts from then.
	const legacyRoot = tempDir("devices-legacy");
	const seed = new DeviceAccess(legacyRoot, "https://fixture.example", () => now);
	const legacyCookie = seed.cookie(seed.exchange(seed.pair("Legacy").url.split("#pair=")[1]!)!);
	const stored = JSON.parse(readFileSync(seed.file, "utf8")) as Array<Record<string, unknown>>;
	const legacyPairedAt = now - 29 * day;
	writeFileSync(
		seed.file,
		JSON.stringify([{ ...stored[0], pairedAt: undefined, expiresAt: legacyPairedAt + 30 * day }]),
	);
	const legacy = new DeviceAccess(legacyRoot, "https://fixture.example", () => now);
	expect(legacy.renew(legacyCookie)).toBe(legacyCookie);
	while (legacy.identify(legacyCookie)) {
		legacy.renew(legacyCookie);
		now += 20 * day;
	}
	expect(now - legacyPairedAt).toBeLessThanOrEqual(385 * day);
	// A renewal that cannot be saved changes nothing, so the next request renews again.
	const stuckRoot = tempDir("devices-stuck");
	const stuck = new DeviceAccess(stuckRoot, "https://fixture.example", () => now);
	const stuckCookie = stuck.cookie(stuck.exchange(stuck.pair("Stuck").url.split("#pair=")[1]!)!);
	const expiry = stuck.list()[0]!.expiresAt;
	now += 3 * day;
	mkdirSync(`${stuck.file}.tmp`);
	expect(() => stuck.renew(stuckCookie)).toThrow();
	expect(stuck.list()[0]!.expiresAt).toBe(expiry);
	rmdirSync(`${stuck.file}.tmp`);
	expect(stuck.renew(stuckCookie)).toBe(stuckCookie);
	expect(() => new DeviceAccess(root, "https://fixture.example", () => now, 0)).toThrow("invalid_device_lifetime");
	expect(() => new DeviceAccess(root, "https://fixture.example", () => now, 1.5)).toThrow("invalid_device_lifetime");
});

it("requires exact HTTPS origin, paired cookie and page token; refuses native sign-in and remote enrollment", async () => {
	const root = tempDir("remote");
	let now = Date.now();
	const devices = new DeviceAccess(root, "https://fixture.example", () => now);
	let actions = 0;
	const server = await startPortalServer({
		installToken: "a".repeat(43),
		version: "test",
		port: 0,
		remote: true,
		devices,
		terminal: {
			list: () => ({ sessions: [] }),
			read: () => ({}),
			action: () => {
				actions++;
				return {};
			},
			close: () => undefined,
		},
		sources: createPortalSources({
			homeRoot: root,
			env: {},
			probe: () => "unsupported",
			timeoutMs: 250,
			clock: () => new Date(),
			probePort: async () => false,
		}),
	});
	try {
		const headers = { Host: "fixture.example", Origin: devices.origin, "Content-Type": "application/json" };
		expect(
			(await rawRequest(server.port, { path: "/v1/session/browser/start", method: "POST", headers, body: "{}" }))
				.status,
		).toBe(403);
		expect((await rawRequest(server.port, { path: "/v1/session/pair", headers })).status).toBe(403);
		for (const body of ["{}", '{"code":"invalid"}']) {
			expect(
				(await rawRequest(server.port, { path: "/v1/session/pair", method: "POST", headers, body })).status,
			).toBe(401);
		}
		expect(
			(await rawRequest(server.port, { path: "/v1/session/device", method: "POST", headers, body: "{}" })).status,
		).toBe(401);
		const code = devices.pair("Phone").url.split("#pair=")[1]!;
		const pair = await rawRequest(server.port, {
			path: "/v1/session/pair",
			method: "POST",
			headers,
			body: JSON.stringify({ code }),
		});
		expect(pair.status).toBe(200);
		const cookie = String(pair.headers["set-cookie"]).split(";")[0]!;
		const auth = { ...headers, Cookie: cookie, Authorization: `Bearer ${(pair.json as { token: string }).token}` };
		const renewed = await rawRequest(server.port, {
			path: "/v1/session/device",
			method: "POST",
			headers: { ...headers, Cookie: cookie },
			body: "{}",
		});
		expect(renewed.status).toBe(200);
		expect(renewed.headers["set-cookie"]).toBeUndefined();
		expect(
			(
				await rawRequest(server.port, {
					path: "/v1/terminal/sessions",
					headers: {
						...headers,
						Cookie: cookie,
						Authorization: `Bearer ${(renewed.json as { token: string }).token}`,
					},
				})
			).status,
		).toBe(200);
		expect((await rawRequest(server.port, { path: "/v1/terminal/sessions", headers: auth })).status).toBe(200);
		// A new page two days later gets a page token and the same device cookie with a full lifetime.
		now += 2 * 86400000;
		const later = await rawRequest(server.port, {
			path: "/v1/session/device",
			method: "POST",
			headers: { ...headers, Cookie: cookie },
			body: "{}",
		});
		expect(later.status).toBe(200);
		expect(String(later.headers["set-cookie"])).toBe(
			`${cookie}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=7776000`,
		);
		expect(devices.list()[0]!.expiresAt).toBe(now + 90 * 86400000);
		expect(
			(await rawRequest(server.port, { path: "/v1/terminal/sessions", headers: { ...auth, Cookie: "" } })).status,
		).toBe(401);
		expect(
			(await rawRequest(server.port, { path: "/v1/session/challenge", method: "POST", headers: auth, body: "{}" }))
				.status,
		).toBe(403);
		expect(
			(
				await rawRequest(server.port, {
					path: "/v1/terminal/action",
					method: "POST",
					headers: auth,
					body: '{"action":"pair-device","name":"Other"}',
				})
			).status,
		).toBe(403);
		expect(
			(
				await rawRequest(server.port, {
					path: "/v1/terminal/action",
					method: "POST",
					headers: { ...auth, Origin: "https://evil.example" },
					body: "{}",
				})
			).status,
		).toBe(403);
		devices.revoke(devices.list()[0]!.id);
		expect((await rawRequest(server.port, { path: "/v1/terminal/sessions", headers: auth })).status).toBe(401);
		expect(actions).toBe(0);
	} finally {
		await server.close();
	}
});
