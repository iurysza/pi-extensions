// Drives real interactive Pi processes in a throwaway HOME with a local fake model.
// Nothing is inherited from the caller: no credentials, no hc, no user sessions.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "../..");
const cli = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "cli.js");
const python = spawnSync("python3", ["-c", "import pty"]).status === 0;
const options = { skip: python ? false : "python3 is needed for a pseudo-terminal", timeout: 90_000 };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, ms = 20_000) {
	const end = Date.now() + ms;
	for (;;) {
		const value = await check();
		if (value) return value;
		if (Date.now() > end) throw new Error(`timed out: ${what}`);
		await sleep(25);
	}
}

let model, port;
const requests = [];
const releases = [];
const running = new Set();
const textOf = (message) => typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part.text ?? "").join("");
before(async () => {
	model = createServer(async (req, res) => {
		let body = "";
		for await (const chunk of req) body += chunk;
		const { messages } = JSON.parse(body);
		const last = textOf(messages.at(-1));
		const entry = { last, users: messages.filter((m) => m.role === "user").map(textOf), done: false, aborted: false };
		requests.push(entry);
		res.on("close", () => { entry.aborted = !entry.done; });
		if (last.includes("FAIL")) { entry.done = true; res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"lab failure"}}'); return; }
		res.writeHead(200, { "content-type": "text/event-stream" });
		const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "lab", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
		send({ role: "assistant", content: "ok" });
		if (last.includes("SLOW")) await new Promise((release) => releases.push(release));
		const gate = messages.at(-1).role === "user" && last.includes("GATE");
		if (gate) send({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "gate", arguments: "{}" } }] });
		send({}, gate ? "tool_calls" : "stop");
		entry.done = true;
		res.end("data: [DONE]\n\n");
	});
	await new Promise((done) => model.listen(0, "127.0.0.1", done));
	port = model.address().port;
});
after(() => {
	for (const lab of running) lab.close();
	model?.closeAllConnections();
	model?.close();
});

