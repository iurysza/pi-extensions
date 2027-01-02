#!/usr/bin/env node
// A herdr-app with a few mods in it, on files: $FAKE/state.json holds it, $FAKE/acts counts what was done, $FAKE/requests lists what was asked.
// Two ways in, as the real one has: this command, and `serve(dir)`, which answers on herdr-app.sock.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

const create = (path, text) => { try { writeFileSync(path, text, { flag: 'wx' }); return true; } catch { return false; } };
/** Writes a file later, from a process of its own: a mod goes on working after the app has answered. */
const later = (ms, path, text) => spawn('/bin/sh', ['-c', 'sleep "$1"; printf %s "$2" > "$3"', 'later', String(ms / 1000), text, path], { detached: true, stdio: 'ignore' }).unref();

/** The app's reply line to one request. Null when it never answers. */
export function answer(dir, verb, arg) {
  const file = `${dir}/state.json`, s = JSON.parse(readFileSync(file, 'utf8')), raw = s.raw?.[verb];
  let mod, q;
  if (verb === 'do') { const at = arg.indexOf('.ui:'); mod = arg.slice(0, at); q = JSON.parse(decodeURIComponent(arg.slice(at + 4))); }
  appendFileSync(`${dir}/requests`, `${JSON.stringify(verb === 'do' ? { do: mod, ...q } : verb)}\n`);
  if (raw !== undefined) return raw;
  const yes = JSON.stringify({ ok: true }), no = JSON.stringify({ error: 'unknown command' });
  if (verb === 'status') return JSON.stringify({ space: 'sp1', overlays: s.overlays ?? [], focused_pane: s.focusedPane === undefined ? 'p1' : s.focusedPane, ...s.status });
  if (verb === 'ls') return JSON.stringify(s.tree ?? { spaces: [{ id: s.callerSpace ?? 'sp1', machine: s.machine ?? null, tabs: [{ id: 'tb1', terminals: [{ terminal: 't1', pane: 'p1' }] }] }] });
  if (verb === 'commands') return JSON.stringify(s.commands ?? [{ name: 'pane.focus' }]);

  appendFileSync(`${dir}/dos`, `${mod}\n`);
  const say = (mount, body) => { create(`${q.dir}/${mount}.json`, JSON.stringify({ v: 1, mod, mount, born: '1', ...body })); return yes; };
  // Any mod can be given answers of its own, as they stand.
  if (s.mods?.[mod]) { for (const body of [s.mods[mod]].flat()) if (typeof body === 'string') create(`${q.dir}/text00.json`, body); else say(body.mount ?? 'mmmmmm', body); return yes; }
  if (mod === 'chats' && s.chats) return say('cccccc', { ...s.chats, pending: Date.now() < (s.loadingUntil ?? 0) });
  if (mod === 'nexus-tabs' && s.front) return say('tabs00', { front: s.front, elements: [{ key: 'page:x', role: 'tab', label: 'x', value: true, rev: 'x', can: 'act' }] });
  if (mod === 'any-mod') return say('any000', { elements: [{ key: 'l', role: 'row', label: 'A long label', value: null, cut: true, selected: true, rev: 'l' }] });
  if (mod === 'quiet-mod') return yes;
  if (mod !== 'nexus-inbox' || s.gone) return no;
  if (s.silent) return yes;

  const el = { key: 'leads', role: 'checkbox', label: s.label, value: s.on, can: 'act', rev: `${s.label}${s.on}` };
  const field = s.field === undefined ? [] : [{ key: 'search', role: 'textbox', label: 'Search', value: s.field, can: 'fill', rev: `f${s.field}` }];
  if (q.op === 'snap') return say(s.mount, { born: s.born, needs: s.needs, info: s.info, error: s.error, pending: Date.now() < (s.loadingUntil ?? 0), elements: [el, ...field, ...(s.rows ?? []).map((label, i) => ({ key: `r${i}`, role: 'row', label, value: 'idle', rev: label })), ...(s.elements ?? [])] });
  if (s.act === 'claim-only') { create(`${q.dir}/claim`, s.mount); return yes; }
  if (s.act === 'refuse') return no;
  if (s.act === 'refuse-claimed') { create(`${q.dir}/claim`, s.mount); later(100, `${q.dir}/reply.json`, JSON.stringify({ ok: true, label: s.label, value: true, rev: 'late' })); return no; }
  if (s.act === 'half') { create(`${q.dir}/claim`, s.mount); create(`${q.dir}/reply.json`, '{"ok":tr'); return yes; }
  if (s.act === 'late') { create(`${q.dir}/claim`, s.mount); later(150, `${q.dir}/reply.json`, JSON.stringify({ ok: true, label: s.label, value: true, rev: 'late' })); return yes; }
  if (q.mount !== s.mount) { create(`${q.dir}/${s.mount}.no`, ''); return yes; }
  if (!create(`${q.dir}/claim`, s.mount)) return yes;
  const refuse = (code, message = code) => create(`${q.dir}/reply.json`, JSON.stringify({ ok: false, code, message }));
  if (Date.now() >= q.exp) refuse('outcome_unknown');
  else if (s.busy) refuse('pending', s.busy);
  else if (q.text !== undefined && q.key === 'search' && q.rev === `f${s.field}`) {
    s.field = q.text.trim(); writeFileSync(file, JSON.stringify(s)); appendFileSync(`${dir}/acts`, '.');
    create(`${q.dir}/reply.json`, JSON.stringify({ ok: true, label: 'Search', value: s.field, rev: `f${s.field}` }));
  } else if (q.born !== s.born || q.rev !== el.rev) refuse('stale_ref');
  else {
    s.on = q.value ?? !s.on; if (s.silentAfterAct) s.silent = true; writeFileSync(file, JSON.stringify(s)); appendFileSync(`${dir}/acts`, '.');
    create(`${q.dir}/reply.json`, JSON.stringify({ ok: true, label: s.label, value: s.on, rev: `${s.label}${s.on}` }));
  }
  return yes;
}

