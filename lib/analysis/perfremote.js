'use strict';
// Performance runs on a simulation host (ssh): the platform's Lua for every run
// is made here and sent in one go, the host runs them side by side with nothing
// but a shell and QBox, and the statistics come back in one go. The host needs
// no Node and no VP Studio. No VS Code dependency.

const path = require('path');
const os = require('os');
const crypto = require('crypto');
const remote = require('../sim/remote');
const perf = require('./perf');

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * What the host must have for a performance run, checked in one ssh call:
 * the simulator, perf.so next to it and the libraries the platform's types need.
 * Returns a list of sentences; empty when everything is there.
 */
async function missingOnHost(rc, doc, ops = remote) {
  const dir = rc.buildDir;
  const libs = perf.missingLibraries(doc, dir, () => false);   // every optional library the platform uses
  const files = [rc.executable, `${dir}/${perf.LIBRARY}.so`, ...libs.map((l) => `${dir}/${l.library}.so`)];
  const out = await ops.runOk(rc, files.map((f) => `[ -e ${shq(f)} ] && echo yes || echo no`).join('; '));
  const have = out.trim().split('\n').map((x) => x.trim() === 'yes');
  const problems = [];
  if (!have[0]) problems.push(`the simulator ${rc.executable} is not on ${rc.host} (set "vpStudio.remote.executable")`);
  else if (!have[1]) problems.push(`${dir} on ${rc.host} has no ${perf.LIBRARY}.so, the performance models: build the VP Studio branch of QBox there`);
  libs.forEach((l, i) => { if (have[0] && have[1] && !have[2 + i]) problems.push(l.text.replace(dir, `${dir} on ${rc.host}`)); });
  return problems;
}

/**
 * The files the platform names (DRAM specifications, replay files) that the host
 * lacks or has in another size are uploaded. Returns their remote paths.
 */
async function uploadPlatformFiles(rc, doc, platformDir, localRoot, ops = remote) {
  const files = remote.platformFiles(doc, platformDir).filter((f) => !f.remoteOnly)
    .map((f) => ({ local: f.file, remote: remote.mapPath(localRoot, rc.root, f.file) })).filter((f) => f.remote);
  const state = await ops.checkFiles(rc, files);
  const sent = [];
  for (const f of state) {
    if (f.state === 'ok' || f.localSize === null) continue;
    await ops.upload(rc, f.local, f.remote);
    sent.push(f.remote);
  }
  return sent;
}

/** Parse the lines the host prints as runs end: "vp-perf-done <index> <exit code> <seconds>". */
function doneLines(text) {
  const out = [];
  for (const m of String(text).matchAll(/^vp-perf-done (\d+) (\d+) ([0-9.]+)$/gm)) out.push({ index: Number(m[1]), code: Number(m[2]), seconds: Number(m[3]) });
  return out;
}

/** Split what the host sends back: Map index -> { statsText, output }. Sections start with "@@<token> stats|log <index>". */
function parseFetched(text, token) {
  const out = new Map();
  let cur = null;
  for (const line of String(text).split('\n')) {
    const m = new RegExp(`^@@${token} (stats|log|end)(?: (\\d+))?$`).exec(line);
    if (m) {
      cur = m[1] === 'end' ? null : { index: Number(m[2]), kind: m[1], lines: [] };
      if (cur) {
        if (!out.has(cur.index)) out.set(cur.index, { statsText: '', output: '' });
        out.get(cur.index)[cur.kind] = cur.lines;
      }
      continue;
    }
    if (cur) cur.lines.push(line);
  }
  for (const v of out.values()) {
    v.statsText = (v.stats || []).join('\n').trim();
    v.output = (v.log || []).join('\n');
    delete v.stats; delete v.log;
  }
  return out;
}

/**
 * The batch for perf.runSweep (and for one run): runs on the host rc.
 * remotePlatformDir: where the platform is on the host (the Lua goes next to it, so that ${TOP} is right).
 * jobs: how many at a time; by default as many as the host has processors.
 * tarWrite: lib/setup/tar's write. ops: lib/sim/remote, or a stand-in for tests.
 */
