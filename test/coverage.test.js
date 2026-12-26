'use strict';
const assert = require('assert');
const { test } = require('./harness');
const coverage = require('../lib/analysis/coverage');
const launch = require('../lib/sim/launch');
const pin = require('../lib/setup/pin');
const { load: ubuntu } = require('./helpers');

/** A recording as the agent writes it. */
function file(header, ranges) {
  const h = Buffer.from(JSON.stringify(Object.assign({ format: 'vp-coverage', version: 1 }, header)));
  const b = Buffer.alloc(12 + h.length + ranges.length * 16);
  b.write('VPCOV001', 0, 'latin1');
  b.writeUInt32LE(h.length, 8);
  h.copy(b, 12);
  ranges.forEach(([start, len], i) => { b.writeBigUInt64LE(BigInt(start), 12 + h.length + i * 16); b.writeBigUInt64LE(BigInt(len), 12 + h.length + i * 16 + 8); });
  return b;
}

const FUNCS = [
  { name: 'start', start: 0x1000n, size: 0x20n },
  { name: 'alias_of_start', start: 0x1000n, size: 0x20n }, // the same code under a second name
  { name: 'work', start: 0x1020n, size: 0x40n },
  { name: 'label', start: 0x1030n, size: 0n },             // no size: not a function to report
  { name: 'unused', start: 0x1060n, size: 0x10n },
];

test('coverage: the recording is read, addresses above 2^53 kept exact', () => {
  const c = coverage.parse(file({ ranges: 2, bytes: 24 }, [[0x1000, 16], ['0xffff800008000000', 8]]));
  assert.strictEqual(c.count, 2);
  assert.deepStrictEqual([c.starts[1], c.ends[1]], [0xffff800008000000n, 0xffff800008000008n]);
  assert.ok(coverage.ran(c, 0xffff800008000004n) && !coverage.ran(c, 0xffff800008000008n) && coverage.ran(c, 0x100fn) && !coverage.ran(c, 0x1010n));
  assert.throws(() => coverage.parse(Buffer.from('VPMTRC01xxxxxxxx')), /not a coverage file/);
  assert.throws(() => coverage.parse(file({}, [[1, 2]]).subarray(0, 60)), /cut short/);
});

test('coverage: functions that ran whole, in part and not at all', () => {
  // start whole; work from 0x1020 to 0x1030 and 0x1050 to 0x1060; a stretch outside every function
  const c = coverage.fromRanges([[0x1050, 0x10], [0x1000, 0x30], [0x2000, 8]]);
  const r = coverage.byFunction(c, FUNCS);
  assert.deepStrictEqual(r.functions.map((f) => [f.name, f.size, f.covered]), [['start', 32, 32], ['work', 64, 32], ['unused', 16, 0]]);
  assert.deepStrictEqual(r.functions[1].gaps, [['0x1030', 32]]);
  assert.deepStrictEqual(r.total, { functions: 3, entered: 2, full: 1, bytes: 112, covered: 64, ratio: 64 / 112 });
  assert.strictEqual(r.outside, 8);
  // a kernel that was moved: the same code at other addresses
  const moved = coverage.byFunction(coverage.fromRanges([[0x101000, 0x20]]), FUNCS, 0x100000n);
  assert.deepStrictEqual(moved.functions.map((f) => f.covered), [32, 0, 0]);
  assert.strictEqual(moved.functions[0].start, '0x101000');
  const md = coverage.markdown(r, { symbolFile: 'app.elf', header: { full: true, complete: false }, files: { csv: 'x.csv' } });
  assert.ok(/2 of 3 \(66\.7%\)/.test(md) && /`work` \| 64 \| 50\.0% \| 32 \| 0x1030, 32 bytes/.test(md) && /`unused` \| 0x1060 \| 16/.test(md));
  assert.ok(/not whole/.test(md) && /already run before the recording began/.test(md));
  assert.strictEqual(coverage.csv(r).split('\n')[2], 'work,0x1020,64,32,50.0,1');
});

