'use strict';
// Steps of "start a simulation" shared by the VS Code extension and the vp-run
// command line (bin/vp-run.js): where the generated Lua goes, the sim agent
// module, the checks made before a start, the device tree, and where the
// libraries VP Studio builds on this machine live. No VS Code dependency.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const core = require('../platform/core');
const images = require('../platform/images');
const disklock = require('./disklock');
const diskspace = require('./diskspace');
const devicetree = require('../generate/devicetree');
const models = require('../generate/models');

const SUFFIX = '.platform.json';
const AGENT_INSTANCE = 'sim_agent';
const EXTENSION_ID = 'novatek.vp-studio';

/** <name>.generated.lua next to the platform file. */
function luaPathFor(platformFile, data) {
  return path.join(path.dirname(platformFile), `${(data && data.name) || path.basename(platformFile, SUFFIX)}.generated.lua`);
}

/**
 * The extraModules entry that adds the sim agent. dylib is the library path
 * without ".so". buses: routers to give the agent an initiator on (bus_0,
 * bus_1, ...), for reading and writing peripheral registers (agent 0.6.0).
 */
function agentModule(dylib, port, buses = [], extraParams = {}) {
  const m = { name: AGENT_INSTANCE, type: 'sim_agent', dylib, params: Object.assign({ port }, extraParams) };
  if (buses.length) {
    m.params.buses = buses.length;
    m.ports = {};
    buses.forEach((b, i) => { m.ports[`bus_${i}`] = { bind: `${b}.target_socket` }; });
  }
  return m;
}

/**
 * What the sim agent needs for its QEMU plugin features: profiling (G-05),
 * the function trace and recording exceptions and interrupts. They share one
 * plugin id, which QBox's libidlinker plugin, loaded into a QEMU instance,
 * writes into the agent. want: { profile, ftrace, exceptions, ftraceBuffer,
 * memtrace (the agent parameters of the memory traffic model, see
 * lib/analysis/memtraffic.js agentParams), coverage };
 * versionAtLeast: pin.versionAtLeast.
 * Returns { params (for the agent module), overrides, exceptions (whether they
 * are recorded), error (text, when what is asked cannot be done) }.
 * Agents before 0.16.0 use the first QEMU instance they find, which can be
 * another than the plugin's; with several instances they crash, so exceptions
 * are then left off and profiling or the trace is refused.
 */
function pluginOptions(doc, agentVersion, want, versionAtLeast) {
  const out = { params: {}, overrides: [], exceptions: false, memtrace: false, coverage: false, error: null };
  const qemus = core.analyze(doc).instances.filter((i) => i.type === 'QemuInstance');
  const pluginQemu = versionAtLeast(agentVersion, '0.16.0');
  const what = want.profile ? 'Profiling' : 'The function trace';
  if ((want.profile || want.ftrace) && qemus.length > 1 && !pluginQemu) {
    out.error = `${what} of a platform with several QEMU instances needs sim agent 0.16.0 or later (this one is ${agentVersion || 'older'})`;
    return out;
  }
  if ((want.profile || want.ftrace) && !qemus.length) {
    out.error = `${what} needs a QemuInstance in the platform`;
    return out;
  }
  let exc = !!want.exceptions && versionAtLeast(agentVersion, '0.15.0') && qemus.length > 0;
  if (exc && qemus.length > 1 && !pluginQemu) exc = false;
  // The memory traffic model costs nothing until it records, so it comes along where it can and is left out where it cannot.
  const mem = want.memtrace && versionAtLeast(agentVersion, '0.18.0') && qemus.length > 0 ? want.memtrace : null;
  // Code coverage too: nothing happens until it records.
  const cov = !!want.coverage && versionAtLeast(agentVersion, '0.20.0') && qemus.length > 0;
  if (!want.profile && !want.ftrace && !mem && !cov && !exc) return out;
  const q = qemus[0];
  if (exc) out.params.exceptions = true;
  if (want.profile) out.params.profile = true;
  if (want.ftrace) {
    out.params.ftrace = true;
    const n = Number(want.ftraceBuffer);
    if (Number.isInteger(n) && n > 0) out.params.ftrace_buffer = n;
  }
  if (mem) Object.assign(out.params, mem);
  if (cov) {
    out.params.coverage = true;
    // { record: from the first instruction, file: saved there when the simulation ends }
    if (want.coverage.record) out.params.coverage_record = true;
    if (want.coverage.file) out.params.coverage_file = want.coverage.file;
    if (want.coverage.record && want.coverage.branches && versionAtLeast(agentVersion, '0.24.0')) out.params.coverage_branches = true;
  }
  if (pluginQemu) out.params.plugin_qemu = q.name;
  out.overrides.push({ instance: q.name, param: 'qemu_args.-plugin', value: `libidlinker.so,key=platform.${AGENT_INSTANCE}.profile_id` });
  out.exceptions = exc;
  out.memtrace = !!mem;
  out.coverage = cov;
  return out;
}

