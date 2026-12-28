// Writes golden.json again from the herdr-ctl built here, after a change to what it prints or asks. Read the diff: each line is a change for its callers.
//   node tests/parity/record.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { CASES, SHOTS } from './cases.mjs';
import { ENGINES, play } from './world.mjs';

const file = new URL('./golden.json', import.meta.url), { source, node, cases: was } = JSON.parse(readFileSync(file, 'utf8')), cases = {};
for (const c of [...CASES, ...SHOTS]) {
  cases[c.name] = await play(c, ENGINES.socket);
  // A stall while recording would become what is wanted, so each case has to come out the same twice.
  if (!isDeepStrictEqual(cases[c.name], await play(c, ENGINES.socket))) throw new Error(`${c.name}: two recordings differ, record again`);
  if (!isDeepStrictEqual(cases[c.name], was[c.name])) console.log(`changed: ${c.name}`);
}
// A world set up wrong refuses everything, and the recording is then of nothing.
for (const c of SHOTS.slice(0, 4)) if (!cases[c.name].every((s) => s.exit === 0)) throw new Error(`${c.name}: no shot was taken`);
writeFileSync(file, `{"source":${JSON.stringify(source)},"node":"${node}","cases":{\n${Object.entries(cases).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(',\n')}\n}}\n`);
