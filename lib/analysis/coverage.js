'use strict';
// Code coverage of guest software without building it for coverage: the sim
// agent (cov.*, 0.20.0) notes the address range of every block of guest code
// that runs while it records. This reads the file it saves and reports,
// against an ELF file, which functions ran and how much of each, and, with
// the line table readelf prints, which source lines (an LCOV file).
// No VS Code dependency.

const MAGIC = 'VPCOV001';
const MIN_AGENT = '0.20.0';
/** The agent version that can keep the blocks of one program only (cov.setEnabled's "program"). */
const PROGRAM_AGENT = '0.22.0';
/** The sim agent that records a position independent program, and which way each conditional branch went. */
const PIE_AGENT = '0.24.0';
const BRANCH_AGENT = '0.24.0';

/**
 * The file the agent wrote (cov.save).
 * Returns { header, count, starts, ends (BigUint64Array each; ranges in address order, not touching) }.
 */
function parse(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12 || buf.toString('latin1', 0, 8) !== MAGIC) throw new Error('not a coverage file (it does not start with VPCOV001)');
  const len = buf.readUInt32LE(8);
  if (12 + len > buf.length) throw new Error('the coverage file is cut short');
  let header;
  try { header = JSON.parse(buf.toString('utf8', 12, 12 + len)); } catch (e) { throw new Error(`the header of the coverage file is not JSON: ${e.message}`); }
  if (!header || header.format !== 'vp-coverage') throw new Error('the header of the coverage file is not a vp-coverage header');
  const body = buf.length - 12 - len;
  if (body % 16) throw new Error('the coverage file is cut short');
  // With branch coverage the header says how many of the pairs are ranges; the branches follow them.
  const withBranches = !!header.branchCoverage && Number.isInteger(header.ranges);
  const count = withBranches ? header.ranges : body / 16;
  if (count * 16 > body) throw new Error('the coverage file is cut short');
  const starts = new BigUint64Array(count);
  const ends = new BigUint64Array(count);
  for (let i = 0, o = 12 + len; i < count; i++, o += 16) {
    starts[i] = buf.readBigUInt64LE(o);
    ends[i] = starts[i] + buf.readBigUInt64LE(o + 8);
  }
  if (!withBranches) return { header, count, starts, ends };
  // address -> 1 the branch was taken | 2 it was not
  const branches = new Map();
  for (let o = 12 + len + count * 16; o < buf.length; o += 16) branches.set(buf.readBigUInt64LE(o), Number(buf.readBigUInt64LE(o + 8) & 3n));
  return { header, count, starts, ends, branches };
}

/** A recording from ranges, for tests and tools: [[start, length], ...] in any order. */
function fromRanges(ranges, header = {}) {
  const sorted = ranges.map(([a, n]) => [BigInt(a), BigInt(a) + BigInt(n)]).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  const merged = [];
  for (const r of sorted) {
    if (merged.length && r[0] <= merged[merged.length - 1][1]) { if (r[1] > merged[merged.length - 1][1]) merged[merged.length - 1][1] = r[1]; } else merged.push(r);
  }
  return { header: Object.assign({ format: 'vp-coverage', version: 1 }, header), count: merged.length, starts: BigUint64Array.from(merged.map((r) => r[0])), ends: BigUint64Array.from(merged.map((r) => r[1])) };
}

/** The index of the first range that ends after `addr`. */
function firstAfter(cov, addr) {
  let lo = 0;
  let hi = cov.count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cov.ends[mid] > addr) hi = mid; else lo = mid + 1;
  }
  return lo;
}

/** Whether the code at `addr` ran. */
function ran(cov, addr) {
  const i = firstAfter(cov, addr);
  return i < cov.count && cov.starts[i] <= addr;
}

/** How many bytes of [from, to) ran, and the stretches that did not: { bytes, gaps: [[from, to]] }. */
function within(cov, from, to) {
  let bytes = 0n;
  const gaps = [];
  let at = from;
  for (let i = firstAfter(cov, from); i < cov.count && cov.starts[i] < to; i++) {
    const a = cov.starts[i] > from ? cov.starts[i] : from;
    const b = cov.ends[i] < to ? cov.ends[i] : to;
    if (a > at) gaps.push([at, a]);
    bytes += BigInt(b) - BigInt(a);
    at = b;
  }
  if (at < to) gaps.push([at, to]);
  return { bytes, gaps };
}

