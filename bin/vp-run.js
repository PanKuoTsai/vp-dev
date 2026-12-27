#!/usr/bin/env node
'use strict';
// vp-run: start a VP Studio platform without the IDE, check its console output,
// and report pass or fail with the exit code. For CI jobs and test scripts.
// See docs/cli.md and tools/vp-py for the Python client.

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const core = require('../lib/platform/core');
const hostports = require('../lib/sim/hostports');
const simagent = require('../lib/sim/simagent');
const faultsLib = require('../lib/sim/faults');
const launch = require('../lib/sim/launch');
const kit = require('../lib/setup/kit');
const pin = require('../lib/setup/pin');
const checkpoint = require('../lib/sim/checkpoint');
const registers = require('../lib/analysis/registers');
const memtraffic = require('../lib/analysis/memtraffic');
const coverage = require('../lib/analysis/coverage');
const axitrace = require('../lib/analysis/axitrace');
const vcdaxi = require('../lib/analysis/vcdaxi');
const perflimit = require('../lib/analysis/perflimit');

const ROOT = path.join(__dirname, '..');
/** "module: message", unless the message already starts with the module. */
const where = (p) => (p.module && !String(p.message).startsWith(p.module + ':') ? `${p.module}: ${p.message}` : p.message);
const EXIT = { PASS: 0, FAIL: 1, SIM: 2, SETUP: 3 };

const USAGE = `usage: vp-run [options] <platform.json>
       vp-run --export-kit OUT.tar.gz [kit options] <platform.json>
       vp-run --import-kit KIT.tar.gz [--into DIR] [--overwrite]
       vp-run --perf [--out FILE] <platform.json>
       vp-run --perf-sweep SWEEP.perfsweep.json [--out DIR] [--jobs N] [--junit FILE]
       vp-run --perf-find MODULE.PARAM=LOW..HIGH[:STEP] [--check METRIC>=N] [--out DIR] <platform.json>
       vp-run --perf-calibrate MODULE.PARAM=LOW..HIGH[:STEP] --target METRIC=NUMBER [--tolerance PCT] <platform.json>
       vp-run --perf-sensitivity [--percent N] [--params LIST] [--metrics LIST] [--out DIR] <platform.json>
       vp-run --perf-uncertainty [--runs N] [--percent P] [--range MODULE.PARAM=LOW..HIGH]... [--seed S] <platform.json>
       vp-run --perf-minimize MODULE.PARAM=LOW..HIGH[:STEP] [--perf-minimize ...] [--check COND] <platform.json>
       vp-run --perf-history [--out STEM] <platform.json>
       vp-run --perf-compare BEFORE.json AFTER.json [--out STEM]
       vp-run --perf-compare-platforms A.platform.json B.platform.json [--out STEM]
       vp-run --perf-report STATS.json|results.json [--out STEM]
       vp-run --perf-study STUDY.perfstudy.json [--out DIR] [--jobs N] [--junit FILE]
       vp-run --perf-with-traffic RECORDING --master NAME [--mips N] [--out DIR] <platform.json>
       vp-run --from-table TABLE.csv [--out FILE.platform.json]
       vp-run --to-table [--out TABLE.csv] <platform.json>
       vp-run --architecture [--out STEM] <platform.json>
       vp-run --bus-trace TRACE.csv|WAVES.vcd [--columns ROLE=NAME,...] [--move BASE[,SPAN[,ORIGIN]]] [--out DIR]

Starts the platform, follows its console (UART) and stops it again.
Steps run in the order given:
  --expect REGEX       wait until the console output matches REGEX (JavaScript syntax)
  --send TEXT          type TEXT and Enter on the console
  --send-env NAME      type the value of environment variable NAME and Enter (for passwords:
                       the report and the log show "$NAME", not the value)
Options:
  --qbox DIR           QBox folder, the simulator's working directory (default: .)
  --exe PATH           simulator, relative to --qbox (default: build/platforms-vp)
  --timeout SEC        limit for the whole run, in seconds of real time (default: 600)
  --sim-timeout TIME   fail once simulated time reaches TIME, e.g. "30 s" (needs the sim agent)
  --wait-exit          after the steps, wait for the simulator to end by itself
                       (for example after --send poweroff) instead of stopping it
  --fail-on REGEX      fail as soon as the console output matches REGEX, instead of waiting for an
                       --expect until the timeout (for example "Segmentation fault|Kernel panic");
                       repeatable
  --exec CMD           after the steps, run CMD (with sh -c); its exit code decides the result.
                       It gets VP_AGENT_HOST, VP_AGENT_PORT and the platform's host ports
                       (VP_HOST_PORT_SSH for HOST_PORT_SSH, and so on) in its environment.
                       It is stopped (with what it started) and the run fails when --timeout or
                       --sim-timeout is reached or the simulator ends abnormally under it
  --snapshot           open the disk images with snapshot=on: the guest's changes are dropped
  --save-checkpoint DIR  after the steps, save a checkpoint of the simulation to DIR (needs the
                       sim agent 0.10.0 and the VP Studio branch of QBox); --exec and --wait-exit come after it
  --restore DIR        start from the checkpoint in DIR instead of booting. The disk images are
                       copied to DIR/run first; with --snapshot the checkpoint's own are opened
                       with snapshot=on instead (nothing copied, nothing kept)
  --param INST.NAME=VALUE  set a module parameter for this run (VALUE as JSON, or a string)
  --probes             insert every transaction and signal probe of the platform, not recording
                       (trace.setPoints and trace.read for --exec; as Start Simulation does)
  --exceptions         record exceptions and interrupts in the sim agent (exc.* for --exec;
                       needs sim agent 0.15.0)
  --profile            turn on the sim agent's sampling profiler (profile.* for --exec)
  --ftrace             turn on the sim agent's function trace (ftrace.* for --exec; recording
                       starts with ftrace.setEnabled)
  --mem-traffic[=L1,LLC]  have the sim agent's cache model ready (memtrace.* for --exec): while it
                       records, the guest's loads and stores go through it and what reaches the
                       memory is kept. L1 and LLC are the sizes of each CPU's first-level cache
                       and of the shared last level (32k,1M when left out; 0: none); L1 is the size
                       of both its data cache and its instruction cache. It costs
                       nothing until it records; recording is several times slower. Sim agent 0.18.0
  --mem-record         a step, like --expect and --send: start recording the memory traffic here
  --save-mem-traffic FILE  when the steps are done, stop recording and write what reached the
                       memory to FILE, a replay file for a traffic_gen to FILE.replay.csv and a
                       summary to FILE.md. Without a --mem-record step it records from the start
  --coverage           have the sim agent ready to record which guest code runs (cov.* for --exec).
                       It costs nothing until it records. Sim agent 0.20.0
  --cov-record         a step, like --expect and --send: start recording the coverage here
  --save-timeline FILE when the steps are done, write what the agent recorded (the function trace with
                       --ftrace, the exceptions and interrupts with --exceptions, the bus accesses and
                       signals with --probes) as one timeline for ui.perfetto.dev, all on the guest's
                       virtual clock. Function names come from the platform's debug.symbols
  --screenshot FILE    a step: write the platform's screen (its "screen": a frame buffer in the guest's
                       memory) as a PNG file here
  --screen-is FILE[,N] a step: the screen must be the picture in FILE (a PNG written by --screenshot); N
                       is how far a colour channel of a pixel may be off (default 0). Otherwise the run
                       fails, and what the screen showed is written beside FILE as <name>.actual.png
  --save-coverage FILE when the steps are done, stop recording and write the ranges of code that ran
                       to FILE, a report to FILE.md and FILE.csv (which functions ran, and how much
                       of each), and, when readelf finds a line table, FILE.info (LCOV: which source
                       lines). Without a --cov-record step it records from the start
  --coverage-elf FILE  the ELF file to report against (default: the platform's first debug.symbols).
                       FILE+0xOFFSET moves its addresses; without it, the offset of an arm64 Linux
                       kernel that moved itself (KASLR) is read from the running kernel
  --coverage-program FILE  record the coverage of one program of the guest only: FILE is its ELF file.
                       Other processes, the kernel and the libraries are left out; the report is
                       against FILE (sim agent 0.22.0). A position independent program, or a shared
                       library, is found wherever the guest loads it (sim agent 0.24.0)
  --coverage-branches  also record which way each conditional branch went (slower while it records):
                       the report counts the outcomes seen, FILE.info has them as BRDA (sim agent 0.24.0)
  --faults FILE        inject the faults of FILE (*.faults.json: accesses that fail, data with bits
                       flipped, lost writes, signals held at a level) as soon as the sim agent
                       answers; puts the probes in (as --probes) and reports at the end how often
                       each fault was applied (sim agent 0.17.0)
  --repeatable         one thread, and the guest's time counted in the instructions it executes
                       instead of read from the host: what the guest does no longer depends on
                       the host's speed. Runs are much closer, not identical (closest with one
                       CPU, until the first disk request); not with --restore
  --agent PATH|none    sim agent library (default: $VP_SIM_AGENT, then sim_agent.so next to
                       the simulator, then older VP Studio build folders)
  --agent-port N       port for the sim agent (default: a free one)
  --dtc PATH           device tree compiler, when the platform sets devicetree.output (default: dtc)
  --log FILE           also write the console output to FILE
  --junit FILE         write a JUnit XML report to FILE
  --quiet              do not copy the console output to stdout
  -h, --help           show this help
Kits (a platform with its files, for someone else to boot):
  --export-kit FILE    write the platform, every file it names, the QBox pin and model sources to FILE
  --omit PATH          leave out a file (its path in the kit or its name); repeatable. Its size and
                       sha256 go in the kit's README, so the receiver can add it
  --omit-larger MB     leave out every file of at least MB megabytes (for example disk images)
  --url PATH=URL       where to get a left-out file, for the README
  --allow-missing      export even when files the platform names do not exist
  --import-kit FILE    unpack a kit into --into DIR (default: .) and check it against its SHA256SUMS
  --overwrite          unpack even when the kit's folder exists already
Performance experiments (platforms of traffic_gen, at_bus, dram_ctrl or dramsys_ctrl, perf_stats; QBox with perf.so):
  --perf               run the platform until every traffic_gen is done, print the figures and
                       write the statistics (JSON) to --out (default: perf-results/<name>.perf.json
                       next to the platform)
  --perf-sweep FILE    run the platform of a sweep file for every combination of its values;
                       results.json, results.csv and run-<n>.json go to --out DIR (default:
                       perf-results/<sweep>-<time> next to the sweep file). With --junit, each
                       check of the sweep is a test case; a failed check or run exits with 1
  --jobs N             runs of a sweep at the same time (default: the sweep's jobs, else half the CPUs)
                       --param BUS.masters.MASTER.KEY=VALUE changes one QoS setting of an at_bus,
                       e.g. --param mau0.masters.display.min_mbps=6000
  --perf-find SPEC     find the limit of one parameter: the last value from LOW to HIGH at which every
                       master still gets what it needs (and every --check holds), narrowing the range
                       run after run. The runs' statistics and limit.md, limit.html go to --out DIR
                       (default: perf-results/<name>-limit-<parameter> next to the platform). Exits
                       with 1 when nothing in the range holds
  --check COND         for --perf-find, also required: METRIC>=NUMBER or METRIC<=NUMBER, e.g.
                       initiators.cpu.bandwidthMBps>=8000; repeatable
  --history            with --perf: add the run to the platform's history (<name>.perf-history.jsonl
                       next to it): its figures, who got what it needs, and the platform as it was;
                       --note TEXT says what the run was for
  --perf-history       write a platform's history as a report: how the figures moved from run to run
                       and what changed in the platform each time: --out STEM.md, STEM.html (default:
                       perf-results/<name>.history next to the platform)
  --baseline FILE      with --perf: check the run against a baseline; a figure that is worse than the
                       baseline by more than its tolerance, or a master that no longer gets what it
                       needs, exits with 1. With --strict a figure that is better fails too
  --save-baseline FILE with --perf: keep the run as a baseline (its tolerances can be edited in the file)
  --perf-calibrate SPEC  find the value of one parameter at which --target METRIC=NUMBER (what was
                       measured) comes out of the model, within --tolerance percent (default 1). The
                       runs and calibration.md, .html go to --out DIR (default: perf-results/
                       <name>-calibrate-<parameter>); prints the value. Exits with 1 when the target
                       is not reached in the range
  --perf-sensitivity   move each numeric parameter of the performance models --percent N (default 20)
                       down and up, one at a time, and say which change the figures most:
                       sensitivity.md, .html and .csv in --out DIR (default: perf-results/
                       <name>-sensitivity). --params a.b,c.d names the parameters (default: all but
                       the masters' own traffic), --metrics the figures (default: every master's
                       bandwidth and latency p99). --pairs N also moves the N parameters that matter
                       most two at a time, to find what they do together beyond what each does alone
  --perf-uncertainty   draw --runs N (default 100) combinations of the parameters, each from its own
                       range (--range MODULE.PARAM=LOW..HIGH, repeatable) or --percent P (default 20)
                       either side of its value, run them all and say in how many every master gets
                       what it needs, how the figures spread and what the failing ones have in
                       common: uncertainty.md, .html and .csv in --out DIR (default: perf-results/
                       <name>-uncertainty). --params and --metrics as for --perf-sensitivity; --seed S
                       (default 1) draws other combinations. Exits with 1 when fewer than
                       --min-pass PCT (default 100) of them pass
  --perf-minimize SPEC take a parameter where less is cheaper down to the least at which every master
                       still gets what it needs (and every --check holds); repeatable: the parameters
                       are taken down one after the other, in the order given, round after round until
                       nothing moves. Each starts at the platform's value (or the top of its range).
                       minimum.md, .html in --out DIR (default: perf-results/<name>-minimum); prints
                       PARAM=VALUE lines. Exits with 1 when the starting combination does not hold
  --perf-compare A B   two statistics files side by side (B against A): what changed for every master,
                       bus and memory, as --out STEM.md and STEM.html (default: <A>-vs-<B>.compare
                       next to B). Exits with 1 when a master that met its needs in A does not in B
  --perf-compare-platforms A B  two platforms side by side: what one has that the other has not, which
                       parameters and connections differ, then both are run and their figures
                       compared: --out STEM.md and STEM.html (default: perf-results/<A>-vs-<B>.platforms
                       next to B). Exits with 1 when a master that gets what it needs in A does not in B
  --perf-report FILE   a run's statistics, or a sweep's results.json, as a report to pass on:
                       --out STEM.md and STEM.html (default: next to FILE)
  --perf-study FILE    run an evaluation study: a file that names a platform and the steps of its
                       evaluation (the run as it is against its baseline, sweeps, a limit, sensitivity,
                       uncertainty, the architecture document), into one report: study.md, .html and a
                       folder for each step in --out DIR (default: perf-results/<study> next to the
                       file). With --junit each step is a test case; a step that does not hold exits with 1
  --perf-with-traffic FILE  run the platform twice: as it is, and with the master --master NAME sending the
                       traffic of FILE (a .memtraffic recording of guest software, at --mips million
                       instructions a second, default 1000; or a replay .csv) instead of its assumed
                       traffic; then compare the two: traffic.md, .html in --out DIR (default:
                       perf-results/<name>-traffic). As much of the traffic is used as the other
                       masters run for: its busiest part (--part start: its first part). Exits with 1 when a master that got what it needs no longer does
  --from-table FILE    make a performance platform from a table (CSV, or tab-separated as copied from a
                       spreadsheet): a row for each master, bus, memory, cache and translation, with
                       the columns kind, name, to, address, size, needs_mbps, bus_qos, duration_us,
                       model, description, and a column for each parameter of the models. Written to
                       --out (default: <table name>.platform.json next to the table) and checked
  --to-table           write the performance models of a platform as such a table: --out (default:
                       <name>.table.csv next to the platform)
  --architecture       write the platform as a document to pass on: --out STEM.md, STEM.html (one page
                       that needs no other file) and STEM.svg (the block diagram); default STEM:
                       <name>.architecture next to the platform. With the figures of its last
                       performance run (perf-results/<name>.perf.json) when there is one
  --bus-trace FILE     turn a bus trace (text, one transaction a row: time, read or write, address,
                       length; AXI's len and size will do; an id or the master's name) into a replay
                       file for each master, <name>.<master>.replay.csv, and a summary
                       <name>.bus-trace.md, in --out DIR (default: next to the trace)
                       FILE can also be a VCD waveform with the pins of AXI interfaces (awvalid, awready,
                       awaddr, awlen, awsize, ... in one scope): the transactions are read out of the
                       handshakes first and written to <name>.transactions.csv
  --clock NAME         for a VCD: the name of the clock signal, when it is not found by itself
  --columns LIST       which column is which, when their names do not say: time=..,dir=..,address=..,
                       bytes=.. (or len=..,size=..), id=.., master=..; a name of the header or a number from 1
  --time-unit U        ps, ns, us, ms, s or cycles (default: what the column's name says, else ns)
  --clock-mhz N        the clock, for a time in cycles
  --data-bytes N       bytes a beat, for a trace with len and no size
  --address-radix R    hex or dec, for addresses without 0x (default: hex when a hex digit shows)
  --move B[,S[,O]]     put the addresses at B (the lowest traced address, or O, becomes B), wrapped at
                       S bytes; default: the addresses stay as they are
Exit codes: 0 passed, 1 a step failed or timed out, 2 the simulator failed, 3 setup error.`;

