'use strict';
// Run with: node test/dataflow.test.js (every file: npm test)
const { test } = require('./harness');
const assert = require('assert');
const core = require('../lib/platform/core');
const dataflow = require('../lib/platform/dataflow');
const { load, catalog } = require('./helpers');

test('dataflow: what the CPUs reach and who reaches a device (Ubuntu example)', () => {
  const d = load();
  const a = core.analyze(d, { catalog });
  const r = dataflow.reachFrom(a, 'cpu');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].port, 'mem');
  assert.strictEqual(r[0].bus, 'router');
  assert.strictEqual(r[0].instances, 8);
  const uart = r[0].targets.find((t) => t.base === 'pl011_uart_0');
  assert.strictEqual(uart.start, 0x10000000n);
  assert.strictEqual(uart.end, 0x10000fffn);
  assert.ok(r[0].targets.find((t) => t.base === 'fallback_0').background);
  // Sorted by address.
  for (let i = 1; i < r[0].targets.length; i++) assert.ok(r[0].targets[i - 1].start <= r[0].targets[i].start);
  const by = dataflow.reachedBy(a, 'pl011_uart_0');
  assert.strictEqual(by.length, 1);
  assert.deepStrictEqual(by[0].path, ['router']);
  assert.deepStrictEqual(by[0].initiators.map((x) => `${x.base}.${x.port}×${x.count}`).sort(),
    ['cpu.mem×8', 'global_peripheral_initiator_arm_0.global_initiator×1', 'gpex_0.bus_master×1', 'load.initiator_socket×1']);
  assert.deepStrictEqual(dataflow.reachFrom(a, 'pl011_uart_0'), []);
  assert.ok(dataflow.hasDataFlow(a, 'router') && dataflow.hasDataFlow(a, 'cpu') && dataflow.hasDataFlow(a, 'pl011_uart_0'));
  assert.ok(!dataflow.hasDataFlow(a, 'charbackend_stdio_0'));
  assert.deepStrictEqual(dataflow.regionsByPort(a).get('pl011_uart_0.target_socket'), { start: 0x10000000n, size: 0x1000n, bus: 'router', priority: 0 });
});

test('dataflow: a router behind a router sees its window offset', () => {
  // Synthetic analysis: cpu -> top; top decodes sub at 0x4000_0000; sub decodes dev at 0x100.
  const a = {
    buses: ['top', 'sub'],
    connections: [{ from: 'cpu_0', fromBase: 'cpu', fromPort: 'mem', to: 'top', toPort: 'target_socket' }],
    memoryMap: [
      { instance: 'sub', base: 'sub', port: 'target_socket', bus: 'top', start: 0x40000000n, size: 0x1000000n, priority: 0 },
      { instance: 'dev', base: 'dev', port: 'target_socket', bus: 'sub', start: 0x100n, size: 0x100n, priority: 0 },
    ],
  };
  const t = dataflow.reachFrom(a, 'cpu')[0].targets;
  assert.deepStrictEqual(t.map((x) => [x.instance, x.start, x.depth]), [['sub', 0x40000000n, 0], ['dev', 0x40000100n, 1]]);
  const by = dataflow.reachedBy(a, 'dev');
  // sub has no initiator of its own; through top the CPU sees dev at window + 0x100.
  assert.strictEqual(by.length, 1);
  assert.deepStrictEqual(by[0].path, ['top', 'sub']);
  assert.strictEqual(by[0].start, 0x40000100n);
  assert.deepStrictEqual(by[0].initiators.map((x) => x.base), ['cpu']);
  // A loop of routers does not recurse forever.
  a.memoryMap.push({ instance: 'top', base: 'top', port: 'target_socket', bus: 'sub', start: 0n, size: 0x10n, priority: 0 });
  assert.ok(dataflow.reachFrom(a, 'cpu')[0].targets.length < 20);
});

