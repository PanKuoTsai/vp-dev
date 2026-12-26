'use strict';
const { test } = require('./harness');
const assert = require('assert');
const so = require('../lib/sim/startoptions');
const menu = require('../lib/menu');

test('start options: what is on offer depends on where QBox runs, on the checkpoints and on the experimental setting', () => {
  const ids = (o) => so.choices(o).map((c) => c.id);
  assert.deepStrictEqual(ids({}), ['debug', 'trace', 'profile', 'ftrace', 'deterministic']);
  assert.deepStrictEqual(ids({ checkpoints: 2 }), ['debug', 'trace', 'profile', 'ftrace', 'deterministic', 'checkpoint']);
  assert.deepStrictEqual(ids({ checkpoints: 2, experimental: true }), ['debug', 'trace', 'profile', 'ftrace', 'deterministic', 'checkpoint', 'openocd']);
  // On a simulation host there are no checkpoints and no OpenOCD port.
  assert.deepStrictEqual(ids({ local: false, checkpoints: 2, experimental: true }), ['debug', 'trace', 'profile', 'ftrace', 'deterministic']);
  assert.ok(so.choices({ checkpoints: 3 }).find((c) => c.id === 'checkpoint').description.includes('3 saved'));
  for (const c of so.choices({ checkpoints: 1, experimental: true })) assert.ok(c.label && c.description, c.id);
});

test('start options: a remembered selection keeps only what is still on offer; two debug ports are refused', () => {
  const offered = so.choices({});
  assert.deepStrictEqual(so.remembered(['debug', 'checkpoint', 'profile', 'gone'], offered), ['debug', 'profile']);
  assert.deepStrictEqual(so.remembered(undefined, offered), []);
  assert.deepStrictEqual(so.remembered('debug', offered), []);
  assert.strictEqual(so.problem(['debug', 'profile', 'ftrace', 'trace', 'checkpoint']), '');
  assert.match(so.problem(['openocd', 'debug']), /not both/);
  assert.strictEqual(so.problem(['openocd', 'profile']), '');
});

test('menu: two ways to start, the performance group first, experimental features only with the setting', () => {
  const titles = menu.titlesFrom(require('../package.json'));
  const groups = menu.visible({}, titles);
  assert.strictEqual(groups[0].id, 'performance');
  assert.deepStrictEqual(groups[0].items.map((i) => i.command), ['vpStudio.perf.run', 'vpStudio.perf.sweep', 'vpStudio.perf.study', 'vpStudio.perf.findLimit', 'vpStudio.perf.minimize', 'vpStudio.perf.sensitivity', 'vpStudio.perf.uncertainty', 'vpStudio.perf.calibrate', 'vpStudio.perf.newSweep', 'vpStudio.perf.newStudy', 'vpStudio.perf.open', 'vpStudio.perf.compare', 'vpStudio.perf.comparePlatforms', 'vpStudio.perf.history', 'vpStudio.perf.report', 'vpStudio.perf.saveBaseline', 'vpStudio.perf.createExample', 'vpStudio.perf.fromTable', 'vpStudio.perf.toTable', 'vpStudio.axiTrace.convert', 'vpStudio.perf.withTraffic']);
  const sim = groups.find((g) => g.id === 'simulation').items.map((i) => i.command);
  assert.deepStrictEqual(sim.filter((c) => /^vpStudio\.start/.test(c)), ['vpStudio.start', 'vpStudio.startWith']);
  assert.strictEqual(titles['vpStudio.startWith'].title, 'Start Simulation with Options…');
  const all = (ctx) => menu.visible(ctx, titles).flatMap((g) => g.items.map((i) => i.command));
  for (const c of ['vpStudio.thirdPartyDebuggers', 'vpStudio.importIpxact']) {
    assert.ok(!all({}).includes(c) && all({ 'vpStudio.experimental': true }).includes(c), c);
  }
  // The former start commands stay (key bindings, the tutorial) but are in no menu.
  const pkg = require('../package.json');
  const known = pkg.contributes.commands.map((c) => c.command);
  for (const c of ['vpStudio.startDebug', 'vpStudio.startTrace', 'vpStudio.startProfile', 'vpStudio.startFtrace', 'vpStudio.startOpenOcd', 'vpStudio.startFromCheckpoint']) {
    assert.ok(known.includes(c) && !menu.commands().includes(c), c);
  }
  // The command palette hides the experimental ones without the setting.
  const pal = pkg.contributes.menus.commandPalette;
  for (const c of ['vpStudio.startOpenOcd', 'vpStudio.thirdPartyDebuggers', 'vpStudio.importIpxact']) {
    assert.strictEqual((pal.find((x) => x.command === c) || {}).when, 'vpStudio.experimental', c);
  }
  assert.strictEqual(pkg.contributes.configuration.properties['vpStudio.experimental'].default, false);
});
