'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { test, testAsync } = require('./harness');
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

test('coverage: one program of the guest is known by its code, a page at a time', () => {
  const file = path.join(__dirname, '..', 'templates', 'tutorial', 'vplogger', 'bin', 'vplogger-fix2');
  const s = coverage.programSignature(file);
  const info = require('../lib/analysis/elfsym').elfInfo(file);
  assert.strictEqual(BigInt(s.from), info.text);
  assert.strictEqual(BigInt(s.until), info.text + BigInt(info.textSize));
  // a signature for every 4 KiB page the text touches: the first at the text's start, the rest at page starts
  assert.strictEqual(s.pages.length, Number((BigInt(s.until) - 1n >> 12n) - (BigInt(s.from) >> 12n)) + 1);
  assert.strictEqual(s.pages[0].address, s.from);
  for (const p of s.pages.slice(1)) assert.strictEqual(BigInt(p.address) & 0xfffn, 0n);
  const text = fs.readFileSync(file).subarray(info.textOffset, info.textOffset + info.textSize);
  for (const p of s.pages) {
    const at = Number(BigInt(p.address) - info.text);
    assert.strictEqual(p.bytes, text.subarray(at, at + 16).toString('hex'));
  }
  // the two versions of the tutorial program share their addresses, with other code there
  const other = coverage.programSignature(path.join(__dirname, '..', 'templates', 'tutorial', 'vplogger', 'bin', 'vplogger-fix1'));
  assert.ok(BigInt(other.from) < BigInt(s.until) && BigInt(s.from) < BigInt(other.until), 'their text overlaps');
  const mine = new Map(s.pages.map((p) => [p.address, p.bytes]));
  assert.ok(other.pages.some((p) => mine.has(p.address) && mine.get(p.address) !== p.bytes), 'a page both have differs');
  assert.throws(() => coverage.programSignature(__filename), /not an ELF file/);
  const md = coverage.markdown(coverage.byFunction(coverage.fromRanges([[0x400b80, 60]]), [{ name: '_start', start: 0x400b80n, size: 60n }]), { header: { program: true, programBlocks: 7, otherBlocks: 3 } });
  assert.ok(/Only this program was recorded: 7 blocks of its code, and 3 blocks at the same addresses that were another program's were left out/.test(md));
});

testAsync('coverage: the running kernel says how far it moved (KASLR), read through the sim agent', async () => {
  const profile = require('../lib/analysis/profile');
  const text = 0xffff800008000000n;
  const symbols = { find: (n) => ({ _text: text, kimage_vaddr: text + 0x1000n })[n] };
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'vps-kaslr-'));
  fs.writeFileSync(path.join(dir, 'Image'), Buffer.alloc(8192));
  const doc = { schemaVersion: '0.2', name: 'k', modules: {
    router: { type: 'router' },
    ram: { type: 'gs_memory', ports: { target_socket: { address: '0x40000000', size: '0x10000000', bind: 'router.initiator_socket' } } },
    loader: { type: 'loader', ports: { initiator_socket: { bind: 'router.target_socket' } }, entries: [{ bin_file: '${TOP}Image', address: '0x41000000' }] },
  } };
  const moved = 0x498b99600000n;
  const le = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(v); return b.toString('hex'); };
  const asked = [];
  const client = { request: async (m, p) => {
    asked.push(p.address);
    if (p.address === '0x41000038') return { data: '41524d64' }; // "ARM\x64": an arm64 Image is loaded there
    if (p.address === '0x41001000') return { data: le(text + moved) };
    throw new Error('not mapped');
  } };
  assert.strictEqual(await profile.findKernelOffset(client, doc, symbols, dir), moved);
  assert.deepStrictEqual(asked, ['0x41000038', '0x41001000']);
  // no such symbols, or no agent: the program is taken to run where it was linked
  assert.strictEqual(await profile.findKernelOffset(client, doc, { find: () => undefined }, dir), 0n);
  assert.strictEqual(await profile.findKernelOffset(null, doc, symbols, dir), 0n);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A small ELF64 file with a .text section: type 2 (exec) or 3 (dyn). */
function elf(type, textAddr, text) {
  const names = Buffer.from('\0.text\0.shstrtab\0');
  const textOff = 64;
  const strOff = textOff + text.length;
  const shOff = strOff + names.length;
  const b = Buffer.alloc(shOff + 3 * 64);
  b.writeUInt32BE(0x7f454c46, 0); b[4] = 2; b[5] = 1; b[6] = 1;
  b.writeUInt16LE(type, 0x10); b.writeUInt16LE(183, 0x12);
  b.writeBigUInt64LE(BigInt(shOff), 0x28); b.writeUInt16LE(64, 0x3a); b.writeUInt16LE(3, 0x3c); b.writeUInt16LE(2, 0x3e);
  text.copy(b, textOff); names.copy(b, strOff);
  const sh = (i, name, addr, off, size) => { const o = shOff + i * 64; b.writeUInt32LE(name, o); b.writeBigUInt64LE(BigInt(addr), o + 0x10); b.writeBigUInt64LE(BigInt(off), o + 0x18); b.writeBigUInt64LE(BigInt(size), o + 0x20); };
  sh(1, 1, textAddr, textOff, text.length); sh(2, 7, 0, strOff, names.length);
  return b;
}

