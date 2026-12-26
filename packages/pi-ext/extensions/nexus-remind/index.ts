// Receives scheduled reminders from `nexus remind deliver` over a private, per-session Unix socket.
//
// Typing into the terminal cannot be made safe: the agent can start a turn or open a dialog between
// the status check and the keystrokes. Here the check and the start of the run happen in one
// synchronous step inside Pi, so nothing can change in between. No keys are typed, nothing is
// steered or queued, and the editor is only read.
//
// Contract, limits and failure modes: ai-artifacts/specs/2026-12-26-nexus-remind.md
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { NEXUS_REMINDER_MSG_TYPE, type NexusReminderDetails } from "../shared/nexus-reminder.ts";
import { authorize, MAX_REQUEST_BYTES, ownDirectory, parseRequest, payload, deferred, delivered, refused, type DeferReason, type Reply } from "./core.ts";

const READ_TIMEOUT_MS = 2_000;
const CONFIRM_TIMEOUT_MS = 8_000; // the nexus client waits 10 s
const MAX_CONNECTIONS = 4;
// Pi defers messages sent while agent_settled handlers run, so wait until they are done.
const SETTLE_MS = 250;
// A submitted prompt passes input hooks and an auth check before Pi reports busy.
const INPUT_GRACE_MS = 5_000;
// An unconfirmed delivery is given up only after this long, and only if Pi is idle.
const PENDING_MS = 60_000;
const MAX_SOCKET_PATH = process.platform === "linux" ? 107 : 103;

type Pending = { deliveryId: string; since: number; landed: Promise<void>; land: () => void };

