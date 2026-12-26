#!/usr/bin/env node
// herdr-ctl shot: one region of a demo Herdr window as a small JPEG.
// `herdr-app shot` can only write the whole window, so that file lives in a private folder and is gone before this returns.
// A region is cropped only where the pixels show the divider lines the layout predicts. macOS only: `sips` encodes.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';

export const REGIONS = ['panel', 'window', 'sidebar', 'work', 'overlay'];
export const SCALES = [768, 1024, 1280];
const WORK_MIN = 320; // Herdr keeps this much for the flexible child and shrinks the last fixed one instead
const SLACK = 3; // device px a divider may sit from where rounding puts it
const KEEP_MS = 3600_000, ORPHAN_MS = 60_000, TIMEOUT_MS = 5000;
const USAGE = 'herdr-ctl shot <panel|window|sidebar|work|overlay> [--out <file>] [--scale 768|1024|1280] [--quality 72] [--if-changed] [--with-snap] [--allow-dev-capture] [--json]';

class Refused extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const refuse = (code, message) => { throw new Refused(code, message); };
const sha = (...parts) => { const h = createHash('sha256'); for (const p of parts) h.update(p); return h.digest('hex').slice(0, 24); };
const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const real = (path) => { try { return realpathSync(path); } catch { return resolve(path); } };

// ---- Geometry ----

/** The layout's direct regions with the person's clicks applied, in zoom-1 px. Null when the root isn't a plain row. */
export function readRegions(layout, state) {
  if (layout?.type !== 'row' || layout.padding || layout.gap || !Array.isArray(layout.children)) return null;
  const divider = layout.divider?.width ?? 0;
  const nodes = layout.children.map((n) => {
    const s = state?.nodes?.[n.id] ?? {}, size = s.size ?? n.size ?? {};
    return { id: n.id, hidden: s.hidden ?? n.hidden ?? false, px: size.px ?? null, min: n.min ?? 0, max: n.max ?? Infinity };
  }).filter((n) => !n.hidden);
  return nodes.filter((n) => n.px === null).length === 1 ? { divider, nodes } : null;
}

/** Where a region should be, in device px: { x, w, left, right }. `left` and `right` are the dividers that bound it. */
export function regionBox({ regions, region, width, scale, zoom }) {
  const k = scale * zoom, dev = (px) => Math.round(px * k), line = dev(regions.divider);
  const fixed = regions.nodes.map((n) => n.px === null ? null : dev(Math.min(n.max, Math.max(n.min, n.px))));
  const lines = line * (fixed.length - 1), flexible = () => width - lines - fixed.reduce((a, b) => a + (b ?? 0), 0);
  const last = fixed.findLastIndex((w) => w !== null), short = dev(WORK_MIN) - flexible();
  if (short > 0 && last >= 0) fixed[last] = Math.max(dev(regions.nodes[last].min), fixed[last] - short);
  const free = flexible();
  if (free <= 0) return null;
  let x = 0;
  for (const [i, node] of regions.nodes.entries()) {
    const w = fixed[i] ?? free;
    if (node.id === region) return { x, w, line, left: i > 0 ? x - line : null, right: i < fixed.length - 1 ? x + w : null };
    x += w + line;
  }
  return null;
}

/** Where a full-height line `width` px wide really is, within SLACK of `x`. Null when the pixels show none. */
export function findDivider(img, x, width) {
  if (width < 1) return null;
  const { data, h, bpp, stride } = img;
  const at = (col, row) => { const i = row * stride + col * bpp; return data[i] << 16 | data[i + 1] << 8 | data[i + 2]; };
  search: for (let d = 0; d <= SLACK * 2; d++) {
    const col = x + (d % 2 ? -1 : 1) * Math.ceil(d / 2);
    if (col < 1 || col + width >= img.w) continue;
    const colour = at(col, 0);
    let before = 0, after = 0;
    for (let row = 0; row < h; row++) {
      for (let c = col; c < col + width; c++) if (at(c, row) !== colour) continue search;
      if (at(col - 1, row) !== colour) before++;
      if (at(col + width, row) !== colour) after++;
    }
    if (before > h / 2 && after > h / 2) return col;
  }
  return null;
}