test('coverage: a position independent program is known by bytes no other page of it has', () => {
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-cov-'));
  try {
    // three pages: the first two begin with the same 16 bytes, the third is all zero but for its end
    const text = Buffer.alloc(0x3000);
    for (let i = 0; i < 0x2000; i += 4) text.writeUInt32LE(0xd503201f, i);          // NOP
    text.writeUInt32LE(0x11111111, 0x1100);                                          // the second page differs at 0x100
    text.writeUInt32LE(0x22222222, 0x2f00);
    const file = path.join(dir, 'pie');
    fs.writeFileSync(file, elf(3, 0x1000, text));
    const s = coverage.programSignature(file);
    assert.strictEqual(s.relative, true);
    // the first two pages are alike at their start, so both are known by what they have at 0x100
    assert.deepStrictEqual(s.pages.map((p) => p.address), ['0x1100', '0x2100', '0x3f00']);
    assert.strictEqual(s.pages[1].bytes.slice(0, 8), '11111111');
    assert.strictEqual(s.unknown, 0);
    // pages that are the same as another everywhere they are looked at are left out, and counted
    const same = Buffer.alloc(0x3000);
    for (let i = 0; i < 0x3000; i += 4) same.writeUInt32LE(0xd503201f, i);
    same.writeUInt32LE(0x33333333, 0x2200);
    fs.writeFileSync(file, elf(3, 0x1000, same));
    const t = coverage.programSignature(file);
    assert.deepStrictEqual([t.pages.map((p) => p.address), t.unknown], [['0x3200'], 2]);
    // linked at fixed addresses: as before, not relative
    fs.writeFileSync(file, elf(2, 0x400000, text));
    assert.strictEqual(coverage.programSignature(file).relative, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  assert.ok(pin.versionAtLeast('0.24.0', coverage.PIE_AGENT) && !pin.versionAtLeast('0.23.0', coverage.BRANCH_AGENT));
});

test('coverage: which way the conditional branches went', () => {
  // b.eq +8 at 0x1000; nop; cbz x0, -8 at 0x1008; tbnz w1, #3, +16 at 0x100c; a word that is no branch; b.ne to the next instruction
  const code = Buffer.alloc(24);
  [0x54000040, 0xd503201f, 0xb4ffffc0, 0x37180081, 0x12345678, 0x54000021].forEach((w, i) => code.writeUInt32LE(w >>> 0, i * 4));
  const list = coverage.branchesIn(code, 0x1000n);
  assert.deepStrictEqual(list.map((b) => [b.address, b.target]), [[0x1000n, 0x1008n], [0x1008n, 0x1000n], [0x100cn, 0x101cn]]);
  // the recording: ranges, then the branches (the header says how many pairs are ranges)
  const h = Buffer.from(JSON.stringify({ format: 'vp-coverage', version: 1, ranges: 1, branchCoverage: true }));
  const b = Buffer.alloc(12 + h.length + 3 * 16);
  b.write('VPCOV001', 0, 'latin1'); b.writeUInt32LE(h.length, 8); h.copy(b, 12);
  [[0x1000n, 0x18n], [0x1000n, 3n], [0x1008n, 1n]].forEach(([x, y], i) => { b.writeBigUInt64LE(x, 12 + h.length + i * 16); b.writeBigUInt64LE(y, 12 + h.length + i * 16 + 8); });
  const cov = coverage.parse(b);
  assert.deepStrictEqual([cov.count, [...cov.branches.entries()]], [1, [[0x1000n, 3], [0x1008n, 1]]]);
  const result = coverage.byFunction(cov, [{ name: 'f', start: 0x1000n, size: 0xcn }, { name: 'g', start: 0x100cn, size: 0x4n }]);
  const out = coverage.branchOutcomes(cov, list, result);
  assert.deepStrictEqual(result.branches, { branches: 3, outcomes: 6, seen: 3, both: 1, one: 1, never: 1 });
  assert.deepStrictEqual(result.functions.map((f) => [f.name, f.branches, f.outcomes, f.oneWay]), [['f', 2, 3, ['0x1008', 'taken only']], ['g', 1, 0, undefined]]);
  assert.deepStrictEqual(out.list, [{ address: 0x1000n, flags: 3 }, { address: 0x1008n, flags: 1 }, { address: 0x100cn, flags: 0 }]);
  const md = coverage.markdown(result, {});
  assert.ok(/Branch outcomes seen \| 3 of 6 \(50\.0%\) of 3 conditional branches/.test(md) && /`f` \| 2 \| 3 of 4 \| 1 \| 0x1008, taken only/.test(md), md);
  assert.strictEqual(coverage.csv(result).split('\n')[1], 'f,0x1000,12,12,100.0,0,2,4,3');
  // the branches fall on the lines whose code they are in; LCOV gets two outcomes for each
  const counter = coverage.lineCounter(cov, 0n, out.list);
  counter.push(['/src/a.c:', 'a.c    5    0x1000    x', 'a.c    6    0x1008    x', 'a.c    7    0x100c    x', 'a.c    -    0x1018', ''].join('\n'));
  const lines = counter.finish();
  assert.deepStrictEqual(lines.files[0].branches, [[5, 3], [6, 1], [7, 0]]);
  const info = coverage.lcov(lines);
  assert.ok(info.includes('BRDA:5,0,0,1\nBRDA:5,0,1,1\nBRDA:6,1,0,1\nBRDA:6,1,1,0\nBRDA:7,2,0,-\nBRDA:7,2,1,-\nBRF:6\nBRH:3\n'), info);
  // a recording without branches reads as before
  assert.strictEqual(coverage.parse(file({ ranges: 1 }, [[0x1000, 16]])).branches, undefined);
});
