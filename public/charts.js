// Small SVG charts with no outside libraries. Colors come from CSS classes
// so they follow light and dark mode.
(function () {
  const NS = 'http://www.w3.org/2000/svg';
  const el = (name, attrs = {}, text) => {
    const e = document.createElementNS(NS, name);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (text != null) e.textContent = text;
    return e;
  };
  const compact = (cents) => {
    const d = Math.abs(cents) / 100;
    const s = d >= 1e6 ? `${(d / 1e6).toFixed(1)}M` : d >= 1e3 ? `${(d / 1e3).toFixed(d >= 1e4 ? 0 : 1)}k` : d.toFixed(0);
    return `${cents < 0 ? '-' : ''}$${s}`;
  };
  const niceMax = (v) => {
    if (v <= 0) return 100;
    const p = 10 ** Math.floor(Math.log10(v));
    for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
    return 10 * p;
  };

  /**
   * Bars per label. `series`: [{ name, values, className, stack }]. Series
   * with the same `stack` key stack on top of each other; different keys sit
   * side by side. `onClick(index)` makes each label tappable.
   */
  function bars(container, { labels, series, onClick, height = 220, format = compact }) {
    container.replaceChildren();
    if (!labels.length) {
      container.textContent = 'No data for this selection.';
      container.className = 'chart muted';
      return;
    }
    container.className = 'chart';
    const W = Math.max(320, container.clientWidth || 640);
    const H = height;
    const pad = { l: 48, r: 8, t: 10, b: 26 };
    const stacks = [...new Set(series.map((s) => s.stack ?? s.name))];
    const totals = labels.map((_, i) => stacks.map((k) =>
      series.filter((s) => (s.stack ?? s.name) === k).reduce((sum, s) => sum + Math.max(0, s.values[i] || 0), 0)));
    const max = niceMax(Math.max(...totals.flat(), 1));
    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', height: H, role: 'img' });
    const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / max);

    for (let g = 0; g <= 4; g++) {
      const v = (max / 4) * g;
      svg.append(el('line', { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: 'grid' }));
      svg.append(el('text', { x: pad.l - 6, y: y(v) + 4, 'text-anchor': 'end', class: 'axis' }, format(v)));
    }
    const slot = (W - pad.l - pad.r) / labels.length;
    const barW = Math.max(3, Math.min(28, (slot * 0.8) / stacks.length));
    const every = Math.max(1, Math.ceil(labels.length / Math.max(1, Math.floor((W - pad.l) / 46))));
    labels.forEach((label, i) => {
      const x0 = pad.l + slot * i + (slot - barW * stacks.length) / 2;
      const group = el('g', { class: onClick ? 'clickable' : '' });
      stacks.forEach((k, si) => {
        let base = 0;
        for (const s of series.filter((x) => (x.stack ?? x.name) === k)) {
          const v = Math.max(0, s.values[i] || 0);
          if (!v) continue;
          const r = el('rect', {
            x: x0 + si * barW, y: y(base + v), width: Math.max(1, barW - 1), height: Math.max(0.5, y(base) - y(base + v)),
            class: `bar ${s.className || ''}`, rx: 2,
          });
          r.append(el('title', {}, `${label} · ${s.name}: ${format(s.values[i])}`));
          group.append(r);
          base += v;
        }
      });
      if (i % every === 0) {
        group.append(el('text', { x: pad.l + slot * i + slot / 2, y: H - 8, 'text-anchor': 'middle', class: 'axis' }, label));
      }
      if (onClick) {
        const hit = el('rect', { x: pad.l + slot * i, y: pad.t, width: slot, height: H - pad.t - pad.b, class: 'hit' });
        hit.append(el('title', {}, `${label}: open report`));
        hit.addEventListener('click', () => onClick(i));
        group.append(hit);
      }
      svg.append(group);
    });
    container.append(svg);
  }

  /** Horizontal bars as HTML rows: [{ label, value, compare, onClick, note }]. */
  function hbars(container, rows, { format = compact, compareLabel = 'last month' } = {}) {
    container.replaceChildren();
    if (!rows.length) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = 'Nothing here for this selection.';
      container.append(p);
      return;
    }
    const max = Math.max(...rows.map((r) => Math.max(r.value, r.compare ?? 0)), 1);
    for (const r of rows) {
      const row = document.createElement(r.onClick ? 'button' : 'div');
      row.className = 'hbar';
      if (r.onClick) {
        row.type = 'button';
        row.onclick = r.onClick;
      }
      const head = document.createElement('div');
      head.className = 'hbar-head';
      const name = document.createElement('span');
      name.textContent = r.label;
      const val = document.createElement('strong');
      val.textContent = format(r.value);
      head.append(name, val);
      const track = document.createElement('div');
      track.className = 'hbar-track';
      const fill = document.createElement('div');
      fill.className = 'hbar-fill';
      fill.style.width = `${Math.max(0, (r.value / max) * 100)}%`;
      track.append(fill);
      if (r.compare != null) {
        const mark = document.createElement('div');
        mark.className = 'hbar-mark';
        mark.style.left = `${Math.min(100, Math.max(0, (r.compare / max) * 100))}%`;
        mark.title = `${compareLabel}: ${format(r.compare)}`;
        track.append(mark);
      }
      row.append(head, track);
      if (r.note) {
        const n = document.createElement('div');
        n.className = 'muted hbar-note';
        n.textContent = r.note;
        row.append(n);
      }
      container.append(row);
    }
  }

  window.Charts = { bars, hbars, compact };
})();
