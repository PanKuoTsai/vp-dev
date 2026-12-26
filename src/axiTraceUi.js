'use strict';
// Bus Trace → Replay Files: a trace of an AXI (or similar) bus as text becomes
// one traffic_gen replay file for each master, with a summary.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const shared = require('./shared');
const common = require('./common');
const axitrace = require('../lib/analysis/axitrace');
const vcdaxi = require('../lib/analysis/vcdaxi');

const KEY = 'vpStudio.axiTrace';
const ROLE_LABEL = {
  time: 'the time', dir: 'read or write', address: 'the address', bytes: 'the length in bytes',
  len: 'the beats (AXI len)', size: 'the beat size (AXI size)', id: 'the transaction id', master: 'the master\'s name',
};

/** Ask which column holds a role; undefined when cancelled, false for "none". */
async function askColumn(role, header, width, optional) {
  /** @type {any[]} */
  const items = (header || Array.from({ length: width }, (_, k) => `column ${k + 1}`)).map((label, k) => ({ label, value: k + 1 }));
  if (optional) items.unshift({ label: '(none)', value: false });
  /** @type {any} */
  const p = await vscode.window.showQuickPick(items, { title: `Bus trace: which column is ${ROLE_LABEL[role]}?`, placeHolder: role });
  return p ? p.value : undefined;
}

/** Parse, asking for whatever cannot be told; undefined when cancelled. */
async function parseAsking(text, opts) {
  for (let tries = 0; tries < 12; tries++) {
    try {
      return axitrace.parse(text, opts);
    } catch (e) {
      if (e.missing) {
        for (const role of e.missing) {
          const c = await askColumn(role, e.header, e.width);
          if (c === undefined) return undefined;
          opts.columns[role] = c;
        }
      } else if (e.needs === 'dataBytes') {
        const v = await vscode.window.showInputBox({ title: 'Bus trace: bytes of a beat', prompt: 'The trace has the number of beats and no size. Bytes a beat (the data width in bytes), for example 16', validateInput: (x) => (Number.isInteger(Number(x)) && Number(x) > 0 ? null : 'A whole number above 0') });
        if (v === undefined) return undefined;
        opts.dataBytes = Number(v);
      } else if (/clock in MHz/.test(e.message)) {
        const v = await vscode.window.showInputBox({ title: 'Bus trace: the clock', prompt: 'The time is in clock cycles. The clock in MHz, for example 250', validateInput: (x) => (Number(x) > 0 ? null : 'A number above 0') });
        if (v === undefined) return undefined;
        opts.clockMhz = Number(v);
      } else throw e;
    }
  }
  throw new Error('could not settle how to read the trace');
}

