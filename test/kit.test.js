'use strict';
// Run with: node test/kit.test.js (every file: npm test)
const { test, testAsync } = require('./harness');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

test('kit file names: one .tar.gz, never doubled by a save dialog', () => {
  const kit = require('../lib/setup/kit');
  assert.strictEqual(kit.kitFileName('/w/kits/p-kit.tar.gz'), '/w/kits/p-kit.tar.gz');
  // VS Code's own save dialog appends the filter's extension again.
  assert.strictEqual(kit.kitFileName('/w/kits/p-kit.tar.gz.tar.gz'), '/w/kits/p-kit.tar.gz');
  assert.strictEqual(kit.kitFileName('/w/kits/p-kit.tar.gz.gz'), '/w/kits/p-kit.tar.gz');
  assert.strictEqual(kit.kitFileName('/w/kits/p-kit.tgz'), '/w/kits/p-kit.tgz');
  assert.strictEqual(kit.kitFileName('/w/kits/p-kit.tgz.tar.gz'), '/w/kits/p-kit.tgz');
  assert.strictEqual(kit.kitFileName('/w/kits/p-kit'), '/w/kits/p-kit.tar.gz');
  assert.strictEqual(kit.kitFileName('/w/kits/p-kit.gz'), '/w/kits/p-kit.tar.gz');
  assert.strictEqual(kit.kitFileName('/w/v1.2/p'), '/w/v1.2/p.tar.gz');
});

testAsync('kit: tar archives with long names, read back and by GNU tar', async () => {
  const tar = require('../lib/setup/tar');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-tar-'));
  const big = path.join(dir, 'big.bin');
  fs.writeFileSync(big, Buffer.alloc(70000, 7));
  const long1 = `k/${'a'.repeat(90)}/${'b'.repeat(60)}.txt`; // ustar prefix + name
  const long2 = `k/${'c'.repeat(300)}.txt`; // needs a pax header
  assert.deepStrictEqual(tar.splitName(long1), { prefix: `k/${'a'.repeat(90)}`, name: `${'b'.repeat(60)}.txt` });
  assert.strictEqual(tar.splitName(long2), null);
  assert.strictEqual(tar.paxRecord('path', 'x'), '9 path=x\n'); // the length counts itself
  assert.strictEqual(tar.paxRecord('path', 'y'.repeat(92)), '102 path=' + 'y'.repeat(92) + '\n'); // 99 + 3 digits: the carry case
  assert.throws(() => tar.cleanPath('k/../etc/passwd'), /unsafe/);
  assert.strictEqual(tar.cleanPath('./k//x'), 'k/x');
  const out = path.join(dir, 'a.tar.gz');
  const w = await tar.write(out, [
    { path: 'k/first.json', data: '{"x":1}' },
    { path: long1, data: 'one' },
    { path: long2, file: big },
    { path: 'k/empty', data: '' },
    { path: 'k/sums', data: (files) => files.map((f) => `${f.sha256}  ${f.path}`).join('\n') },
  ]);
  assert.strictEqual(w.files.length, 5);
  assert.strictEqual(w.files[2].sha256, crypto.createHash('sha256').update(fs.readFileSync(big)).digest('hex'));
  const back = {};
  const got = await tar.read(out, (e) => {
    if (e.type !== 'file') return undefined;
    const chunks = [];
    return new (require('stream').Writable)({ write(c, enc, cb) { chunks.push(c); cb(); }, final(cb) { back[e.path] = Buffer.concat(chunks); cb(); } });
  });
  assert.deepStrictEqual(got.map((f) => f.path), ['k/first.json', long1, long2, 'k/empty', 'k/sums']);
  assert.strictEqual(back[long1].toString(), 'one');
  assert.strictEqual(back[long2].length, 70000);
  assert.strictEqual(back['k/empty'].length, 0);
  assert.strictEqual(back['k/sums'].toString().split('\n').length, 4);
  assert.strictEqual((await tar.readFile(out, 'k/first.json')).toString(), '{"x":1}');
  const gnu = require('child_process').spawnSync('tar', ['-tzf', out], { encoding: 'utf8' });
  if (gnu.status === 0) assert.deepStrictEqual(gnu.stdout.trim().split('\n'), ['k/first.json', long1, long2, 'k/empty', 'k/sums']);
  fs.writeFileSync(path.join(dir, 'not.tar.gz'), 'hello');
  await assert.rejects(tar.read(path.join(dir, 'not.tar.gz'), () => undefined));
});

