'use strict';
// Charts for the reports: pictures that stand on their own (SVG, no script,
// their own colours on white), put next to the Markdown and into the HTML
// page. One for each thing a report says that a table says slowly: which
// parameters matter, how often a platform holds, how the figures spread,
// where an access spends its time, how a metric moves over a sweep.
// No VS Code dependency.

const perf = require('./perf');

// Categorical colours in a fixed order (the Performance panel's, light): a series keeps its colour.
const SERIES = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100', '#e87ba4', '#008300', '#6250d6', '#e34948'];
const HUE = '#2a78d6'; // one hue for a magnitude
const INK = '#1b1f24';
const MUTED = '#5a6470';
const GRID = '#d6dae0';
const BAD = '#c62828';
const FONT = 'system-ui,-apple-system,"Segoe UI",sans-serif';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const r1 = (v) => Number(v.toFixed(1));
/** About how wide a text is, in px, at a font size (no font metrics here: an average glyph). */
const widthOf = (text, size = 12) => String(text).length * size * 0.56;
const fmt = (v) => (Math.abs(v) >= 1000 ? Math.round(v).toLocaleString('en-US') : Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1).replace(/\.0$/, '') : v.toFixed(2).replace(/\.?0+$/, ''));

function open(w, h, label) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${esc(label)}" font-family='${FONT}' font-size="12">`
    + `<rect width="${w}" height="${h}" fill="#fff"/>`;
}
/** A bar from x0 to x1 on a row, its data end rounded, its baseline end square. */
function bar(x0, x1, y, h, fill) {
  const a = Math.min(x0, x1);
  const w = Math.abs(x1 - x0);
  if (w < 0.5) return '';
  const r = Math.min(4, w, h / 2);
  const right = x1 >= x0;
  // Rounded on the data end only.
  const d = right
    ? `M${r1(a)} ${y}h${r1(w - r)}a${r} ${r} 0 0 1 ${r} ${r}v${r1(h - 2 * r)}a${r} ${r} 0 0 1 -${r} ${r}h-${r1(w - r)}z`
    : `M${r1(a + w)} ${y}h-${r1(w - r)}a${r} ${r} 0 0 0 -${r} ${r}v${r1(h - 2 * r)}a${r} ${r} 0 0 0 ${r} ${r}h${r1(w - r)}z`;
  return `<path d="${d}" fill="${fill}"/>`;
}

/**
 * Horizontal bars, one hue: rows [{ label, value, text (at the bar's end; default the value), mark (a word after it,
 * in the warning colour) }]. opts: unit, max (of the axis; default the largest value), title.
 */
function bars(rows, opts = {}) {
  const left = Math.min(300, Math.max(60, ...rows.map((r) => widthOf(r.label, 12))) + 16);
  const tail = Math.max(60, ...rows.map((r) => widthOf(`${r.text === undefined ? fmt(r.value) : r.text}${r.mark ? `  ${r.mark}` : ''}`, 11.5))) + 12;
  const W = 760;
  const plot = W - left - tail;
  const rowH = 24;
  const top = opts.title ? 30 : 10;
  const H = top + rows.length * rowH + 10;
  const max = opts.max || Math.max(...rows.map((r) => r.value), 1e-9);
  const out = [open(W, H, opts.title || 'Bars')];
  if (opts.title) out.push(`<text x="${left}" y="18" fill="${INK}" font-weight="600">${esc(opts.title)}</text>`);
  out.push(`<line x1="${left}" y1="${top}" x2="${left}" y2="${H - 10}" stroke="${GRID}"/>`);
  rows.forEach((r, i) => {
    const y = top + i * rowH + 4;
    const x1 = left + plot * Math.min(1, r.value / max);
    out.push(`<text x="${left - 8}" y="${y + 12}" text-anchor="end" fill="${INK}">${esc(r.label)}</text>`);
    out.push(bar(left, x1, y, 16, HUE));
    out.push(`<text x="${r1(x1 + 6)}" y="${y + 12}" fill="${INK}" font-size="11.5">${esc(r.text === undefined ? fmt(r.value) + (opts.unit || '') : r.text)}${r.mark ? `<tspan fill="${BAD}" font-weight="600">  ${esc(r.mark)}</tspan>` : ''}</text>`);
  });
  out.push('</svg>');
  return out.join('');
}