test('dataflow: route of a transaction, from the trace initiator name to the device', () => {
  const d = load();
  const a = core.analyze(d);
  const t = dataflow.routeTable(a);
  assert.deepStrictEqual(t.inst.cpu_3, ['cpu', 3]);
  assert.deepStrictEqual(t.inst.pl011_uart_0, ['pl011_uart_0', null]);
  assert.deepStrictEqual(t.regions['pl011_uart_0.target_socket'].ways[0].path, ['router']);
  assert.ok(t.regions['pl011_uart_0.target_socket'].ways[0].initiators.includes('cpu'));
  // JSON only (the view embeds it).
  assert.deepStrictEqual(JSON.parse(JSON.stringify(t)), t);
  assert.deepStrictEqual(dataflow.routeFor(t, { region: 'pl011_uart_0.target_socket', initiator: 'cpu_3.mem' }),
    { from: 'cpu', index: 3, port: 'mem', via: [], buses: ['router'], target: 'pl011_uart_0', region: 'pl011_uart_0.target_socket' });
  // Without an initiator (an older agent, or the address lookup): the bus and the device only.
  const r = dataflow.routeFor(t, { region: 'ram_0.target_socket' });
  assert.deepStrictEqual([r.from, r.buses, r.target], [null, ['router'], 'ram_0']);
  // An initiator the platform does not know is kept out of the route.
  assert.strictEqual(dataflow.routeFor(t, { region: 'ram_0.target_socket', initiator: 'vp_sim_agent.bus_0' }).from, null);
  assert.strictEqual(dataflow.routeFor(t, { region: 'nothing.here' }), null);
  // Self-contained, as the view embeds it with toString().
  const embedded = new Function(`return (${dataflow.routeFor.toString()})`)();
  assert.deepStrictEqual(embedded(t, { region: 'pl011_uart_0.target_socket', initiator: 'cpu_0.mem' }).index, 0);
  // Behind two routers: the path is the outer router first.
  const n = {
    instances: [{ name: 'cpu_0', base: 'cpu', index: 0 }, { name: 'dev', base: 'dev', index: null }],
    buses: ['top', 'sub'],
    connections: [{ from: 'cpu_0', fromBase: 'cpu', fromPort: 'mem', to: 'top', toPort: 'target_socket' }],
    memoryMap: [
      { instance: 'sub', base: 'sub', port: 'target_socket', bus: 'top', start: 0x40000000n, size: 0x1000000n, priority: 0 },
      { instance: 'dev', base: 'dev', port: 'target_socket', bus: 'sub', start: 0x100n, size: 0x100n, priority: 0 },
    ],
  };
  assert.deepStrictEqual(dataflow.routeFor(dataflow.routeTable(n), { region: 'dev.target_socket', initiator: 'cpu_0.mem' }).buses, ['top', 'sub']);
});

test('dataflow: a master behind an address translation or a cache reaches what their bus decodes', () => {
  const fs = require('fs');
  const path = require('path');
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'smmu.platform.json'), 'utf8'));
  const a = core.analyze(d);
  assert.deepStrictEqual([...dataflow.passes(a)], ['mmu']);
  assert.deepStrictEqual(dataflow.behind(a, 'mmu').map((x) => [x.base, x.port, x.via]), [['gpu', 'initiator_socket', ['mmu']]]);
  const r = dataflow.reachFrom(a, 'gpu');
  assert.deepStrictEqual(r.map((x) => [x.port, x.bus, x.via, x.targets.map((t) => t.instance)]), [['initiator_socket', 'bus', ['mmu'], ['ddr']]]);
  assert.ok(dataflow.hasDataFlow(a, 'gpu'));
  // The translation itself: its masters' ranges and where its page tables are.
  const mmu = dataflow.initiatorRanges(a, 'mmu');
  assert.deepStrictEqual(mmu.map((x) => [x.start, x.end, !!x.tables]), [[0x10000000n, 0x1fffffffn, false], [0x30000000n, 0x300fffffn, true]]);
  const by = dataflow.reachedBy(a, 'ddr')[0].initiators.map((i) => [i.base, (i.via || []).join()]);
  assert.deepStrictEqual(by.sort(), [['display', ''], ['dma', ''], ['gpu', 'mmu'], ['mmu', '']]);
  const t = dataflow.routeTable(a);
  assert.deepStrictEqual(t.pass, { gpu: ['mmu'] });
  const route = dataflow.routeFor(t, { region: 'ddr.target_socket', from: 'gpu' });
  assert.deepStrictEqual([route.from, route.via, route.buses, route.target], ['gpu', ['mmu'], ['bus'], 'ddr']);
  // A master whose range misses every target behind the translation lists none.
  d.modules.gpu.params.address = '0x80000000';
  assert.deepStrictEqual(dataflow.reachFrom(core.analyze(d), 'gpu')[0].targets, []);
  const view = require('../lib/webview/view');
  const d0 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'smmu.platform.json'), 'utf8'));
  const html = view.render(d0, a, 'n', 'csp', undefined, require('../lib/platform/params').moduleForms(d0, a, catalog));
  assert.ok(html.includes('Passes on the accesses of'));
  assert.ok(html.includes('page tables at <span class="mono">0x3000_0000'));
  assert.ok(/data-module="mmu">mmu<\/a> <span class="flow-arrow">→<\/span> <a href="#" class="goto mono" data-module="bus">bus<\/a>/.test(html));
});

