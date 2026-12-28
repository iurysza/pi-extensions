// The native herdr-ctl against what the frozen JavaScript did, over both transports. Build it first: scripts/build-herdr-ctl.sh
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { CASES, SHOTS } from './cases.mjs';
import { FROZEN, GOLDEN, play } from './record.mjs';
import { ENGINES, NATIVE_FILE, normal, openWorld } from './world.mjs';

const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')), mac = process.platform === 'darwin';
const skip = existsSync(NATIVE_FILE) ? false : 'no native herdr-ctl here: run scripts/build-herdr-ctl.sh';
const { js } = ENGINES, socket = ENGINES['blood over the socket'], command = ENGINES['blood over the command'];
const NATIVE = [['socket', socket], ['command', command]];
const json = (r) => JSON.parse(r.stdout);
async function world(t, ...a) { const w = await openWorld(...a); t.after(w.close); return w; }
/** One test for each transport. */
const both = (name, fn) => { for (const [way, engine] of NATIVE) test(`${name} (${way})`, { skip }, (t) => fn(t, engine)); };

test('the goldens are of the frozen version', () => assert.deepEqual(golden.source, FROZEN));

test('the runner sees one changed byte, exit code or request', async () => {
  const c = CASES.find((x) => x.name === 'act: toggle, on, off and already so'), [first] = await play({ ...c, steps: c.steps.slice(0, 1) }, js);
  const want = golden.cases[c.name][0];
  assert.deepEqual(first, want);
  for (const change of [{ stdout: first.stdout.replace('Leads', 'leads') }, { exit: 1 }, { requests: [first.requests[0].slice(1)] }]) assert.notDeepEqual({ ...first, ...change }, want);
});

for (const [way, engine] of NATIVE) {
  describe(`as the reference, over the ${way}`, { skip, concurrency: 4 }, () => {
    for (const c of [...CASES, ...SHOTS]) test(c.name, { skip: SHOTS.includes(c) && !mac && 'shots are for macOS' }, async () => {
      const seen = await play(c, engine);
      seen.forEach((s, i) => assert.deepEqual(s, golden.cases[c.name][i], `step ${i}: ${JSON.stringify(c.steps[i].argv)}`));
    });
  });
}

for (const file of ['herdr-ctl.test.mjs', 'shot.test.mjs']) test(`${file} passes with the native program`, { skip: skip || (file.startsWith('shot') && !mac && 'shots are for macOS') }, () => {
  const env = { ...process.env, HERDR_CTL_TEST_BIN: NATIVE_FILE };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--test', fileURLToPath(new URL(`../${file}`, import.meta.url))], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout);
});

// ---- Declared differences ----

const HOUR = 3600_000, leads = (label) => ({ label });

both('D1: an old ref never comes to mean another control', async (t, engine) => {
  const w = await world(t, leads('First control'));
  assert.equal(json(await w.run(engine, { argv: ['snap', '--json'] })).value.elements[0].ref, '@e1');
  const next = await w.run(engine, { argv: ['snap', '--json'], ageMs: HOUR + 60_000, world: leads('Different control') });
  assert.equal(json(next).value.elements[0].ref, '@e2');
  const old = await w.run(engine, { argv: ['act', '@e1', '--json'] });
  assert.equal(json(old).error.code, 'stale_ref');
  assert.equal(w.acts(), 0);
  assert.deepEqual(Object.keys(w.refs().refs), ['@e2'], 'the old entry is gone, its number is not');
});

test('D1: the reference does this, which is why the port must not', async (t) => {
  const w = await world(t, leads('First control'));
  await w.run(js, { argv: ['snap'] });
  await w.run(js, { argv: ['snap'], ageMs: HOUR + 60_000, world: leads('Different control') });
  assert.equal(json(await w.run(js, { argv: ['act', '@e1', '--json'] })).value.label, 'Different control');
});

both('D1: an hour with no snapshot in between leaves the ref stale, and one in use stays', async (t, engine) => {
  const w = await world(t);
  await w.run(engine, { argv: ['snap'] });
  await w.run(engine, { argv: ['do', 'status'], ageMs: HOUR - 60_000 });
  assert.equal(json(await w.run(engine, { argv: ['snap', '--json'] })).value.elements[0].ref, '@e1');
  assert.equal(json(await w.run(engine, { argv: ['act', '@e1', '--json'], ageMs: HOUR + 60_000 })).error.code, 'stale_ref');
  assert.equal(w.acts(), 0);
});

