'use strict';
// A port bound to several others ("bind" is a list): a memory controller's
// target socket with a port for each AXI bus in front of it.
const { test } = require('./harness');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const core = require('../lib/platform/core');
const connect = require('../lib/platform/connect');
const modules = require('../lib/platform/modules');
const rs = require('../lib/platform/restructure');
const jsonedit = require('../lib/platform/jsonedit');
const dataflow = require('../lib/platform/dataflow');

const gen = (bus, address) => ({ type: 'traffic_gen', dylib: 'perf', params: { address, size: '0x1000000' }, ports: { initiator_socket: { bind: `${bus}.target_socket` } } });
const bus = () => ({ type: 'at_bus', dylib: 'perf', params: { clock_mhz: 250 } });
const PLATFORM = () => ({
  schemaVersion: '0.2', name: 'mau', modules: {
    a: gen('axi0', '0x0'), b: gen('axi1', '0x1000000'), c: gen('axi2', '0x2000000'),
    axi0: bus(), axi1: bus(), axi2: bus(),
    mau: { type: 'at_bus', dylib: 'perf', params: { topology: 'crossbar' },
      ports: { target_socket: { address: '0x0', size: '0x40000000', relative_addresses: false, bind: ['axi0.initiator_socket', 'axi1.initiator_socket', 'axi2.initiator_socket'] } } },
    ddr: { type: 'dram_ctrl', dylib: 'perf', ports: { target_socket: { address: '0x0', size: '0x40000000', bind: 'mau.initiator_socket' } } },
  } });
const text = (d) => JSON.stringify(d, null, 2) + '\n';
const applied = (t, e) => JSON.parse(jsonedit.apply(t, e));

test('several bindings: the Lua has them in one string, and the analysis sees each', () => {
  const d = PLATFORM();
  const lua = core.generate(d);
  assert.ok(lua.includes('target_socket = {address = 0x0, size = 0x40000000, relative_addresses = false, bind = "&axi0.initiator_socket;&axi1.initiator_socket;&axi2.initiator_socket"};'), lua);
  assert.strictEqual(lua.split('axi0.initiator_socket').length - 1, 1);
  const a = core.analyze(d);
  assert.deepStrictEqual(a.problems, []);
  // The MAU's window is on each of the three buses.
  assert.deepStrictEqual(a.memoryMap.filter((r) => r.instance === 'mau').map((r) => r.bus).sort(), ['axi0', 'axi1', 'axi2']);
  // b reaches the DDR through its own bus and the MAU, and the DDR is reached from all three.
  const reach = dataflow.reachFrom(a, 'b')[0];
  assert.strictEqual(reach.bus, 'axi1');
  assert.deepStrictEqual(reach.targets.map((t) => t.base), ['mau', 'ddr']);
  assert.deepStrictEqual(dataflow.reachedBy(a, 'ddr').map((w) => w.initiators[0].base).sort(), ['a', 'b', 'c']);
  // One name in a list is the same as a plain bind.
  const one = PLATFORM(); one.modules.mau.ports.target_socket.bind = ['axi0.initiator_socket'];
  assert.ok(core.generate(one).includes('bind = "&axi0.initiator_socket"};'));
  // The platforms that ship are written as before.
  const u = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'mau-sysbus.platform.json'), 'utf8'));
  assert.ok(!core.generate(u).includes(';&'));
});

test('several bindings: inside a subsystem the names are resolved one by one', () => {
  const d = PLATFORM();
  d.modules.mem = { type: 'Container', modules: { mau: d.modules.mau, ddr: d.modules.ddr } };
  delete d.modules.mau; delete d.modules.ddr;
  assert.deepStrictEqual(core.modulesOf(d)['mem.mau'].ports.target_socket.bind, ['axi0.initiator_socket', 'axi1.initiator_socket', 'axi2.initiator_socket']);
  assert.ok(core.generate(d).includes('bind = "&platform.axi0.initiator_socket;&platform.axi1.initiator_socket;&platform.axi2.initiator_socket"'));
  assert.deepStrictEqual(core.analyze(d).problems, []);
});