class Lab {
	constructor() {
		this.root = realpathSync(mkdtempSync("/tmp/nr."));
		this.agent = join(this.root, "agent");
		this.socks = join(this.root, "s");
		this.sidecars = join(this.root, "projects", ".reminders");
		this.log = join(this.root, "log");
		for (const dir of [this.agent, this.sidecars, join(this.root, "work")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
		writeFileSync(this.log, "");
		writeFileSync(join(this.agent, "settings.json"), JSON.stringify({ retry: { enabled: false }, quietStartup: true }));
		writeFileSync(join(this.agent, "models.json"), JSON.stringify({ providers: { lab: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "none", api: "openai-completions", models: [{ id: "lab" }] } } }));
		this.session = randomUUID();
		this.children = [];
		running.add(this);
	}
	launch({ session = this.session, terminal = "t1" } = {}) {
		const args = [process.execPath, cli, "--offline", "--no-extensions", "--no-skills", "--no-context-files", "--tui-mode", "regular", "--provider", "lab", "--model", "lab", "--session-id", session,
			"-e", join(pkg, "extensions/nexus-remind/index.ts"), "-e", join(pkg, "extensions/tool-presentation/index.ts"), "-e", join(here, "fixture-extension.ts")];
		const env = { HOME: this.root, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, TERM: "xterm-256color", LANG: "en_US.UTF-8", TMPDIR: this.root, SHELL: "/bin/sh",
			PI_CODING_AGENT_DIR: this.agent, PI_OFFLINE: "1", PI_PREBUNDLE: process.env.PI_PREBUNDLE ?? "0", NEXUS_ROOT: join(this.root, "projects"), NEXUS_REMIND_SOCK_DIR: this.socks, LAB_LOG: this.log, ...(terminal ? { HC_TERMINAL_ID: terminal } : {}) };
		const child = spawn("python3", ["-c", "import pty,sys; pty.spawn(sys.argv[1:])", "/bin/sh", "-c", 'stty cols 120 rows 40; exec "$@"', "sh", ...args], { cwd: join(this.root, "work"), env, stdio: ["pipe", "pipe", "pipe"] });
		child.screen = "";
		child.stdin.on("error", () => {});
		for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { child.screen += chunk; });
		this.children.push(child);
		this.child = child;
		return child;
	}
	async start(opts) {
		const seen = this.events("start").length;
		const child = this.launch(opts);
		await until(() => this.events("start").length > seen, `Pi start\n${child.screen.slice(-2000)}`).catch((error) => { throw new Error(`${error.message}\n${child.screen.slice(-3000)}`); });
		if (opts?.terminal !== null) await until(() => existsSync(this.path()), "socket");
		await sleep(400);
	}
	events(name) { return readFileSync(this.log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((e) => e.event === name); }
	path(session = this.session) { return join(this.socks, `${session}.sock`); }
	async type(text) { for (const key of text) { this.child.stdin.write(key); await sleep(8); } }
	async submit(text) { await this.type(text); await sleep(80); this.child.stdin.write("\r"); }
	/** Submits a prompt and waits until Pi has settled and its grace period is over. */
	async turn(text) {
		const seen = this.events("settled").length;
		await this.submit(text);
		await until(() => this.events("settled").length > seen, `turn ${text}`);
		await sleep(400);
	}
	reminder(message, extra = {}) {
		const id = `rem--lab--${randomBytes(3).toString("hex")}`;
		const token = randomBytes(16).toString("hex");
		const file = join(this.sidecars, `${id}.json`);
		writeFileSync(file, JSON.stringify({ id, terminal: "t1", sessionId: this.session, token, message, ...extra }), { mode: 0o600 });
		return { file, request: { v: 1, id, occurrence: "2026-12-26T15:56:00Z", terminal: "t1", sessionId: this.session, token, scheduled: "15:56" } };
	}
	raw(data, session) {
		return new Promise((done, fail) => {
			let out = "";
			const socket = connect(this.path(session), () => socket.write(data));
			socket.on("data", (chunk) => { out += chunk; });
			socket.on("error", fail);
			socket.on("close", () => done(out && JSON.parse(out)));
		});
	}
	send(request, session) { return this.raw(`${JSON.stringify(request)}\n`, session); }
	sessionText() {
		return readdirSync(this.agent, { recursive: true }).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(this.agent, f), "utf8")).join("");
	}
	kill() { for (const { pid } of this.events("start")) { try { process.kill(pid, "SIGKILL"); } catch {} } }
	close() {
		if (!running.delete(this)) return;
		this.kill();
		for (const child of this.children) child.kill("SIGKILL");
		rmSync(this.root, { recursive: true, force: true });
	}
}
async function withLab(run) {
	const lab = new Lab();
	try { await run(lab); } finally { lab.close(); }
}
const now = { v: 1, ok: true, mode: "immediate" };
const again = { v: 1, ok: true, mode: "duplicate" };
const defer = (reason) => ({ v: 1, ok: false, code: "deferred", reason });
const seen = (text) => requests.filter((r) => r.last.includes(text));

test("delivers once to an idle Pi, as a message and never as a command", options, () => withLab(async (lab) => {
	await lab.start();
	assert.equal(statSync(lab.socks).mode & 0o777, 0o700);
	assert.equal(statSync(lab.path()).mode & 0o777, 0o600);
	const first = lab.reminder("/ask ONCE-A");
	assert.deepEqual(await lab.send(first.request), now);
	await until(() => seen("ONCE-A")[0]?.done, "model request");
	assert.equal(seen("ONCE-A")[0].last, `[clockwork-reminder id=${first.request.id} scheduled=15:56] /ask ONCE-A`);
	assert.equal(lab.events("dialog").length, 0);
	await until(() => lab.child.screen.includes("reminder · 15:56"), "tidy card");
	assert.deepEqual(await lab.send(first.request), again);
	await until(() => lab.events("settled").length === 1, "settled");
	await sleep(400);
	assert.deepEqual(await lab.send({ ...first.request, occurrence: "2026-12-26T15:57:00Z" }), now);
	await until(() => seen("ONCE-A").length === 2, "next occurrence");
	assert.ok(!lab.sessionText().includes(first.request.token) && !lab.child.screen.includes(first.request.token));
}));