function batch({ rc, remotePlatformDir, name, jobs, tarWrite, ops = remote, tmpDir = os.tmpdir() }) {
  const stamp = `${name}.perf-${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
  const token = crypto.randomBytes(8).toString('hex');
  const outDir = `${remotePlatformDir}/.${stamp}-out`;
  const luaName = (i) => `.${stamp}-${i}.lua`;
  return {
    outDir,
    outFile: (i) => `${outDir}/run-${i}.json`,
    async run(items, { timeoutMs = 600000, signal = undefined, onDone = undefined, onEnded = undefined } = {}) {
      const results = new Map();
      if (!items.length) return results;
      // 1. Every run's Lua, in one upload.
      await ops.uploadFiles(rc, items.map((it) => ({ path: luaName(it.index), data: it.lua })), remotePlatformDir, tarWrite, path.join(tmpDir, `vp-perf-${token}.tar.gz`));
      const clean = `rm -rf ${shq(outDir)} ${items.map((it) => shq(`${remotePlatformDir}/${luaName(it.index)}`) + ' ' + shq(`${remotePlatformDir}/${luaName(it.index)}.log`)).join(' ')}`;
      try {
        // 2. Side by side, each with a time limit; a line as each one ends.
        const secs = Math.max(1, Math.ceil(timeoutMs / 1000));
        const one = `s=$(date +%s.%N); timeout ${secs} ${shq(rc.executable)} -l ${shq(remotePlatformDir + '/.' + stamp + '-')}"$1".lua > ${shq(remotePlatformDir + '/.' + stamp + '-')}"$1".lua.log 2>&1; c=$?; e=$(date +%s.%N); echo "vp-perf-done $1 $c $(echo "$s $e" | awk '{printf "%.2f", $2-$1}')"`;
        const cmd = `mkdir -p ${shq(outDir)} && cd ${shq(rc.buildDir)} && printf '%s\\n' ${items.map((it) => it.index).join(' ')} | xargs -P ${jobs ? Number(jobs) : '"$(nproc)"'} -I{} sh -c ${shq(one)} _ {}`;
        const ended = new Map();
        let buf = '';
        let stopped = false;
        if (signal) signal.onAbort = () => { stopped = true; ops.run(rc, `pkill -f ${shq(stamp)}`).catch(() => {}); };
        // The whole batch may take long: the limit is each run's own.
        await ops.run(rc, cmd, { timeoutMs: 0, onStdout: (t) => {
          buf += t;
          const cut = buf.lastIndexOf('\n');
          if (cut < 0) return;
          for (const d of doneLines(buf.slice(0, cut + 1))) ended.set(d.index, d);
          if (onEnded) onEnded(ended.size);
          buf = buf.slice(cut + 1);
        } });
        // 3. The statistics and the end of each log, in one download.
        const fetch = items.map((it) => `echo "@@${token} stats ${it.index}"; cat ${shq(`${outDir}/run-${it.index}.json`)} 2>/dev/null; echo; echo "@@${token} log ${it.index}"; tail -c 4000 ${shq(`${remotePlatformDir}/${luaName(it.index)}.log`)} 2>/dev/null; echo`).join('; ') + `; echo "@@${token} end"`;
        const got = parseFetched(await ops.runOk(rc, fetch, { timeoutMs: 120000 }), token);
        for (const it of items) {
          const d = ended.get(it.index);
          const g = got.get(it.index) || { statsText: '', output: '' };
          // A run that never reported (the batch was stopped, the connection dropped) is left out when stopped.
          if (!d && stopped) continue;
          const r = { statsText: g.statsText, output: g.output, seconds: d ? d.seconds : 0, code: d ? d.code : 1, timedOut: !!d && d.code === 124 };
          if (!d) r.output = `${r.output}\nthe host did not report the end of this run`.trim();
          results.set(it.index, r);
          if (onDone) onDone(it.index, r);
        }
      } finally {
        await ops.run(rc, clean).catch(() => {});
      }
      return results;
    },
  };
}

/** One run on the host, judged like a local one (perf.runExperiment's result). */
async function runOne({ doc, batch: b, overrides = [], exe, outFile, timeoutMs, signal }) {
  const fs = require('fs');
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  try { fs.unlinkSync(outFile); } catch (e) { /* none yet */ }
  const got = await b.run([{ index: 0, lua: perf.runLua(doc, { overrides, outFile: b.outFile(0) }) }], { timeoutMs, signal });
  const r = got.get(0);
  if (!r) return { ok: false, error: 'stopped', file: outFile, output: '', seconds: 0 };
  let stats;
  if (r.statsText) {
    try { fs.writeFileSync(outFile, r.statsText); stats = perf.parseStats(r.statsText); } catch (e) { /* judged below */ }
  }
  return perf.judgeRun({ stats, outFile, exe, timeoutMs, output: r.output, seconds: r.seconds, code: r.code, timedOut: r.timedOut });
}

module.exports = { runOne, missingOnHost, uploadPlatformFiles, doneLines, parseFetched, batch };
