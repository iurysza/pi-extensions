#!/usr/bin/env node
// herdr-ctl: read what Herdr's panels say they show, and flip the switches they offer, without the keyboard or the screen.
// A mod answers for itself (herdr-inbox shared/ui-surface.js) through a private folder; nothing here knows a label.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHerdrUi } from './index.mjs';

const SURFACES = { inbox: ['t3-inbox', 't3-chrome'], project: ['t3-project'], panel: ['t3-tabs'], chats: ['chats'] };
const OPENS = new Set(['project', 'chats']);
// `do` passes only what changes nothing. Everything else moves focus, types, ends something or can't be undone.
const READS = new Set(['status', 'ls', 'commands']);
const MAX_TEXT = 6000, MAX_LABEL = 120, KEEP_REFS = 500, KEEP_MS = 3600_000, GRACE_MS = 25, FRONT_MS = 400, AFTER_MS = 600;
const USAGE = `herdr-ctl here | snap [inbox|project|panel|chats|pilot] | actions [surface] | act <@ref> [on|off] | fill <@ref> <text>
          open <page> | do <status|ls|commands> | batch (one command per line on stdin)
          shot <panel|window|sidebar|work|overlay> [--out <file>] [--scale 768|1024|1280] [--quality 72] [--if-changed] [--with-snap]
flags: --json  --mount <id>  --request <id>  --timeout-ms <n>  --all (only when a list ends in "… more")`;

class Refused extends Error {
  constructor(code, message, remedy) { super(message); this.code = code; this.remedy = remedy; }
}
const refuse = (code, message, remedy) => { throw new Refused(code, message, remedy); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);

const SECRET = /\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|glpat|xox[abprs])[-_][\w-]{12,}|\bAKIA[A-Z0-9]{16}\b|\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+|\bBearer\s+\S{12,}/g;
/** A label is someone else's text: one line, bounded, no key in it, and unable to close the frame it is shown in. */
export function clean(value, max = MAX_LABEL) {
  const s = String(value ?? '').replace(SECRET, '[redacted]').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/</g, '‹').replace(/>/g, '›').replace(/\s+/g, ' ').trim();
  const chars = [...s];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : s;
}

// ---- The private folder ----

function home() {
  const dir = join(realpathSync(tmpdir()), `herdr-ctl-${process.getuid()}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid()) refuse('unsupported', `${dir} is not a private folder of this user`);
  if (st.mode & 0o077) chmodSync(dir, 0o700);
  return dir;
}
function prune(dir) {
  for (const name of readdirSync(dir)) {
    try { if (Date.now() - statSync(join(dir, name)).mtimeMs > KEEP_MS) rmSync(join(dir, name), { recursive: true, force: true }); } catch { /* another caller took it */ }
  }
}
const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
/** True when this call made the file. */
const create = (path, text) => { try { writeFileSync(path, text, { flag: 'wx', mode: 0o600 }); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; } };

// A caller's refs are its own, and a number never comes to mean something else.
const owner = (env) => hash(env.HC_TERMINAL_ID ?? '', env.HC_SESSION ?? '', env.HERDR_APP_HOME ?? '');
const refsPath = (dir, env) => join(dir, `refs-${owner(env)}.json`);
async function withRefs(dir, env, fn) {
  const path = refsPath(dir, env), lock = `${path}.lock`;
  for (let i = 0; !create(lock, ''); i++) {
    try { if (Date.now() - statSync(lock).mtimeMs > 5000) rmSync(lock, { force: true }); } catch { /* just released */ }
    if (i > 1000) refuse('pending', 'another herdr-ctl holds the refs', 'try again');
    await sleep(5);
  }
  try {
    const state = readJson(path) ?? { next: 1, refs: {} };
    const out = fn(state);
    const kept = Object.entries(state.refs).sort((a, b) => b[1].used - a[1].used).slice(0, KEEP_REFS);
    const tmp = `${path}.${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ next: state.next, refs: Object.fromEntries(kept) }), { mode: 0o600 });
    renameSync(tmp, path);
    return out;
  } finally { rmSync(lock, { force: true }); }
}
function nameRefs(state, targets) {
  const known = new Map(Object.entries(state.refs).map(([ref, x]) => [x.id, ref])), used = Date.now();
  return targets.map((t) => {
    const id = hash(t.mod, t.mount, t.born, t.key, t.rev), ref = known.get(id) ?? `@e${state.next++}`;
    known.set(id, ref);
    state.refs[ref] = { ...t, id, used };
    return ref;
  });
}