testAsync('kit: plan, export and import of a platform with its files and a model', async () => {
  const kit = require('../lib/setup/kit');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-kit-'));
  const w = (rel, data) => { const f = path.join(base, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };
  w('src/common/u.lua', '-- prelude');
  w('src/plat/fw/k.bin', Buffer.alloc(1000, 1));
  w('src/plat/fw/dtb', 'dtb');
  w('src/plat/disk.img', Buffer.alloc(5000, 2));
  const abs = w('elsewhere/app.elf', '\x7fELF....');
  w('src/models/m1/m1.model.json', JSON.stringify({ name: 'm1' }));
  w('src/models/m1/src/m1.cc', '// model');
  w('src/models/m1/build/m1.so', 'binary');
  const pin = w('pin/qbox.pin.json', JSON.stringify({ pinVersion: 2, qbox: { branch: 'vp-studio', tag: 'v7.4.5-vp1', commit: 'a'.repeat(40), repository: null } }));
  const doc = {
    schemaVersion: '0.2', name: 'kp', description: 'kit test',
    luaPrelude: ['${TOP}../common/u.lua'],
    variables: [{ name: 'FW', value: '${TOP}fw' }, { name: 'ADDR', value: '0x1000' }],
    modules: {
      router: { type: 'router' },
      blk: { type: 'virtio_mmio_blk', params: { blkdev_str: 'file=${TOP}disk.img,format=raw,if=none' } },
      m: { type: 'm1', dylib: '${TOP}../models/m1/build/m1' },
      load: { type: 'loader', entries: [
        { bin_file: '${FW}/k.bin', address: '${ADDR}' },
        { bin_file: '${TOP}fw/dtb', address: '0x2000' },
        { elf_file: abs },
        { bin_file: '${TOP}nope.bin', address: '0x3000' },
      ] },
    },
  };
  const platformFile = w('src/plat/kp.platform.json', JSON.stringify(doc, null, 2));
  const p = kit.plan(doc, platformFile, { pinFile: pin, bundledTypes: ['cpu_arm_cortexA73'] });
  assert.strictEqual(p.root, path.join(base, 'src'));
  assert.strictEqual(p.platformPath, 'platform/plat/kp.platform.json');
  const byPath = Object.fromEntries(p.files.map((f) => [f.path, f.role]));
  assert.deepStrictEqual(byPath, {
    'platform/_external/app.elf': 'image',
    'platform/common/u.lua': 'lua',
    'platform/models/m1/m1.model.json': 'model',
    'platform/models/m1/src/m1.cc': 'model',
    'platform/plat/disk.img': 'disk',
    'platform/plat/fw/dtb': 'image',
    'platform/plat/fw/k.bin': 'image',
    'qbox/qbox.pin.json': 'qbox',
  });
  assert.deepStrictEqual(p.missing.map((m) => m.ref), ['${TOP}nope.bin']);
  assert.deepStrictEqual(p.rewrites, [{ token: abs, replacement: '${TOP}../_external/app.elf' }]);
  assert.deepStrictEqual(p.models.map((m) => [m.name, m.path]), [['m1', 'platform/models/m1']]);
  assert.deepStrictEqual(kit.largeFiles(p, 4000), ['platform/plat/disk.img']);
  await assert.rejects(kit.exportKit(p, path.join(base, 'x.tar.gz')), /files not found: \$\{TOP\}nope.bin/);

  const archive = path.join(base, 'out', 'kp-kit.tar.gz');
  const m = await kit.exportKit(p, archive, { allowMissing: true, omit: new Set(['platform/plat/disk.img']), urls: { 'platform/plat/disk.img': 'https://example.com/disk.img' }, vpStudio: '9.9.9' });
  assert.strictEqual(m.omitted.length, 1);
  assert.strictEqual(m.omitted[0].sha256, crypto.createHash('sha256').update(Buffer.alloc(5000, 2)).digest('hex'));
  assert.ok(!m.files.some((f) => f.path === 'platform/plat/disk.img'));
  assert.strictEqual(m.qbox.commit, 'a'.repeat(40));
  // The QBox part names the VP Studio branch; there are no patches any more.
  assert.deepStrictEqual([m.qbox.branch, m.qbox.tag, m.qbox.repository, m.qbox.patches, m.qbox.libqemuPatches], ['vp-studio', 'v7.4.5-vp1', null, undefined, undefined]);

  const head = await kit.readManifest(archive);
  assert.strictEqual(head.top, 'kp-kit');
  assert.strictEqual(head.manifest.vpStudio, '9.9.9');
  const recv = path.join(base, 'recv');
  const r = await kit.importKit(archive, recv);
  assert.deepStrictEqual(r.bad, []);
  assert.deepStrictEqual(r.extra, []);
  assert.strictEqual(r.platform, path.join(recv, 'kp-kit', 'platform', 'plat', 'kp.platform.json'));
  const text = fs.readFileSync(r.platform, 'utf8');
  const got = JSON.parse(text);
  assert.strictEqual(got.modules.load.entries[2].elf_file, '${TOP}../_external/app.elf');
  assert.strictEqual(got.modules.m.dylib, '${TOP}../models/m1/build/m1');
  assert.ok(fs.existsSync(path.join(path.dirname(r.platform), '..', '_external', 'app.elf')));
  assert.ok(!fs.existsSync(path.join(recv, 'kp-kit', 'platform', 'models', 'm1', 'build')));
  const readme = fs.readFileSync(path.join(recv, 'kp-kit', 'README.md'), 'utf8');
  assert.match(readme, /platform\/plat\/disk\.img/);
  assert.match(readme, /https:\/\/example\.com\/disk\.img/);
  assert.match(readme, /Build Model/);
  assert.match(readme, /VP Studio branch of QBox \(branch `vp-studio`, tag `v7\.4\.5-vp1`\), commit `a{40}`/);
  assert.ok(!/patch/.test(readme));
  assert.strictEqual(kit.findKitRoot(r.platform), path.join(recv, 'kp-kit'));
  // The left-out disk image: missing, then added.
  let rep = kit.omittedReport(r.dir, r.manifest);
  assert.deepStrictEqual(rep.map((x) => x.state), ['missing']);
  fs.writeFileSync(rep[0].file, Buffer.alloc(5000, 2));
  assert.deepStrictEqual(kit.omittedReport(r.dir, r.manifest).map((x) => x.state), ['present']);
  assert.strictEqual(await kit.checkOmitted(rep[0], rep[0].file), true);
  fs.writeFileSync(rep[0].file, Buffer.alloc(5000, 3));
  assert.strictEqual(await kit.checkOmitted(rep[0], rep[0].file), false);
  // Unpacking again needs overwrite; a damaged file is reported.
  await assert.rejects(kit.importKit(archive, recv), (e) => e.code === 'EEXIST');
  fs.writeFileSync(path.join(r.dir, 'SHA256SUMS'), fs.readFileSync(path.join(r.dir, 'SHA256SUMS'), 'utf8')); // unchanged
  const again = await kit.importKit(archive, recv, { overwrite: true });
  assert.deepStrictEqual(again.bad, []);
  await assert.rejects(kit.readManifest(path.join(base, 'src', 'plat', 'fw', 'dtb')), /not a VP Studio kit/);
  // Rewrites only touch JSON strings, and keep the rest of the text.
  assert.strictEqual(kit.rewriteText('{ "a": "/x/y.bin", "b": 1 } // /x/y.bin', [{ token: '/x/y.bin', replacement: '${TOP}z.bin' }]), '{ "a": "${TOP}z.bin", "b": 1 } // /x/y.bin');
  assert.deepStrictEqual(kit.tokensOf('file=${TOP}a.img,format=raw'), ['${TOP}a.img', 'raw']);
});

test('kit: vp-run options', () => {
  const { parseArgs, UsageError } = require('../bin/vp-run.js');
  const o = parseArgs(['--export-kit', 'k.tar.gz', '--omit', 'image_ext4.img', '--omit-larger', '512', '--url', 'image_ext4.img=https://x/y', 'p.platform.json']);
  assert.strictEqual(o.exportKit, 'k.tar.gz');
  assert.deepStrictEqual(o.omit, ['image_ext4.img']);
  assert.strictEqual(o.omitLarger, 512);
  assert.deepStrictEqual(o.urls, { 'image_ext4.img': 'https://x/y' });
  const i = parseArgs(['--import-kit', 'k.tar.gz', '--into', '/tmp/x']);
  assert.strictEqual(i.importKit, 'k.tar.gz');
  assert.strictEqual(i.into, '/tmp/x');
  assert.throws(() => parseArgs(['--import-kit', 'k.tar.gz', 'p.platform.json']), UsageError);
  assert.throws(() => parseArgs(['--url', 'nourl', 'p.platform.json']), UsageError);
});

/** A hand-made .tar (ustar), so paths and order can be anything an attacker writes. */
function rawTar(entries) {
  const blocks = [];
  for (const e of entries) {
    const data = Buffer.from(e.data || '');
    const h = Buffer.alloc(512, 0);
    h.write(e.path, 0, 100, 'utf8');
    h.write('0000644\0', 100, 'ascii');
    h.write('0000000\0', 108, 'ascii');
    h.write('0000000\0', 116, 'ascii');
    if (e.base256) { h[124] = 0x80; h.writeUIntBE(data.length, 124 + 6, 6); } else h.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
    h.write('00000000000\0', 136, 'ascii');
    h.fill(' ', 148, 156);
    h.write('0', 156, 'ascii');
    h.write('ustar\0', 257, 'ascii');
    h.write('00', 263, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += h[i];
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

testAsync('kit import: every unpacked file is checked against SHA256SUMS with its cleaned path', async () => {
  const kit = require('../lib/setup/kit');
  const tar = require('../lib/setup/tar');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-kit-evil-'));
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const manifest = (over = {}) => JSON.stringify(Object.assign({ kit: kit.KIT_VERSION, name: 'k', platform: 'platform/p.platform.json', files: [{ path: 'platform/p.platform.json', role: 'platform', size: 2 }] }, over));
  const good = '{}';
  const sums = (m) => `${sha(m)}  kit.json\n${sha(good)}  platform/p.platform.json\n`;
  const write = (name, entries) => { const f = path.join(base, name); fs.writeFileSync(f, rawTar(entries)); return f; };

  // A file written again under "./k/..." or "k//..." replaces the checked one: it must be checked too.
  const m = manifest();
  for (const alias of ['./k/platform/p.platform.json', 'k//platform/p.platform.json']) {
    const a = write('alias.tar', [
      { path: 'k/kit.json', data: m }, { path: 'k/platform/p.platform.json', data: good },
      { path: alias, data: '[]' }, { path: 'k/SHA256SUMS', data: sums(m) },
    ]);
    const r = await kit.importKit(a, path.join(base, 'out-alias'), { overwrite: true });
    assert.deepStrictEqual(r.bad, ['platform/p.platform.json'], alias);
  }
  // A file that SHA256SUMS does not list, and a listed file that is not there.
  const b = write('unlisted.tar', [
    { path: 'k/kit.json', data: m }, { path: 'k/platform/p.platform.json', data: good },
    { path: 'k/platform/run.sh', data: 'rm -rf ~' }, { path: 'k/SHA256SUMS', data: sums(m) + `${sha('x')}  platform/gone.bin\n` },
  ]);
  const rb = await kit.importKit(b, path.join(base, 'out-unlisted'));
  assert.deepStrictEqual(rb.unlisted, ['platform/run.sh']);
  assert.deepStrictEqual(rb.bad.sort(), ['platform/gone.bin', 'platform/run.sh']);
  // No SHA256SUMS at all.
  const c = write('nosums.tar', [{ path: 'k/kit.json', data: m }, { path: 'k/platform/p.platform.json', data: good }]);
  assert.ok((await kit.importKit(c, path.join(base, 'out-nosums'))).bad.includes('SHA256SUMS'));
  // A clean one passes.
  const d = write('clean.tar', [{ path: 'k/kit.json', data: m }, { path: 'k/platform/p.platform.json', data: good }, { path: 'k/SHA256SUMS', data: sums(m) }]);
  const rd = await kit.importKit(d, path.join(base, 'out-clean'));
  assert.deepStrictEqual([rd.bad, rd.unlisted], [[], []]);
  // The kit folder may not be "." or "..", and manifest paths stay inside it.
  await assert.rejects(kit.readManifest(write('dotdot.tar', [{ path: '../kit.json', data: m }])), /not a VP Studio kit/);
  await assert.rejects(kit.readManifest(write('dot.tar', [{ path: './kit.json', data: m }])), /not a VP Studio kit/);
  for (const over of [{ platform: '../../etc/p.json' }, { platform: '/etc/p.json' }, { omitted: [{ path: '../x.img', size: 1 }] }, { files: [{ path: 'a/../../b' }] }]) {
    const mm = manifest(over);
    await assert.rejects(kit.importKit(write('esc.tar', [{ path: 'k/kit.json', data: mm }]), path.join(base, 'out-esc'), { overwrite: true }), /unsafe path in kit\.json/, JSON.stringify(over));
  }
  // GNU base-256 sizes (what GNU tar writes for files of 8 GiB and more) are read.
  const e = write('b256.tar', [{ path: 'k/kit.json', data: m }, { path: 'k/big', data: 'hello', base256: true }]);
  const seen = {};
  await tar.read(e, (x) => { seen[x.path] = x.size; return undefined; });
  assert.strictEqual(seen['k/big'], 5);
  const h = Buffer.alloc(12, 0); h[0] = 0x80; h.writeUIntBE(9 * 2 ** 30, 6, 6);
  assert.strictEqual(tar.parseNumber(h, 0, 12), 9 * 2 ** 30);
});

test('kit plan: only the pin goes into the kit (the VP Studio branch of QBox has no patches)', () => {
  const kit = require('../lib/setup/kit');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-kit-pin-'));
  const w = (rel, data) => { const f = path.join(base, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); return f; };
  // An old pin with patches: they are not carried.
  const pin = w('pin/qbox.pin.json', JSON.stringify({ pinVersion: 1, qbox: { commit: 'b'.repeat(40), patches: ['patches/qbox/q.patch'] }, libqemu: { patches: ['patches/libqemu/l.patch'] } }));
  w('pin/patches/qbox/q.patch', 'diff q');
  const doc = { schemaVersion: '0.2', name: 'kq', modules: { router: { type: 'router' } } };
  const pf = w('plat/kq.platform.json', JSON.stringify(doc));
  const p = kit.plan(doc, pf, { pinFile: pin });
  assert.deepStrictEqual(p.files.filter((f) => f.role === 'qbox').map((f) => f.path), ['qbox/qbox.pin.json']);
});
