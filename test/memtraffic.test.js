'use strict';
const assert = require('assert');
const { test } = require('./harness');
const memtraffic = require('../lib/analysis/memtraffic');
const launch = require('../lib/sim/launch');
const pin = require('../lib/setup/pin');
const core = require('../lib/platform/core');
const { load: ubuntu } = require('./helpers');

/** A recording as the agent writes it: records are [insns, vns, address, cpu, write]. */
function file(header, records) {
  const h = Buffer.from(JSON.stringify(Object.assign({ format: 'vp-memtrace', version: 1, lineBytes: 64, l1Bytes: 32768, l1Ways: 4, llcBytes: 1048576, llcWays: 16 }, header)));
  const b = Buffer.alloc(12 + h.length + records.length * 24);
  b.write('VPMTRC01', 0, 'latin1');
  b.writeUInt32LE(h.length, 8);
  h.copy(b, 12);
  records.forEach(([insns, vns, address, cpu, write], i) => {
    const o = 12 + h.length + i * 24;
    b.writeBigUInt64LE(BigInt(insns), o);
    b.writeBigUInt64LE(BigInt(vns), o + 8);
    b.writeBigUInt64LE(BigInt(address) | BigInt(cpu << 1) | BigInt(write), o + 16);
  });
  return b;
}

const HEADER = {
  records: 5, stored: 4, fromNs: 1000, untilNs: 9000,
  cpus: [
    { cpu: 0, insnsFrom: 100, insns: 4100, loads: 300, stores: 100, l1Misses: 40, reads: 2, writes: 1 },
    { cpu: 3, insnsFrom: 0, insns: 2000, loads: 100, stores: 0, l1Misses: 10, reads: 1, writes: 0 },
  ],
};
const RECORDS = [
  [1100, 2000, 0x180000040, 0, 0],
  [500, 2500, 0x80001000, 3, 0],
  [2100, 4000, 0x180000080, 0, 1],
  [3100, 8000, 0x10000000, 0, 0], // not in RAM
];

test('memtraffic: the recording is read, cpu and direction taken out of the address', () => {
  const t = memtraffic.parse(file(HEADER, RECORDS));
  assert.strictEqual(t.count, 4);
  assert.deepStrictEqual([...t.cpu], [0, 3, 0, 0]);
  assert.deepStrictEqual([...t.write], [0, 0, 1, 0]);
  assert.deepStrictEqual([...t.address], [0x180000040, 0x80001000, 0x180000080, 0x10000000]);
  assert.throws(() => memtraffic.parse(Buffer.from('VPFTRC01xxxxxxxx')), /not a memory traffic file/);
  assert.throws(() => memtraffic.parse(file(HEADER, RECORDS).subarray(0, 300)), /cut short/);
});