// ---- Herdr ----

const app = (env, args) => start(env.HERDR_APP_BIN || 'herdr-app', args, env);
function start(bin, args, env) {
  return new Promise((done) => {
    const p = spawn(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => p.kill('SIGKILL'), 5000);
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { clearTimeout(timer); done({ ok: false, err: e.message }); });
    p.on('close', (code) => { clearTimeout(timer); done({ ok: code === 0, out, err: err || out }); });
  });
}
async function appJson(env, args) {
  const r = await app(env, args);
  if (!r.ok) refuse('unsupported', `herdr-app ${args[0]} failed: ${clean(r.err)}`, 'check that Herdr is open: herdr-app status');
  try { return JSON.parse(r.out); } catch { return refuse('unsupported', `herdr-app ${args[0]} gave no JSON`); }
}
const send = (env, mod, req) => app(env, ['do', `${mod}.ui:${encodeURIComponent(JSON.stringify({ v: 1, ...req }))}`]);

/** What each of the surface's mods says. A hidden copy hears no command, so silence means not showing. */
async function ask(ctx, mods, timeout) {
  const id = `s-${randomBytes(8).toString('hex')}`, dir = join(ctx.dir, id);
  mkdirSync(dir, { mode: 0o700 });
  try {
    const waiting = new Set(mods), said = new Map(), end = Date.now() + timeout;
    const sent = Promise.all(mods.map(async (mod) => { if (!(await send(ctx.env, mod, { op: 'snap', dir })).ok) waiting.delete(mod); }));
    let last = 0;
    while (Date.now() < end) {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.json') || said.has(f)) continue;
        const r = readJson(join(dir, f));
        if (r?.v !== 1) continue;
        said.set(f, r); waiting.delete(r.mod); last = Date.now();
        // The first mod says who else has a part; the rest needn't be waited for.
        if (r.mod === mods[0]) for (const m of mods.slice(1)) if (!(r.needs ?? []).includes(m)) waiting.delete(m);
      }
      if (!waiting.size && Date.now() - last >= GRACE_MS) break;
      await sleep(2);
    }
    await sent;
    return [...said.values()].sort((a, b) => mods.indexOf(a.mod) - mods.indexOf(b.mod));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- Verbs ----

function here(ctx) {
  const r = createHerdrUi({ env: ctx.env }).resolveCaller();
  if (!r.ok) refuse(r.error.code, r.error.message, 'run it inside a Herdr terminal');
  return r.value;
}

/** Asked again while a mod says it is still loading, so an empty page isn't taken for the answer. */
async function settled(ctx, mods, wait = 1000) {
  const end = Date.now() + (ctx.timeout ?? 4000);
  for (;;) {
    const all = await ask(ctx, mods, Math.min(ctx.timeout ?? wait, wait));
    if (!all.some((r) => r.pending) || Date.now() + 100 >= end) return all;
    await sleep(100);
  }
}

/** Pilot's picker over the focused terminal. The popup isn't mounted while closed, so its own script answers and nothing opens. */
async function pilotSkills(ctx) {
  const [status, tree] = await Promise.all([appJson(ctx.env, ['status']), appJson(ctx.env, ['ls'])]);
  const at = (tree.spaces ?? []).flatMap((s) => (s.tabs ?? []).flatMap((t) => (t.terminals ?? []).map((x) => ({ ...x, machine: s.machine })))).find((x) => x.pane === status.focused_pane);
  if (!status.focused_pane || !at) refuse('unsupported', "no terminal has the focus, so Pilot's picker has no target");
  if (at.machine) refuse('unsupported', `${at.terminal} is on another machine, whose skills can't be read here`);
  const script = join(ctx.env.HERDR_APP_HOME || join(ctx.env.HOME || homedir(), '.config', 'herdr-app'), 'mods', 'pilot', 'session-extract.mjs');
  if (!existsSync(script)) refuse('unsupported', 'Pilot is not installed in this Herdr');
  const r = await start(process.execPath, [script, 'picker', '--terminal', at.terminal], ctx.env);
  let said; try { said = JSON.parse(r.out); } catch { /* an older Pilot prints its usage */ }
  if (!said?.ok || !Array.isArray(said.skills)) refuse('unsupported', said?.error ? `Pilot: ${clean(said.error)}` : 'this Pilot cannot list its skills', 'update Pilot');
  return {
    surface: 'pilot', space: status.space, overlays: covering(status), info: clean(`skill picker over ${at.terminal} (${said.agent}) · ${said.skills.length} skills`, 200),
    elements: said.skills.map((s) => ({ role: 'skill', label: clean(s.name), value: null, detail: clean(s.description, 240) })),
  };
}

async function snap(ctx, surface, { page = true } = {}) {
  if (surface === 'pilot') return pilotSkills(ctx);
  const mods = SURFACES[surface];
  if (!mods) refuse('unsupported', `no surface called ${clean(surface)}`, `herdr-ctl snap ${[...Object.keys(SURFACES), 'pilot'].join('|')}`);
  const [status, tree, all] = await Promise.all([appJson(ctx.env, ['status']), appJson(ctx.env, ['ls']), settled(ctx, mods)]);
  const first = all.filter((r) => r.mod === mods[0]);
  if (!first.length) refuse('unsupported', `${surface} isn't showing`, OPENS.has(surface) ? `herdr-ctl open ${surface}` : 'ask the person to show it');
  const needs = new Set(first.flatMap((r) => r.needs ?? []));
  const said = all.filter((r) => r.mod === mods[0] || needs.has(r.mod));
  // The page in front answers for itself. Not every mod does, so silence is short and no error.
  const front = page && surface === 'panel' ? first.find((r) => /^[\w-]+$/.test(r.front ?? ''))?.front : undefined;
  if (front) said.push(...await settled(ctx, [front], FRONT_MS));
  const mine = (tree.spaces ?? []).find((s) => s.tabs?.some((t) => t.terminals?.some((x) => x.terminal === ctx.env.HC_TERMINAL_ID)));
  const targets = said.flatMap((r) => r.elements.map((el) => ({ el, target: { surface, mod: r.mod, mount: r.mount, born: r.born, key: el.key, rev: el.rev } })));
  const refs = await withRefs(ctx.dir, ctx.env, (state) => nameRefs(state, targets.map((x) => x.target)));
  const errors = said.filter((r) => r.error).map((r) => `${r.mod}: ${clean(r.error)}`);
  for (const m of needs) if (!said.some((r) => r.mod === m)) errors.push(`${m} did not answer`);
  return {
    surface, space: status.space, ...(mine && mine.id !== status.space ? { callerSpace: mine.id } : {}),
    overlays: covering(status), ...(said.some((r) => r.pending) ? { pending: true } : {}),
    ...(errors.length ? { partial: errors } : {}),
    info: clean(said.map((r) => r.info).filter(Boolean).join(' · '), 200),
    elements: targets.map(({ el, target }, i) => ({
      ref: refs[i], role: clean(el.role, 20), label: clean(el.label), value: typeof el.value === 'string' ? clean(el.value) : el.value,
      ...(el.count === undefined ? {} : { count: el.count }), ...(el.detail ? { detail: clean(el.detail) } : {}), ...(el.cut ? { cut: true } : {}), ...(el.selected ? { selected: true } : {}), ...(el.can ? { can: el.can } : {}), mount: target.mount,
    })),
  };
}

/** What covers the window. Herdr lists its notices as overlays too, but a toast takes neither the keyboard nor the panel. */
const covering = (status) => (status.overlays ?? []).filter((name) => name !== 'toast');

async function act(ctx, ref, change) {
  const t = readJson(refsPath(ctx.dir, ctx.env))?.refs?.[ref];
  const again = `herdr-ctl snap ${t?.surface ?? ''}`.trim();
  if (!t) refuse('stale_ref', `${clean(ref, 20)} isn't a ref from this terminal`, again);
  if (ctx.mount !== undefined && ctx.mount !== t.mount) refuse('wrong_mount', `${ref} is on ${t.mount}`, again);
  const status = await appJson(ctx.env, ['status']);
  const over = covering(status);
  if (over.length) refuse('occluded_by_overlay', `${clean(over.join(', '))} is open over it`, 'wait for the person to close it');

  const timeout = ctx.timeout ?? 2000, what = { ref, ...change };
  const dir = join(ctx.dir, `a-${ctx.request === undefined ? randomBytes(8).toString('hex') : hash(owner(ctx.env), ctx.request)}`);
  const claim = join(dir, 'claim'), reply = join(dir, 'reply.json');
  let first = true;
  try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; first = false; }
  const end = Date.now() + timeout;
  if (first) {
    create(join(dir, 'request'), JSON.stringify(what));
    const sent = await send(ctx.env, t.mod, { op: 'act', dir, mount: t.mount, born: t.born, key: t.key, rev: t.rev, exp: end, ...change });
    if (!sent.ok && create(claim, 'caller')) refuse('stale_ref', `${t.mod} is gone`, again);
  } else {
    // The same request again gets the first one's answer; it is never sent twice.
    const asked = readJson(join(dir, 'request'));
    if (asked && JSON.stringify(asked) !== JSON.stringify(what)) refuse('invalid_request', 'this --request id was used for something else', 'use a new id');
  }
  let refused = 0;
  while (!existsSync(reply) && Date.now() < end) {
    if (first && !refused && readdirSync(dir).some((f) => f.endsWith('.no'))) refused = Date.now();
    if (refused && Date.now() - refused > 60 && !existsSync(claim) && create(claim, 'caller')) refuse('stale_ref', 'that copy of the surface is gone', again);
    await sleep(2);
  }
  // Read twice: the file can be there a moment before its text is.
  let r = readJson(reply);
  if (!r && existsSync(reply)) { await sleep(20); r = readJson(reply); }
  if (!r) {
    const never = first && create(claim, 'caller');
    refuse('outcome_unknown', never ? 'no answer in time; it was withdrawn and will not happen' : 'no answer in time; it may have happened', again);
  }
  if (!r.ok) refuse(r.code, clean(r.message), r.code === 'pending' ? 'wait, then try again' : again);
  const [next] = await withRefs(ctx.dir, ctx.env, (state) => nameRefs(state, [{ surface: t.surface, mod: t.mod, mount: t.mount, born: t.born, key: t.key, rev: r.rev }]));
  return { ref: next, label: clean(r.label), value: typeof r.value === 'string' ? clean(r.value) : r.value };
}

