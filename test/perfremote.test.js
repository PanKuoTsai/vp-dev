'use strict';
// Performance runs on a simulation host. The host is this machine: the stand-in
// for ssh runs the very commands in a local shell, so the shell side is real.
const { test, testAsync } = require('./harness');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const perf = require('../lib/analysis/perf');
const pr = require('../lib/analysis/perfremote');
const tar = require('../lib/setup/tar');

/** lib/sim/remote's run, runOk, uploadFiles, checkFiles and upload, with bash here in place of ssh there. */
function localHost(log = []) {
  const run = (rc, command, { input, onStdout } = {}) => new Promise((resolve, reject) => {
    log.push(command);
    const p = spawn('bash', ['-c', command], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; if (onStdout) onStdout(String(d)); });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('error', reject);
    p.stdin.on('error', () => {});
    p.on('close', (code) => resolve({ code, stdout, stderr }));
    if (input && typeof input.pipe === 'function') input.pipe(p.stdin); else p.stdin.end(input === undefined ? '' : input);
  });
  const runOk = async (rc, command, opts) => { const r = await run(rc, command, opts); if (r.code !== 0) throw new Error(r.stderr || `exit ${r.code}`); return r.stdout; };
  const real = require('../lib/sim/remote');
  const ops = { run, runOk };
  ops.uploadFiles = async (rc, entries, dir, tarWrite, tmp) => {
    await tarWrite(tmp, entries, { gzip: true });
    try { await runOk(rc, `mkdir -p '${dir}' && tar -xzf - -C '${dir}'`, { input: fs.createReadStream(tmp) }); } finally { fs.rmSync(tmp, { force: true }); }
  };
  ops.checkFiles = (rc, files) => real.checkFiles(rc, files, { spawnFn: (cmd, args, o) => spawn('bash', ['-c', args[args.length - 1]], o) });
  ops.upload = (rc, local, remoteFile) => { fs.mkdirSync(path.dirname(remoteFile), { recursive: true }); fs.copyFileSync(local, remoteFile); log.push(`upload ${remoteFile}`); return Promise.resolve(); };
  return ops;
}

/** A stand-in simulator: statistics with bandwidth 100 x max_outstanding; 3 crashes, 5 sleeps past any limit. */
function fakeSimulator(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const js = path.join(dir, 'fake.js');
  fs.writeFileSync(js, `const fs=require('fs');const lua=fs.readFileSync(process.argv[3],'utf8');
const out=/\\["output"\\] = "([^"]+)"/.exec(lua)[1];const n=Number((/\\["max_outstanding"\\] = (\\d+)/.exec(lua)||[0,1])[1]);
if(n===3){console.log('boom');process.exit(7)}
if(n===5){setTimeout(()=>{},60000);return}
fs.writeFileSync(out,JSON.stringify({format:'vp-perf-stats',version:1,complete:true,simTimeNs:1000,initiators:[{name:'platform.cpu',label:'cpu',reads:1,writes:0,bytes:64,bandwidthMBps:100*n,latencyNs:{count:1,mean:10,p50:10,p99:10,max:10}}],buses:[],memories:[]}));console.log('perf: done '+n);`);
  const exe = path.join(dir, 'build', 'platforms-vp');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  return exe;
}

test('perf on a host: the lines the host prints, and what it sends back', () => {
  assert.deepStrictEqual(pr.doneLines('noise\nvp-perf-done 3 0 1.25\nvp-perf-done 10 124 600.00\nvp-perf-done x 0 1\n'), [{ index: 3, code: 0, seconds: 1.25 }, { index: 10, code: 124, seconds: 600 }]);
  const got = pr.parseFetched('@@T stats 0\n{"a":1}\n\n@@T log 0\nline 1\nline 2\n\n@@T stats 1\n\n@@T log 1\nboom\n\n@@T end\ntrailing\n', 'T');
  assert.strictEqual(got.get(0).statsText, '{"a":1}');
  assert.ok(got.get(0).output.startsWith('line 1\nline 2'));
  assert.strictEqual(got.get(1).statsText, '');
  assert.ok(got.get(1).output.includes('boom'));
  // Text of a run that looks like a marker of another token is not one.
  assert.strictEqual(pr.parseFetched('@@T log 0\n@@X stats 9\n@@T end\n', 'T').get(0).output, '@@X stats 9');
});