both('D1: refs that cannot be read start above any number given before', async (t, engine) => {
  const w = await world(t);
  await w.run(engine, { argv: ['snap'] });
  const file = join(w.priv(), readdirSync(w.priv()).find((n) => n.startsWith('refs-')));
  for (const bad of ['{"next":2,"re', '', '{}', '{"next":"2","refs":{}}', '[]']) {
    writeFileSync(file, bad);
    assert.equal(json(await w.run(engine, { argv: ['act', '@e1', '--json'] })).error.code, 'stale_ref');
    const n = Number(json(await w.run(engine, { argv: ['snap', '--json'] })).value.elements[0].ref.slice(2));
    assert.ok(Math.abs(n - Date.now() / 1000) < 60, `${bad}: @e${n}`);
  }
});

both('D2: help and version', async (t, engine) => {
  const w = await world(t), help = (await w.run(js, { argv: ['help'] })).stdout;
  for (const argv of [['--help'], ['-h'], ['snap', '--help'], ['shot', '--help'], ['--help', '--json']]) assert.deepEqual([(await w.run(engine, { argv })).stdout, (await w.run(engine, { argv })).exit], [help, 0]);
  assert.match((await w.run(engine, { argv: ['--version'] })).stdout, /^herdr-ctl \d+\.\d+\.\d+ \(blood, contract 1\)\n$/);
  const v = json(await w.run(engine, { argv: ['--version', '--json'] }));
  assert.deepEqual([v.version, v.ok, v.value.engine, v.value.contract], [1, true, 'blood', 1]);
  // In a batch it would hide that the rest of the line was not done.
  assert.equal((await w.run(engine, { argv: ['batch'], stdin: 'act @e1 --help' })).exit, 2);
  assert.deepEqual(w.requests(), []);
});

both('D3: not told what covers the window is not "nothing"', async (t, engine) => {
  const w = await world(t);
  await w.run(engine, { argv: ['snap'] });
  for (const status of ['{"space":"sp1"}', 'null', '{"overlays":null}']) {
    const r = json(await w.run(engine, { argv: ['act', '@e1', '--json'], world: { raw: { status } } }));
    assert.equal(r.error.code, 'unsupported', status);
  }
  assert.equal(w.acts(), 0);
});

both('D4: a malformed answer is said to be one', async (t, engine) => {
  const bad = [{ elements: 1 }, { elements: [{ key: 1, rev: 'x', value: null }] }, { elements: [{ key: 'k', rev: 'x', value: {} }] }, { mount: 7, elements: [] }, { born: 1, elements: [] }];
  for (const body of bad) {
    const said = JSON.stringify({ v: 1, mount: 'zzzzzz', born: '1', ...body });
    const w = await world(t, { needs: ['t3-chrome'], mods: { 't3-chrome': JSON.stringify({ ...JSON.parse(said), mod: 't3-chrome' }) } });
    assert.deepEqual(json(await w.run(engine, { argv: ['snap', '--json'] })).value.partial, ['t3-chrome gave a malformed answer'], said);
    const main = await world(t, { mods: { 't3-inbox': JSON.stringify({ ...JSON.parse(said), mod: 't3-inbox' }) } });
    const r = json(await main.run(engine, { argv: ['snap', '--json'] }));
    assert.deepEqual([r.error.code, r.error.message], ['unsupported', 't3-inbox gave a malformed answer']);
  }
});

both('D5: bad quoting in a batch is wrong usage', async (t, engine) => {
  const w = await world(t), r = await w.run(engine, { argv: ['batch', '--json'], stdin: 'fill @e1 "\\x"\nsnap' });
  assert.deepEqual([r.exit, json(r).error.code, json(r).error.message, json(r).value.results.length], [2, 'invalid_request', 'a quoted word is not valid JSON', 1]);
});

