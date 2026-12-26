'use strict';
// A platform as a document to pass on: its block diagram as a picture that
// needs nothing else (SVG), what every master, bus and memory is set to, the
// address map, and the figures of the last performance run when there is one.
// Markdown, and the same as one page of HTML. For discussing an architecture
// with someone who has no VP Studio. No VS Code dependency.

const path = require('path');
const view = require('../webview/view');
const dataflow = require('../platform/dataflow');
const perfcompare = require('../analysis/perfcompare');

// The diagram's own style: the platform view takes its colours from the editor's theme; a file on its own cannot.
const ROLE_COLOR = { compute: '#7a5cc8', memory: '#c98500', irq: '#c2507a', periph: '#1b8f6a', pcie: '#2a8a9a', boot: '#8a6d3b', bus: '#2a78d6', subsystem: '#5a6470', infra: '#7a838d' };
const SVG_STYLE = [
  'svg{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#fff}',
  'text{fill:#1b1f24;font-size:12px}',
  '.node rect.box{fill:#fff;stroke:#b3bac3;stroke-width:1}',
  '.node.bus rect.box{fill:#e7f0fb;stroke:#7fa9dc}',
  '.node.bus text.name{fill:#1f5fae}',
  'text.name{font-weight:600;font-family:ui-monospace,Consolas,monospace;font-size:12.5px}text.name.small{font-size:11.5px}',
  'text.type{fill:#5a6470;font-size:11px}text.facts{fill:#5a6470;font-size:11px;font-family:ui-monospace,Consolas,monospace}',
  'text.bus-info{fill:#1f5fae;font-size:11.5px;font-family:ui-monospace,Consolas,monospace}',
  'text.caption{fill:#5a6470;font-size:10.5px;letter-spacing:.06em}',
  '.wire{fill:none;stroke:#8a94a0;stroke-width:1.5}.wire.bus-wire{stroke:#7fa9dc}.wire.hover-only{stroke-width:1.2}',
  '.hit{fill:none;stroke:none}',
  '.sig path{fill:none;stroke:#8a94a0;stroke-width:1.2;stroke-dasharray:4 3}.sig text{fill:#5a6470;font-size:10px}',
  'rect.core{fill:#d9cff2;stroke:#7a5cc8}',
  'marker path{fill:#8a94a0}',
  ...Object.entries(ROLE_COLOR).map(([r, c]) => `.role-${r} rect.swatch{fill:${c}}.role-${r} .wire.spine{stroke:${c}}`),
  '.node.subsystem rect.box{stroke-dasharray:5 3}',
].join('');

/** The block diagram as an SVG file's text. */
function diagramSvg(analysis) {
  const svg = view.diagram(analysis);
  // Its own size (the view stretches it to the pane), its own style.
  const box = /viewBox="0 0 (\d+) (\d+)"/.exec(svg);
  return svg.replace(/^<svg /, '<svg xmlns="http://www.w3.org/2000/svg" ').replace(/ style="[^"]*"/, '')
    .replace(/ width="100%"/, box ? ` width="${box[1]}" height="${box[2]}"` : '').replace(/(<svg [^>]*>)/, `$1<style>${SVG_STYLE}</style>`);
}

const cell = (v) => String(v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : v).replace(/\|/g, '/').replace(/\n/g, ' ');
const code = (v) => `\`${cell(v)}\``;
const addr = (n) => view.fmtAddr(n);
const sizeText = (n) => {
  const b = BigInt(n);
  const units = [{ u: 'GiB', s: 30n }, { u: 'MiB', s: 20n }, { u: 'KiB', s: 10n }];
  for (const { u, s } of units) if (b >= (1n << s) && b % (1n << s) === 0n) return `${b >> s} ${u}`;
  return `${b} bytes`;
};

/**
 * The document. doc: the platform; analysis: core.analyze's; opts: name (the platform file's), svgFile (the
 * picture's file name, next to the document), stats (perf.parseStats of the last run, optional), statsNote
 * (when it was made, and whether the platform changed since).
 */
