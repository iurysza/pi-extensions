// Orphan guard for spawned `agy acp` servers.
//
// agy exits on its own when its stdin closes, which is what happens when pi
// dies (verified live 2026-12-01, agy 1.5.21: SIGKILL of the parent, idle or
// mid-stream, takes agy and its MCP children down within a second). This
// module is the backstop for the cases that does not cover: an agy that is
// wedged and not reading stdin, or a future agy that stops watching stdin.
//
//   1. Every live server is recorded as one small file under
//      <bridgeDir>/acp-pids/<ownerPid>-<agyPid>.json while it runs.
//   2. At pi startup, records whose owner pi is dead are swept: when the
//      recorded pid is still alive AND its command line still looks like the
//      server we spawned (pid reuse guard), its whole process group is killed.
//
// Everything with a side effect is injectable so tests never touch real pids.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { bridgeDir } from "../config.js";
import { isPidAlive } from "../mcp-server.js";

export interface AcpPidRecord {
	/** pi process that owns the server. */
	owner: number;
	/** The spawned server pid, also its process group id (detached spawn). */
	pid: number;
	/** Substrings the server's command line must still contain to be ours. */
	needles: string[];
	startedAt: number;
}

export function acpPidDir(): string {
	return path.join(bridgeDir(), "acp-pids");
}

function recordPath(dir: string, owner: number, pid: number): string {
	return path.join(dir, `${owner}-${pid}.json`);
}

/** Record a live server. Returns a function that removes the record. Never
 *  throws: the registry is a backstop and must not fail a turn. */
export function registerAcpProcess(
	pid: number,
	needles: string[],
	dir: string = acpPidDir(),
	owner: number = process.pid,
): () => void {
	const file = recordPath(dir, owner, pid);
	try {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const record: AcpPidRecord = { owner, pid, needles, startedAt: Date.now() };
		fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
	} catch {
		return () => {};
	}
	return () => {
		try {
			fs.rmSync(file, { force: true });
		} catch {
			/* best effort */
		}
	};
}

export interface SweepDeps {
	dir?: string;
	alive?: (pid: number) => boolean;
	/** Full command line of pid, or undefined when it cannot be read. */
	commandOf?: (pid: number) => string | undefined;
	killGroup?: (pid: number, signal: NodeJS.Signals) => void;
	/** Delay before the SIGKILL follow-up. 0 = none (tests). */
	killGraceMs?: number;
	selfPid?: number;
}

export interface SweepResult {
	killed: number[];
	cleared: number;
}

export function defaultCommandOf(pid: number): string | undefined {
	try {
		const out = execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 2000,
		}).trim();
		return out || undefined;
	} catch {
		return undefined;
	}
}

function defaultKillGroup(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(process.platform === "win32" ? pid : -pid, signal);
	} catch {
		/* already gone */
	}
}

/** Kill servers whose owning pi is dead. Records whose owner is alive are left
 *  alone (another pi session is using them). */
export function sweepOrphanAcpProcesses(deps: SweepDeps = {}): SweepResult {
	const dir = deps.dir ?? acpPidDir();
	const alive = deps.alive ?? isPidAlive;
	const commandOf = deps.commandOf ?? defaultCommandOf;
	const killGroup = deps.killGroup ?? defaultKillGroup;
	const grace = deps.killGraceMs ?? 1000;
	const self = deps.selfPid ?? process.pid;
	const result: SweepResult = { killed: [], cleared: 0 };
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return result;
	}
	for (const name of names) {
		if (!/^\d+-\d+\.json$/.test(name)) continue;
		const file = path.join(dir, name);
		let record: AcpPidRecord | undefined;
		try {
			record = JSON.parse(fs.readFileSync(file, "utf8")) as AcpPidRecord;
		} catch {
			/* unreadable: drop the file below */
		}
		const valid =
			record !== undefined &&
			Number.isInteger(record.owner) &&
			Number.isInteger(record.pid) &&
			record.pid > 1 &&
			Array.isArray(record.needles);
		if (!valid || !record) {
			fs.rmSync(file, { force: true });
			result.cleared += 1;
			continue;
		}
		if (record.owner === self || alive(record.owner)) continue;
		if (alive(record.pid)) {
			const cmd = commandOf(record.pid);
			if (cmd !== undefined && record.needles.every((n) => cmd.includes(n))) {
				killGroup(record.pid, "SIGTERM");
				if (grace > 0) {
					const timer = setTimeout(() => {
						if (alive(record!.pid)) killGroup(record!.pid, "SIGKILL");
					}, grace);
					timer.unref?.();
				} else {
					killGroup(record.pid, "SIGKILL");
				}
				result.killed.push(record.pid);
			}
		}
		fs.rmSync(file, { force: true });
		result.cleared += 1;
	}
	return result;
}
