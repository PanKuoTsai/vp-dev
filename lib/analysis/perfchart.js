'use strict';
// The arithmetic behind the Performance panel's charts, apart from the drawing:
// which periods a master's time is cut into and what it got in each, and which
// of several runs is the worst. The functions are self-contained: their text is
// put into the page (lib/webview/perfview.js), and they are tested here.

/**
 * The length of a period in ns: 10 us, or the next of 20, 50, 100 ... that keeps
 * the span to `most` periods and is no finer than the recorded bins.
 */
function periodNs(spanNs, binNs, most) {
  let p = 10000;
  for (let i = 0; spanNs / p > most || p < binNs; i++) p = 10000 * [1, 2, 5][(i + 1) % 3] * Math.pow(10, Math.floor((i + 1) / 3));
  return p;
}

/**
 * A master's bandwidth over time against what it needs, period by period.
 *
 * track: { values (MB/s for each recorded bin), ref (what it needs, MB/s),
 *          until (ns of its last access, optional), accesses, bytes (totals) }
 * s:     { binNs, window: { fromNs, untilNs } (the measuring window, optional) }
 * most:  the most periods the chart has room for.
 *
 * Only the measuring window counts, and not the time after the master's own
 * last access. Returns { bin, t0, end, sparse, wins }: each of wins is
 * { n, from, to, got, diff, state }, state one of
 *   ok     within 5 % of what it needs      over   more
 *   short  less                             empty  no access (sparse only)
 * sparse: the master needs less than one access a period (a few MB/s); its
 * periods without an access are left empty, not counted as short, and a
 * recorded bin goes whole to the period its middle is in, so that one access
 * is not split over two periods. A last piece shorter than half a period is
 * left out.
 */
function periods(track, s, most) {
  const binNs = s.binNs;
  const lo = s.window ? Math.max(0, Math.ceil(s.window.fromNs / binNs - 1e-9)) : 0;
  const until = Math.min(s.window ? s.window.untilNs : Infinity, track.until || Infinity);
  const hi = isFinite(until) ? Math.max(lo + 1, Math.min(track.values.length, Math.floor(until / binNs + 1e-9))) : track.values.length;
  const vals = track.values.slice(lo, hi);
  const t0 = lo * binNs;
  const fine = vals.length;
  const end = t0 + fine * binNs;
  const bin = periodNs(end - t0, binNs, most);
  const sparse = track.accesses > 0 && track.bytes > 0 && track.ref * bin / 1000 < track.bytes / track.accesses;
  const wins = [];
  for (let from = t0; from < end - 1e-6; from += bin) {
    const to = Math.min(end, from + bin);
    if (wins.length && to - from < bin / 2) break;
    let sum = 0;
    for (let i = Math.floor((from - t0) / binNs); i < fine && t0 + i * binNs < to; i++) {
      const b0 = t0 + i * binNs;
      if (sparse) { const mid = b0 + binNs / 2; if (mid >= from && mid < to) sum += vals[i] * binNs; continue; }
      sum += vals[i] * (Math.min(to, b0 + binNs) - Math.max(from, b0));
    }
    const got = sum / (to - from);
    const diff = got - track.ref;
    wins.push({ n: wins.length + 1, from, to, got, diff, state: sparse && got <= 0 ? 'empty' : Math.abs(diff) <= track.ref * 0.05 ? 'ok' : diff > 0 ? 'over' : 'short' });
  }
  return { bin, t0, end, sparse, wins };
}

/**
 * Of the runs of a sweep (each { ok, digest }), the worst: the most masters that
 * do not get what they need, then the highest use of a bus channel or a memory.
 * Runs that failed to run do not count; undefined when none ran.
 */
function worstRun(runs) {
  const fails = (x) => x.digest.masters.filter((m) => m.check === 'fail').length;
  const load = (x) => Math.max(x.digest.busiestBus ? x.digest.busiestBus.use : 0, x.digest.busiestMemory ? x.digest.busiestMemory.use : 0);
  return runs.filter((x) => x.ok && x.digest).sort((a, b) => fails(b) - fails(a) || load(b) - load(a))[0];
}

/** The functions the page needs, as text. */
/**
 * The runs of a sweep over two of its parameters as a grid: a column for each value of x, a row for each of y.
 * runs: the runs to place (those of other parameters already held at one value); checks: the sweep's check results
 * ([{ name: "metric (run label)", ok }]).
 * Returns { xs, ys (values, in the order they first appear), min, max (of the metric),
 *   cells: [row][column] { index, value, level (0..4 across min..max), fail, why } or null where there is no run }.
 * fail: the run did not finish, a master in it does not get what it needs, or one of its checks failed.
 * Self-contained: the Performance page runs its source text.
 */
function sweepGrid(runs, metric, x, y, checks) {
  const key = (v) => JSON.stringify(v);
  const xs = [];
  const ys = [];
  for (const r of runs) {
    if (!xs.some((v) => key(v) === key(r.values[x]))) xs.push(r.values[x]);
    if (!ys.some((v) => key(v) === key(r.values[y]))) ys.push(r.values[y]);
  }
  let min = Infinity;
  let max = -Infinity;
  for (const r of runs) { const v = r.ok && r.metrics ? r.metrics[metric] : undefined; if (typeof v === 'number' && isFinite(v)) { if (v < min) min = v; if (v > max) max = v; } }
  const bad = new Map();
  for (const c of checks || []) {
    if (c.ok) continue;
    const m = /\((.*)\)$/.exec(c.name);
    if (m) bad.set(m[1], (bad.get(m[1]) || []).concat(c.name.replace(/ \(.*\)$/, '')));
  }
  const cells = ys.map((yv) => xs.map((xv) => {
    const r = runs.find((q) => key(q.values[x]) === key(xv) && key(q.values[y]) === key(yv));
    if (!r) return null;
    const v = r.ok && r.metrics ? r.metrics[metric] : undefined;
    const has = typeof v === 'number' && isFinite(v);
    const why = !r.ok ? 'the run failed: ' + (r.error || '') : r.verdict === 'fail' ? (r.failed || []).join(', ') + ' short of what ' + ((r.failed || []).length === 1 ? 'it needs' : 'they need')
      : bad.has(r.label) ? 'check failed: ' + bad.get(r.label).join(', ') : '';
    return { index: r.index, value: has ? v : undefined, level: has && max > min ? Math.min(4, Math.floor(5 * (v - min) / (max - min))) : 0, fail: !!why, why };
  }));
  return { xs, ys, min, max, cells };
}

const pageFunctions = () => [periodNs, periods, worstRun, sweepGrid].map(String).join('\n');

module.exports = { periodNs, periods, worstRun, sweepGrid, pageFunctions };
