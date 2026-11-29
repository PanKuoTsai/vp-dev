'use strict';
// Run with: node test/run.js vppy (every file: npm test). Needs python3; skipped without it.
const { testAsync } = require('./harness');
const assert = require('assert');
const net = require('net');
const path = require('path');
const cp = require('child_process');

testAsync('vpstudio.py: a breakpoint ends wait_for_pause, trace records carry the initiator, calls from threads', async () => {
  if (cp.spawnSync('python3', ['--version']).status !== 0) return; // no Python here
  const server = net.createServer((sock) => {
    let buf = '';
    const send = (m) => sock.write(JSON.stringify(m) + '\n');
    sock.on('data', (c) => {
      buf += c;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line); // a line that two threads wrote into each other would throw here
        if (m.method === 'sim.runFor') {
          send({ jsonrpc: '2.0', id: m.id, result: { state: 'running' } });
          send({ jsonrpc: '2.0', method: 'sim.stateChanged', params: { state: 'running' } });
          setTimeout(() => send({ jsonrpc: '2.0', method: 'sim.stateChanged', params: { state: 'paused', reason: 'breakpoint', breakpointHit: { breakpoint: 1 } } }), 50);
        } else if (m.method === 'trace.read') {
          send({ jsonrpc: '2.0', id: m.id, result: { points: ['uart'], lastSeq: 2, dropped: 0, records: [
            [1, 0.5, 0, 'R', '0x10000018', 4, '00000000', 1, 'cpu_3.mem'], [2, 0.6, 0, 'W', '0x10000000', 4, '41000000', 1]] } });
        } else {
          send({ jsonrpc: '2.0', id: m.id, result: { echo: m.params && m.params.n } });
        }
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const script = `
import sys, threading
sys.path.insert(0, ${JSON.stringify(path.join(__dirname, '..', 'tools', 'vp-py'))})
from vpstudio import SimAgent
with SimAgent(port=${port}, timeout=10) as sim:
    sim.run_for("1 s")
    st = sim.wait_for_pause(timeout=5)
    assert st["reason"] == "breakpoint", st
    recs = sim.trace_read()["records"]
    assert [r["initiator"] for r in recs] == ["cpu_3.mem", ""], recs
    assert recs[0]["address"] == 0x10000018 and recs[0]["point"] == "uart"
    bad = []
    def worker(k):
        for i in range(200):
            n = k * 1000 + i
            if sim.call("x.echo", n=n, pad="p" * 3000)["echo"] != n:
                bad.append(n)
    ts = [threading.Thread(target=worker, args=(k,)) for k in range(4)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert not bad, bad
print("ok")
`;
  try {
    const r = await new Promise((resolve) => cp.execFile('python3', ['-I', '-c', script], { timeout: 30000 }, (err, stdout, stderr) => resolve({ err, stdout, stderr })));
    assert.strictEqual(r.stdout.trim(), 'ok', r.stderr);
  } finally {
    server.close();
  }
});
