'use strict';
// Two performance runs side by side, and a run (or a sweep) as a report to
// pass on: Markdown, and the same as a page of HTML that needs nothing else.
// No VS Code dependency.

const fs = require('fs');
const path = require('path');
const perf = require('./perf');

const num = (v, d = 0) => (typeof v === 'number' && isFinite(v) ? v.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d }) : '–');
const pct = (v) => (typeof v === 'number' && isFinite(v) ? `${num(v * 100, v < 0.1 ? 1 : 0)}%` : '–');
/** A change in percent as text: +12%, -3.4%, =; '' when there is nothing to compare. */
function change(a, b) {
  if (typeof a !== 'number' || typeof b !== 'number' || !isFinite(a) || !isFinite(b)) return '';
  if (a === b) return '=';
  if (a === 0) return b > 0 ? 'new' : '';
  const c = (b - a) / Math.abs(a) * 100;
  if (Math.abs(c) < 0.05) return '=';
  return `${c > 0 ? '+' : ''}${Math.abs(c) >= 10 ? c.toFixed(0) : c.toFixed(1)}%`;
}
const rel = (a, b) => (typeof a === 'number' && typeof b === 'number' && a !== 0 ? (b - a) / Math.abs(a) : typeof b === 'number' && b !== 0 && a === 0 ? Infinity : 0);

/** The channels of a bus as [name, use]: its two shared ones, or each one of a crossbar or of AXI lanes. */
function channelsOf(b) {
  const many = b.topology === 'crossbar' || b.channelMode === 'axi';
  return many
    ? [...Object.entries(b.channels.request).map(([n, u]) => [`request ${n}`, u]), ...Object.entries(b.channels.response).map(([n, u]) => [`response ${n}`, u])]
    : [['request', b.requestUtilization], ['response', b.responseUtilization]];
}
function busiest(b) {
  let best = null;
  for (const [name, use] of channelsOf(b)) if (typeof use === 'number' && (!best || use > best.use)) best = { name, use };
  return best;
}

/** Rows of two lists matched by label, in the order of the first, then what only the second has. */
function pair(as, bs) {
  const out = as.map((a) => ({ label: a.label, a, b: bs.find((x) => x.label === a.label) || null }));
  for (const b of bs) if (!as.some((a) => a.label === b.label)) out.push({ label: b.label, a: null, b });
  return out;
}

/**
 * Two runs compared (perf.parseStats results; a is the one before, b the one after).
 * Returns { names: [a, b], verdict: [a, b], masters: [{ label, a, b (each { mbps, need, check, mean, p99, lagP99,
 *   mostly, off } or null), mbps, p99 (changes as text), turn: 'now fails' | 'now passes' | '' }], buses: [{ label,
 *   a, b ({ channel, use }), }], memories: [{ label, a, b ({ mbps, use, rowHitRate, powerMw }) }], caches, translations,
 *   power: [a, b] (mW or null), regressions: [labels that met their needs in a and do not in b], fixed: [labels],
 *   highlights: [text], most notable first }.
 */