/**
 * Stacked horizontal bars with a legend: rows [{ label, parts: { key: value }, total }], keys [[key, name]] in the
 * order they are stacked (and coloured). opts: unit, title. A gap of 2 px parts the segments.
 */
function stacked(rows, keys, opts = {}) {
  // A key called other is what is left: grey, not one of the series' colours.
  const colour = (k) => (k === 'other' ? '#8a94a0' : SERIES[keys.filter(([q]) => q !== 'other').findIndex(([q]) => q === k) % SERIES.length]);
  const used = keys.filter(([k]) => rows.some((r) => (r.parts[k] || 0) > 0));
  const left = Math.min(260, Math.max(60, ...rows.map((r) => widthOf(r.label, 12))) + 16);
  const W = 760;
  const tail = 90;
  const plot = W - left - tail;
  // The legend, wrapped.
  let lx = left;
  let ly = opts.title ? 40 : 18;
  const legend = [];
  used.forEach(([k, name], i) => {
    const w = widthOf(name, 11.5) + 26;
    if (lx + w > W - 10) { lx = left; ly += 18; }
    legend.push(`<rect x="${r1(lx)}" y="${ly - 9}" width="10" height="10" rx="2" fill="${colour(k)}"/><text x="${r1(lx + 15)}" y="${ly}" fill="${MUTED}" font-size="11.5">${esc(name)}</text>`);
    lx += w;
    void i;
  });
  const top = ly + 14;
  const rowH = 26;
  const H = top + rows.length * rowH + 10;
  const max = Math.max(...rows.map((r) => r.total), 1e-9);
  const out = [open(W, H, opts.title || 'Stacked bars')];
  if (opts.title) out.push(`<text x="${left}" y="18" fill="${INK}" font-weight="600">${esc(opts.title)}</text>`);
  out.push(legend.join(''));
  rows.forEach((r, i) => {
    const y = top + i * rowH + 4;
    out.push(`<text x="${left - 8}" y="${y + 12}" text-anchor="end" fill="${INK}">${esc(r.label)}</text>`);
    let x = left;
    const segs = keys.filter(([k]) => (r.parts[k] || 0) > 0);
    segs.forEach(([k], n) => {
      const w = plot * (r.parts[k] / max);
      const last = n === segs.length - 1;
      const fill = colour(k);
      const ww = Math.max(0, w - (last ? 0 : 2));
      out.push(last ? bar(x, x + ww, y, 16, fill) : ww >= 0.5 ? `<rect x="${r1(x)}" y="${y}" width="${r1(ww)}" height="16" fill="${fill}"/>` : '');
      x += w;
    });
    out.push(`<text x="${r1(x + 6)}" y="${y + 12}" fill="${INK}" font-size="11.5">${esc(fmt(r.total) + (opts.unit || ''))}</text>`);
  });
  out.push('</svg>');
  return out.join('');
}

/**
 * How figures spread around the platform's own value: rows [{ label, low, p5, median, p95, high }] in percent of
 * that value (0 is the platform as it is). A thin line from the lowest to the highest, a thick one from the 5% to
 * the 95%, a mark at the median. opts: title.
 */