/** What was done, with its surface as it reads afterwards, so nobody has to ask again. The act is already confirmed: a read that fails or is still loading says so and changes nothing else. */
async function after(ctx, done) {
  const surface = readJson(refsPath(ctx.dir, ctx.env))?.refs?.[done.ref]?.surface;
  try { return { ...done, now: await snap({ ...ctx, timeout: Math.min(ctx.timeout ?? AFTER_MS, AFTER_MS) }, surface) }; } catch { return { ...done, now: null }; }
}

async function open(ctx, page) {
  const s = await snap(ctx, 'panel', { page: false });
  const state = readJson(refsPath(ctx.dir, ctx.env)).refs;
  const el = s.elements.find((e) => state[e.ref].key === `page:${page}`);
  if (!el) refuse('unsupported', `no page called ${clean(page)} here`, 'herdr-ctl snap panel');
  return act(ctx, el.ref, { value: true });
}

/** The snapshot that goes with a shot of a region, for shot.mjs. The panel says which page it shows, so a hidden Project isn't waited for. */
export function regionSnap(env = process.env) {
  return async (region) => {
    if (region !== 'sidebar' && region !== 'panel') refuse('unsupported', `there is no snapshot of ${clean(region)}, only of sidebar and panel`);
    const ctx = { env, dir: home() };
    if (region === 'sidebar') return snap(ctx, 'inbox');
    const panel = await snap(ctx, 'panel');
    return panel.elements.some((e) => e.label === 'project' && e.value === true) ? snap(ctx, 'project') : panel;
  };
}

