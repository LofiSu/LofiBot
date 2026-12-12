// LofiBot site — copy buttons, table-of-contents highlight, module-size chart.
(() => {
  // Copy buttons on code blocks
  document.querySelectorAll('pre').forEach(pre => {
    const b = document.createElement('button')
    b.className = 'copy'; b.type = 'button'; b.textContent = '复制'
    b.addEventListener('click', async () => {
      const text = pre.querySelector('code')?.innerText ?? pre.innerText
      try { await navigator.clipboard.writeText(text); b.textContent = '已复制' } catch { b.textContent = '复制失败' }
      setTimeout(() => { b.textContent = '复制' }, 1400)
    })
    pre.appendChild(b)
  })

  // Table of contents: open on wide screens, collapsible on small ones
  const tocd = document.getElementById('tocd')
  if (tocd && window.matchMedia('(min-width: 961px)').matches) tocd.open = true

  // Table of contents: highlight the section in view
  const toc = document.querySelectorAll('.toc a[href^="#"]')
  if (toc.length) {
    const byId = new Map([...toc].map(a => [a.getAttribute('href').slice(1), a]))
    const io = new IntersectionObserver(entries => {
      for (const e of entries) {
        if (!e.isIntersecting) continue
        toc.forEach(a => a.classList.remove('here'))
        byId.get(e.target.id)?.classList.add('here')
      }
    }, { rootMargin: '-15% 0px -75% 0px' })
    byId.forEach((_, id) => { const s = document.getElementById(id); if (s) io.observe(s) })
  }

  // Module size chart (single series, one hue, per-bar tooltip)
  const host = document.getElementById('sizeChart')
  if (host) {
    const rows = JSON.parse(host.dataset.rows)
    const total = rows.reduce((s, r) => s + r.lines, 0)
    const W = 720, labelW = 150, valueW = 64, rowH = 24, gap = 6, top = 4
    const H = top + rows.length * (rowH + gap)
    const max = Math.max(...rows.map(r => r.lines))
    const plotW = W - labelW - valueW
    const NS = 'http://www.w3.org/2000/svg'
    const svg = document.createElementNS(NS, 'svg')
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`)
    svg.setAttribute('role', 'img')
    svg.setAttribute('aria-label', host.getAttribute('aria-label') || '')
    const mk = (tag, attrs, parent = svg) => {
      const n = document.createElementNS(NS, tag)
      for (const k in attrs) n.setAttribute(k, attrs[k])
      parent.appendChild(n); return n
    }
    mk('line', { x1: labelW, x2: labelW, y1: 0, y2: H - gap, class: 'axis' })
    const tip = document.createElement('div'); tip.className = 'tip'; host.appendChild(tip)
    rows.forEach((r, i) => {
      const y = top + i * (rowH + gap)
      const g = mk('g', { class: 'bar-row' })
      const t = mk('text', { x: labelW - 12, y: y + rowH / 2 + 4, 'text-anchor': 'end', class: 'lab' }, g)
      t.textContent = r.name
      const w = Math.max(2, (r.lines / max) * plotW)
      // bar: square at the baseline, 4px rounded at the data end
      const rr = Math.min(4, w / 2)
      mk('path', {
        class: 'bar',
        d: `M${labelW},${y} H${labelW + w - rr} Q${labelW + w},${y} ${labelW + w},${y + rr} V${y + rowH - rr} Q${labelW + w},${y + rowH} ${labelW + w - rr},${y + rowH} H${labelW} Z`,
      }, g)
      const v = mk('text', { x: labelW + w + 8, y: y + rowH / 2 + 4, class: 'val' }, g)
      v.textContent = r.lines.toLocaleString('en-US')
      const hit = mk('rect', { x: 0, y: y - gap / 2, width: W, height: rowH + gap, class: 'bar-hit' }, g)
      hit.addEventListener('mousemove', ev => {
        const box = host.getBoundingClientRect()
        tip.innerHTML = `<strong>${r.name}</strong>　${r.lines.toLocaleString('en-US')} 行 · ${r.files} 个文件 · ${(r.lines / total * 100).toFixed(1)}%`
        tip.style.left = (ev.clientX - box.left) + 'px'
        tip.style.top = (ev.clientY - box.top) + 'px'
        tip.classList.toggle('below', i < 2)
        tip.classList.add('on')
      })
      hit.addEventListener('mouseleave', () => tip.classList.remove('on'))
    })
    host.prepend(svg)
  }
})()