function compare(a, b, opts = {}) {
  const sa = perf.summary(a);
  const sb = perf.summary(b);
  const names = [opts.nameA || 'A', opts.nameB || 'B'];
  const stage = (s) => new Map(s.attribution.map((x) => [x.label, (s.stages.find(([k]) => k === x.top) || [0, x.top])[1]]));
  const [stA, stB] = [stage(sa), stage(sb)];
  const g = (x, st) => (x ? { mbps: x.bandwidthMBps, need: x.requiredMBps || 0, check: x.check, mean: x.mean, p99: x.p99, lagP99: x.lagP99, mostly: st.get(x.label) || '', off: x.enabled === false, reasons: x.reasons } : null);
  const masters = pair(sa.initiators, sb.initiators).map((r) => {
    const A = g(r.a, stA);
    const B = g(r.b, stB);
    const turn = A && B && A.check !== 'fail' && B.check === 'fail' ? 'now fails' : A && B && A.check === 'fail' && B.check !== 'fail' ? 'now passes' : '';
    return { label: r.label, a: A, b: B, mbps: A && B ? change(A.mbps, B.mbps) : '', p99: A && B ? change(A.p99, B.p99) : '', turn };
  });
  const bu = (x) => { if (!x) return null; const c = busiest(x); return c ? { channel: c.name, use: c.use } : { channel: '', use: undefined }; };
  const buses = pair(sa.buses, sb.buses).map((r) => ({ label: r.label, a: bu(r.a), b: bu(r.b) }));
  const me = (x) => (x ? { mbps: x.bandwidthMBps, use: x.dataBusUtilization, rowHitRate: x.rowHitRate, powerMw: x.power ? x.power.powerMw : undefined, model: x.model } : null);
  const memories = pair(sa.memories, sb.memories).map((r) => ({ label: r.label, a: me(r.a), b: me(r.b) }));
  const ca = (x) => (x ? { hitRate: x.hitRate, behindMBps: x.bandwidthBehindMBps, sizeBytes: x.sizeBytes } : null);
  const caches = pair(sa.caches, sb.caches).map((r) => ({ label: r.label, a: ca(r.a), b: ca(r.b) }));
  const tr = (x) => (x ? { hitRate: x.hitRate, waitMean: x.waitMean, walks: x.walks, tlbEntries: x.tlbEntries } : null);
  const translations = pair(sa.translations, sb.translations).map((r) => ({ label: r.label, a: tr(r.a), b: tr(r.b) }));
  const power = [sa.power ? sa.power.powerMw : null, sb.power ? sb.power.powerMw : null];

  // What to say first: verdicts that turned, then the largest changes (over 2%).
  const notes = [];
  for (const m of masters) {
    if (m.turn === 'now fails') notes.push({ w: 1e9, text: `${m.label} met its needs in ${names[0]} and does not in ${names[1]}${m.b.reasons && m.b.reasons.length ? `: ${m.b.reasons.join('; ')}` : ''}` });
    else if (m.turn === 'now passes') notes.push({ w: 1e8, text: `${m.label} did not meet its needs in ${names[0]} and does in ${names[1]}` });
    if (!m.a || !m.b) { notes.push({ w: 1e7, text: `${m.label} is only in ${m.a ? names[0] : names[1]}` }); continue; }
    if (m.a.off !== m.b.off) { notes.push({ w: 1e7, text: `${m.label} is off in ${m.a.off ? names[0] : names[1]}` }); continue; }
    const d = rel(m.a.mbps, m.b.mbps);
    if (Math.abs(d) >= 0.02) notes.push({ w: Math.abs(d) * 100, text: `${m.label}: ${num(m.a.mbps)} → ${num(m.b.mbps)} MB/s (${m.mbps})` });
    const l = rel(m.a.p99, m.b.p99);
    if (Math.abs(l) >= 0.1) notes.push({ w: Math.abs(l) * 30, text: `${m.label}: latency p99 ${num(m.a.p99)} → ${num(m.b.p99)} ns (${m.p99})` });
    if (m.a.mostly && m.b.mostly && m.a.mostly !== m.b.mostly) notes.push({ w: 5, text: `${m.label}: an access's time was mostly "${m.a.mostly}", now "${m.b.mostly}"` });
  }
  for (const x of buses) {
    if (x.a && x.b && typeof x.a.use === 'number' && typeof x.b.use === 'number' && Math.abs(x.b.use - x.a.use) >= 0.05) {
      notes.push({ w: Math.abs(x.b.use - x.a.use) * 100, text: `${x.label}: its busiest channel ${pct(x.a.use)} (${x.a.channel}) → ${pct(x.b.use)} (${x.b.channel})` });
    }
  }
  for (const x of memories) {
    if (x.a && x.b && Math.abs(rel(x.a.mbps, x.b.mbps)) >= 0.02) notes.push({ w: Math.abs(rel(x.a.mbps, x.b.mbps)) * 60, text: `${x.label}: ${num(x.a.mbps)} → ${num(x.b.mbps)} MB/s (${change(x.a.mbps, x.b.mbps)}), data bus ${pct(x.a.use)} → ${pct(x.b.use)}` });
  }
  if (power[0] !== null && power[1] !== null && Math.abs(rel(power[0], power[1])) >= 0.02) notes.push({ w: Math.abs(rel(power[0], power[1])) * 50, text: `DRAM power ${num(power[0])} → ${num(power[1])} mW (${change(power[0], power[1])})` });
  notes.sort((x, y) => y.w - x.w);
  return {
    names, verdict: [sa.verdict, sb.verdict], masters, buses, memories, caches, translations, power,
    regressions: masters.filter((m) => m.turn === 'now fails').map((m) => m.label),
    fixed: masters.filter((m) => m.turn === 'now passes').map((m) => m.label),
    highlights: notes.map((n) => n.text),
  };
}

