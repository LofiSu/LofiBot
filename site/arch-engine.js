// LofiBot 架构图 —— 通用绘图工具（零依赖）
(() => {
  const NS = 'http://www.w3.org/2000/svg'
  const $ = (s, r = document) => r.querySelector(s)
  const $$ = (s, r = document) => [...r.querySelectorAll(s)]
  const mk = (tag, attrs = {}, parent) => {
    const n = document.createElementNS(NS, tag)
    for (const k in attrs) n.setAttribute(k, attrs[k])
    if (parent) parent.appendChild(n)
    return n
  }
  const html = (title, paras, k) =>
    `${k ? `<div class="k">${k}</div>` : ''}${title ? `<h4>${title}</h4>` : ''}${paras.map(p => `<p>${p}</p>`).join('')}`
  const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches
  // 估算小标签宽度：中文约 12px，英文约 6.6px
  const chipW = s => Math.round([...s].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 12 : c === ' ' ? 3.5 : 6.6), 0) + 16)
  let uid = 0

  function packRows(items, max) {
    const rows = [[]]; let w = 0
    for (const it of items) {
      const cw = chipW(it)
      if (rows[rows.length - 1].length && w + 6 + cw > max) { rows.push([]); w = 0 }
      const row = rows[rows.length - 1]
      w += (row.length ? 6 : 0) + cw
      row.push([it, cw])
    }
    return rows
  }

  /**
   * 节点图。node: {id,x,y,w,h,t,s?,items?,soft?}
   * edge: {id,from,to,pts?,label?,at?,dx?,dy?,dash?,both?}
   */
  function diagram(host, spec, onPick) {
    const id = 'g' + (++uid)
    const svg = mk('svg', { viewBox: spec.viewBox, class: 'dg', role: onPick ? 'group' : 'img', 'aria-label': spec.label || '架构图' })
    host.innerHTML = ''; host.appendChild(svg)
    const defs = mk('defs', {}, svg)
    for (const [n, cls] of [['a', 'ah'], ['h', 'ah on']]) {
      const m = mk('marker', { id: `${id}${n}`, viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' }, defs)
      mk('path', { d: 'M0,0 L8,4 L0,8z', class: cls }, m)
    }
    for (const g of spec.groups || []) {
      mk('rect', { x: g.x, y: g.y, width: g.w, height: g.h, rx: 8, class: 'grp' }, svg)
      const t = mk('text', { x: g.x + 10, y: g.y - 6, class: 'gl' }, svg); t.textContent = g.label
    }
    for (const L of spec.texts || []) {
      const t = mk('text', { x: L.x, y: L.y, class: L.cls || 'gl', 'text-anchor': L.anchor || 'start' }, svg); t.textContent = L.t
    }
    const gE = mk('g', {}, svg), gN = mk('g', {}, svg), gL = mk('g', {}, svg), gD = mk('g', {}, svg)
    const byId = Object.fromEntries(spec.nodes.map(n => [n.id, n]))
    const nodes = {}, edges = {}
    for (const n of spec.nodes) {
      const g = mk('g', { class: 'nd' + (n.soft ? ' soft' : '') + (onPick ? ' pick' : ''), 'data-id': n.id }, gN)
      if (onPick) { g.setAttribute('tabindex', '0'); g.setAttribute('role', 'button'); g.setAttribute('aria-pressed', 'false'); g.setAttribute('aria-label', n.t + (n.s ? '，' + n.s : '')) }
      mk('rect', { x: n.x, y: n.y, width: n.w, height: n.h, rx: 6, class: 'box' }, g)
      const cx = n.x + n.w / 2
      if (n.items && n.items.length) {
        const t = mk('text', { x: cx, y: n.y + 22, 'text-anchor': 'middle', class: 't' }, g); t.textContent = n.t
        packRows(n.items, n.w - 20).forEach((row, ri) => {
          const total = row.reduce((a, [, w]) => a + w, 0) + 6 * (row.length - 1)
          let x = n.x + (n.w - total) / 2
          const y = n.y + 34 + ri * 26
          for (const [label, w] of row) {
            mk('rect', { x, y, width: w, height: 20, rx: 10, class: 'chip-r' }, g)
            const ct = mk('text', { x: x + w / 2, y: y + 14, 'text-anchor': 'middle', class: 'chip-t' }, g); ct.textContent = label
            x += w + 6
          }
        })
      } else {
        const cy = n.y + n.h / 2
        const t = mk('text', { x: cx, y: n.s ? cy - 6 : cy + 4, 'text-anchor': 'middle', class: 't' }, g); t.textContent = n.t
        if (n.s) { const s = mk('text', { x: cx, y: cy + 13, 'text-anchor': 'middle', class: 's' }, g); s.textContent = n.s }
      }
      if (onPick) {
        const pick = () => onPick(n.id)
        g.addEventListener('click', pick)
        g.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick() } })
      }
      nodes[n.id] = g
    }
    for (const e of spec.edges || []) {
      const pts = e.pts || autoPts(byId[e.from], byId[e.to])
      const g = mk('g', { class: 'eg' + (e.dash ? ' dash' : '') }, gE)
      const p = mk('path', { d: path(pts), 'marker-end': `url(#${id}a)` }, g)
      if (e.both) p.setAttribute('marker-start', `url(#${id}a)`)
      let lab = null
      if (e.label) {
        const L = p.getTotalLength(), m = p.getPointAtLength(L * (e.at ?? 0.5))
        lab = mk('text', { x: m.x + (e.dx || 0), y: m.y + (e.dy ?? -6), 'text-anchor': e.anchor || 'middle', class: 'el' }, gL)
        lab.textContent = e.label
      }
      edges[e.id] = { g, p, lab, spec: e }
    }
    return {
      svg, nodes,
      select(nid) { for (const k in nodes) { nodes[k].classList.toggle('sel', k === nid); if (onPick) nodes[k].setAttribute('aria-pressed', String(k === nid)) } },
      light(ns = [], es = []) {
        svg.classList.toggle('dim', ns.length + es.length > 0)
        for (const k in nodes) nodes[k].classList.toggle('on', ns.includes(k))
        for (const k in edges) {
          const on = es.includes(k), E = edges[k]
          E.g.classList.toggle('on', on); E.lab && E.lab.classList.toggle('on', on)
          const m = `url(#${id}${on ? 'h' : 'a'})`
          E.p.setAttribute('marker-end', m); if (E.spec.both) E.p.setAttribute('marker-start', m)
        }
      },
      near(nid) {
        const es = (spec.edges || []).filter(e => e.from === nid || e.to === nid)
        return [[nid, ...es.map(e => (e.from === nid ? e.to : e.from))], es.map(e => e.id)]
      },
      travel(eid, rev) {
        const E = edges[eid]; if (!E || reduced()) return Promise.resolve()
        const L = E.p.getTotalLength(), c = mk('circle', { r: 4.5, class: 'dot' }, gD)
        const back = rev ?? E.spec.reverse
        return new Promise(res => {
          const t0 = performance.now(), dur = Math.min(900, 300 + L * 0.9)
          const step = now => {
            const k = Math.min(1, (now - t0) / dur), q = 1 - Math.pow(1 - k, 2)
            const pt = E.p.getPointAtLength(L * (back ? 1 - q : q))
            c.setAttribute('cx', pt.x); c.setAttribute('cy', pt.y)
            k < 1 ? requestAnimationFrame(step) : (c.remove(), res())
          }
          requestAnimationFrame(step)
        })
      },
    }
  }
  function autoPts(a, b) {
    const ox1 = Math.max(a.x, b.x), ox2 = Math.min(a.x + a.w, b.x + b.w)
    if (ox2 - ox1 > 12) { const x = (ox1 + ox2) / 2; return a.y + a.h <= b.y ? [[x, a.y + a.h], [x, b.y - 2]] : [[x, a.y], [x, b.y + b.h + 2]] }
    const oy1 = Math.max(a.y, b.y), oy2 = Math.min(a.y + a.h, b.y + b.h)
    if (oy2 - oy1 > 12) { const y = (oy1 + oy2) / 2; return a.x + a.w <= b.x ? [[a.x + a.w, y], [b.x - 2, y]] : [[a.x, y], [b.x + b.w + 2, y]] }
    const ax = a.x + a.w <= b.x ? a.x + a.w : a.x, bx = a.x + a.w <= b.x ? b.x - 2 : b.x + b.w + 2
    return [[ax, a.y + a.h / 2], [bx, b.y + b.h / 2]]
  }
  function path(pts, r = 8) {
    let d = `M${pts[0][0]},${pts[0][1]}`
    for (let i = 1; i < pts.length - 1; i++) {
      const [px, py] = pts[i - 1], [cx, cy] = pts[i], [nx, ny] = pts[i + 1]
      const d1 = Math.hypot(cx - px, cy - py), d2 = Math.hypot(nx - cx, ny - cy), rr = Math.min(r, d1 / 2, d2 / 2)
      d += ` L${cx - (cx - px) / d1 * rr},${cy - (cy - py) / d1 * rr} Q${cx},${cy} ${cx + (nx - cx) / d2 * rr},${cy + (ny - cy) / d2 * rr}`
    }
    const l = pts[pts.length - 1]; return d + ` L${l[0]},${l[1]}`
  }
  function segButtons(host, items, cur, onPick) {
    host.innerHTML = items.map(([k, label]) => `<button type="button" data-k="${k}" class="${k === cur ? 'on' : ''}" aria-pressed="${k === cur}">${label}</button>`).join('')
    const sync = () => $$('button', host).forEach(x => x.setAttribute('aria-pressed', String(x.classList.contains('on'))))
    $$('button', host).forEach(b => b.addEventListener('click', () => {
      $$('button', host).forEach(x => x.classList.toggle('on', x === b)); sync(); onPick(b.dataset.k)
    }))
    // other code may change the highlighted choice; keep the exposed state in step
    new MutationObserver(sync).observe(host, { attributes: true, subtree: true, attributeFilter: ['class'] })
  }
  window.Arch = { $, $$, mk, html, diagram, segButtons, path, chipW, reduced }
})()