/**
 * Overrides that open every writable disk image with snapshot=on, so the guest
 * never writes to the image file: its changes are kept in a temporary file and
 * dropped at the end. For test runs, which then leave no journal behind (K-11).
 */
function snapshotOverrides(doc) {
  const out = [];
  for (const inst of core.analyze(doc).instances) {
    if (inst.isContainer) continue;
    for (const [param, v] of Object.entries(inst.params)) {
      if (typeof v !== 'string' || !/(^|,)file=/.test(v)) continue;
      const opts = v.split(',').map((kv) => kv.split('=')[0]);
      const on = (k) => new RegExp(`(^|,)${k}=(on|true|yes|1)(,|$)`, 'i').test(v);
      if (on('readonly') || on('read-only') || on('snapshot')) continue;
      const kept = opts.includes('snapshot') ? v.replace(/(^|,)snapshot=[^,]*/, '$1snapshot=on') : `${v},snapshot=on`;
      out.push({ instance: inst.name, param, value: kept });
    }
  }
  return out;
}

/**
 * What would stop or hurt a start, without asking anyone:
 * missing: loader files that do not exist (the simulator stops: "cannot get file size");
 * locked: writable disk images another process holds (QEMU: 'Failed to get "write" lock');
 * low: disk images that are almost full (guest services fail).
 */
function preflight(doc, topDir) {
  let missing = [];
  try {
    missing = images.missingFiles(images.collect(doc, core.analyze(doc), topDir));
  } catch (e) { /* advisory */ }
  let locked = [];
  try { locked = disklock.lockedImages(doc, topDir); } catch (e) { /* Linux only */ }
  let low = [];
  try { low = diskspace.lowImages(disklock.diskImages(doc, topDir)); } catch (e) { /* advisory */ }
  return { missing, locked, low };
}

/**
 * A QBox library the platform needs that the build (the simulator's folder)
 * does not have: a sentence, or ''. For now the block mover of stub devices.
 */
function missingQboxLibrary(doc, buildDir, exists = fs.existsSync) {
  const stub = require('../platform/stub');
  if (!buildDir || !stub.hasMovers(core.modulesOf(doc))) return '';
  if (exists(path.join(buildDir, `${stub.MOVER_TYPE}.so`))) return '';
  return `A stub device of this platform has a mover (it copies memory), which needs ${stub.MOVER_TYPE}.so in QBox's build (${buildDir}). That comes with the VP Studio branch of QBox from v7.4.5-vp15: build it there (cmake --build ${buildDir})`;
}

/**
 * Write <name>.generated.dts and compile it with dtc to the platform's
 * devicetree.output (or <name>.generated.dtb). Resolves { dts, dtb, notes };
 * rejects with dtc's message.
 */
async function writeDeviceTree(doc, platformFile, dtc = 'dtc') {
  const r = devicetree.generate(doc, { topDir: path.dirname(platformFile) });
  const { dts, dtb } = devicetree.outputPaths(doc, platformFile);
  await fs.promises.mkdir(path.dirname(dts), { recursive: true });
  await fs.promises.writeFile(dts, r.dts, 'utf8');
  if (typeof dtc === 'function') {
    // dtc elsewhere (the simulation host): DTS on stdin, DTB on stdout.
    const out = await dtc(['-q', '-I', 'dts', '-O', 'dtb', '-o', '-', '-'], r.dts);
    await fs.promises.writeFile(dtb, out);
    return { dts, dtb, notes: r.notes };
  }
  await new Promise((resolve, reject) => execFile(dtc, ['-q', '-I', 'dts', '-O', 'dtb', '-o', dtb, dts], (err, so, se) => {
    if (!err) return resolve();
    reject(new Error(err.code === 'ENOENT'
      ? `${dtc} not found; install the device tree compiler (Ubuntu: apt install device-tree-compiler)`
      : `dtc: ${(se || err.message).trim()}`));
  }));
  return { dts, dtb, notes: r.notes };
}