function spread(rows, opts = {}) {
  const left = Math.min(320, Math.max(60, ...rows.map((r) => widthOf(r.label, 12))) + 16);
  const W = 760;
  const tail = 30;
  const plot = W - left - tail;
  const lo = Math.min(0, ...rows.map((r) => r.low));
  const hi = Math.max(0, ...rows.map((r) => r.high));
  const span = hi - lo || 1;
  const X = (v) => left + plot * (v - lo) / span;
  const top = opts.title ? 34 : 14;
  const rowH = 24;
  const H = top + rows.length * rowH + 34;
  const out = [open(W, H, opts.title || 'Spread')];
  if (opts.title) out.push(`<text x="${left}" y="18" fill="${INK}" font-weight="600">${esc(opts.title)}</text>`);
  // A few round ticks.
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 500, 1000].find((s) => span / s <= 6) || 2000;
  for (let t = Math.ceil(lo / step) * step; t <= hi + 1e-9; t += step) {
    out.push(`<line x1="${r1(X(t))}" y1="${top}" x2="${r1(X(t))}" y2="${H - 30}" stroke="${t === 0 ? MUTED : GRID}"${t === 0 ? '' : ' stroke-dasharray="2 3"'}/>`);
    out.push(`<text x="${r1(X(t))}" y="${H - 16}" text-anchor="middle" fill="${MUTED}" font-size="11">${t > 0 ? '+' : ''}${t}%</text>`);
  }
  out.push(`<text x="${left}" y="${H - 2}" fill="${MUTED}" font-size="11">against the platform as it is (0%): lowest to highest, thick from the 5% to the 95%, the mark is the median</text>`);
  rows.forEach((r, i) => {
    const y = top + i * rowH + 12;
    out.push(`<text x="${left - 8}" y="${y + 4}" text-anchor="end" fill="${INK}">${esc(r.label)}</text>`);
    out.push(`<line x1="${r1(X(r.low))}" y1="${y}" x2="${r1(X(r.high))}" y2="${y}" stroke="${HUE}" stroke-width="2" stroke-linecap="round" opacity="0.45"/>`);
    out.push(`<line x1="${r1(X(r.p5))}" y1="${y}" x2="${r1(X(r.p95))}" y2="${y}" stroke="${HUE}" stroke-width="8" stroke-linecap="round"/>`);
    out.push(`<circle cx="${r1(X(r.median))}" cy="${y}" r="4.5" fill="#fff" stroke="${INK}" stroke-width="2"/>`);
  });
  out.push('</svg>');
  return out.join('');
}

/**
 * Lines over the values of one parameter: xs (the values, evenly spaced), series [{ name, values }] (undefined
 * where there is none). opts: title, xLabel, unit. Up to four series are named at their ends; more than one has a legend.
 */