const until = async (ok, what) => { for (let i = 0; !(await ok()); i++) { if (i > 3000) throw new Error(`never: ${what}`); await new Promise((r) => setTimeout(r, 10)); } };
both('D6: a stopped act is withdrawn, or said to be unsure', async (t, engine) => {
  for (const [signal, exit] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]) for (const [state, words] of [[{ silent: true }, /will not happen/], [{ act: 'claim-only' }, /may have happened/]]) {
    const w = await world(t);
    await until(async () => (await w.run(engine, { argv: ['snap'] })).exit === 0, 'a first snap');
    w.put('state.json', { ...w.read(), ...state });
    const run = w.start(engine, { argv: ['act', '@e1', '--json', '--timeout-ms', '20000'] });
    await until(() => w.requests().some((q) => q.op === 'act'), 'the act was sent');
    if (state.act) await until(() => w.tree().some((x) => x.includes('/claim')), 'the mod claimed it');
    run.child.kill(signal);
    const r = await run.done;
    assert.deepEqual([r.exit, json(r).error.code], [exit, 'outcome_unknown']);
    assert.match(json(r).error.message, words);
    assert.ok(!w.tree().some((x) => x.includes('.lock')));
  }
});

both('a stopped snap leaves nothing behind', async (t, engine) => {
  const w = await world(t, { silent: true }), run = w.start(engine, { argv: ['snap', '--timeout-ms', '20000'] });
  await until(() => w.requests().some((q) => q.op === 'snap'), 'the snap was sent');
  run.child.kill('SIGTERM');
  assert.deepEqual(await run.done, { stdout: '', stderr: '', exit: 143 });
  assert.ok(!w.tree().some((x) => x.includes('/s-#')));
});

test('batch with an open stdin ends on a signal', { skip }, async (t) => {
  const w = await world(t);
  const p = spawn(NATIVE_FILE, ['batch'], { env: { TMPDIR: join(w.dir, 'tmp'), HOME: w.dir }, stdio: ['pipe', 'pipe', 'pipe'] });
  const ended = new Promise((r) => p.on('close', (code, signal) => r(signal ?? code)));
  await new Promise((r) => setTimeout(r, 150));
  p.kill('SIGINT');
  assert.equal(await Promise.race([ended, new Promise((r) => setTimeout(() => r('still there'), 2000).unref())]), 'SIGINT');
});

both("D7: a stuck app can't hold an act past its own time", async (t, engine) => {
  const w = await world(t);
  await w.run(engine, { argv: ['snap'] });
  const start = performance.now(), r = await w.run(engine, { argv: ['act', '@e1', '--timeout-ms', '300', '--json'], world: { raw: { do: null } } });
  assert.match(json(r).error.message, /will not happen/);
  assert.ok(performance.now() - start < 2500);
});

test('D8: here goes the same way as everything else', { skip }, async (t) => {
  const w = await world(t);
  w.put('bin/herdr-app', '#!/bin/sh\necho wrong; exit 1\n'); chmodSync(join(w.dir, 'bin/herdr-app'), 0o755);
  const over = await w.run(socket, { argv: ['here', '--json'], world: {} });
  assert.equal(json(over).value.pane, 'p1', 'over the socket, whatever the command does');
});

both('D9: half a character becomes U+FFFD', async (t, engine) => {
  const el = (s) => `{"v":1,"mod":"t3-inbox","mount":"aaaaaa","born":"1","elements":[{"key":"k","role":"row","label":"${s}","value":null,"rev":"k"}]}`;
  const w = await world(t, { mods: { 't3-inbox': el('a\\ud83db') } });
  assert.equal(json(await w.run(engine, { argv: ['snap', '--json'] })).value.elements[0].label, 'a\ufffdb');
});

both('D10: with no window, status is the one that is named', async (t, engine) => {
  const w = await world(t, { closed: true });
  for (const argv of [['snap', '--timeout-ms', '100'], ['snap', 'pilot']]) assert.match((await w.run(engine, { argv })).stdout, /^error unsupported: herdr-app status failed: herdr-app: no Herdr window at .*herdr-app\.sock: No such file or directory \(os error 2\)\n/);
});

both('a failed status ends a snap at once, in the same words, though a read beside it may be cut short', async (t, engine) => {
  const w = await world(t, { raw: { status: '{"error":"nope"}' } }), argv = ['snap', '--json'];
  const was = await w.run(js, { argv }), r = await w.run(engine, { argv });
  assert.deepEqual([r.stdout, r.exit, r.acts], [was.stdout, was.exit, 0]);
  for (const q of r.requests) assert.ok(q === 'status' || q === 'ls' || q.op === 'snap');
});

