// One run of herdr-ctl in a world of its own: a private temp folder, a fake app, and everything that came of each step.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, lstatSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '../fake-herdr-app.mjs';

const at = (p) => fileURLToPath(new URL(p, import.meta.url));
export const JS_FILE = at('../../herdr-ctl.mjs');
export const NATIVE_FILE = process.env.HERDR_CTL_NATIVE || at('../../blood/dist/herdr-ctl');

/** How each version is started, and which way it reaches the app. */
export const ENGINES = {
  js: { argv: [process.execPath, JS_FILE], env: {} },
  'blood over the socket': { argv: [NATIVE_FILE], env: {}, socket: true },
  'blood over the command': { argv: [NATIVE_FILE], env: { HERDR_APP_BIN: 'herdr-app' } },
};

const LAYOUT = { id: 'root', type: 'row', divider: { width: 1 }, children: [{ id: 'sidebar', size: { px: 256 }, min: 200, max: 480 }, { id: 'work' }, { id: 'panel', size: { px: 540 }, min: 360, max: 1300 }] };

export async function openWorld(state = {}, { socket = true, files = {} } = {}) {
  // A short path of one length: a socket's name is limited, and a long message is cut at 120 characters.
  const dir = realpathSync(mkdtempSync('/tmp/hctl-')), put = (name, v) => { const to = join(dir, name); mkdirSync(dirname(to), { recursive: true });
    // Renamed into place: bin/herdr-app is a link to the fake itself, and must never be written through.
    writeFileSync(`${to}.new`, typeof v === 'string' ? v : JSON.stringify(v)); renameSync(`${to}.new`, to); };
  const read = () => JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
  put('state.json', { mount: 'aaaaaa', born: '1', label: 'Leads only', on: false, ...state });
  put('layouts/demo.json', LAYOUT); put('window.json', { bounds: [80, 70, 1440, 960] });
  for (const [name, v] of Object.entries(files)) put(name, v);
  mkdirSync(join(dir, 'bin')); mkdirSync(join(dir, 'home/.config'), { recursive: true }); 
  // Only when asked: it makes this the live profile, which refuses every shot.
  if (state.homeIsLive) symlinkSync(dir, join(dir, 'home/.config/herdr-app')); mkdirSync(join(dir, 'tmp'));
  chmodSync(at('../fake-herdr-app.mjs'), 0o755);
  symlinkSync(at('../fake-herdr-app.mjs'), join(dir, 'bin/herdr-app'));
  // Also a link: macOS checks each newly written program before its first run, which can take seconds and hold up others.
  if (state.herdr) symlinkSync(at('../fake-herdr-app.mjs'), join(dir, 'bin/herdr'));
  const server = socket && !state.closed ? await serve(dir) : null;
  const env = { PATH: [join(dir, 'bin'), dirname(process.execPath), '/usr/bin', '/bin'].join(':'), HOME: join(dir, 'home'), TMPDIR: join(dir, 'tmp'), FAKE: dir, HERDR_APP_HOME: dir, HC_TERMINAL_ID: 't1', HC_SESSION: 'x' };
  // The fake's first run in a new world can take seconds on macOS, longer than a snap waits. Later ones don't.
  spawnSync('herdr-app', ['warm'], { env });
  const priv = () => { const n = readdirSync(join(dir, 'tmp')).find((x) => x.startsWith('herdr-ctl-')); return n && join(dir, 'tmp', n); };

  /** Starts a step. `child` can be sent a signal; `done` resolves to its output. */
  function start(engine, { argv, stdin = '', env: more = {} }) {
    const [program, ...first] = engine.argv, all = { ...env, ...engine.env, ...more };
    for (const k of Object.keys(all)) if (all[k] === null) delete all[k];
    const child = spawn(program, [...first, ...argv], { env: all, cwd: dir });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr += d; });
    child.stdin.on('error', () => {}); child.stdin.end(stdin);
    return { child, done: new Promise((r) => child.on('close', (code, signal) => r({ stdout, stderr, exit: code ?? signal }))) };
  }
  const lines = (name) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean) : [];

  async function run(engine, step) {
    if (step.world) put('state.json', { ...read(), ...step.world });
    for (const [name, v] of Object.entries(step.files ?? {})) put(name, v);
    if (step.ageMs && priv()) for (const n of readdirSync(priv())) { const t = (Date.now() - step.ageMs) / 1000; age(join(priv(), n), step.ageMs); utimesSync(join(priv(), n), t, t); }
    const seen = lines('requests').length, acts = lines('acts').join('').length;
    const out = await start(engine, step).done;
    return { ...out, requests: lines('requests').slice(seen).map((l) => JSON.parse(l)), acts: lines('acts').join('').length - acts, refs: refs(), files: tree() };
  }
  // An hour that passes is also in the file: `used` says when each ref was last printed.
  function age(path, ms) {
    if (!/refs-.*\.json$/.test(path)) return;
    const s = JSON.parse(readFileSync(path, 'utf8'));
    for (const r of Object.values(s.refs)) r.used -= ms;
    writeFileSync(path, JSON.stringify(s));
  }
  const refs = () => { const n = priv() && readdirSync(priv()).find((x) => /^refs-.*\.json$/.test(x)); try { return n ? JSON.parse(readFileSync(join(priv(), n), 'utf8')) : null; } catch { return null; } };
  /** Every private file with its mode, its random name taken out. */
  function tree() {
    const out = [], walk = (p, name) => { const st = lstatSync(p); out.push(`${name} ${(st.mode & 0o777).toString(8)}`); if (st.isDirectory()) for (const n of readdirSync(p).sort()) walk(join(p, n), `${name}/${n.replace(/^([as]|refs)-[0-9a-f]+/, '$1-#').replace(/^last-[0-9a-f]+/, 'last-#')}`); };
    for (const n of readdirSync(join(dir, 'tmp')).sort()) walk(join(dir, 'tmp', n), n.replace(/\d+$/, 'uid'));
    return out.sort();
  }
  return { dir, put, read, run, start, refs, tree, priv, requests: () => lines('requests').map((l) => JSON.parse(l)), acts: () => lines('acts').join('').length, close: () => { server?.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/** Takes out only what can't be the same twice: the folder, random names, the clock. */
export function normal(dir, seen, { loose = false } = {}) {
  const text = (s) => s.replaceAll(dir, '<dir>').replace(/herdr-(ctl|shots)-\d+/g, 'herdr-$1-uid').replace(/"ms":\d+/g, '"ms":0');
  const ask = (q) => typeof q === 'string' ? q : JSON.stringify({ ...q, dir: q.dir.replaceAll(dir, '<dir>').replace(/herdr-ctl-\d+/, 'herdr-ctl-uid').replace(/\/([as])-[0-9a-f]+$/, '/$1-#'), ...(q.exp ? { exp: 0 } : {}) });
  // What is asked at the same time comes in any order. An act parts what was asked before it from what came after.
  const phases = [[]];
  for (const q of seen.requests.map(ask)) { if (q.includes('"op":"act"') || q === 'shot') phases.push([q], []); else phases.at(-1).push(q); }
  return {
    stdout: text(seen.stdout), stderr: text(seen.stderr), exit: seen.exit, acts: seen.acts,
    requests: phases.map((p) => loose ? [...new Set(p)].sort() : p.sort()),
    refs: seen.refs && { next: seen.refs.next, refs: Object.entries(seen.refs.refs).map(([ref, { used, ...r }]) => ({ ref, keys: Object.keys({ ...r, used }).join(), ...r })).sort((a, b) => Number(a.ref.slice(2)) - Number(b.ref.slice(2))) },
    files: seen.files,
  };
}