export default function nexusRemind(pi: ExtensionAPI): void {
	const terminal = process.env.HC_TERMINAL_ID;
	if (!terminal || typeof process.getuid !== "function") return;

	let server: Server | undefined;
	let closed = false;
	const sockets = new Set<Socket>();
	let dialogOpen = false;
	let permissionWaits = 0;
	let settledAt = 0;
	let inputAt = 0;
	let pending: Pending | undefined;

	const stateDir = () => process.env.NEXUS_REMIND_SOCK_DIR || join(homedir(), ".local", "state", "nexus", "remind");
	const remindersDir = () => join(process.env.NEXUS_ROOT || join(homedir(), ".projects"), ".reminders");

	/** The session entry is the receipt: it survives /reload and /resume, on every branch. */
	const inSession = (ctx: ExtensionContext, deliveryId: string): boolean =>
		ctx.sessionManager.getEntries().some((entry) =>
			entry.type === "custom_message" && entry.customType === NEXUS_REMINDER_MSG_TYPE &&
			(entry.details as NexusReminderDetails | undefined)?.deliveryId === deliveryId);

	const endedInError = (ctx: ExtensionContext): boolean => {
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i]!;
			if (entry.type === "message" && entry.message.role === "assistant") return entry.message.stopReason === "error";
		}
		return false;
	};

	/**
	 * True when keys go to the prompt editor. Built-in screens such as /model take the focus without
	 * any extension event. The TUI is read fresh each time, because Pi can replace it.
	 */
	const editorHasFocus = (ctx: ExtensionContext): boolean => {
		let focused: unknown;
		ctx.ui.setWidget("nexus-remind", (tui) => {
			// Not in the public TUI type. If Pi drops it, reminders defer.
			focused = (tui as { getFocusedComponent?(): unknown }).getFocusedComponent?.();
			return { render: () => [], invalidate() {} };
		});
		ctx.ui.setWidget("nexus-remind", undefined);
		const editor = focused as { getText?(): string; getExpandedText?(): string; setText?: unknown } | null | undefined;
		if (typeof editor?.getText !== "function" || typeof editor.setText !== "function") return false;
		return (editor.getExpandedText?.() ?? editor.getText()) === ctx.ui.getEditorText();
	};

	/** Why Pi cannot take a reminder right now, or undefined when it can. */
	const busyReason = (ctx: ExtensionContext): DeferReason | undefined => {
		const now = Date.now();
		if (!ctx.isIdle() || ctx.hasPendingMessages()) return "busy";
		if (pending && now - pending.since < PENDING_MS) return "busy";
		if (dialogOpen || permissionWaits > 0) return "blocked";
		if (now - settledAt < SETTLE_MS || now - inputAt < INPUT_GRACE_MS) return "busy";
		if (endedInError(ctx)) return "error";
		if (ctx.ui.getEditorText() !== "") return "human_draft";
		if (!editorHasFocus(ctx)) return "blocked";
		return undefined;
	};

	/** Everything up to sendMessage is synchronous: do not add an await before it. */
	function receive(line: string, ctx: ExtensionContext): Reply | Promise<Reply> {
		if (closed) return refused("wrong_session", "session closed");
		const request = parseRequest(line);
		if (!request) return refused("rejected", "malformed request");
		if (request.sessionId !== ctx.sessionManager.getSessionId()) return refused("wrong_session", "another session is active");
		if (request.terminal !== terminal) return refused("rejected", "not authorized");
		const authorized = authorize(request, remindersDir());
		if ("refusal" in authorized) return authorized.refusal;
		const { message } = authorized;
		const deliveryId = `${request.id}@${request.occurrence}`;
		if (inSession(ctx, deliveryId)) return delivered("duplicate");
		const busy = busyReason(ctx);
		if (busy) return deferred(busy);

		let land = () => {};
		const landed = new Promise<void>((resolve) => { land = resolve; });
		pending = { deliveryId, since: Date.now(), landed, land };
		const details: NexusReminderDetails = {
			deliveryId, reminderId: request.id, scheduled: request.scheduled, message,
		};
		// A custom message skips slash commands, templates and input hooks.
		pi.sendMessage({ customType: NEXUS_REMINDER_MSG_TYPE, content: payload(request, message), display: true, details }, { triggerTurn: true, deliverAs: "followUp" });
		return confirm(ctx, pending);
	}

	/** ok means the message is in the session, not only that Pi was asked to add it. */
	async function confirm(ctx: ExtensionContext, delivery: Pending): Promise<Reply> {
		const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
		let timer: NodeJS.Timeout | undefined;
		await Promise.race([delivery.landed, new Promise<void>((resolve) => { timer = setTimeout(resolve, CONFIRM_TIMEOUT_MS); })]);
		clearTimeout(timer);
		// message_end reaches extensions just before Pi writes the entry.
		do {
			if (closed) break;
			if (inSession(ctx, delivery.deliveryId)) {
				if (pending === delivery) pending = undefined;
				return delivered("immediate");
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		} while (Date.now() < deadline);
		return deferred("busy");
	}

	function serve(socket: Socket, ctx: ExtensionContext): void {
		sockets.add(socket);
		let data: Buffer = Buffer.alloc(0);
		let answered = false;
		const answer = (result: Reply) => { if (!socket.destroyed) socket.end(`${JSON.stringify(result)}\n`); };
		const timeout = setTimeout(() => socket.destroy(), READ_TIMEOUT_MS);
		socket.on("error", () => socket.destroy());
		socket.on("close", () => { clearTimeout(timeout); sockets.delete(socket); });
		socket.on("end", () => { if (!answered) socket.destroy(); });
		socket.on("data", (chunk: Buffer) => {
			if (answered) return;
			data = Buffer.concat([data, chunk]);
			const newline = data.indexOf(10);
			if (newline < 0 && data.length <= MAX_REQUEST_BYTES) return;
			answered = true;
			clearTimeout(timeout);
			if (newline < 0 || newline > MAX_REQUEST_BYTES || newline !== data.length - 1) return answer(refused("rejected", "malformed request"));
			void (async () => receive(data.toString("utf8", 0, newline), ctx))()
				// Pi throws from a context whose session was replaced.
				.catch(() => refused("wrong_session", "session closed"))
				.then((result) => {
					answer(result);
					setTimeout(() => socket.destroy(), READ_TIMEOUT_MS).unref();
				});
		});
	}

	const isLive = (path: string) => new Promise<boolean>((resolve) => {
		const probe = connect(path);
		const done = (live: boolean) => { probe.destroy(); resolve(live); };
		probe.setTimeout(1_000, () => done(true));
		probe.once("connect", () => done(true));
		probe.once("error", (error: NodeJS.ErrnoException) => done(error.code !== "ECONNREFUSED" && error.code !== "ENOENT"));
	});

	async function listen(ctx: ExtensionContext): Promise<void> {
		const sessionId = ctx.sessionManager.getSessionId();
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId)) throw new Error("unsupported session id");
		const dir = stateDir();
		const path = join(dir, `${sessionId}.sock`);
		if (Buffer.byteLength(path) > MAX_SOCKET_PATH) throw new Error("socket path is too long");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		if (!ownDirectory(dir, 0o077)) throw new Error("socket directory is not private");

		const bind = () => new Promise<void>((resolve, reject) => {
			const next = createServer({ allowHalfOpen: true }, (socket) => serve(socket, ctx));
			next.maxConnections = MAX_CONNECTIONS;
			next.once("error", reject);
			next.listen(path, () => {
				next.off("error", reject);
				next.on("error", () => {});
				// Shutdown can happen while listen is pending.
				if (closed) next.close();
				else {
					chmodSync(path, 0o600);
					next.unref();
					server = next;
				}
				resolve();
			});
		});
		try {
			await bind();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
			// Left by a crash, or another Pi has this session open. Never take over a live one.
			if (await isLive(path)) throw new Error("another Pi already receives reminders for this session");
			if (closed) return;
			unlinkSync(path);
			await bind();
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		try {
			await listen(ctx);
		} catch (error) {
			// Without a socket nexus defers, so this is safe, but say why reminders wait.
			ctx.ui.notify(`Reminders cannot reach this session: ${error instanceof Error ? error.message : "socket failed"}`, "warning");
		}
	});
	pi.on("session_shutdown", () => {
		closed = true;
		server?.close(); // also removes the socket file
		server = undefined;
		for (const socket of sockets) socket.destroy();
	});

	pi.on("input", (event) => { if (event.source === "interactive") inputAt = Date.now(); });
	pi.on("agent_start", () => { inputAt = 0; });
	pi.on("agent_settled", () => { settledAt = Date.now(); });
	pi.on("ui_prompt_start", () => { dialogOpen = true; });
	pi.on("ui_prompt_end", () => { dialogOpen = false; });
	pi.events.on("permissions:request", () => { permissionWaits++; });
	pi.events.on("permissions:resolved", () => { permissionWaits = Math.max(0, permissionWaits - 1); });
	pi.on("message_end", (event) => {
		const message = event.message;
		if (pending && message.role === "custom" && message.customType === NEXUS_REMINDER_MSG_TYPE &&
			(message.details as NexusReminderDetails | undefined)?.deliveryId === pending.deliveryId) pending.land();
	});
}