test('memtraffic: the replay file counts time in each CPU\'s instructions and moves the addresses', () => {
  const t = memtraffic.parse(file(HEADER, RECORDS));
  const regions = [{ name: 'ram', start: 0x80000000, size: 0x200000000 }];
  const r = memtraffic.toReplay(t, { regions, base: 0x1000, mips: 500 });
  const lines = r.text.split('\n').filter((l) => l && !l.startsWith('#'));
  // cpu 3 at 500 instructions (1000 ns), cpu 0 at 1000 (2000 ns) and 2000 (4000 ns); times start at 0
  assert.deepStrictEqual(lines, ['0.0,R,0x2000,64', '1000.0,R,0x100001040,64', '3000.0,W,0x100001080,64']);
  assert.strictEqual(r.outside, 1);
  assert.strictEqual(r.region, 'ram');
  assert.strictEqual(r.origin, '0x80000000');
  assert.deepStrictEqual([r.reads, r.writes, r.bytes], [2, 1, 192]);
  // wrapped into a small memory, one CPU only, the virtual clock
  const w = memtraffic.toReplay(t, { regions, span: 0x1000, cpus: [0], clock: 'virtual' });
  assert.deepStrictEqual(w.text.split('\n').filter((l) => l && !l.startsWith('#')), ['0.0,R,0x40,64', '2000.0,W,0x80,64']);
  assert.throws(() => memtraffic.toReplay(t, { regions: [{ name: 'x', start: 0, size: 16 }] }), /none of them is in the platform's RAM/);
  assert.throws(() => memtraffic.toReplay(t, { mips: 0 }), /greater than 0/);
});

test('memtraffic: the summary gives rates per CPU and says what the buffer dropped', () => {
  const t = memtraffic.parse(file(HEADER, RECORDS));
  const s = memtraffic.summary(t);
  assert.strictEqual(s.lost, 1);
  assert.strictEqual(s.cpus[0].insns, 4000);
  assert.strictEqual(s.cpus[0].l1MissRate, 0.1);
  assert.strictEqual(s.cpus[0].mpki, 0.5);
  assert.strictEqual(s.cpus[0].readMBps, 2 * 64 / 4e-6 / 1e6); // 4000 instructions at 1 ns
  assert.strictEqual(s.total.reads, 3);
  assert.strictEqual(s.footprintBytes, 4 * 64);
  const md = memtraffic.markdown(s, memtraffic.toReplay(t, {}), { replay: 'x.replay.csv' });
  assert.ok(/1 records were dropped/.test(md) && /x\.replay\.csv/.test(md) && /32 KiB 4-way first level/.test(md));
});

test('memtraffic: sizes, geometry and the agent\'s parameters', () => {
  assert.strictEqual(memtraffic.parseSize('32k'), 32768);
  assert.strictEqual(memtraffic.parseSize('1M'), 1048576);
  assert.strictEqual(memtraffic.parseSize('0'), 0);
  assert.throws(() => memtraffic.parseSize('big'), /not a size/);
  assert.strictEqual(memtraffic.size(1048576), '1 MiB');
  assert.strictEqual(memtraffic.size(20179008), '19.2 MiB');
  assert.strictEqual(memtraffic.geometryProblem({}), '');
  assert.ok(/power of two/.test(memtraffic.geometryProblem({ lineBytes: 48 })));
  assert.ok(/smaller than one set/.test(memtraffic.geometryProblem({ l1Bytes: 64 })));
  assert.deepStrictEqual(memtraffic.agentParams({ l1Bytes: 65536, llcBytes: 0 }, 1000), { memtrace: true, memtrace_l1_bytes: 65536, memtrace_llc_bytes: 0, memtrace_buffer: 1000 });
  assert.strictEqual(memtraffic.agentParams({ l1iBytes: 0 }).memtrace_l1i_bytes, 0);
  assert.ok(/instruction cache is smaller than one set/.test(memtraffic.geometryProblem({ l1iBytes: 64 })));
  assert.ok(/from 64 to 4096/.test(memtraffic.geometryProblem({ lineBytes: 32 })));
});

test('memtraffic: the RAM of the Ubuntu platform is its gs_memory, not the background memory', () => {
  const r = memtraffic.ramRegions(core.analyze(ubuntu()));
  assert.deepStrictEqual(r, [{ name: 'ram_0', start: 0x80000000, size: 0x100000000 }]);
});

test('memtraffic: the model comes along with an agent that has it, and is left out otherwise', () => {
  const want = { exceptions: true, memtrace: memtraffic.agentParams({}) };
  const now = launch.pluginOptions(ubuntu(), '0.18.0', want, pin.versionAtLeast);
  assert.strictEqual(now.params.memtrace, true);
  assert.strictEqual(now.memtrace, true);
  assert.strictEqual(now.overrides.length, 1);
  const old = launch.pluginOptions(ubuntu(), '0.17.0', want, pin.versionAtLeast);
  assert.strictEqual(old.params.memtrace, undefined);
  assert.strictEqual(old.memtrace, false);
  assert.strictEqual(old.error, null);
  const alone = launch.pluginOptions(ubuntu(), '0.18.0', { memtrace: memtraffic.agentParams({ llcBytes: 0 }) }, pin.versionAtLeast);
  assert.deepStrictEqual([alone.params.memtrace, alone.params.memtrace_llc_bytes, alone.params.plugin_qemu !== undefined], [true, 0, true]);
});

test('memtraffic: a recording with an instruction cache shows its misses; one without says code is not counted', () => {
  const h = JSON.parse(JSON.stringify(HEADER));
  Object.assign(h, { l1iBytes: 32768, l1iWays: 4 });
  h.cpus[0].fetches = 1000; h.cpus[0].l1iMisses = 5;
  const s = memtraffic.summary(memtraffic.parse(file(h, RECORDS)));
  assert.strictEqual(s.code, true);
  assert.strictEqual(s.cpus[0].l1iMissRate, 0.005);
  const md = memtraffic.markdown(s);
  assert.ok(/Instruction-cache misses/.test(md) && /5 \(0\.50%\)/.test(md) && !/instruction fetches, the accesses/.test(md));
  assert.ok(/and 32 KiB 4-way for its code/.test(s.geometry));
  const old = memtraffic.summary(memtraffic.parse(file(HEADER, RECORDS)));
  assert.strictEqual(old.code, false);
  assert.ok(/Not in these numbers: instruction fetches/.test(memtraffic.markdown(old)) && !/for its code/.test(old.geometry));
  assert.ok(/code not modelled/.test(memtraffic.describeGeometry(Object.assign({}, h, { l1iBytes: 0 }))));
});