/** Loaded only when asked for, so no other command pays for it. */
async function shot(argv, env) {
  const { describe, main: take } = await import('./shot.mjs');
  return take(argv, env, { snapFn: regionSnap(env), print: (r) => r.ok ? [describe(r.value), ...(r.value.snap ? [frame(terse(r.value.snap))] : [])].join('\n') : print(r, {}) });
}

const words = (line) => (line.match(/"(?:[^"\\]|\\.)*"|\S+/g) ?? []).map((w) => w.startsWith('"') ? JSON.parse(w) : w);

async function run(ctx, [verb, ...args]) {
  const want = (min, max = min) => { if (args.length < min || args.length > max) refuse('invalid_request', `wrong arguments for ${clean(verb)}`, USAGE); };
  // A batch says what it wants read; one command alone shows what it left.
  const show = (done) => ctx.batch ? done : after(ctx, done);
  switch (verb) {
    case 'here': want(0); return here(ctx);
    case 'snap': want(0, 1); return snap(ctx, args[0] ?? 'inbox');
    case 'actions': { want(0, 1); const s = await snap(ctx, args[0] ?? 'inbox'); return { ...s, elements: s.elements.filter((e) => e.can) }; }
    case 'act': {
      want(1, 2);
      if (args[1] !== undefined && !['on', 'off', 'true', 'false'].includes(args[1])) refuse('invalid_request', 'a value is on or off', USAGE);
      return show(await act(ctx, args[0], args[1] === undefined ? {} : { value: args[1] === 'on' || args[1] === 'true' }));
    }
    case 'fill': want(2); return show(await act(ctx, args[0], { text: args[1] }));
    case 'open': want(1); return show(await open(ctx, args[0]));
    case 'do': {
      want(1);
      if (!READS.has(args[0])) refuse('unsupported', `${clean(args[0])} is off: it could move focus, type, or end something`, `herdr-ctl do ${[...READS].join('|')}`);
      return appJson(ctx.env, [args[0]]);
    }
    default: return refuse('invalid_request', verb ? `no command called ${clean(verb)}` : 'no command', USAGE);
  }
}