test("concurrent retries of one occurrence start one run", options, () => withLab(async (lab) => {
	await lab.start();
	const { request } = lab.reminder("CONCURRENT-B");
	const replies = await Promise.all([1, 2, 3].map(() => lab.send(request)));
	assert.equal(replies.filter((r) => r.mode === "immediate").length, 1, JSON.stringify(replies));
	await sleep(500);
	assert.equal(seen("CONCURRENT-B").length, 1);
}));

test("defers while a turn runs and does not disturb it", options, () => withLab(async (lab) => {
	await lab.start();
	await lab.submit("SLOW-C");
	const turn = await until(() => seen("SLOW-C")[0], "slow turn");
	const { request } = lab.reminder("BUSY-C");
	assert.deepEqual(await lab.send(request), defer("busy"));
	releases.splice(0).forEach((release) => release());
	await until(() => lab.events("settled").length === 1, "settled");
	assert.equal(turn.aborted, false);
	await sleep(600);
	assert.equal(seen("BUSY-C").length, 0, "nothing was queued");
	assert.deepEqual(await lab.send(request), now);
}));

test("keeps an unsent draft", options, () => withLab(async (lab) => {
	await lab.start();
	await lab.type("DRAFT-D half typed");
	await sleep(200);
	const { request } = lab.reminder("REMINDER-D");
	assert.deepEqual(await lab.send(request), defer("human_draft"));
	lab.child.stdin.write("\r");
	await until(() => seen("DRAFT-D")[0], "draft sent by the person");
	assert.equal(seen("DRAFT-D")[0].last, "DRAFT-D half typed");
	assert.equal(seen("REMINDER-D").length, 0);
}));

test("defers for a blank draft and for built-in screens", options, () => withLab(async (lab) => {
	await lab.start();
	const { request } = lab.reminder("REMINDER-L");
	await lab.type("  ");
	await sleep(200);
	assert.deepEqual(await lab.send(request), defer("human_draft"));
	await lab.type("\x7f\x7f");
	await sleep(200);
	for (const screen of ["/model", "/settings"]) {
		await lab.submit(screen);
		await sleep(700);
		assert.deepEqual(await lab.send(request), defer("blocked"), screen);
		lab.child.stdin.write("\x1b");
		await sleep(700);
	}
	assert.equal(seen("REMINDER-L").length, 0);
	assert.deepEqual(await lab.send(request), now);
}));

test("typing during a delivered run stays in the editor", options, () => withLab(async (lab) => {
	await lab.start();
	const { request } = lab.reminder("SLOW-E");
	assert.deepEqual(await lab.send(request), now);
	await until(() => seen("SLOW-E")[0], "reminder run");
	await lab.type("TYPED-E");
	releases.splice(0).forEach((release) => release());
	await until(() => lab.events("settled").length === 1, "settled");
	await lab.turn(" more");
	assert.equal(seen("TYPED-E")[0].last, "TYPED-E more");
}));

test("does not answer a dialog or a tool approval", options, () => withLab(async (lab) => {
	await lab.start();
	await lab.submit("/ask");
	await until(() => lab.events("dialog").length === 1, "dialog");
	await sleep(100);
	const { request } = lab.reminder("REMINDER-F");
	assert.deepEqual(await lab.send(request), defer("blocked"));
	assert.equal(lab.events("answer").length, 0);
	lab.child.stdin.write("\r");
	await until(() => lab.events("answer").length === 1, "answer");

	await lab.submit("GATE-F");
	await until(() => lab.events("dialog").length === 2, "approval");
	assert.deepEqual(await lab.send(request), defer("busy"));
	assert.equal(lab.events("approval").length, 0);
	lab.child.stdin.write("\r");
	await until(() => lab.events("approval").length === 1, "approval answered");
	assert.equal(seen("REMINDER-F").length, 0);
}));