const VERDICT = { pass: 'every master gets what it needs', fail: 'not every master gets what it needs', none: 'no master asks for anything' };
const checkText = (c) => (c === 'pass' ? 'PASS' : c === 'fail' ? '**FAIL**' : '–');

/** The comparison as Markdown. */
function compareMarkdown(c, opts = {}) {
  const [A, B] = c.names;
  const out = [`# Performance: ${A} and ${B}`, ''];
  if (opts.files) out.push(`- ${A}: \`${opts.files[0]}\``, `- ${B}: \`${opts.files[1]}\``, '');
  out.push(`${A}: ${VERDICT[c.verdict[0]] || c.verdict[0]}. ${B}: ${VERDICT[c.verdict[1]] || c.verdict[1]}.`, '');
  if (c.highlights.length) {
    out.push('## What changed', '');
    for (const h of c.highlights.slice(0, 12)) out.push(`- ${h}`);
    if (c.highlights.length > 12) out.push(`- and ${c.highlights.length - 12} smaller changes in the tables below`);
    out.push('');
  } else out.push('Nothing changed by more than 2%.', '');
  out.push('## Masters', '', `| Master | Needs MB/s | ${A} MB/s | ${B} MB/s | Change | ${A} p99 ns | ${B} p99 ns | Change | ${A} | ${B} | Mostly (${B}) |`, '|---|---:|---:|---:|---:|---:|---:|---:|---|---|---|');
  for (const m of c.masters) {
    const x = m.a || {};
    const y = m.b || {};
    const need = (y.need || x.need) ? num(y.need || x.need) : '–';
    const cell = (v, d) => (v.off ? 'off' : num(d));
    out.push(`| ${m.label} | ${need} | ${m.a ? cell(x, x.mbps) : ''} | ${m.b ? cell(y, y.mbps) : ''} | ${m.mbps} | ${m.a ? num(x.p99) : ''} | ${m.b ? num(y.p99) : ''} | ${m.p99} | ${m.a ? checkText(x.check) : ''} | ${m.b ? checkText(y.check) : ''} | ${y.mostly || ''} |`);
  }
  if (c.buses.length) {
    out.push('', '## Buses', '', `| Bus | Busiest channel (${A}) | Use | Busiest channel (${B}) | Use |`, '|---|---|---:|---|---:|');
    for (const x of c.buses) out.push(`| ${x.label} | ${x.a ? x.a.channel : ''} | ${x.a ? pct(x.a.use) : ''} | ${x.b ? x.b.channel : ''} | ${x.b ? pct(x.b.use) : ''} |`);
  }
  if (c.memories.length) {
    const pw = c.memories.some((x) => (x.a && x.a.powerMw !== undefined) || (x.b && x.b.powerMw !== undefined));
    out.push('', '## Memories', '', `| Memory | ${A} MB/s | ${B} MB/s | Change | ${A} data bus | ${B} data bus | ${A} row hits | ${B} row hits |${pw ? ` ${A} mW | ${B} mW |` : ''}`, `|---|---:|---:|---:|---:|---:|---:|---:|${pw ? '---:|---:|' : ''}`);
    for (const x of c.memories) {
      const a = x.a || {};
      const b = x.b || {};
      out.push(`| ${x.label} | ${x.a ? num(a.mbps) : ''} | ${x.b ? num(b.mbps) : ''} | ${x.a && x.b ? change(a.mbps, b.mbps) : ''} | ${x.a ? pct(a.use) : ''} | ${x.b ? pct(b.use) : ''} | ${x.a ? pct(a.rowHitRate) : ''} | ${x.b ? pct(b.rowHitRate) : ''} |${pw ? ` ${x.a ? num(a.powerMw) : ''} | ${x.b ? num(b.powerMw) : ''} |` : ''}`);
    }
  }
  if (c.caches.length) {
    out.push('', '## Caches', '', `| Cache | ${A} lines hit | ${B} lines hit | ${A} passed on MB/s | ${B} passed on MB/s |`, '|---|---:|---:|---:|---:|');
    for (const x of c.caches) out.push(`| ${x.label} | ${x.a ? pct(x.a.hitRate) : ''} | ${x.b ? pct(x.b.hitRate) : ''} | ${x.a ? num(x.a.behindMBps) : ''} | ${x.b ? num(x.b.behindMBps) : ''} |`);
  }
  if (c.translations.length) {
    out.push('', '## Address translation', '', `| Translation | ${A} pages found | ${B} pages found | ${A} wait ns | ${B} wait ns |`, '|---|---:|---:|---:|---:|');
    for (const x of c.translations) out.push(`| ${x.label} | ${x.a ? pct(x.a.hitRate) : ''} | ${x.b ? pct(x.b.hitRate) : ''} | ${x.a ? num(x.a.waitMean, 1) : ''} | ${x.b ? num(x.b.waitMean, 1) : ''} |`);
  }
  out.push('', 'p99 is the latency of an access from its issue to its response. "Mostly" is the part of an access\'s time that is largest. Changes are of the second run against the first.');
  return out.join('\n') + '\n';
}

