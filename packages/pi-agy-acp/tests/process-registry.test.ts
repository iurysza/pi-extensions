// Orphan guard: exit-hook and startup-sweep behaviour with real processes.

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, test } from "vitest";
import { serverGone } from "../src/acp/connection.js";
import { registerAcpProcess, sweepOrphanAcpProcesses } from "../src/acp/process-registry.js";

const FAKE = fileURLToPath(new URL("./helpers/stability-acp-server.mjs", import.meta.url));
const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CONN = fileURLToPath(new URL("../src/acp/connection.ts", import.meta.url));

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function tmp(): string {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "agy-reg-"));
	cleanup.push(() => fs.rmSync(d, { recursive: true, force: true }));
	return d;
}
const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
async function until(cond: () => boolean, ms = 5000): Promise<void> {
	const t0 = Date.now();
	while (!cond()) {
		if (Date.now() - t0 > ms) throw new Error("until: timed out");
		await new Promise((r) => setTimeout(r, 20));
	}
}
async function deadPid(): Promise<number> {
	// A pid that is certainly not running: spawn a short-lived child and wait
	// until it has exited and been reaped.
	const r = spawn(process.execPath, ["-e", "0"]);
	await new Promise((res) => r.once("close", res));
	return r.pid!;
}
/** A detached stand-in server that ignores SIGTERM and stdin EOF. */
function stubborn(): ChildProcess {
	const c = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], {
		detached: true,
		stdio: "ignore",
	});
	c.unref();
	cleanup.push(() => {
		try {
			process.kill(-c.pid!, "SIGKILL");
		} catch {
			/* gone */
		}
	});
	return c;
}

describe("sweepOrphanAcpProcesses", () => {
	test("kills a server whose owner pi is dead, even one that ignores SIGTERM, and clears the record", async () => {
		const dir = tmp();
		const child = stubborn();
		await until(() => alive(child.pid!));
		registerAcpProcess(child.pid!, [path.basename(process.execPath)], dir, await deadPid());
		const res = sweepOrphanAcpProcesses({ dir, killGraceMs: 100 });
		assert.deepEqual(res.killed, [child.pid]);
		await until(() => !alive(child.pid!), 3000);
		assert.deepEqual(fs.readdirSync(dir), []);
	});

	test("leaves a server whose owner is still alive", async () => {
		const dir = tmp();
		const child = stubborn();
		registerAcpProcess(child.pid!, [path.basename(process.execPath)], dir, process.pid);
		const res = sweepOrphanAcpProcesses({ dir, selfPid: -1 });
		assert.deepEqual(res.killed, []);
		assert.equal(alive(child.pid!), true);
		assert.equal(fs.readdirSync(dir).length, 1);
	});

	test("pid reuse guard: a live pid whose command line no longer matches is not killed", async () => {
		const dir = tmp();
		const child = stubborn();
		registerAcpProcess(child.pid!, ["definitely-not-this-binary"], dir, await deadPid());
		const res = sweepOrphanAcpProcesses({ dir });
		assert.deepEqual(res.killed, []);
		assert.equal(alive(child.pid!), true, "an unrelated process that inherited the pid survives");
		assert.deepEqual(fs.readdirSync(dir), [], "the stale record is still cleared");
	});

	test("a record for a server that already exited is just cleared", async () => {
		const dir = tmp();
		registerAcpProcess(await deadPid(), ["agy"], dir, await deadPid());
		const res = sweepOrphanAcpProcesses({ dir });
		assert.deepEqual(res, { killed: [], cleared: 1 });
	});

	test("garbage files are cleared and a missing dir is fine", () => {
		const dir = tmp();
		fs.writeFileSync(path.join(dir, "1-2.json"), "{not json");
		fs.writeFileSync(path.join(dir, "notes.txt"), "keep");
		assert.deepEqual(sweepOrphanAcpProcesses({ dir }), { killed: [], cleared: 1 });
		assert.ok(fs.existsSync(path.join(dir, "notes.txt")));
		assert.deepEqual(sweepOrphanAcpProcesses({ dir: path.join(dir, "missing") }), { killed: [], cleared: 0 });
	});

	test("unregister removes the record", () => {
		const dir = tmp();
		const unregister = registerAcpProcess(4242, ["agy"], dir, 1);
		assert.equal(fs.readdirSync(dir).length, 1);
		unregister();
		assert.deepEqual(fs.readdirSync(dir), []);
	});
});

/** Run a throwaway host that starts a connection to a server that IGNORES
 *  stdin EOF and SIGTERM, prints the server pid, then ends the way the test
 *  asks. Returns the server pid and the host exit info. */
