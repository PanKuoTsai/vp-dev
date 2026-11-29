'use strict';
// Run with: node test/pin.test.js (every file: npm test)
const { test } = require('./harness');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const pin = require('../lib/setup/pin');

const C1 = 'a'.repeat(40), C2 = 'b'.repeat(40), C3 = 'c'.repeat(40);

test('pin: bundled qbox.pin.json (version 2: the VP Studio branch of QBox) is valid and matches the bundled catalog', () => {
  const p = pin.readPin(path.join(__dirname, '..', 'qbox.pin.json'));
  assert.strictEqual(p.pinVersion, 2);
  assert.deepStrictEqual([p.qbox.upstream, p.qbox.base, p.qbox.branch], ['https://github.com/qualcomm/qbox.git', 'v7.4.5', 'vp-studio']);
  assert.ok(/^v7\.4\.5-vp\d+$/.test(p.qbox.tag), p.qbox.tag);
  // Not published yet: no clone URL, and a note saying so.
  assert.ok(p.qbox.repository === null || /^https:\/\//.test(p.qbox.repository));
  if (p.qbox.repository === null) assert.match(p.qbox.note, /not published/);
  // No patches: QBox's CMake patches libqemu (PATCHES in package-lock.cmake).
  assert.strictEqual(p.qbox.patches, undefined);
  assert.strictEqual(p.libqemu.patches, undefined);
  assert.match(p.libqemu.note, /PATCHES in package-lock\.cmake/);
  const cat = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'qbox-catalog.json'), 'utf8'));
  assert.strictEqual(cat.qbox.commit, p.qbox.commit);
});

test('pin: readPin refuses short hashes and pin version 1', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-pin-'));
  fs.writeFileSync(path.join(dir, 'p.json'), JSON.stringify({ pinVersion: 2, qbox: { commit: 'adfde79' } }));
  assert.throws(() => pin.readPin(path.join(dir, 'p.json')), /40-character/);
  fs.writeFileSync(path.join(dir, 'p.json'), JSON.stringify({ pinVersion: 1, qbox: { commit: C1, patches: [] } }));
  assert.throws(() => pin.readPin(path.join(dir, 'p.json')), /unsupported pinVersion 1/);
  fs.writeFileSync(path.join(dir, 'p.json'), JSON.stringify({ pinVersion: 2, qbox: { commit: C1, repository: null } }));
  assert.strictEqual(pin.readPin(path.join(dir, 'p.json')).qbox.repository, null);
});