function lines(xs, series, opts = {}) {
  const W = 760;
  const H = 320;
  const left = 64;
  const right = series.length > 1 && series.length <= 4 ? Math.max(40, ...series.map((s) => widthOf(s.name, 11.5))) + 14 : 24;
  const top = (opts.title ? 30 : 12) + (series.length > 1 ? 18 : 0);
  const bottom = 46;
  const all = series.flatMap((s) => s.values.filter((v) => typeof v === 'number'));
  const max = Math.max(...all, 1e-9);
  const pow = 10 ** Math.floor(Math.log10(max));
  const stepY = [1, 2, 2.5, 5, 10].map((m) => m * pow / 10).find((s) => max / s <= 5) || pow;
  const topY = Math.ceil(max / stepY) * stepY;
  const X = (i) => left + (W - left - right) * (xs.length > 1 ? i / (xs.length - 1) : 0.5);
  const Y = (v) => top + (H - top - bottom) * (1 - v / topY);
  const out = [open(W, H, opts.title || 'Lines')];
  if (opts.title) out.push(`<text x="${left}" y="18" fill="${INK}" font-weight="600">${esc(opts.title)}</text>`);
  for (let t = 0; t <= topY + 1e-9; t += stepY) {
    out.push(`<line x1="${left}" y1="${r1(Y(t))}" x2="${W - right}" y2="${r1(Y(t))}" stroke="${GRID}"${t === 0 ? '' : ' stroke-dasharray="2 3"'}/>`);
    out.push(`<text x="${left - 8}" y="${r1(Y(t) + 4)}" text-anchor="end" fill="${MUTED}" font-size="11">${esc(fmt(t))}</text>`);
  }
  xs.forEach((x, i) => out.push(`<text x="${r1(X(i))}" y="${H - bottom + 16}" text-anchor="middle" fill="${MUTED}" font-size="11">${esc(String(x))}</text>`));
  if (opts.xLabel) out.push(`<text x="${r1((left + W - right) / 2)}" y="${H - 8}" text-anchor="middle" fill="${MUTED}" font-size="11">${esc(opts.xLabel)}</text>`);
  if (series.length > 1) {
    let lx = left;
    series.forEach((s, k) => {
      out.push(`<line x1="${r1(lx)}" y1="${top - 14}" x2="${r1(lx + 14)}" y2="${top - 14}" stroke="${SERIES[k % SERIES.length]}" stroke-width="2"/><text x="${r1(lx + 19)}" y="${top - 10}" fill="${MUTED}" font-size="11.5">${esc(s.name)}</text>`);
      lx += widthOf(s.name, 11.5) + 36;
    });
  }
  const ends = [];
  series.forEach((s, k) => {
    const c = SERIES[k % SERIES.length];
    const pts = s.values.map((v, i) => (typeof v === 'number' ? [X(i), Y(v)] : null));
    let d = '';
    let pen = false;
    for (const p of pts) { if (!p) { pen = false; continue; } d += `${pen ? 'L' : 'M'}${r1(p[0])} ${r1(p[1])}`; pen = true; }
    out.push(`<path d="${d}" fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
    for (const p of pts) if (p) out.push(`<circle cx="${r1(p[0])}" cy="${r1(p[1])}" r="4" fill="${c}" stroke="#fff" stroke-width="2"/>`);
    const lastP = [...pts].reverse().find(Boolean);
    if (lastP && series.length > 1 && series.length <= 4) ends.push({ x: lastP[0] + 9, y: lastP[1] + 4, name: s.name });
  });
  // The names at the lines' ends, moved apart where two lines end at the same height.
  ends.sort((p, q) => p.y - q.y);
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 13) ends[i].y = ends[i - 1].y + 13;
  const over = ends.length ? ends[ends.length - 1].y - (H - bottom) : 0;
  if (over > 0) for (const e of ends) e.y -= over;
  for (const e of ends) out.push(`<text x="${r1(e.x)}" y="${r1(e.y)}" fill="${INK}" font-size="11.5">${esc(e.name)}</text>`);
  out.push('</svg>');
  return out.join('');
}

// ------------------------------------------------------------------ the reports' charts

const short = (m) => m.replace(/^initiators\./, '').replace(/^memories\./, '').replace(/^buses\./, '').replace(/\.bandwidthMBps$/, ' MB/s').replace(/\.latencyNs\.p99$/, ' latency p99').replace(/\.latencyNs\.mean$/, ' latency mean');

/** { name: svg } for a sensitivity (perfsensitivity.analyze's result): which parameters matter. */
function ofSensitivity(a) {
  const rows = a.params.filter((p) => p.swing >= 1 || p.flips).slice(0, 14).map((p) => ({
    label: p.param, value: p.swing, text: `${p.swing.toFixed(p.swing >= 10 ? 0 : 1)}% of ${short(p.metric || '')}`, mark: p.flips ? 'changes who gets what it needs' : '' }));
  return rows.length ? { matters: bars(rows, { title: `Largest change of a figure when the parameter moves ${a.percent}%` }) } : {};
}

/** { name: svg } for an uncertainty (perfuncertainty.analyze's result): how often it holds, and the spread. */
function ofUncertainty(a) {
  const out = {};
  const rows = [{ label: 'every master', value: a.passRate * 100, text: `${Math.round(a.passRate * 100)}% (${a.passes} of ${a.runs})` }]
    .concat(a.masters.map((m) => ({ label: m.label, value: m.rate * 100, text: `${Math.round(m.rate * 100)}% (${m.passes} of ${m.of})` })));
  out.holds = bars(rows, { title: 'Share of the combinations in which it gets what it needs', max: 100 });
  const sp = a.metrics.filter((m) => typeof m.base === 'number' && m.base !== 0 && m.min !== undefined).map((m) => {
    const p = (v) => (v - m.base) / Math.abs(m.base) * 100;
    return { label: short(m.metric), low: p(m.min), p5: p(m.p5), median: p(m.median), p95: p(m.p95), high: p(m.max) };
  });
  if (sp.length) out.spread = spread(sp, { title: 'How far each figure moves over the combinations' });
  return out;
}

/** { name: svg } for a run (its statistics): where each master's accesses spend their time. */
function ofRun(stats) {
  const s = perf.summary(stats);
  if (!s.attribution.length) return {};
  const rows = s.attribution.map((x) => ({ label: x.label, total: x.total, parts: Object.fromEntries(x.stages.map((st) => [st.key, st.ns])) }));
  return { time: stacked(rows, s.stages, { unit: ' ns', title: 'Mean time of an access, by where it is spent' }) };
}

/** { name: svg } for a sweep's results (results.json): its first metric over its last parameter, a line for each value of another. */
function ofSweep(results) {
  const params = (results.sweep || []).map((x) => x.param);
  if (results.scenarios || !params.length || params.length > 2) return {};
  const metric = Object.keys((results.runs.find((r) => r.metrics) || {}).metrics || {})[0];
  if (!metric) return {};
  const x = params[params.length - 1];
  const other = params.length === 2 ? params[0] : null;
  const key = (v) => JSON.stringify(v);
  const xs = [];
  for (const r of results.runs) if (!xs.some((v) => key(v) === key(r.values[x]))) xs.push(r.values[x]);
  const groups = [];
  for (const r of results.runs) { const g = other ? r.values[other] : ''; if (!groups.some((v) => key(v) === key(g))) groups.push(g); }
  if (groups.length > SERIES.length) return {};
  const series = groups.map((g) => ({ name: other ? String(g) : short(metric), values: xs.map((xv) => {
    const r = results.runs.find((q) => q.ok && key(q.values[x]) === key(xv) && (!other || key(q.values[other]) === key(g)));
    return r && typeof r.metrics[metric] === 'number' ? r.metrics[metric] : undefined;
  }) }));
  return { sweep: lines(xs, series, { title: `${short(metric)}${other ? `, a line for each ${other}` : ''}`, xLabel: x }) };
}

/**
 * Put charts into a report's Markdown, each after the heading it belongs to.
 * charts: { name: svg }; places: { name: [the heading's text, the picture's alternative text] }; prefix: of the
 * pictures' file names (next to the Markdown file).
 * Returns { md, images: { file: svg } }; a chart whose heading is not in the Markdown is left out.
 */
function attach(md, charts, places, prefix) {
  const images = {};
  let out = md;
  for (const [name, svg] of Object.entries(charts)) {
    const place = places[name];
    if (!place) continue;
    const re = new RegExp(`^(#{1,4} ${place[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})$`, 'm');
    if (!re.test(out)) continue;
    const file = `${prefix}-${name}.svg`;
    images[file] = svg;
    out = out.replace(re, `$1\n\n![${place[1]}](${file})`);
  }
  return { md: out, images };
}

const PLACES = {
  matters: ['Which parameters matter', 'Which parameters change the figures most'],
  holds: ['How often each master gets what it needs', 'How often each master gets what it needs'],
  spread: ['How the figures spread', 'How far each figure moves'],
  time: ['Where an access spends its time', 'Where an access spends its time'],
  sweep: ['Runs', 'The first metric over the sweep'],
};

/** A report's Markdown with the charts of what it reports: kind 'sensitivity' | 'uncertainty' | 'run' | 'sweep'. Returns { md, images }. */
function withCharts(kind, md, data, prefix) {
  const charts = kind === 'sensitivity' ? ofSensitivity(data) : kind === 'uncertainty' ? ofUncertainty(data) : kind === 'run' ? ofRun(data) : kind === 'sweep' ? ofSweep(data) : {};
  return attach(md, charts, PLACES, prefix);
}

module.exports = { SERIES, bars, stacked, spread, lines, ofSensitivity, ofUncertainty, ofRun, ofSweep, attach, withCharts };
