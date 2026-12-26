// Wire format and local authorization for reminder deliveries. No Pi imports, no side effects
// beyond reading one sidecar file. Reasons are fixed strings: they never echo request text or tokens.
import { timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const MAX_REQUEST_BYTES = 4096;
const MAX_SIDECAR_BYTES = 64 * 1024;

const REMINDER_ID = /^rem--(?:[a-z0-9][a-z0-9-]{0,47}--)?[0-9a-f]{6}$/;
const OCCURRENCE = /^[A-Za-z0-9:._+-]{1,128}$/;
const TOKEN = /^[0-9a-f]{32}$/;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export type DeferReason = "busy" | "error" | "human_draft" | "blocked";
export type Reply =
	| { v: 1; ok: true; mode: "immediate" | "duplicate" }
	| { v: 1; ok: false; code: "deferred"; reason: DeferReason }
	| { v: 1; ok: false; code: "wrong_session" | "rejected"; reason: string };
export const delivered = (mode: "immediate" | "duplicate"): Reply => ({ v: 1, ok: true, mode });
export const deferred = (reason: DeferReason): Reply => ({ v: 1, ok: false, code: "deferred", reason });
export const refused = (code: "wrong_session" | "rejected", reason: string): Reply => ({ v: 1, ok: false, code, reason });

export interface DeliveryRequest {
	id: string;
	occurrence: string;
	sessionId: string;
	terminal: string;
	token: string;
	scheduled: string;
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** Parses one request line. Returns undefined for anything outside the v1 contract. */
export function parseRequest(line: string): DeliveryRequest | undefined {
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (raw === null || typeof raw !== "object" || raw.v !== 1) return undefined;
	const { id, occurrence, sessionId, terminal, token, scheduled } = raw;
	if (!text(id) || !text(occurrence) || !text(sessionId) || !text(terminal) || !text(token) || !text(scheduled)) return undefined;
	if (!REMINDER_ID.test(id) || !OCCURRENCE.test(occurrence) || !TOKEN.test(token) || !CLOCK.test(scheduled)) return undefined;
	return { id, occurrence, sessionId, terminal, token, scheduled };
}

/** Reads a file only if it is a small regular file that nobody but this user can read or write. */
function readPrivateFile(path: string): string | undefined {
	let fd: number | undefined;
	try {
		// NONBLOCK: opening a planted FIFO must not hang Pi.
		fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		const info = fstatSync(fd);
		if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > MAX_SIDECAR_BYTES) return undefined;
		return readFileSync(fd, "utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** True for a real directory of this user with none of the `forbidden` mode bits. */
export function ownDirectory(path: string, forbidden: number): boolean {
	try {
		const info = lstatSync(path);
		return info.isDirectory() && info.uid === process.getuid?.() && (info.mode & forbidden) === 0;
	} catch {
		return false;
	}
}

/**
 * Proves the sender can read the private sidecar and returns the message stored there. The socket
 * never supplies the text that reaches the model.
 */
export function authorize(request: DeliveryRequest, remindersDir: string): { message: string } | { refusal: Reply } {
	const denied = { refusal: refused("rejected", "not authorized") };
	if (!ownDirectory(remindersDir, 0o022)) return denied;
	const data = readPrivateFile(join(remindersDir, `${request.id}.json`));
	if (data === undefined) return denied;
	let sidecar: Record<string, unknown>;
	try {
		sidecar = JSON.parse(data);
	} catch {
		return denied;
	}
	if (sidecar === null || typeof sidecar !== "object") return denied;
	const { id, terminal, token, message, sessionId } = sidecar;
	if (typeof token !== "string" || !TOKEN.test(token) || !timingSafeEqual(Buffer.from(token), Buffer.from(request.token))) return denied;
	if (id !== request.id || terminal !== request.terminal) return denied;
	if (!text(sessionId) || !text(message) || !message.trim()) return denied;
	if (sessionId !== request.sessionId) return { refusal: refused("wrong_session", "reminder belongs to another session") };
	return { message };
}

export const payload = (request: DeliveryRequest, message: string): string =>
	`[clockwork-reminder id=${request.id} scheduled=${request.scheduled}] ${message}`;
