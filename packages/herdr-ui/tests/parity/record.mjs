// Records what the frozen JavaScript does, for parity.test.mjs. Refuses a herdr-ctl.mjs that is not the frozen one.
//   node tests/parity/record.mjs
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { CASES, SHOTS } from './cases.mjs';
import { ENGINES, JS_FILE, normal, openWorld } from './world.mjs';

/** Alt B, commit c49f910. */
export const FROZEN = { commit: 'c49f910', 'herdr-ctl.mjs': '1b8ff25eab2e4f2d9b5570f52ce722d1152f82328df46080a48bc587ce5ceaef', 'shot.mjs': '745ec5516f51ef16539f503d3606e33364e86f5058e31ebd82cf2756ac24a673' };
export const GOLDEN = new URL('./golden.json', import.meta.url);

/** Takes a case's steps with one version. */
export async function play({ world = {}, files, steps, loose }, engine) {
  const { loadingFor, ...state } = world, w = await openWorld({ ...state, ...(loadingFor ? { loadingUntil: Date.now() + loadingFor } : {}) }, { socket: !!engine.socket, files });
  try {
    const seen = [];
    for (const step of steps) seen.push(normal(w.dir, await w.run(engine, step), { loose }));
    return seen;
  } finally { w.close(); }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  for (const name of ['herdr-ctl.mjs', 'shot.mjs']) {
    const sum = createHash('sha256').update(readFileSync(new URL(`../../${name}`, import.meta.url))).digest('hex');
    if (sum !== FROZEN[name]) throw new Error(`${name} is not the frozen one (${sum}): check out ${FROZEN.commit} to record`);
  }
  const cases = {};
  for (const c of [...CASES, ...SHOTS]) { 
    cases[c.name] = await play(c, ENGINES.js);
    // A stall while recording would become what is wanted, so each case has to come out the same twice.
    if (!isDeepStrictEqual(cases[c.name], await play(c, ENGINES.js))) throw new Error(`${c.name}: two recordings differ, record again`);
    process.stderr.write('.');
  }
  // A world set up wrong refuses everything, and then both versions agree on nothing.
  for (const c of SHOTS.slice(0, 4)) if (!cases[c.name].every((s) => s.exit === 0)) throw new Error(`${c.name}: no shot was taken`);
  writeFileSync(GOLDEN, `{"source":${JSON.stringify(FROZEN)},"node":"${process.version}","cases":{\n${Object.entries(cases).map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(',\n')}\n}}\n`);
  console.log(`\n${Object.keys(cases).length} cases from ${JS_FILE.split('/').pop()} at ${FROZEN.commit}`);
}