test('a layout file with absurd sizes is refused, not a crash', { skip: skip || (!mac && 'shots are for macOS') }, async (t) => {
  const w = await world(t, { status: { zoom: 1e300, tab: 't', layout: 'demo', agent: 't1', floats: {} }, window: {} });
  for (const px of [1e308, -1e308, 540]) {
    w.put('layouts/demo.json', { type: 'row', divider: { width: 1e300 }, children: [{ id: 'work' }, { id: 'panel', size: { px }, min: 0 }] });
    assert.equal(json(await w.run(socket, { argv: ['shot', 'panel', '--json'] })).error.code, 'view_unavailable');
  }
});

test('D11: a read whose reply changed shape is asked once more through the command, and an act is never sent twice', { skip }, async (t) => {
  const good = { status: '{"space":"sp1","overlays":[]}', ls: '{"spaces":[]}' };
  const w = await world(t, { cli: good }), asked = (r) => r.requests.map((q) => q.op ?? q);
  await w.run(socket, { argv: ['snap'] });
  for (const raw of [{ status: '{"overlay_list":[]}' }, { status: 'raw:' }, { status: 'raw:not json\n' }]) {
    const r = await w.run(socket, { argv: ['do', 'status', '--json'], world: { raw } });
    assert.deepEqual([asked(r), json(r).value], [['status', 'cli status'], { space: 'sp1', overlays: [] }]);
  }
  const act = await w.run(socket, { argv: ['batch'], stdin: 'act @e1 on' });
  assert.deepEqual([asked(act), act.acts, act.exit], [['status', 'cli status', 'act'], 1, 0]);
  const bad = await w.run(socket, { argv: ['do', 'ls', '--json'], world: { raw: { ls: '{"error":"no"}' } } });
  assert.deepEqual([asked(bad), json(bad).ok], [['ls'], false], 'an error is an answer');
});

test('a home folder too long for a socket goes through the command', { skip }, async (t) => {
  const w = await world(t), long = join(w.dir, 'x'.repeat(120));
  symlinkSync(w.dir, long);
  assert.equal(json(await w.run(socket, { argv: ['do', 'status', '--json'], env: { HERDR_APP_HOME: long } })).value.space, 'sp1');
});

// ---- Both versions at once ----

for (const [first, second, name] of [[js, socket, 'JavaScript, then native'], [socket, js, 'native, then JavaScript']]) test(`one set of refs: ${name}`, { skip }, async (t) => {
  const w = await world(t);
  const { ref } = json(await w.run(first, { argv: ['snap', '--json'] })).value.elements[0];
  const done = json(await w.run(second, { argv: ['act', ref, '--json'] }));
  assert.deepEqual([done.ok, done.value.ref, done.value.now.elements[0].ref], [true, '@e2', '@e2']);
  assert.equal(json(await w.run(first, { argv: ['snap', '--json'] })).value.elements[0].ref, '@e2');
  assert.equal(w.acts(), 1);
});

test('one request sent by both versions is done once', { skip }, async (t) => {
  const w = await world(t);
  await w.run(js, { argv: ['snap'] });
  const all = await Promise.all([js, socket, js, socket].map((e) => w.start(e, { argv: ['act', '@e1', '--request', 'r', '--json'] }).done));
  assert.deepEqual(all.map((r) => json(r).ok), [true, true, true, true], JSON.stringify(all));
  assert.equal(w.acts(), 1);
});

test('refs given out by both at the same time are never shared', { skip }, async (t) => {
  const elements = (n) => Array.from({ length: 20 }, (_, i) => ({ key: `${n}-${i}`, role: 'row', label: `${n}-${i}`, value: null, rev: `${n}-${i}` }));
  const w = await world(t, { mods: { 't3-inbox': { mount: 'aaaaaa', elements: elements('a') }, chats: { mount: 'cccccc', elements: elements('b') }, 't3-project': { mount: 'pppppp', elements: elements('c') } } });
  const all = await Promise.all(['inbox', 'chats', 'project', 'inbox', 'chats', 'project'].map((s, i) => w.start(i % 2 ? js : socket, { argv: ['snap', s, '--json'] }).done));
  const names = new Map();
  for (const r of all) for (const e of json(r).value.elements) { assert.ok(!names.has(e.ref) || names.get(e.ref) === e.label, e.ref); names.set(e.ref, e.label); }
  assert.deepEqual([names.size, w.refs().next], [60, 61]);
});