test("defers after a failed turn, until a turn succeeds", options, () => withLab(async (lab) => {
	await lab.start();
	await lab.turn("FAIL-G");
	const { request } = lab.reminder("REMINDER-G");
	assert.deepEqual(await lab.send(request), defer("error"));
	await lab.turn("fine");
	assert.deepEqual(await lab.send(request), now);
}));

test("a prompt submitted at the same moment never shares its run with a reminder", options, () => withLab(async (lab) => {
	await lab.start();
	const outcomes = [];
	for (let i = 0; i < 12; i++) {
		const prompt = `RACE-${i}-H`;
		const { request } = lab.reminder(`REMINDER-${i}-H`);
		await lab.type(prompt);
		await sleep(60);
		lab.child.stdin.write("\r");
		if (i % 4) await sleep((i % 4) * 4);
		const result = await lab.send(request);
		outcomes.push(result.reason ?? result.mode);
		await until(() => seen(prompt)[0]?.done, prompt);
		assert.equal(seen(prompt)[0].aborted, false);
		await until(() => lab.events("settled").length > i, "settled");
		if (!result.ok) assert.equal(seen(`REMINDER-${i}-H`).length, 0);
		await sleep(400);
	}
	assert.ok(outcomes.includes("busy") || outcomes.includes("human_draft"), outcomes.join());
}));

test("refuses unauthenticated, malformed and unsafe requests", options, () => withLab(async (lab) => {
	await lab.start();
	const { file, request } = lab.reminder("REFUSED-I");
	const code = async (change) => (await lab.send({ ...request, ...change })).code;
	assert.equal(await code({ token: "0".repeat(32) }), "rejected");
	for (const change of [{ v: 2 }, { sessionId: "" }, { token: "" }, { occurrence: "" }, { occurrence: "a b" }, { occurrence: "x".repeat(129) }, { scheduled: "25:00" }, { id: "../../x" }, { id: "rem--lab--ffffff" }]) assert.equal(await code(change), "rejected", JSON.stringify(change));
	assert.equal(await code({ sessionId: randomUUID() }), "wrong_session");
	assert.equal(await code({ terminal: "t2" }), "rejected");
	assert.equal((await lab.raw("not json\n")).code, "rejected");
	assert.equal((await lab.raw("x".repeat(5000))).code, "rejected");
	assert.equal(await lab.raw('{"v":1'), "", "a stalled request is dropped");
	chmodSync(file, 0o644);
	assert.equal(await code({}), "rejected");
	chmodSync(file, 0o600);
	renameSync(file, `${file}.real`);
	symlinkSync(`${file}.real`, file);
	assert.equal(await code({}), "rejected");
	assert.equal((await lab.send(lab.reminder("REFUSED-I", { sessionId: randomUUID() }).request)).code, "wrong_session");
	for (const extra of [{ sessionId: "" }, { terminal: "t2" }, { message: " " }]) assert.equal((await lab.send(lab.reminder("REFUSED-I", extra).request)).code, "rejected", JSON.stringify(extra));
	const good = lab.reminder("STORED-I");
	assert.deepEqual(await lab.send({ ...good.request, message: "INJECTED-I" }), now);
	await until(() => seen("STORED-I")[0], "stored text");
	assert.equal(requests.some((r) => r.users.some((u) => /INJECTED-I|REFUSED-I/.test(u))), false);
}));

