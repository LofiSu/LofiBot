// LofiBot 提示词设计 —— 交互式查看器（依赖 prompt-data.js 与 arch-engine.js）
(() => {
  const P = window.PROMPTS
  if (!P || !window.Arch) return
  const { $, $$, html, segButtons } = window.Arch
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const orig = (text, label = '原文（英文）', open = true) =>
    `<details class="orig"${open ? ' open' : ''}><summary>${label}</summary><pre class="prompt">${esc(text)}</pre></details>`
  const paras = list => list.map(p => `<p>${p}</p>`).join('')

  /* ---------- 1. 一次调用里装了什么 ---------- */
  const OPTIONAL = new Set(['task', 'summary', 'memory', 'retrieved'])
  const SAME = { system: '每轮相同，可被缓存', tools: '按角色固定' }
  {
    const fig = $('#figPromptStack')
    if (fig) {
      const host = $('.ifig-canvas', fig), panel = $('.ifig-panel', fig)
      const rows = P.stack.filter(s => s.id !== 'tools')
      const tools = P.stack.find(s => s.id === 'tools')
      const row = s => `<button type="button" class="prow${OPTIONAL.has(s.id) ? ' opt' : ''}${s.id === 'system' ? ' fixed' : ''}" data-k="${s.id}">
        <span class="pname">${s.name}</span><span class="prole">${s.role}</span>
        <span class="ptag">${SAME[s.id] || (OPTIONAL.has(s.id) ? '可选' : '随轮次变化')}</span></button>`
      host.innerHTML = `<div class="pcanvas"><div class="pstack">${rows.map(row).join('')}</div>
        <div class="psep">下面这项不是消息，随请求一起发出</div><div class="pstack">${row(tools)}</div></div>`
      $$('.prow', host).forEach(b => b.addEventListener('click', () => {
        $$('.prow', host).forEach(x => { x.classList.toggle('sel', x === b); x.setAttribute('aria-pressed', String(x === b)) })
        const s = P.stack.find(x => x.id === b.dataset.k)
        panel.innerHTML = `<div class="k">${s.role}${OPTIONAL.has(s.id) ? ' · 可选' : ''}</div><h4>${s.name}</h4>${paras(s.zh)}${orig(s.text, '示例', true)}`
      }))
      $('.prow', host).click()
    }
  }

  /* ---------- 2. 系统提示的 33 段 ---------- */
  const KIND = { b: ['内置', 'k-b'], f: ['主人文件', 'k-f'], d: ['程序生成', 'k-d'], r: ['按角色', 'k-r'] }
  {
    const fig = $('#figPromptSections')
    if (fig) {
      const host = $('.ifig-canvas', fig), panel = $('.ifig-panel', fig)
      const legend = Object.values(KIND).map(([n, c]) => `<span><i class="${c}"></i>${n}</span>`).join('')
      const groups = P.groups.map((g, gi) => {
        const items = P.sections.filter(s => s.g === gi).map(s =>
          `<button type="button" class="pchip ${KIND[s.kind][1]}" data-n="${s.n}"><span class="n">${String(s.n).padStart(2, '0')}</span>${s.name}</button>`).join('')
        return `<div class="pg"><div class="pg-h">${g}</div><div class="pg-items">${items}</div></div>`
      }).join('')
      host.innerHTML = `<div class="pcanvas"><div class="plegend">${legend}<span class="plegend-note">按从上到下、从左到右的顺序拼成系统提示</span></div><div class="pgrid">${groups}</div></div>`
      const show = n => {
        const s = P.sections.find(x => x.n === n)
        $$('.pchip', host).forEach(b => { b.classList.toggle('sel', +b.dataset.n === n); b.setAttribute('aria-pressed', String(+b.dataset.n === n)) })
        const [kname] = KIND[s.kind]
        const where = s.kind === 'f' || s.kind === 'd' ? `${kname}：${s.src}` : kname
        const head = `<div class="k">第 ${s.n} 段 · ${s.id} · ${where}</div><h4>${s.name}</h4>${paras(s.zh)}`
        if (s.kind !== 'r') {
          panel.innerHTML = head + orig(s.text, s.kind === 'f' ? '原文：前面的说明是内置的，方括号里换成你文件里的内容' : '原文（英文）')
          return
        }
        panel.innerHTML = head + '<div class="seg prole-seg"></div><div class="prole-body"></div>'
        const body = $('.prole-body', panel)
        const setRole = k => {
          const r = P.roles[k]
          body.innerHTML = `<h4 class="sub">${r.name}</h4><ul class="pl">${r.zh.map(x => `<li>${x}</li>`).join('')}</ul>${orig(r.text, '原文（英文）')}`
        }
        segButtons($('.prole-seg', panel), Object.entries(P.roles).map(([k, v]) => [k, v.name.split('（')[0]]), 'router', setRole)
        setRole('router')
      }
      $$('.pchip', host).forEach(b => b.addEventListener('click', () => show(+b.dataset.n)))
      show(1)
    }
  }

  /* ---------- 3. 本轮提示 ---------- */
  {
    const fig = $('#figPromptTurns')
    if (fig) {
      const panel = $('.ifig-panel', fig)
      $('.ifig-stage', fig)?.remove()
      const draw = k => {
        const t = P.turns[k]
        panel.innerHTML = `<div class="k">发给 ${t.who} · ${t.when}</div><h4>${t.name}</h4>${paras(t.zh)}${orig(t.text, '示例：固定的句子是仓库原文，字段的值是我填的示意', true)}`
      }
      segButtons($('[data-role=turns]', fig), Object.entries(P.turns).map(([k, v]) => [k, v.name]), 'conv', draw)
      draw('conv')
    }
  }

  /* ---------- 4. 专用小提示词 ---------- */
  {
    const fig = $('#figPromptCalls')
    if (fig) {
      const panel = $('.ifig-panel', fig)
      $('.ifig-stage', fig)?.remove()
      const draw = k => {
        const c = P.calls[k]
        panel.innerHTML = `<div class="k">${c.who} · ${c.when}</div><h4>${c.name}</h4>${paras(c.zh)}
          <p><strong>输入：</strong>${c.input}</p><p><strong>输出：</strong>${c.output}</p>${orig(c.text, '原文（英文）', true)}`
      }
      segButtons($('[data-role=calls]', fig), Object.entries(P.calls).map(([k, v]) => [k, v.name]), 'assess', draw)
      draw('assess')
    }
  }
})()
