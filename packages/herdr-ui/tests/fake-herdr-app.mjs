#!/usr/bin/env node
// A herdr-app with one Inbox mod in it, on files: $FAKE/state.json holds it, $FAKE/acts counts what was done.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const file = `${process.env.FAKE}/state.json`, s = JSON.parse(readFileSync(file, 'utf8')), [verb, arg] = process.argv.slice(2);
const create = (path, text) => { try { writeFileSync(path, text, { flag: 'wx' }); return true; } catch { return false; } };
const say = (x) => console.log(JSON.stringify(x));
if (verb === 'status') say({ space: 'sp1', overlays: s.overlays ?? [] });
else if (verb === 'ls') say({ spaces: [{ id: s.callerSpace ?? 'sp1', tabs: [{ id: 'tb1', terminals: [{ terminal: 't1', pane: 'p1' }] }] }] });
else {
  const [mod, raw] = arg.split('.ui:'), q = JSON.parse(decodeURIComponent(raw));
  if (mod !== 't3-inbox') { console.error('unknown command'); process.exit(1); }
  const el = { key: 'leads', role: 'checkbox', label: s.label, value: s.on, can: 'act', rev: `${s.label}${s.on}` };
  if (s.silent) say({ ok: true });
  else if (q.op === 'snap') create(`${q.dir}/${s.mount}.json`, JSON.stringify({ v: 1, mod, mount: s.mount, born: s.born, pending: Date.now() < (s.loadingUntil ?? 0), elements: [el, ...(s.rows ?? []).map((label, i) => ({ key: `r${i}`, role: 'row', label, value: 'idle', rev: label }))] }));
  else if (q.mount !== s.mount) create(`${q.dir}/${s.mount}.no`, '');
  else if (create(`${q.dir}/claim`, s.mount)) {
    const no = (code) => create(`${q.dir}/reply.json`, JSON.stringify({ ok: false, code, message: code }));
    if (Date.now() >= q.exp) no('outcome_unknown');
    else if (q.born !== s.born || q.rev !== el.rev) no('stale_ref');
    else {
      s.on = q.value ?? !s.on; writeFileSync(file, JSON.stringify(s)); appendFileSync(`${process.env.FAKE}/acts`, '.');
      create(`${q.dir}/reply.json`, JSON.stringify({ ok: true, label: s.label, value: s.on, rev: `${s.label}${s.on}` }));
    }
  }
  if (!s.silent) say({ ok: true });
}