test('coverage: source lines from readelf\'s line table, as LCOV', () => {
  const text = [
    'Contents of the .debug_line section:', '',
    'app.c:',
    'File name                        Line number    Starting address    View    Stmt',
    'util.h                                    27          0x1000               x',
    'util.h                                    28          0x1008       1       x',
    '/src/app.c:',
    'app.c                                     10          0x1020               x',
    'app.c                                     11          0x1030               x',
    'app.c                                     11          0x1050               x',
    'app.c                                      -          0x1060',
    '',
    '/src/util.h:',
    'util.h                                    40          0x1060               x',
    'start.S:',
    'start.S                                    9          0x3000               x',
  ].join('\n');
  const rows = coverage.parseLineTable(text);
  // util.h under the unit's name is the /src/util.h met later; the row that ends a sequence is not a line
  assert.deepStrictEqual(rows.map((r) => `${r.file}:${r.line}@${r.address.toString(16)}`),
    ['/src/util.h:27@1000', '/src/util.h:28@1008', '/src/app.c:10@1020', '/src/app.c:11@1030', '/src/app.c:11@1050', '/src/util.h:40@1060', 'start.S:9@3000']);
  const lines = coverage.byLine(coverage.fromRanges([[0x1000, 0x30], [0x1050, 0x10]]), rows);
  assert.deepStrictEqual(lines.files.map((f) => [f.file, f.total, f.covered]), [['/src/app.c', 2, 2], ['/src/util.h', 3, 2], ['start.S', 1, 0]]);
  // line 11 has two addresses, one of which ran
  assert.deepStrictEqual(lines.files[0].lines, [[10, true], [11, true]]);
  assert.strictEqual(coverage.lcov(lines), 'TN:vp_studio\nSF:/src/app.c\nDA:10,1\nDA:11,1\nLF:2\nLH:2\nend_of_record\nTN:vp_studio\nSF:/src/util.h\nDA:27,1\nDA:28,1\nDA:40,0\nLF:3\nLH:2\nend_of_record\nTN:vp_studio\nSF:start.S\nDA:9,0\nLF:1\nLH:0\nend_of_record\n');
});

test('coverage: it comes along with an agent that has it; a run that saves records from the first instruction', () => {
  const now = launch.pluginOptions(ubuntu(), '0.20.0', { coverage: true }, pin.versionAtLeast);
  assert.deepStrictEqual([now.params.coverage, now.params.coverage_record, now.coverage], [true, undefined, true]);
  const run = launch.pluginOptions(ubuntu(), '0.20.0', { coverage: { record: true, file: '/out/a.vpcov' } }, pin.versionAtLeast);
  assert.deepStrictEqual([run.params.coverage, run.params.coverage_record, run.params.coverage_file], [true, true, '/out/a.vpcov']);
  const old = launch.pluginOptions(ubuntu(), '0.19.0', { coverage: true }, pin.versionAtLeast);
  assert.deepStrictEqual([old.params.coverage, old.coverage, old.error], [undefined, false, null]);
});

test('coverage: a line table read in pieces gives the same as one read whole', () => {
  const text = ['app.c:', 'util.h    27   0x1000   x', '/src/app.c:', 'app.c     10   0x1020   x', 'app.c     11   0x1030   x', '/src/util.h:', 'util.h    40   0x1060   x', ''].join('\n');
  const cov = coverage.fromRanges([[0x1000, 0x30]]);
  const whole = coverage.byLine(cov, coverage.parseLineTable(text));
  const c = coverage.lineCounter(cov);
  for (let i = 0; i < text.length; i += 7) c.push(text.slice(i, i + 7)); // cut in the middle of lines
  assert.deepStrictEqual(c.finish(), whole);
  assert.deepStrictEqual(whole.files.map((f) => [f.file, f.total, f.covered]), [['/src/app.c', 2, 1], ['/src/util.h', 2, 1]]);
});
