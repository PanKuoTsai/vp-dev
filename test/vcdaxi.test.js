'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test } = require('./harness');
const vcd = require('../lib/analysis/vcdaxi');
const axi = require('../lib/analysis/axitrace');

/**
 * A VCD of one or more AXI interfaces. Each cycle is { sig: value } of what
 * the signals are driven to right after that cycle's rising edge (so the next
 * edge samples them). Clock period 4 ns, timescale 1 ps.
 */
function waves(scopes, cycles, clock = 'aclk') {
  const out = ['$date today $end', '$version test $end', '$timescale 1ps $end', '$scope module top $end'];
  const code = {}; let n = 33;
  const decl = (name, width) => { code[name] = String.fromCharCode(n++); out.push(`$var wire ${width} ${code[name]} ${name.split('.').pop()}${width > 1 ? ` [${width - 1}:0]` : ''} $end`); };
  if (clock) decl(clock, 1);
  for (const [scope, sigs] of Object.entries(scopes)) {
    out.push(`$scope module ${scope} $end`);
    for (const [name, width] of Object.entries(sigs)) decl(`${scope}.${name}`, width);
    out.push('$upscope $end');
  }
  out.push('$upscope $end', '$enddefinitions $end', '$dumpvars');
  for (const [k, c] of Object.entries(code)) out.push(k === clock ? `0${c}` : (Object.values(scopes).some((s) => s[k.split('.').pop()] > 1) ? `b0 ${c}` : `0${c}`));
  out.push('$end');
  const width = (k) => scopes[k.split('.')[0]][k.split('.')[1]];
  cycles.forEach((set, i) => {
    out.push(`#${i * 4000 + 2000}`);
    if (clock) out.push(`1${code[clock]}`);
    for (const [k, v] of Object.entries(set)) out.push(width(k) > 1 ? `b${BigInt(v).toString(2)} ${code[k]}` : `${v}${code[k]}`);
    out.push(`#${i * 4000 + 4000}`);
    if (clock) out.push(`0${code[clock]}`);
  });
  return out.join('\n') + '\n';
}

const IFACE = { m_axi_awvalid: 1, m_axi_awready: 1, m_axi_awaddr: 32, m_axi_awlen: 8, m_axi_awsize: 3, m_axi_awid: 4,
  m_axi_arvalid: 1, m_axi_arready: 1, m_axi_araddr: 32, m_axi_arlen: 8, m_axi_arsize: 3, m_axi_arid: 4,
  m_axi_rvalid: 1, m_axi_rready: 1, m_axi_rlast: 1, m_axi_rid: 4, m_axi_bvalid: 1, m_axi_bready: 1, m_axi_bid: 4 };