test('pin: gitHead reads detached, loose, packed and worktree refs', () => {
  const os = require('os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-git-'));
  const repo = path.join(root, 'repo');
  const gd = path.join(repo, '.git');
  fs.mkdirSync(path.join(gd, 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(gd, 'HEAD'), C1 + '\n');
  assert.strictEqual(pin.gitHead(repo), C1);
  fs.writeFileSync(path.join(gd, 'HEAD'), 'ref: refs/heads/main\n');
  assert.strictEqual(pin.gitHead(repo), null);
  fs.writeFileSync(path.join(gd, 'packed-refs'), `# pack-refs with: peeled\n${C2} refs/heads/main\n`);
  assert.strictEqual(pin.gitHead(repo), C2);
  fs.writeFileSync(path.join(gd, 'refs', 'heads', 'main'), C3 + '\n');
  assert.strictEqual(pin.gitHead(repo), C3);
  // A worktree: .git is a file; HEAD is in its own git dir, refs in the common one.
  const wt = path.join(root, 'wt');
  const wgd = path.join(gd, 'worktrees', 'wt');
  fs.mkdirSync(wgd, { recursive: true });
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wgd}\n`);
  fs.writeFileSync(path.join(wgd, 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(wgd, 'commondir'), '../..\n');
  assert.strictEqual(pin.gitHead(wt), C3);
  assert.strictEqual(pin.gitHead(path.join(root, 'nothing')), null);
});

test('pin: libqemu sources in a CPM source cache (CPM_SOURCE_CACHE)', () => {
  const os = require('os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-cpm-'));
  const src = path.join(root, 'qbox');
  const lq = path.join(src, 'packages', 'libqemu', '0123abcd');
  fs.mkdirSync(path.join(src, 'build'), { recursive: true });
  fs.mkdirSync(lq, { recursive: true });
  fs.writeFileSync(path.join(src, 'build', 'CMakeCache.txt'),
    `CMAKE_HOME_DIRECTORY:INTERNAL=${src}\nCPM_SOURCE_CACHE:PATH=${path.join(src, 'packages')}\nlibqemu_SOURCE_DIR:STATIC=${lq}\n`);
  const where = pin.qboxSourceOf(path.join(src, 'build', 'platforms-vp'));
  assert.strictEqual(where.libqemu, lq);
  // Only CPM's own record: still found.
  fs.writeFileSync(path.join(src, 'build', 'CMakeCache.txt'), `CMAKE_HOME_DIRECTORY:INTERNAL=${src}\nCPM_PACKAGE_libqemu_SOURCE_DIR:INTERNAL=${lq}\n`);
  assert.strictEqual(pin.qboxSourceOf(path.join(src, 'build', 'platforms-vp')).libqemu, lq);
});

test('pin: versionReport finds the QBox of the simulator and reports mismatches', () => {
  const os = require('os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-ver-'));
  const src = path.join(root, 'qbox');
  fs.mkdirSync(path.join(src, '.git'), { recursive: true });
  fs.mkdirSync(path.join(src, 'build', 'bin'), { recursive: true });
  // The VP Studio branch: the sim agent and the probes are QBox components.
  fs.mkdirSync(path.join(src, 'systemc-components', 'sim_agent'), { recursive: true });
  fs.mkdirSync(path.join(src, 'systemc-components', 'probes'), { recursive: true });
  fs.writeFileSync(path.join(src, 'systemc-components', 'sim_agent', 'CMakeLists.txt'), '');
  fs.writeFileSync(path.join(src, '.git', 'HEAD'), C1 + '\n');
  fs.writeFileSync(path.join(src, 'build', 'CMakeCache.txt'), `# cache\nCMAKE_HOME_DIRECTORY:INTERNAL=${src}\n`);
  const exe = path.join(src, 'build', 'platforms-vp');
  assert.deepStrictEqual(pin.qboxSourceOf(path.join(src, 'build', 'bin', 'x')), { source: src, build: path.join(src, 'build'), libqemu: path.join(src, 'build', '_deps', 'libqemu-src') });
  const lib = path.join(root, 'vp_sim_agent.so');
  const p = { pinVersion: 2, qbox: { commit: C1, tag: 'v7.4.5-vp1' } };

  // All the same: nothing to report.
  fs.writeFileSync(path.join(root, 'vp_sim_agent.json'), JSON.stringify({ qbox: { commit: C1 } }));
  let r = pin.versionReport({ pin: p, exePath: exe, catalog: { qbox: { commit: C1 } }, agentLib: lib });
  assert.deepStrictEqual(r.problems, []);
  assert.strictEqual(r.simulator.commit, C1);
  assert.strictEqual(r.simulator.vpBranch, true);
  assert.match(pin.formatReport(r), /Tested QBox \(qbox\.pin\.json\): a{40} \(v7\.4\.5-vp1\)/);
  assert.match(pin.formatReport(r), /VP Studio branch of QBox: yes/);
  assert.match(pin.formatReport(r), /Everything matches/);
  assert.ok(!/[Pp]atch/.test(pin.formatReport(r)));

  // Simulator moved on: pin, catalog and agent all differ from it.
  fs.writeFileSync(path.join(src, '.git', 'HEAD'), C2 + '\n');
  r = pin.versionReport({ pin: p, exePath: exe, catalog: { qbox: { commit: C1 } }, agentLib: lib });
  assert.deepStrictEqual(r.problems.map((x) => x.level), ['warning', 'warning', 'warning']);
  assert.match(r.problems[0].text, /QBox bbbbbbbbbbbb, but .* tested with QBox aaaaaaaaaaaa/);
  assert.match(r.problems[1].text, /catalog was made from QBox aaaaaaaaaaaa/);
  assert.match(r.problems[2].text, /sim agent was built against QBox aaaaaaaaaaaa/);

  // Agent without a record, catalog off, no agent: notes only where it cannot tell.
  fs.unlinkSync(path.join(root, 'vp_sim_agent.json'));
  r = pin.versionReport({ pin: { pinVersion: 2, qbox: { commit: C2 } }, exePath: exe, catalog: undefined, agentLib: lib });
  assert.deepStrictEqual(r.problems.map((x) => x.level), ['info']);
  assert.match(r.problems[0].text, /does not record/);
  r = pin.versionReport({ pin: p, exePath: path.join(root, 'elsewhere', 'platforms-vp'), catalog: undefined, agentLib: undefined });
  assert.deepStrictEqual(r.problems.map((x) => x.level), ['info']);
  assert.match(pin.formatReport(r), /Simulator: unknown[\s\S]*Component catalog: off[\s\S]*Sim agent: not used/);

  // Upstream QBox (or a QBox from before the branch): said clearly, as a warning.
  fs.rmSync(path.join(src, 'systemc-components', 'sim_agent'), { recursive: true });
  fs.writeFileSync(path.join(root, 'vp_sim_agent.json'), JSON.stringify({ qbox: { commit: C2 } }));
  r = pin.versionReport({ pin: { pinVersion: 2, qbox: { commit: C2 } }, exePath: exe, catalog: undefined, agentLib: lib });
  assert.strictEqual(r.simulator.vpBranch, false);
  assert.deepStrictEqual(r.problems.map((x) => x.level), ['warning']);
  assert.ok(r.problems[0].text.startsWith(`QBox at ${src} is not the VP Studio branch (no systemc-components/sim_agent)`), r.problems[0].text);
  assert.match(pin.formatReport(r), /VP Studio branch of QBox: NO/);
  assert.strictEqual(pin.isVpBranch(path.join(root, 'nothing')), null);
});