/** One run as Markdown, to pass on. opts: name, platform, file, created. */
function runMarkdown(stats, opts = {}) {
  const s = perf.summary(stats);
  const out = [`# Performance: ${opts.name || 'run'}`, ''];
  const facts = [];
  if (opts.platform) facts.push(`platform \`${opts.platform}\``);
  facts.push(`${num(s.simTimeNs / 1000, 1)} µs simulated${s.complete ? '' : ' (the simulation ended before every generator was done)'}`);
  if (stats.perfVersion) facts.push(`perf ${stats.perfVersion}`);
  if (opts.created) facts.push(opts.created);
  out.push(facts.join(', ') + '.', '');
  const lines = perf.verdictLines(stats);
  out.push(`**${s.verdict === 'pass' ? 'PASS' : s.verdict === 'fail' ? 'FAIL' : 'No requirements'}**: ${VERDICT[s.verdict] || ''}.`, '');
  if (s.verdict === 'fail') { for (const l of lines) out.push(`- ${l.replace(/^\s+/, '')}`); out.push(''); }
  out.push('## Masters', '', '| Master | Check | Reads | Writes | Needs MB/s | MB/s | Mean ns | p50 ns | p99 ns | Max ns | Lag p99 ns |', '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const g of s.initiators) {
    out.push(g.enabled === false ? `| ${g.label} | off | | | | | | | | | |`
      : `| ${g.label} | ${checkText(g.check)} | ${num(g.reads)} | ${num(g.writes)} | ${g.requiredMBps ? num(g.requiredMBps) : '–'} | ${num(g.bandwidthMBps)} | ${num(g.mean, 1)} | ${num(g.p50, 1)} | ${num(g.p99)} | ${num(g.max)} | ${num(g.lagP99)} |`);
  }
  if (s.attribution.length) {
    const used = s.stages.filter(([k]) => s.attribution.some((a) => (a.stages.find((x) => x.key === k) || {}).ns >= 0.05));
    out.push('', '## Where an access spends its time', '', `| Master | Mean total ns | ${used.map(([, n]) => `${n} ns`).join(' | ')} | Mostly |`, `|---|---:|${used.map(() => '---:').join('|')}|---|`);
    for (const a of s.attribution) out.push(`| ${a.label} | ${num(a.total, 1)} | ${used.map(([k]) => num((a.stages.find((x) => x.key === k) || {}).ns || 0, 1)).join(' | ')} | ${(s.stages.find(([k]) => k === a.top) || [0, a.top])[1]} |`);
    const failing = s.attribution.filter((a) => s.failed.includes(a.label));
    if (failing.length) { out.push(''); for (const a of failing) out.push(`- ${a.label} ${a.text}`); }
  }
  const jobs = s.initiators.filter((g) => g.jobs);
  if (jobs.length) {
    out.push('', '## Jobs', '', '| Master | Released | Done | Late | Longest µs | End to end longest µs | Most waiting |', '|---|---:|---:|---:|---:|---:|---:|');
    for (const g of jobs) out.push(`| ${g.label} | ${num(g.jobs.released)} | ${num(g.jobs.done)} | ${num((g.jobs.late || 0) + (g.jobs.chainLate || 0))} | ${num(((g.jobs.timeNs || {}).max || 0) / 1000, 1)} | ${num(((g.jobs.chainNs || {}).max || 0) / 1000, 1)} | ${num(g.jobs.maxBacklog || 0)} |`);
  }
  if (s.buses.length) {
    out.push('', '## Buses', '', '| Bus | Topology | Channel | Use |', '|---|---|---|---:|');
    for (const b of s.buses) {
      const topo = b.topology + (b.channelMode === 'axi' ? ', AXI' : '') + (b.ordering === 'id' ? ', in order by id' : '');
      channelsOf(b).forEach(([n, u], k) => out.push(`| ${k ? '' : b.label} | ${k ? '' : topo} | ${n} | ${pct(u)} |`));
    }
  }
  if (s.memories.length) {
    const pw = s.memories.some((m) => m.power);
    out.push('', '## Memories', '', `| Memory | Model | MB/s | Data bus | Row hits | Service mean ns | Service p99 ns |${pw ? ' Power mW | pJ/bit |' : ''}`, `|---|---|---:|---:|---:|---:|---:|${pw ? '---:|---:|' : ''}`);
    for (const m of s.memories) out.push(`| ${m.label} | ${m.model || 'dram_ctrl'} | ${num(m.bandwidthMBps)} | ${pct(m.dataBusUtilization)} | ${pct(m.rowHitRate)} | ${num(m.serviceMean, 1)} | ${num(m.serviceP99)} |${pw ? ` ${m.power ? num(m.power.powerMw) : ''} | ${m.power ? num(m.power.energyPerBitPj, 2) : ''} |` : ''}`);
    for (const m of s.memories) if (m.setup) out.push('', `${m.label}: ${[m.setup.part, m.setup.config, m.setup.bytes ? `${num(m.setup.bytes / 1048576)} MiB` : '', m.setup.maxMBps ? `at most ${num(m.setup.maxMBps)} MB/s` : ''].filter(Boolean).join(', ')}.`);
  }
  if (s.caches.length) {
    out.push('', '## Caches', '', '| Cache | Size KiB | Lines hit | Asked MB/s | Passed on MB/s | Fills | Written back |', '|---|---:|---:|---:|---:|---:|---:|');
    for (const c of s.caches) out.push(`| ${c.label} | ${num(c.sizeBytes / 1024)} | ${pct(c.hitRate)} | ${num(c.bandwidthMBps)} | ${num(c.bandwidthBehindMBps)} | ${num(c.fills)} | ${num(c.writebacks)} |`);
  }
  if (s.translations.length) {
    out.push('', '## Address translation', '', '| Translation | TLB pages | Pages found | Walks | Entries read | Walk mean ns | Wait mean ns |', '|---|---:|---:|---:|---:|---:|---:|');
    for (const x of s.translations) out.push(`| ${x.label} | ${num(x.tlbEntries)} | ${pct(x.hitRate)} | ${num(x.walks)} | ${num(x.walkReads)} | ${num(x.walkMean, 1)} | ${num(x.waitMean, 1)} |`);
  }
  if (s.window && (s.window.fromNs > 0 || s.window.untilNs)) out.push('', `Rates are measured from ${num((s.window.fromNs || 0) / 1000, 1)} µs to ${num((s.window.untilNs || s.simTimeNs) / 1000, 1)} µs.`);
  out.push('', 'The figures come from models of traffic, buses and memory controllers, not from running software; they are as good as the parameters of the platform.');
  return out.join('\n') + '\n';
}