/** The crop the pixels agree with, or null. A wrong scale, a stale layout file or a panel mid-resize all end in null. */
export function proveCrop(img, { regions, region, zoom, scales }) {
  for (const scale of scales) {
    const box = regionBox({ regions, region, width: img.w, scale, zoom });
    if (!box) continue;
    const left = box.left === null ? 0 : findDivider(img, box.left, box.line);
    const right = box.right === null ? img.w : findDivider(img, box.right, box.line);
    if (left === null || right === null) continue;
    const x = box.left === null ? 0 : left + box.line;
    if (right > x) return { x, y: 0, w: right - x, h: img.h, scale };
  }
  return null;
}

// ---- Pixels ----

/** 8-bit RGB or RGBA, not interlaced: what herdr-app writes. */
export function decodePng(buf) {
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20), bpp = { 2: 3, 6: 4 }[buf[25]];
  if (buf[24] !== 8 || !bpp || buf[28] !== 0) throw new Error('a kind of PNG this does not read');
  const idat = [];
  for (let i = 8; i + 12 <= buf.length;) {
    const n = buf.readUInt32BE(i);
    if (buf.toString('latin1', i + 4, i + 8) === 'IDAT') idat.push(buf.subarray(i + 8, i + 8 + n));
    i += n + 12;
  }
  const stride = w * bpp, raw = inflateSync(Buffer.concat(idat));
  if (raw.length !== (stride + 1) * h) throw new Error('a PNG cut short');
  const data = Buffer.allocUnsafe(stride * h);
  for (let row = 0; row < h; row++) {
    const type = raw[row * (stride + 1)], from = row * (stride + 1) + 1, to = row * stride, up = to - stride;
    raw.copy(data, to, from, from + stride);
    if (type === 0) continue;
    if (type > 4) throw new Error('a PNG filter this does not know');
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? data[to + i - bpp] : 0, b = row ? data[up + i] : 0;
      let p = type === 1 ? a : type === 2 ? b : (a + b) >> 1;
      if (type === 4) {
        const c = row && i >= bpp ? data[up + i - bpp] : 0, pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      data[to + i] += p;
    }
  }
  return { w, h, bpp, stride, data };
}

/** A 24-bit BMP of just the crop: nothing outside it reaches the encoder or the disk. */
export function cropToBmp({ data, bpp, stride }, { x, y, w, h }) {
  const row = (w * 3 + 3) & ~3, out = Buffer.alloc(54 + row * h);
  out.write('BM', 0, 'latin1');
  out.writeUInt32LE(out.length, 2); out.writeUInt32LE(54, 10); out.writeUInt32LE(40, 14);
  out.writeInt32LE(w, 18); out.writeInt32LE(h, 22); out.writeUInt16LE(1, 26); out.writeUInt16LE(24, 28);
  for (let r = 0; r < h; r++) {
    let from = (y + r) * stride + x * bpp, to = 54 + (h - 1 - r) * row;
    for (let c = 0; c < w; c++, from += bpp, to += 3) { out[to] = data[from + 2]; out[to + 1] = data[from + 1]; out[to + 2] = data[from]; }
  }
  return out;
}