// ---- Output ----

const failure = (e) => ({ ok: false, error: { code: e instanceof Refused ? e.code : 'internal', message: e.message, ...(e.remedy ? { remedy: e.remedy } : {}) } });
const mark = (v) => v === true ? '[x]' : v === false ? '[ ]' : null;
/** One element a line: `@e3 checkbox [ ] Leads only (2)`. A line with no ref can only be read. */
export function terse(v, all = false) {
  if (v?.ref) return [`${v.ref} ${mark(v.value) ?? `= ${v.value}`} ${v.label}`, ...(v.now ? [`now: ${terse(v.now, all)}`] : v.now === null ? ['done, but the panel could not be read afterwards'] : [])].join('\n');
  if (!Array.isArray(v?.elements)) return clean(typeof v === 'object' ? JSON.stringify(v) : v, MAX_TEXT);
  const head = [v.surface, v.info, v.callerSpace && `NOT YOUR SPACE: shows ${v.space}, you are in ${v.callerSpace}`, v.overlays?.length && `overlay open: ${clean(v.overlays.join(', '))}`,
    v.pending && 'still loading', v.partial && `partial: ${v.partial.join('; ')}`].filter(Boolean).join(' | ');
  const lines = [head];
  let room = all ? Infinity : MAX_TEXT - head.length - 60, shown = 0;
  for (const e of v.elements) {
    const line = [e.can ? e.ref : '-', e.role, mark(e.value), e.label + (e.count === undefined ? '' : ` (${e.count})`), mark(e.value) || e.value === null || e.value === '' ? null : `= ${e.value}`, e.detail && `· ${e.detail}`, e.selected && '· selected', e.cut && '· cut off on screen'].filter(Boolean).join(' ');
    if ((room -= line.length + 1) < 0) break;
    lines.push(line); shown++;
  }
  // "3 of 8 listed" is the panel's own count, not a cut: say so, or it reads like one.
  if (shown < v.elements.length) lines.push(`… ${v.elements.length - shown} more: --all`);
  else if (!v.pending && !v.partial) lines[0] += ' | complete';
  return lines.join('\n');
}
const frame = (body) => `<ui-data>\n${body}\n</ui-data>`;
function print(r, { json, all }) {
  if (json) return JSON.stringify({ version: 1, ...r });
  if (!r.ok) return `error ${r.error.code}: ${clean(r.error.message, 300)}${r.error.remedy ? `\nremedy: ${r.error.remedy}` : ''}`;
  return frame(r.value?.results ? r.value.results.map((x) => x.ok ? terse(x.value, all) : `error ${x.error.code}: ${clean(x.error.message, 300)}`).join('\n') : terse(r.value, all));
}