/** A sweep's results (results.json) as Markdown. */
function sweepMarkdown(results, opts = {}) {
  const out = [`# Performance sweep: ${opts.name || results.specFile || 'results'}`, ''];
  out.push(`Platform \`${results.platform}\`, ${results.runs.length} runs${results.created ? `, ${results.created}` : ''}${results.cancelled ? ' (stopped before the end)' : ''}.`, '');
  const checks = results.checkResults || [];
  const bad = checks.filter((c) => !c.ok);
  if (checks.length) {
    out.push(`**${bad.length ? `${bad.length} of ${checks.length} checks failed` : `All ${checks.length} checks passed`}.**`, '');
    for (const c of bad) out.push(`- ${c.name}: ${c.message}`);
    if (bad.length) out.push('');
  }
  const params = (results.scenarios ? ['scenario'] : []).concat((results.sweep || []).map((x) => x.param));
  const metrics = [];
  for (const r of results.runs) for (const m of Object.keys(r.metrics || {})) if (!metrics.includes(m)) metrics.push(m);
  out.push('## Runs', '', `| # | ${params.join(' | ')}${params.length ? ' | ' : ''}${metrics.join(' | ')}${metrics.length ? ' | ' : ''}Check | Result |`, `|---:|${params.map(() => '---|').join('')}${metrics.map(() => '---:|').join('')}---|---|`);
  for (const r of results.runs) {
    const failed = (r.failed || []).length;
    out.push(`| ${r.index} | ${params.map((p) => String(r.values[p])).join(' | ')}${params.length ? ' | ' : ''}${metrics.map((m) => (typeof r.metrics[m] === 'number' ? perf.fmt(r.metrics[m]) : '–')).join(' | ')}${metrics.length ? ' | ' : ''}${r.verdict === 'fail' ? `**FAIL** ${failed}` : r.verdict === 'pass' ? 'PASS' : '–'} | ${r.ok ? 'ok' : `failed: ${String(r.error || '').replace(/\|/g, '/').slice(0, 120)}`} |`);
  }
  const failing = results.runs.filter((r) => r.digest && r.digest.masters.some((m) => m.check === 'fail'));
  if (failing.length) {
    out.push('', '## Masters that do not get what they need', '');
    for (const r of failing) for (const m of r.digest.masters.filter((x) => x.check === 'fail')) out.push(`- ${r.label}: ${m.label} gets ${num(m.mbps)}${m.need ? ` of ${num(m.need)}` : ''} MB/s${m.why ? `; ${m.why}` : m.reasons && m.reasons.length ? `; ${m.reasons.join('; ')}` : ''}`);
  }
  out.push('', 'Rates are in MB/s, times in ns, rates of hits and use as fractions of 1, unless the name of the metric says otherwise.');
  return out.join('\n') + '\n';
}