/**
 * Coverage of the functions of an ELF file (elfsym.readSymbols(file).functions).
 * offset: what to add to the file's addresses to get the addresses the code
 * ran at (a kernel with KASLR; 0 otherwise).
 * Returns { functions: [{ name, start, size, covered (bytes), ratio, gaps }]
 *   (functions with a size, in address order, each address once), total: {
 *   functions, entered, full, bytes, covered, ratio }, outside (bytes that ran
 *   outside every function of the file) }.
 */
function byFunction(cov, functions, offset = 0n) {
  const off = BigInt(offset);
  const rows = [];
  let last = -1n;
  let inside = 0n;
  for (const f of functions) {
    const size = BigInt(f.size);
    const start = BigInt(f.start) + off;
    if (size === 0n || start < last) continue; // no size, or an alias inside the function before it
    const w = within(cov, start, start + size);
    rows.push({ name: f.name, start: `0x${start.toString(16)}`, size: Number(size), covered: Number(w.bytes), ratio: Number(w.bytes) / Number(size), gaps: w.gaps.map(([a, b]) => [`0x${a.toString(16)}`, Number(b - a)]) });
    inside += w.bytes;
    last = start + size;
  }
  let all = 0n;
  for (let i = 0; i < cov.count; i++) all += BigInt(cov.ends[i]) - BigInt(cov.starts[i]);
  const bytes = rows.reduce((n, r) => n + r.size, 0);
  const covered = rows.reduce((n, r) => n + r.covered, 0);
  return {
    functions: rows,
    total: { functions: rows.length, entered: rows.filter((r) => r.covered > 0).length, full: rows.filter((r) => r.covered === r.size).length, bytes, covered, ratio: bytes ? covered / bytes : 0 },
    outside: Number(all - inside),
  };
}

/**
 * Reads what `readelf --debug-dump=decodedline` prints (LC_ALL=C), in pieces:
 * push(text) as it comes, end() at the end. onRow(file, line, address) is
 * called for each row that is a line (the rows that end a sequence are not).
 */
function lineScanner(onRow, onEnd) {
  let dir = '';
  let rest = '';
  const take = (raw) => {
    const l = raw.trimEnd();
    if (!l) return;
    if (l.endsWith(':') && !/\s0x[0-9a-fA-F]+/.test(l)) {
      // "CU: ./src/a.c:" or "/path/to/a.c:": the file the rows below belong to.
      const p = l.slice(0, -1).replace(/^CU:\s*/, '');
      if (!/^Contents of |^Raw dump|^Decoded dump/.test(p)) dir = p;
      return;
    }
    const m = /^(.*\S)\s+(\d+)\s+(0x[0-9a-fA-F]+)(\s|$)/.exec(l);
    if (!m) {
      // "file  -  0x1060": where a sequence of rows ends.
      const e = onEnd && /^.*\S\s+-\s+(0x[0-9a-fA-F]+)(\s|$)/.exec(l);
      if (e) onEnd(BigInt(e[1]));
      return;
    }
    const name = m[1];
    // readelf shortens the name in the row; the header before it has the path.
    onRow(dir && (dir === name || dir.endsWith('/' + name) || name.includes('...')) ? dir : name, Number(m[2]), BigInt(m[3]));
  };
  return {
    push(text) {
      const parts = (rest + text).split('\n');
      rest = parts.pop();
      for (const p of parts) take(p);
    },
    end() { if (rest) take(rest); rest = ''; },
  };
}

/**
 * The first rows of a unit come under the unit's name, with the bare file
 * name. The path the same file has elsewhere in the table, when there is
 * exactly one: Map bare name -> path.
 */
function fullPaths(files) {
  const paths = new Map();
  for (const f of files) {
    if (!f.includes('/')) continue;
    const base = f.slice(f.lastIndexOf('/') + 1);
    if (!paths.has(base)) paths.set(base, new Set());
    paths.get(base).add(f);
  }
  const out = new Map();
  for (const f of files) {
    const known = !f.includes('/') && paths.get(f);
    if (known && known.size === 1) out.set(f, [...known][0]);
  }
  return out;
}