testAsync('perf on a host: a sweep is uploaded once, run side by side and fetched once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-perfremote-'));
  const hostRoot = path.join(dir, 'host');           // the "host": another folder of this machine
  const exe = fakeSimulator(hostRoot);
  const local = path.join(dir, 'local');
  fs.mkdirSync(local);
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'templates', 'perf', 'ddr-contention.platform.json'), 'utf8'));
  const platformFile = path.join(local, 'p.platform.json');
  fs.writeFileSync(platformFile, JSON.stringify(d));
  const rc = { host: 'h', root: hostRoot, executable: exe, buildDir: path.dirname(exe), sshArgs: [] };
  const log = [];
  const ops = localHost(log);
  const spec = { platform: 'p.platform.json', sweep: [{ param: 'cpu.max_outstanding', values: [1, 2, 3, 4, 5] }], metrics: ['initiators.cpu.bandwidthMBps'], timeoutSeconds: 2 };
  const ticks = [];
  const b = pr.batch({ rc, remotePlatformDir: hostRoot, name: 'p', jobs: 3, tarWrite: tar.write, ops, tmpDir: dir });
  const res = await perf.runSweep({ spec, doc: d, platformFile, exe, outDir: path.join(local, 'out'), batch: b, onProgress: (p) => ticks.push(p) });
  assert.deepStrictEqual(res.runs.map((r) => r.ok), [true, true, false, true, false]);
  assert.deepStrictEqual(res.runs.filter((r) => r.ok).map((r) => r.metrics['initiators.cpu.bandwidthMBps']), [100, 200, 400]);
  assert.match(res.runs[2].error, /no statistics were written \(exit 7\): boom/);
  assert.match(res.runs[4].error, /timed out after 2 s/);
  // The statistics are here, as after a local sweep; nothing is left on the host.
  assert.ok(fs.existsSync(path.join(local, 'out', 'run-0.json')) && fs.existsSync(path.join(local, 'out', 'results.json')));
  assert.deepStrictEqual(fs.readdirSync(hostRoot).filter((f) => f.startsWith('.')), []);
  // One upload, one run, one download, one clean-up: four calls whatever the number of runs.
  assert.strictEqual(log.length, 4, log.map((c) => c.slice(0, 60)).join('\n'));
  assert.ok(/xargs -P 3 /.test(log[1]) && log[1].includes(`cd '${path.dirname(exe)}'`));
  // Progress while the host works (how many ended), then a record for each run.
  assert.ok(ticks.some((t) => t.remote && t.run === null));
  assert.strictEqual(ticks.filter((t) => t.run).length, 5);
  // The Lua on the host told perf_stats to write on the host.
  assert.ok(b.outFile(2).startsWith(hostRoot + '/.p.perf-') && b.outFile(2).endsWith('-out/run-2.json'));
  fs.rmSync(dir, { recursive: true, force: true });
});

testAsync('perf on a host: what is missing there is said before anything runs, and the files a platform names are sent', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-perfremote-'));
  const hostRoot = path.join(dir, 'host');
  const exe = fakeSimulator(hostRoot);
  const rc = { host: 'srv', root: hostRoot, executable: exe, buildDir: path.dirname(exe), sshArgs: [] };
  const ops = localHost();
  const plain = { modules: { g: { type: 'traffic_gen', dylib: 'perf' }, m: { type: 'dram_ctrl', dylib: 'perf' } } };
  assert.match((await pr.missingOnHost(rc, plain, ops))[0], /on srv has no perf\.so/);
  fs.writeFileSync(path.join(rc.buildDir, 'perf.so'), '');
  assert.deepStrictEqual(await pr.missingOnHost(rc, plain, ops), []);
  const withDramsys = { modules: { g: { type: 'traffic_gen', dylib: 'perf' }, m: { type: 'dramsys_ctrl' } } };
  assert.match((await pr.missingOnHost(rc, withDramsys, ops))[0], /on srv has no dramsys_ctrl\.so.*ENABLE_DRAMSYS/);
  assert.match((await pr.missingOnHost(Object.assign({}, rc, { executable: '/nowhere/platforms-vp', buildDir: '/nowhere' }), plain, ops))[0], /simulator \/nowhere\/platforms-vp is not on srv/);
  // A DRAM specification next to the platform: missing on the host, so it is sent; the second time nothing is.
  const local = path.join(dir, 'ws', 'plat');
  fs.mkdirSync(path.join(local, 'dramsys'), { recursive: true });
  fs.writeFileSync(path.join(local, 'dramsys', 'spec.json'), '{"x":1}');
  const doc = { modules: { m: { type: 'dramsys_ctrl', params: { memspec: '${TOP}dramsys/spec.json' } } } };
  const sent = await pr.uploadPlatformFiles(rc, doc, local, path.join(dir, 'ws'), ops);
  assert.deepStrictEqual(sent, [path.join(hostRoot, 'plat', 'dramsys', 'spec.json')]);
  assert.strictEqual(fs.readFileSync(sent[0], 'utf8'), '{"x":1}');
  assert.deepStrictEqual(await pr.uploadPlatformFiles(rc, doc, local, path.join(dir, 'ws'), ops), []);
  fs.rmSync(dir, { recursive: true, force: true });
});