// ------------------------------------------------------------------ HTML

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Inline Markdown of the reports: `code`, **bold**. */
const inline = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

/**
 * The Markdown this file writes (headings, paragraphs, lists, tables, fenced
 * code, a picture on a line of its own; opts.images: { file name: SVG text } to put into the page) as one page of HTML with its own style, light or dark as the reader's
 * system is. Not a general Markdown converter.
 */
function html(markdown, title = 'Performance', opts = {}) {
  const images = (opts && opts.images) || {};
  const lines = markdown.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    // A picture on a line of its own: put into the page itself when its text was given (an SVG), so the page needs no other file.
    const img = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(l);
    if (img) { out.push(images[img[2]] ? `<div class="fig" role="img" aria-label="${esc(img[1])}">${images[img[2]]}</div>` : `<p><img src="${esc(img[2])}" alt="${esc(img[1])}"></p>`); i++; continue; }
    const h = /^(#{1,4}) (.*)$/.exec(l);
    if (h) { out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); i++; continue; }
    if (l.startsWith('```')) {
      const code = [];
      for (i++; i < lines.length && !lines[i].startsWith('```'); i++) code.push(lines[i]);
      i++;
      out.push(`<pre>${esc(code.join('\n'))}</pre>`);
      continue;
    }
    if (l.startsWith('|') && i + 1 < lines.length && /^\|[-:| ]+\|$/.test(lines[i + 1])) {
      const cells = (row) => row.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const align = cells(lines[i + 1]).map((c) => (/:$/.test(c) ? ' class="n"' : ''));
      const head = cells(l);
      const rows = [];
      for (i += 2; i < lines.length && lines[i].startsWith('|'); i++) rows.push(cells(lines[i]));
      out.push(`<div class="t"><table><thead><tr>${head.map((c, k) => `<th${align[k] || ''}>${inline(c)}</th>`).join('')}</tr></thead><tbody>${
        rows.map((r) => `<tr>${r.map((c, k) => `<td${align[k] || ''}>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if (l.startsWith('- ')) {
      const items = [];
      for (; i < lines.length && lines[i].startsWith('- '); i++) items.push(`<li>${inline(lines[i].slice(2))}</li>`);
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }
    out.push(`<p>${inline(l)}</p>`);
    i++;
  }
  const css = 'body{font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;margin:2rem auto;max-width:72rem;padding:0 1.25rem;color:#1b1f24;background:#fff}'
    + 'h1{font-size:1.5rem;margin:0 0 .75rem}h2{font-size:1.1rem;margin:1.75rem 0 .5rem}h3,h4{font-size:1rem;margin:1.25rem 0 .4rem}.fig{overflow-x:auto;margin:1rem 0;background:#fff;border:1px solid #d6dae0;border-radius:6px;padding:.5rem}.fig svg{max-width:100%;height:auto}img{max-width:100%}'
    + '.t{overflow-x:auto}table{border-collapse:collapse;font-variant-numeric:tabular-nums;white-space:nowrap}'
    + 'th,td{padding:.3rem .7rem;border-bottom:1px solid #d6dae0;text-align:left}th{font-weight:600;border-bottom:2px solid #9aa3ad}'
    + '.n{text-align:right}code,pre{font:12.5px ui-monospace,Consolas,monospace;background:#f1f3f5;border-radius:3px}code{padding:.05rem .3rem}pre{padding:.75rem;overflow-x:auto}'
    + 'strong{font-weight:650}ul{padding-left:1.25rem}'
    + '@media (prefers-color-scheme:dark){body{color:#e3e6ea;background:#15181c}th,td{border-color:#353b43}th{border-color:#6b7480}code,pre{background:#23272e}}';
  return `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${css}</style></head><body>\n${out.join('\n')}\n</body></html>\n`;
}

// ------------------------------------------------------------------ files

/**
 * A statistics file, with a name to call it by: a run of a sweep (run-<n>.json
 * next to results.json) is called by its values.
 * Returns { stats, name, file }.
 */
function load(file) {
  const stats = perf.parseStats(fs.readFileSync(file, 'utf8'));
  let name = path.basename(file).replace(/\.perf\.json$|\.json$/, '');
  const m = /^run-(\d+)\.json$/.exec(path.basename(file));
  if (m) {
    try {
      const results = JSON.parse(fs.readFileSync(path.join(path.dirname(file), 'results.json'), 'utf8'));
      const run = (results.runs || []).find((r) => r.index === Number(m[1]));
      if (run && run.label) name = run.label;
    } catch (e) { /* a run file on its own */ }
  }
  return { stats, name, file };
}

/**
 * Write text as <stem>.md and <stem>.html; returns the two paths. images ({ file name: SVG text }): the pictures the
 * Markdown names, written next to it and put into the HTML page itself.
 */
function write(stem, markdown, title, images) {
  fs.mkdirSync(path.dirname(stem), { recursive: true });
  fs.writeFileSync(`${stem}.md`, markdown);
  for (const [file, svg] of Object.entries(images || {})) fs.writeFileSync(path.join(path.dirname(stem), file), svg);
  fs.writeFileSync(`${stem}.html`, html(markdown, title, images ? { images } : undefined));
  return { md: `${stem}.md`, html: `${stem}.html` };
}

/** A name as part of a file name. */
const slug = (s) => String(s).replace(/[^A-Za-z0-9._=-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'run';

module.exports = { change, compare, compareMarkdown, runMarkdown, sweepMarkdown, html, load, write, slug };
