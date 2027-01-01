// Small SVG/HTML charts with no outside libraries. Colors come from CSS classes
// so they follow light and dark mode. When a chart is drawn again in the same
// place (a new month, a different card), bars morph from where they were
// instead of being replaced, so you can see what changed.
(function () {
  const NS = 'http://www.w3.org/2000/svg';
  const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const el = (name, attrs = {}, text) => {
    const e = document.createElementNS(NS, name);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (text != null) e.textContent = text;
    return e;
  };
  const trimZeros = (s) => s.replace(/\.0+$|(\.\d*[1-9])0+$/, '$1');
  let currency = 'USD';
  const symbol = () => (currency === 'USD' ? '$'
    : new Intl.NumberFormat('en-US', { style: 'currency', currency }).formatToParts(0).find((p) => p.type === 'currency').value);
  const compact = (cents) => {
    const d = Math.abs(cents) / 100;
    let s;
    if (d >= 1e6) s = `${trimZeros((d / 1e6).toFixed(2))}M`;
    else if (d >= 1e3) s = `${trimZeros((d / 1e3).toFixed(d >= 1e4 ? 1 : 2))}k`;
    else if (d > 0 && d < 1) s = d.toFixed(2);
    else s = Math.round(d).toString();
    return `${cents < 0 ? '-' : ''}${symbol()}${s}`;
  };
  const full = (cents) => (cents / 100).toLocaleString('en-US', { style: 'currency', currency, maximumFractionDigits: 0 });
  const niceAxis = (rawMax) => {
    if (rawMax <= 0) return { max: 100, ticks: [0] };
    const p = 10 ** Math.floor(Math.log10(rawMax));
    const candidates = [[1, 4], [2, 4], [2.5, 5], [4, 4], [5, 5], [10, 5]];
    let max = 10 * p;
    let steps = 5;
    for (const [m, s] of candidates) {
      if (m * p >= rawMax) { max = m * p; steps = s; break; }
    }
    const ticks = [];
    for (let g = 0; g <= steps; g++) ticks.push((max / steps) * g);
    return { max, ticks };
  };
  const easeOut = (t) => 1 - (1 - t) ** 4;

  // Remembered bar geometry per chart container, keyed by "label|series".
  const memory = new WeakMap();

  // One tooltip shared by every chart.
  const tip = () => document.getElementById('chart-tip');
  function showTipAt(anchorX, anchorY, html) {
    const t = tip();
    if (!t) return;
    t.innerHTML = html;
    t.hidden = false;
    const r = t.getBoundingClientRect();
    let x = anchorX + 14;
    let y = anchorY - r.height - 10;
    if (x + r.width > window.innerWidth - 8) x = anchorX - r.width - 14;
    if (x < 8) x = 8;
    if (y < 8) y = anchorY + 18;
    t.style.left = `${x}px`;
    t.style.top = `${y}px`;
  }
  function showTip(evt, html) {
    showTipAt(evt.clientX, evt.clientY, html);
  }
  function showTipForEl(target, html) {
    const rect = target.getBoundingClientRect();
    showTipAt(rect.left + rect.width / 2, rect.top + 12, html);
  }
  const hideTip = () => { const t = tip(); if (t) t.hidden = true; };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  /**
   * Bars per label. `series`: [{ name, values, className, stack }]. Series
   * with the same `stack` key stack on top of each other; different keys sit
   * side by side. `onClick(index)` makes each column tappable. `selected` is
   * the index to highlight (e.g. the month you're looking at).
   */
  function bars(container, { labels, series, onClick, height = 220, format = compact, selected, ariaLabel = 'Bar chart' }) {
    hideTip();
    if (!labels.length || !series.length) {
      container.replaceChildren(Object.assign(document.createElement('p'), { className: 'chart-empty', textContent: 'No data for this selection yet.' }));
      memory.delete(container);
      return;
    }
    const W = Math.max(300, container.clientWidth || 640);
    const H = height;
    const pad = { l: 48, r: 4, t: 8, b: 26 };
    const stacks = [...new Set(series.map((s) => s.stack ?? s.name))];
    const totals = labels.map((_, i) => stacks.map((k) =>
      series.filter((s) => (s.stack ?? s.name) === k).reduce((sum, s) => sum + Math.max(0, s.values[i] || 0), 0)));
    const rawMax = Math.max(...totals.flat(), 0);
    const { max, ticks } = niceAxis(rawMax);
    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', height: H, role: 'group', 'aria-label': ariaLabel });
    const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / max);

    for (let g = 0; g < ticks.length; g++) {
      const v = ticks[g];
      svg.append(el('line', { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: g === 0 ? 'grid zero' : 'grid' }));
      svg.append(el('text', { x: pad.l - 8, y: y(v) + 4, 'text-anchor': 'end', class: 'axis' }, format(v)));
    }
    const slot = (W - pad.l - pad.r) / labels.length;
    const barW = Math.max(3, Math.min(22, (slot * 0.72) / stacks.length));
    const gap = stacks.length > 1 ? 2 : 0;
    const every = Math.max(1, Math.ceil(labels.length / Math.max(1, Math.floor((W - pad.l) / 44))));
    const prev = memory.get(container) ?? new Map();
    const next = new Map();
    const tweens = [];
    const initialTabIndex = selected != null && selected >= 0 && selected < labels.length ? selected : labels.length - 1;

    let activeTouchIndex = -1;
    const clearTouchActive = () => {
      activeTouchIndex = -1;
      for (const c of svg.querySelectorAll('.col')) {
        c.classList.remove('touch-active');
        delete c.dataset.armed;
      }
    };
    const onOutsidePointerDown = (e) => {
      if (!svg.isConnected) { document.removeEventListener('pointerdown', onOutsidePointerDown); return; }
      if (!svg.contains(e.target)) { clearTouchActive(); hideTip(); }
    };
    document.addEventListener('pointerdown', onOutsidePointerDown);

    labels.forEach((label, i) => {
      const x0 = pad.l + slot * i + (slot - (barW + gap) * stacks.length + gap) / 2;
      const col = el('g', { class: `col${i === selected ? ' selected' : ''}` });
      col.append(el('rect', { x: pad.l + slot * i + 1, y: pad.t, width: slot - 2, height: H - pad.t - pad.b, rx: 6, class: 'col-bg' }));
      const lines = [];
      stacks.forEach((k, si) => {
        let base = 0;
        for (const s of series.filter((x) => (x.stack ?? x.name) === k)) {
          const v = Math.max(0, s.values[i] || 0);
          lines.push([s, s.values[i] || 0]);
          const top = y(base + v);
          const h = Math.max(0, y(base) - top);
          const key = `${label}|${s.name}`;
          const from = prev.get(key) ?? { y: y(0), h: 0 };
          const r = el('rect', { x: x0 + si * (barW + gap), y: from.y, width: barW, height: from.h, class: `bar ${s.className || ''}`, rx: Math.min(4, barW / 3) });
          col.append(r);
          next.set(key, { y: top, h });
          tweens.push({ r, from, to: { y: top, h } });
          base += v;
        }
      });
      if (i % every === 0 || i === selected) {
        col.append(el('text', { x: pad.l + slot * i + slot / 2, y: H - 7, 'text-anchor': 'middle', class: `axis${i === selected ? ' current' : ''}` }, label));
      }
      const summary = lines.filter(([, v]) => v).map(([s, v]) => `${s.name} ${full(v)}`).join(', ') || 'nothing';
      col.setAttribute('aria-label', `${label}: ${summary}`);
      const baseTipHtml = `<strong>${esc(label)}</strong>${lines.map(([s, v]) =>
        `<div><span><i class="sw ${s.className || ''}"></i>${esc(s.name)}</span><span>${full(v)}</span></div>`).join('')}`;
      const touchTipHtml = onClick ? `${baseTipHtml}<div class="tip-hint">Tap again to open</div>` : baseTipHtml;
      let lastPointerType = 'mouse';
      let openedOnTouch = false;
      col.addEventListener('pointerdown', (e) => {
        lastPointerType = e.pointerType || 'mouse';
        if (e.pointerType !== 'mouse') {
          if (onClick && activeTouchIndex === i && col.dataset.armed === '1') {
            openedOnTouch = true;
          } else {
            openedOnTouch = false;
            const wasSame = activeTouchIndex === i;
            clearTouchActive();
            if (!wasSame || onClick) {
              activeTouchIndex = i;
              col.classList.add('touch-active');
              if (onClick) col.dataset.armed = '1';
              showTipForEl(col, touchTipHtml);
            } else {
              hideTip();
            }
          }
        } else {
          openedOnTouch = false;
        }
      });
      col.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') showTip(e, baseTipHtml); });
      col.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hideTip(); });
      if (onClick) {
        col.setAttribute('tabindex', i === initialTabIndex ? '0' : '-1');
        col.setAttribute('role', 'button');
        col.addEventListener('focus', () => {
          for (const other of svg.querySelectorAll('.col')) other.setAttribute('tabindex', other === col ? '0' : '-1');
          showTipForEl(col, baseTipHtml);
        });
        col.addEventListener('blur', () => { clearTouchActive(); hideTip(); });
        col.addEventListener('click', (e) => {
          if (lastPointerType !== 'mouse' && e.detail > 0 && !openedOnTouch) {
            e.preventDefault();
            return;
          }
          clearTouchActive();
          hideTip();
          onClick(i);
        });
        col.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') { clearTouchActive(); hideTip(); return; }
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); clearTouchActive(); hideTip(); onClick(i); }
          if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            e.preventDefault();
            const cols = [...svg.querySelectorAll('.col')];
            const nextCol = cols[(i + (e.key === 'ArrowRight' ? 1 : cols.length - 1)) % cols.length];
            if (nextCol) {
              for (const other of cols) other.setAttribute('tabindex', other === nextCol ? '0' : '-1');
              nextCol.focus();
            }
          }
        });
      } else {
        col.setAttribute('role', 'img');
      }
      svg.append(col);
    });
    container.replaceChildren(svg);
    memory.set(container, next);

    const finish = () => tweens.forEach(({ r, to }) => { r.setAttribute('y', to.y); r.setAttribute('height', to.h); });
    if (reduceMotion()) return finish();
    const start = performance.now();
    const duration = prev.size ? 520 : 640;
    const frame = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const k = easeOut(t);
      for (const { r, from, to } of tweens) {
        r.setAttribute('y', from.y + (to.y - from.y) * k);
        r.setAttribute('height', Math.max(0, from.h + (to.h - from.h) * k));
      }
      if (t < 1) requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  /** Horizontal bars as HTML rows: [{ label, value, compare, onClick, note, tone }]. */
  function hbars(container, rows, { format = full, compareLabel = 'last month' } = {}) {
    const prev = memory.get(container) ?? new Map();
    const next = new Map();
    container.replaceChildren();
    if (!rows.length) {
      const p = document.createElement('p');
      p.className = 'bars-empty';
      p.textContent = 'Nothing here for this selection yet.';
      container.append(p);
      memory.delete(container);
      return;
    }
    const max = Math.max(...rows.map((r) => Math.max(r.value, r.compare ?? 0)), 1);
    const fills = [];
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
      fill.className = `hbar-fill${r.tone ? ` ${r.tone}` : ''}`;
      const target = Math.max(0, r.value / max);
      fill.style.transform = `scaleX(${prev.get(r.label) ?? 0})`;
      next.set(r.label, target);
      fills.push([fill, target]);
      track.append(fill);
      if (r.compare != null) {
        const mark = document.createElement('div');
        mark.className = 'hbar-mark';
        mark.style.left = `${Math.min(100, Math.max(0, (r.compare / max) * 100))}%`;
        mark.title = `${compareLabel}: ${format(r.compare)}`;
        track.append(mark);
      }
      row.append(head, track);
      row.setAttribute('aria-label', `${r.label}: ${format(r.value)}${r.compare != null ? `, ${compareLabel} ${format(r.compare)}` : ''}`);
      if (r.note) {
        const n = document.createElement('div');
        n.className = 'hbar-note';
        n.textContent = r.note;
        row.append(n);
      }
      container.append(row);
    }
    memory.set(container, next);
    // Next frame: let the fills grow (or shrink) to their new size.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      for (const [fill, target] of fills) fill.style.transform = `scaleX(${target})`;
    }));
  }

  /**
   * Multi-series line chart with optional horizontal reference lines/labels.
   * `series`: [{ key, name, className, points: [{ x, label, value, tip }] }]
   * `x` is a sortable numeric value (e.g. UTC epoch ms); `yMin`/`yMax` bound the axis.
   */
  function trendLines(
    container,
    { series, height = 240, yMin = 300, yMax = 850, yTicks = [300, 580, 670, 740, 800, 850], bands = [], formatY = (v) => String(v), ariaLabel = 'Line chart' }
  ) {
    hideTip();
    const active = (series || []).filter((s) => s.points && s.points.length);
    if (!active.length) {
      container.replaceChildren(Object.assign(document.createElement('p'), { className: 'chart-empty', textContent: 'No credit score readings match this filter yet.' }));
      return;
    }
    const W = Math.max(280, container.clientWidth || 640);
    const showBandLabels = W >= 520 && bands.length > 0;
    const H = height;
    const pad = { l: 40, r: showBandLabels ? 78 : 16, t: 14, b: 28 };
    const plotW = W - pad.l - pad.r;
    const plotH = H - pad.t - pad.b;

    const allPts = active.flatMap((s) => s.points);
    const xs = allPts.map((p) => p.x);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const spanX = maxX - minX;

    const xPos = (xv) => (spanX <= 0 ? pad.l + plotW / 2 : pad.l + ((xv - minX) / spanX) * plotW);
    const yPos = (yv) => pad.t + plotH * (1 - Math.max(0, Math.min(1, (yv - yMin) / (yMax - yMin || 1))));

    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', height: H, role: 'group', 'aria-label': ariaLabel });

    // Optional shaded score bands behind gridlines.
    for (const b of bands) {
      const top = yPos(b.to);
      const bot = yPos(b.from);
      if (bot > top) {
        svg.append(el('rect', { x: pad.l, y: top, width: plotW, height: bot - top, class: `band-rect ${b.className || ''}` }));
        if (showBandLabels && bot - top >= 14) {
          svg.append(el('text', { x: W - pad.r + 8, y: (top + bot) / 2 + 4, class: 'axis band-label' }, b.label));
        }
      }
    }

    // Horizontal reference ticks.
    for (const tick of yTicks) {
      const py = yPos(tick);
      svg.append(el('line', { x1: pad.l, x2: pad.l + plotW, y1: py, y2: py, class: tick === yMin ? 'grid zero' : 'grid band-ref' }));
      svg.append(el('text', { x: pad.l - 8, y: py + 4, 'text-anchor': 'end', class: 'axis' }, formatY(tick)));
    }

    // X-axis date ticks (up to ~6 evenly spaced labels).
    const uniqueX = [...new Map(allPts.map((p) => [p.x, p.shortLabel ?? p.label])).entries()].sort((a, b) => a[0] - b[0]);
    const maxLabels = Math.max(2, Math.floor(plotW / 72));
    const step = Math.max(1, Math.ceil(uniqueX.length / maxLabels));
    const last = uniqueX.length - 1;
    let shown = { x: -Infinity, lbl: null };
    uniqueX.forEach(([xv, lbl], idx) => {
      if (idx !== 0 && idx !== last && idx % step !== 0) return;
      const x = xPos(xv);
      // Readings are not evenly spaced, so leave out any label that would
      // repeat the one before it or run into it or into the last one.
      if (idx !== 0 && idx !== last && (lbl === shown.lbl || lbl === uniqueX[last][1] || x - shown.x < 72 || xPos(uniqueX[last][0]) - x < 80)) return;
      if (idx === last && idx !== 0 && x - shown.x < 80) return;
      shown = { x, lbl };
      const anchor = last === 0 ? 'middle' : idx === 0 ? 'start' : idx === last ? 'end' : 'middle';
      svg.append(el('text', { x, y: H - 7, 'text-anchor': anchor, class: 'axis' }, lbl));
    });

    // Series polylines and interactive dots.
    const dotList = [];
    const onOutsideTrendDown = (e) => {
      if (!svg.isConnected) { document.removeEventListener('pointerdown', onOutsideTrendDown); return; }
      if (!svg.contains(e.target)) hideTip();
    };
    document.addEventListener('pointerdown', onOutsideTrendDown);
    for (const s of active) {
      const sorted = [...s.points].sort((a, b) => a.x - b.x);
      if (sorted.length > 1) {
        const d = sorted.map((p, i) => `${i === 0 ? 'M' : 'L'}${xPos(p.x).toFixed(1)},${yPos(p.value).toFixed(1)}`).join(' ');
        svg.append(el('path', { d, fill: 'none', class: `line-path ${s.className || ''}` }));
      }
      sorted.forEach((p, i) => {
        const cx = xPos(p.x);
        const cy = yPos(p.value);
        const dot = el('circle', {
          cx: cx.toFixed(1),
          cy: cy.toFixed(1),
          r: sorted.length === 1 ? '5.5' : '4',
          class: `line-dot ${s.className || ''}`,
          role: 'img',
          tabindex: i === sorted.length - 1 && dotList.length === 0 ? '0' : '-1',
          'aria-label': `${s.name}, ${p.label}: ${p.value}`,
        });
        const hit = el('circle', {
          cx: cx.toFixed(1),
          cy: cy.toFixed(1),
          r: '16',
          fill: 'transparent',
          class: 'line-hit',
        });
        const tipHtml = p.tip || `<strong>${esc(s.name)}</strong><div><span>${esc(p.label)}</span><span>${esc(p.value)}</span></div>`;
        const bindTip = (target) => {
          target.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') showTip(e, tipHtml); });
          target.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') hideTip(); });
          target.addEventListener('pointerdown', (e) => { if (e.pointerType !== 'mouse') showTipForEl(dot, tipHtml); });
        };
        bindTip(dot);
        bindTip(hit);
        dot.addEventListener('focus', () => showTipForEl(dot, tipHtml));
        dot.addEventListener('blur', hideTip);
        dotList.push(dot);
        svg.append(hit, dot);
      });
    }

    dotList.forEach((dot, idx) => {
      dot.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { hideTip(); return; }
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const next = dotList[(idx + (e.key === 'ArrowRight' ? 1 : dotList.length - 1)) % dotList.length];
          dotList.forEach((d) => d.setAttribute('tabindex', d === next ? '0' : '-1'));
          next.focus();
        }
      });
    });
    container.replaceChildren(svg);
  }

  /**
   * Multi-series SVG line chart with optional area fill and vertical event
   * markers (e.g. when a new account first appears in balance history).
   * `points`: [{ date, notes }], `notes` being extra lines for the tooltip
   * `band`: { low, high, className }, a shaded range behind the lines
   * `series`: [{ name, values, className, dashed, area }]
   * `events`: [{ date, label, detail }]
   */
  /** One small line with no axes. The label says in words what it shows. */
  function spark(container, values, ariaLabel) {
    const low = Math.min(...values);
    const span = Math.max(...values) - low || 1;
    const at = values.map((v, i) => `${((i / (values.length - 1)) * 100).toFixed(2)},${(37 - ((v - low) / span) * 34).toFixed(2)}`).join(' L');
    const svg = el('svg', { viewBox: '0 0 100 40', preserveAspectRatio: 'none', class: 'spark', role: 'img', 'aria-label': ariaLabel });
    svg.append(el('path', { d: `M0,40 L${at} L100,40 Z`, class: 'line-area c-net' }), el('path', { d: `M${at}`, class: 'line-path c-net', fill: 'none', 'vector-effect': 'non-scaling-stroke' }));
    container.replaceChildren(svg);
  }

  /** Ribbons from where money came from to where it went. Both sides add up to the same total. */
  function flow(container, { from, to, ariaLabel, format = full }) {
    const SCALE = 160;
    const ROW = container.clientWidth < 560 ? 44 : 28; // rows are buttons: big enough for a thumb on a phone
    const GAP = ROW === 44 ? 0 : 3;
    const total = to.reduce((sum, r) => sum + r.value, 0);
    const size = (r) => Math.max(2, (r.value / total) * SCALE);
    const html = (tag, attrs, ...children) => {
      const e = document.createElement(tag);
      for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
      e.append(...children);
      return e;
    };
    let y = 0;
    const rows = to.map((r) => {
      const height = Math.max(ROW, size(r));
      const row = { ...r, top: y + (height - size(r)) / 2, size: size(r), height };
      y += height + GAP;
      return row;
    });
    const H = y - GAP;
    const used = rows.reduce((sum, r) => sum + r.size, 0);
    const start = (H - used) / 2;
    const svg = el('svg', { viewBox: `0 0 100 ${H}`, preserveAspectRatio: 'none', height: H, 'aria-hidden': 'true' });
    let out = start;
    for (const r of rows) {
      svg.append(el('path', {
        d: `M3,${out} C50,${out} 50,${r.top} 97,${r.top} V${r.top + r.size} C50,${r.top + r.size} 50,${out + r.size} 3,${out + r.size} Z`,
        style: `fill:${r.color}`, class: 'flow-ribbon',
      }), el('rect', { x: 97, y: r.top, width: 3, height: r.size, style: `fill:${r.color}` }));
      out += r.size;
    }
    let at = start;
    const fromTotal = from.reduce((sum, r) => sum + r.value, 0);
    for (const f of from) {
      const height = (f.value / fromTotal) * used;
      svg.append(el('rect', { x: 0, y: at, width: 3, height, style: `fill:${f.color}` }));
      at += height;
    }
    const source = html('div', { class: 'flow-from' }, ...from.map((f) => html('div', {}, html('span', {}, f.label), html('strong', {}, format(f.value)))));
    const list = html('ul', { class: 'flow-to' }, ...rows.map((r) => {
      const share = `${Math.round((r.value / total) * 100)}%`;
      const parts = [html('span', { class: 'flow-name' }, r.label), html('span', { class: 'flow-share' }, share), html('strong', {}, format(r.value))];
      const row = r.onClick ? html('button', { type: 'button' }, ...parts) : html('div', {}, ...parts);
      if (r.onClick) row.addEventListener('click', r.onClick);
      return html('li', { style: `height:${r.height}px;margin-bottom:${GAP}px` }, row);
    }));
    container.replaceChildren(html('div', { class: 'flow', role: 'group', 'aria-label': ariaLabel }, source, svg, list));
  }

  function lines(container, { points = [], series = [], events = [], band = null, height = 240, format = compact, ariaLabel = 'Line chart', onSelectDate } = {}) {
    if (!document.activeElement?.closest?.('svg') || container.contains(document.activeElement)) hideTip();
    if (!points.length || !series.length) {
      container.replaceChildren(Object.assign(document.createElement('p'), { className: 'chart-empty', textContent: 'No balance history recorded yet.' }));
      return;
    }
    const W = Math.max(300, container.clientWidth || 640);
    const H = height;
    const pad = { l: 56, r: 16, t: 16, b: 28 };
    const allVals = [...series.map((s) => s.values), ...(band ? [band.low, band.high] : [])].flatMap((values) => values.filter((v) => v != null && Number.isFinite(v)));
    if (!allVals.length) {
      container.replaceChildren(Object.assign(document.createElement('p'), { className: 'chart-empty', textContent: 'No balance history recorded yet.' }));
      return;
    }
    let minVal = Math.min(...allVals);
    let maxVal = Math.max(...allVals);
    if (minVal > 0 && minVal < maxVal * 0.25) minVal = 0;
    if (minVal === maxVal) {
      const bump = Math.max(10000, Math.abs(maxVal) * 0.1);
      minVal -= bump;
      maxVal += bump;
    } else {
      const span = maxVal - minVal;
      minVal -= span * 0.08;
      maxVal += span * 0.08;
    }
    const valSpan = maxVal - minVal || 1;
    const plotW = W - pad.l - pad.r;
    const plotH = H - pad.t - pad.b;
    const x = (i) => (points.length === 1 ? pad.l + plotW / 2 : pad.l + (i / (points.length - 1)) * plotW);
    const y = (v) => pad.t + plotH * (1 - (v - minVal) / valSpan);

    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', height: H, role: 'group', 'aria-label': ariaLabel, class: 'line-svg' });

    // Horizontal gridlines
    for (let g = 0; g <= 4; g++) {
      const v = minVal + (valSpan / 4) * g;
      const gy = y(v);
      svg.append(el('line', { x1: pad.l, x2: W - pad.r, y1: gy, y2: gy, class: Math.abs(v) < 1 ? 'grid zero' : 'grid' }));
      svg.append(el('text', { x: pad.l - 8, y: gy + 4, 'text-anchor': 'end', class: 'axis' }, format(v)));
    }
    if (minVal < 0 && maxVal > 0) {
      const zy = y(0);
      svg.append(el('line', { x1: pad.l, x2: W - pad.r, y1: zy, y2: zy, class: 'grid zero' }));
    }

    // Event markers map by date
    const eventsByDate = new Map();
    for (const ev of events) {
      if (!eventsByDate.has(ev.date)) eventsByDate.set(ev.date, []);
      eventsByDate.get(ev.date).push(ev);
    }
    const dateIdx = new Map(points.map((p, i) => [p.date, i]));
    for (const [dt, evList] of eventsByDate.entries()) {
      const idx = dateIdx.get(dt);
      if (idx == null) continue;
      const ex = x(idx);
      svg.append(el('line', { x1: ex, x2: ex, y1: pad.t, y2: H - pad.b, class: 'event-guide' }));
      const dot = el('circle', { cx: ex, cy: pad.t + 5, r: 3.5, class: 'event-dot' });
      dot.append(el('title', {}, evList.map((e) => `${e.label}: ${e.detail || ''}`).join('\n')));
      svg.append(dot);
    }

    if (band) {
      const edge = (values) => values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
      svg.append(el('path', { d: `M${[...edge(band.high), ...edge(band.low).reverse()].join(' L')} Z`, class: `line-area ${band.className || ''}` }));
    }

    // Draw series (area first, then strokes)
    for (const s of series) {
      const pts = [];
      points.forEach((_, i) => {
        const v = s.values[i];
        if (v != null && Number.isFinite(v)) pts.push([x(i), y(v)]);
      });
      if (!pts.length) continue;
      const d = pts.map(([px, py], i) => `${i === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)}`).join(' ');
      if (s.area && pts.length > 1) {
        const baseY = y(Math.max(minVal, Math.min(maxVal, 0)));
        const areaD = `${d} L${pts.at(-1)[0].toFixed(1)},${baseY.toFixed(1)} L${pts[0][0].toFixed(1)},${baseY.toFixed(1)} Z`;
        svg.append(el('path', { d: areaD, class: `line-area ${s.className || ''}` }));
      }
      if (pts.length > 1) {
        svg.append(el('path', {
          d,
          class: `line-path ${s.className || ''}${s.dashed ? ' dashed' : ''}`,
          fill: 'none',
        }));
      }
      // Highlight last point
      const last = pts.at(-1);
      svg.append(el('circle', { cx: last[0], cy: last[1], r: 3.5, class: `line-end-dot ${s.className || ''}` }));
    }

    // X-axis labels
    const labelCount = Math.min(points.length, Math.max(2, Math.floor(plotW / 84)));
    const labelIndices = new Set([0, points.length - 1]);
    for (let k = 1; k < labelCount - 1; k++) {
      labelIndices.add(Math.round((k / (labelCount - 1)) * (points.length - 1)));
    }
    const spansYears = points.length > 1 && points[0].date.slice(0, 4) !== points[points.length - 1].date.slice(0, 4)
      && Date.parse(points[points.length - 1].date) - Date.parse(points[0].date) > 60 * 86400000; // a few weeks need the day, not the year
    const fmtDate = (iso) => {
      const [yy, mm, dd] = iso.split('-').map(Number);
      const dt = new Date(Date.UTC(yy, mm - 1, dd));
      if (spansYears) {
        return `${dt.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })} '${String(yy).slice(2)}`;
      }
      return dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    };
    for (const idx of [...labelIndices].sort((a, b) => a - b)) {
      const anchor = idx === 0 ? 'start' : idx === points.length - 1 ? 'end' : 'middle';
      svg.append(el('text', { x: x(idx), y: H - 8, 'text-anchor': anchor, class: 'axis' }, fmtDate(points[idx].date)));
    }

    // Hover / touch crosshair & tooltip
    const hoverLine = el('line', { x1: 0, x2: 0, y1: pad.t, y2: H - pad.b, class: 'hover-guide', visibility: 'hidden' });
    const hoverDots = series.map((s) => el('circle', { cx: 0, cy: 0, r: 4.5, class: `hover-dot ${s.className || ''}`, visibility: 'hidden' }));
    svg.append(hoverLine, ...hoverDots);

    let activeIdx = points.length - 1;
    const renderIndexTip = (idx, clientX, clientY) => {
      activeIdx = Math.max(0, Math.min(points.length - 1, idx));
      const p = points[activeIdx];
      const hx = x(activeIdx);
      hoverLine.setAttribute('x1', hx);
      hoverLine.setAttribute('x2', hx);
      hoverLine.setAttribute('visibility', 'visible');
      series.forEach((s, si) => {
        const v = s.values[activeIdx];
        if (v != null && Number.isFinite(v)) {
          hoverDots[si].setAttribute('cx', hx);
          hoverDots[si].setAttribute('cy', y(v));
          hoverDots[si].setAttribute('visibility', 'visible');
        } else {
          hoverDots[si].setAttribute('visibility', 'hidden');
        }
      });
      const evs = eventsByDate.get(p.date) || [];
      const html =
        `<strong>${esc(p.date)}</strong>` +
        series
          .map((s) => {
            const v = s.values[activeIdx];
            if (v == null || !Number.isFinite(v)) return '';
            return `<div><span><i class="sw ${s.className || ''}"></i>${esc(s.name)}</span><span>${full(v)}</span></div>`;
          })
          .join('') +
        (p.notes ?? []).map((n) => `<div>${esc(n)}</div>`).join('') +
        evs.map((e) => `<div class="tip-event">${esc(e.label)}${e.detail ? `: ${esc(e.detail)}` : ''}</div>`).join('');
      if (clientX != null && clientY != null) {
        showTipAt(clientX, clientY, html);
      } else {
        const rect = svg.getBoundingClientRect();
        showTipAt(rect.left + (hx / W) * rect.width, rect.top + 36, html);
      }
    };
    const clearHover = () => {
      hoverLine.setAttribute('visibility', 'hidden');
      hoverDots.forEach((d) => d.setAttribute('visibility', 'hidden'));
      hideTip();
    };

    const overlay = el('rect', {
      x: pad.l,
      y: pad.t,
      width: Math.max(1, plotW),
      height: Math.max(1, plotH),
      fill: 'transparent',
      tabindex: '0',
      role: 'application',
      'aria-label': `${ariaLabel}. Use left and right arrow keys to inspect dates.`,
    });
    const idxFromClientX = (clientX) => {
      const rect = svg.getBoundingClientRect();
      const svgX = ((clientX - rect.left) / Math.max(1, rect.width)) * W;
      const frac = Math.max(0, Math.min(1, (svgX - pad.l) / Math.max(1, plotW)));
      return Math.round(frac * (points.length - 1));
    };
    overlay.addEventListener('pointermove', (e) => {
      renderIndexTip(idxFromClientX(e.clientX), e.clientX, e.clientY);
    });
    overlay.addEventListener('pointerdown', (e) => {
      const idx = idxFromClientX(e.clientX);
      renderIndexTip(idx, e.clientX, e.clientY);
      if (onSelectDate) onSelectDate(points[idx].date, idx);
    });
    overlay.addEventListener('pointerleave', clearHover);
    overlay.addEventListener('blur', clearHover);
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { clearHover(); return; }
      if (e.key === 'ArrowLeft') { e.preventDefault(); renderIndexTip(activeIdx - 1); }
      if (e.key === 'ArrowRight') { e.preventDefault(); renderIndexTip(activeIdx + 1); }
    });
    svg.append(overlay);
    container.replaceChildren(svg);
  }

  window.Charts = { bars, flow, hbars, lines, spark, trendLines, compact, hideTip, setCurrency: (code) => { currency = code; } };
})();
