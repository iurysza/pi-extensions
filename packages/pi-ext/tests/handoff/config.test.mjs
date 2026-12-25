import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { discoverAndLoadExtensions } from '@earendil-works/pi-coding-agent';
import { fixture } from '../../../herdr-ui/tests/fixtures.mjs';

// Pi's own jiti, as in vcc-sections.test.mjs.
const piEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const { createJiti } = createRequire(piEntry)('jiti');
const {
  DEFAULT_HANDOFF_CONFIG, hasHandoffOverrides, loadHandoffConfig, parseHandoffArgs, resetHandoffConfig, updateHandoffConfig, writeHandoffConfig,
} = await createJiti(import.meta.url).import('../../extensions/handoff/config.ts');

const user = text => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1 } });
const models = [
  { provider: 'p', id: 'one', name: 'One' }, { provider: 'p', id: 'two', name: 'Two' }, { provider: 'q', id: 'three', name: 'Three' },
];

/** Runs /handoff in a folder of its own, so artifacts never land in the repo. */
async function handoff(t, { config, catalog, args = 'keep going', onCustom, tool, branch = [user('Fix the crash')], git = false, model = { provider: 'p', id: 'one' } }) {
  const agentDir = mkdtempSync(join(tmpdir(), 'handoff-agent-'));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  const f = fixture(t, {}, { HC_TERMINAL_ID: 't1', PI_TASKS: 'off', PI_CODING_AGENT_DIR: agentDir, PI_HANDOFF_CONFIG: undefined });
  const loaded = await discoverAndLoadExtensions([resolve(import.meta.dirname, '../../extensions/handoff/index.ts')], resolve(import.meta.dirname, '../..'), agentDir);
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.getThinkingLevel = () => 'high';
  if (config) writeFileSync(join(agentDir, 'pi-handoff.json'), JSON.stringify(config));
  if (catalog) writeFileSync(join(agentDir, 'model-catalog.json'), JSON.stringify({ defaultModel: 'x', setupHint: '', entries: catalog }));
  // The fixture's PATH holds only fake multiplexers; keep them first.
  if (git) f.env.PATH += `:${process.env.PATH}`;
  if (git) execFileSync('git', ['init', '-q', '-b', 'toggle-branch', f.root]);
  const notes = [];
  let pickers = 0;
  const ctx = {
    cwd: f.root, hasUI: true, model, modelRegistry: { getAvailable: () => models },
    sessionManager: { getBranch: () => branch, getSessionFile: () => undefined, getSessionId: () => 'test-session', getHeader: () => undefined },
    ui: {
      notify: message => notes.push(message),
      custom: factory => { pickers++; return new Promise(done => onCustom(factory({ requestRender() {} }, { fg: (_c, s) => s, bold: s => s }, {}, done))); },
    },
  };
  const extension = loaded.extensions[0];
  const saved = { ...process.env };
  const cwd = process.cwd();
  for (const [key, value] of Object.entries(f.env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  process.chdir(f.root);
  try {
    if (tool) await extension.tools.get('handoff').definition.execute('id', tool, undefined, undefined, ctx);
    else await extension.commands.get('handoff').handler(args, ctx);
  } finally {
    process.chdir(cwd);
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
  const call = f.calls().find(x => x.args[0] === 'do');
  const argv = call ? JSON.parse(call.args[2]).argv : [];
  const flag = name => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  return { action: call?.args[1], model: flag('--model'), thinking: flag('--thinking'), prompt: argv.at(-1), pickers, notes, saved: existsSync(join(f.root, '.pi', 'handoffs')) };
}

test('missing, broken and invalid settings fall back per field', t => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'pi-handoff.json');
  assert.deepEqual(loadHandoffConfig(path), DEFAULT_HANDOFF_CONFIG);
  writeFileSync(path, '{ nope');
  assert.deepEqual(loadHandoffConfig(path), DEFAULT_HANDOFF_CONFIG);
  for (const maxWorkingFiles of [0, 51, 2.5, '5']) {
    writeHandoffConfig({ maxWorkingFiles, defaultPlacement: 'window', includeTasks: 'no', fixedModel: { provider: 'p' }, saveArtifact: false }, path);
    assert.deepEqual(loadHandoffConfig(path), { ...DEFAULT_HANDOFF_CONFIG, saveArtifact: false });
  }
});

test('settings survive updates, honour the environment path, and reset', t => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-config-'));
  t.after(() => { delete process.env.PI_HANDOFF_CONFIG; rmSync(dir, { recursive: true, force: true }); });
  process.env.PI_HANDOFF_CONFIG = join(dir, 'nested', 'custom.json');
  updateHandoffConfig({ defaultPlacement: 'tab' });
  const fixedModel = { provider: 'openrouter', model: 'a/b', thinking: 'high' };
  assert.deepEqual(updateHandoffConfig({ fixedModel }), { ...DEFAULT_HANDOFF_CONFIG, defaultPlacement: 'tab', fixedModel });
  assert.deepEqual(JSON.parse(readFileSync(process.env.PI_HANDOFF_CONFIG, 'utf8')), { defaultPlacement: 'tab', fixedModel });
  assert.deepEqual(readdirSync(join(dir, 'nested')), ['custom.json']);
  assert.equal(hasHandoffOverrides(), true);
  resetHandoffConfig();
  assert.equal(hasHandoffOverrides(), false);
});

