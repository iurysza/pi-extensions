// Time per call, JavaScript against native, in turns. Both reach one fake app over its socket: the JavaScript through the real herdr-app command.
//   node tests/parity/bench.mjs [runs]
import { execFileSync } from 'node:child_process';
import { loadavg } from 'node:os';
import { mkdirSync, symlinkSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINES, openWorld } from './world.mjs';

const FAKE = fileURLToPath(new URL('../fake-herdr-app.mjs', import.meta.url));
const runs = Number(process.argv[2] ?? 40), engines = { js: ENGINES.js, blood: ENGINES['blood over the socket'] };
const real = dirname(execFileSync('/usr/bin/which', ['herdr-app'], { encoding: 'utf8' }).trim());
const at = (list, q) => list.toSorted((a, b) => a - b)[Math.max(0, Math.ceil(list.length * q) - 1)].toFixed(1);
const DEMO = { status: { zoom: 1, tab: 't', layout: 'demo', agent: 't1', floats: {} }, window: { height: 1920 } };
const CALLS = [['help', ['help']], ['do status', ['do', 'status']], ['snap', ['snap']], ['act, with its read', null], ['shot panel', ['shot', 'panel', '--json'], DEMO]];

console.log(`node ${process.version}, ${runs} runs each, load ${loadavg()[0].toFixed(1)}\n\n| Call | JS p50 / p95 ms | Blood p50 / p95 ms |\n| --- | ---: | ---: |`);
for (const [name, argv, state = { rows: Array.from({ length: 30 }, (_, i) => `Row ${i}`) }] of CALLS) {
  const w = await openWorld(state), ms = { js: [], blood: [] }, names = Object.keys(engines);
  // Shots come from the fake command in both: a real one would need a window.
  mkdirSync(join(w.dir, 'script')); symlinkSync(FAKE, join(w.dir, 'script/herdr-app'));
  const env = { NODE_OPTIONS: null, PATH: [state === DEMO ? join(w.dir, 'script') : real, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) };
  for (let i = -2; i < runs; i++) for (const e of i % 2 ? names : names.toReversed()) {
    const ref = argv ? '' : JSON.parse((await w.start(engines[e], { argv: ['snap', '--json'], env }).done).stdout).value.elements[0].ref;
    const start = performance.now(), r = await w.start(engines[e], { argv: argv ?? ['act', ref], env }).done;
    if (r.exit !== 0) throw new Error(`${name} on ${e}: ${r.stdout}`);
    if (i >= 0) ms[e].push(performance.now() - start);
  }
  w.close();
  console.log(`| ${name} | ${names.map((e) => `${at(ms[e], .5)} / ${at(ms[e], .95)}`).join(' | ')} |`);
}