class UsageError extends Error {}

/** Command line to options. Steps keep their order. Throws UsageError. */
function parseArgs(argv) {
  const o = {
    platform: undefined, qbox: '.', exe: 'build/platforms-vp', steps: [], timeout: 600, simTimeout: undefined,
    waitExit: false, exec: undefined, snapshot: false, params: [], agent: undefined, agentPort: undefined,
    dtc: 'dtc', log: undefined, junit: undefined, quiet: false, help: false,
    exportKit: undefined, omit: [], omitLarger: undefined, urls: {}, allowMissing: false,
    importKit: undefined, into: '.', overwrite: false, saveCheckpoint: undefined, restore: undefined,
    perf: false, perfSweep: undefined, out: undefined, jobs: undefined,
    baseline: undefined, saveBaseline: undefined, strict: false, perfCalibrate: undefined, target: undefined, tolerance: undefined,
    history: false, note: undefined, perfHistory: false,
    comparePlatforms: undefined,
    perfStudy: undefined,
    withTraffic: undefined, master: undefined, mips: undefined, part: undefined,
    fromTable: undefined, toTable: false,
    architecture: false,
    perfMinimize: [],
    perfUncertainty: false, runs: undefined, ranges: [], seed: undefined, minPass: undefined,
    pairs: undefined,
    perfSensitivity: false, percent: undefined, sensParams: undefined, sensMetrics: undefined,
    perfFind: undefined, checks: [], perfCompare: undefined, perfReport: undefined,
    busTrace: undefined, clock: undefined, columns: undefined, timeUnit: undefined, clockMhz: undefined, dataBytes: undefined, addressRadix: undefined, move: undefined,
    exceptions: false, profile: false, ftrace: false, memTraffic: null, saveMemTraffic: undefined, coverage: false, saveCoverage: undefined, coverageElf: undefined, coverageProgram: undefined, probes: false, failOn: [],
  };
  const need = (i, name) => {
    if (i + 1 >= argv.length) throw new UsageError(`${name} needs a value`);
    return argv[i + 1];
  };
  const seconds = (v, name) => {
    const n = Number(v);
    if (!(n > 0) || !isFinite(n)) throw new UsageError(`${name} must be a number of seconds greater than 0`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '-h': case '--help': o.help = true; break;
      case '--expect': {
        const v = need(i++, a);
        try { o.steps.push({ expect: new RegExp(v, 'm'), source: v }); } catch (e) { throw new UsageError(`--expect ${v}: ${e.message}`); }
        break;
      }
      case '--send': o.steps.push({ send: need(i++, a) }); break;
      case '--mem-record': o.steps.push({ memRecord: true }); if (!o.memTraffic) o.memTraffic = {}; break;
      case '--coverage': o.coverage = true; break;
      case '--cov-record': o.steps.push({ covRecord: true }); o.coverage = true; break;
      case '--save-timeline': o.saveTimeline = path.resolve(need(i++, a)); break;
      case '--screenshot': o.steps.push({ screenshot: path.resolve(need(i++, a)) }); break;
      case '--screen-is': { const m = /^(.*?)(?:,(\d+))?$/.exec(need(i++, a)); o.steps.push({ screenIs: path.resolve(m[1]), tolerance: m[2] ? Number(m[2]) : 0 }); break; }
      case '--save-coverage': o.saveCoverage = need(i++, a); o.coverage = true; break;
      case '--coverage-elf': o.coverageElf = need(i++, a); break;
      case '--coverage-program': o.coverageProgram = need(i++, a); o.coverage = true; break;
      case '--coverage-branches': o.coverageBranches = true; o.coverage = true; break;
      case '--fail-on': {
        const v = need(i++, a);
        try { o.failOn.push({ re: new RegExp(v, 'm'), source: v }); } catch (e) { throw new UsageError(`--fail-on ${v}: ${e.message}`); }
        break;
      }
      case '--send-env': {
        const name = need(i++, a);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new UsageError(`--send-env ${name}: not an environment variable name`);
        o.steps.push({ sendEnv: name });
        break;
      }
      case '--qbox': o.qbox = need(i++, a); break;
      case '--exe': o.exe = need(i++, a); break;
      case '--timeout': o.timeout = seconds(need(i++, a), a); break;
      case '--sim-timeout':
        try { o.simTimeout = simagent.parseSimTime(need(i++, a)); } catch (e) { throw new UsageError(`--sim-timeout: ${e.message}`); }
        if (!(o.simTimeout.seconds > 0)) throw new UsageError('--sim-timeout must be greater than 0');
        break;
      case '--wait-exit': o.waitExit = true; break;
      case '--exec': o.exec = need(i++, a); break;
      case '--snapshot': o.snapshot = true; break;
      case '--exceptions': o.exceptions = true; break;
      case '--profile': o.profile = true; break;
      case '--ftrace': o.ftrace = true; break;
      case '--mem-traffic': o.memTraffic = {}; break;
      case '--save-mem-traffic': o.saveMemTraffic = need(i++, a); break;
      case '--probes': o.probes = true; break;
      case '--faults': o.faults = need(i++, a); o.probes = true; break;
      case '--repeatable': o.repeatable = true; break;
      case '--save-checkpoint': o.saveCheckpoint = need(i++, a); break;
      case '--restore': o.restore = need(i++, a); break;
      case '--param': {
        const v = need(i++, a);
        const m = /^([^=]+)\.([^.=]+)=(.*)$/s.exec(v); // the value may hold dots and "="
        if (!m) throw new UsageError(`--param ${v}: write INSTANCE.NAME=VALUE, e.g. cpu_0.gdb_port=1234`);
        let value = m[3];
        try { value = JSON.parse(m[3]); } catch (e) { /* a plain string */ }
        o.params.push({ instance: m[1], param: m[2], value });
        break;
      }
      case '--agent': o.agent = need(i++, a); break;
      case '--agent-port': {
        const n = Number(need(i++, a));
        if (!Number.isInteger(n) || n < 1 || n > 65535) throw new UsageError('--agent-port must be a port number');
        o.agentPort = n;
        break;
      }
      case '--dtc': o.dtc = need(i++, a); break;
      case '--log': o.log = need(i++, a); break;
      case '--junit': o.junit = need(i++, a); break;
      case '--quiet': o.quiet = true; break;
      case '--export-kit': o.exportKit = need(i++, a); break;
      case '--omit': o.omit.push(need(i++, a)); break;
      case '--omit-larger': {
        const n = Number(need(i++, a));
        if (!(n > 0)) throw new UsageError('--omit-larger must be a number of megabytes greater than 0');
        o.omitLarger = n;
        break;
      }
      case '--url': {
        const v = need(i++, a);
        const eq = v.indexOf('=');
        if (eq <= 0) throw new UsageError(`--url ${v}: write PATH=URL`);
        o.urls[v.slice(0, eq)] = v.slice(eq + 1);
        break;
      }
      case '--allow-missing': o.allowMissing = true; break;
      case '--import-kit': o.importKit = need(i++, a); break;
      case '--into': o.into = need(i++, a); break;
      case '--overwrite': o.overwrite = true; break;
      case '--perf': o.perf = true; break;
      case '--perf-sweep': o.perfSweep = need(i++, a); break;
      case '--out': o.out = need(i++, a); break;
      case '--bus-trace': o.busTrace = need(i++, a); break;
      case '--clock': o.clock = need(i++, a); break;
      case '--perf-find':
        try { o.perfFind = perflimit.parseSpec(need(i++, a)); } catch (e) { throw new UsageError(`--perf-find: ${e.message}`); }
        break;
      case '--check':
        try { o.checks.push(perflimit.parseCheck(need(i++, a))); } catch (e) { throw new UsageError(`--check: ${e.message}`); }
        break;
      case '--baseline': o.baseline = need(i++, a); break;
      case '--history': o.history = true; break;
      case '--note': o.note = need(i++, a); break;
      case '--perf-history': o.perfHistory = true; break;
      case '--save-baseline': o.saveBaseline = need(i++, a); break;
      case '--strict': o.strict = true; break;
      case '--perf-calibrate':
        try { o.perfCalibrate = perflimit.parseSpec(need(i++, a)); } catch (e) { throw new UsageError(`--perf-calibrate: ${e.message}`); }
        break;
      case '--target':
        try { o.target = require('../lib/analysis/perfcalibrate').parseTarget(need(i++, a)); } catch (e) { throw new UsageError(`--target: ${e.message}`); }
        break;
      case '--tolerance': {
        o.tolerance = Number(need(i++, a));
        if (!(o.tolerance >= 0)) throw new UsageError('--tolerance is a percentage of 0 or more');
        break;
      }
      case '--perf-sensitivity': o.perfSensitivity = true; break;
      case '--pairs': {
        o.pairs = Number(need(i++, a));
        if (!(Number.isInteger(o.pairs) && o.pairs >= 2 && o.pairs <= 12)) throw new UsageError('--pairs is how many of the parameters that matter most are moved two at a time: 2 to 12');
        break;
      }
      case '--perf-uncertainty': o.perfUncertainty = true; break;
      case '--architecture': o.architecture = true; break;
      case '--from-table': o.fromTable = need(i++, a); break;
      case '--perf-with-traffic': o.withTraffic = need(i++, a); break;
      case '--perf-study': o.perfStudy = need(i++, a); break;
      case '--perf-compare-platforms': {
        const first = need(i++, a);
        o.comparePlatforms = [first, need(i++, a)];
        break;
      }
      case '--master': o.master = need(i++, a); break;
      case '--part': {
        o.part = need(i++, a);
        if (!['busiest', 'start'].includes(o.part)) throw new UsageError('--part is busiest or start');
        break;
      }
      case '--mips': {
        o.mips = Number(need(i++, a));
        if (!(o.mips > 0)) throw new UsageError('--mips is a number above 0');
        break;
      }
      case '--to-table': o.toTable = true; break;
      case '--perf-minimize':
        try { o.perfMinimize.push(perflimit.parseSpec(need(i++, a))); } catch (e) { throw new UsageError(`--perf-minimize: ${e.message}`); }
        break;
      case '--runs': {
        o.runs = Number(need(i++, a));
        if (!(Number.isInteger(o.runs) && o.runs >= 2)) throw new UsageError('--runs is a whole number of 2 or more');
        break;
      }
      case '--range':
        try { o.ranges.push(require('../lib/analysis/perfuncertainty').parseRange(need(i++, a))); } catch (e) { throw new UsageError(`--range: ${e.message}`); }
        break;
      case '--seed': o.seed = Number(need(i++, a)); break;
      case '--min-pass': {
        o.minPass = Number(need(i++, a));
        if (!(o.minPass >= 0 && o.minPass <= 100)) throw new UsageError('--min-pass is a percentage from 0 to 100');
        break;
      }
      case '--percent': {
        o.percent = Number(need(i++, a));
        if (!(o.percent > 0 && o.percent < 100)) throw new UsageError('--percent is between 0 and 100');
        break;
      }
      case '--params': o.sensParams = need(i++, a).split(',').map((x) => x.trim()).filter(Boolean); break;
      case '--metrics': o.sensMetrics = need(i++, a).split(',').map((x) => x.trim()).filter(Boolean); break;
      case '--perf-compare': {
        const first = need(i++, a);
        o.perfCompare = [first, need(i++, a)];
        break;
      }
      case '--perf-report': o.perfReport = need(i++, a); break;
      case '--columns': {
        o.columns = {};
        for (const part of need(i++, a).split(',')) {
          const m = /^([a-z]+)=(.+)$/.exec(part.trim());
          if (!m || !axitrace.ROLES.includes(m[1])) throw new UsageError(`--columns: ${part} is not one of ${axitrace.ROLES.join(', ')} = a column`);
          o.columns[m[1]] = m[2];
        }
        break;
      }
      case '--time-unit': o.timeUnit = need(i++, a); break;
      case '--clock-mhz': o.clockMhz = Number(need(i++, a)); break;
      case '--data-bytes': o.dataBytes = Number(need(i++, a)); break;
      case '--address-radix': o.addressRadix = need(i++, a); break;
      case '--move': {
        o.move = need(i++, a);
        try { axitrace.parseWhere(o.move); } catch (e) { throw new UsageError(`--move: ${e.message}`); }
        break;
      }
      case '--jobs': {
        const n = Number(need(i++, a));
        if (!Number.isInteger(n) || n < 1) throw new UsageError('--jobs must be a whole number of at least 1');
        o.jobs = n;
        break;
      }
      default:
        if (a.startsWith('--mem-traffic=')) {
          const parts = a.slice('--mem-traffic='.length).split(',');
          if (parts.length !== 2) throw new UsageError('--mem-traffic=L1,LLC takes two sizes, for example --mem-traffic=32k,1M');
          try {
            o.memTraffic = { l1Bytes: memtraffic.parseSize(parts[0]), llcBytes: memtraffic.parseSize(parts[1]) };
            o.memTraffic.l1iBytes = o.memTraffic.l1Bytes; // the instruction cache as large as the data cache
          } catch (e) { throw new UsageError(`--mem-traffic: ${e.message}`); }
          const bad = memtraffic.geometryProblem(o.memTraffic);
          if (bad) throw new UsageError(`--mem-traffic: ${bad}`);
          break;
        }
        if (a.startsWith('-')) throw new UsageError(`unknown option ${a}`);
        if (o.platform) throw new UsageError(`only one platform file, not also ${a}`);
        o.platform = a;
    }
  }
  if (o.importKit) {
    if (o.platform) throw new UsageError('--import-kit takes no platform file');
    if (o.exportKit) throw new UsageError('--import-kit and --export-kit cannot be used together');
    return o;
  }
  if (o.busTrace) {
    if (o.platform) throw new UsageError('--bus-trace takes no platform file');
    return o;
  }
  if (o.fromTable) {
    if (o.platform) throw new UsageError('--from-table takes no platform file: it makes one (--out)');
    return o;
  }
  if (o.perfStudy) {
    if (o.platform) throw new UsageError('--perf-study takes the platform from the study file; give no platform file');
    return o;
  }
  if (o.comparePlatforms) {
    if (o.platform) throw new UsageError('--perf-compare-platforms takes its two platform files only');
    return o;
  }
  if (o.perfCompare || o.perfReport) {
    if (o.platform) throw new UsageError(`${o.perfCompare ? '--perf-compare' : '--perf-report'} takes no platform file`);
    return o;
  }
  if (o.checks.length && !o.perfFind && !o.perfMinimize.length) throw new UsageError('--check goes with --perf-find or --perf-minimize');
  if ((o.baseline || o.saveBaseline) && !o.perf) throw new UsageError('--baseline and --save-baseline go with --perf');
  if ((o.history || o.note !== undefined) && !o.perf) throw new UsageError('--history and --note go with --perf');
  if (o.perfCalibrate && !o.target) throw new UsageError('--perf-calibrate needs --target METRIC=NUMBER, what was measured');
  if (o.target && !o.perfCalibrate) throw new UsageError('--target goes with --perf-calibrate');
  if (o.perfSweep) {
    if (o.platform) throw new UsageError('--perf-sweep takes the platform from the sweep file; give no platform file');
    if (o.perf || o.exportKit) throw new UsageError('--perf-sweep cannot be used with --perf or --export-kit');
    return o;
  }
  if (!o.help && !o.platform) throw new UsageError('no platform file given');
  if (o.perf && (o.steps.length || o.exec || o.exportKit || o.restore || o.saveCheckpoint)) throw new UsageError('--perf runs until the traffic generators are done; it takes no steps, --exec, kits or checkpoints');
  for (const st of o.steps) {
    if (st.sendEnv !== undefined && process.env[st.sendEnv] === undefined) throw new UsageError(`--send-env ${st.sendEnv}: the variable is not set`);
  }
  if (o.waitExit && o.exec) throw new UsageError('--wait-exit and --exec cannot be used together');
  if (o.saveMemTraffic && !o.memTraffic) o.memTraffic = {};
  if (o.saveCheckpoint && o.restore && path.resolve(o.saveCheckpoint) === path.resolve(o.restore)) throw new UsageError('--save-checkpoint must not overwrite the checkpoint given to --restore');
  return o;
}