test('dataflow: targets an at_bus interleaves share their range, and an address finds the one whose turn it is', () => {
  const fs = require('fs');
  const path = require('path');
  const view = require('../lib/webview/view');
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'ddr-2ch.platform.json'), 'utf8'));
  d.modules.bus.params.interleave = 'ddr0 ddr1';
  d.modules.bus.params.interleave_bytes = 4096;
  const a = core.analyze(d);
  assert.deepStrictEqual(a.problems.filter((p) => p.severity === 'error'), []);
  const sh = dataflow.shares(a);
  const s0 = sh.get('ddr0.target_socket');
  const s1 = sh.get('ddr1.target_socket');
  assert.deepStrictEqual([s0.start, s0.end, s0.step, s0.members, s0.index, s1.index], [0n, 0x3fffffffn, 4096, ['ddr0', 'ddr1'], 0, 1]);
  const dec = dataflow.decode(a, 'bus');
  assert.deepStrictEqual(dec.map((t) => [t.instance, t.start, t.end, t.share.index, t.share.own.start]), [['ddr0', 0n, 0x3fffffffn, 0, 0n], ['ddr1', 0n, 0x3fffffffn, 1, 0x20000000n]]);
  // The display's range is in ddr0's own half, but every second page of it goes to ddr1.
  assert.deepStrictEqual(dataflow.reachFrom(a, 'display')[0].targets.map((t) => t.instance), ['ddr0', 'ddr1']);
  assert.ok(dataflow.reachedBy(a, 'ddr1').some((r) => r.initiators.some((i) => i.base === 'display') && r.share.index === 1));
  // As perf's at_bus decodes: slice = offset / step; target = slice % n; its address = slice / n * step + offset % step.
  const regions = a.memoryMap.map((m) => Object.assign({}, m, { end: m.start + m.size - 1n, share: sh.get(`${m.instance}.${m.port}`) }));
  const at = (addr) => { const h = view.lookupAddress(regions, addr)[0].hit; return [h.instance, h.offset]; };
  assert.deepStrictEqual(at(0x0n), ['ddr0', 0n]);
  assert.deepStrictEqual(at(0x1010n), ['ddr1', 0x10n]);
  assert.deepStrictEqual(at(0x2004n), ['ddr0', 0x1004n]);
  assert.deepStrictEqual(at(0x20003000n), ['ddr1', 0x10001000n]);
  assert.deepStrictEqual(view.lookupAddress(regions, 0x1010n)[0].hit.turn, { of: ['ddr0', 'ddr1'], step: 4096 });
  assert.strictEqual(view.lookupAddress(regions, 0x40000000n).length, 0);
  const html = view.render(d, a, 'n', 'csp', undefined, require('../lib/platform/params').moduleForms(d, a, catalog));
  assert.ok(html.includes('turn 2 of 2, every 4 KiB'));
  assert.ok(html.includes('"share":{"start":"0x0"'));
});
