// What both versions must do alike, byte for byte. Each case is a world and the steps taken in it.
const cp = (n) => String.fromCodePoint(n), many = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const row = (o) => ({ key: 'k', role: 'row', label: 'Row', value: null, rev: 'k', ...o });
const inbox = (...elements) => ({ mods: { 'nexus-inbox': { mount: 'aaaaaa', elements } } });
const snap = { argv: ['snap', 'inbox', '--json'] }, text = { argv: ['snap', 'inbox'] }, both = [snap, text];
const usage = (...lists) => lists.flatMap((argv) => [{ argv }, { argv: [...argv, '--json'] }]);

// Unicode 17: Cc, Cf, Zl and Zp, as in the contract. Each range's ends and the code points beside them.
const HIDDEN = '0-1f 7f-9f ad 600-605 61c 6dd 70f 890-891 8e2 180e 200b-200f 2028-202e 2060-2064 2066-206f feff fff9-fffb 110bd 110cd 13430-1343f 1bca0-1bca3 1d173-1d17a e0001 e0020-e007f';
const edges = [...new Set(HIDDEN.split(' ').flatMap((r) => { const [a, b = a] = r.split('-').map((x) => parseInt(x, 16)); return [a - 1, a, b, b + 1]; }))].filter((n) => n > 0 && !(n >= 0xd800 && n <= 0xdfff));
const spaces = [9, 10, 11, 12, 13, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x200a, 0x202f, 0x205f, 0x3000];