// ---- What must never happen ----

both('nothing but reads and a mod\'s own ui command is ever asked', async (t, engine) => {
  const w = await world(t, { field: '' });
  for (const argv of [['snap'], ['actions'], ['act', '@e1'], ['fill', '@e2', 'x'], ['open', 'x'], ['snap', 'panel'], ['do', 'ls'], ['here'], ['do', 'tab.new'], ['do', 'pane.focus']]) await w.run(engine, { argv, world: { front: 'any-mod' } });
  for (const q of w.requests()) assert.ok(['status', 'ls'].includes(q) || (['snap', 'act'].includes(q.op) && /^(t3-|chats|any-mod)/.test(q.do)), JSON.stringify(q));
});

test('a private folder that is not ours alone is refused or closed', { skip }, async (t) => {
  const w = await world(t), uid = process.getuid();
  symlinkSync(w.dir, join(w.dir, 'tmp', `herdr-ctl-${uid}`));
  assert.match((await w.run(socket, { argv: ['snap'] })).stdout, /is not a private folder of this user/);
  const open = await world(t), dir = join(open.dir, 'tmp', `herdr-ctl-${uid}`);
  mkdirSync(dir); chmodSync(dir, 0o755);
  await open.run(socket, { argv: ['snap'] });
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

const DEMO = { status: { zoom: 1, tab: 't', layout: 'demo', agent: 't1', floats: {} }, window: {} };
describe('shots', { skip: skip || (!mac && 'shots are for macOS') }, () => {
  const raws = (w) => w.tree().filter((x) => x.includes('/raw-'));

  // HERDR_APP_BIN is the fake, so a broken guard still would not touch the real window.
  test("the account's own profile is refused whatever HOME says, and nothing is asked", async (t) => {
    const w = await world(t, DEMO), live = join(userInfo().homedir, '.config/herdr-app'), link = join(w.dir, 'innocent');
    symlinkSync(live, link);
    for (const home of [live, link, `${live}/`, `${live}/../herdr-app`]) {
      const r = await w.run(command, { argv: ['shot', 'panel', '--json'], env: { HERDR_APP_HOME: home } });
      assert.match(json(r).error.message, /live Herdr window/, home);
    }
    assert.deepEqual(w.requests(), []);
  });

  both('a signal leaves no raw window', async (t, engine) => {
    const w = await world(t, { ...DEMO, shotHangs: true });
    const run = w.start(engine, { argv: ['shot', 'panel', '--json'] });
    await until(() => raws(w).some((x) => x.includes('window.png')), 'the window was written');
    assert.ok(raws(w).length > 0);
    run.child.kill('SIGTERM');
    assert.deepEqual([(await run.done).exit, raws(w)], [143, []]);
  });

  both('--bridge compares with the hash it is given, never with the last shot', async (t, engine) => {
    const w = await world(t, DEMO), shot = async (...a) => json(await w.run(engine, { argv: ['shot', 'panel', '--json', ...a] })).value;
    const first = await shot('--bridge', 'none');
    assert.match(first.hash, /^[0-9a-f]{24}$/);
    assert.equal((await shot('--bridge', 'none')).unchanged, false);
    assert.deepEqual([(await shot('--bridge', first.hash)).unchanged, (await shot('--bridge', 'other')).unchanged], [true, false]);
    const side = json(await w.run(engine, { argv: ['shot', 'sidebar', '--json', '--bridge', 'none', '--with-snap'] })).value;
    assert.match(side.snapText, /^inbox \| complete\n@e1 checkbox/);
    assert.equal((await shot()).hash, undefined);
  });

  test('a snapshot that can not be had is refused before anything is asked', async (t) => {
    const w = await world(t, DEMO), r = await w.run(socket, { argv: ['shot', 'work', '--with-snap', '--json'] }), was = await w.run(js, { argv: ['shot', 'work', '--with-snap', '--json'] });
    assert.deepEqual([r.stdout, r.exit, r.requests], [was.stdout, was.exit, []]);
  });
});