/** The line table as rows: [{ file, line, address (BigInt) }]. For small programs; a kernel's is read with lineCounter. */
function parseLineTable(text) {
  const rows = [];
  const s = lineScanner((file, line, address) => rows.push({ file, line, address }));
  s.push(text);
  s.end();
  const full = fullPaths(new Set(rows.map((r) => r.file)));
  for (const r of rows) if (full.has(r.file)) r.file = full.get(r.file);
  return rows;
}

/**
 * Coverage of source lines, counted while the line table is read: push(text)
 * as readelf prints it, finish() for the result. A line ran when the code at
 * one of its addresses did. offset: what to add to the file's addresses.
 * finish() returns { files: [{ file, lines: [[line, ran]] (in line order),
 * total, covered }] (by file name), total, covered }.
 */
function lineCounter(cov, offset = 0n, branches = null) {
  const off = BigInt(offset);
  const files = new Map();
  // The branches (branchOutcomes().list, in address order) of the row before: a row's code runs up to the next row.
  const placed = new Map(); // file -> [[line, flags]]
  let before = null;
  const place = (until) => {
    if (!branches || !before || until <= before.address) return;
    let lo = 0;
    let hi = branches.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (branches[mid].address < before.address) lo = mid + 1; else hi = mid; }
    for (; lo < branches.length && branches[lo].address < until; lo++) {
      let list = placed.get(before.file);
      if (!list) placed.set(before.file, (list = []));
      list.push([before.line, branches[lo].flags]);
    }
  };
  const scan = lineScanner((file, line, address) => {
    let f = files.get(file);
    if (!f) files.set(file, (f = new Map()));
    if (!f.get(line)) f.set(line, ran(cov, address + off));
    if (branches) { place(address); before = { file, line, address }; }
  }, (address) => { place(address); before = null; });
  return {
    push: (text) => scan.push(text),
    finish() {
      scan.end();
      for (const [bare, full] of fullPaths(new Set(files.keys()))) {
        const into = files.get(full);
        for (const [line, hit] of files.get(bare)) into.set(line, into.get(line) || hit);
        files.delete(bare);
        if (placed.has(bare)) { placed.set(full, (placed.get(full) || []).concat(placed.get(bare))); placed.delete(bare); }
      }
      const out = [];
      let total = 0;
      let covered = 0;
      for (const [file, lines] of [...files.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        const list = [...lines.entries()].sort((a, b) => a[0] - b[0]);
        const c = list.filter(([, hit]) => hit).length;
        out.push(Object.assign({ file, lines: list, total: list.length, covered: c }, branches ? { branches: (placed.get(file) || []).sort((a, b) => a[0] - b[0]) } : {}));
        total += list.length;
        covered += c;
      }
      return { files: out, total, covered };
    },
  };
}

/** Coverage of source lines from rows (parseLineTable); see lineCounter for the result. */
function byLine(cov, rows, offset = 0n) {
  const off = BigInt(offset);
  const files = new Map();
  for (const r of rows) {
    let f = files.get(r.file);
    if (!f) files.set(r.file, (f = new Map()));
    f.set(r.line, (f.get(r.line) || false) || ran(cov, r.address + off));
  }
  const out = [];
  let total = 0;
  let covered = 0;
  for (const [file, lines] of [...files.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const list = [...lines.entries()].sort((a, b) => a[0] - b[0]);
    const n = list.filter(([, hit]) => hit).length;
    out.push({ file, lines: list, total: list.length, covered: n });
    total += list.length;
    covered += n;
  }
  return { files: out, total, covered };
}

/**
 * Run readelf on an ELF file and count its line coverage as the output comes
 * (a kernel's line table is hundreds of megabytes of text). Resolves the
 * lineCounter result, or null when readelf prints no line table or cannot be
 * run. opts: { readelf (the command; default "readelf"), signal }.
 */
function linesOf(cov, elf, offset = 0n, opts = {}) {
  const cp = require('child_process');
  return new Promise((resolve) => {
    let p;
    try {
      p = cp.spawn(opts.readelf || 'readelf', ['--debug-dump=decodedline', elf], { env: Object.assign({}, process.env, { LC_ALL: 'C' }), stdio: ['ignore', 'pipe', 'ignore'], signal: opts.signal });
    } catch (e) { resolve(null); return; }
    const counter = lineCounter(cov, offset, opts.branches || null);
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => counter.push(d));
    p.on('error', () => resolve(null));
    p.on('close', (code) => {
      if (code !== 0) { resolve(null); return; }
      const r = counter.finish();
      resolve(r.total ? r : null);
    });
  });
}