/**
 * Folders where VP Studio keeps what it builds on this machine (bundled
 * modules; the sim agent of older versions), most likely first: the extension's user data folder in
 * VS Code, VSCodium and the VP Studio application (Theia), then the
 * extension folder itself (older versions, or a build by hand).
 */
function buildDirs(extensionDir, home = os.homedir()) {
  const config = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [
    path.join(config, 'Code', 'User', 'globalStorage', EXTENSION_ID, 'build'),
    path.join(config, 'VSCodium', 'User', 'globalStorage', EXTENSION_ID, 'build'),
    path.join(home, '.theia', 'globalStorage', EXTENSION_ID, 'build'),
    path.join(extensionDir, 'tools'),
  ];
}

/** First existing file among dirs/<sub...>, or undefined. */
function findBuilt(dirs, ...sub) {
  for (const d of dirs) {
    const f = path.join(d, ...sub);
    if (fs.existsSync(f)) return f;
  }
  return undefined;
}

/**
 * Where the sim agent library may be, most likely first. The VP Studio branch
 * of QBox builds it with the simulator (build/sim_agent.so next to
 * build/platforms-vp); the separate builds of older VP Studio versions
 * (dirs: buildDirs, each with sim-agent/sim_agent.so) are the fallback for a
 * QBox built before that.
 * @param {{ exePath?: string, dirs?: string[] }} [opts]
 */
function agentCandidates({ exePath, dirs = [] } = {}) {
  const out = [];
  if (exePath) out.push(path.join(path.dirname(path.resolve(exePath)), 'sim_agent.so'));
  for (const d of dirs) out.push(path.join(d, 'sim-agent', 'sim_agent.so'));
  return out;
}

/**
 * First existing agentCandidates file, or undefined.
 * @param {{ exePath?: string, dirs?: string[] }} [opts]
 */
function findAgent(opts) {
  return agentCandidates(opts).find((f) => fs.existsSync(f));
}

/** *.model.json files under dir (not in node_modules, build or hidden folders), at most `limit`. */
function findModelSpecs(dir, limit = 200, depth = 6) {
  const out = [];
  const walk = (d, level) => {
    if (out.length >= limit || level > depth) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      if (out.length >= limit) return;
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'build' || e.name === '_deps') continue;
        walk(path.join(d, e.name), level + 1);
      } else if (e.name.endsWith('.model.json')) {
        out.push(path.join(d, e.name));
      }
    }
  };
  walk(dir, 0);
  return out;
}

/**
 * The QBox catalog plus the libraries built on this machine: VP Studio's own
 * modules (bundled: [{type, dir}], found in buildDirs) and wizard models
 * (modelSpecs, built next to their spec). Returns { catalog, clashes }.
 */
function catalogWithLocal(base, { bundled = [], dirs = [], modelSpecs = [] } = {}) {
  const loaded = [];
  for (const b of bundled) {
    const f = findBuilt(dirs, b.dir, `${b.type}.catalog.json`) || findBuilt(dirs, b.dir, 'build', `${b.type}.catalog.json`);
    if (f) loaded.push(models.loadModelCatalog(f, { bundled: true }));
  }
  for (const spec of modelSpecs) {
    try {
      const s = JSON.parse(fs.readFileSync(spec, 'utf8'));
      const f = s && typeof s.name === 'string' && models.catalogFileFor(spec, s.name);
      if (f && fs.existsSync(f)) loaded.push(models.loadModelCatalog(f));
    } catch (e) { /* a spec being written */ }
  }
  return models.merge(base, loaded);
}

module.exports = {
  SUFFIX, AGENT_INSTANCE, EXTENSION_ID,
  luaPathFor, agentModule, pluginOptions, snapshotOverrides, preflight, missingQboxLibrary, writeDeviceTree,
  buildDirs, findBuilt, agentCandidates, findAgent, findModelSpecs, catalogWithLocal,
};