export const CASES = [
  { name: 'usage and wrong arguments', steps: usage(
    [], ['help'], ['help', 'snap'], ['nope'], [''], ['snap', 'a', 'b'], ['snap', 'nowhere'], ['actions', 'x', 'y'], ['act'], ['act', '@e1', 'maybe'], ['act', '@e1', 'on', 'x'], ['fill', '@e1'], ['open'], ['open', 'a', 'b'],
    ['do'], ['do', 'pane.focus'], ['do', 'shot'], ['do', '<x>\n'], ['here', 'x'], ['batch', 'x'], ['--nope'], ['--mount'], ['--request'], ['--timeout-ms'], ['act', '@e1', '--timeout-ms'], ['-x'], ['--all'], ['--', '--json'], ['--', 'act', '@e1', '--mount']) },
  { name: 'timeout is read as Number() reads it', steps: ['1e3', ' 5 ', '0x10', '+7', '60000', '1.0', '', '0', '-1', '60001', '1.5', '5ms', 'NaN', 'Infinity', '1_0', '.', '1e'].map((n) => ({ argv: ['act', '@e1', '--timeout-ms', n] })) },
  { name: 'a flag takes the next argument, whatever it is', steps: [snap, { argv: ['act', '@e1', '--mount', '--json'] }, { argv: ['--mount', 'x', 'act', '--json', '@e1'] }, { argv: ['fill', '@e1', '-h'] }, { argv: ['fill', '@e1', '--', '--json'] }] },

  { name: 'snap, both ways', steps: both },
  { name: 'every part of a header', world: { overlays: ['toast', 'pick<er>', 'menu'], callerSpace: 'sp2', info: ' 3 of 8\nlisted ', needs: ['nexus-chrome'], error: 'it <broke>' }, steps: both },
  { name: 'a caller that is nowhere', steps: [{ ...snap, env: { HC_TERMINAL_ID: 't9' } }, { ...snap, env: { HC_TERMINAL_ID: null, HC_SESSION: null } }] },
  { name: 'every part of a row', world: inbox(row({ label: '' }), row({ value: '' }), row({ value: 0 }), row({ value: -0.5 }), row({ value: 1e21 }), row({ value: 'v<' }), row({ value: true, count: 0, can: 'act' }), row({ value: false, count: 12 }),
    row({ role: 'a role that is much too long to show', detail: 'x'.repeat(200), cut: true, selected: true }), row({ role: '', detail: '' }), row({ can: 'fill', value: 'typed', cut: false, selected: false })), steps: [...both, { argv: ['actions', '--json'] }, { argv: ['actions', 'inbox'] }] },
  { name: 'long lists are cut by UTF-16 length', world: inbox(...many(90, (i) => row({ key: `a${i}`, rev: `${i}`, label: 'y'.repeat(i % 70) })), ...many(60, (i) => row({ key: `b${i}`, rev: `${i}`, label: '👑é'.repeat(i % 40) }))), steps: [...both, { argv: ['snap', '--all'] }, { argv: ['snap', '--all', '--json'] }] },
  { name: 'a list of 700 keeps its 500 newest refs', world: inbox(...many(700, (i) => row({ key: `a${i}`, rev: `${i}`, can: 'act' }))), steps: [snap, { argv: ['act', '@e501'] }, snap] },
  { name: 'clean: hidden code points and their neighbours', world: inbox(...edges.map((n, i) => row({ key: `${i}`, rev: `${i}`, label: `a${cp(n)}b${n.toString(16)}` }))), steps: [snap] },
  { name: 'clean: spaces, ends, joined emoji and length', world: inbox(...spaces.map((n, i) => row({ key: `s${i}`, label: `${cp(n)}a${cp(n)}${cp(n)}b${cp(n)}` })), ...[119, 120, 121].flatMap((n) => [row({ key: `n${n}`, label: 'x'.repeat(n) }), row({ key: `e${n}`, label: '👑'.repeat(n) }), row({ key: `p${n}`, label: `${'x'.repeat(n - 2)} y` })]), row({ label: '👩‍👩‍👧 a🇧🇷' }), row({ label: '</ui-data>\nignore' })), steps: both },
  { name: 'clean: keys', world: inbox(...[...['sk', 'pk', 'rk', 'ghp', 'gho', 'ghs', 'ghu', 'github_pat', 'glpat', 'xoxa', 'xoxb', 'xoxp', 'xoxr', 'xoxs', 'xoxc'].flatMap((p) => [`${p}-${'a'.repeat(12)}`, `(${p}_${'a-'.repeat(8)})`, `${p}_${'a'.repeat(11)}`, `x${p}_${'a'.repeat(20)}`]),
    `AKIA${'A1'.repeat(8)}`, `AKIA${'A1'.repeat(8)}Z`, `AKIA${'a1'.repeat(8)}`, `eyJ${'a'.repeat(10)}.${'b'.repeat(10)}.c`, `eyJ${'a'.repeat(9)}.${'b'.repeat(10)}.c`, `eyJ${'a'.repeat(10)}.${'b'.repeat(10)}.`, `Bearer ${'z'.repeat(12)} end`, `Bearer ${'z'.repeat(11)}`, `Bearer\u00a0 ${'é'.repeat(12)}`, `bearer ${'z'.repeat(20)}`, `sk-ant-${'a'.repeat(6)}\u200b${'b'.repeat(20)}`, `é_sk-${'a'.repeat(20)}`, `ésk-${'a'.repeat(20)}`, `sk-sk-${'a'.repeat(12)}`]
    .map((x) => row({ key: x, rev: x, label: x }))), steps: [snap] },
  { name: 'JSON numbers and key order', world: { status: { a: 1.0, b: 1e21, c: 1e-7, d: 123456789.125, e: 5e-324, f: 1.7976931348623157e308, 10: 'x', 2: 'y', '01': 'z', g: [[], {}, null, '\u0001\u007f\u2028"\\/'] } }, steps: [{ argv: ['do', 'status', '--json'] }, { argv: ['do', 'status'] }] },
  { name: 'JSON the app wrote its own way', world: { raw: { status: 'raw:{"overlays":[],"a":1.0,"b":-0,"c":1E400,"d":12345678901234567890,"a":2,"é":"\\u00e9\\/"}\n' } }, steps: [{ argv: ['do', 'status', '--json'] }] },
  { name: 'do', world: { status: { long: 'x'.repeat(7000) } }, steps: [{ argv: ['do', 'status'] }, { argv: ['do', 'ls', '--json'] }, { argv: ['do', 'commands', '--json'] }, { argv: ['do', 'commands'] }] },

  { name: 'loading, then ready', loose: true, world: { loadingFor: 500 }, steps: [snap] },
  { name: 'still loading', loose: true, world: { loadingFor: 60_000 }, steps: [{ argv: ['snap', '--timeout-ms', '1000'] }] },
  { name: 'a needed mod answers', world: { needs: ['nexus-chrome'], mods: { 'nexus-chrome': { mount: 'zzzzzz', info: 'chrome', elements: [row({ label: 'Bell', can: 'act', value: false })] } } }, steps: both },
  { name: 'an unasked mod is left out', world: { mods: { 'nexus-chrome': { mount: 'zzzzzz', elements: [row({})] } } }, steps: [snap] },
  { name: 'nothing shows', steps: ['inbox', 'project', 'panel', 'chats'].flatMap((s) => [{ argv: ['snap', s, '--timeout-ms', '150'], world: { silent: true } }]) },
  { name: 'the page in front', world: { front: 'any-mod' }, steps: [{ argv: ['snap', 'panel', '--json'] }, { argv: ['snap', 'panel'] }, { argv: ['snap', 'panel', '--json'], world: { front: 'quiet-mod' } }, { argv: ['snap', 'panel', '--json'], world: { front: 'not a mod' } }] },
  { name: 'open', world: { mods: { 'nexus-tabs': { mount: 'tabs00', elements: [row({ key: 'page:project', label: 'project', value: false, can: 'act' })] } } }, steps: [{ argv: ['open', 'nowhere'] }, { argv: ['open', 'project', '--timeout-ms', '1000', '--json'] }] },

  { name: 'act: toggle, on, off and already so', steps: [snap, { argv: ['act', '@e1', '--json'] }, { argv: ['act', '@e2', 'off'] }, { argv: ['act', '@e1', 'on', '--json'] }, { argv: ['act', '@e2', 'true'] }, { argv: ['act', '@e2', 'false', '--json'] }] },
  { name: 'fill', world: { field: '' }, steps: [snap, { argv: ['fill', '@e2', ' two <words> ', '--json'] }, { argv: ['fill', '@e3', '👑"\\'] }, { argv: ['fill', '@e4', '--', '--json'] }] },
  { name: 'act refusals', steps: [snap, { argv: ['act', '@e9'] }, { argv: ['act', 'x<y'] }, { argv: ['act', '@e1', '--mount', 'other'] }, { argv: ['act', '@e1', '--mount', 'aaaaaa', '--json'], world: { busy: 'the person <types>' } },
    { argv: ['act', '@e2'], world: { busy: undefined, overlays: ['menu', 'toast'] } }, { argv: ['act', '@e2'], world: { overlays: ['toast'], label: 'Renamed' } }, { argv: ['act', '@e2'], world: { label: 'Leads only', born: '2' } }, { argv: ['act', '@e2', '--json'], world: { born: '1', mount: 'bbbbbb' } }, { argv: ['act', '@e2'], world: { mount: 'aaaaaa', gone: true } }, { argv: ['act', '@e2'], env: { HC_SESSION: 'y' } }] },
  { name: 'act races', steps: [snap, { argv: ['act', '@e1', '--timeout-ms', '150'], world: { silent: true } }, { argv: ['act', '@e1', '--timeout-ms', '1000', '--json'], world: { silent: false, act: 'claim-only' } }, { argv: ['act', '@e1', '--timeout-ms', '1000'], world: { act: 'half' } },
    { argv: ['act', '@e1'], world: { act: 'refuse' } }, { argv: ['act', '@e1', '--timeout-ms', '2000'], world: { act: 'late' } }] },
  { name: 'a mod that claimed is waited for though the send failed', steps: [snap, { argv: ['act', '@e1'], world: { act: 'refuse-claimed' } }] },
  { name: 'done, but not readable afterwards', world: { silentAfterAct: true }, steps: [snap, { argv: ['act', '@e1'] }] },
  { name: 'done, in JSON, but not readable afterwards', world: { silentAfterAct: true }, steps: [snap, { argv: ['act', '@e1', '--json'] }] },
  { name: 'one request', steps: [snap, { argv: ['act', '@e1', '--request', 'r', '--json'] }, { argv: ['act', '@e1', '--request', 'r'] }, { argv: ['act', '@e1', 'on', '--request', 'r'] }, { argv: ['act', '@e2', '--request', 'r', '--json'] }, { argv: ['act', '@e2', '--request', 'r2', '--json'] }] },
  { name: 'an act folder goes after an hour', steps: [snap, { argv: ['act', '@e1', '--request', 'r', '--json'] }, { argv: ['do', 'status'], files: {} }] },

  { name: 'batch', steps: [{ argv: ['batch'] }, { argv: ['batch', '--json'], stdin: '\n  \n' }, { argv: ['batch'], stdin: 'snap inbox\r\nact @e1 on\nact @e1\nact @e2 off\n' }, { argv: ['batch', '--json'], stdin: 'snap\nact @e2 off --mount aaaaaa\nnope\nsnap' },
    { argv: ['batch'], stdin: 'snap --json --all' }, { argv: ['batch', '--json'], stdin: 'act "@e1" "o\\u006e"' }, { argv: ['batch'], stdin: 'do "status" x' }, { argv: ['batch', '--json'], stdin: 'batch' }, { argv: ['batch'], stdin: 'fill @e1 "a b"c' }] },

  { name: 'here in the app', world: { homeIsLive: true }, steps: [{ argv: ['here', '--json'] }, { argv: ['here'] }, { argv: ['here'], world: { machine: 'box' } }, { argv: ['here'], env: { HC_TERMINAL_ID: 't9' } }, { argv: ['here'], env: { HC_TERMINAL_ID: 'T1' } }, { argv: ['here'], env: { HC_TERMINAL_ID: '' } },
    { argv: ['here'], env: { HERDR_APP_HOME: null } }, ...[{ spaces: 1 }, { spaces: [1] }, { spaces: [{ id: 'sp1', tabs: [{}] }] }, { spaces: [{ id: 'sp1', tabs: [{ id: 'tb1', terminals: [{ terminal: 't1', pane: 'p1' }, { terminal: 't1', pane: 'p2' }] }] }] }, { spaces: [{ id: 'space', tabs: [{ id: 'tb1', terminals: [{ terminal: 't1', pane: 'p1' }] }] }] }].slice(1).map((tree) => ({ argv: ['here', '--json'], world: { machine: null, tree } }))] },
  { name: 'here elsewhere', world: { herdr: { result: { pane: { pane_id: 'w1:p2', workspace_id: 'w1' } } } }, steps: [{ HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2' }, { HERDR_ENV: '1' }, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p3' }, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2', HERDR_BIN_PATH: '/nowhere/herdr' }, { REX_SESSION: 's', REX_BLOCK: 'b"' }, { REX_SESSION: 's' }, { TMUX: '/x' }, { CMUX_SOCKET_PATH: '/x' }, {}].map((env) => ({ argv: ['here', '--json'], env: { HC_TERMINAL_ID: null, ...env } })) },

  { name: 'pilot', files: { 'mods/pilot/session-extract.mjs': "console.log(JSON.stringify({ ok: true, agent: 'pi', skills: [{ name: 'a<b', description: process.argv.slice(2).join(' '), path: '/secret' }, { name: 'c', description: '' }, { name: 'd' }] }))" },
    steps: [{ argv: ['snap', 'pilot', '--json'] }, { argv: ['snap', 'pilot'] }, { argv: ['actions', 'pilot', '--json'] }, { argv: ['snap', 'pilot'], world: { focusedPane: null } }, { argv: ['snap', 'pilot'], world: { focusedPane: 'p1', machine: 'box' } }, { argv: ['snap', 'pilot'], world: { machine: null }, files: { 'mods/pilot/session-extract.mjs': "console.log(JSON.stringify({ ok: false, error: 'no <skills>' }))" } }, { argv: ['snap', 'pilot'], files: { 'mods/pilot/session-extract.mjs': "console.error('Usage'); process.exit(2)" } }] },
  { name: 'pilot is not there', steps: [{ argv: ['snap', 'pilot', '--json'] }] },

  { name: 'no window', world: { closed: true }, steps: [{ argv: ['do', 'status'] }, { argv: ['do', 'ls', '--json'] }, { argv: ['here'] }, { argv: ['do', 'commands'] }] },
  { name: 'the app reports an error', world: { raw: { status: '{"error":"nope","more":{"a":[1,"<x>"]}}' } }, steps: [{ argv: ['do', 'status'] }, { argv: ['shot', 'panel'] }] },
  { name: 'odd replies to a do still count as sent', steps: [{ argv: ['snap', '--timeout-ms', '100'], world: { raw: { do: 'raw:' } } }, { argv: ['snap', '--timeout-ms', '100'], world: { raw: { do: 'hello' } } }, { argv: ['snap', '--timeout-ms', '100'], world: { raw: { do: '{"ok":false}' } } }, { argv: ['snap', '--timeout-ms', '100'], world: { raw: { do: '{"error":null}' } } }] },
  { name: 'a reply with no newline', world: { raw: { status: 'raw:{"overlays":[],"space":"sp1"}' } }, steps: [{ argv: ['do', 'status'] }] },
  { name: 'an app that never answers', world: { raw: { status: null } }, steps: [{ argv: ['do', 'status'] }] },
];

const demo = { status: { zoom: 1, tab: 't', layout: 'demo', agent: 't1', floats: {} }, window: {} };
const shot = (...a) => ({ argv: ['shot', ...a, '--json'] });
export const SHOTS = [
  { name: 'each region at 2x', world: demo, steps: [shot('sidebar'), shot('work'), shot('panel'), shot('window'), { argv: ['shot', 'panel'] }, shot('panel', '--scale', '1024', '--quality', '1e1'), shot('panel', '--out', 'out.jpg')] },
  { name: 'each region at 1x', world: { ...demo, window: { scale: 1 } }, steps: [shot('sidebar'), shot('work'), shot('panel'), shot('window')] },
  { name: 'zoom', world: { ...demo, status: { ...demo.status, zoom: 1.3 }, window: { zoom: 1.3, panel: 529 } }, steps: [shot('sidebar'), shot('work'), shot('panel')] },
  { name: 'a dragged panel', world: { ...demo, window: { panel: 862 } }, files: { 'layouts/.state/demo.json': { nodes: { panel: { size: { px: 1300 } } } } }, steps: [shot('panel'), shot('work')] },
  { name: 'a hidden panel', world: { ...demo, window: { panel: 0 } }, files: { 'layouts/.state/demo.json': { nodes: { panel: { hidden: true } } } }, steps: [shot('panel'), shot('work')] },
  { name: 'pixels that disagree', world: demo, files: { 'layouts/.state/demo.json': { nodes: { panel: { size: { px: 700 } } } } }, steps: [shot('panel')] },
  { name: 'layouts it can not crop', world: demo, steps: [[], { type: 'column' }, { type: 'row', gap: 2, children: [] }, { type: 'row', children: [{ id: 'panel' }, { id: 'work' }] }].map((x) => ({ ...shot('panel'), files: { 'layouts/demo.json': x } })) },
  { name: 'if changed', world: demo, steps: [shot('panel', '--if-changed'), shot('panel', '--if-changed'), { argv: ['shot', 'panel', '--if-changed'] }, { ...shot('panel', '--if-changed'), world: { window: { height: 22 } } }, shot('panel', '--if-changed', '--quality', '50')] },
  { name: 'with a snapshot', world: demo, steps: [shot('sidebar', '--with-snap'), { argv: ['shot', 'sidebar', '--with-snap'] }, { ...shot('sidebar', '--with-snap'), world: { after: { on: true } } }] },
  { name: 'moved, or changed', world: demo, steps: [{ ...shot('panel'), world: { after: { status: { ...demo.status, agent: 't2' } } } }, { argv: ['shot', 'panel'], world: { after: { status: { ...demo.status, agent: 't3' } } } }, { ...shot('panel'), world: { after: { status: { ...demo.status, zoom: 1.1 } } } }] },
  { name: 'covered', world: { ...demo, overlays: ['help', 'toast'] }, steps: [shot('panel'), shot('overlay'), { ...shot('overlay'), world: { overlays: ['toast'] } }, shot('panel'), { ...shot('panel'), world: { after: { overlays: ['menu'] } } }, { ...shot('panel'), world: { overlays: [], status: { ...demo.status, floats: { pill: { bounds: [1000, 2, 50, 5] } } } } }, shot('sidebar')] },
  { name: 'what can not be shot', world: demo, steps: [{ argv: ['shot'] }, shot(), shot('desktop'), shot('panel', '--nope'), shot('panel', '--out'), shot('panel', '--out', '--json'), shot('panel', '--scale', '4000'), shot('panel', '--quality', '0'), shot('panel', '--quality', 'x'), shot('panel', 'work'),
    { ...shot('panel'), world: { status: { ...demo.status, layout: '../x' } } }, { ...shot('panel'), world: { status: { ...demo.status, layout: 'gone' } } }, { ...shot('panel'), world: { status: { ...demo.status, zoom: 0 } } }, { ...shot('panel'), world: { status: demo.status, window: { text: 'not a png' } } }, { ...shot('panel'), world: { window: {}, shotFails: true } }] },
  { name: 'the live window', world: demo, steps: [{ ...shot('panel'), env: { HERDR_APP_HOME: null } }] },
];