/**
 * Sim agent library, without ".so", or undefined. explicit: --agent value;
 * exe: the simulator (the VP Studio branch of QBox builds the agent next to it).
 */
function agentLibrary(explicit, env = process.env, exe = undefined) {
  const pick = explicit !== undefined ? explicit : env.VP_SIM_AGENT;
  if (pick === 'none') return { lib: undefined, why: 'disabled with --agent none' };
  if (pick) {
    const f = pick.endsWith('.so') ? pick : pick + '.so';
    if (!fs.existsSync(f)) throw new UsageError(`sim agent library not found: ${f}`);
    return { lib: path.resolve(f).slice(0, -3) };
  }
  const f = launch.findAgent({ exePath: exe, dirs: launch.buildDirs(ROOT) });
  return f ? { lib: f.slice(0, -3) } : { lib: undefined, why: `not built (${exe ? `no sim_agent.so next to ${exe}; ` : ''}build the VP Studio branch of QBox, which builds build/sim_agent.so)` };
}

/** Environment variable name for a host port variable: HOST_PORT_SSH -> VP_HOST_PORT_SSH. */
const envName = (v) => 'VP_' + v.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase();

const xmlEscape = (s) => String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c])
  // XML 1.0 has no place for most control characters, which console output is full of.
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

/** JUnit XML for one run: cases [{name, seconds, failure?}], console text. */
function junitXml(suite, cases, consoleText) {
  const failures = cases.filter((c) => c.failure).length;
  const total = cases.reduce((s, c) => s + c.seconds, 0);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuite name="${xmlEscape(suite)}" tests="${cases.length}" failures="${failures}" errors="0" time="${total.toFixed(3)}">`,
  ];
  for (const c of cases) {
    const head = `  <testcase classname="${xmlEscape(suite)}" name="${xmlEscape(c.name)}" time="${c.seconds.toFixed(3)}"`;
    if (!c.failure) { lines.push(head + '/>'); continue; }
    lines.push(head + '>', `    <failure message="${xmlEscape(c.failure)}"/>`, '  </testcase>');
  }
  lines.push(`  <system-out>${xmlEscape(consoleText)}</system-out>`, '</testsuite>');
  return lines.join('\n') + '\n';
}

/** Model specs under the QBox folder and, for a platform in an unpacked kit, in the kit. */
function modelSpecsFor(qbox, platformFile) {
  const kitRoot = kit.findKitRoot(platformFile);
  return [...new Set(launch.findModelSpecs(qbox).concat(kitRoot ? launch.findModelSpecs(kitRoot) : []))];
}

const mib = (n) => `${(n / (1 << 20)).toFixed(1)} MiB`;

/** Progress on stderr, at most every 10 s. */
function progressLogger(log) {
  let last = 0;
  return ({ phase, done, total }) => {
    if (Date.now() - last < 10000) return;
    last = Date.now();
    log(`${phase} ${total ? Math.floor((done / total) * 100) : 0}%`);
  };
}

/** --export-kit: resolves the exit code. */
async function exportKitCmd(o, log) {
  const platformFile = path.resolve(o.platform);
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(platformFile, 'utf8'));
  } catch (e) {
    log(`cannot read ${o.platform}: ${e.message}`);
    return EXIT.SETUP;
  }
  let catalog;
  try {
    const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'qbox-catalog.json'), 'utf8'));
    catalog = launch.catalogWithLocal(base, { dirs: launch.buildDirs(ROOT), modelSpecs: modelSpecsFor(path.resolve(o.qbox), platformFile) }).catalog;
  } catch (e) { /* models are then found through dylib only */ }
  const p = kit.plan(doc, platformFile, { catalog, pinFile: path.join(ROOT, 'qbox.pin.json') });
  for (const m of p.missing) log(`${o.allowMissing ? 'warning: ' : ''}not found: ${m.ref} (${m.file})`);
  if (p.missing.length && !o.allowMissing) {
    log('add the files, or export without them with --allow-missing');
    return EXIT.SETUP;
  }
  const omit = new Set();
  for (const want of o.omit) {
    const hits = p.files.filter((f) => f.path === want || path.posix.basename(f.path) === want || f.refs.includes(want));
    if (!hits.length) { log(`--omit ${want}: no such file in the kit`); return EXIT.SETUP; }
    hits.forEach((f) => omit.add(f.path));
  }
  if (o.omitLarger) kit.largeFiles(p, o.omitLarger * (1 << 20)).forEach((f) => omit.add(f));
  const urls = {};
  for (const [k, v] of Object.entries(o.urls)) {
    const f = p.files.find((x) => x.path === k || path.posix.basename(x.path) === k);
    if (!f) { log(`--url ${k}: no such file in the kit`); return EXIT.SETUP; }
    if (!omit.has(f.path)) log(`warning: --url ${k}: the file is in the kit, the URL is not used`);
    urls[f.path] = v;
  }
  let version;
  try { version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; } catch (e) { /* unknown */ }
  const used = pin.gitHead(path.resolve(o.qbox));
  const t0 = Date.now();
  const m = await kit.exportKit(p, o.exportKit, {
    omit, urls, allowMissing: o.allowMissing, vpStudio: version, qboxUsed: used ? { commit: used } : undefined,
    onProgress: progressLogger(log),
  });
  for (const n of p.notes) log(`note: ${n}`);
  for (const x of m.omitted) log(`left out: ${x.path} (${mib(x.size)}, sha256 ${x.sha256})`);
  log(`wrote ${o.exportKit}: ${m.files.length} files, ${mib(m.archive.size)}, in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  return EXIT.PASS;
}

/** --import-kit: resolves the exit code (1 when a file is damaged or a left-out file is missing). */
async function importKitCmd(o, log) {
  let r;
  try {
    r = await kit.importKit(o.importKit, o.into, { overwrite: o.overwrite, onProgress: progressLogger(log) });
  } catch (e) {
    log(e.code === 'EEXIST' ? `${e.message} (use --overwrite)` : `${o.importKit}: ${e.message}`);
    return EXIT.SETUP;
  }
  let code = EXIT.PASS;
  for (const b of r.bad) { log(`damaged: ${b}`); code = EXIT.FAIL; }
  for (const x of kit.omittedReport(r.dir, r.manifest)) {
    if (x.state === 'present') continue;
    log(`${x.state === 'missing' ? 'add' : 'wrong size'}: ${x.path} (${mib(x.size)}, sha256 ${x.sha256}${x.url ? `, from ${x.url}` : ''})`);
    code = EXIT.FAIL;
  }
  const local = pin.readPin(path.join(ROOT, 'qbox.pin.json'));
  const want = r.manifest.qbox && r.manifest.qbox.commit;
  if (want && local && local.qbox && local.qbox.commit !== want) log(`note: the kit was tested with QBox ${pin.short(want)}; this VP Studio pins ${pin.short(local.qbox.commit)}`);
  for (const t of r.manifest.bundled || []) log(`note: the platform uses ${t}, which you build with VP Studio`);
  for (const mdl of r.manifest.models || []) log(`note: build the model ${mdl.name} (${mdl.spec}) before starting`);
  log(`unpacked to ${r.dir}; platform: ${r.platform}`);
  return code;
}

/** Simulator, catalog-checked platform and generate options for a performance run, or an exit code. */
function perfSetup(o, platformFile, log) {
  const perf = require('../lib/analysis/perf');
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(platformFile, 'utf8'));
  } catch (e) {
    log(`cannot read ${platformFile}: ${e.message}`);
    return EXIT.SETUP;
  }
  if (!perf.isPerfPlatform(doc)) {
    log(`${path.basename(platformFile)} has no performance models (traffic_gen, at_bus, dram_ctrl, perf_stats)`);
    return EXIT.SETUP;
  }
  const qbox = path.resolve(o.qbox);
  const exe = path.isAbsolute(o.exe) ? o.exe : path.join(qbox, o.exe);
  if (!fs.existsSync(exe)) {
    log(`simulator not found: ${exe} (set --qbox to the QBox folder, or --exe)`);
    return EXIT.SETUP;
  }
  if (!fs.existsSync(path.join(path.dirname(exe), `${perf.LIBRARY}.so`))) {
    log(`${path.dirname(exe)} has no ${perf.LIBRARY}.so: build the VP Studio branch of QBox, which has the perf models (tools/qbox-pin/build-qbox.sh)`);
    return EXIT.SETUP;
  }
  const missing = perf.missingLibraries(doc, path.dirname(exe));
  if (missing.length) {
    for (const m of missing) log(m.text);
    return EXIT.SETUP;
  }
  let catalog;
  try {
    const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'qbox-catalog.json'), 'utf8'));
    catalog = launch.catalogWithLocal(base, { dirs: launch.buildDirs(ROOT), modelSpecs: modelSpecsFor(qbox, platformFile) }).catalog;
  } catch (e) {
    log(`warning: no component catalog (${e.message}); module types are not checked`);
  }
  const analysis = core.analyze(doc, { catalog });
  for (const p of analysis.problems.filter((x) => x.severity === 'warning')) log(`warning: ${where(p)}`);
  const errors = analysis.problems.filter((p) => p.severity === 'error');
  if (errors.length) {
    for (const p of errors) log(`error: ${where(p)}`);
    return EXIT.SETUP;
  }
  // --param applies to every run; a swept value of the same parameter comes later in the Lua and wins.
  return { doc, exe, qbox, generateOptions: { libraries: require('../lib/generate/models').libraries(catalog || {}), overrides: [...o.params] } };
}

