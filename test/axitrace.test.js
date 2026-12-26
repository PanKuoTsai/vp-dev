'use strict';
const assert = require('assert');
const { test } = require('./harness');
const axi = require('../lib/analysis/axitrace');

test('axitrace: columns are found by name, lengths from len and size, split by master', () => {
  const t = axi.parse([
    '# a comment',
    'time_ps, master, channel, awaddr, axlen, axsize, id',
    '1000, cpu, AW, 0x80000000, 3, 3, 1',
    '1500, cpu, W, 0, 0, 0, 1',
    '2000, gpu, AR, 0x90000000, 15, 4, 2',
    '3000, cpu, AW, 0x80000020, 3, 3, 1',
    '3500, cpu, B, 0, 0, 0, 1',
    '',
  ].join('\n'), { columns: { address: 'awaddr' } });
  assert.strictEqual(t.count, 3);
  assert.strictEqual(t.channelRows, 2);
  assert.strictEqual(t.timeUnit, 'ps');
  assert.strictEqual(t.by, 'master');
  assert.deepStrictEqual(t.names, ['cpu', 'gpu']);
  assert.deepStrictEqual([...t.time], [1, 2, 3]);
  assert.deepStrictEqual([...t.bytes], [32, 256, 32]);
  assert.deepStrictEqual([...t.write], [1, 0, 1]);
  const g = axi.groups(t);
  assert.strictEqual(g[0].name, 'gpu');
  const cpu = g.find((x) => x.name === 'cpu');
  assert.strictEqual(cpu.sequential, 1);
  assert.strictEqual(cpu.suggestion.pattern, 'sequential');
  assert.strictEqual(cpu.suggestion.burst_bytes, 32);
  assert.strictEqual(cpu.suggestion.read_ratio, 0);
});

test('axitrace: no header means the order of a replay file; hex without 0x; units on a value', () => {
  const t = axi.parse('0 R 8000 64\n10ns W 80c0 64\n0.02us R 8040 64 7\n');
  assert.strictEqual(t.addressRadix, 'hex');
  assert.deepStrictEqual([...t.time], [0, 10, 20]);
  assert.strictEqual(t.address[1], 0x80c0n);
  assert.strictEqual(t.delimiter, 'space');
  const d = axi.parse('t;rw;addr;bytes\n0;R;4096;64\n', {});
  assert.strictEqual(d.addressRadix, 'dec');
  assert.ok(d.notes.some((n) => /decimal/.test(n)));
  assert.strictEqual(axi.parse('t;rw;addr;bytes\n0;R;4096;64\n', { addressRadix: 'hex' }).address[0], 0x4096n);
});

test('axitrace: what is missing is said, with the header', () => {
  try { axi.parse('when,what,where,much\n1,R,0x0,4\n'); assert.fail('parsed'); } catch (e) {
    assert.deepStrictEqual(e.missing, ['time', 'dir', 'address', 'bytes']);
    assert.deepStrictEqual(e.header, ['when', 'what', 'where', 'much']);
  }
  const t = axi.parse('when,what,where,much\n1,R,0x0,4\n', { columns: { time: 'when', dir: 2, address: 'where', bytes: 'much' } });
  assert.strictEqual(t.count, 1);
  assert.throws(() => axi.parse('cycle,rw,addr,bytes\n1,R,0x0,4\n'), /clock in MHz/);
  assert.strictEqual(axi.parse('cycle,rw,addr,bytes\n4,R,0x0,4\n', { clockMhz: 250 }).time[0], 16);
  try { axi.parse('time,rw,addr,len\n1,R,0x0,3\n'); assert.fail('parsed'); } catch (e) { assert.strictEqual(e.needs, 'dataBytes'); }
  assert.strictEqual(axi.parse('time,rw,addr,len\n1,R,0x0,3\n', { dataBytes: 16 }).bytes[0], 64);
  assert.strictEqual(axi.parse('time,rnw,addr,beats,size\n1,1,0x0,4,2\n').bytes[0], 16);
  assert.strictEqual(axi.parse('time,rnw,addr,beats,size\n1,1,0x0,4,2\n').write[0], 0);
  const bad = axi.parse('time,rw,addr,bytes\n1,R,0x0,4\nx,R,0x0,4\n2,Q,0x0,4\n');
  assert.strictEqual(bad.skipped, 2);
  assert.ok(/row 3/.test(bad.notes[0]));
});

test('axitrace: replay files stay in step and move the addresses', () => {
  const t = axi.parse('time,id,rw,addr,bytes\n100,0,R,0x80000000,64\n150,1,W,0x80001000,256\n300,0,R,0x80000040,64\n');
  const all = axi.replays(t, {});
  assert.deepStrictEqual(all.map((r) => r.label).sort(), ['id0', 'id1']);
  const id1 = all.find((r) => r.label === 'id1').replay;
  assert.ok(id1.text.endsWith('50.0,W,0x80001000,256\n'));
  const moved = axi.toReplay(t, Object.assign({ group: 0 }, axi.parseWhere('0x1000,0x800')));
  const rows = moved.text.split('\n').filter((l) => l && !l.startsWith('#'));
  assert.deepStrictEqual(rows, ['0.0,R,0x1000,64', '200.0,R,0x1040,64']);
  const wrapped = axi.toReplay(t, { group: 1, base: '0x0', span: '0x800' });
  assert.ok(wrapped.text.endsWith('50.0,W,0x0,256\n'));
  assert.strictEqual(axi.toReplay(t, { group: 0, fromNs: 1000 }), null);
  assert.strictEqual(axi.toReplay(t, { timeScale: 2 }).lines, 3);
  assert.throws(() => axi.parseWhere('a,b,c,d'), /separated/);
  const md = axi.markdown(t, all.map((r) => ({ name: r.name, file: `x.${r.label}.replay.csv` })), { name: 'x.csv' });
  assert.ok(md.includes('"replay": "${TOP}x.id0.replay.csv"'));
  assert.ok(md.includes('"burst_bytes": 64'));
});