/** The replaceable half. Only resizes and encodes: `sips -c` crops from the centre when its offset is 0 0. */
async function encodeWithSips({ input, output, size, max, quality, exec }) {
  const fit = Math.max(size.w, size.h) > max ? ['-Z', String(max)] : [];
  await exec('/usr/bin/sips', [...fit, '-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), input, '--out', output]);
}

/** A JPEG's own idea of its size, from its frame header. */
export function jpegSize(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < buf.length && buf[i] === 0xff;) {
    const m = buf[i + 1];
    if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}

// ---- Privacy ----

/** True for the person's own profile, however it is reached. The passwd home counts too, so a changed $HOME can't hide it. */
export function isLiveHome(appHome, homes = [homedir(), userInfo().homedir]) {
  const live = homes.map((h) => real(join(h, '.config', 'herdr-app')));
  return live.includes(real(appHome)) || live.includes(dirname(real(join(appHome, 'herdr-app.sock'))));
}

const working = new Set();
/** Deletes every raw capture in flight. For exit handlers: `finally` doesn't run on a signal. */
export function discardRaw() { for (const dir of working) rmSync(dir, { recursive: true, force: true }); working.clear(); }

function privateDir() {
  const root = realpathSync(tmpdir()), dir = join(root, `herdr-shots-${process.getuid()}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid()) refuse('unsupported', `${dir} is not a private folder of this user`);
  if (st.mode & 0o077) chmodSync(dir, 0o700);
  for (const name of readdirSync(dir)) {
    // A killed run can't clean up after itself, so the next one does.
    const path = join(dir, name), keep = name.startsWith('raw-') ? ORPHAN_MS : KEEP_MS;
    try { if (!working.has(path) && Date.now() - statSync(path).mtimeMs > keep) rmSync(path, { recursive: true, force: true }); } catch { /* another run took it */ }
  }
  return dir;
}

// ---- Capture ----

function runner(env, signal) {
  return (cmd, args) => new Promise((done, fail) => {
    const p = spawn(cmd, args, { env, signal, stdio: ['ignore', 'pipe', 'pipe'], timeout: TIMEOUT_MS, killSignal: 'SIGKILL' });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('error', fail);
    p.on('close', (code) => code === 0 ? done(out) : fail(new Error(`${cmd} ${args[0]} failed: ${(err || out).trim().slice(0, 200) || `exit ${code}`}`)));
  });
}

async function look(ctx) {
  let status;
  try { status = JSON.parse(await ctx.exec(ctx.bin, ['status'])); } catch (e) { return refuse('view_unavailable', `Herdr did not say what it shows: ${e.message}`); }
  // Unknown is not empty: a Herdr that stops reporting overlays must not read as "nothing is in the way".
  if (!Array.isArray(status.overlays)) refuse('view_unavailable', 'Herdr did not say whether anything covers the window');
  const overlays = [...status.overlays, ...(await ctx.overlaysCheck?.(status) ?? [])];
  if (ctx.region === 'overlay') refuse('view_unavailable', overlays.length ? 'Herdr reports no bounds for an overlay, so its crop cannot be proved' : 'no overlay is open');
  if (overlays.length) refuse('occluded_by_overlay', `${overlays.join(', ')} is open over the window`);
  if (!(status.zoom > 0) || !/^[\w-][\w.-]*$/.test(status.layout ?? '')) refuse('view_unavailable', 'Herdr did not say which layout it shows');
  if (ctx.region === 'window') return { status, regions: null };
  const file = (...p) => readJson(join(ctx.appHome, 'layouts', ...p, `${status.layout}.json`));
  const regions = readRegions(file(), file('.state'));
  if (!regions) refuse('view_unavailable', `the ${status.layout} layout has no plain row of regions to crop`);
  if (!regions.nodes.some((n) => n.id === ctx.region)) refuse('view_unavailable', `${ctx.region} is not showing`);
  return { status, regions };
}

const VIEW = ['zoom', 'space', 'tab', 'focused_pane', 'layout', 'agent'];
const viewOf = ({ status, regions }) => JSON.stringify([VIEW.map((k) => status[k]), regions]);
const shapeOf = ({ status, regions }) => JSON.stringify([status.zoom, status.layout, regions]);
const revOf = (snap) => snap?.semanticRev ?? sha(JSON.stringify(snap ?? null));

function covering(status, crop) {
  for (const [id, f] of Object.entries(status.floats ?? {})) {
    const [x, y, w, h] = (f.bounds ?? []).map((n) => n * crop.scale);
    if (w > 0 && h > 0 && x < crop.x + crop.w && x + w > crop.x && y < crop.y + crop.h && y + h > crop.y) return id;
  }
  return null;
}

function save(path, data) {
  const tmp = `${path}.${process.pid}-${randomBytes(4).toString('hex')}`;
  try { writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' }); renameSync(tmp, path); } finally { rmSync(tmp, { force: true }); }
}

async function capture(o) {
  const started = performance.now(), env = o.env ?? process.env;
  const { region, ifChanged = false, withSnap = false, snapFn, demoProfile = false, encode = encodeWithSips } = o;
  if (!REGIONS.includes(region)) refuse('invalid_request', USAGE);
  const scale = o.scale ?? (region === 'window' ? 1280 : 768), quality = o.quality ?? 72;
  if (!SCALES.includes(scale)) refuse('invalid_request', `--scale is one of ${SCALES.join(', ')}`);
  if (!Number.isInteger(quality) || quality < 1 || quality > 100) refuse('invalid_request', '--quality is 1 to 100');
  if (withSnap && !snapFn) refuse('unsupported', `there is no snapshot of ${region} to go with it`);

  const appHome = resolve(o.appHome ?? (env.HERDR_APP_HOME || join(homedir(), '.config', 'herdr-app')));
  if (demoProfile !== true && isLiveHome(appHome)) refuse('view_unavailable', 'this is the live Herdr window: a capture would hold every terminal in it. Use a demo profile (HERDR_APP_HOME)');

  // The window that is checked has to be the window that is captured.
  const exec = runner({ ...env, HERDR_APP_HOME: appHome }, o.signal);
  const ctx = { region, appHome, exec, bin: env.HERDR_APP_BIN || 'herdr-app', overlaysCheck: o.overlaysCheck };
  const snap = () => withSnap ? snapFn(region) : null;
  const [snapBefore, before] = await Promise.all([snap(), look(ctx)]);

  const shots = privateDir(), dir = mkdtempSync(join(shots, 'raw-')), raw = join(dir, 'window.png');
  working.add(dir);
  try {
    let png;
    try { await exec(ctx.bin, ['shot', raw]); png = readFileSync(raw); } finally { rmSync(raw, { force: true }); }
    const [snapAfter, after] = await Promise.all([snap(), look(ctx)]);
    if (shapeOf(before) !== shapeOf(after)) refuse('view_unavailable', 'the layout changed during the capture');

    const img = decodePng(png);
    let crop = { x: 0, y: 0, w: img.w, h: img.h };
    if (region !== 'window') {
      const wide = readJson(join(appHome, 'window.json'))?.bounds?.[2], guess = Math.round(img.w / wide);
      crop = proveCrop(img, { regions: after.regions, region, zoom: after.status.zoom, scales: [...new Set([guess >= 1 && guess <= 4 ? guess : 2, 2, 1])] });
      if (!crop) refuse('view_unavailable', `the pixels do not show where ${region} starts and ends`);
      const float = covering(before.status, crop) ?? covering(after.status, crop);
      if (float) refuse('occluded_by_overlay', `${float} floats over ${region}`);
    }

    const bmp = cropToBmp(img, crop), hash = sha(bmp, `${scale}/${quality}`);
    const moved = viewOf(before) !== viewOf(after) || (withSnap && revOf(snapBefore) !== revOf(snapAfter));
    const value = (more) => ({ ok: true, value: { path: null, width: 0, height: 0, bytes: 0, region, moved, unchanged: false, ...more, ms: Math.round(performance.now() - started), hash, ...(withSnap ? { snap: snapAfter } : {}) } });
    // `true` compares with this terminal's last shot of the region; a hash compares with that shot.
    const memo = join(shots, `last-${sha(JSON.stringify([env.HC_TERMINAL_ID ?? '', env.HC_SESSION ?? '', appHome, region, scale, quality]))}.json`);
    if (ifChanged) {
      const last = typeof ifChanged === 'string' ? { hash: ifChanged } : readJson(memo);
      if (last?.hash === hash && (typeof ifChanged === 'string' || existsSync(last.path))) return value({ path: last.path ?? null, width: last.width ?? 0, height: last.height ?? 0, unchanged: true });
    }

    const input = join(dir, 'crop.bmp'), output = join(dir, 'crop.jpg');
    writeFileSync(input, bmp, { mode: 0o600 });
    await encode({ input, output, size: { w: crop.w, h: crop.h }, max: scale, quality, exec });
    const jpeg = readFileSync(output), size = jpegSize(jpeg);
    if (!size) refuse('capture_failed', 'the encoder gave no JPEG');
    const path = o.outPath ? resolve(o.outPath) : join(shots, `${region}-${hash}.jpg`);
    save(path, jpeg);
    save(memo, JSON.stringify({ hash, path, ...size }));
    return value({ path, ...size, bytes: jpeg.length });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    working.delete(dir);
  }
}

/**
 * One region as a JPEG. Never throws: { ok: true, value } or { ok: false, error: { code, message } }.
 * `demoProfile: true` is a person's word that the live window may be captured whole. No agent may set it for itself.
 */
export async function captureRegionShot(options) {
  try { return await capture(options ?? {}); } catch (e) {
    return { ok: false, error: { code: e instanceof Refused ? e.code : 'capture_failed', message: e.message } };
  }
}

// ---- Command line ----

/** What the sibling herdr-ctl says about the same region, when it is there. */
function siblingSnap(env) {
  const cli = fileURLToPath(new URL('./herdr-ctl.mjs', import.meta.url)), surface = { sidebar: ['inbox'], panel: ['project', 'panel'] };
  if (!existsSync(cli)) return undefined;
  const exec = runner(env);
  return async (region) => {
    for (const s of surface[region] ?? []) try { return JSON.parse(await exec(process.execPath, [cli, 'snap', s, '--json'])).value; } catch { /* not showing: the next one */ }
    return refuse('unsupported', `herdr-ctl has no snapshot of ${region}`);
  };
}

function parse(argv) {
  const o = {}, rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { const v = argv[++i]; if (v === undefined || v.startsWith('--')) refuse('invalid_request', `${a} needs a value`); return v; };
    if (a === '--json') continue;
    else if (a === '--out') o.outPath = next();
    else if (a === '--scale') o.scale = Number(next());
    else if (a === '--quality') o.quality = Number(next());
    else if (a === '--if-changed') o.ifChanged = true;
    else if (a === '--with-snap') o.withSnap = true;
    else if (a === '--allow-dev-capture') o.demoProfile = true;
    else if (a.startsWith('--')) refuse('invalid_request', `no flag called ${a}`);
    else rest.push(a);
  }
  if (rest[0] === 'shot') rest.shift();
  if (rest.length !== 1) refuse('invalid_request', USAGE);
  return { ...o, region: rest[0] };
}

/** `herdr-ctl shot …`, with or without the leading `shot`. Returns the exit code: 0, 1 refused, 2 bad arguments. */
export async function main(argv, env = process.env) {
  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
  for (const [name, code] of Object.entries(signals)) process.once(name, () => { discardRaw(); process.exit(code); });
  let r;
  try {
    const o = parse(argv);
    r = await captureRegionShot({ ...o, env, snapFn: o.withSnap ? siblingSnap(env) : undefined });
  } catch (e) { r = { ok: false, error: { code: e.code ?? 'internal', message: e.message } }; }
  if (argv.includes('--json')) console.log(JSON.stringify({ version: 1, ...r }));
  else if (!r.ok) console.log(`error ${r.error.code}: ${r.error.message}`);
  else console.log(r.value.unchanged ? `unchanged ${r.value.region}` : `${r.value.path} ${r.value.width}x${r.value.height} ${r.value.bytes} bytes${r.value.moved ? ', moved during the capture' : ''}`);
  return r.ok ? 0 : r.error.code === 'invalid_request' ? 2 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