/** The line coverage as an LCOV tracefile (genhtml, and the coverage views of editors, read it). */
function lcov(lines, testName = 'vp_studio') {
  const out = [];
  for (const f of lines.files) {
    out.push(`TN:${testName}`, `SF:${f.file}`);
    for (const [line, hit] of f.lines) out.push(`DA:${line},${hit ? 1 : 0}`);
    if (f.branches && f.branches.length) {
      // Each conditional branch is a block with two outcomes: taken, not taken. "-": the branch itself never ran.
      let hit = 0;
      f.branches.forEach(([line, flags], k) => {
        out.push(`BRDA:${line},${k},0,${flags ? (flags & 1 ? 1 : 0) : '-'}`, `BRDA:${line},${k},1,${flags ? (flags & 2 ? 1 : 0) : '-'}`);
        hit += (flags & 1) + ((flags >> 1) & 1);
      });
      out.push(`BRF:${f.branches.length * 2}`, `BRH:${hit}`);
    }
    out.push(`LF:${f.total}`, `LH:${f.covered}`, 'end_of_record');
  }
  return out.join('\n') + '\n';
}

const pct = (r) => `${(r * 100).toFixed(1)}%`;
const num = (v) => Number(v).toLocaleString('en-US');

/** The function coverage as CSV: one row for each function. */
function csv(result) {
  const q = (s) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const br = !!result.branches;
  return [`function,address,bytes,ran_bytes,ran_percent,stretches_not_run${br ? ',branches,branch_outcomes,branch_outcomes_seen' : ''}`]
    .concat(result.functions.map((f) => `${q(f.name)},${f.start},${f.size},${f.covered},${(f.ratio * 100).toFixed(1)},${f.gaps.length}${br ? `,${f.branches || 0},${(f.branches || 0) * 2},${f.outcomes || 0}` : ''}`)).join('\n') + '\n';
}

/**
 * The report as Markdown. opts: { title, symbolFile, offset, header (of the
 * recording), lines (byLine's result, optional), files: { csv, lcov }, limit
 * (rows of each list; default 40) }.
 */
