/* global periods, worstRun, sweepGrid */
(function pageScript() {
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
  const post = (m) => { if (vscode) vscode.postMessage(m); };
  const $ = (id) => document.getElementById(id);
  const NS = 'http://www.w3.org/2000/svg';
  /* periodNs, periods and worstRun of lib/analysis/perfchart.js are put here when the page is made */
  const saved = (vscode && vscode.getState()) || {};
  const S = { data: null, metric: saved.metric || '', x: saved.x || '', hist: saved.hist || '', time: saved.time || '', time2: saved.time2 || '', lines: saved.lines || '', fix: saved.fix || {} };
  const keep = () => vscode && vscode.setState({ metric: S.metric, x: S.x, hist: S.hist, time: S.time, time2: S.time2, lines: S.lines, fix: S.fix });

  for (const id of ['rerun', 'stop', 'csv', 'reveal', 'compare', 'report']) $(id).addEventListener('click', () => post({ type: 'command', command: id }));

  const el = (tag, attrs, text) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v !== undefined && v !== null) e.setAttribute(k, v);
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const sv = (tag, attrs, text) => {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v !== undefined && v !== null) e.setAttribute(k, v);
    if (text !== undefined) e.textContent = text;
    return e;
  };

  /** Numbers for people: 1,234 / 12.3K / 0.873, units added by the caller. */
  const num = (v, digits) => {
    if (typeof v !== 'number' || !isFinite(v)) return '–';
    const a = Math.abs(v);
    if (a >= 1e6) return (v / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
    if (a >= 1e4) return (v / 1e3).toFixed(a >= 1e5 ? 0 : 1) + 'K';
    if (a >= 100 || Number.isInteger(v)) return Math.round(v).toLocaleString('en-US');
    return v.toFixed(digits === undefined ? (a >= 10 ? 1 : a >= 1 ? 2 : 3) : digits);
  };
  /** Whole numbers in full (tables): 10,420. */
  const full = (v) => (typeof v === 'number' && isFinite(v) ? (Math.abs(v) >= 100 || Number.isInteger(v) ? Math.round(v).toLocaleString('en-US') : v.toFixed(Math.abs(v) >= 10 ? 1 : 2)) : '–');
  const pct = (v) => (typeof v === 'number' ? (v * 100).toFixed(v >= 0.995 || v < 0.1 ? 1 : 0) + '%' : '–');
  const unitOf = (m) => (/MBps$/.test(m) ? 'MB/s' : /Rate$|Utilization$/.test(m) ? '%' : /Ns(\.|$)/.test(m) || /latency|service|wait/i.test(m) ? 'ns' : '');
  const showMetric = (m, v) => (unitOf(m) === '%' ? pct(v) : full(v) + (unitOf(m) ? ' ' + unitOf(m) : ''));
  const prettyMetric = (m) => m.replace(/^initiators\./, '').replace(/^memories\./, '').replace(/^buses\./, '')
    .replace('.bandwidthMBps', ' bandwidth').replace('.latencyNs.', ' latency ').replace('.serviceNs.', ' service ')
    .replace('.dataBusUtilization', ' data bus use').replace('.rowHitRate', ' row hit rate').replace('.waitNs.', ' wait ')
    .replace('.requestUtilization', ' request channel use').replace('.responseUtilization', ' response channel use');

  const tip = $('tip');
  const showTip = (host, x, y, head, rows) => {
    tip.replaceChildren();
    tip.appendChild(el('div', { class: 'h' }, head));
    for (const r of rows) {
      const d = el('div', { class: 'r' });
      if (r.k) d.appendChild(el('span', { class: 'key ' + r.k }));
      d.appendChild(el('b', {}, r.v));
      d.appendChild(el('span', {}, r.label));
      tip.appendChild(d);
    }
    tip.hidden = false;
    const hb = host.getBoundingClientRect();
    const tw = tip.offsetWidth;
    let left = hb.left + x + 14;
    if (left + tw > window.innerWidth - 8) left = hb.left + x - tw - 14;
    tip.style.left = Math.max(8, left) + 'px';
    tip.style.top = Math.max(8, hb.top + y - 10) + 'px';
  };
  const hideTip = () => { tip.hidden = true; };

  function setState(kind, text) {
    $('state').className = 'status ' + kind;
    $('state-t').textContent = text;
  }

  function stat(label, value, sub) {
    const d = el('div', { class: 'stat' });
    d.appendChild(el('div', { class: 'stat-label' }, label));
    d.appendChild(el('div', { class: 'stat-value' }, value));
    if (sub) d.appendChild(el('div', { class: 'stat-sub' }, sub));
    return d;
  }

  const short = (s) => (s.length > 110 ? s.slice(0, 108) + '…' : s);

  function table(head, rows, opts) {
    const t = el('table', { class: 'data', 'aria-label': (opts && opts.label) || '' });
    const tr = el('tr');
    head.forEach((h) => tr.appendChild(el('th', { class: h.num ? 'num' : '' }, h.t)));
    t.appendChild(el('thead')).appendChild(tr);
    const tb = t.appendChild(el('tbody'));
    for (const r of rows) {
      const row = el('tr', { class: r.cls || '' });
      r.cells.forEach((c, i) => {
        const td = el('td', { class: head[i].num ? 'num' : '' });
        if (c instanceof Node) td.appendChild(c); else td.textContent = c;
        row.appendChild(td);
      });
      tb.appendChild(row);
    }
    return t;
  }

  const hscroll = (node) => { const w = el('div', { class: 'hscroll' }); w.appendChild(node); return w; };
  const bytesText = (v) => (v >= 1048576 ? num(v / 1048576) + ' MiB' : v >= 1024 ? num(v / 1024) + ' KiB' : full(v) + ' B');

  function meter(frac) {
    const box = el('div', { class: 'meterbox' });
    const m = box.appendChild(el('div', { class: 'meter' }));
    m.style.width = Math.max(0, Math.min(100, frac * 100)) + '%';
    return box;
  }

  /* ---------------- one experiment */

  function renderRun(d) {
    const s = d.summary;
    $('desc').textContent = 'One run of ' + (d.platform || 'the platform') + '.';
    const st = $('stats');
    st.replaceChildren();
    st.appendChild(stat('Simulated time', num(s.simTimeNs / 1000) + ' µs', s.complete ? 'all generators done' : 'incomplete'));
    // Every memory counts: the total bandwidth, the busiest data bus, the hit rate over all accesses.
    const mems = s.memories;
    if (mems.length === 1) {
      const mem = mems[0];
      st.appendChild(stat('DRAM bandwidth', full(mem.bandwidthMBps) + ' MB/s', mem.label));
      st.appendChild(stat('Data bus use', pct(mem.dataBusUtilization), 'time moving data'));
      st.appendChild(stat('Row hit rate', pct(mem.rowHitRate), full(mem.rowConflicts) + ' conflicts'));
    } else if (mems.length > 1) {
      const sum = (f) => mems.reduce((a, m) => a + (m[f] || 0), 0);
      const busiest = mems.reduce((a, m) => ((m.dataBusUtilization || 0) > (a.dataBusUtilization || 0) ? m : a), mems[0]);
      const accesses = sum('rowHits') + sum('rowMisses') + sum('rowConflicts');
      st.appendChild(stat('DRAM bandwidth', full(sum('bandwidthMBps')) + ' MB/s', mems.map((m) => m.label + ' ' + full(m.bandwidthMBps)).join(' · ')));
      st.appendChild(stat('Data bus use', pct(busiest.dataBusUtilization), 'busiest: ' + busiest.label));
      st.appendChild(stat('Row hit rate', pct(accesses ? sum('rowHits') / accesses : 0), full(sum('rowConflicts')) + ' conflicts, ' + mems.length + ' memories'));
    }
    // What the memories draw, when their model works it out (DRAMSys with DRAMPower).
    if (s.power) {
      st.appendChild(stat('DRAM power', full(s.power.mW) + ' mW', (s.power.pJPerBit !== null ? num(s.power.pJPerBit) + ' pJ a bit moved' : 'nothing moved') + (s.power.memories > 1 ? ', ' + s.power.memories + ' memories' : '')));
    }
    // The busiest bus channel: where a bus limits the traffic.
    let busiest = null;
    for (const b of s.buses) {
      const chans = b.topology === 'crossbar' || b.channelMode === 'axi'
        ? [...Object.entries(b.channels.request).map(([n, u]) => [b.label + ' request ' + n, u]), ...Object.entries(b.channels.response).map(([n, u]) => [b.label + ' response ' + n, u])]
        : [[b.label + ' request channel', b.requestUtilization], [b.label + ' response channel', b.responseUtilization]];
      for (const [text, u] of chans) if (!busiest || u > busiest.u) busiest = { u, text };
    }
    if (busiest) st.appendChild(stat('Busiest bus channel', pct(busiest.u), busiest.text));
    // What the masters need (min_required_mbps or rate_mbps, max_latency_ns, buffer_bytes): how many get it.
    const asked = s.initiators.filter((g) => g.check && g.check !== 'none');
    const failing = asked.filter((g) => g.check === 'fail');
    if (asked.length) {
      const tile = stat('Requirements', failing.length ? failing.length + ' of ' + asked.length + ' fail' : 'all ' + asked.length + ' met',
        failing.length ? failing.map((g) => g.label).join(', ') : 'every master gets what it needs');
      tile.classList.add(failing.length ? 'bad' : 'good');
      st.appendChild(tile);
    }

    const body = $('body');
    body.replaceChildren();
    body.appendChild(el('h2', {}, 'Initiators'));
    const maxBw = Math.max(1, ...s.initiators.map((g) => g.bandwidthMBps || 0));
    // Failed accesses (no target at the address, ...) moved no data: a column only when there are some.
    const anyFailed = s.initiators.some((g) => g.errors > 0);
    // Lag: how late the generator was with an access because max_outstanding was full; it is not in the latency.
    const anyLag = s.initiators.some((g) => g.lagMax > 0);
    const check = (g) => {
      if (!g.check || g.check === 'none') return '–';
      const c = el('span', { class: 'verdict ' + (g.check === 'fail' ? 'failc' : 'pass'), title: g.check === 'fail' ? g.reasons.join('\n') : 'Gets what it needs' }, g.check === 'fail' ? 'FAIL' : 'PASS');
      return c;
    };
    body.appendChild(hscroll(table(
      [{ t: 'Initiator' }, ...(asked.length ? [{ t: 'Check' }] : []), { t: 'Reads', num: 1 }, { t: 'Writes', num: 1 }, ...(anyFailed ? [{ t: 'Failed', num: 1 }] : []), ...(asked.length ? [{ t: 'Needs MB/s', num: 1 }] : []), { t: 'MB/s', num: 1 }, { t: '' }, { t: 'Mean ns', num: 1 }, { t: 'p50 ns', num: 1 }, { t: 'p99 ns', num: 1 }, { t: 'Max ns', num: 1 }, ...(anyLag ? [{ t: 'Lag p99 ns', num: 1 }, { t: 'Lag max ns', num: 1 }] : [])],
      s.initiators.map((g) => ({ cls: g.errors > 0 ? 'fail' : '', cells: [g.label, ...(asked.length ? [check(g)] : []), full(g.reads), full(g.writes), ...(anyFailed ? [full(g.errors || 0)] : []), ...(asked.length ? [g.requiredMBps ? full(g.requiredMBps) : '–'] : []), full(g.bandwidthMBps), meter((g.bandwidthMBps || 0) / maxBw), full(g.mean), full(g.p50), full(g.p99), full(g.max), ...(anyLag ? [full(g.lagP99), full(g.lagMax)] : [])] })),
      { label: 'Initiators' })));
    // What a master's own buffer did.
    // The table shows a shortfall of bandwidth already (Needs MB/s next to MB/s): only the other reasons are spelled out.
    for (const g of failing) {
      const other = g.reasons.filter((r) => !/^got .* MB\/s it needs$/.test(r));
      if (other.length) body.appendChild(el('p', { class: 'note failc' }, g.label + ': ' + other.join('; ') + '.'));
    }
    for (const g of s.initiators.filter((x) => x.buffer)) {
      const b = g.buffer;
      const sink = b.kind === 'sink';
      body.appendChild(el('p', { class: 'note' }, g.label + ' buffer: ' + bytesText(b.bytes) + ', ' + (sink ? 'emptied' : 'filled') + ' at ' + full(b.rateMBps) + ' MB/s; level '
        + bytesText(b.minBytes) + ' to ' + bytesText(b.maxBytes) + '; ' + (b.events ? (sink ? 'ran empty ' : 'overflowed ') + full(b.events) + ' times, ' + num(b.badNs / 1000) + ' µs in all' : (sink ? 'never ran empty' : 'never overflowed')) + '.'));
    }

    // perf 1.10.0: caches between masters and what is behind them.
    if (s.caches && s.caches.length) body.appendChild(cachesTable(s.caches));
    // perf 1.12.0: address translations between masters and the bus.
    if (s.translations && s.translations.length) body.appendChild(translationsTable(s.translations));
    // perf 1.9.0: masters that work in jobs (frames), released by a period or by other masters' jobs.
    if (s.initiators.some((g) => g.jobs)) body.appendChild(jobsTable(s.initiators.filter((g) => g.jobs), s.jobBlame));

    if (s.attribution && s.attribution.length) body.appendChild(whereTime(s, failing));

    const withHist = s.initiators.filter((g) => g.histogram);
    if (withHist.length) {
      if (!withHist.some((g) => g.label === S.hist)) S.hist = withHist[0].label;
      const row = el('div', { class: 'row' });
      const lab = row.appendChild(el('label', {}, 'Latency histogram of '));
      const sel = lab.appendChild(el('select', { 'aria-label': 'Initiator' }));
      for (const g of withHist) { const o = sel.appendChild(el('option', { value: g.label }, g.label)); if (g.label === S.hist) o.selected = true; }
      sel.addEventListener('change', () => { S.hist = sel.value; keep(); renderRun(S.data); });
      body.appendChild(row);
      const g = withHist.find((x) => x.label === S.hist);
      body.appendChild(histogram(g));
    }

    // Over time (perf 1.5.0): one master's or memory's MB/s, or one bus channel's use, in each bin of the run.
    const tracks = [];
    for (const g of s.initiators) if (g.series && g.series.length) tracks.push({ key: 'm:' + g.label, name: g.label + ' (MB/s)', values: g.series, unit: 'MB/s', ref: g.requiredMBps || 0, accesses: (g.reads || 0) + (g.writes || 0), bytes: g.bytes || 0, until: g.lastDoneNs || 0 });
    for (const b of s.buses) {
      if (!b.series) continue;
      for (const [dir, word] of [['request', 'request'], ['response', 'response']]) {
        for (const [ch, v] of Object.entries(b.series[dir] || {})) {
          tracks.push({ key: 'b:' + b.label + ':' + dir + ':' + ch, name: b.label + ' ' + word + ' channel' + (ch === 'shared' ? '' : ' ' + ch) + ' (use)', values: v.map((x) => x * 100), unit: '%', top: 100 });
        }
      }
    }
    for (const m of s.memories) if (m.series && m.series.length) tracks.push({ key: 'd:' + m.label, name: m.label + ' (MB/s)', values: m.series, unit: 'MB/s', ref: 0 });
    // perf 1.15.0: how full a master's own buffer is (the lowest of a sink, the highest of a source, in each bin).
    for (const g of s.initiators) {
      const lv = g.buffer && g.buffer.level;
      if (lv && lv.some((x) => x !== null)) tracks.push({ key: 'f:' + g.label, name: g.label + ' buffer (' + (g.buffer.kind === 'sink' ? 'lowest' : 'highest') + ' fill)', values: lv.map((x) => (x === null ? 0 : x * 100)), unit: '%', top: 100 });
    }
    if (tracks.length && s.binNs > 0) {
      if (!tracks.some((t) => t.key === S.time)) S.time = tracks[0].key;
      const row = el('div', { class: 'row' });
      const lab = row.appendChild(el('label', {}, 'Over time: '));
      const sel = lab.appendChild(el('select', { 'aria-label': 'What to show over time' }));
      for (const t of tracks) { const o = sel.appendChild(el('option', { value: t.key }, t.name)); if (t.key === S.time) o.selected = true; }
      sel.addEventListener('change', () => { S.time = sel.value; keep(); renderRun(S.data); });
      // A second one under it, on the same time axis: what else went on when the first went wrong.
      const lab2 = row.appendChild(el('label', {}, ' Compare with: '));
      const sel2 = lab2.appendChild(el('select', { 'aria-label': 'A second chart over the same time' }));
      sel2.appendChild(el('option', { value: '' }, 'nothing'));
      for (const t of tracks) { if (t.key === S.time) continue; const o = sel2.appendChild(el('option', { value: t.key }, t.name)); if (t.key === S.time2) o.selected = true; }
      sel2.addEventListener('change', () => { S.time2 = sel2.value; keep(); renderRun(S.data); });
      body.appendChild(row);
      const track = tracks.find((t) => t.key === S.time);
      const other = S.time2 && S.time2 !== S.time ? tracks.find((t) => t.key === S.time2) : null;
      // Against what it needs: the difference in each window. Without a requirement, or beside a second chart
      // (the two must share the time axis): the value over time.
      if (other) {
        const pair = body.appendChild(el('div', { class: 'timepair' }));
        pair.appendChild(el('div', { class: 'note pairname' }, track.name));
        pair.appendChild(timeChart(track, s));
        pair.appendChild(el('div', { class: 'note pairname' }, other.name));
        pair.appendChild(timeChart(other, s));
      } else body.appendChild(track.ref ? needsChart(track, s) : timeChart(track, s));
    }

    const two = el('div', { class: 'twocol' });
    const left = two.appendChild(el('div'));
    const right = two.appendChild(el('div'));
    left.appendChild(el('h2', {}, 'Memory'));
    // The model (dramsys_ctrl) goes under the name in small type and refused accesses in a column of
    // their own, only when there are some: in the name they pushed the last columns out of sight.
    const anyRejected = s.memories.some((m) => m.rejected > 0);
    // A model that does not count row conflicts and refreshes (DRAMSys) has no use for the two columns, and the table is wide enough.
    const countsRows = s.memories.some((m) => !m.model || m.rowConflicts > 0 || m.refreshes > 0);
    const memName = (m) => {
      if (!m.model) return m.label;
      const d = el('div');
      d.appendChild(el('div', {}, m.label));
      d.appendChild(el('div', { class: 'model' }, m.model));
      return d;
    };
    left.appendChild(el('div', { class: 'hscroll' })).appendChild(table([{ t: 'Memory' }, ...(anyRejected ? [{ t: 'Rejected', num: 1 }] : []), { t: 'MB/s', num: 1 }, { t: 'Data bus', num: 1 }, { t: 'Row hits', num: 1 }, { t: 'Misses', num: 1 }, ...(countsRows ? [{ t: 'Conflicts', num: 1 }, { t: 'Refreshes', num: 1 }] : []), { t: 'Service p99 ns', num: 1 }, ...(s.power ? [{ t: 'Power mW', num: 1 }, { t: 'pJ/bit', num: 1 }] : [])],
      s.memories.map((m) => ({ cls: m.rejected > 0 ? 'fail' : '', cells: [memName(m), ...(anyRejected ? [full(m.rejected || 0)] : []), full(m.bandwidthMBps), pct(m.dataBusUtilization), full(m.rowHits), full(m.rowMisses), ...(countsRows ? [full(m.rowConflicts), full(m.refreshes)] : []), full(m.serviceP99), ...(s.power ? [m.power ? full(m.power.mW) : '–', m.power && m.power.pJPerBit !== null ? num(m.power.pJPerBit) : '–'] : [])] })), { label: 'Memories' }));
    // perf 1.15.0: what turning the data bus round between reads and writes cost, and waits for tCCD_L.
    for (const x of s.memories) {
      if (!(x.turnarounds > 0 || x.groupWaits > 0)) continue;
      const span = s.window ? s.window.untilNs - s.window.fromNs : 0;
      left.appendChild(el('p', { class: 'note setup' }, x.label + ': '
        + (x.turnarounds > 0 ? 'the data bus turned round ' + full(x.turnarounds) + ' times between reads and writes, ' + full(x.turnaroundNs / 1000) + ' µs of gaps in all' + (span > 0 ? ' (' + pct(x.turnaroundNs / span) + ' of the time)' : '') : '')
        + (x.turnarounds > 0 && x.groupWaits > 0 ? '; ' : '') + (x.groupWaits > 0 ? full(x.groupWaits) + ' column commands waited for tCCD_L after one to the same bank group' : '') + '.'));
    }
    for (const x of s.memories) if (x.powerNote) left.appendChild(el('p', { class: 'note setup' }, x.label + ': no power, ' + x.powerNote + '.'));
    if (s.power) {
      left.appendChild(el('p', { class: 'note setup' }, 'Power: the average over the simulated time, from the currents and voltages of the memory specification (DRAMPower), with the idle time in it; pJ/bit is the energy divided by the bits moved, so a memory that is mostly idle reads high. The models carry no data: the data lines are taken to toggle '
        + (s.memories.find((x) => x.power && x.power.toggling !== null) ? Math.round(100 * s.memories.find((x) => x.power && x.power.toggling !== null).power.toggling) + '% of the time' : 'half of the time') + ' (data_toggling).'));
    }
    // What each model ran, under the table where it may wrap: in the name it would push the columns out.
    const size = (b) => (b >= 2 ** 30 ? +(b / 2 ** 30).toFixed(2) + ' GiB' : +(b / 2 ** 20).toFixed(1) + ' MiB');
    for (const m of s.memories) {
      const u = m.setup;
      if (!u) continue;
      const parts = [u.part, u.config ? 'config ' + u.config : '', u.bytes ? size(u.bytes) : '',
        u.maxMBps ? 'at most ' + full(u.maxMBps) + ' MB/s' + (m.bandwidthMBps ? ' (' + pct(m.bandwidthMBps / u.maxMBps) + ' used)' : '') : ''].filter(Boolean);
      left.appendChild(el('p', { class: 'note setup' }, m.label + ': ' + parts.join(' · ')));
    }
    right.appendChild(el('h2', {}, 'Buses'));
    // A crossbar has a channel per target and per initiator: its row shows the busiest, the channels follow.
    const brows = [];
    const inter = [];
    const bursts = [];
    const crossings = [];
    for (const b of s.buses) {
      // ... and with AXI channels each has a read and a write lane.
      const axi = b.channelMode === 'axi';
      const xb = b.topology === 'crossbar' || axi;
      brows.push({ cells: [b.label, (b.topology === 'crossbar' ? 'crossbar' : 'shared') + (axi ? ', AXI' : '') + (b.ordering === 'id' ? ', in order by id' : ''), pct(b.requestUtilization), pct(b.responseUtilization)] });
      if (b.interleave) inter.push(b.label + ': ' + b.interleave);
      if (b.bursts) bursts.push(b.label + ': ' + b.bursts);
      // Crossing from a bus with another clock or width (perf 1.13.0), when the bus charges for it.
      // Buses that cross alike share a line.
      const alike = new Map();
      for (const x of b.bridges || []) {
        const what = [x.clockMhz !== b.clockMhz ? full(x.clockMhz) + ' \u2192 ' + full(b.clockMhz) + ' MHz' : '', x.dataBytes !== b.dataBytes ? x.dataBytes + ' \u2192 ' + b.dataBytes + ' bytes a beat' : ''].filter(Boolean).join(', ');
        const k = what + '|' + full(x.meanNs) + '|' + (x.fifo || 0);
        if (!alike.has(k)) alike.set(k, { what, ns: x.meanNs, from: [], accesses: 0, fifo: x.fifo || 0, held: 0, full: 0, fill: 0 });
        const g = alike.get(k);
        g.from.push(x.from); g.accesses += x.accesses;
        // A FIFO between the clocks (perf 1.14.0): how often it was full, of the fullest one.
        g.held += x.held || 0; g.full = Math.max(g.full, x.fullShare || 0); g.fill = Math.max(g.fill, x.maxFill || 0);
      }
      for (const g of alike.values()) {
        crossings.push(g.from.join(', ') + ' \u2192 ' + b.label + ' (' + g.what + '): ' + full(g.accesses) + ' accesses, ' + full(g.ns) + ' ns more each' +
          (g.fifo ? '; a FIFO of ' + g.fifo + (g.held ? ', full ' + pct(g.full) + ' of the time, ' + full(g.held) + ' requests held back' : ', never full (at most ' + g.fill + ' in it)') : ''));
      }
      if (!xb) continue;
      const rq = Object.entries(b.channels.request), rs = Object.entries(b.channels.response);
      for (let i = 0; i < Math.max(rq.length, rs.length); i++) {
        brows.push({ cls: 'sub', cells: ['', '',
          rq[i] ? rq[i][0] + ' ' + pct(rq[i][1]) : '', rs[i] ? rs[i][0] + ' ' + pct(rs[i][1]) : ''] });
      }
    }
    right.appendChild(el('div', { class: 'hscroll' })).appendChild(table([{ t: 'Bus' }, { t: 'Topology' }, { t: 'Request channel', num: 1 }, { t: 'Response channel', num: 1 }], brows, { label: 'Buses' }));
    for (const text of inter) right.appendChild(el('p', { class: 'note setup' }, 'Interleaved: ' + text));
    for (const text of bursts) right.appendChild(el('p', { class: 'note setup' }, 'Bursts: ' + text));
    for (const text of crossings) right.appendChild(el('p', { class: 'note setup' }, 'Crossing: ' + text));
    body.appendChild(two);

    // Per master on each bus: the QoS settings (at_bus masters) and what they did.
    // Accesses answered with an error (perf 1.3.0 counts them apart) moved no data: a column only when there are some.
    const anyMasterFailed = s.buses.some((b) => (b.masters || []).some((m) => m.failed > 0));
    const mf = (v) => (anyMasterFailed ? [v] : []);
    // Accesses cut into bursts, and responses held for their order (perf 1.11.0): columns only when a bus does that.
    const anyCut = s.buses.some((b) => (b.masters || []).some((m) => m.pieces > 0));
    const anyOrder = s.buses.some((b) => b.ordering === 'id');
    const extra = (m) => [...(anyCut ? [m && m.split ? (m.pieces / m.split).toFixed(1) : '–'] : []), ...(anyOrder ? [m ? full(m.orderHeld) : '–', m && m.orderHeld ? full(m.orderWaitNs) : '–'] : [])];
    const mrows = [];
    let anyQos = false;
    for (const b of s.buses) {
      if (b.masters && b.masters.length) {
        for (const m of b.masters) {
          anyQos = anyQos || !!m.qos;
          mrows.push({ cls: m.failed > 0 ? 'fail' : '', cells: [b.label, m.label, m.qos || '–', ...mf(full(m.failed || 0)), full(m.bandwidthMBps), full(m.waitP99), full(m.responseWaitP99),
            m.grants ? pct(m.urgentGrants / m.grants) : '–', full(m.limitedGrants), ...extra(m)] });
        }
      } else {
        // Statistics from perf 1.0.0: only the arbitration wait.
        for (const [who, w] of Object.entries(b.waitNs)) mrows.push({ cells: [b.label, who, '–', ...mf('–'), '–', full(w.p99), '–', '–', '–', ...extra(null)] });
      }
    }
    body.appendChild(el('h2', {}, 'Masters on each bus'));
    body.appendChild(el('p', { class: 'note' }, anyQos
      ? 'QoS is the bus\'s masters setting. Reserved share: grants made within min_mbps (they go first). Held by limit: grants that waited for max_mbps.'
      : 'Set QoS per master with the bus\'s "masters" parameter, e.g. "display: priority=3 min_mbps=6000; cpu: max_mbps=8000".'));
    // A long table: it scrolls in its own box, so its header can stay in view without covering a row.
    const wrap = body.appendChild(el('div', { class: 'hscroll vscroll', tabindex: '0' }));
    wrap.appendChild(table([{ t: 'Bus' }, { t: 'Master' }, { t: 'QoS' }, ...(anyMasterFailed ? [{ t: 'Failed', num: 1 }] : []), { t: 'MB/s', num: 1 }, { t: 'Req. wait p99 ns', num: 1 },
      { t: 'Resp. wait p99 ns', num: 1 }, { t: 'Reserved share', num: 1 }, { t: 'Held by limit', num: 1 },
      ...(anyCut ? [{ t: 'Bursts an access', num: 1 }] : []), ...(anyOrder ? [{ t: 'Held for order', num: 1 }, { t: 'Order wait ns', num: 1 }] : [])], mrows, { label: 'Masters on each bus' }));
  }

  /** Columns per latency bucket (1-2-5 edges), one hue: the count is a magnitude. */
  function histogram(g) {
    const h = g.histogram;
    const box = el('div', { class: 'chart' });
    box.appendChild(el('p', { class: 'ttl' }, 'Latency of ' + g.label));
    box.appendChild(el('p', { class: 'sub' }, num(g.reads + g.writes) + ' accesses; p50 ' + num(g.p50) + ' ns, p99 ' + num(g.p99) + ' ns'));
    const W = chartWidth(), H = 200, L = 48, R = 12, T = 10, B = 34;
    const svg = box.appendChild(sv('svg', { viewBox: `0 0 ${W} ${H}`, width: W, role: 'img', 'aria-label': 'Latency histogram of ' + g.label }));
    // Only the buckets from the first to the last one used.
    let lo0 = h.counts.findIndex((c) => c > 0);
    if (lo0 < 0) lo0 = 0;
    let hi0 = h.counts.length - 1;
    while (hi0 > lo0 && h.counts[hi0] === 0) hi0--;
    const counts = h.counts.slice(lo0, hi0 + 1);
    const edges = h.upperNs.slice(lo0, hi0 + 1);
    const lowOf = (i) => (i + lo0 === 0 ? 0 : h.upperNs[i + lo0 - 1]);
    const lastOpen = hi0 === h.counts.length - 1;
    const n = counts.length;
    const top = Math.max(1, ...counts);
    const step = niceStep(top / 4);
    const yMax = Math.ceil(top / step) * step;
    const y = (v) => T + (H - T - B) * (1 - v / yMax);
    const ax = svg.appendChild(sv('g', { class: 'axis' }));
    for (let v = 0; v <= yMax + 1e-9; v += step) {
      ax.appendChild(sv('line', { class: v === 0 ? 'baseline' : 'gridline', x1: L, x2: W - R, y1: y(v), y2: y(v) }));
      ax.appendChild(sv('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, num(v)));
    }
    const band = (W - L - R) / n;
    const bw = Math.min(24, band - 2);
    counts.forEach((c, i) => {
      const lo = lowOf(i);
      const hi = edges[i];
      const x = L + band * i + (band - bw) / 2;
      const yy = y(c);
      const hgt = Math.max(0, y(0) - yy);
      const r = Math.min(4, hgt / 2, bw / 2);
      const p = sv('path', { class: 'bar', tabindex: '0', d: `M${x},${y(0)}V${yy + r}Q${x},${yy} ${x + r},${yy}H${x + bw - r}Q${x + bw},${yy} ${x + bw},${yy + r}V${y(0)}Z` });
      const open = lastOpen && i === n - 1;
      const head = (open ? '≥ ' + num(lo) : num(lo) + '–' + num(hi)) + ' ns';
      const show = () => {
        const sb = svg.getBoundingClientRect();
        const bb = box.getBoundingClientRect();
        showTip(box, sb.left - bb.left + (x + bw / 2) * sb.width / W, sb.top - bb.top + yy * sb.height / H, head, [{ v: num(c), label: 'accesses' }]);
      };
      p.addEventListener('pointerenter', show);
      p.addEventListener('focus', show);
      p.addEventListener('pointerleave', hideTip);
      p.addEventListener('blur', hideTip);
      svg.appendChild(p);
      if (band >= 44 || i % 2 === 0) svg.appendChild(sv('text', { class: 'lbl', x: L + band * i + band / 2, y: H - B + 16, 'text-anchor': 'middle' }, open ? '≥' + num(lo) : num(lo) + '–' + num(hi)));
    });
    svg.appendChild(sv('text', { class: 'lbl', x: (L + W - R) / 2, y: H - 4, 'text-anchor': 'middle' }, 'latency, ns'));
    return box;
  }

  /** Chart width in CSS pixels, so the text keeps its size: the content column less the chart's padding. */
  /**
   * One quantity over the run: a thin line with a light wash under it, what it needs as a quiet dashed
   * reference line that ends in its name and number, and a soft red wash where it got less than that.
   */
  let chartSeq = 0;
  function timeChart(t, s) {
    const box = el('div', { class: 'chart' });
    // A master with few accesses would show as a spike per access: its points are widened until each
    // holds about four accesses (but at least six points stay), so that the line can be read against what it needs.
    let bin = s.binNs;
    let values = t.values;
    const end = t.values.length * s.binNs; // where the last point ends, whatever its width
    if (t.accesses) {
      let k = 1;
      while (t.values.length / (k * 2) >= 6 && t.accesses / (t.values.length / k) < 4) k *= 2;
      if (k > 1) {
        values = [];
        for (let i = 0; i < t.values.length; i += k) { const part = t.values.slice(i, i + k); values.push(part.reduce((a, b) => a + b, 0) / part.length); }
        bin *= k;
      }
    }
    const n = values.length;
    const peak = Math.max(0, ...values);
    const mean = t.values.length ? t.values.reduce((a, b) => a + b, 0) / t.values.length : 0;
    // Within 5 % counts as getting it: a slow master's points hold only a few accesses each.
    const short = t.ref ? values.filter((v) => v < t.ref * 0.95).length : 0;
    const title = t.name.replace(/ \((MB\/s|use)\)$/, '');
    box.appendChild(el('p', { class: 'ttl' }, title + ' over time'));
    box.appendChild(el('p', { class: 'sub' }, 'Averaged over ' + num(bin / 1000) + ' µs at a time. Highest ' + full(peak) + ' ' + t.unit + ', average ' + full(mean) + ' ' + t.unit
      + (t.ref ? (short ? '; clearly below what it needs ' + Math.round(100 * short / n) + '% of the time (the gap is shaded).' : '; never clearly below what it needs.') : '.')));
    const W = chartWidth(), H = 210, L = 56, R = 16, T = 14, B = 34;
    const svg = box.appendChild(sv('svg', { viewBox: `0 0 ${W} ${H}`, width: W, role: 'img', 'aria-label': t.name + ' over time' }));
    const top = Math.max(t.top || 0, peak, (t.ref || 0) * 1.15, 1e-9);
    const step = niceStep(top / 4);
    const yMax = Math.ceil(top / step - 1e-9) * step;
    const y = (v) => T + (H - T - B) * (1 - v / yMax);
    const total = Math.max(end, s.simTimeNs || 0);
    const x = (ns) => L + (W - L - R) * (ns / total);
    const mid = (i) => Math.min(end, (i + 0.5) * bin); // a point sits in the middle of its time
    const ax = svg.appendChild(sv('g', { class: 'axis' }));
    for (let v = 0; v <= yMax + 1e-9; v += step) {
      ax.appendChild(sv('line', { class: v === 0 ? 'baseline' : 'gridline', x1: L, x2: W - R, y1: y(v), y2: y(v) }));
      ax.appendChild(sv('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, num(v)));
    }
    const xs = niceStep(total / 1000 / 8);
    for (let u = 0; u * 1000 <= total + 1e-6; u += xs) ax.appendChild(sv('text', { x: x(u * 1000), y: H - B + 16, 'text-anchor': 'middle' }, num(u)));
    ax.appendChild(sv('text', { x: (L + W - R) / 2, y: H - 4, 'text-anchor': 'middle' }, 'time, µs'));
    // What the rates are measured over: the warm-up and the tail are shaded.
    const w = s.window;
    if (w) {
      if (w.fromNs > 0) svg.appendChild(sv('rect', { class: 'outside', x: x(0), y: T, width: Math.max(0, x(w.fromNs) - x(0)), height: H - T - B }));
      if (w.untilNs < total) svg.appendChild(sv('rect', { class: 'outside', x: x(w.untilNs), y: T, width: Math.max(0, x(total) - x(w.untilNs)), height: H - T - B }));
    }
    if (!n) return box;
    // The line runs through the middle of each stretch of time, and out to both edges of the run.
    const pts = values.map((v, i) => [x(mid(i)), y(v)]);
    const path = 'M' + x(0).toFixed(1) + ',' + pts[0][1].toFixed(1) + pts.map((p) => 'L' + p[0].toFixed(1) + ',' + p[1].toFixed(1)).join('') + 'L' + x(end).toFixed(1) + ',' + pts[n - 1][1].toFixed(1);
    const under = path + 'L' + x(end).toFixed(1) + ',' + y(0) + 'L' + x(0).toFixed(1) + ',' + y(0) + 'Z';
    svg.appendChild(sv('path', { class: 'timearea', d: under }));
    if (t.ref) {
      // Short of what it needs: the band between the line and the reference, where the line is below it.
      // (The band under the reference, cut by everything above the line.)
      const id = 'vp-above-' + (++chartSeq);
      const defs = svg.appendChild(sv('defs'));
      const clip = defs.appendChild(sv('clipPath', { id }));
      clip.appendChild(sv('path', { d: path + 'L' + x(end).toFixed(1) + ',' + T + 'L' + x(0).toFixed(1) + ',' + T + 'Z' }));
      svg.appendChild(sv('rect', { class: 'short', 'clip-path': 'url(#' + id + ')', x: x(0), y: y(t.ref), width: x(end) - x(0), height: Math.max(0, y(0) - y(t.ref)) }));
      // The reference line: quiet, dashed, the full width, named where it ends.
      svg.appendChild(sv('line', { class: 'needs', x1: L, x2: W - R, y1: y(t.ref), y2: y(t.ref) }));
      svg.appendChild(sv('text', { class: 'needs-label', x: W - R - 4, y: y(t.ref) - 6, 'text-anchor': 'end' }, 'needs ' + full(t.ref) + ' ' + t.unit));
    }
    svg.appendChild(sv('path', { class: 'series c1', d: path }));
    if (n <= 24) for (const p of pts) svg.appendChild(sv('circle', { class: 'dot f1', cx: p[0], cy: p[1], r: 4 }));
    // Crosshair: snaps to the nearest stretch of time and reads out its value.
    const cross = svg.appendChild(sv('line', { class: 'cross', y1: T, y2: H - B, visibility: 'hidden' }));
    const mark = svg.appendChild(sv('circle', { class: 'dot f1', r: 4, visibility: 'hidden' }));
    const hit = svg.appendChild(sv('rect', { x: L, y: T, width: W - L - R, height: H - T - B, fill: 'transparent', tabindex: '0', 'aria-label': 'Values over time; use the arrow keys' }));
    let cur = -1;
    const at = (i) => {
      cur = Math.max(0, Math.min(n - 1, i));
      const p = pts[cur];
      cross.setAttribute('x1', p[0]); cross.setAttribute('x2', p[0]); cross.setAttribute('visibility', 'visible');
      mark.setAttribute('cx', p[0]); mark.setAttribute('cy', p[1]); mark.setAttribute('visibility', 'visible');
      const rows = [{ k: 'k1', v: full(values[cur]) + ' ' + t.unit, label: title }];
      if (t.ref) rows.push({ k: 'kref', v: full(t.ref) + ' ' + t.unit, label: 'needs' });
      const sb = svg.getBoundingClientRect();
      const bb = box.getBoundingClientRect();
      showTip(box, sb.left - bb.left + p[0] * sb.width / W, sb.top - bb.top + T * sb.height / H + 20, num(cur * bin / 1000) + '–' + num(Math.min(end, (cur + 1) * bin) / 1000) + ' µs', rows);
    };
    hit.addEventListener('pointermove', (e) => {
      const sb = svg.getBoundingClientRect();
      const px = (e.clientX - sb.left) * W / sb.width;
      at(Math.floor((px - x(0)) / Math.max(1e-9, x(bin) - x(0))));
    });
    hit.addEventListener('focus', () => at(cur < 0 ? 0 : cur));
    hit.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight') { at(cur + 1); e.preventDefault(); } if (e.key === 'ArrowLeft') { at(cur - 1); e.preventDefault(); } });
    const off = () => { cross.setAttribute('visibility', 'hidden'); mark.setAttribute('visibility', 'hidden'); hideTip(); };
    hit.addEventListener('pointerleave', off);
    hit.addEventListener('blur', off);
    return box;
  }

  /**
   * A master against what it needs: the measured time in a few periods (P1, P2, ...; not "windows", which
   * is the word for the measuring window), what it needs as the zero line, and for each period a bar for
   * how much more (up) or less (down, hatched) it got; a period within 5 % is OK.
   */
  function needsChart(t, s) {
    const box = el('div', { class: 'chart' });
    // The periods and what the master got in each are worked out by periods() of lib/analysis/perfchart.js:
    // only the measuring window, not past the master's own last access, 10 us each unless that is too many.
    const W = chartWidth(), H = 250, L = 64, R = 16, T = 30, B = 34;
    const { bin, t0, sparse, wins } = periods(t, s, Math.max(64, Math.floor((W - L - R) / 8)));
    const last = wins[wins.length - 1].to;
    const n = wins.length;
    const short = wins.filter((w) => w.state === 'short');
    const title = t.name.replace(/ \((MB\/s|use)\)$/, '');
    box.appendChild(el('p', { class: 'ttl' }, title + ' against what it needs'));
    const head = box.appendChild(el('div', { class: 'needshead' }));
    const pair = (k2, v) => { const sp = head.appendChild(el('span')); sp.appendChild(el('span', { class: 'nk' }, k2 + ' ')); sp.appendChild(el('b', {}, v)); };
    pair('NEEDS', full(t.ref) + ' ' + t.unit);
    pair('PERIOD', num(bin / 1000) + ' µs');
    const empty = wins.filter((w) => w.state === 'empty').length;
    const used = n - empty;
    // Far-apart accesses cannot be judged period by period: one access alone reads as far more than the need.
    if (sparse) pair('ACCESSES IN', used + ' of ' + n + ' periods (it needs one about every ' + num(t.bytes / t.accesses / t.ref) + ' µs)');
    else if (used) pair('MET', (100 * (used - short.length) / used).toFixed(short.length ? 1 : 0) + '% (' + (used - short.length) + ' of ' + used + ' periods)');
    if (!sparse) head.appendChild(el('span', { class: 'chipstate ' + (short.length ? 'bad' : 'good') }, short.length ? short.length + ' SHORT' : 'NEVER SHORT'));
    const svg = box.appendChild(sv('svg', { viewBox: `0 0 ${W} ${H}`, width: W, role: 'img', 'aria-label': title + ': what it got in each period against the ' + full(t.ref) + ' ' + t.unit + ' it needs' }));
    const span = Math.max(t.ref * 0.1, ...wins.map((w) => (w.state === 'empty' ? 0 : Math.abs(w.diff))));
    // The scale ends just past the largest difference, with a label on every other line when there are many.
    const fineStep = niceStep(span / 4);
    const yMax = Math.ceil(span / fineStep - 1e-9) * fineStep;
    const step = yMax / fineStep > 3 ? fineStep * 2 : fineStep;
    const zero = T + (H - T - B) / 2;
    const y = (d) => zero - (H - T - B) / 2 * 0.86 * (d / yMax);
    const slot = (W - L - R) / n;
    const x0 = (i) => L + slot * i;
    const sign = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + full(Math.abs(v));
    // The hatch of a shortfall: it does not rest on colour alone.
    const pid = 'vp-hatch-' + (++chartSeq);
    const defs = svg.appendChild(sv('defs'));
    const pat = defs.appendChild(sv('pattern', { id: pid, width: 8, height: 8, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }));
    pat.appendChild(sv('rect', { class: 'hatchbg', width: 8, height: 8 }));
    pat.appendChild(sv('line', { class: 'hatchline', x1: 0, y1: 0, x2: 0, y2: 8 }));
    const band = svg.appendChild(sv('rect', { class: 'winband', y: 8, height: H - B - 8, width: slot, visibility: 'hidden' }));
    const ax = svg.appendChild(sv('g', { class: 'axis' }));
    for (let d = -yMax; d <= yMax + 1e-9; d += step) {
      if (Math.abs(d) < 1e-9) continue;
      ax.appendChild(sv('line', { class: 'gridline', x1: L, x2: W - R, y1: y(d), y2: y(d) }));
      ax.appendChild(sv('text', { x: L - 8, y: y(d) + 4, 'text-anchor': 'end' }, sign(d)));
    }
    // With many periods only every few are named, and the time is written at those.
    const every = [1, 2, 5, 10, 20].find((e) => slot * e >= 44) || 20;
    for (let i = 0; i <= n; i += every) {
      if (i && slot * (n - i) < 76) continue;
      ax.appendChild(sv('text', { x: x0(i), y: H - B + 16, 'text-anchor': i ? 'middle' : 'start' }, num((t0 + i * bin) / 1000)));
    }
    ax.appendChild(sv('text', { x: W - R, y: H - B + 16, 'text-anchor': 'end' }, num(last / 1000) + ' µs'));
    svg.appendChild(sv('line', { class: 'needsline', x1: L, x2: W - R, y1: zero, y2: zero }));
    svg.appendChild(sv('text', { class: 'needsname', x: L - 8, y: zero + 4, 'text-anchor': 'end' }, full(t.ref) + ' needs'));
    const labels = [];
    wins.forEach((w, i) => {
      const cx = x0(i) + slot / 2;
      labels.push(svg.appendChild(sv('text', { class: 'winname' + (w.state === 'short' ? ' short' : '') + (every > 1 && (w.n - 1) % every ? ' thin' : ''), x: cx, y: 20, 'text-anchor': 'middle' }, 'P' + w.n)));
      if (w.state === 'empty') return;
      const pw = Math.max(4, Math.min(44, slot * 0.72));
      if (w.state === 'ok') {
        svg.appendChild(sv('rect', { class: 'okpill', x: cx - pw / 2, y: zero - 6, width: pw, height: 12, rx: Math.min(6, pw / 2) }));
        if (slot >= 40) svg.appendChild(sv('text', { class: 'oktext', x: cx, y: zero - 12, 'text-anchor': 'middle' }, 'OK'));
        return;
      }
      const bw = Math.max(3, Math.min(96, slot * 0.72));
      const up = w.state === 'over';
      const yy = y(w.diff);
      svg.appendChild(sv('rect', { class: up ? 'overbar' : 'shortbar', x: cx - bw / 2, y: Math.min(zero, yy), width: bw, height: Math.max(2, Math.abs(yy - zero)), rx: 3, fill: up ? undefined : 'url(#' + pid + ')' }));
      svg.appendChild(sv('line', { class: up ? 'overedge' : 'shortedge', x1: cx - bw / 2, x2: cx + bw / 2, y1: yy, y2: yy }));
      if (slot >= 40) svg.appendChild(sv('text', { class: up ? 'overtext' : 'shorttext', x: cx, y: up ? yy - 7 : yy + 16, 'text-anchor': 'middle' }, sign(w.diff) + (up || slot < 90 ? '' : ' (' + sign(100 * w.diff / t.ref) + '%)')));
    });
    // One period at a time: the pointer or the arrow keys choose it, the line under the chart reads it out.
    const detail = box.appendChild(el('p', { class: 'windetail' }));
    let cur = -1;
    const at = (i) => {
      cur = Math.max(0, Math.min(n - 1, i));
      const w = wins[cur];
      band.setAttribute('x', x0(cur)); band.setAttribute('visibility', 'visible');
      labels.forEach((l, j) => { l.classList.toggle('on', j === cur); l.classList.toggle('off', j !== cur && Math.abs(j - cur) * slot < 40); });
      detail.replaceChildren();
      detail.appendChild(el('b', {}, '[P' + w.n + ' · ' + num(w.from / 1000) + '–' + num(w.to / 1000) + ' µs] '));
      if (w.state === 'empty') { detail.appendChild(document.createTextNode('no access in this period (it needs one about every ' + num(t.bytes / t.accesses / t.ref) + ' µs)')); return; }
      if (sparse) { detail.appendChild(document.createTextNode(full(w.got * (w.to - w.from) / 1000) + ' bytes in this period, ' + full(w.got) + ' ' + t.unit + ' over its ' + num((w.to - w.from) / 1000) + ' µs; whether it keeps up shows in its average and its lag, not here')); return; }
      detail.appendChild(document.createTextNode('got ' + full(w.got) + ' ' + t.unit + ' '));
      detail.appendChild(el('span', { class: w.state === 'short' ? 'shortword' : w.state === 'over' ? 'overword' : 'okword' },
        w.state === 'ok' ? '(what it needs)' : '(' + sign(w.diff) + ' ' + t.unit + ', ' + sign(100 * w.diff / t.ref) + '%: ' + (w.state === 'short' ? 'short of what it needs' : 'more than it needs, catching up or ahead') + ')'));
    };
    const hit = svg.appendChild(sv('rect', { x: L, y: 8, width: W - L - R, height: H - B - 8, fill: 'transparent', tabindex: '0', 'aria-label': 'Periods; use the arrow keys' }));
    hit.addEventListener('pointermove', (e) => { const sb = svg.getBoundingClientRect(); at(Math.floor(((e.clientX - sb.left) * W / sb.width - L) / slot)); });
    hit.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight') { at(cur + 1); e.preventDefault(); } if (e.key === 'ArrowLeft') { at(cur - 1); e.preventDefault(); } });
    // It opens on the period that is short by the most, or the first one.
    at(short.length ? wins.indexOf(short.reduce((a, b) => (b.diff < a.diff ? b : a))) : Math.max(0, wins.findIndex((w) => w.state !== 'empty')));
    return box;
  }

  /**
   * Where an access of each master spends its time (perf 1.7.0): a bar split into the parts, the same parts
   * as numbers, and in words what holds up the masters that do not get what they need.
   */
  /** The caches: what the masters asked of each, and what it had to pass on to what is behind it. */
  function cachesTable(caches) {
    const box = el('div', {});
    box.appendChild(el('h2', {}, 'Caches'));
    const rows = [];
    for (const c of caches) {
      const off = !c.sizeBytes;
      const kept = c.bandwidthMBps > 0 ? 1 - c.bandwidthBehindMBps / c.bandwidthMBps : 0;
      rows.push({ cells: [c.label, off ? 'none (passes everything on)' : bytesText(c.sizeBytes) + ', ' + full(c.ways) + (c.ways === 1 ? ' way' : ' ways'), off ? '–' : pct(c.hitRate), off ? '–' : full(c.hits), off ? '–' : full(c.misses),
        full(c.bandwidthMBps), full(c.bandwidthBehindMBps), off ? '–' : pct(Math.max(0, kept)), off ? '–' : full(c.fills), off ? '–' : full(c.writebacks), num(c.mean), num(c.p99)] });
      // Several masters behind one cache: how each of them fared.
      if (!off && c.masters.length > 1) for (const m of c.masters) rows.push({ cls: 'sub', cells: ['  ' + m.label, '', pct(m.hitRate), full(m.hits), full(m.misses), '', '', '', '', '', '', ''] });
    }
    box.appendChild(hscroll(table(
      [{ t: 'Cache' }, { t: 'Size' }, { t: 'Lines hit', num: 1 }, { t: 'Hits', num: 1 }, { t: 'Misses', num: 1 }, { t: 'Asked MB/s', num: 1 }, { t: 'Passed on MB/s', num: 1 }, { t: 'Kept off', num: 1 },
        { t: 'Fills', num: 1 }, { t: 'Written back', num: 1 }, { t: 'Mean ns', num: 1 }, { t: 'p99 ns', num: 1 }], rows, { label: 'Caches' })));
    box.appendChild(el('p', { class: 'note' }, '"Asked" is what the masters in front of the cache read and wrote; "Passed on" is what the cache itself read (lines it did not hold) and wrote (written lines it replaced) behind it, '
      + 'so "Kept off" is the share of the traffic the memory no longer carries. The cache starts empty: a short run counts the misses that fill it.'));
    return box;
  }

  /** The address translations: how often the page was in the TLB, and what the page table walks cost. */
  function translationsTable(list) {
    const box = el('div', {});
    box.appendChild(el('h2', {}, 'Address translation'));
    const rows = [];
    for (const x of list) {
      rows.push({ cells: [x.label, x.tlbEntries ? full(x.tlbEntries) + ' pages of ' + bytesText(x.pageBytes) : 'none (every access walks)', pct(x.hitRate), full(x.hits), full(x.misses),
        full(x.walks), x.walks ? pct(x.shortWalks / x.walks) : '–', full(x.walkReads), num(x.walkMean), num(x.walkP99), num(x.waitMean), num(x.waitP99)] });
      if (x.masters.length > 1) for (const m of x.masters) rows.push({ cls: 'sub', cells: ['  ' + m.label, '', pct(m.hitRate), full(m.hits), full(m.misses), '', '', '', '', '', '', ''] });
    }
    box.appendChild(hscroll(table(
      [{ t: 'Translation' }, { t: 'TLB' }, { t: 'Pages found', num: 1 }, { t: 'Hits', num: 1 }, { t: 'Misses', num: 1 }, { t: 'Walks', num: 1 }, { t: 'Short walks', num: 1 },
        { t: 'Entries read', num: 1 }, { t: 'Walk mean ns', num: 1 }, { t: 'Walk p99 ns', num: 1 }, { t: 'Wait mean ns', num: 1 }, { t: 'Wait p99 ns', num: 1 }], rows, { label: 'Address translation' })));
    box.appendChild(el('p', { class: 'note' }, 'A page that is not in the TLB needs a page table walk: its entries are read through the bus behind, one after the other, and the access waits for them. '
      + 'A short walk found its last-level table in the walk cache and read one entry. "Wait" is what an access spends here before it goes on: the lookup, and the walk on a miss.'));
    return box;
  }

  /** The masters that work in jobs: how long a job took from its release, and from the start of its chain. */
  function jobsTable(gens, blame) {
    const box = el('div', {});
    box.appendChild(el('h2', {}, 'Jobs'));
    const us = (v) => (typeof v === 'number' ? num(Math.max(0, v) / 1000) : '–');
    // In the order of the work: a master after those its jobs wait for.
    const byLabel = new Map(gens.map((g) => [g.label, g]));
    const depth = (g, seen) => ((g.jobs.after || []).reduce((d, n) => (byLabel.has(n) && !seen.includes(n) ? Math.max(d, 1 + depth(byLabel.get(n), seen.concat(n))) : d), 0));
    gens = gens.map((g, k) => ({ g, k, d: depth(g, [g.label]) })).sort((a, b) => a.d - b.d || a.k - b.k).map((x) => x.g);
    const released = (j) => (j.repeat ? 'every ' + num(j.periodNs / 1000) + ' µs, on the newest of ' + j.after.join(' and ') : j.after && j.after.length ? 'after ' + j.after.join(' and ') : j.periodNs > 0 ? 'every ' + num(j.periodNs / 1000) + ' µs' : 'one after the other');
    // perf 1.15.0: buffers between the stages, and masters on a fixed beat.
    const anySlots = gens.some((g) => g.jobs.slots > 0 || g.jobs.blocked > 0);
    const anyRepeat = gens.some((g) => g.jobs.repeat);
    const repeatCell = (j) => (!j.repeat ? '–' : j.repeated > 0 ? el('span', { class: 'verdict failc' }, full(j.repeated) + ' repeated') : el('span', { class: 'verdict pass' }, 'none repeated'));
    const anyChain = gens.some((g) => g.jobs.after && g.jobs.after.length);
    const lateCell = (n, limit) => (limit > 0 ? (n > 0 ? el('span', { class: 'verdict failc' }, full(n) + ' late') : el('span', { class: 'verdict pass' }, 'in time')) : '–');
    box.appendChild(hscroll(table(
      [{ t: 'Master' }, { t: 'A job' }, { t: 'Released' }, { t: 'Done', num: 1 }, { t: 'Waits µs', num: 1 }, { t: 'Takes µs', num: 1 }, { t: 'Longest µs', num: 1 }, { t: 'Limit µs', num: 1 }, { t: '' },
        ...(anyChain ? [{ t: 'Since its chain started, longest µs', num: 1 }, { t: 'Limit µs', num: 1 }, { t: '' }] : []), { t: 'Most waiting', num: 1 },
        ...(anySlots ? [{ t: 'Buffers', num: 1 }, { t: 'Waited for a buffer', num: 1 }, { t: 'In all µs', num: 1 }] : []),
        ...(anyRepeat ? [{ t: 'New', num: 1 }, { t: '' }, { t: 'Skipped', num: 1 }] : [])],
      gens.map((g) => {
        const j = g.jobs;
        return { cls: j.late > 0 || j.chainLate > 0 || (j.repeat && j.repeated > 0) ? 'fail' : '', cells: [g.label, bytesText(j.bytes), released(j), full(j.done), us(j.waitNs.mean), us(j.timeNs.mean), us(j.timeNs.max),
          j.deadlineNs > 0 ? us(j.deadlineNs) : '–', lateCell(j.late, j.deadlineNs),
          ...(anyChain ? [us(j.chainNs.max), j.chainDeadlineNs > 0 ? us(j.chainDeadlineNs) : '–', lateCell(j.chainLate, j.chainDeadlineNs)] : []), full(j.maxBacklog),
          ...(anySlots ? [j.slots > 0 ? full(j.slots) : '–', j.blocked > 0 ? full(j.blocked) + ' jobs' : '–', j.blocked > 0 ? us(j.blockedNs) : '–'] : []),
          ...(anyRepeat ? [j.repeat ? full(j.shown) : '–', repeatCell(j), j.repeat ? full(j.skipped) : '–'] : [])] };
      }), { label: 'Jobs' })));
    for (const b of blame || []) box.appendChild(el('p', { class: 'note failc' }, b.label + ': ' + b.text));
    box.appendChild(el('p', { class: 'note' }, 'A job is one block of work (a frame, say). "Takes" is from its release to its last response, so the time it waited behind the job before counts; '
      + '"Waits" is that wait alone. "Most waiting" is how many released jobs stood behind the one being worked on: more than 0 means the master does not keep up'
      + (anyChain ? '. A job released by another master\'s job belongs to a chain: the columns after count from the release of the chain\'s first job.' : '.')
      + (anySlots ? ' "Buffers" is how many a master has between itself and each master before it (job_slots); a master before it that finds them all taken waits ("Waited for a buffer").' : '')
      + (anyRepeat ? ' A master on a fixed beat works every period on the newest finished job ("New"); with none it works on the last again ("repeated": a repeated frame), and finished jobs a newer one overtook are "Skipped".' : '')));
    return box;
  }

  function whereTime(s, failing) {
    const box = el('div', {});
    box.appendChild(el('h2', {}, 'Where an access spends its time'));
    const used = s.stages.filter(([key]) => s.attribution.some((a) => a.stages.find((x) => x.key === key).ns >= 0.5));
    const legend = box.appendChild(el('div', { class: 'stlegend' }));
    used.forEach(([key, name]) => { const i = legend.appendChild(el('span', {})); i.appendChild(el('span', { class: 'stsw st-' + key })); i.appendChild(document.createTextNode(name)); });
    const W = 240, H = 12;
    const bar = (a) => {
      const svg = sv('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'stbar', role: 'img', 'aria-label': a.label + ': ' + a.stages.filter((x) => x.share >= 0.005).map((x) => x.name + ' ' + pct(x.share)).join(', ') });
      let x = 0;
      for (const st of a.stages) {
        const w = st.share * W;
        if (w < 0.5) continue;
        // a 2 px gap of the surface between the parts
        const r = svg.appendChild(sv('rect', { class: 'st-' + st.key, x: x + (x ? 1 : 0), y: 0, width: Math.max(0.5, w - (x ? 1 : 0) - 1), height: H, rx: 2 }));
        r.appendChild(sv('title', {}, st.name + ': ' + full(st.ns) + ' ns (' + pct(st.share) + ')'));
        x += w;
      }
      return svg;
    };
    const head = [{ t: 'Initiator' }, { t: 'Mean total ns', num: 1 }, { t: '' }, ...used.map(([, name]) => ({ t: name + ' ns', num: 1 })), { t: 'Mostly' }];
    const rows = s.attribution.map((a) => ({ cells: [a.label, full(a.total), bar(a), ...used.map(([key]) => {
      const st = a.stages.find((x) => x.key === key);
      return key === a.top ? el('b', {}, full(st.ns)) : st.ns >= 0.5 ? full(st.ns) : '–';
    }), a.stages.find((x) => x.key === a.top).name] }));
    box.appendChild(hscroll(table(head, rows, { label: 'Where an access spends its time' })));
    box.appendChild(el('p', { class: 'note' }, 'Mean time of one access from when it was due to its response. Waiting to issue is the master waiting for a free place of its own max_outstanding; the other parts are the access in flight.'));
    // A master whose jobs are late is explained by its chain (the Jobs table), not by where one access spends its time.
    const chained = new Set((s.jobBlame || []).map((b) => b.label));
    const fails = new Set(failing.filter((g) => !chained.has(g.label)).map((g) => g.label));
    for (const a of s.attribution.filter((x) => fails.has(x.label))) box.appendChild(el('p', { class: 'note failc' }, a.label + ' ' + a.text + '.'));
    return box;
  }

  const chartWidth = () => Math.max(360, Math.min(1400, ($('body').clientWidth || 720) - 26));

  function niceStep(raw) {
    const p = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1e-12))));
    for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return m * p;
    return 10 * p;
  }

  /* ---------------- a sweep */

  /** The runs over two parameters as a table of cells shaded by the metric, the failing ones marked (sweepGrid of lib/analysis/perfchart.js). */
  function gridOf(r, runs, metric, x, y) {
    const g = sweepGrid(runs, metric, x, y, r.checkResults || []);
    const wrap = el('div', { class: 'gridwrap' });
    wrap.appendChild(el('h2', {}, prettyMetric(metric) + ' by ' + y + ' and ' + x));
    const t = el('table', { class: 'grid', role: 'table', 'aria-label': prettyMetric(metric) + ' for every combination of ' + y + ' and ' + x });
    const head = t.appendChild(el('thead')).appendChild(el('tr'));
    head.appendChild(el('th', { class: 'corner' }, y + ' \\ ' + x));
    for (const xv of g.xs) head.appendChild(el('th', { class: 'num' }, String(xv)));
    const tb = t.appendChild(el('tbody'));
    let fails = 0;
    g.ys.forEach((yv, i) => {
      const tr = tb.appendChild(el('tr'));
      tr.appendChild(el('th', {}, String(yv)));
      g.cells[i].forEach((c, k) => {
        if (!c) { tr.appendChild(el('td', { class: 'none' }, '')); return; }
        if (c.fail) fails++;
        const td = tr.appendChild(el('td', { class: 'num g' + c.level + (c.fail ? ' gfail' : ''), tabindex: '0',
          title: y + ' = ' + yv + ', ' + x + ' = ' + g.xs[k] + ' (run ' + c.index + '): ' + (c.value === undefined ? 'no value' : showMetric(metric, c.value)) + (c.fail ? '. ' + c.why : '') }));
        if (c.fail) td.appendChild(el('span', { class: 'gmark', 'aria-label': 'does not hold' }, '✗ '));
        td.appendChild(document.createTextNode(c.value === undefined ? '–' : showMetric(metric, c.value)));
      });
    });
    wrap.appendChild(hscroll(t));
    wrap.appendChild(el('p', { class: 'note' }, 'Darker is a higher value of the metric. ' + (fails ? '✗ marks the ' + fails + ' combination' + (fails === 1 ? '' : 's') + ' that do not hold: a run that failed, a master short of what it needs, or a failed check.' : 'Every combination holds.')));
    return wrap;
  }

  function renderSweep(d) {
    const r = d.results;
    const params = (r.sweep || []).map((s) => s.param);
    const scen = Array.isArray(r.scenarios) && r.scenarios.length ? r.scenarios : null;
    const metrics = [];
    for (const run of r.runs) for (const k of Object.keys(run.metrics || {})) if (!metrics.includes(k)) metrics.push(k);
    if (!metrics.includes(S.metric)) S.metric = metrics[0] || '';
    if (!params.includes(S.x)) S.x = params[params.length - 1] || '';
    const ok = r.runs.filter((x) => x.ok).length;
    const checks = r.checkResults || [];
    const failed = checks.filter((c) => !c.ok).length;
    $('desc').textContent = (scen ? 'Scenarios of ' : 'Sweep of ') + (r.platform || 'the platform') + (r.specFile ? ' (' + r.specFile + ')' : '') + '.';
    const st = $('stats');
    st.replaceChildren();
    st.appendChild(stat('Runs', ok + ' / ' + r.runs.length, ok === r.runs.length ? 'all finished' : (r.runs.length - ok) + ' failed'));
    if (scen) {
      const bad = r.runs.filter((x) => x.ok && x.verdict === 'fail').length;
      const tile = stat('Scenarios', bad ? bad + ' of ' + scen.length + ' fail' : 'all ' + scen.length + ' pass', scen.map((s) => s.name).join(', '));
      tile.classList.add(bad ? 'bad' : 'good');
      st.appendChild(tile);
    }
    if (params.length || !scen) st.appendChild(stat('Parameters', String(params.length), params.join(', ')));
    if (checks.length) st.appendChild(stat('Checks', failed ? failed + ' failed' : 'all passed', checks.length + ' checked'));
    const secs = r.runs.reduce((a, x) => a + (x.seconds || 0), 0);
    st.appendChild(stat('Host time', num(secs) + ' s', 'all runs together'));

    const body = $('body');
    body.replaceChildren();
    if (scen) body.appendChild(scenarioTable(r, scen));
    if (metrics.length && params.length) {
      const row = el('div', { class: 'row' });
      const l1 = row.appendChild(el('label', {}, 'Metric '));
      const ms = l1.appendChild(el('select', { 'aria-label': 'Metric' }));
      for (const m of metrics) { const o = ms.appendChild(el('option', { value: m }, prettyMetric(m))); if (m === S.metric) o.selected = true; }
      ms.addEventListener('change', () => { S.metric = ms.value; keep(); renderSweep(S.data); });
      if (params.length > 1) {
        const l2 = row.appendChild(el('label', {}, 'Along '));
        const xs = l2.appendChild(el('select', { 'aria-label': 'Parameter on the horizontal axis' }));
        for (const p of params) { const o = xs.appendChild(el('option', { value: p }, p)); if (p === S.x) o.selected = true; }
        xs.addEventListener('change', () => { S.x = xs.value; keep(); renderSweep(S.data); });
      }
      // With more than two parameters: one of the others gives the lines, the rest are held at a value.
      let others = params.filter((p) => p !== S.x);
      let runs = r.runs;
      if (others.length > 1) {
        if (!others.includes(S.lines)) S.lines = others[0];
        const l3 = row.appendChild(el('label', {}, 'Lines '));
        const ls = l3.appendChild(el('select', { 'aria-label': 'Parameter that gives the lines' }));
        for (const p of others) { const o = ls.appendChild(el('option', { value: p }, p)); if (p === S.lines) o.selected = true; }
        ls.addEventListener('change', () => { S.lines = ls.value; keep(); renderSweep(S.data); });
        S.fix = S.fix || {};
        for (const p of others.filter((q) => q !== S.lines)) {
          const vals = (r.sweep.find((s) => s.param === p) || { values: [] }).values.map((v) => JSON.stringify(v));
          if (!vals.includes(S.fix[p])) S.fix[p] = vals[0];
          const lf = row.appendChild(el('label', {}, p + ' = '));
          const fs = lf.appendChild(el('select', { 'aria-label': 'Value of ' + p }));
          for (const v of vals) { const o = fs.appendChild(el('option', { value: v }, String(JSON.parse(v)))); if (v === S.fix[p]) o.selected = true; }
          fs.addEventListener('change', () => { S.fix[p] = fs.value; keep(); renderSweep(S.data); });
          runs = runs.filter((x) => JSON.stringify(x.values[p]) === S.fix[p]);
        }
        others = [S.lines];
      }
      body.appendChild(row);
      body.appendChild(lineChart(Object.assign({}, r, { runs }), S.metric, S.x, others));
      // Two parameters: the same runs as a grid, where the combinations that hold show as a region.
      if (others.length === 1) body.appendChild(gridOf(r, runs, S.metric, S.x, others[0]));
    }
    if (checks.length) {
      body.appendChild(el('h2', {}, 'Checks'));
      const item = (ul, c) => {
        const li = ul.appendChild(el('li'));
        li.appendChild(el('span', { class: c.ok ? 'pass' : 'failc' }, c.ok ? '✓ pass ' : '✗ fail '));
        li.appendChild(el('span', { class: 'mono' }, c.name + ': '));
        li.appendChild(el('span', {}, c.message));
      };
      const bad = checks.filter((c) => !c.ok);
      const good = checks.filter((c) => c.ok);
      if (bad.length) { const ul = body.appendChild(el('ul', { class: 'checks' })); bad.forEach((c) => item(ul, c)); }
      if (good.length) {
        const d = body.appendChild(el('details', { class: 'passed' }));
        if (!bad.length) d.open = true;
        d.appendChild(el('summary', {}, good.length + ' passed'));
        const ul = d.appendChild(el('ul', { class: 'checks' }));
        good.forEach((c) => item(ul, c));
      }
    }
    body.appendChild(el('h2', {}, 'Runs'));
    body.appendChild(hscroll(table(
      [{ t: '#', num: 1 }, ...(scen ? [{ t: 'Scenario' }] : []), ...params.map((p) => ({ t: p })), ...metrics.map((m) => ({ t: prettyMetric(m), num: 1 })), ...(r.runs.some((x) => x.verdict && x.verdict !== 'none') ? [{ t: 'Check' }] : []), { t: 'Result' }],
      r.runs.map((x) => ({ cls: x.ok ? '' : 'fail', cells: [String(x.index), ...(scen ? [x.scenario || ''] : []), ...params.map((p) => String(x.values[p])), ...metrics.map((m) => showMetric(m, x.metrics[m])), ...(r.runs.some((y) => y.verdict && y.verdict !== 'none') ? [x.verdict === 'fail' ? el('span', { class: 'verdict failc', title: 'Not getting what they need: ' + (x.failed || []).join(', ') }, 'FAIL ' + (x.failed || []).length) : x.verdict === 'pass' ? el('span', { class: 'verdict pass' }, 'PASS') : '–'] : []), x.ok ? 'ok' : short(x.error || 'failed')] })),
      { label: 'Runs' })));
  }

  /**
   * Use cases side by side: a column for each run, a row for each master with what it got against what it
   * needs, then the busiest bus channel and memory. The run with the most failing masters is the worst.
   */
  function scenarioTable(r, scen) {
    const box = el('div', {});
    box.appendChild(el('h2', {}, 'Scenarios'));
    const runs = r.runs;
    const fails = (x) => (x.ok && x.digest ? x.digest.masters.filter((m) => m.check === 'fail').length : 0);
    // The worst: the most masters short, then the highest use of a channel or memory (lib/analysis/perfchart.js).
    const worst = worstRun(runs);
    const names = [];
    for (const x of runs) for (const m of (x.digest ? x.digest.masters : [])) if (!names.includes(m.label)) names.push(m.label);
    const cell = (x, label) => {
      if (!x.ok || !x.digest) return el('span', { class: 'failc' }, 'run failed');
      const m = x.digest.masters.find((q) => q.label === label);
      if (!m || m.off) return el('span', { class: 'muted' }, 'off');
      if (m.check === 'none' || !m.check) return full(m.mbps);
      const bad = m.check === 'fail';
      const s = el('span', { class: bad ? 'failc' : '', title: bad ? m.reasons.join('\n') + (m.why ? '\n' + label + ' ' + m.why : '') : 'Gets what it needs' });
      s.appendChild(el('span', { class: 'verdict ' + (bad ? 'failc' : 'pass') }, bad ? '✗ ' : '✓ '));
      s.appendChild(document.createTextNode(full(m.mbps) + (m.need ? ' / ' + full(m.need) : '')));
      return s;
    };
    const result = (x) => {
      if (!x.ok) return el('span', { class: 'verdict failc', title: x.error || '' }, 'RUN FAILED');
      const n = fails(x);
      const s = el('span', {});
      s.appendChild(el('span', { class: 'verdict ' + (n ? 'failc' : 'pass') }, n ? n + ' FAIL' : 'PASS'));
      if (x === worst && runs.length > 1) s.appendChild(el('span', { class: 'muted' }, n ? '  worst' : '  heaviest'));
      return s;
    };
    const use = (u) => (u ? pct(u.use) + ' ' + u.text : '–');
    const head = [{ t: 'Master: MB/s it got / needs' }, ...runs.map((x) => ({ t: x.label, num: 1 }))];
    const rows = [{ cells: ['Result', ...runs.map(result)] },
      ...names.map((n) => ({ cells: [n, ...runs.map((x) => cell(x, n))] })),
      { cls: 'sub', cells: ['Busiest bus channel', ...runs.map((x) => (x.digest ? use(x.digest.busiestBus) : '–'))] },
      { cls: 'sub', cells: ['Busiest memory', ...runs.map((x) => (x.digest ? use(x.digest.busiestMemory) : '–'))] },
      ...(runs.some((x) => x.digest && x.digest.power) ? [{ cls: 'sub', cells: ['DRAM power', ...runs.map((x) => (x.digest && x.digest.power ? full(x.digest.power.mW) + ' mW' + (x.digest.power.pJPerBit !== null ? ' · ' + num(x.digest.power.pJPerBit) + ' pJ/bit' : '') : '–'))] }] : [])];
    box.appendChild(hscroll(table(head, rows, { label: 'Scenarios' })));
    for (const sc of scen) {
      const off = Array.isArray(sc.off) && sc.off.length ? 'off: ' + sc.off.join(', ') : '';
      const set = sc.set && Object.keys(sc.set).length ? Object.entries(sc.set).map(([k, v]) => k + ' = ' + v).join(', ') : '';
      const parts = [sc.description, off, set].filter(Boolean);
      if (parts.length) box.appendChild(el('p', { class: 'note setup' }, sc.name + ': ' + parts.join(' · ')));
    }
    for (const x of runs.filter((q) => q.ok && q.digest)) {
      for (const m of x.digest.masters.filter((q) => q.check === 'fail')) {
        box.appendChild(el('p', { class: 'note failc' }, x.label + ' · ' + m.label + ': ' + m.reasons.join('; ') + (m.why ? '. ' + m.label + ' ' + m.why : '') + '.'));
      }
    }
    return box;
  }

  /** One line per combination of the other parameters; x = the values of one parameter, evenly spaced in sweep order. */
  function lineChart(r, metric, xParam, others) {
    const xs = (r.sweep.find((s) => s.param === xParam) || { values: [] }).values;
    const groups = new Map();
    for (const run of r.runs) {
      const key = others.map((p) => p + '=' + JSON.stringify(run.values[p])).join(', ');
      if (!groups.has(key)) groups.set(key, { key, name: others.map((p) => String(run.values[p])).join(' · ') || prettyMetric(metric), pts: [] });
      const xi = xs.findIndex((v) => JSON.stringify(v) === JSON.stringify(run.values[xParam]));
      const v = run.ok ? run.metrics[metric] : undefined;
      groups.get(key).pts.push({ xi, v, run });
    }
    const series = [...groups.values()].slice(0, 8);
    series.forEach((s, i) => { s.n = i + 1; s.pts.sort((a, b) => a.xi - b.xi); });
    const box = el('div', { class: 'chart' });
    box.appendChild(el('p', { class: 'ttl' }, prettyMetric(metric) + (unitOf(metric) && unitOf(metric) !== '%' ? ' (' + unitOf(metric) + ')' : '')));
    box.appendChild(el('p', { class: 'sub' }, 'by ' + xParam + (others.length ? ', a line per ' + others.join(' and ') : '')));
    if (series.length > 1) {
      const lg = box.appendChild(el('div', { class: 'legend' }));
      for (const s of series) { const sp = lg.appendChild(el('span')); sp.appendChild(el('span', { class: 'key k' + s.n })); sp.appendChild(document.createTextNode(s.name)); }
    }
    const W = chartWidth(), H = 260, L = 56, R = series.length > 1 && series.length <= 4 ? 120 : 20, T = 12, B = 34;
    const svg = box.appendChild(sv('svg', { viewBox: `0 0 ${W} ${H}`, width: W, role: 'img', 'aria-label': prettyMetric(metric) + ' by ' + xParam }));
    const vals = series.flatMap((s) => s.pts.map((p) => p.v)).filter((v) => typeof v === 'number');
    if (!vals.length) { box.appendChild(el('p', { class: 'muted' }, 'No finished run has this metric.')); return box; }
    const isPct = unitOf(metric) === '%';
    const top = Math.max(...vals);
    const step = isPct ? (top > 0.5 ? 0.25 : 0.1) : niceStep(top / 4 || 1);
    const yMax = isPct ? Math.min(1, Math.ceil(top / step) * step) || step : Math.ceil(top / step) * step || step;
    const y = (v) => T + (H - T - B) * (1 - v / yMax);
    const n = Math.max(1, xs.length);
    const x = (i) => (n === 1 ? (L + W - R) / 2 : L + 8 + (W - L - R - 16) * i / (n - 1));
    const ax = svg.appendChild(sv('g', { class: 'axis' }));
    for (let v = 0; v <= yMax + 1e-9; v += step) {
      ax.appendChild(sv('line', { class: v === 0 ? 'baseline' : 'gridline', x1: L, x2: W - R, y1: y(v), y2: y(v) }));
      ax.appendChild(sv('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, isPct ? Math.round(v * 100) + '%' : num(v)));
    }
    xs.forEach((v, i) => ax.appendChild(sv('text', { x: x(i), y: H - B + 16, 'text-anchor': 'middle' }, String(v))));
    svg.appendChild(sv('text', { class: 'lbl', x: (L + W - R) / 2, y: H - 4, 'text-anchor': 'middle' }, xParam));
    const ends = [];
    for (const s of series) {
      const pts = s.pts.filter((p) => typeof p.v === 'number' && p.xi >= 0);
      if (pts.length > 1) svg.appendChild(sv('path', { class: 'series c' + s.n, d: pts.map((p, i) => (i ? 'L' : 'M') + x(p.xi) + ',' + y(p.v)).join('') }));
      for (const p of pts) svg.appendChild(sv('circle', { class: 'dot f' + s.n, cx: x(p.xi), cy: y(p.v), r: 4 }));
      const last = pts[pts.length - 1];
      if (last && series.length > 1 && series.length <= 4) ends.push({ x: x(last.xi) + 10, y: y(last.v) + 4, name: s.name });
    }
    // End labels, pushed apart where lines end close together (or on top of each other).
    ends.sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 14) ends[i].y = ends[i - 1].y + 14;
    for (const e of ends) svg.appendChild(sv('text', { class: 'lbl strong', x: e.x, y: e.y }, e.name));
    // Crosshair: snaps to the nearest x value, one readout for every line.
    const cross = svg.appendChild(sv('line', { class: 'cross', y1: T, y2: H - B, visibility: 'hidden' }));
    const hit = svg.appendChild(sv('rect', { x: L, y: T, width: W - L - R, height: H - T - B, fill: 'transparent', tabindex: '0', 'aria-label': 'Values; use the arrow keys' }));
    let cur = -1;
    const at = (i) => {
      cur = Math.max(0, Math.min(n - 1, i));
      cross.setAttribute('x1', x(cur)); cross.setAttribute('x2', x(cur)); cross.setAttribute('visibility', 'visible');
      const rows = series.map((s) => { const p = s.pts.find((q) => q.xi === cur); return { k: 'k' + s.n, v: p ? (typeof p.v === 'number' ? showMetric(metric, p.v) : (p.run.ok ? '–' : 'failed')) : '–', label: series.length > 1 ? s.name : '' }; });
      const sb = svg.getBoundingClientRect();
      const bb = box.getBoundingClientRect();
      showTip(box, sb.left - bb.left + x(cur) * sb.width / W, sb.top - bb.top + T * sb.height / H + 20, xParam + ' = ' + String(xs[cur]), rows);
    };
    hit.addEventListener('pointermove', (e) => {
      const sb = svg.getBoundingClientRect();
      const px = (e.clientX - sb.left) * W / sb.width;
      let best = 0;
      for (let i = 1; i < n; i++) if (Math.abs(x(i) - px) < Math.abs(x(best) - px)) best = i;
      at(best);
    });
    hit.addEventListener('focus', () => at(cur < 0 ? 0 : cur));
    hit.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight') { at(cur + 1); e.preventDefault(); } if (e.key === 'ArrowLeft') { at(cur - 1); e.preventDefault(); } });
    const off = () => { cross.setAttribute('visibility', 'hidden'); hideTip(); };
    hit.addEventListener('pointerleave', off);
    hit.addEventListener('blur', off);
    return box;
  }

  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (S.data) (S.data.type === 'sweep' ? renderSweep : renderRun)(S.data); }, 150);
  });

  window.addEventListener('message', (e) => {
    const m = e.data || {};
    if (m.type === 'status') {
      setState(m.kind || 'idle', m.text || '');
      $('stop').hidden = !m.running;
      $('rerun').disabled = !!m.running;
      if (m.title) $('title').textContent = m.title;
      if (m.warn !== undefined) { $('warn').hidden = !m.warn; $('warn-t').textContent = m.warn || ''; }
    } else if (m.type === 'run') {
      S.data = m; renderRun(m);
    } else if (m.type === 'sweep') {
      S.data = m; renderSweep(m);
    }
  });
  post({ type: 'ready' });
})();
