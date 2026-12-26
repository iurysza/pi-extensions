// Real captures of a disposable demo window: time as a caller sees it, JPEG bytes, and whether a raw window file is left.
//   DEMO=/private/tmp/<name> control-room.sh do node <this file> [runs]
// For frame freshness and cold starts, use the bench: stage1-deterministic.mjs --cli herdr-ctl.mjs --only capture
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const runs = Number(process.argv[2] ?? 20), cli = fileURLToPath(new URL('../herdr-ctl.mjs', import.meta.url));
const shots = join(realpathSync(tmpdir()), `herdr-shots-${process.getuid()}`);
const quant = (list, q) => list.toSorted((a, b) => a - b)[Math.max(0, Math.ceil(list.length * q) - 1)];

for (const [name, ...args] of [['panel'], ['sidebar'], ['work'], ['window'], ['panel', '--if-changed']]) {
  const ms = [], bytes = [], errors = [];
  let raw = 0, size = '';
  for (let i = 0; i < runs; i++) {
    const start = performance.now(), r = spawnSync(process.execPath, [cli, 'shot', name, ...args, '--json'], { encoding: 'utf8' });
    ms.push(performance.now() - start);
    const { ok, value, error } = JSON.parse(r.stdout);
    if (ok) { bytes.push(value.bytes); size = `${value.width}x${value.height}`; } else errors.push(error.code);
    if (existsSync(shots)) raw += readdirSync(shots).filter((n) => n.startsWith('raw-')).length;
  }
  console.log(JSON.stringify({ region: [name, ...args].join(' '), runs, ok: bytes.length, errors, p50: Math.round(quant(ms, .5)), p95: Math.round(quant(ms, .95)), size, bytes: bytes.length ? quant(bytes, .5) : null, rawLeft: raw }));
}