test("follows /reload and /new, and a crash", options, () => withLab(async (lab) => {
	await lab.start();
	const first = lab.reminder("SESSION-J");
	assert.deepEqual(await lab.send(first.request), now);
	await until(() => lab.events("settled").length === 1, "settled");
	await sleep(400);

	await lab.submit("/reload");
	await until(() => lab.events("start").length === 2 && existsSync(lab.path()), "reload");
	await sleep(400);
	assert.deepEqual(await lab.send(first.request), again);

	lab.kill();
	lab.child.kill("SIGKILL"); // the pty wrapper does not reap Pi
	const { pid } = lab.events("start").at(-1);
	await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, "crash");
	assert.ok(existsSync(lab.path()), "the crash left a stale socket");
	await assert.rejects(lab.send(first.request), { code: "ECONNREFUSED" });
	await lab.start();
	assert.deepEqual(await lab.send(first.request), again, "the receipt survives a restart");

	await lab.submit("/new");
	const { id } = await until(() => lab.events("start")[3], "new session");
	await until(() => existsSync(lab.path(id)), "new socket");
	assert.equal(existsSync(lab.path()), false, "the old socket is gone");
	const old = lab.reminder("OLD-J");
	assert.equal((await lab.send(old.request, id)).code, "wrong_session");
	assert.equal((await lab.send({ ...old.request, sessionId: id }, id)).code, "wrong_session");
	assert.equal(seen("OLD-J").length, 0);
}));

test("a second Pi on the same session does not take the socket", options, () => withLab(async (lab) => {
	await lab.start();
	await lab.turn("hello");
	await lab.start();
	await until(() => lab.child.screen.includes("Reminders cannot reach this session"), "warning");
	const second = lab.events("start").at(-1).pid;
	process.kill(second, "SIGTERM");
	await sleep(800);
	assert.deepEqual(await lab.send(lab.reminder("FIRST-K").request), now, "the first Pi still answers");
}));

test("a lost reply never repeats a tick or drops the next one, across /reload", options, () => withLab(async (lab) => {
	await lab.start();
	const { request } = lab.reminder("TICK-M");
	// The sender goes away before it can read the reply.
	await new Promise((done) => { const socket = connect(lab.path(), () => socket.end(`${JSON.stringify(request)}\n`, () => { socket.destroy(); done(); })); });
	await until(() => lab.events("settled").length === 1, "first tick");
	await sleep(400);
	await lab.submit("/reload");
	await until(() => lab.events("start").length === 2 && existsSync(lab.path()), "reload");
	await sleep(400);
	const next = { ...request, occurrence: "2026-12-26T16:11:00Z" };
	assert.deepEqual(await lab.send(next), now, "next tick, with no retry of the first");
	await until(() => lab.events("settled").length === 2, "second tick");
	await sleep(400);
	assert.deepEqual(await lab.send(request), again);
	assert.deepEqual(await lab.send(next), again);
	assert.equal(seen("TICK-M").length, 2);
}));

// Copied from proj, which owns the contract. Only its `contract` path field is removed.
test("matches the shared v1 fixtures", options, () => withLab(async (lab) => {
	const { sidecars, requests: frames, responses, expectedFormattedPayload } = JSON.parse(readFileSync(join(here, "pi-reminder-queue-v1-fixtures.json"), "utf8"));
	lab.session = frames.oneshotValid.sessionId;
	for (const sidecar of Object.values(sidecars)) writeFileSync(join(lab.sidecars, `${sidecar.id}.json`), JSON.stringify(sidecar), { mode: 0o600 });
	await lab.start({ terminal: frames.oneshotValid.terminal });
	assert.equal((await lab.send(frames.invalidEmptySession)).code, "rejected");
	assert.deepEqual(await lab.send(frames.invalidWrongToken), responses.rejected.frame);
	assert.deepEqual(await lab.send({ ...frames.oneshotValid, sessionId: randomUUID() }), responses.wrongSession.frame);
	let settled = 0;
	for (const frame of [frames.oneshotValid, frames.routineRetrySameOccurrence, frames.afterValid]) {
		assert.deepEqual(await lab.send(frame), responses.acceptedImmediate.frame);
		await until(() => lab.events("settled").length > settled, "settled");
		settled++;
		await sleep(400);
		assert.deepEqual(await lab.send(frame), responses.acceptedDuplicate.frame);
	}
	assert.equal(requests.filter((r) => r.last === expectedFormattedPayload).length, 1);
}));

test("does nothing outside Herdr", options, () => withLab(async (lab) => {
	await lab.start({ terminal: null });
	assert.equal(existsSync(lab.socks), false);
}));