function markdown(doc, analysis, opts = {}) {
  const out = [`# ${opts.name ? opts.name.replace(/\.platform\.json$/, '') : 'Platform'}`, ''];
  if (doc.description) out.push(String(doc.description), '');
  if (opts.svgFile) out.push(`![Block diagram](${opts.svgFile})`, '');
  const inst = analysis.instances.filter((i) => !i.isContainer);
  const by = (type) => inst.filter((i) => (Array.isArray(type) ? type.includes(i.type) : i.type === type));
  const P = (i, k) => (i.params || {})[k];
  const seen = new Set();
  const once = (list) => list.filter((i) => (seen.has(i.base) ? false : (seen.add(i.base), true)));

  const gens = once(by('traffic_gen'));
  if (gens.length) {
    out.push('## Masters', '', '| Master | Traffic | Addresses | Access | Rate MB/s | Needs MB/s | In flight | Goes to |', '|---|---|---|---:|---:|---:|---:|---|');
    for (const g of gens) {
      const range = dataflow.initiatorRange(analysis, g.base);
      const reach = dataflow.reachFrom(analysis, g.base);
      const to = reach.map((r) => [...(r.via || []), r.bus].join(' → ')).join(', ');
      const traffic = P(g, 'replay') ? `replays ${path.basename(String(P(g, 'replay')))}` : P(g, 'job_bytes') ? `jobs of ${cell(P(g, 'job_bytes'))} bytes${P(g, 'after') ? ` after ${cell(P(g, 'after'))}` : P(g, 'job_period_ns') ? ` every ${cell(P(g, 'job_period_ns'))} ns` : ''}`
        : `${cell(P(g, 'pattern') || 'sequential')}${P(g, 'read_ratio') !== undefined ? `, ${Math.round(Number(P(g, 'read_ratio')) * 100)}% reads` : ''}${P(g, 'on_ns') ? `, in bursts (${cell(P(g, 'on_ns'))} ns on, ${cell(P(g, 'off_ns') || 0)} off)` : ''}`;
      const needs = P(g, 'min_required_mbps') !== undefined ? P(g, 'min_required_mbps') : P(g, 'rate_mbps');
      out.push(`| ${code(g.base)} | ${traffic} | ${range ? `${addr(range.start)} – ${addr(range.end)}` : ''} | ${cell(P(g, 'burst_bytes') || 64)} B | ${cell(P(g, 'rate_mbps') === undefined ? 'as fast as it can' : P(g, 'rate_mbps'))} | ${cell(needs === undefined || needs === 0 ? '–' : needs)} | ${cell(P(g, 'max_outstanding') || '')} | ${to} |`);
    }
    const notes = gens.filter((g) => g.description).map((g) => `- ${code(g.base)}: ${cell(g.description)}`);
    if (notes.length) out.push('', ...notes);
    out.push('');
  }
  const buses = once(inst.filter((i) => analysis.buses.includes(i.name)));
  if (buses.length) {
    out.push('## Buses', '', '| Bus | Kind | Clock MHz | Bytes a cycle | Latency cycles | Arbitration | Masters and what feeds it | Targets |', '|---|---|---:|---:|---:|---|---|---|');
    for (const b of buses) {
      const kind = b.type === 'at_bus' ? `${cell(P(b, 'topology') || 'shared')}${P(b, 'channels') === 'axi' ? ', AXI lanes' : ''}${P(b, 'ordering') === 'id' ? ', in order by id' : ''}` : b.type;
      const ini = dataflow.busInitiators(analysis, b.name).filter((x) => !(x.via && x.via.length)).map((x) => x.base);
      const fed = [...new Set(analysis.memoryMap.filter((m) => m.instance === b.name && analysis.buses.includes(m.bus)).map((m) => m.bus))];
      const targets = [...new Set(analysis.memoryMap.filter((m) => m.bus === b.name).map((m) => m.instance))];
      out.push(`| ${code(b.base)} | ${kind} | ${cell(P(b, 'clock_mhz'))} | ${cell(P(b, 'data_bytes'))} | ${cell(P(b, 'latency_cycles'))} | ${cell(P(b, 'arbitration'))} | ${[...fed.map((f) => `from ${f}`), ...ini].join(', ')} | ${targets.join(', ')} |`);
    }
    for (const b of buses) {
      if (P(b, 'masters')) out.push('', `QoS on ${code(b.base)}: ${code(P(b, 'masters'))}`);
      if (P(b, 'interleave')) out.push('', `${code(b.base)} gives ${cell(P(b, 'interleave'))} one range in turn, ${cell(P(b, 'interleave_bytes') || 4096)} bytes each.`);
    }
    out.push('');
  }
  const passes = once(by(['at_cache', 'at_smmu']));
  if (passes.length) {
    out.push('## Caches and address translations', '', '| Module | Kind | Set to | In front of it |', '|---|---|---|---|');
    for (const c of passes) {
      const set = Object.entries(c.params || {}).map(([k, v]) => `${k} ${cell(v)}`).join(', ');
      out.push(`| ${code(c.base)} | ${c.type === 'at_smmu' ? 'address translation' : 'cache'} | ${set} | ${dataflow.behind(analysis, c.name).map((x) => x.base).join(', ')} |`);
    }
    out.push('');
  }
  const mems = once(inst.filter((i) => /dram|memory/i.test(i.type) && analysis.memoryMap.some((m) => m.instance === i.name)));
  if (mems.length) {
    out.push('## Memories', '', '| Memory | Model | Addresses | Size | Set to |', '|---|---|---|---:|---|');
    for (const m of mems) {
      const r = analysis.memoryMap.find((x) => x.instance === m.name);
      const set = Object.entries(m.params || {}).filter(([k]) => !/^(target_socket|address|size)$/.test(k)).map(([k, v]) => `${k} ${cell(typeof v === 'string' ? path.basename(v) : v)}`).join(', ');
      out.push(`| ${code(m.base)} | ${m.type} | ${addr(r.start)} – ${addr(r.start + r.size - 1n)} | ${sizeText(r.size)} | ${set} |`);
    }
    out.push('');
  }
  // Everything else, by type: a platform that runs software has many more modules than a performance model.
  const rest = inst.filter((i) => !seen.has(i.base) && i.type !== 'perf_stats');
  if (rest.length) {
    const groups = new Map();
    for (const i of rest) { const k = `${i.base}\u0000${i.type}`; groups.set(k, (groups.get(k) || 0) + 1); }
    out.push('## Other modules', '', '| Module | Type | Count |', '|---|---|---:|');
    for (const [k, n] of groups) { const [base, type] = k.split('\u0000'); out.push(`| ${code(base)} | ${type} | ${n} |`); }
    out.push('');
  }
  if (analysis.memoryMap.length) {
    const shared = dataflow.shares(analysis);
    out.push('## Address map', '', '| Start | End | Size | Target | On bus | |', '|---|---|---:|---|---|---|');
    for (const m of analysis.memoryMap.slice().sort((a, b) => (a.bus === b.bus ? (a.start < b.start ? -1 : a.start > b.start ? 1 : 0) : a.bus.localeCompare(b.bus, undefined, { numeric: true })))) {
      const sh = shared.get(`${m.instance}.${m.port}`);
      out.push(`| ${addr(m.start)} | ${addr(m.start + m.size - 1n)} | ${sizeText(m.size)} | ${code(`${m.instance}.${m.port}`)} | ${m.bus} | ${[m.priority > 0 ? 'background' : '', m.relative === false ? 'addresses passed on unchanged' : '', sh ? `in turn with ${sh.members.filter((_, k) => k !== sh.index).join(', ')}` : ''].filter(Boolean).join('; ')} |`);
    }
    out.push('');
  }
  const problems = analysis.problems.filter((p) => p.severity === 'error' || p.severity === 'warning');
  if (problems.length) {
    out.push('## Open problems', '');
    for (const p of problems) out.push(`- ${p.severity}: ${cell(p.message)}`);
    out.push('');
  }
  if (opts.stats) {
    // The run's own report, one level down.
    const run = perfcompare.runMarkdown(opts.stats, { name: 'x' }).split('\n').slice(2);
    out.push('## Results of the last performance run', '');
    if (opts.statsNote) out.push(opts.statsNote, '');
    for (const l of run) out.push(l.startsWith('## ') ? `#${l}` : l);
  } else out.push('No performance run of this platform is kept with it: run a performance experiment to add its figures to this document.', '');
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

/** Markdown, SVG and HTML of a platform: { md, svg, html } as texts. opts as markdown()'s, plus title. */
function build(doc, analysis, opts = {}) {
  const svg = diagramSvg(analysis);
  const md = markdown(doc, analysis, opts);
  const html = perfcompare.html(md, opts.title || (opts.name || 'Platform'), opts.svgFile ? { images: { [opts.svgFile]: svg } } : undefined);
  return { md, svg, html };
}

module.exports = { diagramSvg, markdown, build };
