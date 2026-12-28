// Time per call, against a fake app on its socket.
//   node tests/parity/bench.mjs [runs]
import { loadavg } from 'node:os';
import { ENGINES, openWorld } from './world.mjs';

const runs = Number(process.argv[2] ?? 40), { socket } = ENGINES;
const at = (list, q) => list.toSorted((a, b) => a - b)[Math.max(0, Math.ceil(list.length * q) - 1)].toFixed(1);
const DEMO = { status: { zoom: 1, tab: 't', layout: 'demo', agent: 't1', floats: {} }, window: { height: 1920 } };
const CALLS = [['help', ['help']], ['do status', ['do', 'status']], ['snap', ['snap']], ['act, with its read', null], ['shot panel', ['shot', 'panel', '--json'], DEMO]];

console.log(`${runs} runs each, load ${loadavg()[0].toFixed(1)}\n\n| Call | p50 / p95 ms |\n| --- | ---: |`);
for (const [name, argv, state = { rows: Array.from({ length: 30 }, (_, i) => `Row ${i}`) }] of CALLS) {
  const w = await openWorld(state), ms = [];
  for (let i = -2; i < runs; i++) {
    const ref = argv ? '' : JSON.parse((await w.start(socket, { argv: ['snap', '--json'] }).done).stdout).value.elements[0].ref;
    const start = performance.now(), r = await w.start(socket, { argv: argv ?? ['act', ref] }).done;
    if (r.exit !== 0) throw new Error(`${name}: ${r.stdout}`);
    if (i >= 0) ms.push(performance.now() - start);
  }
  w.close();
  console.log(`| ${name} | ${at(ms, .5)} / ${at(ms, .95)} |`);
}
