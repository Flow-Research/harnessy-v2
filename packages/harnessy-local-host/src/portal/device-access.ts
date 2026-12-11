import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

interface Device {
	id: string;
	hash: string;
	expiresAt: number;
	name: string;
	/** When the device was paired. A device stored before this field gets it at its first renewal. */
	pairedAt?: number;
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const DAY = 86400000;
const COOKIE = /(?:^|;\s*)__Host-harnessy_device=([A-Za-z0-9_-]{43})(?:;|$)/u;
/** How long a pairing lasts after its last use, when the caller names no other lifetime. */
export const DEVICE_LIFETIME_DAYS = 90;
/** No renewal takes a pairing past this age. The device must then be paired again from the desktop. */
export const DEVICE_MAX_AGE_DAYS = 365;
/** The lifetime of a pairing before `pairedAt` was stored. It gives the pairing time of such a device. */
const LEGACY_LIFETIME_DAYS = 30;

/** One-time desktop-authorised enrollment. Durable device secrets are stored only as hashes. */
export class DeviceAccess {
	readonly origin: string;
	readonly file: string;
	readonly clock: () => number;
	readonly lifetimeMs: number;
	private devices: Device[];
	private codes = new Map<string, { name: string; expiresAt: number }>();
	constructor(root: string, origin: string, clock = Date.now, lifetimeDays = DEVICE_LIFETIME_DAYS) {
		if (!Number.isInteger(lifetimeDays) || lifetimeDays < 1 || lifetimeDays > 365)
			throw new Error("invalid_device_lifetime");
		this.lifetimeMs = lifetimeDays * DAY;
		const parsed = new URL(origin);
		if (parsed.protocol !== "https:" || parsed.origin !== origin || parsed.username || parsed.password)
			throw new Error("invalid_remote_origin");
		this.origin = origin;
		this.file = join(root, "devices.json");
		this.clock = clock;
		this.devices = existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as Device[]) : [];
	}
	private save() {
		writeFileSync(`${this.file}.tmp`, JSON.stringify(this.devices), { mode: 0o600 });
		renameSync(`${this.file}.tmp`, this.file);
	}
	list() {
		return this.devices
			.filter((d) => d.expiresAt > this.clock())
			.map(({ id, name, expiresAt }) => ({ id, name, expiresAt }));
	}
	pair(name: string) {
		if (!name.trim() || name.length > 80) throw new Error("invalid_device_name");
		this.codes.clear();
		const code = secret();
		const expiresAt = this.clock() + 60000;
		this.codes.set(digest(code), { name, expiresAt });
		return { url: `${this.origin}/#pair=${code}`, expiresAt };
	}
	exchange(code: string) {
		const key = digest(code);
		const pending = this.codes.get(key);
		this.codes.delete(key);
		if (!pending || pending.expiresAt <= this.clock()) return undefined;
		const token = secret();
		this.devices.push({
			id: randomUUID(),
			name: pending.name,
			hash: digest(token),
			expiresAt: this.clock() + this.lifetimeMs,
			pairedAt: this.clock(),
		});
		this.save();
		return token;
	}
	identify(cookie: string | undefined) {
		return this.find(cookie)?.id;
	}
	private find(cookie: string | undefined) {
		const value = COOKIE.exec(cookie ?? "")?.[1];
		return value ? this.devices.find((d) => d.hash === digest(value) && d.expiresAt > this.clock()) : undefined;
	}
	/**
	 * Give a live device its full lifetime again, so a device in use stays paired.
	 * Returns the cookie to set, or `undefined` when the device is unknown or the renewal would add less than
	 * a day (less than half the lifetime, when that is shorter).
	 * An expired or revoked device is never renewed, and no renewal passes `DEVICE_MAX_AGE_DAYS` after pairing.
	 */
	renew(cookie: string | undefined) {
		const device = this.find(cookie);
		if (!device) return undefined;
		const now = this.clock();
		const pairedAt = device.pairedAt ?? device.expiresAt - LEGACY_LIFETIME_DAYS * DAY;
		const expiresAt = Math.min(now + this.lifetimeMs, pairedAt + DEVICE_MAX_AGE_DAYS * DAY);
		if (expiresAt - device.expiresAt < Math.min(DAY, this.lifetimeMs / 2)) return undefined;
		const before = { expiresAt: device.expiresAt, pairedAt: device.pairedAt };
		device.expiresAt = expiresAt;
		device.pairedAt = pairedAt;
		try {
			this.save();
		} catch (error) {
			// The stored pairing is unchanged, so the next request must try the renewal again.
			device.expiresAt = before.expiresAt;
			device.pairedAt = before.pairedAt;
			throw error;
		}
		return this.cookie(COOKIE.exec(cookie ?? "")![1]!, expiresAt - now);
	}
	revoke(id: string) {
		this.devices = this.devices.filter((d) => d.id !== id);
		this.save();
	}
	cookie(token: string, lifetimeMs = this.lifetimeMs) {
		return `__Host-harnessy_device=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(lifetimeMs / 1000)}`;
	}
}