async function runHost(
	ending: "exit" | "sigterm" | "sigkill" | "sigint",
	withCommand = false,
): Promise<{ serverPid: number; commandPid: number; hostExit: Promise<void>; pidDir: string; homeDir: string }> {
	const dir = tmp();
	const commandFile = path.join(dir, "command.pid");
	const script = `
		// tsx installs its own SIGINT listener; drop it first so the shared exit handler decides.
		${ending === "sigint" ? 'process.removeAllListeners("SIGINT");' : ""}
		const { AcpConnection } = await import(${JSON.stringify(CONN)});
		const conn = new AcpConnection({
			cwd: ${JSON.stringify(dir)}, bin: process.execPath, binArgs: [${JSON.stringify(FAKE)}],
			extraEnv: ${withCommand ? `{ STAB_CHILD_FILE: ${JSON.stringify(commandFile)} }` : `{ STAB_IGNORE_EOF: "1" }`},
			log: () => {}, onUpdate: () => {}, onExit: () => {},
		});
		await conn.start();
		console.log("SERVER " + conn.pid);
		// "sigterm": the host handles the signal itself and exits, like pi's own
		// shutdown handler does; the exit hook must still take the server down.
		${ending === "sigterm" ? 'process.on("SIGTERM", () => process.exit(0));' : ""}
		${ending === "exit" ? "process.exit(0);" : "setInterval(() => {}, 1000);"}
	`;
	const host = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
		cwd: ROOT,
		stdio: ["ignore", "pipe", "inherit"],
		env: { ...process.env, PI_CODING_AGENT_DIR: path.join(dir, "agent") },
	});
	cleanup.push(() => host.kill("SIGKILL"));
	let out = "";
	const serverPid = await new Promise<number>((resolve, reject) => {
		host.stdout!.on("data", (d) => {
			out += String(d);
			const m = /SERVER (\d+)/.exec(out);
			if (m) resolve(Number(m[1]));
		});
		host.on("exit", () => reject(new Error("host exited before the server started: " + out)));
	}).catch((e) => {
		throw e;
	});
	cleanup.push(() => {
		try {
			process.kill(-serverPid, "SIGKILL");
		} catch {
			/* gone */
		}
	});
	const hostExit = new Promise<void>((resolve) => host.once("exit", () => resolve()));
	if (ending === "sigterm") host.kill("SIGTERM");
	if (ending === "sigint") host.kill("SIGINT");
	if (ending === "sigkill") host.kill("SIGKILL");
	const commandPid = withCommand ? Number(fs.readFileSync(commandFile, "utf8")) : 0;
	if (commandPid) {
		cleanup.push(() => {
			try {
				process.kill(-commandPid, "SIGKILL");
			} catch {
				/* gone */
			}
		});
	}
	return {
		serverPid,
		commandPid,
		hostExit,
		pidDir: path.join(dir, "agent", "pi-agy-acp", "acp-pids"),
		homeDir: path.join(dir, "agent", "pi-agy-acp", "acp-homes"),
	};
}

describe("exit hook (the server never outlives a pi that ends on its own terms)", () => {
	test("normal process exit stops the server and removes its pid record", async () => {
		const { serverPid, hostExit, pidDir } = await runHost("exit", true);
		await hostExit;
		await until(() => !alive(serverPid), 3000);
		assert.deepEqual(fs.readdirSync(pidDir), [], "the pid record goes with the server");
	}, 30_000);

	test("a server that ignores SIGTERM keeps its pid record for the next start's sweep", async () => {
		const { serverPid, hostExit, pidDir } = await runHost("exit"); // ignores EOF and SIGTERM
		await hostExit;
		assert.equal(alive(serverPid), true, "no SIGKILL: agy is never given a stranded command");
		assert.equal(fs.readdirSync(pidDir).length, 1, "the record stays so the sweep can find it");
	}, 30_000);

	// G1: agy runs native commands in their OWN process group. SIGKILLing agy's
	// group cannot stop them, so the command is orphaned (ppid 1). The hook must
	// ask agy to stop (SIGTERM) and let it reap its own children.
	for (const ending of ["exit", "sigint"] as const) {
		test(`${ending}: agy stops its native command, nothing is orphaned and the files go`, async () => {
			const { serverPid, commandPid, hostExit, pidDir, homeDir } = await runHost(ending, true);
			assert.equal(alive(commandPid), true, "the native command runs");
			await hostExit;
			await until(() => !alive(serverPid) && !alive(commandPid), 4000);
			assert.deepEqual(fs.existsSync(pidDir) ? fs.readdirSync(pidDir) : [], [], "pid record removed once agy is gone");
			assert.deepEqual(fs.existsSync(homeDir) ? fs.readdirSync(homeDir) : [], [], "staged home removed");
		}, 30_000);
	}

	test("SIGTERM handled by the host (pi shutdown path) takes the server's process group down", async () => {
		const { serverPid, hostExit } = await runHost("sigterm", true);
		await hostExit;
		await until(() => !alive(serverPid), 3000);
	}, 30_000);

	test("a SIGKILLed host cannot run the hook: the server is left for the startup sweep", async () => {
		const { serverPid, hostExit } = await runHost("sigkill");
		await hostExit;
		// This stand-in ignores stdin EOF (real agy does not), so it survives.
		// The registry sweep above is what kills such a server on the next start.
		assert.equal(alive(serverPid), true);
	}, 30_000);
});

describe("serverGone (exit hook liveness check)", () => {
	const self = process.pid; // alive: kill(pid, 0) succeeds
	test("a ps that could not run (error, timeout, null status) means still there", () => {
		assert.equal(serverGone(self, () => ({ status: null, error: new Error("spawnSync ps ENOENT") })), false);
		assert.equal(serverGone(self, () => ({ status: null, stdout: "" })), false, "timeout kill: null status");
	});
	test("a ps that ran: empty or non-zero is gone, a zombie is gone, a live state is not", () => {
		assert.equal(serverGone(self, () => ({ status: 1, stdout: "" })), true);
		assert.equal(serverGone(self, () => ({ status: 0, stdout: "  Z+ \n" })), true);
		assert.equal(serverGone(self, () => ({ status: 0, stdout: "S\n" })), false);
	});
	test("a pid that no longer exists is gone without asking ps", () => {
		let asked = false;
		assert.equal(serverGone(2 ** 22 + 12345, () => ((asked = true), { status: 0, stdout: "S" })), true);
		assert.equal(asked, false);
	});
});