test('placement flags override the default and leave the goal alone', () => {
  assert.deepEqual(parseHandoffArgs(' fix it ', 'split'), { placement: 'split', goal: 'fix it' });
  assert.deepEqual(parseHandoffArgs('fix it', 'tab'), { placement: 'tab', goal: 'fix it' });
  assert.deepEqual(parseHandoffArgs('--tab fix it', 'split'), { placement: 'tab', goal: 'fix it' });
  assert.deepEqual(parseHandoffArgs('--split', 'tab'), { placement: 'split', goal: '' });
  assert.deepEqual(parseHandoffArgs('--table of contents', 'split'), { placement: 'split', goal: '--table of contents' });
  assert.deepEqual(parseHandoffArgs('explain --tab', 'split'), { placement: 'split', goal: 'explain --tab' });
});

test('current uses the session model without a picker', async t => {
  const run = await handoff(t, { config: { modelSelection: 'current', defaultPlacement: 'tab' } });
  assert.deepEqual([run.action, run.model, run.thinking, run.pickers], ['tab.new', 'p/one', 'high', 0]);
  assert.match(run.prompt, /keep going/);
  const none = await handoff(t, { config: { modelSelection: 'current' }, model: null });
  assert.equal(none.model, undefined);
  assert.ok(none.action && none.action !== 'tab.new');
});

test('fixed uses its model, and asks with a warning when none is set', async t => {
  const run = await handoff(t, { config: { modelSelection: 'fixed', fixedModel: { provider: 'q', model: 'three' } } });
  assert.deepEqual([run.model, run.thinking, run.pickers], ['q/three', undefined, 0]);
  const unset = await handoff(t, { config: { modelSelection: 'fixed' }, onCustom: picker => picker.handleInput('\r') });
  assert.equal(unset.pickers, 1);
  assert.match(unset.notes[0], /none is chosen/);
});

test('ask lists the catalog first, then the other available models', async t => {
  let screen = '';
  const run = await handoff(t, {
    catalog: [{ nickname: 'n', provider: 'q', model: 'three', thinking: 'xhigh' }, { nickname: 'gone', provider: 'z', model: 'missing', thinking: 'low' }],
    onCustom: picker => { screen = picker.render(80).join('\n'); picker.handleInput('\r'); },
  });
  assert.deepEqual([run.model, run.thinking], ['q/three', 'xhigh']);
  assert.ok(screen.indexOf('Three') < screen.indexOf('One') && screen.includes('Two'));
  assert.doesNotMatch(screen, /missing/);
  const cancelled = await handoff(t, { onCustom: picker => picker.handleInput('\x1b') });
  assert.equal(cancelled.action, undefined);
});

test('the tool never opens a picker and follows the default placement', async t => {
  const run = await handoff(t, { config: { defaultPlacement: 'tab' }, tool: { goal: 'x' } });
  assert.deepEqual([run.action, run.model, run.pickers], ['tab.new', undefined, 0]);
  const split = await handoff(t, { config: { defaultPlacement: 'tab', modelSelection: 'current' }, tool: { goal: 'x', tab: false } });
  assert.notEqual(split.action, 'tab.new');
  assert.equal(split.model, 'p/one');
});

test('the artifact is saved only when enabled', async t => {
  const on = await handoff(t, { config: { modelSelection: 'current' } });
  const off = await handoff(t, { config: { modelSelection: 'current', saveArtifact: false } });
  assert.deepEqual([on.saved, off.saved], [true, false]);
});

test('git state and working files follow their settings', async t => {
  const read = path => ({ type: 'toolCall', id: path, name: 'read', arguments: { path } });
  const branch = [user('Fix the crash'), { type: 'message', message: { role: 'assistant', content: ['a.ts', 'b.ts', 'c.ts'].map(read), stopReason: 'toolUse', timestamp: 2 } }];
  const run = config => handoff(t, { branch, git: true, config: { modelSelection: 'current', ...config } });
  const files = prompt => prompt.match(/^- `?[abc]\.ts`?$/gm)?.length ?? 0;
  const all = await run({});
  assert.match(all.prompt, /Branch: toggle-branch/);
  assert.equal(files(all.prompt), 3);
  assert.equal(files((await run({ maxWorkingFiles: 2 })).prompt), 2);
  const none = await run({ includeGitState: false, includeWorkingFiles: false });
  assert.doesNotMatch(none.prompt, /toggle-branch/);
  assert.equal(files(none.prompt), 0);
});