function markdown(result, opts = {}) {
  const t = result.total;
  const limit = opts.limit || 40;
  const h = opts.header || {};
  const out = [`# ${opts.title || 'Code coverage'}`, ''];
  if (opts.symbolFile) out.push(`Against \`${opts.symbolFile}\`${opts.offset ? ` (its addresses moved by 0x${BigInt(opts.offset).toString(16)})` : ''}.`, '');
  out.push('| | |', '|---|---:|');
  out.push(`| Functions that ran | ${num(t.entered)} of ${num(t.functions)} (${pct(t.functions ? t.entered / t.functions : 0)}) |`);
  out.push(`| Functions that ran from end to end | ${num(t.full)} |`);
  out.push(`| Code that ran | ${num(t.covered)} of ${num(t.bytes)} bytes (${pct(t.ratio)}) |`);
  if (result.branches) {
    const b = result.branches;
    out.push(`| Branch outcomes seen | ${num(b.seen)} of ${num(b.outcomes)} (${pct(b.outcomes ? b.seen / b.outcomes : 0)}) of ${num(b.branches)} conditional branches |`);
    out.push(`| Branches that went both ways | ${num(b.both)} |`, `| Branches that went one way only | ${num(b.one)} |`, `| Branches that never ran | ${num(b.never)} |`);
  }
  if (opts.lines) out.push(`| Source lines that ran | ${num(opts.lines.covered)} of ${num(opts.lines.total)} (${pct(opts.lines.total ? opts.lines.covered / opts.lines.total : 0)}) in ${num(opts.lines.files.length)} files |`);
  if (result.outside) out.push(`| Code that ran outside these functions (${h.program ? 'code of the program that no symbol names' : 'other programs, kernel modules'}) | ${num(result.outside)} bytes |`);
  out.push('');
  if (h.full) out.push('**The recording is not whole**: it reached the most blocks it keeps (the sim agent\'s `coverage_blocks`), and code that ran after that is missing.', '');
  if (h.program) out.push(`Only this program was recorded: ${num(h.programBlocks || 0)} blocks of its code${h.otherBlocks ? `, and ${num(h.otherBlocks)} blocks at the same addresses that were another program's were left out` : ''}. The kernel and the libraries are not in the recording.`, '');
  if (h.complete === false) out.push('**Code that had already run before the recording began may be missing**: this libqemu cannot throw its translated code away, so only code that ran for the first time was seen.', '');
  const never = result.functions.filter((f) => f.covered === 0).sort((a, b) => b.size - a.size);
  const partly = result.functions.filter((f) => f.covered > 0 && f.covered < f.size).sort((a, b) => (b.size - b.covered) - (a.size - a.covered));
  if (partly.length) {
    out.push(`## Functions that ran in part (${num(partly.length)})`, '', 'Largest part not run first.', '', '| Function | Bytes | Ran | Not run | First stretch not run |', '|---|---:|---:|---:|---|');
    for (const f of partly.slice(0, limit)) out.push(`| \`${f.name}\` | ${num(f.size)} | ${pct(f.ratio)} | ${num(f.size - f.covered)} | ${f.gaps[0] ? `${f.gaps[0][0]}, ${num(f.gaps[0][1])} bytes` : ''} |`);
    if (partly.length > limit) out.push('', `…and ${num(partly.length - limit)} more${opts.files && opts.files.csv ? ` (all of them are in \`${opts.files.csv}\`)` : ''}.`);
    out.push('');
  }
  if (never.length) {
    out.push(`## Functions that did not run (${num(never.length)})`, '', 'Largest first.', '', '| Function | Address | Bytes |', '|---|---|---:|');
    for (const f of never.slice(0, limit)) out.push(`| \`${f.name}\` | ${f.start} | ${num(f.size)} |`);
    if (never.length > limit) out.push('', `…and ${num(never.length - limit)} more${opts.files && opts.files.csv ? ` (all of them are in \`${opts.files.csv}\`)` : ''}.`);
    out.push('');
  }
  if (result.branches) {
    const oneWay = result.functions.filter((f) => f.covered > 0 && (f.branches || 0) * 2 > (f.outcomes || 0)).sort((a, b) => (b.branches * 2 - b.outcomes) - (a.branches * 2 - a.outcomes));
    if (oneWay.length) {
      out.push(`## Functions with branch outcomes not seen (${num(oneWay.length)})`, '', 'Of the functions that ran; most outcomes not seen first. Each conditional branch has two outcomes: taken, and not taken.', '',
        '| Function | Branches | Outcomes seen | Not seen | First branch that went one way only |', '|---|---:|---:|---:|---|');
      for (const f of oneWay.slice(0, limit)) out.push(`| \`${f.name}\` | ${num(f.branches)} | ${num(f.outcomes)} of ${num(f.branches * 2)} | ${num(f.branches * 2 - f.outcomes)} | ${f.oneWay ? `${f.oneWay[0]}, ${f.oneWay[1]}` : ''} |`);
      if (oneWay.length > limit) out.push('', `…and ${num(oneWay.length - limit)} more${opts.files && opts.files.csv ? ` (all of them are in \`${opts.files.csv}\`)` : ''}.`);
      out.push('');
    }
  }
  if (opts.lines) {
    const worst = opts.lines.files.filter((f) => f.total).sort((a, b) => (b.total - b.covered) - (a.total - a.covered));
    out.push('## Source files', '', 'Most lines not run first.', '', '| File | Lines | Ran |', '|---|---:|---:|');
    for (const f of worst.slice(0, limit)) out.push(`| \`${f.file}\` | ${num(f.total)} | ${num(f.covered)} (${pct(f.covered / f.total)}) |`);
    if (opts.files && opts.files.lcov) out.push('', `Every line is in \`${opts.files.lcov}\` (LCOV): \`genhtml\` makes pages of it, and coverage extensions of editors show it in the source.`);
    out.push('');
  }
  out.push('How to read it: a block of code counts as run from its first instruction to its last, so a line counts when the block it is in was entered. '
    + 'What ran is what ran between the start and the end of the recording, on every CPU. Addresses are virtual: a recording of everything is for a kernel or bare-metal software; '
    + 'for a program of the guest, record that program alone.'
    + (result.branches ? ' Branches: the conditional branches of the A64 code in the file\'s .text (B.cond, CBZ, CBNZ, TBZ, TBNZ), each with the ways it went while it was recorded; a compiler turns one condition of the source into one or several of them, or into none (a conditional select).' : ''));
  return out.join('\n') + '\n';
}

/**
 * How the sim agent tells one program of the guest from the others that use
 * the same addresses (cov.setEnabled's "program"): the range of its text, and
 * for every 4 KiB page of it 16 bytes of its code at a known address. For a
 * position independent program or a shared library (sim agent 0.24.0), which
 * the guest loads where it decides, "relative" is true: a page is known by
 * bytes no other page has at that place, and what is recorded are the
 * addresses of the file ("unknown": pages that could not be told apart).
 * Returns { from, until (hex strings), pages: [{ address, bytes }] }.
 */
function programSignature(file) {
  const fs = require('fs');
  const info = require('./elfsym').elfInfo(file);
  if ((info.type !== 'exec' && info.type !== 'dyn') || info.text === undefined || !info.textSize) throw new Error(`${file} is not a program or a shared library with a .text section`);
  if (info.text >> 63n) throw new Error(`${file} is linked in the kernel's half of the address space: record everything instead`);
  const text = Buffer.alloc(info.textSize);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, text, 0, info.textSize, info.textOffset); } finally { fs.closeSync(fd); }
  const from = info.text;
  const until = info.text + BigInt(info.textSize);
  const pages = [];
  if (info.type === 'dyn') {
    // Position independent: the guest decides where it is loaded, so a page is known by 16 bytes of it alone.
    // They have to be bytes no other page has at the same place: try a few places in the page.
    // That is: at one place in the page, bytes that no other page has at that place.
    const at = (page, o) => {
      const address = (page << 12n) + BigInt(o);
      if (address < from || address + 16n > until) return null;
      const i = Number(address - from);
      return { address, hex: text.subarray(i, i + 16).toString('hex') };
    };
    const first = from >> 12n;
    const places = [];
    for (let o = 0; o < 0x1000; o += 0x100) {
      const count = new Map();
      for (let page = first; page << 12n < until; page++) { const x = at(page, o); if (x) count.set(x.hex, (count.get(x.hex) || 0) + 1); }
      places.push({ o, count });
    }
    let unknown = 0;
    for (let page = first; page << 12n < until; page++) {
      const place = places.find(({ o, count }) => { const x = at(page, o); return x && count.get(x.hex) === 1 && !/^(00)+$/.test(x.hex); });
      if (!place) { unknown++; continue; }
      const x = at(page, place.o);
      pages.push({ address: `0x${x.address.toString(16)}`, bytes: x.hex });
    }
    if (!pages.length) throw new Error(`${file}: no page of its code can be told from the others`);
    return { from: `0x${from.toString(16)}`, until: `0x${until.toString(16)}`, relative: true, pages, unknown };
  }
  for (let page = from >> 12n; page << 12n < until; page++) {
    const address = page << 12n > from ? page << 12n : from;
    const at = Number(address - from);
    const bytes = text.subarray(at, Math.min(at + 16, text.length));
    pages.push({ address: `0x${address.toString(16)}`, bytes: bytes.toString('hex') });
  }
  return { from: `0x${from.toString(16)}`, until: `0x${until.toString(16)}`, pages };
}

