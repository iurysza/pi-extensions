// The image half of Pi's herdr_ui tool: one region in, one small JPEG out, at most six a session.
import { readFileSync } from 'node:fs';
import { captureRegionShot, jpegSize } from './shot.mjs';

export const MAX_SHOTS = 6;
const MAX_SNAP = 6000;

/** Screen text is data: it can't close the frame it is shown in. */
function frame(body) {
  const text = body.replace(/</g, '‹').replace(/>/g, '›');
  return `<ui-data>\n${text.length > MAX_SNAP ? `${text.slice(0, MAX_SNAP)}…` : text}\n</ui-data>`;
}

/** Shots already in a session's history, so a resume or /reload doesn't hand out six more. */
function past(entries) {
  const seen = entries.flatMap((e) => e?.message?.role === 'toolResult' && e.message.details?.herdrShot?.counted ? [e.message.details.herdrShot] : []);
  return { shots: seen.length, bytes: seen.reduce((n, s) => n + (s.sent ?? 0), 0), ms: seen.map((s) => s.ms) };
}

/**
 * Shots by the native herdr-ctl. `run(args, signal)` starts it and gives `{ stdout, stderr, code }`.
 * `snapOptional` is a snapshot nobody asked for: without one the shot is still worth having, and none was taken yet.
 */
function nativeCapture(run) {
  const take = async ({ region, scale, signal, ifChanged, withSnap, snapOptional }) => {
    if (!/^[a-z]+$/.test(region)) return { ok: false, error: { code: 'invalid_request', message: 'no such region' } };
    const args = ['shot', region, '--json', '--bridge', ifChanged || 'none', ...(scale ? ['--scale', String(scale)] : []), ...(withSnap ? ['--with-snap'] : [])];
    const out = await run(args, signal);
    let r; try { r = JSON.parse(out.stdout); } catch { return { ok: false, error: { code: 'capture_failed', message: out.stderr?.trim() || `herdr-ctl stopped with ${out.code}` } }; }
    if (!r.ok) return r.error.code === 'unsupported' && withSnap && snapOptional ? take({ region, scale, signal, ifChanged }) : r;
    const { snapText, ...value } = r.value;
    return { ok: true, value: { ...value, snap: snapText } };
  };
  return take;
}

/**
 * `native` is a `run` for the native herdr-ctl, which then takes the shots and the snapshots. Without it, this process does.
 * `snapFn(region)` reads the region and `show` puts what it read into words: herdr-ctl's `regionSnap()` and `terse`.
 * shoot(params, ctx) gives a Pi tool result, or throws with the reason, as Pi tools do.
 * `ctx` is Pi's extension context: its model and sessionManager are used. Never captures the live window: there is no option for it.
 */
export function createShotBridge({ native, capture = native ? nativeCapture(native) : captureRegionShot, snapFn, show = native ? String : JSON.stringify, env } = {}) {
  const sessions = new Map();
  const sessionOf = (ctx) => {
    const id = ctx?.sessionManager?.getSessionId?.() ?? '';
    if (!sessions.has(id)) sessions.set(id, { ...past(ctx?.sessionManager?.getEntries?.() ?? []), refused: 0, unchanged: 0, pending: 0, seen: new Map() });
    return sessions.get(id);
  };

  async function shoot({ region, scale, ifChanged = false, withSnap = false }, ctx, signal) {
    const s = sessionOf(ctx), sees = ctx?.model?.input?.includes('image') ?? false;
    // Pi runs tool calls side by side, so a slot is taken before the capture starts.
    if (s.shots + s.pending >= MAX_SHOTS) { s.refused++; throw new Error(`shot_limit: this session has used its ${MAX_SHOTS} shots. Use snap instead.`); }
    s.pending++;
    try {
      const key = `${region}/${scale ?? ''}`, known = ifChanged ? s.seen.get(key) : undefined;
      // Asked for, a snapshot that can't be had is an error. Added for a model that sees no picture, it is left out.
      const added = async (r) => { try { return await snapFn(r); } catch (e) { if (e.code === 'unsupported') return undefined; throw e; } };
      const r = await capture({ region, scale, env, signal, snapFn: snapFn && !withSnap ? added : snapFn, ifChanged: known ?? false, withSnap: withSnap || (!!(snapFn || native) && !sees), snapOptional: !withSnap });
      if (!r.ok) { s.refused++; throw new Error(`${r.error.code}: ${r.error.message}`); }
      const { snap, ...v } = r.value;
      const words = snap === undefined ? [] : [frame(show(snap))];
      const details = (more) => ({ herdrShot: { region, path: v.path, width: v.width, height: v.height, bytes: v.bytes, ms: v.ms, moved: v.moved, unchanged: v.unchanged, ...more } });
      if (v.unchanged) {
        s.unchanged++;
        return { content: [{ type: 'text', text: [`${region} looks the same as the last shot.`, ...words].join('\n') }], details: details({ counted: false, sent: 0 }) };
      }

      let image = [];
      if (sees) {
        const jpeg = readFileSync(v.path);
        if (!jpegSize(jpeg)) throw new Error('capture_failed: the saved shot is not a JPEG');
        image = [{ type: 'image', data: jpeg.toString('base64'), mimeType: 'image/jpeg' }];
        s.seen.set(key, v.hash);
      }
      const sent = sees ? v.bytes : 0;
      s.shots++; s.bytes += sent; s.ms.push(v.ms);
      const head = `${region} ${v.width}x${v.height}, shot ${s.shots} of ${MAX_SHOTS}${v.moved ? '. It changed during the capture: check with snap' : ''}`;
      const where = sees ? [] : [`This model takes no images. Saved to ${v.path}`];
      return { content: [{ type: 'text', text: [head, ...where, ...words].join('\n') }, ...image], details: details({ counted: true, sent, shot: s.shots }) };
    } finally { s.pending--; }
  }

  /** For the scorecard: images sent, their bytes, and each capture's time. */
  const stats = (ctx) => { const { shots, bytes, ms, refused, unchanged } = sessionOf(ctx); return { shots, left: MAX_SHOTS - shots, bytes, ms: [...ms], refused, unchanged }; };
  return { shoot, stats };
}