test('vcdaxi: handshakes at the clock edge become transactions, with the values of before the edge', () => {
  const text = waves({ cpu: IFACE }, [
    { 'cpu.m_axi_arvalid': 1, 'cpu.m_axi_araddr': 0x80000000, 'cpu.m_axi_arlen': 3, 'cpu.m_axi_arsize': 4, 'cpu.m_axi_arid': 2 },   // edge 0: valid, not ready
    { 'cpu.m_axi_arready': 1 },                                                         // edge 1
    // edge 2 samples the read; a second read back to back, and the address changes at the same time
    { 'cpu.m_axi_araddr': 0x80000040 },
    { 'cpu.m_axi_arvalid': 0, 'cpu.m_axi_awvalid': 1, 'cpu.m_axi_awready': 1, 'cpu.m_axi_awaddr': 0x1000, 'cpu.m_axi_awlen': 0, 'cpu.m_axi_awsize': 2, 'cpu.m_axi_awid': 1 },
    { 'cpu.m_axi_awvalid': 0, 'cpu.m_axi_rvalid': 1, 'cpu.m_axi_rready': 1, 'cpu.m_axi_rid': 2 },            // R beats, not last
    { 'cpu.m_axi_rlast': 1 },
    { 'cpu.m_axi_rlast': 0, 'cpu.m_axi_rvalid': 0, 'cpu.m_axi_bvalid': 1, 'cpu.m_axi_bready': 1, 'cpu.m_axi_bid': 1 },
    { 'cpu.m_axi_bvalid': 0 },
    {},
  ]);
  assert.ok(vcd.isVcd(text));
  assert.ok(!vcd.isVcd('time,dir,address\n1,R,0x0\n'));
  const w = vcd.extract(text);
  assert.strictEqual(w.count, 3);
  assert.deepStrictEqual(w.interfaces.map((i) => [i.name, i.clock, i.reads, i.writes]), [['m', 'aclk', 2, 1]]);
  const rows = w.csv.trim().split('\n');
  assert.strictEqual(rows[0], 'time_ns,dir,address,bytes,master,id,response_ns');
  // edges are at 2 ns + 4 ns a cycle: the first read is taken at edge 2 (10 ns), the second at edge 3 with the new address
  assert.strictEqual(rows[1], '10,R,0x80000000,64,m,2,16');
  assert.strictEqual(rows[2], '14,R,0x80000040,64,m,2,');
  assert.strictEqual(rows[3], '18,W,0x1000,4,m,1,12');
  assert.strictEqual(w.interfaces[0].readLatencyNs, 16);
  assert.strictEqual(w.interfaces[0].writeLatencyNs, 12);
  assert.strictEqual(w.interfaces[0].unanswered, 1);
  // and the table is what the bus trace converter reads
  const t = axi.parse(w.csv);
  assert.strictEqual(t.count, 3);
  assert.deepStrictEqual([...t.bytes], [64, 64, 4]);
  assert.match(vcd.markdown(w, { table: 'x.transactions.csv' }), /\| m \| `top\.cpu\.m_axi_\*` \| aclk \| 2 \| 1 \| 16\.0 ns \| 12\.0 ns \|/);
});

test('vcdaxi: two interfaces are two masters; without a size the data width is used; a file is read in pieces', () => {
  const small = { awvalid: 1, awready: 1, awaddr: 32, awlen: 8, wdata: 128 };
  const text = waves({ gpu: small, isp: small }, [
    { 'gpu.awvalid': 1, 'gpu.awready': 1, 'gpu.awaddr': 0x100, 'gpu.awlen': 15 },
    { 'gpu.awvalid': 0, 'isp.awvalid': 1, 'isp.awready': 1, 'isp.awaddr': 0x200, 'isp.awlen': 0 },
    { 'isp.awvalid': 0 },
    {},
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcdaxi-'));
  try {
    const file = path.join(dir, 'w.vcd');
    fs.writeFileSync(file, text.replace(/\n/g, '\r\n'));
    assert.ok(vcd.isVcdFile(file));
    const read = vcd.traceText(file);
    assert.deepStrictEqual(read.waveform.interfaces.map((i) => [i.name, i.writes, i.dataBytes]), [['gpu', 1, 16], ['isp', 1, 16]]);
    const t = axi.parse(read.text);
    assert.deepStrictEqual(t.names, ['gpu', 'isp']);
    assert.deepStrictEqual([...t.bytes], [256, 16]);
    const csv = path.join(dir, 't.csv');
    fs.writeFileSync(csv, 'time_ns,dir,address,bytes\n1,R,0x0,64\n');
    assert.strictEqual(vcd.traceText(csv).waveform, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('vcdaxi: what cannot be read is said', () => {
  assert.throws(() => vcd.extract(waves({ a: { foo: 1, bar: 8 } }, [{}])), /no AXI interface/);
  assert.throws(() => vcd.extract(waves({ a: { awvalid: 1, awready: 1, awaddr: 32 } }, [{}, {}])), /no transaction/);
  assert.throws(() => vcd.extract(waves({ a: { awvalid: 1, awready: 1, awaddr: 32, awlen: 8 } }, [{}])), (e) => e.needs === 'dataBytes');
  assert.throws(() => vcd.extract('$timescale 1ps $end\n$scope module t $end\n'), /not a complete VCD/);
  // no clock: each time valid and ready become 1 together counts, and a note says so
  const w = vcd.extract(waves({ a: { awvalid: 1, awready: 1, awaddr: 32 } }, [{ 'a.awvalid': 1, 'a.awready': 1, 'a.awaddr': 0x40 }, {}, { 'a.awvalid': 0 }, { 'a.awvalid': 1 }, {}], null));
  assert.strictEqual(w.count, 2);
  assert.match(w.notes.join(' '), /no clock found/);
});