/** The conditional branches of the A64 code in an ELF file's .text: [{ address, target }] (BigInt), in address order. */
function staticBranches(file) {
  const fs = require('fs');
  const info = require('./elfsym').elfInfo(file);
  if (info.text === undefined || !info.textSize) return [];
  const text = Buffer.alloc(info.textSize);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, text, 0, info.textSize, info.textOffset); } finally { fs.closeSync(fd); }
  return branchesIn(text, info.text);
}

/** The same in a buffer of code that starts at address `base`. */
function branchesIn(text, base) {
  const out = [];
  for (let o = 0; o + 4 <= text.length; o += 4) {
    const i = text.readUInt32LE(o);
    let off;
    if ((i & 0xff000000) >>> 0 === 0x54000000 || (i & 0x7e000000) >>> 0 === 0x34000000) off = ((i >>> 5) & 0x7ffff) << 13 >> 13;
    else if ((i & 0x7e000000) >>> 0 === 0x36000000) off = ((i >>> 5) & 0x3fff) << 18 >> 18;
    else continue;
    if (off === 1) continue; // to the next instruction: no outcome to tell apart
    const address = BigInt(base) + BigInt(o);
    out.push({ address, target: address + BigInt(off * 4) });
  }
  return out;
}

/**
 * Which way the branches went. cov: a recording with branches (parse);
 * list: staticBranches; result: byFunction's, whose functions get "branches",
 * "outcomes" (seen, of 2 for each branch) and "oneWay" (the first branch that
 * went one way only: [address, 'taken only' | 'never taken']), and which gets
 * "branches": { branches, outcomes, seen, both, one, never }. Returns
 * { list: [{ address, flags }] } with the addresses of the file.
 */