/** Listens as the app does: one JSON line in, one out, then it closes. Recorded from herdr-app 0.1.21. */
export function serve(dir, socket = `${dir}/herdr-app.sock`) {
  rmSync(socket, { force: true });
  const server = createServer({ allowHalfOpen: true }, (c) => {
    let text = '', done = false;
    c.on('error', () => {});
    c.on('data', (d) => {
      text += d;
      if (done || !text.includes('\n')) return;
      done = true;
      const q = JSON.parse(text), line = q.do === undefined ? answer(dir, Object.keys(q)[0]) : answer(dir, 'do', q.do);
      if (line !== null) c.end(line.startsWith('raw:') ? line.slice(4) : `${line}\n`);
    });
  });
  return new Promise((ready) => server.listen(socket, () => ready(server)));
}

/** What the real command makes of a reply: text that is no JSON counts as null, and only an `error` fails. */
function command(dir, [verb, arg]) {
  const s = JSON.parse(readFileSync(`${dir}/state.json`, 'utf8'));
  if (basename(process.argv0) === 'herdr') return console.log(JSON.stringify(s.herdr)); // the older Herdr's command
  if (s.closed && verb !== 'commands') { console.error(`herdr-app: no Herdr window at ${process.env.HERDR_APP_HOME}/herdr-app.sock: No such file or directory (os error 2)`); process.exit(2); }
  if (verb === 'shot') return import('./window-png.mjs').then((x) => x.fakeShot(dir, s, arg));
  const cli = s.cli?.[verb], line = cli !== undefined ? (appendFileSync(`${dir}/requests`, `${JSON.stringify(`cli ${verb}`)}\n`), cli) : answer(dir, verb, arg);
  if (line === null) return new Promise((done) => setTimeout(done, 60_000));
  let said = null;
  try { said = JSON.parse(line.replace(/^raw:/, '')); } catch { /* the real one prints null */ }
  const bad = said !== null && typeof said === 'object' && 'error' in said;
  (bad ? console.error : console.log)(JSON.stringify(said, null, 2));
  process.exitCode = bad ? 1 : 0;
}

/**
 * Puts the command at `path` and gives the variables it needs. It is a link to node that loads this file first, not a script:
 * macOS can hold up the launch of a script for seconds, which is longer than a snap waits.
 */
export function install(path) {
  symlinkSync(realpathSync(process.execPath), path);
  return { NODE_OPTIONS: `--import=${import.meta.url}` };
}

if (process.env.FAKE && /^herdr(-app)?$/.test(basename(process.argv0))) {
  // Node has made a path of the first word.
  await command(process.env.FAKE, [basename(process.argv[1]), ...process.argv.slice(2)]);
  process.exit();
} else if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await command(process.env.FAKE, process.argv.slice(2));