export function parse(argv) {
  const o = { json: false, all: false, args: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], value = () => { const v = argv[++i]; if (v === undefined) refuse('invalid_request', `${a} needs a value`, USAGE); return v; };
    if (a === '--') { o.args.push(...argv.slice(i + 1)); break; }
    else if (a === '--json') o.json = true;
    else if (a === '--all') o.all = true;
    else if (a === '--mount') o.mount = value();
    else if (a === '--request') o.request = value();
    else if (a === '--timeout-ms') { o.timeout = Number(value()); if (!Number.isInteger(o.timeout) || o.timeout < 1 || o.timeout > 60000) refuse('invalid_request', '--timeout-ms is 1 to 60000', USAGE); }
    else if (a.startsWith('--')) refuse('invalid_request', `no flag called ${clean(a)}`, USAGE);
    else o.args.push(a);
  }
  return o;
}

export async function main(argv, env = process.env) {
  if (argv.find((a) => a !== '--json') === 'shot') return shot(argv, env);
  let o = { json: argv.includes('--json') }, r;
  try {
    o = parse(argv);
    if (o.args[0] === 'help' || !o.args.length && !o.json) { console.log(USAGE); return o.args.length ? 0 : 2; }
    const dir = home();
    prune(dir);
    const ctx = { ...o, env, dir };
    if (o.args[0] === 'batch') {
      if (o.args.length > 1) refuse('invalid_request', 'batch reads its commands from stdin', USAGE);
      const results = [];
      // Stops at the first refusal: what follows was meant for the state it would have left.
      for (const line of readFileSync(0, 'utf8').split('\n').filter((l) => l.trim())) {
        try { const p = parse(words(line)); results.push({ ok: true, value: await run({ ...p, env, dir, batch: true }, p.args) }); } catch (e) { results.push(failure(e)); break; }
      }
      const bad = results.find((x) => !x.ok);
      r = bad ? { ok: false, error: bad.error, value: { results } } : { ok: true, value: { results } };
      if (bad && !o.json) { console.log(print({ ok: true, value: { results } }, o)); return bad.error.code === 'invalid_request' ? 2 : 1; }
    } else r = { ok: true, value: await run(ctx, o.args) };
  } catch (e) { r = failure(e); }
  console.log(print(r, o));
  return r.ok ? 0 : r.error.code === 'invalid_request' ? 2 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