function branchOutcomes(cov, list, result, offset = 0n) {
  const off = BigInt(offset);
  const rows = result.functions.map((f) => ({ f, start: BigInt(f.start) - off, end: BigInt(f.start) - off + BigInt(f.size) }));
  for (const r of rows) { r.f.branches = 0; r.f.outcomes = 0; }
  const total = { branches: 0, outcomes: 0, seen: 0, both: 0, one: 0, never: 0 };
  const out = [];
  let k = 0;
  for (const b of list) {
    while (k < rows.length && rows[k].end <= b.address) k++;
    const inside = k < rows.length && rows[k].start <= b.address ? rows[k].f : null;
    if (!inside) continue; // a word between the functions that only looks like a branch
    const flags = (cov.branches && cov.branches.get(b.address + off)) || 0;
    const seen = (flags & 1) + ((flags >> 1) & 1);
    inside.branches++;
    inside.outcomes += seen;
    if (seen === 1 && !inside.oneWay) inside.oneWay = [`0x${(b.address + off).toString(16)}`, flags & 1 ? 'taken only' : 'never taken'];
    total.branches++;
    total.seen += seen;
    total[seen === 2 ? 'both' : seen === 1 ? 'one' : 'never']++;
    out.push({ address: b.address, flags });
  }
  total.outcomes = total.branches * 2;
  result.branches = total;
  return { list: out };
}

/**
 * Write the reports of a saved recording against an ELF file: <file>.md,
 * <file>.csv and, when readelf prints a line table for it, <file>.info
 * (LCOV). opts: { offset, lines (false: do not look for a line table),
 * readelf, signal, functions (already read symbols) }. Resolves { result,
 * lines (or null), files: { md, csv, lcov } }.
 */
async function writeReport(file, elf, opts = {}) {
  const fs = require('fs');
  const path = require('path');
  const cov = parse(fs.readFileSync(file));
  const functions = opts.functions || require('./elfsym').readSymbols(elf).functions;
  const offset = opts.offset || 0n;
  const result = byFunction(cov, functions, offset);
  // A recording with branches: every conditional branch of the file, and which way it went.
  const outcomes = cov.branches ? branchOutcomes(cov, staticBranches(elf), result, offset) : null;
  const lines = opts.lines === false ? null : await linesOf(cov, elf, offset, Object.assign({}, opts, { branches: outcomes ? outcomes.list : null }));
  const base = path.basename(file);
  const files = { md: `${file}.md`, csv: `${file}.csv`, lcov: lines ? `${file}.info` : null };
  fs.writeFileSync(files.csv, csv(result));
  if (lines) fs.writeFileSync(files.lcov, lcov(lines));
  fs.writeFileSync(files.md, markdown(result, { title: `Code coverage: ${path.basename(elf)}`, symbolFile: elf, offset, header: cov.header, lines, files: { csv: `${base}.csv`, lcov: lines ? `${base}.info` : null } }));
  return { result, lines, files };
}

module.exports = { PROGRAM_AGENT, PIE_AGENT, BRANCH_AGENT, staticBranches, branchesIn, branchOutcomes, programSignature, MAGIC, MIN_AGENT, parse, fromRanges, ran, within, byFunction, parseLineTable, byLine, lineCounter, linesOf, writeReport, lcov, csv, markdown };
