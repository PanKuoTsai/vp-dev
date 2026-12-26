'use strict';
// Run with: node test/run.js vprun (every file: npm test)
// vp-run against a stand-in simulator: a small Node program that listens on the
// agent port named in the generated Lua and then behaves as each case asks.
const { testAsync } = require('./harness');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const vprun = require('../bin/vp-run.js');

function standIn(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-run-exec-'));
  fs.writeFileSync(path.join(dir, 'fake.js'), `
const net = require('net');
const lua = require('fs').readFileSync(process.argv[process.argv.indexOf('-l') + 1], 'utf8');
const port = Number(/sim_agent[^\\n]*port = (\\d+)/.exec(lua)[1]);
let crashing = false; // 'crash': end 400 ms after vp-run has connected, so the script is running by then
net.createServer(() => {
  if (${JSON.stringify(mode)} === 'crash' && !crashing) { crashing = true; setTimeout(() => process.exit(134), 400); }
}).listen(port, '127.0.0.1', () => {
  process.stdout.write('booted\\n');
});
process.on('SIGHUP', () => process.exit(0));
`);
  const exe = path.join(dir, 'platforms-vp');
  fs.writeFileSync(exe, `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, 'fake.js')}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'agent.so'), '');
  const platform = path.join(dir, 't.platform.json');
  fs.writeFileSync(platform, JSON.stringify({ schemaVersion: '0.2', name: 't', modules: { router: { type: 'router' } } }));
  return { dir, exe, platform, agent: path.join(dir, 'agent.so') };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return false; } };

testAsync('vp-run --exec: a script that ignores SIGTERM is killed with what it started at the time limit', async () => {
  const s = standIn('stay');
  const pidFile = path.join(s.dir, 'bg.pid');
  const o = vprun.parseArgs(['--exe', s.exe, '--agent', s.agent, '--quiet', '--timeout', '2', '--exec',
    `trap '' TERM; sleep 300 & echo $! > ${pidFile}; wait; sleep 300`, s.platform]);
  o.execKillGraceMs = 500;
  const logs = [];
  const t0 = Date.now();
  const code = await vprun.run(o, (m) => logs.push(m));
  assert.strictEqual(code, vprun.EXIT.FAIL);
  assert.ok(Date.now() - t0 < 15000, `took ${Date.now() - t0} ms`);
  assert.match(logs.join('\n'), /timed out after 2 s running/);
  const bg = Number(fs.readFileSync(pidFile, 'utf8'));
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(alive(bg), false, 'the background job of the script is gone too');
});

testAsync('vp-run --exec: a simulator that crashes under a passing script fails the run', async () => {
  const s = standIn('crash');
  const o = vprun.parseArgs(['--exe', s.exe, '--agent', s.agent, '--quiet', '--timeout', '30', '--exec', 'sleep 20', s.platform]);
  o.execKillGraceMs = 500;
  const logs = [];
  const t0 = Date.now();
  const code = await vprun.run(o, (m) => logs.push(m));
  assert.strictEqual(code, vprun.EXIT.SIM, logs.join('\n'));
  assert.ok(Date.now() - t0 < 10000, 'the script is stopped when the simulator dies');
  assert.match(logs.join('\n'), /the simulator ended \(exit code 134\) while running sleep 20/);
});

testAsync('vp-run --exec: the script\'s 0 passes while the simulator runs', async () => {
  const s = standIn('stay');
  const o = vprun.parseArgs(['--exe', s.exe, '--agent', s.agent, '--quiet', '--timeout', '30', '--exec', 'test -n "$VP_AGENT_PORT"', s.platform]);
  const logs = [];
  assert.strictEqual(await vprun.run(o, (m) => logs.push(m)), vprun.EXIT.PASS, logs.join('\n'));
});

const { test } = require('./harness');
test('vp-run: only the --sim-timeout stop counts as reaching the simulated time limit', () => {
  const lim = vprun.parseArgs(['--sim-timeout', '30 s', 'x.platform.json']);
  const none = vprun.parseArgs(['x.platform.json']);
  const at = (s, reason = 'time') => ({ state: 'paused', reason, time: { seconds: s } });
  assert.strictEqual(vprun.reachedSimLimit(none, at(30)), false, 'no --sim-timeout: a script\'s runFor');
  assert.strictEqual(vprun.reachedSimLimit(lim, at(2.5)), false, 'a runFor before the limit');
  assert.strictEqual(vprun.reachedSimLimit(lim, at(30.004)), true);
  assert.strictEqual(vprun.reachedSimLimit(lim, at(30.004, 'user')), false);
  assert.strictEqual(vprun.reachedSimLimit(lim, { reason: 'time' }), true, 'an agent that does not send the time');
});

testAsync('vp-run --faults: a wrong faults file, or an agent too old for faults, stops before the simulator starts', async () => {
  const s = standIn('stay');
  const bad = path.join(s.dir, 'bad.faults.json');
  fs.writeFileSync(bad, JSON.stringify({ faults: [{ action: 'flip' }] }));
  let logs = [];
  let o = vprun.parseArgs(['--exe', s.exe, '--agent', s.agent, '--quiet', '--faults', bad, s.platform]);
  assert.strictEqual(o.probes, true, '--faults puts the probes in');
  assert.strictEqual(await vprun.run(o, (m) => logs.push(m)), vprun.EXIT.SETUP);
  assert.match(logs.join('\n'), /--faults .*bad\.faults\.json: fault 1: "flip" needs "mask"/);
  // A good file, but the agent next to the stand-in has no version file: older than 0.17.0.
  const good = path.join(s.dir, 'good.faults.json');
  fs.writeFileSync(good, JSON.stringify({ faults: [{ point: 'uart_0.target_socket', action: 'error', count: 1 }] }));
  logs = [];
  o = vprun.parseArgs(['--exe', s.exe, '--agent', s.agent, '--quiet', '--faults', good, s.platform]);
  assert.strictEqual(await vprun.run(o, (m) => logs.push(m)), vprun.EXIT.SETUP);
  assert.match(logs.join('\n'), /this sim agent cannot inject faults: that needs 0\.17\.0/);
});