test('several bindings: the socket lists each, and one can be taken away or added', () => {
  const d = PLATFORM(); const t = text(d);
  const own = connect.declared(d, 'mau');
  assert.deepStrictEqual(own.map((x) => [x.bind, x.item, x.of]), [['axi0.initiator_socket', 0, 3], ['axi1.initiator_socket', 1, 3], ['axi2.initiator_socket', 2, 3]]);
  assert.strictEqual(connect.declared(d, 'ddr')[0].item, undefined);
  assert.deepStrictEqual(connect.incoming(d, 'axi1').map((x) => [x.from, x.key, x.item]), [['b', 'initiator_socket', undefined], ['mau', 'target_socket', 1]]);
  // Without the middle one the list has two; without one more it is a plain bind; without the last the entry goes.
  const d2 = applied(t, connect.unbindEdit(t, own[1]));
  assert.deepStrictEqual(d2.modules.mau.ports.target_socket, { address: '0x0', size: '0x40000000', relative_addresses: false, bind: ['axi0.initiator_socket', 'axi2.initiator_socket'] });
  const t2 = text(d2);
  const d3 = applied(t2, connect.unbindEdit(t2, connect.declared(d2, 'mau')[0]));
  assert.strictEqual(d3.modules.mau.ports.target_socket.bind, 'axi2.initiator_socket');
  const t3 = text(d3);
  assert.deepStrictEqual(Object.keys(applied(t3, connect.unbindEdit(t3, connect.declared(d3, 'mau')[0])).modules.mau.ports || {}), []);
  // Adding: to a plain bind (it becomes a list), to a list, and not twice.
  assert.deepStrictEqual(applied(t3, connect.addBindEdit(t3, 'mau', 'target_socket', 'axi0.initiator_socket')).modules.mau.ports.target_socket.bind, ['axi2.initiator_socket', 'axi0.initiator_socket']);
  assert.deepStrictEqual(applied(t2, connect.addBindEdit(t2, 'mau', 'target_socket', 'axi1.initiator_socket')).modules.mau.ports.target_socket.bind, ['axi0.initiator_socket', 'axi2.initiator_socket', 'axi1.initiator_socket']);
  assert.strictEqual(connect.addBindEdit(t2, 'mau', 'target_socket', 'axi2.initiator_socket'), undefined);
  // A list written one name a line stays that way.
  const added = jsonedit.apply(t2, connect.addBindEdit(t2, 'mau', 'target_socket', 'axi1.initiator_socket'));
  assert.ok(/"bind": \[\n\s+"axi0\.initiator_socket",\n\s+"axi2\.initiator_socket",\n\s+"axi1\.initiator_socket"\n\s+\]/.test(added), added);
});

test('several bindings: deleting a bus takes its place out of the list, not the whole port', () => {
  const d = PLATFORM(); const t = text(d);
  const plan = modules.deletePlan(d, 'axi1');
  assert.deepStrictEqual(plan.bindings.map((b) => [b.module, b.port, b.bind, b.items]), [['b', 'initiator_socket', 'axi1.target_socket', undefined], ['mau', 'target_socket', 'axi1.initiator_socket', [1]]]);
  const after = JSON.parse(modules.deleteModuleText(t, 'axi1', plan));
  assert.strictEqual(after.modules.axi1, undefined);
  assert.deepStrictEqual(after.modules.mau.ports.target_socket.bind, ['axi0.initiator_socket', 'axi2.initiator_socket']);
  assert.strictEqual(after.modules.mau.ports.target_socket.address, '0x0');
  assert.deepStrictEqual(Object.keys(after.modules.b.ports || {}), []);
  // Deleting the MAU: the DDR's binding to it goes, as before.
  const p2 = modules.deletePlan(d, 'mau');
  assert.deepStrictEqual(p2.bindings.map((b) => b.module), ['ddr']);
});

test('several bindings: grouping modules rewrites the names in the list', () => {
  const d = PLATFORM(); const t = text(d);
  const plan = rs.groupPlan(d, ['axi0', 'axi1', 'a', 'b'], 'front');
  const after = JSON.parse(rs.groupText(t, plan));
  assert.deepStrictEqual(after.modules.mau.ports.target_socket.bind, ['front.axi0.initiator_socket', 'front.axi1.initiator_socket', 'axi2.initiator_socket']);
  assert.deepStrictEqual(core.analyze(after).problems, []);
  assert.strictEqual(core.generate(after).includes('bind = "&front.axi0.initiator_socket;&front.axi1.initiator_socket;&axi2.initiator_socket"'), true);
});

test('several bindings: the platform schema takes a name or a list of names', () => {
  let Ajv;
  try { Ajv = require('ajv'); } catch (e) { return; }
  const validate = new Ajv({ allErrors: true, strict: false }).compile(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'schemas', 'qbox-platform.schema.json'), 'utf8')));
  assert.ok(validate(PLATFORM()), JSON.stringify(validate.errors));
  const bad = PLATFORM(); bad.modules.mau.ports.target_socket.bind = [];
  assert.ok(!validate(bad));
  const twice = PLATFORM(); twice.modules.mau.ports.target_socket.bind = ['axi0.initiator_socket', 'axi0.initiator_socket'];
  assert.ok(!validate(twice));
});

test('several bindings: the platform view lists each with its own Disconnect, and draws the bus as fed by all', () => {
  const view = require('../lib/webview/view');
  const d = PLATFORM();
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'qbox-catalog.json'), 'utf8'));
  const a = core.analyze(d, { catalog });
  const forms = require('../lib/platform/params').moduleForms(d, a, catalog);
  const connections = new Map([...forms.keys()].map((b) => [b, connect.portRows(d, catalog, b)]));
  const html = view.render(d, a, 'N', 'x', undefined, forms, { connections });
  for (const i of [0, 1, 2]) assert.ok(new RegExp(`class="unbind x"[^>]*data-key="target_socket"[^>]*data-item="${i}"`).test(html), 'item ' + i);
  assert.ok(/class="unbind x"[^>]*data-key="initiator_socket"[^>]*data-item=""/.test(html));
  assert.ok(html.includes('from axi0, axi1, axi2') || /from 3 buses|from axi0/.test(html), 'fed by the three buses');
});