/** vp-run --perf: one experiment. */
async function perfCmd(o, log) {
  const perf = require('../lib/analysis/perf');
  const platformFile = path.resolve(o.platform);
  const set = perfSetup(o, platformFile, log);
  if (typeof set === 'number') return set;
  const outFile = path.resolve(o.out || path.join(path.dirname(platformFile), 'perf-results', `${path.basename(platformFile, launch.SUFFIX)}.perf.json`));
  const sig = { aborted: false, onAbort: null };
  const onSignal = () => { sig.aborted = true; if (sig.onAbort) sig.onAbort(); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const r = await perf.runExperiment({
    doc: set.doc, platformFile, exe: set.exe, cwd: set.qbox, outFile, generateOptions: set.generateOptions,
    timeoutMs: o.timeout * 1000, signal: sig, onOutput: o.quiet ? undefined : (t) => process.stdout.write(t),
  });
  if (!r.ok) { log(r.error); return r.stats ? EXIT.FAIL : EXIT.SIM; }
  log(`statistics: ${outFile} (${r.seconds.toFixed(1)} s)`);
  // Masters that say what they need (min_required_mbps, rate_mbps, max_latency_ns, buffer_bytes) decide the result.
  for (const line of perf.verdictLines(r.stats)) log(line);
  // What the memories draw, when their model works it out (dramsys_ctrl with DRAMPower).
  const watts = perf.totalPower(r.stats);
  for (const mem of perf.summary(r.stats).memories) if (mem.powerNote) log(`${mem.label}: no power, ${mem.powerNote}`);
  if (watts) log(`DRAM power ${watts.mW.toFixed(0)} mW${watts.pJPerBit !== null ? `, ${watts.pJPerBit.toFixed(1)} pJ a bit moved` : ''}${watts.memories > 1 ? ` (${watts.memories} memories)` : ''}`);
  if (o.history || o.note !== undefined) {
    const rec = require('../lib/analysis/perfhistory').record(platformFile, r.stats, set.doc, core.modulesOf, { note: o.note });
    log(rec.added ? `history: run ${rec.entries} added to ${rec.file}` : `history: the same platform and figures as run ${rec.entries}, not added again`);
  }
  let off = false;
  if (o.saveBaseline || o.baseline) {
    const perfbaseline = require('../lib/analysis/perfbaseline');
    const perfcompare = require('../lib/analysis/perfcompare');
    if (o.baseline) {
      let base;
      try { base = perfbaseline.load(path.resolve(o.baseline)); } catch (e) { log(`${o.baseline}: ${e.message}`); return EXIT.SETUP; }
      if (!base) { log(`${o.baseline}: no such baseline (make one with --save-baseline)`); return EXIT.SETUP; }
      const res = perfbaseline.check(base, r.stats, { strict: o.strict });
      log(`${res.ok ? 'PASS' : 'FAIL'} ${perfbaseline.describe(res)}`);
      for (const f of res.failures) log(`     ${f}`);
      for (const n of res.notes) log(`     note: ${n}`);
      const files = perfcompare.write(outFile.replace(/\.perf\.json$|\.json$/, '') + '.baseline-check', perfbaseline.markdown(res, { name: path.basename(platformFile), baselineFile: path.basename(o.baseline), created: base.created }), 'Against the baseline');
      log(`baseline check: ${files.md}`);
      off = !res.ok;
    }
    if (o.saveBaseline) {
      perfbaseline.save(path.resolve(o.saveBaseline), perfbaseline.make(r.stats, { platform: path.basename(platformFile) }));
      log(`baseline: ${path.resolve(o.saveBaseline)}`);
    }
  }
  return perf.verdict(r.stats).result === 'fail' || off ? EXIT.FAIL : EXIT.PASS;
}

/** What --perf-find, --perf-calibrate and --perf-sensitivity share: the platform set up, and a way to run it with overrides. */
function perfRunner(o, log, kind, label) {
  const perf = require('../lib/analysis/perf');
  const perfcompare = require('../lib/analysis/perfcompare');
  const platformFile = path.resolve(o.platform);
  const set = perfSetup(o, platformFile, log);
  if (typeof set === 'number') return set;
  const name = path.basename(platformFile, launch.SUFFIX);
  const outDir = path.resolve(o.out || path.join(path.dirname(platformFile), 'perf-results', `${name}-${kind}${label ? `-${perfcompare.slug(label)}` : ''}`));
  const sig = { aborted: false, onAbort: null };
  const live = new Set();
  const onSignal = () => { sig.aborted = true; for (const s of live) if (s.onAbort) s.onAbort(); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const run = (overrides, outFile, tag) => {
    const s = { onAbort: null };
    live.add(s);
    return perf.runExperiment({
      doc: set.doc, platformFile, exe: set.exe, cwd: set.qbox, outFile, generateOptions: set.generateOptions,
      overrides, timeoutMs: o.timeout * 1000, signal: s, tag, onOutput: undefined,
    }).then((r) => { live.delete(s); return r; }, (e) => { live.delete(s); throw e; });
  };
  const current = (param) => { try { const sp = perf.splitParam(param); return core.modulesOf(set.doc)[sp.instance].params[sp.param]; } catch (e) { return undefined; } };
  return { perf, perfcompare, platformFile, set, name, outDir, sig, run, current };
}

/** --perf-calibrate: one parameter to a measured figure. */
async function perfCalibrateCmd(o, log) {
  const cal = require('../lib/analysis/perfcalibrate');
  const spec = o.perfCalibrate;
  const R = perfRunner(o, log, 'calibrate', spec.param);
  if (typeof R === 'number') return R;
  const problems = R.perf.checkSweep({ platform: path.basename(R.platformFile), sweep: [{ param: spec.param, values: [spec.low, spec.high] }] }, R.set.doc);
  if (problems.length) { for (const p of problems) log(p); return EXIT.SETUP; }
  const r = await cal.calibrate({
    spec, target: o.target, tolerance: o.tolerance, jobs: o.jobs || Math.min(3, R.perf.defaultJobs()), current: R.current(spec.param), signal: R.sig,
    run: (value, index) => R.run(perflimit.overridesFor(spec.param, value), path.join(R.outDir, `run-${value}.json`), `cal${index}`),
    onRun: (row) => log(`${spec.param}=${row.value}: ${row.ok ? `${o.target.metric} ${R.perf.fmt(row.metric)} (${row.error > 0 ? '+' : ''}${row.error.toFixed(1)}%)` : row.why} (${row.seconds.toFixed(1)} s)`),
  });
  const files = R.perfcompare.write(path.join(R.outDir, 'calibration'), cal.markdown(r, { name: path.basename(R.platformFile) }), `Calibration of ${spec.param}`);
  log(r.text);
  log(`report: ${files.md}`);
  if (!o.quiet && r.value !== null) process.stdout.write(`${r.value}\n`);
  return r.outcome === 'found' || r.outcome === 'closest' ? EXIT.PASS : r.outcome === 'outside' ? EXIT.FAIL : EXIT.SIM;
}

/** --perf-sensitivity: which parameters the figures depend on. */
async function perfSensitivityCmd(o, log) {
  const sens = require('../lib/analysis/perfsensitivity');
  const R = perfRunner(o, log, 'sensitivity', '');
  if (typeof R === 'number') return R;
  const all = perflimit.candidates(R.set.doc, core.modulesOf);
  let chosen;
  if (o.sensParams) {
    chosen = [];
    for (const name of o.sensParams) {
      const c = all.find((x) => x.param === name);
      if (!c) { log(`--params: ${name} is not a numeric parameter of a performance model (${all.slice(0, 6).map((x) => x.param).join(', ')}${all.length > 6 ? ', …' : ''})`); return EXIT.SETUP; }
      chosen.push(c);
    }
  } else chosen = all.filter((c) => c.type !== 'traffic_gen');
  if (!chosen.length) { log('no parameter to move: name some with --params'); return EXIT.SETUP; }
  const percent = o.percent || 20;
  const planned = sens.plan(chosen, percent);
  log(`${planned.runs.length} runs: ${chosen.length - planned.skipped.length} parameters, each ${percent}% down and up`);
  const results = new Map();
  let done = 0;
  await sens.pool(planned.runs, o.jobs || R.perf.defaultJobs(), async (run) => {
    const f = sens.runFiles(run, R.outDir);
    const r = await R.run(f.overrides, f.outFile, `sens${run.index}`);
    results.set(run.index, r);
    log(`[${++done}/${planned.runs.length}] ${run.param ? `${run.param}=${run.value}` : 'as it is'}: ${r.ok ? 'ok' : r.error}`);
  }, R.sig);
  let a;
  try { a = sens.analyze(planned, results, o.sensMetrics, percent); } catch (e) { log(e.message); return EXIT.SIM; }
  let text = sens.markdown(a, { name: path.basename(R.platformFile) });
  if (o.pairs && a.params.length >= 2) {
    const pairs = sens.planPairs(a, planned, Math.min(o.pairs, a.params.length));
    log(`${pairs.runs.length} runs more: ${pairs.params.join(', ')} two at a time`);
    const pr = new Map();
    await sens.pool(pairs.runs, o.jobs || R.perf.defaultJobs(), async (run) => {
      const f = sens.pairFiles(run, R.outDir);
      pr.set(run.index, await R.run(f.overrides, f.outFile, `pair${run.index}`));
    }, R.sig);
    const pa = sens.analyzePairs(planned, results, pairs, pr, o.sensMetrics);
    for (const s of pa.surprises) log(`${s.pair.join(' with ')}: ${s.failed.join(', ')} ${s.verdict === 'together' ? 'fail only when both move' : 'hold again when both move'}`);
    text += '\n' + sens.pairsMarkdown(pa, { percent });
  }
  const charted = require('../lib/analysis/perfsvg').withCharts('sensitivity', text, a, 'sensitivity');
  const files = R.perfcompare.write(path.join(R.outDir, 'sensitivity'), charted.md, 'Sensitivity', charted.images);
  fs.writeFileSync(path.join(R.outDir, 'sensitivity.csv'), sens.csv(a));
  for (const f of a.flips) log(`${f.param}=${f.value}: ${f.failed.length ? `${f.failed.join(', ')} no longer pass` : ''}${f.failed.length && f.fixed.length ? '; ' : ''}${f.fixed.length ? `${f.fixed.join(', ')} now pass` : ''}`);
  for (const p of a.params.slice(0, 8)) log(`${p.param}: up to ${p.swing.toFixed(1)}%${p.metric ? ` of ${p.metric}` : ''}`);
  log(`report: ${files.md}`);
  return EXIT.PASS;
}

/** The parameters --params names, or all but the masters' own traffic; a setup error is logged and undefined returned. */
function chosenParams(o, R, log, also = []) {
  const all = perflimit.candidates(R.set.doc, core.modulesOf);
  const names = o.sensParams ? [...new Set([...o.sensParams, ...also])] : null;
  if (!names) return all.filter((c) => c.type !== 'traffic_gen' || also.includes(c.param));
  const chosen = [];
  for (const name of names) {
    const c = all.find((x) => x.param === name);
    if (!c) { log(`${name} is not a numeric parameter of a performance model set in the platform (${all.slice(0, 6).map((x) => x.param).join(', ')}${all.length > 6 ? ', …' : ''})`); return undefined; }
    chosen.push(c);
  }
  return chosen;
}

/** --perf-history: a platform's recorded runs as a report. */
async function perfHistoryCmd(o, log) {
  const hist = require('../lib/analysis/perfhistory');
  const perfcompare = require('../lib/analysis/perfcompare');
  const file = path.resolve(o.platform);
  const entries = hist.read(hist.fileFor(file));
  if (!entries.length) { log(`${path.basename(hist.fileFor(file))}: no run recorded yet (vp-run --perf --history, or Run Performance Experiment in VP Studio)`); return EXIT.SETUP; }
  const name = path.basename(file, launch.SUFFIX);
  const stem = o.out ? path.resolve(o.out).replace(/\.(md|html)$/, '') : path.join(path.dirname(file), 'perf-results', `${name}.history`);
  const rep = hist.report(entries, { name, prefix: path.basename(stem) });
  const files = perfcompare.write(stem, rep.md, `Performance history of ${name}`, rep.images);
  log(`${entries.length} runs; report: ${files.md}`);
  return EXIT.PASS;
}

/** --perf-compare-platforms: two platforms, their differences and their figures. */
async function comparePlatformsCmd(o, log) {
  const pd = require('../lib/analysis/platformdiff');
  const perfcompare = require('../lib/analysis/perfcompare');
  const out = o.out;
  const sides = [];
  for (const f of o.comparePlatforms) {
    // Each platform is set up as for --perf, its statistics going into the comparison's folder.
    const side = Object.assign({}, o, { platform: f, out: undefined });
    const R = perfRunner(side, log, 'compare', '');
    if (typeof R === 'number') return R;
    sides.push(R);
  }
  const [A, B] = sides;
  const names = A.name === B.name ? [`${A.name} (first)`, `${B.name} (second)`] : [A.name, B.name];
  const stem = out ? path.resolve(out).replace(/\.(md|html)$/, '') : path.join(path.dirname(B.platformFile), 'perf-results', `${perfcompare.slug(A.name)}-vs-${perfcompare.slug(B.name)}.platforms`);
  const dir = `${stem}.runs`;
  const d = pd.diff(A.set.doc, B.set.doc, core.modulesOf);
  log(pd.describe(d, names));
  const [ra, rb] = await Promise.all([A.run([], path.join(dir, 'a.json'), 'cmp-a'), B.run([], path.join(dir, 'b.json'), 'cmp-b')]);
  if (!ra.stats) { log(`the run of ${names[0]} failed: ${ra.error}`); return EXIT.SIM; }
  if (!rb.stats) { log(`the run of ${names[1]} failed: ${rb.error}`); return EXIT.SIM; }
  const cmp = perfcompare.compare(ra.stats, rb.stats, { nameA: names[0], nameB: names[1] });
  const md = perfcompare.compareMarkdown(cmp).replace(/^(# .*\n\n)/, `$1${pd.markdown(d, names)}\n## The figures\n\n`);
  const files = perfcompare.write(stem, md, `${names[0]} and ${names[1]}`);
  for (const h of cmp.highlights.slice(0, 8)) log(h);
  log(`comparison: ${files.md}`);
  return cmp.regressions.length ? EXIT.FAIL : EXIT.PASS;
}

/** --perf-study: the steps of an evaluation into one report. */
async function perfStudyCmd(o, log) {
  const study = require('../lib/analysis/perfstudy');
  const archdoc = require('../lib/generate/archdoc');
  const file = path.resolve(o.perfStudy);
  let loaded;
  try { loaded = study.load(file); } catch (e) { log(`${o.perfStudy}: ${e.message}`); return EXIT.SETUP; }
  const outGiven = o.out;
  o.platform = loaded.platformFile;
  o.out = path.resolve(outGiven || path.join(path.dirname(file), 'perf-results', path.basename(file, study.SUFFIX)));
  const R = perfRunner(o, log, 'study', '');
  if (typeof R === 'number') return R;
  let catalog;
  try { catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'qbox-catalog.json'), 'utf8')); } catch (e) { catalog = undefined; }
  const svgFile = 'architecture.svg';
  const result = await study.run({
    spec: loaded.spec, doc: R.set.doc, platformFile: loaded.platformFile, studyFile: file, outDir: R.outDir, signal: R.sig,
    candidates: perflimit.candidates(R.set.doc, core.modulesOf), jobs: o.jobs || R.perf.defaultJobs(), run: R.run,
    runSweep: async (specFile, dir) => {
      const sw = R.perf.loadSweep(specFile);
      const problems = R.perf.checkSweep(sw.spec, sw.doc);
      if (problems.length) throw new Error(`${path.basename(specFile)}: ${problems[0]}`);
      return R.perf.runSweep({ spec: sw.spec, doc: sw.doc, platformFile: sw.platformFile, exe: R.set.exe, cwd: R.set.qbox, outDir: dir, specFile, generateOptions: R.set.generateOptions, jobs: o.jobs, signal: R.sig, timeoutMs: o.timeout * 1000, onProgress: undefined });
    },
    architecture: (stats) => {
      const built = archdoc.build(R.set.doc, core.analyze(R.set.doc, { catalog }), { name: path.basename(loaded.platformFile), svgFile, stats: undefined });
      fs.writeFileSync(path.join(R.outDir, svgFile), built.svg);
      // Without its own title and its note about results: the study's report has them.
      return { md: built.md.replace(/\nNo performance run of this platform is kept with it[^\n]*\n/, '\n'), images: { [svgFile]: built.svg } };
    },
    onStep: (s) => { if (s.state !== 'running') log(`[${s.index + 1}/${s.total}] ${s.name}: ${s.state === 'ok' ? 'ok' : 'DOES NOT HOLD'}; ${s.headline}`); },
  });
  R.perfcompare.write(path.join(R.outDir, 'study'), result.markdown, result.title, result.images);
  if (o.junit) {
    const cases = result.steps.map((s) => ({ name: s.name, ok: s.ok || s.optional, message: s.headline, seconds: s.seconds }));
    const x = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    fs.writeFileSync(path.resolve(o.junit), `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${x(result.title)}" tests="${cases.length}" failures="${cases.filter((c) => !c.ok).length}">\n${
      cases.map((c) => `  <testcase name="${x(c.name)}" time="${c.seconds.toFixed(1)}">${c.ok ? '' : `<failure message="${x(c.message)}"/>`}</testcase>`).join('\n')}\n</testsuite>\n`);
  }
  log(`${result.ok ? 'PASS' : 'FAIL'}: ${result.steps.filter((s) => s.ok).length} of ${loaded.spec.steps.length} steps hold`);
  log(`report: ${path.join(R.outDir, 'study.md')}`);
  return result.ok ? EXIT.PASS : EXIT.FAIL;
}

/** --perf-with-traffic: one master's assumed traffic against recorded traffic. */
async function perfWithTrafficCmd(o, log) {
  const tr = require('../lib/analysis/perftraffic');
  const R = perfRunner(o, log, 'traffic', '');
  if (typeof R === 'number') return R;
  const all = tr.masters(R.set.doc, core.modulesOf);
  const master = o.master ? all.find((m) => m.name === o.master) : tr.likelyMaster(all);
  if (!master) { log(o.master ? `--master ${o.master} is not a traffic_gen of the platform (${all.map((m) => m.name).join(', ')})` : 'the platform has no traffic_gen'); return EXIT.SETUP; }
  const file = path.resolve(o.withTraffic);
  let prepared;
  try { prepared = tr.prepare({ file, master, others: all.filter((m) => m !== master), mips: o.mips, at: o.part }); } catch (e) { log(`${o.withTraffic}: ${e.message}`); return EXIT.SETUP; }
  fs.mkdirSync(R.outDir, { recursive: true });
  const replayFile = path.join(R.outDir, `${master.name}.replay.csv`);
  fs.writeFileSync(replayFile, prepared.text);
  log(`${master.name}: ${prepared.figures.lines} accesses, ${prepared.figures.mbps.toFixed(0)} MB/s on average. ${prepared.note}`);
  const [a, b] = await Promise.all([R.run([], path.join(R.outDir, 'assumed.json'), 'tr-a'), R.run(tr.overrides(master.name, replayFile), path.join(R.outDir, 'recorded.json'), 'tr-b')]);
  if (!a.stats) { log(`the run as it is failed: ${a.error}`); return EXIT.SIM; }
  if (!b.stats) { log(`the run with the recorded traffic failed: ${b.error}`); return EXIT.SIM; }
  const cmp = R.perfcompare.compare(a.stats, b.stats, { nameA: 'assumed', nameB: 'recorded' });
  const got = (stats) => { const g = (stats.initiators || []).find((x) => (x.label || x.name.split('.').pop()) === master.name); return g ? g.bandwidthMBps : undefined; };
  const md = R.perfcompare.compareMarkdown(cmp).replace(/^# .*\n/, `# ${path.basename(R.platformFile)}: assumed and recorded traffic of ${master.name}\n\n${tr.preface(master, prepared, file, { assumed: got(a.stats), recorded: got(b.stats) })}`);
  const files = R.perfcompare.write(path.join(R.outDir, 'traffic'), md, `Assumed and recorded traffic of ${master.name}`);
  for (const h of cmp.highlights.slice(0, 8)) log(h);
  log(`report: ${files.md}`);
  return cmp.regressions.length ? EXIT.FAIL : EXIT.PASS;
}

/** --perf-minimize: the least of several parameters that still holds. */
async function perfMinimizeCmd(o, log) {
  const mini = require('../lib/analysis/perfminimize');
  const R = perfRunner(o, log, 'minimum', '');
  if (typeof R === 'number') return R;
  const specs = o.perfMinimize;
  const problems = R.perf.checkSweep({ platform: path.basename(R.platformFile), sweep: specs.map((s) => ({ param: s.param, values: [s.low, s.high] })) }, R.set.doc);
  if (problems.length) { for (const p of problems) log(p); return EXIT.SETUP; }
  if (new Set(specs.map((s) => s.param)).size !== specs.length) { log('--perf-minimize names a parameter twice'); return EXIT.SETUP; }
  const current = Object.fromEntries(specs.map((s) => [s.param, R.current(s.param)]));
  let n = 0;
  const r = await mini.minimize({
    specs, current, checks: o.checks, jobs: o.jobs || Math.min(3, R.perf.defaultJobs()), signal: R.sig,
    run: (values, tag) => R.run(R.perf.expandSweep({ sweep: Object.entries(values).map(([param, v]) => ({ param, values: [v] })) })[0].overrides, path.join(R.outDir, `run-${n++}.json`), `min-${tag}`),
    onStep: (st) => log(`round ${st.round}: ${st.param} ${st.from} -> ${st.to} (${st.runs} runs)${st.note ? `; ${st.note}` : ''}`),
  });
  const files = R.perfcompare.write(path.join(R.outDir, 'minimum'), mini.markdown(r, { name: path.basename(R.platformFile), checks: o.checks }), 'The least that still works');
  log(r.text);
  log(`report: ${files.md}`);
  if (!o.quiet && r.outcome !== 'none') process.stdout.write(specs.map((s) => `${s.param}=${r.values[s.param]}`).join('\n') + '\n');
  return r.outcome === 'found' ? EXIT.PASS : r.outcome === 'none' ? EXIT.FAIL : EXIT.SIM;
}

/** --perf-uncertainty: many combinations of the parameters, each from its range. */
async function perfUncertaintyCmd(o, log) {
  const unc = require('../lib/analysis/perfuncertainty');
  const sens = require('../lib/analysis/perfsensitivity');
  const R = perfRunner(o, log, 'uncertainty', '');
  if (typeof R === 'number') return R;
  const chosen = chosenParams(o, R, log, o.ranges.map((r) => r.param));
  if (!chosen) return EXIT.SETUP;
  let planned;
  try {
    const rs = unc.rangesFor(chosen, o.percent || 20, o.ranges);
    planned = unc.plan(rs.ranges, o.runs || 100, o.seed === undefined ? 1 : o.seed);
  } catch (e) { log(e.message); return EXIT.SETUP; }
  log(`${planned.runs.length} runs: ${planned.ranges.length} parameters, ${planned.n} combinations`);
  const results = new Map();
  let done = 0;
  await sens.pool(planned.runs, o.jobs || R.perf.defaultJobs(), async (run) => {
    const f = unc.runFiles(run, R.outDir);
    const r = await R.run(f.overrides, f.outFile, `unc${run.index}`);
    results.set(run.index, r);
    done++;
    if (done % 10 === 0 || done === planned.runs.length) log(`[${done}/${planned.runs.length}]`);
  }, R.sig);
  let a;
  try { a = unc.analyze(planned, results, o.sensMetrics); } catch (e) { log(e.message); return EXIT.SIM; }
  const charted = require('../lib/analysis/perfsvg').withCharts('uncertainty', unc.markdown(a, { name: path.basename(R.platformFile) }), a, 'uncertainty');
  const files = R.perfcompare.write(path.join(R.outDir, 'uncertainty'), charted.md, 'Uncertainty', charted.images);
  fs.writeFileSync(path.join(R.outDir, 'uncertainty.csv'), unc.csv(a));
  log(unc.describe(a));
  for (const b of a.blame.slice(0, 5)) log(`fails when ${b.param} is ${b.side} (on average at ${b.failing.toFixed(2)} of its range, ${b.passing.toFixed(2)} when it passes)`);
  log(`report: ${files.md}`);
  return a.passRate * 100 + 1e-9 >= (o.minPass === undefined ? 100 : o.minPass) ? EXIT.PASS : EXIT.FAIL;
}

/** vp-run --perf-sweep: every combination of a sweep file, with its checks. */
async function perfSweepCmd(o, log) {
  const perf = require('../lib/analysis/perf');
  const specFile = path.resolve(o.perfSweep);
  let loaded;
  try {
    loaded = perf.loadSweep(specFile);
  } catch (e) {
    log(`cannot read ${o.perfSweep}: ${e.message}`);
    return EXIT.SETUP;
  }
  const problems = perf.checkSweep(loaded.spec, loaded.doc);
  if (problems.length) {
    for (const p of problems) log(`${path.basename(specFile)}: ${p}`);
    return EXIT.SETUP;
  }
  const set = perfSetup(o, loaded.platformFile, log);
  if (typeof set === 'number') return set;
  const outDir = path.resolve(o.out || perf.resultsDir(specFile));
  const total = perf.runCount(loaded.spec);
  log(`${total} runs of ${path.basename(loaded.platformFile)} into ${outDir}`);
  const sig = { aborted: false, onAbort: null };
  const onSignal = () => { sig.aborted = true; if (sig.onAbort) sig.onAbort(); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const results = await perf.runSweep({
    spec: loaded.spec, doc: set.doc, platformFile: loaded.platformFile, exe: set.exe, cwd: set.qbox, outDir, specFile,
    generateOptions: set.generateOptions, jobs: o.jobs, signal: sig, timeoutMs: o.timeout * 1000,
    onProgress: ({ done, run }) => log(`[${done}/${total}] ${run.label}: ${run.ok ? `ok (${run.seconds.toFixed(1)} s)` : run.error}`),
  });
  const metrics = perf.metricNames(results);
  if (!o.quiet) {
    const params = (results.scenarios ? ['scenario'] : []).concat(results.sweep.map((x) => x.param));
    process.stdout.write([['run', ...params, ...metrics].join('\t'), ...results.runs.map((r) => [r.index, ...params.map((p) => r.values[p]), ...metrics.map((m) => (r.ok ? perf.fmt(r.metrics[m]) : 'failed'))].join('\t'))].join('\n') + '\n');
  }
  // Scenarios: each one in a line, and for its failing masters why.
  if (results.scenarios) {
    for (const r of results.runs.filter((x) => x.ok && x.digest)) {
      const bad = r.digest.masters.filter((m) => m.check === 'fail');
      log(`${bad.length ? 'FAIL' : 'PASS'} ${r.label}${r.off && r.off.length ? ` (off: ${r.off.join(', ')})` : ''}${r.digest.busiestBus ? `; busiest bus channel ${r.digest.busiestBus.text} ${Math.round(r.digest.busiestBus.use * 100)}%` : ''}${r.digest.busiestMemory ? `; busiest memory ${r.digest.busiestMemory.text} ${Math.round(r.digest.busiestMemory.use * 100)}%` : ''}${r.digest.power ? `; DRAM power ${r.digest.power.mW.toFixed(0)} mW` : ''}`);
      for (const m of bad) log(`     ${m.label}: ${m.reasons.join('; ')}${m.why ? `; ${m.label} ${m.why}` : ''}`);
    }
  }
  for (const c of results.checkResults) log(`${c.ok ? 'pass' : 'FAIL'}: ${c.name}: ${c.message}`);
  const failedRuns = results.runs.filter((r) => !r.ok);
  if (o.junit) {
    const cases = results.checkResults.map((c) => ({ name: c.name, seconds: 0, failure: c.ok ? undefined : c.message }));
    for (const r of failedRuns) cases.push({ name: `run ${r.index} (${r.label})`, seconds: r.seconds || 0, failure: r.error });
    if (!cases.length) for (const r of results.runs) cases.push({ name: `run ${r.index} (${r.label})`, seconds: r.seconds || 0 });
    fs.writeFileSync(o.junit, junitXml(path.basename(specFile, perf.SWEEP_SUFFIX), cases, ''));
  }
  log(`results: ${path.join(outDir, 'results.json')}`);
  if (results.cancelled) return EXIT.FAIL;
  return failedRuns.length || results.checkResults.some((c) => !c.ok) ? EXIT.FAIL : EXIT.PASS;
}

const KEEP_CONSOLE = 1 << 20; // console text kept for matching and the report
/** How long --exec has after SIGTERM before SIGKILL (o.execKillGraceMs for tests). */
const EXEC_KILL_GRACE_MS = 5000;

/**
 * Whether a sim.stateChanged (params p) is the stop at --sim-timeout: paused for reason
 * "time" at or after the limit. A script's own sim.runFor stops with reason "time" too.
 */
function reachedSimLimit(o, p) {
  if (!o.simTimeout || !p || p.reason !== 'time') return false;
  const t = p.time && typeof p.time.seconds === 'number' ? p.time.seconds : undefined;
  return t === undefined || t >= o.simTimeout.seconds * (1 - 1e-9);
}

async function run(o, log = (s) => process.stderr.write(`vp-run: ${s}\n`)) {
  const platformFile = path.resolve(o.platform);
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(platformFile, 'utf8'));
  } catch (e) {
    log(`cannot read ${o.platform}: ${e.message}`);
    return EXIT.SETUP;
  }
  const topDir = path.dirname(platformFile);
  const qbox = path.resolve(o.qbox);
  const exe = path.isAbsolute(o.exe) ? o.exe : path.join(qbox, o.exe);
  if (!fs.existsSync(exe)) {
    log(`simulator not found: ${exe} (set --qbox to the QBox folder, or --exe)`);
    return EXIT.SETUP;
  }

  // Check the platform with the catalog, as the editor does.
  let catalog;
  try {
    const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'qbox-catalog.json'), 'utf8'));
    catalog = launch.catalogWithLocal(base, { dirs: launch.buildDirs(ROOT), modelSpecs: modelSpecsFor(qbox, platformFile) }).catalog;
  } catch (e) {
    log(`warning: no component catalog (${e.message}); module types are not checked`);
  }
  let analysis;
  try {
    analysis = core.analyze(doc, { catalog });
  } catch (e) {
    log(`${o.platform}: ${e.message}`);
    return EXIT.SETUP;
  }
  const errors = analysis.problems.filter((p) => p.severity === 'error');
  for (const p of analysis.problems.filter((x) => x.severity === 'warning')) log(`warning: ${where(p)}`);
  if (errors.length) {
    for (const p of errors) log(`error: ${where(p)}`);
    return EXIT.SETUP;
  }

  if (doc.devicetree && doc.devicetree.output) {
    try {
      const dt = await launch.writeDeviceTree(doc, platformFile, o.dtc);
      log(`device tree: ${path.relative(process.cwd(), dt.dtb)}`);
    } catch (e) {
      log(`device tree: ${e.message}`);
      return EXIT.SETUP;
    }
  }
  // From a checkpoint, the simulation runs on copies of the disk images.
  // One program of the guest only: how the agent recognises its code.
  let coverageProgram = null;
  if (o.coverageProgram) {
    try { coverageProgram = coverage.programSignature(path.resolve(o.coverageProgram)); } catch (e) { log(`--coverage-program: ${e.message}`); return EXIT.SETUP; }
  }
  const lacking = launch.missingQboxLibrary(doc, path.dirname(exe));
  if (lacking) { log(lacking); return EXIT.SETUP; }
  const pre = o.restore ? Object.assign(launch.preflight(doc, topDir), { locked: [], low: [] }) : launch.preflight(doc, topDir);
  if (pre.missing.length) {
    for (const m of pre.missing) log(`error: ${m.module}[${m.index}]: ${m.file} does not exist`);
    return EXIT.SETUP;
  }
  if (pre.locked.length) {
    for (const l of pre.locked) {
      const who = l.holders.length ? ` by ${l.holders.map((h) => `${path.basename((h.cmd || '?').split(' ')[0])} (pid ${h.pid})`).join(', ')}` : '';
      log(`error: the disk image of ${l.module} is in use${who}: ${l.file}`);
    }
    return EXIT.SETUP;
  }
  for (const l of pre.low) log(`warning: the disk image of ${l.module} has only ${require('../lib/sim/diskspace').fmtBytes(l.available)} free; guest services may fail`);

  let agent;
  try {
    agent = agentLibrary(o.agent, process.env, exe);
  } catch (e) {
    log(e.message);
    return EXIT.SETUP;
  }
  const needs = o.simTimeout ? '--sim-timeout' : o.exec ? '--exec' : o.saveCheckpoint ? '--save-checkpoint' : o.restore ? '--restore'
    : o.exceptions ? '--exceptions' : o.profile ? '--profile' : o.ftrace ? '--ftrace' : o.memTraffic ? '--mem-traffic' : o.coverage ? '--coverage' : o.probes ? '--probes' : null;
  if (!agent.lib && needs) {
    log(`the sim agent is needed for ${needs}, but it is ${agent.why}`);
    return EXIT.SETUP;
  }
  if ((o.saveCheckpoint || o.restore) && !pin.versionAtLeast(pin.agentVersion(agent.lib + '.so'), checkpoint.MIN_AGENT)) {
    log(`checkpoints need sim agent ${checkpoint.MIN_AGENT} or later; rebuild QBox from the VP Studio branch (cmake --build build), which rebuilds build/sim_agent.so`);
    return EXIT.SETUP;
  }
  if (!agent.lib) log(`running without the sim agent: ${agent.why}`);

  const options = { libraries: require('../lib/generate/models').libraries(catalog || {}), overrides: [...o.params] };
  let restorePlan;
  if (o.restore) {
    try {
      const manifest = checkpoint.readManifest(o.restore);
      restorePlan = checkpoint.restorePlan(manifest, o.restore, doc, { snapshot: o.snapshot, platformText: fs.readFileSync(platformFile, 'utf8') });
      for (const p of restorePlan.problems) log(`${p.level}: ${p.text}`);
      if (restorePlan.problems.some((p) => p.level === 'error')) return EXIT.SETUP;
      await checkpoint.prepare(restorePlan, (what) => log(what));
      log(`starting from checkpoint ${manifest.name} (saved at simulated ${manifest.time && manifest.time.text})`);
    } catch (e) {
      log(`--restore ${o.restore}: ${e.message}`);
      return EXIT.SETUP;
    }
    options.overrides.unshift(...restorePlan.overrides);
  } else if (o.snapshot) options.overrides.unshift(...launch.snapshotOverrides(doc));
  if (o.repeatable) {
    // Tried (2026-12-26): the guest goes on correctly, but its idle time then passes about 27 times slower than real time.
    if (o.restore) { log('--repeatable from a checkpoint is not offered: it works, but after the restore the guest\'s idle time passes about 27 times slower than real time (QEMU\'s instruction-count clock no longer skips ahead). Leave out one of the two'); return EXIT.SETUP; }
    const d = require('../lib/sim/deterministic').plan(doc);
    if (d.error) { log(`--repeatable: ${d.error}`); return EXIT.SETUP; }
    for (const n of d.notes) log(`--repeatable: ${n}`);
    options.overrides.push(...d.overrides);
  }
  let hostPorts = {};
  try {
    const chosen = await hostports.choosePorts(hostports.hostPortVariables(doc));
    hostPorts = chosen.values;
    if (Object.keys(hostPorts).length) options.variableValues = hostPorts;
    for (const m of chosen.moved) log(`host port ${m.name} ${m.from} is taken; using ${m.to}`);
  } catch (e) {
    log(`warning: could not check host ports (${e.message})`);
  }
  const agentPort = agent.lib ? (o.agentPort || await simagent.freePort()) : undefined;
  const buses = analysis.routers;
  if (agent.lib) options.extraModules = [launch.agentModule(agent.lib, agentPort, buses, restorePlan ? restorePlan.agentParams : {})];
  if (agent.lib && (o.exceptions || o.profile || o.ftrace || o.memTraffic || o.coverage)) {
    const version = pin.agentVersion(agent.lib + '.so');
    if (o.exceptions && !pin.versionAtLeast(version, '0.15.0')) {
      log(`--exceptions needs sim agent 0.15.0 or later (this one is ${version || 'older'}); rebuild QBox from the VP Studio branch (cmake --build build), which rebuilds build/sim_agent.so`);
      return EXIT.SETUP;
    }
    if (o.memTraffic && !pin.versionAtLeast(version, memtraffic.MIN_AGENT)) {
      log(`--mem-traffic needs sim agent ${memtraffic.MIN_AGENT} or later (this one is ${version || 'older'}); rebuild QBox from the VP Studio branch (cmake --build build), which rebuilds build/sim_agent.so`);
      return EXIT.SETUP;
    }
    if (o.coverageProgram && !pin.versionAtLeast(version, coverage.PROGRAM_AGENT)) {
      log(`--coverage-program needs sim agent ${coverage.PROGRAM_AGENT} or later (this one is ${version || 'older'}); rebuild QBox from the VP Studio branch (cmake --build build)`);
      return EXIT.SETUP;
    }
    if (coverageProgram && coverageProgram.relative && !pin.versionAtLeast(version, coverage.PIE_AGENT)) {
      log(`--coverage-program: ${o.coverageProgram} is position independent, which needs sim agent ${coverage.PIE_AGENT} or later (this one is ${version || 'older'}); rebuild QBox from the VP Studio branch (cmake --build build), or link the program with -no-pie`);
      return EXIT.SETUP;
    }
    if (o.coverageBranches && !pin.versionAtLeast(version, coverage.BRANCH_AGENT)) {
      log(`--coverage-branches needs sim agent ${coverage.BRANCH_AGENT} or later (this one is ${version || 'older'}); rebuild QBox from the VP Studio branch (cmake --build build)`);
      return EXIT.SETUP;
    }
    if (o.coverage && !pin.versionAtLeast(version, coverage.MIN_AGENT)) {
      log(`--coverage needs sim agent ${coverage.MIN_AGENT} or later (this one is ${version || 'older'}); rebuild QBox from the VP Studio branch (cmake --build build), which rebuilds build/sim_agent.so`);
      return EXIT.SETUP;
    }
    const plug = launch.pluginOptions(doc, version, { profile: o.profile, ftrace: o.ftrace, exceptions: o.exceptions, memtrace: o.memTraffic ? memtraffic.agentParams(o.memTraffic) : null,
      // A program that ends the simulation itself leaves no time to ask for the file: the agent writes it at the end too.
      coverage: o.coverage ? { record: !!o.saveCoverage && !o.coverageProgram && !o.steps.some((s) => s.covRecord), file: o.saveCoverage ? path.resolve(o.saveCoverage) : '', branches: !!o.coverageBranches } : false }, pin.versionAtLeast);
    if (plug.error) {
      log(plug.error);
      return EXIT.SETUP;
    }
    Object.assign(options.extraModules[0].params, plug.params);
    options.overrides.push(...plug.overrides);
  }
  let faultList = null;
  if (o.faults) {
    if (!agent.lib) { log('--faults needs the sim agent'); return EXIT.SETUP; }
    try { faultList = faultsLib.parseFile(fs.readFileSync(o.faults, 'utf8')); } catch (e) { log(`--faults ${o.faults}: ${e.message}`); return EXIT.SETUP; }
    if (!pin.versionAtLeast(pin.agentVersion(agent.lib + '.so'), faultsLib.MIN_AGENT)) {
      log(`--faults: this sim agent cannot inject faults: that needs ${faultsLib.MIN_AGENT} (rebuild QBox from the VP Studio branch)`);
      return EXIT.SETUP;
    }
    // The simulation waits, paused, until the faults are set: they are there from the first access on.
    options.extraModules[0].params.start_paused = true;
  }
  if (agent.lib && o.probes) {
    const version = pin.agentVersion(agent.lib + '.so');
    const trace = require('../lib/analysis/trace');
    const libs = trace.probeLibraries();
    const build = path.dirname(exe);
    if (libs.inQbox && !fs.existsSync(path.join(build, 'probes.so'))) {
      log(`--probes: QBox's build (${build}) has no probes.so; build it there: cmake --build ${build} --target probes`);
      return EXIT.SETUP;
    }
    const ids = trace.probeList(doc, catalog).map((p) => p.id);
    try {
      const t = trace.traceOptions(doc, ids, libs.probes, catalog, { recording: [], router: pin.versionAtLeast(version, '0.12.0'), types: libs.types });
      options.extraModules.push(...t.extraModules);
      options.portOverrides = t.portOverrides;
      log(`probes: ${ids.join(', ')} (not recording)`);
    } catch (e) {
      log(`--probes: ${e.message}`);
      return EXIT.SETUP;
    }
  }
  let lua;
  try {
    lua = core.generate(doc, options);
  } catch (e) {
    log(`generation failed: ${e.message}`);
    return EXIT.SETUP;
  }
  const luaFile = launch.luaPathFor(platformFile, doc);
  fs.writeFileSync(luaFile, lua);

  // ---- run
  const started = Date.now();
  const logFile = o.log ? fs.openSync(o.log, 'w') : undefined;
  const sim = cp.spawn(exe, ['-l', luaFile], { cwd: qbox, stdio: ['pipe', 'pipe', 'pipe'] });
  let consoleText = '';
  let searchFrom = 0;
  let exited = null; // {code, signal}
  let waiters = [];
  const onOutput = (b) => {
    const s = b.toString('utf8');
    if (!o.quiet) process.stdout.write(s);
    if (logFile !== undefined) fs.writeSync(logFile, s);
    consoleText += s;
    if (consoleText.length > KEEP_CONSOLE) {
      const cut = consoleText.length - KEEP_CONSOLE;
      consoleText = consoleText.slice(cut);
      searchFrom = Math.max(0, searchFrom - cut);
    }
    waiters.forEach((w) => w());
  };
  sim.stdout.on('data', onOutput);
  sim.stderr.on('data', onOutput);
  sim.stdin.on('error', () => {}); // the simulator may be gone already
  const exitPromise = new Promise((resolve) => sim.on('exit', (code, signal) => { exited = { code, signal }; waiters.forEach((w) => w()); resolve(exited); }));
  sim.on('error', (e) => { log(`cannot start ${exe}: ${e.message}`); });

  let client;
  let simLimitHit = false;
  const stopSim = async () => {
    if (exited) return;
    sim.kill('SIGHUP'); // ends QBox cleanly; Ctrl-C would go to the guest
    const t = setTimeout(() => { if (!exited) sim.kill('SIGKILL'); }, 10000);
    await exitPromise;
    clearTimeout(t);
  };
  let interrupted = false;
  const onSignal = () => { interrupted = true; waiters.forEach((w) => w()); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const deadline = started + o.timeout * 1000;
  /** Wait until test() is true. Resolves 'ok', 'timeout', 'exited', 'interrupted' or 'simlimit'. */
  // --fail-on: the first pattern the console output matches, kept once found.
  let failedOn = null;
  const failOnHit = () => {
    if (failedOn) return true;
    for (const f of o.failOn) {
      const m = f.re.exec(consoleText);
      if (m) {
        const start = consoleText.lastIndexOf('\n', m.index) + 1;
        const end = consoleText.indexOf('\n', m.index);
        failedOn = { source: f.source, line: consoleText.slice(start, end < 0 ? undefined : end).replace(/\s+$/, '') };
        return true;
      }
    }
    return false;
  };
  const waitFor = (test) => new Promise((resolve) => {
    let timer;
    const check = () => {
      let r;
      if (failOnHit()) r = 'failon';
      else if (test()) r = 'ok';
      else if (interrupted) r = 'interrupted';
      else if (simLimitHit) r = 'simlimit';
      else if (exited) r = 'exited';
      else if (Date.now() >= deadline) r = 'timeout';
      if (!r) return;
      clearTimeout(timer);
      waiters = waiters.filter((w) => w !== check);
      resolve(r);
    };
    waiters.push(check);
    timer = setTimeout(check, Math.max(0, deadline - Date.now()) + 5);
    check();
  });

  const cases = [];
  let result = EXIT.PASS;
  const why = (r, what) => ({
    timeout: `timed out after ${o.timeout} s ${what}`,
    exited: `the simulator ended (${exited && (exited.signal || 'exit code ' + exited.code)}) ${what}`,
    interrupted: `interrupted ${what}`,
    simlimit: `simulated time reached ${o.simTimeout && o.simTimeout.text} ${what}`,
    failon: `the console printed /${failedOn && failedOn.source}/ ("${failedOn && failedOn.line}") ${what}`,
  })[r];
  const fail = (r) => (r === 'exited' ? EXIT.SIM : EXIT.FAIL);

  if (agent.lib) {
    client = await simagent.connectWithRetry({ port: agentPort, totalMs: Math.min(120000, o.timeout * 1000), shouldStop: () => !!exited || interrupted });
    if (!client) {
      log(`could not connect to the sim agent on port ${agentPort}${exited ? ': the simulator ended' : ''}`);
      if (o.simTimeout || o.exec || faultList) {
        if (faultList) log('--faults: the faults could not be set');
        await stopSim();
        return exited ? EXIT.SIM : EXIT.SETUP;
      }
    } else {
      client.on('notification', (m, p) => {
        // Only the --sim-timeout stop counts: a script's own sim.runFor also stops with reason "time".
        if (m === 'sim.stateChanged' && reachedSimLimit(o, p)) { simLimitHit = true; waiters.forEach((w) => w()); }
      });
      client.on('close', () => { client = undefined; });
      if (faultList) {
        // The probes are known to the agent only: the names are checked against them here.
        try {
          const info = await client.request('agent.getInfo');
          if (!faultsLib.supported(info.methods)) throw new Error(`this sim agent (${info.version}) cannot inject faults: that needs ${faultsLib.MIN_AGENT} (rebuild QBox from the VP Studio branch)`);
          const probes = (await client.request('trace.getStatus')).probes || [];
          const problems = faultsLib.check(faultList, probes);
          if (problems.length) throw new Error(problems.join('; '));
          const set = await client.request('fault.set', { faults: faultsLib.toAgent(faultList) });
          for (const f of set.faults) log(`fault ${f.id}: ${faultsLib.describe(f)}`);
          await client.request('sim.continue');
        } catch (e) {
          log(`--faults: ${e.message}`);
          if (client) client.close();
          await stopSim();
          return EXIT.SETUP;
        }
      }
      if (o.saveCoverage && coverageProgram && !o.steps.some((s) => s.covRecord)) {
        // From the start, but for one program: the agent is told which once it answers.
        try {
          await client.request('cov.setEnabled', Object.assign({ enabled: true, program: coverageProgram }, o.coverageBranches ? { branches: true } : {}));
        } catch (e) {
          log(`--coverage-program: ${e.message}`);
          if (client) client.close();
          await stopSim();
          return EXIT.SETUP;
        }
      }
      if (o.saveTimeline && o.probes) {
        // The probes are in but record nothing until asked: for the timeline, those of devices and signals
        // (a probe on a memory would take every access of the RAM off the fast path).
        try {
          const st = await client.request('trace.getStatus');
          const names = (st.probes || []).filter((p) => p.kind !== 'memory').map((p) => p.name);
          if (names.length) await client.request('trace.setPoints', { points: names, recording: true });
        } catch (e) { log(`--save-timeline: the probes do not record: ${e.message}`); }
      }
      if (o.saveTimeline && o.ftrace) {
        // The function trace records from here on; what else the timeline shows records by itself.
        try { await client.request('ftrace.setEnabled', { enabled: true }); } catch (e) { log(`--save-timeline: no function trace: ${e.message}`); }
      }
      if (o.saveMemTraffic && !o.steps.some((s) => s.memRecord)) {
        try {
          await client.request('memtrace.setEnabled', { enabled: true });
        } catch (e) {
          log(`--save-mem-traffic: ${e.message}`);
          if (client) client.close();
          await stopSim();
          return EXIT.SETUP;
        }
      }
      if (o.simTimeout) {
        try {
          await client.request('sim.runUntil', { time: o.simTimeout.text });
        } catch (e) {
          log(`cannot set the simulated time limit: ${e.message}${/method not found/.test(e.message) ? ' (rebuild the sim agent: it needs 0.4.0 or later)' : ''}`);
          await stopSim();
          return EXIT.SETUP;
        }
      }
    }
  }

  if (restorePlan) {
    // The agent loads the checkpoint before it answers; a failed load leaves
    // the simulation paused, so stop here instead of waiting for the steps.
    let st;
    try { st = client && await client.request('sim.getStatus', undefined, { timeoutMs: 300000 }); } catch (e) { st = undefined; }
    const state = st && st.restore ? st.restore.state : 'unknown';
    if (state !== 'restored') {
      log(`restoring the checkpoint failed: ${st && st.restore && st.restore.error ? st.restore.error : `the agent reports "${state}"`}`);
      if (client) client.close();
      await stopSim();
      return EXIT.SETUP;
    }
  }

  for (const step of o.steps) {
    if (step.screenshot || step.screenIs) {
      const screen = require('../lib/sim/screen');
      const t0 = Date.now();
      try {
        if (!client) throw new Error('no connection to the sim agent');
        const s = screen.screenOf(doc);
        if (!s) throw new Error('the platform has no "screen"');
        const file = screen.png(screen.toRgba(s, await screen.grab(s, (m, p) => client.request(m, p))), s.width, s.height);
        if (step.screenshot) {
          fs.mkdirSync(path.dirname(step.screenshot), { recursive: true });
          fs.writeFileSync(step.screenshot, file);
          log(`screenshot: ${step.screenshot} (${s.width} x ${s.height})`);
          cases.push({ name: `screenshot ${path.basename(step.screenshot)}`, seconds: (Date.now() - t0) / 1000 });
        } else {
          const d = screen.compare(fs.readFileSync(step.screenIs), file, step.tolerance);
          const name = `the screen is ${path.basename(step.screenIs)}`;
          if (d.same) { cases.push({ name, seconds: (Date.now() - t0) / 1000 }); continue; }
          const actual = step.screenIs.replace(/(\.png)?$/i, '.actual.png');
          fs.writeFileSync(actual, file);
          const msg = d.pixels < 0 ? `the screen is ${d.sizes}` : `${d.pixels} pixels (${(100 * d.share).toFixed(2)}%) differ, the first at ${d.first.x}, ${d.first.y}`;
          log(`--screen-is ${step.screenIs}: ${msg}; what the screen showed: ${actual}`);
          cases.push({ name, seconds: (Date.now() - t0) / 1000, failure: msg });
          result = EXIT.FAIL;
          break;
        }
      } catch (e) {
        log(`${step.screenshot ? '--screenshot' : '--screen-is'}: ${e.message}`);
        result = EXIT.SETUP;
        break;
      }
      continue;
    }
    if (step.covRecord) {
      try {
        if (!client) throw new Error('no connection to the sim agent');
        await client.request('cov.clear');
        await client.request('cov.setEnabled', Object.assign({ enabled: true }, coverageProgram ? { program: coverageProgram } : {}, o.coverageBranches ? { branches: true } : {}));
        cases.push({ name: 'record the code coverage', seconds: 0 });
      } catch (e) {
        log(`--cov-record: ${e.message}`);
        result = EXIT.SETUP;
        break;
      }
      continue;
    }
    if (step.memRecord) {
      try {
        if (!client) throw new Error('no connection to the sim agent');
        await client.request('memtrace.clear');
        await client.request('memtrace.setEnabled', { enabled: true });
        cases.push({ name: 'record the memory traffic', seconds: 0 });
      } catch (e) {
        log(`--mem-record: ${e.message}`);
        result = EXIT.SETUP;
        break;
      }
      continue;
    }
    const t0 = Date.now();
    if (step.send !== undefined || step.sendEnv !== undefined) {
      const text = step.send !== undefined ? step.send : process.env[step.sendEnv];
      if (!exited) sim.stdin.write(text + '\n');
      cases.push({ name: step.send !== undefined ? `send ${step.send}` : `send $${step.sendEnv}`, seconds: 0 });
      continue;
    }
    let matchEnd = -1;
    const r = await waitFor(() => {
      const m = step.expect.exec(consoleText.slice(searchFrom));
      if (m) matchEnd = searchFrom + m.index + m[0].length;
      return !!m;
    });
    const seconds = (Date.now() - t0) / 1000;
    if (r === 'ok') {
      searchFrom = matchEnd;
      log(`matched /${step.source}/ after ${((Date.now() - started) / 1000).toFixed(1)} s`);
      cases.push({ name: `expect /${step.source}/`, seconds });
      continue;
    }
    const msg = why(r, `waiting for /${step.source}/`);
    log(msg);
    cases.push({ name: `expect /${step.source}/`, seconds, failure: msg });
    result = fail(r);
    break;
  }

  if (faultList && client && (o.steps.length || o.exec)) {
    // How often each fault was applied, while the agent still answers (after the steps; not before the guest has run).
    try {
      for (const f of (await client.request('fault.list')).faults) log(`fault ${f.id}: ${faultsLib.hits(f)} (${faultsLib.describe(f)})`);
    } catch (e) { /* the simulation has ended */ }
  }

  if (o.saveCoverage) {
    const file = path.resolve(o.saveCoverage);
    // The simulation may have ended already (a bare-metal program that stops it): the agent saved the file then.
    for (let k = 0; !client && k < 30 && !fs.existsSync(file); k++) await new Promise((r) => setTimeout(r, 100));
    if (!client && !fs.existsSync(file)) {
      log('cannot save the coverage: the simulation has ended and left no file');
      if (result === EXIT.PASS) result = EXIT.SETUP;
    } else {
      try {
        if (client) {
          await client.request('cov.setEnabled', { enabled: false });
          await client.request('cov.save', { path: file });
        }
        const head = coverage.parse(fs.readFileSync(file)).header;
        log(`coverage: ${head.ranges} stretches of code, ${head.bytes} bytes, to ${o.saveCoverage}${client ? '' : ' (written when the simulation ended)'}`);
        // The ELF file to report against: the one given, or the platform's first symbol file.
        let elf = o.coverageElf || o.coverageProgram;
        let offset = 0n;
        const plus = elf && /^(.*)\+(0x[0-9a-fA-F]+)$/.exec(elf);
        if (plus) { elf = plus[1]; offset = BigInt(plus[2]); }
        if (!elf) {
          const sym = ((doc.debug || {}).symbols || [])[0];
          const f = sym && (typeof sym === 'string' ? sym : sym.file);
          if (f) elf = path.resolve(topDir, f.replace(/^\$\{TOP\}/, ''));
        }
        if (!elf) {
          log('coverage: no ELF file to report against (give --coverage-elf FILE, or debug.symbols in the platform); only the ranges were saved');
        } else {
          // A kernel that moved itself at boot (KASLR): the running kernel says where, while it still answers.
          const symbols = require('../lib/analysis/elfsym').readSymbols(elf);
          if (!plus && client && !o.coverageProgram) {
            offset = await require('../lib/analysis/profile').findKernelOffset(client, doc, symbols, topDir);
            if (offset) log(`coverage: the kernel runs 0x${offset.toString(16)} above the addresses of ${path.basename(elf)} (KASLR)`);
          }
          const r = await coverage.writeReport(file, elf, { offset, functions: symbols.functions });
          const t = r.result.total;
          log(`coverage: ${t.entered} of ${t.functions} functions of ${path.basename(elf)} ran, ${(t.ratio * 100).toFixed(1)}% of their code${r.lines ? `; ${r.lines.covered} of ${r.lines.total} source lines` : ''}`);
          if (r.result.branches) log(`coverage: ${r.result.branches.seen} of ${r.result.branches.outcomes} outcomes of ${r.result.branches.branches} conditional branches seen (${r.result.branches.both} went both ways, ${r.result.branches.one} one way only)`);
          log(`coverage: report ${o.saveCoverage}.md, ${o.saveCoverage}.csv${r.lines ? ` and ${o.saveCoverage}.info (LCOV)` : ' (no line table: readelf found none, or is not installed)'}`);
        }
      } catch (e) {
        log(`saving the coverage failed: ${e.message}`);
        if (result === EXIT.PASS) result = EXIT.SETUP;
      }
    }
  }

  if (o.saveTimeline) {
    const timeline = require('../lib/analysis/timeline');
    const ftraceLib = require('../lib/analysis/ftrace');
    try {
      if (!client) throw new Error('the simulation has ended; the agent held the records (end the steps before the guest powers off)');
      const info = await client.request('agent.getInfo');
      const got = await timeline.collect((m, p) => client.request(m, p), info.methods || []);
      let built = null, clock = 'virtual';
      if (o.ftrace) {
        const raw = o.saveTimeline.replace(/(\.json)?$/i, '.vpft');
        await client.request('ftrace.setEnabled', { enabled: false });
        const saved = await client.request('ftrace.save', { path: raw });
        if (saved.events) {
          const tr = ftraceLib.parse(fs.readFileSync(raw));
          clock = tr.clock;
          let functions = [], offset = 0n;
          const sym = ((doc.debug || {}).symbols || [])[0];
          const f = sym && (typeof sym === 'string' ? sym : sym.file);
          if (f) {
            const symbols = require('../lib/analysis/elfsym').readSymbols(path.resolve(topDir, f.replace(/^\$\{TOP\}/, '')));
            functions = symbols.functions;
            offset = (await require('../lib/analysis/profile').findKernelOffset(client, doc, symbols, topDir)) || ftraceLib.guessOffset(tr, functions);
          } else got.notes.push('The platform names no symbol file (debug.symbols): functions are shown by address.');
          built = ftraceLib.build(tr, { functions, offset });
        }
      }
      fs.mkdirSync(path.dirname(o.saveTimeline), { recursive: true });
      const t = timeline.write(o.saveTimeline, { built, clock, exceptions: got.exceptions, records: got.records, title: doc.name || path.basename(o.platform), notes: got.notes });
      log(`timeline: ${o.saveTimeline}: ${timeline.describe(t)}`);
      for (const n of t.notes) log(`timeline: ${n}`);
      cases.push({ name: 'save the timeline', seconds: 0 });
    } catch (e) {
      log(`--save-timeline: ${e.message}`);
      cases.push({ name: 'save the timeline', seconds: 0, failure: e.message });
      if (result === EXIT.PASS) result = EXIT.SETUP;
    }
  }

  if (o.saveMemTraffic) {
    const file = path.resolve(o.saveMemTraffic);
    if (!client) {
      log('cannot save the memory traffic: no connection to the sim agent (the simulation has ended; save before the guest powers off)');
      if (result === EXIT.PASS) result = EXIT.SETUP;
    } else {
      try {
        await client.request('memtrace.setEnabled', { enabled: false });
        const saved = await client.request('memtrace.save', { path: file });
        const trace = memtraffic.parse(fs.readFileSync(file));
        const s = memtraffic.summary(trace);
        let replay = null;
        if (trace.count) {
          replay = memtraffic.toReplay(trace, { title: path.basename(platformFile), regions: memtraffic.ramRegions(analysis) });
          fs.writeFileSync(`${file}.replay.csv`, replay.text);
        }
        fs.writeFileSync(`${file}.md`, memtraffic.markdown(s, replay, { replay: `${path.basename(file)}.replay.csv` }));
        log(`memory traffic: ${saved.records} records to ${o.saveMemTraffic}${s.lost ? ` (${s.lost} older ones dropped)` : ''}; ${s.geometry}`);
        log(`memory traffic: ${s.total.reads} line reads and ${s.total.writes} line writes in ${s.total.insns} instructions (${s.total.mpki.toFixed(2)} reads per 1000); first-level miss rate ${(s.total.l1MissRate * 100).toFixed(1)}%`);
        if (replay) log(`memory traffic: replay file ${o.saveMemTraffic}.replay.csv, ${replay.lines} accesses, ${replay.mbps.toFixed(1)} MB/s on average at 1000 million instructions a second`);
      } catch (e) {
        log(`saving the memory traffic failed: ${e.message}`);
        if (result === EXIT.PASS) result = EXIT.SETUP;
      }
    }
  }

  if (result === EXIT.PASS && o.saveCheckpoint) {
    const t0 = Date.now();
    if (!client) {
      log('cannot save a checkpoint: no connection to the sim agent');
      result = EXIT.SETUP;
    } else {
      try {
        const p = checkpoint.plan(doc, { catalog, descs: registers.loadDir(path.join(ROOT, 'registers')).descs, buses, topDir, overrides: options.overrides, agentVersion: pin.agentVersion(agent.lib + '.so') });
        for (const u of p.unsaved) log(`warning: the state of ${u.instance} (${u.type}) is not saved`);
        for (const u of p.partial) log(`note: ${u.instance}: ${u.why}`);
        const src = pin.qboxSourceOf(exe);
        const m = await checkpoint.save(client, path.resolve(o.saveCheckpoint), p, {
          name: path.basename(path.resolve(o.saveCheckpoint)), platformFile, platformText: fs.readFileSync(platformFile, 'utf8'),
          qboxCommit: src ? pin.gitHead(src.source) : undefined, agentVersion: pin.agentVersion(agent.lib + '.so'),
        }, { onPhase: (what) => log(what) });
        const secs = (Date.now() - t0) / 1000;
        log(`checkpoint saved to ${o.saveCheckpoint} at simulated ${m.time.text} in ${secs.toFixed(1)} s (${checkpoint.fmtSize(checkpoint.diskUsage(path.resolve(o.saveCheckpoint)))})`);
        cases.push({ name: `save checkpoint ${o.saveCheckpoint}`, seconds: secs });
      } catch (e) {
        log(`saving the checkpoint failed: ${e.message}`);
        cases.push({ name: `save checkpoint ${o.saveCheckpoint}`, seconds: (Date.now() - t0) / 1000, failure: e.message });
        result = EXIT.SETUP;
      }
    }
  }

  if (result === EXIT.PASS && o.exec) {
    const env = Object.assign({}, process.env, { VP_AGENT_HOST: '127.0.0.1', VP_AGENT_PORT: String(agentPort), VP_PLATFORM: platformFile });
    for (const [k, v] of Object.entries(hostPorts)) env[envName(k)] = String(v);
    const t0 = Date.now();
    log(`running: ${o.exec}`);
    // Its own process group, so that a stop reaches what the script started too
    // (sh -c 'python test.py' leaves python running when only sh is killed).
    const group = process.platform !== 'win32';
    const child = cp.spawn('sh', ['-c', o.exec], { stdio: ['ignore', 'inherit', 'inherit'], env, detached: group });
    let execDone = false;
    const signalExec = (sig) => {
      try { if (group) process.kill(-child.pid, sig); else child.kill(sig); } catch (e) { /* gone */ }
    };
    // Why the script was stopped: the run's time limit, vp-run interrupted, the
    // simulated time limit, or the simulator ended abnormally under it.
    let stopped = null;
    const code = await new Promise((resolve) => {
      let hard;
      const stop = (r) => {
        if (stopped || execDone) return;
        stopped = r;
        signalExec('SIGTERM');
        hard = setTimeout(() => signalExec('SIGKILL'), o.execKillGraceMs || EXEC_KILL_GRACE_MS); // a script that ignores SIGTERM
      };
      const watch = () => {
        if (interrupted) stop('interrupted');
        else if (simLimitHit) stop('simlimit');
        else if (exited && (exited.signal || exited.code !== 0)) stop('exited');
      };
      waiters.push(watch);
      const timer = setTimeout(() => stop('timeout'), Math.max(0, deadline - Date.now()));
      const done = (c) => {
        if (execDone) return;
        execDone = true;
        clearTimeout(timer);
        clearTimeout(hard);
        waiters = waiters.filter((w) => w !== watch);
        resolve(c);
      };
      child.on('error', (e) => { log(`cannot run ${o.exec}: ${e.message}`); done(127); });
      child.on('exit', (c, sig) => done(sig ? 128 : c));
      watch();
    });
    if (group) { try { process.kill(-child.pid, 'SIGTERM'); } catch (e) { /* nothing left behind */ } }
    const seconds = (Date.now() - t0) / 1000;
    // Even when the script says 0: a crashed simulator or the simulated time limit is a failure.
    const after = stopped || (simLimitHit ? 'simlimit' : exited && (exited.signal || exited.code !== 0) ? 'exited' : null);
    if (after) {
      const msg = after === 'timeout' ? `timed out after ${o.timeout} s running ${o.exec}` : why(after, `while running ${o.exec}`);
      log(msg);
      cases.push({ name: `exec ${o.exec}`, seconds, failure: msg });
      result = fail(after);
    } else if (code === 0) {
      cases.push({ name: `exec ${o.exec}`, seconds });
    } else {
      const msg = `${o.exec} exited with ${code}`;
      log(msg);
      cases.push({ name: `exec ${o.exec}`, seconds, failure: msg });
      result = EXIT.FAIL;
    }
  }

  // With nothing to check, the run is the simulator's own result.
  const waitForEnd = o.waitExit || (!o.steps.length && !o.exec);
  if (result === EXIT.PASS && waitForEnd) {
    const t0 = Date.now();
    const r = await waitFor(() => !!exited);
    const seconds = (Date.now() - t0) / 1000;
    if (r === 'ok' && exited.code === 0) {
      cases.push({ name: 'simulator ends', seconds });
    } else {
      const msg = r === 'ok' ? `the simulator ended with ${exited.signal || 'exit code ' + exited.code}` : why(r, 'waiting for the simulator to end');
      log(msg);
      cases.push({ name: 'simulator ends', seconds, failure: msg });
      result = r === 'ok' ? EXIT.SIM : EXIT.FAIL;
    }
  }

  if (client) client.close();
  await stopSim();
  process.removeListener('SIGINT', onSignal);
  process.removeListener('SIGTERM', onSignal);
  if (logFile !== undefined) fs.closeSync(logFile);
  if (interrupted) result = EXIT.FAIL;
  if (o.junit) fs.writeFileSync(o.junit, junitXml(doc.name || path.basename(platformFile, launch.SUFFIX), cases, consoleText.slice(-65536)));
  log(`${result === EXIT.PASS ? 'passed' : 'FAILED'} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return result;
}

if (require.main === module) {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    process.stderr.write(`vp-run: ${e.message}\n\n${USAGE}\n`);
    process.exit(EXIT.SETUP);
  }
  if (o.help) {
    process.stdout.write(USAGE + '\n');
    process.exit(0);
  }
  const log = (s) => process.stderr.write(`vp-run: ${s}\n`);
  const main = o.perfHistory ? perfHistoryCmd(o, log) : o.comparePlatforms ? comparePlatformsCmd(o, log) : o.perfStudy ? perfStudyCmd(o, log) : o.fromTable ? fromTableCmd(o, log) : o.toTable ? toTableCmd(o, log) : o.architecture ? architectureCmd(o, log) : o.busTrace ? busTraceCmd(o, log) : o.perfCompare ? perfCompareCmd(o, log) : o.perfReport ? perfReportCmd(o, log) : o.perfFind ? perfFindCmd(o, log) : o.perfCalibrate ? perfCalibrateCmd(o, log) : o.perfSensitivity ? perfSensitivityCmd(o, log) : o.perfUncertainty ? perfUncertaintyCmd(o, log) : o.perfMinimize.length ? perfMinimizeCmd(o, log) : o.withTraffic ? perfWithTrafficCmd(o, log) : o.importKit ? importKitCmd(o, log) : o.exportKit ? exportKitCmd(o, log) : o.perfSweep ? perfSweepCmd(o, log) : o.perf ? perfCmd(o, log) : run(o);
  main.then((code) => process.exit(code), (e) => {
    process.stderr.write(`vp-run: ${e.stack || e.message}\n`);
    process.exit(EXIT.SETUP);
  });
}

/** --perf-find: the limit of one parameter. */
async function perfFindCmd(o, log) {
  const perf = require('../lib/analysis/perf');
  const perfcompare = require('../lib/analysis/perfcompare');
  const platformFile = path.resolve(o.platform);
  const set = perfSetup(o, platformFile, log);
  if (typeof set === 'number') return set;
  const spec = o.perfFind;
  const problems = perf.checkSweep({ platform: path.basename(platformFile), sweep: [{ param: spec.param, values: [spec.low, spec.high] }] }, set.doc);
  if (problems.length) { for (const p of problems) log(p); return EXIT.SETUP; }
  const name = path.basename(platformFile, launch.SUFFIX);
  const outDir = path.resolve(o.out || path.join(path.dirname(platformFile), 'perf-results', `${name}-limit-${perfcompare.slug(spec.param)}`));
  const sig = { aborted: false, onAbort: null };
  const live = new Set();
  const onSignal = () => { sig.aborted = true; for (const s of live) if (s.onAbort) s.onAbort(); };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  let current;
  try { current = core.modulesOf(set.doc)[perf.splitParam(spec.param).instance].params[perf.splitParam(spec.param).param]; } catch (e) { current = undefined; }
  const r = await perflimit.find({
    spec, checks: o.checks, jobs: o.jobs || Math.min(3, perf.defaultJobs()), current, signal: sig,
    run: (value, index) => {
      const s = { onAbort: null };
      live.add(s);
      return perf.runExperiment({
        doc: set.doc, platformFile, exe: set.exe, cwd: set.qbox, outFile: path.join(outDir, `run-${value}.json`), generateOptions: set.generateOptions,
        overrides: perflimit.overridesFor(spec.param, value), timeoutMs: o.timeout * 1000, signal: s, tag: `limit${index}`, onOutput: undefined,
      }).finally(() => live.delete(s));
    },
    onRun: (row) => log(`${spec.param}=${row.value}: ${row.ok ? 'holds' : row.why} (${row.seconds.toFixed(1)} s)`),
  });
  const files = perfcompare.write(path.join(outDir, 'limit'), perflimit.markdown(r, { name: path.basename(platformFile), checks: o.checks }), `Limit of ${spec.param}`);
  log(r.text);
  log(`report: ${files.md}`);
  if (!o.quiet) process.stdout.write(`${r.outcome === 'limit' || r.outcome === 'all' ? r.passAt : ''}\n`);
  return r.outcome === 'limit' || r.outcome === 'all' ? EXIT.PASS : r.outcome === 'none' ? EXIT.FAIL : EXIT.SIM;
}

/** --perf-compare: two statistics files. */
async function perfCompareCmd(o, log) {
  const perfcompare = require('../lib/analysis/perfcompare');
  let a;
  let b;
  try {
    a = perfcompare.load(path.resolve(o.perfCompare[0]));
    b = perfcompare.load(path.resolve(o.perfCompare[1]));
  } catch (e) {
    log(`cannot read the statistics: ${e.message}`);
    return EXIT.SETUP;
  }
  if (a.name === b.name) { a.name = `${a.name} (before)`; b.name = `${b.name} (after)`; }
  const cmp = perfcompare.compare(a.stats, b.stats, { nameA: a.name, nameB: b.name });
  const stem = o.out ? path.resolve(o.out).replace(/\.(md|html)$/, '') : path.join(path.dirname(b.file), `${perfcompare.slug(a.name)}-vs-${perfcompare.slug(b.name)}.compare`);
  const files = perfcompare.write(stem, perfcompare.compareMarkdown(cmp, { files: [path.basename(a.file), path.basename(b.file)] }), `${a.name} and ${b.name}`);
  if (!cmp.highlights.length) log('nothing changed by more than 2%');
  for (const h of cmp.highlights.slice(0, 12)) log(h);
  log(`comparison: ${files.md} and ${path.basename(files.html)}`);
  return cmp.regressions.length ? EXIT.FAIL : EXIT.PASS;
}

/** --perf-report: a run or a sweep as a report. */
async function perfReportCmd(o, log) {
  const perf = require('../lib/analysis/perf');
  const perfcompare = require('../lib/analysis/perfcompare');
  const file = path.resolve(o.perfReport);
  let files;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && j.format === 'vp-perf-sweep') {
      const name = path.basename(path.dirname(file));
      const stem = o.out ? path.resolve(o.out).replace(/\.(md|html)$/, '') : path.join(path.dirname(file), 'report');
      const c = require('../lib/analysis/perfsvg').withCharts('sweep', perfcompare.sweepMarkdown(j, { name }), j, path.basename(stem));
      files = perfcompare.write(stem, c.md, name, c.images);
    } else {
      const one = perfcompare.load(file);
      const stem = o.out ? path.resolve(o.out).replace(/\.(md|html)$/, '') : file.replace(/\.perf\.json$|\.json$/, '') + '.report';
      const stats = perf.parseStats(JSON.stringify(j));
      const c = require('../lib/analysis/perfsvg').withCharts('run', perfcompare.runMarkdown(stats, { name: one.name, created: fs.statSync(file).mtime.toISOString().replace(/\..*/, 'Z') }), stats, path.basename(stem));
      files = perfcompare.write(stem, c.md, one.name, c.images);
    }
  } catch (e) {
    log(`${o.perfReport}: ${e.message}`);
    return EXIT.SETUP;
  }
  log(`report: ${files.md} and ${path.basename(files.html)}`);
  return EXIT.PASS;
}

/** --from-table: a performance platform from a table. */
async function fromTableCmd(o, log) {
  const perftable = require('../lib/generate/perftable');
  const file = path.resolve(o.fromTable);
  const out = o.out ? path.resolve(o.out) : file.replace(/(\.table)?\.[A-Za-z0-9]+$/, '') + launch.SUFFIX;
  const name = path.basename(out, launch.SUFFIX);
  let made;
  try {
    made = perftable.fromTable(fs.readFileSync(file, 'utf8'), { name, source: path.basename(file) });
  } catch (e) {
    for (const l of String(e.message).split('\n')) log(`${path.basename(file)}: ${l}`);
    return EXIT.SETUP;
  }
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(made.doc, null, 2) + '\n');
  for (const n of made.notes) log(`note: ${n}`);
  let catalog;
  try { catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'qbox-catalog.json'), 'utf8')); } catch (e) { catalog = undefined; }
  const problems = core.analyze(made.doc, { catalog }).problems;
  for (const p of problems) log(`${p.severity}: ${where(p)}`);
  log(`platform: ${out} (${Object.keys(made.doc.modules).length - 1} modules)`);
  return problems.some((p) => p.severity === 'error') ? EXIT.FAIL : EXIT.PASS;
}

/** --to-table: the performance models of a platform as a table. */
async function toTableCmd(o, log) {
  const perftable = require('../lib/generate/perftable');
  const file = path.resolve(o.platform);
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { log(`cannot read ${o.platform}: ${e.message}`); return EXIT.SETUP; }
  const t = perftable.toTable(doc, core.modulesOf);
  if (!t.rows) { log(`${path.basename(file)} has no performance models (traffic_gen, at_bus, dram_ctrl) to write as a table`); return EXIT.SETUP; }
  const out = o.out ? path.resolve(o.out) : file.replace(/\.platform\.json$/, '') + '.table.csv';
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, t.text);
  if (t.left.length) log(`not in the table (other kinds of modules): ${t.left.join(', ')}`);
  log(`table: ${out} (${t.rows} rows)`);
  return EXIT.PASS;
}

/** --architecture: the platform as a document. */
async function architectureCmd(o, log) {
  const archdoc = require('../lib/generate/archdoc');
  const perfoverlay = require('../lib/analysis/perfoverlay');
  const file = path.resolve(o.platform);
  let doc;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { log(`cannot read ${o.platform}: ${e.message}`); return EXIT.SETUP; }
  let catalog;
  try { catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'qbox-catalog.json'), 'utf8')); } catch (e) { catalog = undefined; }
  const stem = o.out ? path.resolve(o.out).replace(/\.(md|html|svg)$/, '') : file.replace(/\.platform\.json$/, '') + '.architecture';
  const last = perfoverlay.latest(file);
  try {
    const built = archdoc.build(doc, core.analyze(doc, { catalog }), {
      name: path.basename(file), svgFile: `${path.basename(stem)}.svg`, title: path.basename(file).replace(/\.platform\.json$/, ''), stats: last ? last.stats : undefined,
      statsNote: last ? `Run of ${last.created.toISOString().replace(/\..*/, 'Z')}${last.stale ? '; the platform was saved after it, so the figures may be of an earlier state.' : '.'}` : undefined,
    });
    fs.mkdirSync(path.dirname(stem), { recursive: true });
    fs.writeFileSync(`${stem}.md`, built.md);
    fs.writeFileSync(`${stem}.svg`, built.svg);
    fs.writeFileSync(`${stem}.html`, built.html);
  } catch (e) {
    log(`${o.platform}: ${e.message}`);
    return EXIT.SETUP;
  }
  log(`architecture: ${stem}.md, .html and .svg${last ? ' (with the last performance run)' : ''}`);
  return EXIT.PASS;
}

/** --bus-trace: resolves the exit code. */
async function busTraceCmd(o, log) {
  const file = path.resolve(o.busTrace);
  let trace; let waveform;
  try {
    const read = vcdaxi.traceText(file, { clock: o.clock, dataBytes: o.dataBytes });
    waveform = read.waveform;
    if (waveform) log(`waveform: ${vcdaxi.describe(waveform)}`);
    trace = axitrace.parse(read.text, waveform ? {} : { columns: o.columns || {}, timeUnit: o.timeUnit, clockMhz: o.clockMhz, dataBytes: o.dataBytes, addressRadix: o.addressRadix });
  } catch (e) {
    log(`${o.busTrace}: ${e.message}${e.missing ? '; say which with --columns' : e.needs === 'dataBytes' ? ' (--data-bytes)' : /clock in MHz/.test(e.message) ? ' (--clock-mhz)' : ''}`);
    return EXIT.SETUP;
  }
  const dir = o.out ? path.resolve(o.out) : path.dirname(file);
  const stem = path.join(dir, path.basename(file).replace(/\.[A-Za-z0-9]+$/, ''));
  const written = [];
  try {
    fs.mkdirSync(dir, { recursive: true });
    const all = axitrace.replays(trace, Object.assign({ title: path.basename(file) }, axitrace.parseWhere(o.move)));
    log(`${trace.count} transactions: ${axitrace.describe(trace)}`);
    for (const n of trace.notes) log(`note: ${n}`);
    for (const r of all) {
      const f = `${stem}.${r.label}.replay.csv`;
      fs.writeFileSync(f, r.replay.text);
      written.push({ name: r.name, file: path.basename(f) });
      log(`${r.name}: ${r.replay.lines} accesses (${r.replay.reads} reads, ${r.replay.writes} writes), ${r.replay.mbps.toFixed(1)} MB/s -> ${f}`);
    }
    let md = axitrace.markdown(trace, written, { name: path.basename(file) });
    if (waveform) {
      fs.writeFileSync(`${stem}.transactions.csv`, waveform.csv);
      log(`transactions -> ${stem}.transactions.csv`);
      for (const n of waveform.notes) log(`note: ${n}`);
      md += '\n' + vcdaxi.markdown(waveform, { table: `${path.basename(stem)}.transactions.csv` });
    }
    fs.writeFileSync(`${stem}.bus-trace.md`, md);
    log(`summary -> ${stem}.bus-trace.md`);
  } catch (e) {
    log(`${o.busTrace}: ${e.message}`);
    return EXIT.SETUP;
  }
  return EXIT.PASS;
}

module.exports = { perfHistoryCmd, comparePlatformsCmd, perfStudyCmd, perfWithTrafficCmd, fromTableCmd, toTableCmd, architectureCmd, perfMinimizeCmd, perfUncertaintyCmd, perfCalibrateCmd, perfSensitivityCmd, busTraceCmd, perfFindCmd, perfCompareCmd, perfReportCmd, parseArgs, reachedSimLimit, junitXml, agentLibrary, envName, run, exportKitCmd, importKitCmd, perfCmd, perfSweepCmd, EXIT, UsageError, USAGE };
