'use strict';
// Export Unified Timeline: the function trace, the exceptions and interrupts, the bus accesses and the signal
// changes the sim agent holds, as one file for ui.perfetto.dev (lib/analysis/timeline.js).
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const os = require('os');
const timeline = require('../lib/analysis/timeline');
const ftrace = require('../lib/analysis/ftrace');
const shared = require('./shared');
const common = require('./common');
const profileUi = require('./profileUi');

async function cmdExportTimeline() {
  if (!shared.agent) { vscode.window.showWarningMessage('No simulation is connected: start one with probes, exceptions or a function trace (Start Simulation with Options…) and export while it runs or is paused.'); return; }
  const methods = shared.agentMethods || [];
  const uri = shared.runningPlatform;
  const dir = uri ? path.join(path.dirname(uri.fsPath), 'traces') : path.join(os.tmpdir(), 'vp-studio-traces');
  const d = new Date();
  const two = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
  const name = uri ? path.basename(uri.fsPath, common.SUFFIX) : 'simulation';
  const file = path.join(dir, `${name}-${stamp}.timeline.json`);
  let result;
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Unified timeline' }, async (progress) => {
    progress.report({ message: 'reading the trace records and the exceptions' });
    const got = await timeline.collect((m, p) => shared.agent.request(m, p, { timeoutMs: 20000 }), methods);
    let built = null, clock = 'virtual';
    if (methods.includes('ftrace.getStatus')) {
      const st = await shared.agent.request('ftrace.getStatus', {});
      if (st.active && st.cpus && st.cpus.length) {
        progress.report({ message: 'reading the function trace' });
        fs.mkdirSync(dir, { recursive: true });
        const raw = path.join(dir, `${name}-${stamp}.vpft`);
        await common.saveFromAgent(raw, (p) => shared.agent.request('ftrace.save', { path: p }, { timeoutMs: 120000 }));
        const tr = ftrace.parse(fs.readFileSync(raw));
        clock = tr.clock;
        let functions = [], offset = 0n;
        try {
          const sym = profileUi.loadProfileSymbols();
          if (sym && sym.symbols) { functions = sym.symbols.functions; offset = (await profileUi.findKernelOffset(sym.symbols)) || ftrace.guessOffset(tr, functions); }
        } catch (e) { got.notes.push(`No function names: ${e.message}`); }
        if (!functions.length) got.notes.push('The platform names no symbol file (debug.symbols): functions are shown by address.');
        progress.report({ message: 'matching calls and returns' });
        await new Promise((r) => setImmediate(r));
        built = ftrace.build(tr, { functions, offset });
      }
    }
    progress.report({ message: 'writing' });
    fs.mkdirSync(dir, { recursive: true });
    result = timeline.write(file, { built, clock, exceptions: got.exceptions, records: got.records, title: name, notes: got.notes });
  });
  const out = common.outputChannel();
  out.appendLine(`Unified timeline ${file}: ${timeline.describe(result)}`);
  for (const n of result.notes) out.appendLine(`  note: ${n}`);
  const act = await vscode.window.showInformationMessage(`Timeline written: ${path.basename(file)} (${timeline.describe(result)}).${result.notes.length ? ` ${result.notes.length} note${result.notes.length === 1 ? '' : 's'} in the VP Studio output.` : ''} Open it in Perfetto UI (Open trace file).`, 'Open Perfetto UI', 'Reveal the File');
  if (act === 'Open Perfetto UI') vscode.env.openExternal(vscode.Uri.parse('https://ui.perfetto.dev'));
  else if (act === 'Reveal the File') vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
}

exports.cmdExportTimeline = cmdExportTimeline;
