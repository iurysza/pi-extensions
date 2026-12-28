// The window as Herdr would draw it, for tests of shots.
import { appendFileSync, writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';

export const SIDE = [10, 20, 30], WORK = [60, 70, 80], PANEL = [110, 120, 130], LINE = [200, 201, 202];

/** A PNG painted from [endX, colour] bands, using every filter type in turn. */
export function png(width, height, bands, bpp = 4) {
  const line = Buffer.alloc(width * bpp, 255);
  for (let x = 0; x < width; x++) line.set(bands.find(([end]) => x < end)[1], x * bpp);
  const rows = [];
  for (let y = 0; y < height; y++) {
    const type = y % 5, out = Buffer.alloc(line.length + 1);
    out[0] = type;
    for (let i = 0; i < line.length; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, b = y ? line[i] : 0, c = y && i >= bpp ? line[i - bpp] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      out[i + 1] = line[i] - [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][type];
    }
    rows.push(out);
  }
  const chunk = (name, data) => {
    const body = Buffer.concat([Buffer.from(name), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = bpp === 4 ? 6 : 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

/** The window as Herdr would draw it: sidebar | work | panel, 1440 wide. */
export function windowPng({ scale = 2, zoom = 1, side = 256, panel = 540, height = 20 } = {}) {
  const dev = (n) => Math.round(n * scale * zoom), W = 1440 * scale, line = dev(1), s = dev(side);
  const bands = [[s, SIDE], [s + line, LINE]];
  if (panel) bands.push([W - dev(panel) - line, WORK], [W - dev(panel), LINE], [W, PANEL]); else bands.push([W, WORK]);
  return png(W, height, bands);
}

/** `herdr-app shot`: writes the window that `state.window` describes, then puts `state.after` in place. */
export function fakeShot(dir, state, path) {
  appendFileSync(`${dir}/requests`, '"shot"\n');
  if (state.window?.text !== undefined) writeFileSync(path, state.window.text); else writeFileSync(path, windowPng(state.window));
  if (state.shotHangs) return new Promise((done) => setTimeout(done, 20_000));
  if (state.after) writeFileSync(`${dir}/state.json`, JSON.stringify({ ...state, ...state.after, after: undefined }));
  if (state.shotFails) { console.error('GPU recovery'); process.exitCode = 1; }
}