async function cmdConvert(arg) {
  let file = arg && arg.fsPath;
  if (!file) {
    const picked = await vscode.window.showOpenDialog({ canSelectMany: false, title: 'Bus trace to convert (one transaction a row, or a VCD waveform of AXI pins)', filters: { 'Traces and waveforms': ['csv', 'tsv', 'txt', 'log', 'trace', 'vcd'], 'All files': ['*'] } });
    if (!picked || !picked.length) return;
    file = picked[0].fsPath;
  }
  const state = shared.extContext.globalState;
  const last = state.get(KEY) || {};
  let text; let waveform;
  try {
    for (let dataBytes; ;) {
      try { ({ text, waveform } = vcdaxi.traceText(file, { dataBytes })); break; } catch (e) {
        if (e.needs !== 'dataBytes' || dataBytes) throw e;
        const v = await vscode.window.showInputBox({ title: 'Waveform: bytes of a beat', prompt: `${e.message}. Bytes a beat (the data width in bytes), for example 16`, validateInput: (x) => (Number.isInteger(Number(x)) && Number(x) > 0 ? null : 'A whole number above 0') });
        if (v === undefined) return;
        dataBytes = Number(v);
      }
    }
  } catch (e) { vscode.window.showErrorMessage(`Bus trace: ${e.message}`); return; }
  // What was said for a file with the same header is offered again.
  let head;
  try { head = (axitrace.rowsOf(text).header || []).join(','); } catch (e) { vscode.window.showErrorMessage(`Bus trace: ${e.message}`); return; }
  const opts = last.head === head && last.opts ? JSON.parse(JSON.stringify(last.opts)) : {};
  opts.columns = opts.columns || {};
  let trace;
  try {
    for (;;) {
      trace = await parseAsking(text, opts);
      if (!trace) return;
      const gs = axitrace.groups(trace);
      const span = Math.max(...gs.map((g) => g.untilNs)) - Math.min(...gs.map((g) => g.fromNs));
      const total = gs.reduce((s, g) => s + g.bytes, 0);
      const pick = await vscode.window.showQuickPick([
        { label: '$(check) Convert', description: `${trace.count.toLocaleString('en-US')} transactions of ${gs.length} ${trace.by || 'master'}${gs.length === 1 ? '' : 's'}, ${(span / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} µs, ${(span > 0 ? total / (span / 1e9) / 1e6 : 0).toFixed(0)} MB/s in all`, detail: axitrace.describe(trace) + (trace.notes.length ? ` — ${trace.notes.join('; ')}` : ''), id: 'go' },
        { label: '$(watch) Time unit…', description: `now ${trace.timeUnit}`, id: 'unit' },
        { label: '$(symbol-number) Addresses are…', description: `now ${trace.addressRadix === 'hex' ? 'hexadecimal' : 'decimal'}`, id: 'radix' },
        { label: '$(split-horizontal) Split by…', description: trace.by ? `now by ${trace.by} (${trace.columns[trace.by]})` : 'now one master', id: 'split' },
        { label: '$(list-selection) Choose the columns again…', id: 'columns' },
      ], { title: `Bus trace: ${path.basename(file)}`, placeHolder: 'Check how the trace was read' });
      if (!pick) return;
      if (pick.id === 'go') break;
      if (pick.id === 'unit') {
        const u = await vscode.window.showQuickPick(axitrace.TIME_UNITS, { title: 'Bus trace: the unit of the time column' });
        if (u) opts.timeUnit = u;
      } else if (pick.id === 'radix') {
        const r = await vscode.window.showQuickPick([{ label: 'hexadecimal', value: 'hex' }, { label: 'decimal', value: 'dec' }], { title: 'Bus trace: addresses without 0x are…' });
        if (r) opts.addressRadix = r.value;
      } else if (pick.id === 'split') {
        const how = await vscode.window.showQuickPick([{ label: 'by the master\'s name', role: 'master' }, { label: 'by the transaction id', role: 'id' }, { label: 'not at all: one master', role: null }], { title: 'Bus trace: one replay file for each…' });
        if (how) {
          opts.columns.master = false; opts.columns.id = false;
          if (how.role) {
            const c = await askColumn(how.role, trace.header, 0);
            if (c) opts.columns[how.role] = c;
          }
        }
      } else if (pick.id === 'columns') {
        opts.columns = {};
        for (const role of ['time', 'dir', 'address']) {
          const c = await askColumn(role, trace.header, 0);
          if (c === undefined) return;
          opts.columns[role] = c;
        }
        const b = await askColumn('bytes', trace.header, 0, true);
        if (b === undefined) return;
        if (b) opts.columns.bytes = b;
        else {
          for (const role of ['len', 'size']) {
            const c = await askColumn(role, trace.header, 0, role === 'size');
            if (c === undefined) return;
            if (c) opts.columns[role] = c;
          }
        }
      }
    }
  } catch (e) {
    vscode.window.showErrorMessage(`Bus trace: ${e.message}`);
    return;
  }
  const where = await vscode.window.showInputBox({
    title: 'Bus trace → replay files: where the addresses go',
    prompt: 'Leave empty to keep the trace\'s addresses. Or: the address in the performance platform that the lowest traced address becomes, then (optional) the size to wrap at, then (optional) the trace address to count from. For example 0x0,0x40000000',
    value: last.where || '',
    validateInput: (v) => { try { axitrace.parseWhere(v); return null; } catch (e) { return e.message; } },
  });
  if (where === undefined) return;
  await state.update(KEY, { head, opts, where });
  const stem = file.replace(/\.[A-Za-z0-9]+$/, '');
  const written = [];
  const mdFile = `${stem}.bus-trace.md`;
  try {
    const all = axitrace.replays(trace, Object.assign({ title: path.basename(file) }, axitrace.parseWhere(where)));
    for (const r of all) {
      const f = `${stem}.${r.label}.replay.csv`;
      fs.writeFileSync(f, r.replay.text);
      written.push({ name: r.name, file: path.basename(f), path: f });
    }
    let md = axitrace.markdown(trace, written, { name: path.basename(file) });
    if (waveform) {
      fs.writeFileSync(`${stem}.transactions.csv`, waveform.csv);
      md += '\n' + vcdaxi.markdown(waveform, { table: `${path.basename(stem)}.transactions.csv` });
    }
    fs.writeFileSync(mdFile, md);
  } catch (e) {
    vscode.window.showErrorMessage(`Bus trace: ${e.message}`);
    return;
  }
  common.showMarkdown(mdFile);
  const act = await vscode.window.showInformationMessage(
    `Bus trace: ${written.length} replay file${written.length === 1 ? '' : 's'} written next to ${path.basename(file)}. Give each to a traffic_gen of a performance platform as its "replay".`, 'Reveal the Files');
  if (act && written.length) vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(written[0].path));
}

exports.cmdConvert = cmdConvert;
