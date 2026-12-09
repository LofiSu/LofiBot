// LofiBot 架构图 —— 角色、工单状态、记忆、上下文、工具检查、主动事件、崩溃
(() => {
  const { $, $$, mk, html, diagram, segButtons, path } = window.Arch

  /* ---------------- 角色视角 ---------------- */
  const ROLES = {
    viewBox: '0 0 760 380', label: '三种角色能用到的东西',
    nodes: [
      { id: 'router', x: 300, y: 40, w: 160, h: 56, t: 'Router', s: '判断 · 回复' },
      { id: 'worker', x: 300, y: 162, w: 160, h: 56, t: 'Worker', s: '干活' },
      { id: 'watchdog', x: 300, y: 284, w: 160, h: 56, t: 'Watchdog', s: '看守' },
      { id: 'reply', x: 10, y: 20, w: 200, h: 48, t: '回复你', s: '经过发件箱' },
      { id: 'dispatch', x: 10, y: 96, w: 200, h: 48, t: '评估 · 开工单 · 停止', s: '工单和执行' },
      { id: 'mem', x: 10, y: 172, w: 200, h: 48, t: '记忆 · 对象读取', s: '按范围' },
      { id: 'tasks', x: 10, y: 248, w: 200, h: 48, t: '查看任务', s: '' },
      { id: 'fail', x: 10, y: 316, w: 200, h: 48, t: '提醒 · 标记失败', s: '' },
      { id: 'shell', x: 550, y: 20, w: 200, h: 48, t: '命令行 · 文件', s: '在沙箱里' },
      { id: 'browser', x: 550, y: 88, w: 200, h: 48, t: '浏览器 · MCP', s: '外部能力' },
      { id: 'agents', x: 550, y: 156, w: 200, h: 48, t: '本地编码助手', s: '不经过 shell' },
      { id: 'approve', x: 550, y: 224, w: 200, h: 48, t: '申请审批', s: '只能申请' },
      { id: 'vault', x: 550, y: 292, w: 200, h: 48, t: '填密码 · 开 PR', s: '批准以后' },
    ],
    edges: [
      { id: 'r-reply', from: 'router', to: 'reply', pts: [[300, 60], [212, 44]] },
      { id: 'r-disp', from: 'router', to: 'dispatch', pts: [[300, 80], [212, 120]] },
      { id: 'r-mem', from: 'router', to: 'mem', pts: [[300, 90], [212, 192]] },
      { id: 'r-tasks', from: 'router', to: 'tasks', pts: [[306, 96], [212, 268]] },
      { id: 'w-mem', from: 'worker', to: 'mem', pts: [[300, 190], [212, 198]] },
      { id: 'w-shell', from: 'worker', to: 'shell', pts: [[460, 172], [548, 44]] },
      { id: 'w-browser', from: 'worker', to: 'browser', pts: [[460, 180], [548, 112]] },
      { id: 'w-agents', from: 'worker', to: 'agents', pts: [[460, 188], [548, 180]] },
      { id: 'w-approve', from: 'worker', to: 'approve', pts: [[460, 198], [548, 248]] },
      { id: 'w-vault', from: 'worker', to: 'vault', pts: [[460, 208], [548, 316]] },
      { id: 'w-r', from: 'worker', to: 'router', label: '汇报', anchor: 'start', dx: 8, dy: 4 },
      { id: 'd-tasks', from: 'watchdog', to: 'tasks', pts: [[300, 300], [212, 276]] },
      { id: 'd-fail', from: 'watchdog', to: 'fail', pts: [[300, 324], [212, 340]] },
      { id: 'd-w', from: 'watchdog', to: 'worker', dash: true },
    ],
  }
  const ROLE_VIEWS = {
    router: {
      label: 'Router 视角', n: ['router', 'reply', 'dispatch', 'mem', 'tasks'], e: ['r-reply', 'r-disp', 'r-mem', 'r-tasks', 'w-r'],
      text: ['Router 能评估消息、开工单、停掉 Worker、读记忆、查看任务，也是唯一能回复你的角色。', '右边那一列它都碰不到：没有命令行，不能写文件，看不到浏览器和 MCP 工具，也不能填密码。它知道 Worker 做了什么，是因为 Worker 向它汇报，它自己没法去看。'],
    },
    worker: {
      label: 'Worker 视角', n: ['worker', 'mem', 'shell', 'browser', 'agents', 'approve', 'vault', 'router'], e: ['w-mem', 'w-shell', 'w-browser', 'w-agents', 'w-approve', 'w-vault', 'w-r'],
      text: ['Worker 拿着所有能改变外部世界的工具，但每样都有限制：命令在沙箱里跑，本地编码助手不经过 shell 启动，填密码和开 PR 要先经过你批准。', '它和外界沟通的唯一方式是向 Router 汇报。左上角的“回复你”它看不到，所以就算一段恶意网页内容骗过了 Worker，它也没法直接给你发消息。'],
    },
    watchdog: {
      label: '看守视角', n: ['watchdog', 'tasks', 'fail', 'worker'], e: ['d-tasks', 'd-fail', 'd-w'],
      text: ['看守的权限最小：只能查看任务、提醒 Worker、把任务标成失败。', '它不需要看懂任务内容，也不执行任何东西，作用是保证一个卡住的 Worker 不会一直占着位置。'],
    },
  }
  {
    const fig = $('#figRoles')
    if (fig) {
      const panel = $('.ifig-panel', fig)
      const show = k => { const v = ROLE_VIEWS[k]; d.light(v.n, v.e); d.select(k); panel.innerHTML = html(v.label, v.text) }
      const d = diagram($('.ifig-canvas', fig), ROLES, nid => {
        if (!ROLE_VIEWS[nid]) return
        show(nid); $$('[data-role=views] button', fig).forEach(b => b.classList.toggle('on', b.dataset.k === nid))
      })
      segButtons($('[data-role=views]', fig), Object.entries(ROLE_VIEWS).map(([k, v]) => [k, v.label]), 'router', show)
      show('router')
    }
  }

  /* ---------------- 工单状态 ---------------- */
  const LIFE = {
    viewBox: '0 0 760 330', label: '工作工单的状态变化',
    nodes: [
      { id: 'trigger', x: 4, y: 24, w: 120, h: 52, t: '触发', s: '已写进数据库' },
      { id: 'filtered', x: 4, y: 140, w: 120, h: 52, t: '已过滤', s: '永久标记' },
      { id: 'gate', x: 156, y: 24, w: 120, h: 52, t: '规则闸门', s: '命令 · @ 它' },
      { id: 'assess', x: 156, y: 140, w: 120, h: 52, t: '模型评估', s: 'Router' },
      { id: 'drop', x: 156, y: 256, w: 120, h: 52, t: '不接单', s: '' },
      { id: 'open', x: 308, y: 24, w: 120, h: 52, t: '工单打开', s: '写明范围' },
      { id: 'spec', x: 308, y: 140, w: 120, h: 52, t: '推测执行', s: '悄悄做' },
      { id: 'silent', x: 308, y: 256, w: 120, h: 52, t: '悄悄结束', s: '不发任何消息' },
      { id: 'run', x: 460, y: 24, w: 120, h: 52, t: '执行中', s: '一条执行记录' },
      { id: 'hold', x: 460, y: 140, w: 120, h: 52, t: '挂起', s: '等审批 · 暂停' },
      { id: 'wait', x: 460, y: 256, w: 120, h: 52, t: '卡住 · 在等', s: '工单还开着' },
      { id: 'end', x: 624, y: 24, w: 132, h: 52, t: '工单结束', s: '' },
    ],
    edges: [
      { id: 'a', from: 'trigger', to: 'gate' },
      { id: 'b', from: 'trigger', to: 'filtered', label: '没通过', anchor: 'start', dx: 8, dy: 4 },
      { id: 'c', from: 'gate', to: 'assess', label: '规则定不了', anchor: 'start', dx: 8, dy: 4 },
      { id: 'd', from: 'gate', to: 'open' },
      { id: 'e', from: 'assess', to: 'open', pts: [[276, 166], [292, 166], [292, 62], [306, 62]] },
      { id: 'f', from: 'assess', to: 'drop' },
      { id: 'g', from: 'open', to: 'run' },
      { id: 'h', from: 'open', to: 'spec' },
      { id: 'i', from: 'spec', to: 'silent', label: '不发', anchor: 'start', dx: 8, dy: 4 },
      { id: 'j', from: 'spec', to: 'run', label: '要发', at: 0.45, pts: [[428, 166], [444, 166], [444, 62], [458, 62]], anchor: 'start', dx: 6, dy: 4 },
      { id: 'k', from: 'run', to: 'hold', both: true },
      { id: 'l', from: 'hold', to: 'wait', label: '拒绝', anchor: 'start', dx: 8, dy: 4 },
      { id: 'm', from: 'run', to: 'end', label: '完成', dy: -7 },
      { id: 'n', from: 'wait', to: 'run', dash: true, pts: [[580, 272], [600, 272], [600, 62], [582, 62]], label: '新输入', at: 0.5, anchor: 'start', dx: 6, dy: 4 },
      { id: 'o', from: 'wait', to: 'end', dash: true, pts: [[580, 292], [690, 292], [690, 78]], label: '看守判失败', at: 0.6, anchor: 'start', dx: 6, dy: 4 },
    ],
  }
  const LIFE_INFO = {
    trigger: ['触发已写入', '所有收到的事件在处理之前都先写进数据库，包括你在命令行和桌面客户端说的话、定时任务和后续检查。私聊消息会挂到 Router 的对话工单上，不走这张图里的判定；Router 决定干活时开出的工作工单，从“工单打开”开始走。'],
    filtered: ['已过滤', '没通过准入的消息也会存下来，但标成“已过滤”。模型评估、追问直达、交还重判都会拒绝它。被拦下的消息在重新通过准入之前，不可能变成任务。'],
    gate: ['规则闸门', '处理 “stop”“ignore this” 这类命令；明确 @ 它的消息、机器人和 CI 发来的事件，默认直接接单。规则做了决定，就不会再问模型。'],
    assess: ['模型评估', '规则定不了的消息交给 Router 评估，结论记为一条判定。评估和 Router 平时的对话排在同一条队列里依次进行，不会互相打架。暂时没有可用模型时，待评估的消息会一直排着，等有模型的进程启动后再处理。'],
    drop: ['不接单', '判定为不接、停止或无法处理时，不创建工单。判定本身仍会记下来，Router 下次判断时可以参考。'],
    open: ['工单打开', '工单写明了做什么、这个请求有多明确、是谁提的。授权范围是一条边界：想做范围以外的事，要开新工单，Worker 不能自己扩大任务。'],
    spec: ['推测执行', '系统可以先悄悄做一件没人明确要求的事。推测执行不能联网，不能写长期记忆，结果交给交付闸门判断。'],
    silent: ['悄悄结束', '交付闸门判断不值得告诉你时，工单直接结束，发件箱里不会有任何记录，你也不会看到它。'],
    run: ['执行中', '一条执行记录对应一个 Worker。“还在做”的进度汇报只算心跳；汇报“完成”“卡住”“失败”“在等”才会结束这一次执行。进程重启时，被打断的执行会被结束，并且只新开一条。'],
    hold: ['挂起', '有待处理的审批时，Worker 停下来，Router 还能说话。你也可以随时暂停一个任务，插入一条指示，再让它继续。'],
    wait: ['卡住或在等', '这一次执行结束了，但工单还开着，调度器的位置已经让出来。有新的输入或者重试时，会新开一条执行记录。'],
    end: ['工单结束', '会记下是谁结束的：Worker、你、看守还是 Router。工单关闭时，它预约的后续检查会被取消；你明确叫停的工单，迟到的回复也会被拦下。'],
  }
  {
    const fig = $('#figLifecycle')
    if (fig) {
      const panel = $('.ifig-panel', fig)
      const d = diagram($('.ifig-canvas', fig), LIFE, nid => { d.select(nid); d.light(...d.near(nid)); const [t, p] = LIFE_INFO[nid]; panel.innerHTML = html(t, [p]) })
    }
  }

  /* ---------------- 记忆 ---------------- */
  const MEM = {
    viewBox: '0 0 760 330', label: '四层记忆和三条路径',
    nodes: [
      { id: 'inj', x: 220, y: 16, w: 320, h: 52, t: '启动注入', s: 'MEMORY.md：提交规范 → wiki/git.md' },
      { id: 'rep', x: 220, y: 96, w: 320, h: 52, t: '主题页', s: 'wiki/git.md：提交信息用中文（证据 #e1023）' },
      { id: 'notes', x: 220, y: 176, w: 320, h: 52, t: '笔记', s: '/memories/prefs.md：提交信息用中文' },
      { id: 'tx', x: 220, y: 256, w: 320, h: 52, t: '原始记录', s: '#e1023 你：以后提交信息都用中文写' },
      { id: 'newsess', x: 10, y: 16, w: 160, h: 52, t: '新会话', s: '包括重启以后' },
      { id: 'agent', x: 10, y: 176, w: 160, h: 52, t: '干活中的 Agent', s: 'Router / Worker' },
      { id: 'dream', x: 590, y: 136, w: 160, h: 52, t: 'Dreaming', s: '后台整理' },
    ],
    edges: [
      { id: 'w-notes', from: 'agent', to: 'notes', pts: [[170, 210], [218, 210]], label: '写笔记', dy: -6 },
      { id: 'w-tx', from: 'agent', to: 'tx', pts: [[90, 228], [90, 286], [218, 286]], label: '自动记录', at: 0.75, dy: -6 },
      { id: 'd-tx', from: 'tx', to: 'dream', pts: [[540, 282], [670, 282], [670, 190]], label: '新证据', at: 0.8, anchor: 'start', dx: 8, dy: 4 },
      { id: 'd-notes', from: 'notes', to: 'dream', both: true, pts: [[540, 202], [565, 202], [565, 170], [588, 170]] },
      { id: 'd-rep', from: 'dream', to: 'rep', pts: [[670, 136], [670, 122], [542, 122]], label: '发布', at: 0.6, dy: -6 },
      { id: 'd-inj', from: 'rep', to: 'inj', pts: [[380, 96], [380, 70]], label: '提升', anchor: 'start', dx: 8, dy: 4 },
      { id: 'r-inj', from: 'inj', to: 'newsess', pts: [[220, 34], [172, 34]], label: '注入', dy: -6 },
      { id: 'r-notes', from: 'newsess', to: 'notes', dash: true, pts: [[170, 50], [202, 50], [202, 192], [218, 192]], label: '按需读取', at: 0.45, anchor: 'end', dx: -6, dy: 4 },
      { id: 'r-tx', from: 'newsess', to: 'tx', dash: true, pts: [[170, 62], [186, 62], [186, 270], [218, 270]], label: '按编号回查', at: 0.76, anchor: 'end', dx: -6, dy: 4 },
    ],
  }
  const MEM_PATHS = {
    online: {
      label: '在线写入', n: ['agent', 'notes', 'tx'], e: ['w-notes', 'w-tx'],
      text: ['干活时，Agent 用 memory 工具随手记下以后用得上的东西：你明确要求它记住的偏好、任务的检查点、验证过的规则。整个过程由程序自动写进原始记录。', '仓库的记忆文档建议，笔记最好连同适用范围、证据和是否验证过一起保存，下次才知道能不能直接用。每执行一条 memory 命令，程序都先确认这个路径属于当前会话有权访问的范围。图里的内容是示例。'],
    },
    dream: {
      label: 'Dreaming 整理', n: ['tx', 'notes', 'dream', 'rep', 'inj'], e: ['d-tx', 'd-notes', 'd-rep', 'd-inj'],
      text: ['会话闲下来以后，后台读取新增的原始记录，和已有笔记比对。约定变了，就改旧笔记；信息零散，就整理成主题页；稳定又常用的内容，放进启动目录。', '每条写进去的内容都要引用读过的证据，比如图里的 #e1023；旧结论不能覆盖新结论；发布前会重新检查租约、权限和笔记版本；改动一次性发布，能看到改了什么，也能撤回。这对应研究里 dreaming 的三个作用：纠错、整理成主题页、往上提升。'],
    },
    read: {
      label: '新会话读取', n: ['inj', 'newsess', 'notes', 'tx'], e: ['r-inj', 'r-notes', 'r-tx'],
      text: ['新会话开始时，包括进程重启以后，程序只放入一份有长度上限的目录，这是参考 Claude Code 的做法。目录作为参考资料放进去，不作为指令。', 'Agent 需要细节时，再去读具体的笔记；遇到矛盾或需要准确的事实时，顺着证据编号回到原始记录。对变化很快的东西，用工具现查的结果比笔记更可靠，笔记更多是提醒它该去查什么。'],
    },
  }
  {
    const fig = $('#figMemory')
    if (fig) {
      const panel = $('.ifig-panel', fig)
      const d = diagram($('.ifig-canvas', fig), MEM, null)
      const show = k => { const v = MEM_PATHS[k]; d.light(v.n, v.e); panel.innerHTML = html(v.label, v.text) }
      segButtons($('[data-role=paths]', fig), Object.entries(MEM_PATHS).map(([k, v]) => [k, v.label]), 'online', show)
      show('online')
    }
  }

  /* ---------------- 上下文 ---------------- */
  const CTX_STATES = {
    short: {
      label: '短对话', journal: 22, summarized: 0,
      parts: [['sys', 18], ['tools', 10], ['mem', 6], ['hist', 22], ['turn', 5], ['out', 14], ['free', 25]],
      text: ['对话还短，原始历史都放得下。输入从前往后依次是：不变的系统提示、工具说明、记忆目录、历史、这一轮的内容，最后给回答留出空间。', '系统提示在每一步都一模一样，只有后面的部分在变，所以它可以被模型供应商缓存。'],
    },
    long: {
      label: '长对话', journal: 100, summarized: 70,
      parts: [['sys', 18], ['tools', 10], ['mem', 6], ['sum', 8], ['hist', 30], ['turn', 5], ['out', 14], ['free', 9]],
      text: ['历史远远超过了窗口。构建模块在一轮完整的对话结束处切开，较早的部分换成一份摘要，最近的原文保留。新摘要由上一次的摘要加上这次新压缩的记录生成，检查通过后才会替换。', '下面那条长条是原始记录，它完整保留，没有被删改。摘要只是从原始记录整理出来的参考资料，不能当作证据。'],
    },
    over: {
      label: '放不下', journal: 30, summarized: 0,
      parts: [['sys', 18], ['tools', 52], ['mem', 6], ['turn', 8], ['out', 14], ['over', 12]],
      text: ['如果连必须放的内容（系统提示、工具说明、这一轮的内容和回答的空间）都超出了窗口，构建模块会在调用模型之前报错停下。', '它不会为了能跑下去而偷偷截掉一段。截掉以后，模型会在缺信息的情况下继续工作，而你不会知道它少看了什么。'],
    },
  }
  const CTX_PARTS = {
    sys: ['系统提示', 'var(--ink)', 'var(--bg)'], tools: ['工具说明', '#5a6db8', '#fff'], mem: ['记忆目录', '#7e8fd0', '#fff'],
    sum: ['摘要', 'var(--accent-soft)', 'var(--accent)'], hist: ['近期原文', 'var(--accent)', '#fff'], turn: ['本轮内容', '#a3acd6', '#17234e'],
    out: ['回答空间', 'var(--bg-2)', 'var(--ink-2)'], free: ['', 'transparent', 'var(--ink-3)'], over: ['超出', 'var(--stop)', '#fff'],
  }
  {
    const fig = $('#figContext')
    if (fig) {
      const panel = $('.ifig-panel', fig), host = $('.ifig-canvas', fig)
      const BW = 760
      const svg = mk('svg', { viewBox: `0 0 ${BW} 186`, class: 'dg', role: 'img', 'aria-label': '一次模型调用的输入组成' }); host.appendChild(svg)
      const t1 = mk('text', { x: 0, y: 14, class: 'gl' }, svg); t1.textContent = '这一次调用模型的输入（窗口）'
      mk('rect', { x: 0.5, y: 24.5, width: BW - 1, height: 46, rx: 5, class: 'frame' }, svg)
      const gB = mk('g', {}, svg)
      const t2 = mk('text', { x: 0, y: 114, class: 'gl' }, svg); t2.textContent = '原始记录（只追加，不修改）'
      const jr = mk('rect', { x: 0, y: 124, height: 22, rx: 4, class: 'blk' }, svg)
      jr.style.cssText = 'fill: var(--bg-2); stroke: var(--ink-3); stroke-width: 1'
      const js = mk('rect', { x: 0, y: 124, height: 22, rx: 4, class: 'blk' }, svg)
      js.style.cssText = 'fill: var(--accent-soft); stroke: var(--accent); stroke-width: 1; stroke-dasharray: 3 3'
      const jt = mk('text', { x: 0, y: 166, class: 'el' }, svg)
      const draw = k => {
        const S = CTX_STATES[k], total = S.parts.reduce((a, p) => a + p[1], 0)
        gB.innerHTML = ''
        let x = 2
        for (const [key, v] of S.parts) {
          const w = (v / total) * (BW - 4), [name, fill, ink] = CTX_PARTS[key]
          const r = mk('rect', { x, y: 26, width: Math.max(0, w), height: 42, class: 'blk' }, gB)
          r.style.fill = fill; if (key === 'free') r.style.stroke = 'none'
          if (name) { const tt = mk('title', {}, r); tt.textContent = name }
          if (name && w > 52) { const t = mk('text', { x: x + w / 2, y: 51, 'text-anchor': 'middle', class: 'blk-t' }, gB); t.textContent = name; t.style.fill = ink }
          x += w
        }
        jr.setAttribute('width', (S.journal / 100) * BW)
        js.setAttribute('width', (S.summarized / 100) * BW); js.style.opacity = S.summarized ? 1 : 0
        jt.setAttribute('x', S.summarized ? (S.summarized / 100) * BW / 2 : 0)
        jt.setAttribute('text-anchor', S.summarized ? 'middle' : 'start')
        jt.textContent = S.summarized ? '这一段在窗口里换成了摘要，原文还在' : '原文全部放在窗口里'
        panel.innerHTML = html(S.label, S.text)
      }
      segButtons($('[data-role=turns]', fig), Object.entries(CTX_STATES).map(([k, v]) => [k, v.label]), 'short', draw)
      draw('short')
    }
  }

  /* ---------------- 一次工具调用要过的检查 ---------------- */
  const STAGES = ['谁在调用', '看得到这个工具吗', '要不要你批准', '执行', '输出处理', '结果']
  // 每个阶段：[状态, 图上的短说明]，状态 ok / no / wait / skip
  const CASES = {
    test: {
      label: 'Worker 跑测试',
      s: [['ok', 'Worker · 命令行'], ['ok', '看得到'], ['skip', '普通命令不用'], ['ok', '在沙箱里跑'], ['ok', '密钥被替换'], ['ok', '结果给 Worker']],
      p: ['Worker 用命令行跑项目的测试。', '命令行在 Worker 的工具列表里，调用时程序会再查一次角色，确认是 Worker。', '普通命令不需要审批。', '命令在沙箱里运行：只能写这张工单的工作目录，默认不能联网；超时后，它和它启动的子进程会一起被结束。', '输出交给模型之前，环境变量里已知的密钥值（至少 8 个字符）和常见格式的密钥会被换成 [redacted]，输出过长也会被截断。', '测试结果回到 Worker，它决定下一步。'],
    },
    router: {
      label: 'Router 想跑命令',
      s: [['ok', 'Router · 命令行'], ['no', '看不到'], ['skip', ''], ['skip', ''], ['skip', ''], ['no', '调用被拒绝']],
      p: ['Router 想直接跑一条命令。', '命令行不在 Router 的工具列表里，模型根本看不到这个工具。就算它硬写出一个调用，程序也会再查一次角色，然后拒绝。', '后面的步骤都不会发生。Router 想让事情被做，只能开工单交给 Worker。'],
    },
    net: {
      label: '命令要联网',
      s: [['ok', 'Worker · 命令行'], ['ok', '看得到'], ['skip', '普通命令不用'], ['no', '默认不能联网'], ['skip', ''], ['no', '报错给 Worker']],
      p: ['Worker 的命令要访问外部网站。', '命令行在它的工具列表里。', '普通命令不需要审批。', '沙箱默认不让命令联网，请求失败。你可以在配置里允许普通任务联网；推测任务始终不能联网。', '失败信息回到 Worker，它可以换别的办法，或者向 Router 汇报说做不了。'],
    },
    ssh: {
      label: '读 ~/.ssh',
      s: [['ok', 'Worker · 命令行'], ['ok', '看得到'], ['skip', '普通命令不用'], ['no', 'Linux 上是空目录'], ['skip', ''], ['no', '读不到密钥']],
      p: ['Worker 的命令想读 ~/.ssh 里的私钥。', '命令行在它的工具列表里。', '普通命令不需要审批。', '在 Linux 上，沙箱会把 ~/.ssh、~/.config/gh 这类常见的密钥目录换成空目录，所以读不到。', '需要注意：沙箱没有限制读取电脑上的其它文件。要彻底隔离，得把 LofiBot 放进容器里运行。'],
    },
    pr: {
      label: '开 PR',
      s: [['ok', 'Worker · 发布工具'], ['ok', '看得到'], ['wait', '等你批准'], ['ok', '程序代为发布'], ['ok', '记下发布结果'], ['ok', 'PR 链接']],
      p: ['Worker 改好了代码，要开一个 PR。它不能在沙箱里自己用 git 推送，只能调用发布工具。', '发布工具在它的工具列表里。', '发布前要你批准。审批卡上写着具体要发布到哪个仓库、哪个分支。', '你批准后，由程序代为发布：仓库固定、分支名前缀固定、只开 PR、不合并、不强推、不打标签。', '发布的过程和结果会被记下来；如果发到一半崩溃，你可以用命令查看它停在了哪一步，再决定怎么处理。', 'PR 链接回到 Worker，再由它汇报给 Router。'],
    },
    fill: {
      label: '填密码',
      s: [['ok', 'Worker · 填写工具'], ['ok', '看得到'], ['wait', '等你批准'], ['ok', '交给填写程序'], ['ok', '值不回模型'], ['ok', '只告诉成没成']],
      p: ['Worker 要把你存的账号密码填进一个网站。', '它只能看到保险箱里有哪些条目和字段名，看不到值。', '它先写一段准确的操作说明去申请审批。你批准的是这段具体的说明，说明被改动，审批就作废。', '程序把值直接交给一个受信任的填写程序，不经过模型。', '这些值还会被加进脱敏名单，之后就算出现在命令输出里，也会被替换掉。', 'Worker 只知道填写成功了没有。'],
    },
  }
  {
    const fig = $('#figGuard')
    if (fig) {
      const host = $('.ifig-canvas', fig), panel = $('.ifig-panel', fig)
      const svg = mk('svg', { viewBox: '0 0 760 186', class: 'dg', role: 'img', 'aria-label': '一次工具调用要经过的检查' }); host.appendChild(svg)
      const W = 110, G = (758 - W * 6) / 5, Y = 22
      const boxes = [], marks = [], notes = [], arrows = []
      STAGES.forEach((name, i) => {
        const x = 1 + i * (W + G)
        const g = mk('g', { class: 'nd' }, svg)
        mk('rect', { x, y: Y, width: W, height: 46, rx: 6, class: 'box' }, g)
        const t = mk('text', { x: x + W / 2, y: Y + 28, 'text-anchor': 'middle', class: 't' }, g); t.textContent = name
        boxes.push(g)
        if (i < 5) {
          const a = mk('path', { d: path([[x + W + 2, Y + 23], [x + W + G - 3, Y + 23]]), class: 'garr' }, svg)
          arrows.push(a)
        }
        const c = mk('circle', { cx: x + W / 2, cy: Y + 82, r: 12, class: 'mk skip' }, svg)
        const ct = mk('text', { x: x + W / 2, y: Y + 87, 'text-anchor': 'middle', class: 'mk-t' }, svg)
        marks.push([c, ct])
        const n = mk('text', { x: x + W / 2, y: Y + 120, 'text-anchor': 'middle', class: 'gnote' }, svg)
        notes.push(n)
      })
      const SYM = { ok: '✓', no: '×', wait: '等', skip: '' }
      const draw = k => {
        const C = CASES[k]
        let stopped = false
        C.s.forEach(([st, note], i) => {
          const [c, ct] = marks[i]
          c.setAttribute('class', 'mk ' + st); c.setAttribute('r', st === 'skip' ? 4 : 12)
          ct.textContent = SYM[st]
          notes[i].textContent = note
          notes[i].setAttribute('class', 'gnote' + (st === 'skip' ? ' dim' : ''))
          boxes[i].classList.toggle('on', !stopped && st !== 'skip')
          boxes[i].classList.toggle('stopc', st === 'no' && i < 5)
          if (i < 5) arrows[i].setAttribute('class', 'garr' + (!stopped && st !== 'no' ? ' on' : ''))
          if (st === 'no') stopped = true
        })
        panel.innerHTML = `<h4>${C.label}</h4><ol class="glist">${C.p.map(x => `<li>${x}</li>`).join('')}</ol>`
      }
      segButtons($('[data-role=cases]', fig), Object.entries(CASES).map(([k, v]) => [k, v.label]), 'test', draw)
      draw('test')
    }
  }

  /* ---------------- 主动事件：一个定时器，一个入口 ---------------- */
  const PULSE = {
    viewBox: '0 0 760 300', label: '主动事件怎么进入系统',
    nodes: [
      { id: 'user', x: 6, y: 8, w: 180, h: 44, t: '你的消息', s: '各个信道' },
      { id: 'routine', x: 6, y: 72, w: 180, h: 44, t: '例行任务', s: '你写的计划' },
      { id: 'follow', x: 6, y: 128, w: 180, h: 44, t: '跟进检查', s: 'Worker 预约' },
      { id: 'idle', x: 6, y: 184, w: 180, h: 44, t: '空闲时主动跟进', s: '默认关闭' },
      { id: 'conn', x: 6, y: 240, w: 180, h: 44, t: '连接器', s: '邮件 · 日历 · 文档' },
      { id: 'daemon', x: 250, y: 146, w: 150, h: 60, t: 'Daemon 定时器', s: '唯一的时钟' },
      { id: 'inbox', x: 450, y: 104, w: 130, h: 60, t: '收件箱', s: '先写进数据库' },
      { id: 'in', x: 620, y: 104, w: 134, h: 60, t: '同一条路', s: '准入 · 判定 · 工单' },
    ],
    edges: [
      { id: 'u', from: 'user', to: 'inbox', pts: [[186, 30], [515, 30], [515, 102]] },
      { id: 'r', from: 'routine', to: 'daemon', pts: [[186, 94], [222, 94], [222, 160], [248, 160]] },
      { id: 'f', from: 'follow', to: 'daemon', pts: [[186, 150], [210, 150], [210, 170], [248, 170]] },
      { id: 'i', from: 'idle', to: 'daemon', pts: [[186, 206], [210, 206], [210, 184], [248, 184]] },
      { id: 'c', from: 'conn', to: 'daemon', pts: [[186, 262], [222, 262], [222, 196], [248, 196]] },
      { id: 'dq', from: 'daemon', to: 'inbox', pts: [[400, 176], [425, 176], [425, 140], [448, 140]] },
      { id: 'q', from: 'inbox', to: 'in' },
    ],
  }
  const PULSE_INFO = {
    user: ['你的消息', '你的消息不经过定时器，直接写进收件箱。画在这里，是为了说明下面四种主动事件最后都和它汇合到同一个地方。'],
    routine: ['例行任务', '你在一个配置文件里写好“每隔多久”或“每天几点”要做什么。模型没有工具可以新建或修改例行任务。第一次检查只是开始计时；程序停了很久再启动，最多补跑一次，不会一下子补发一堆。计时器的状态和到期产生的事件在同一个事务里写入。'],
    follow: ['跟进检查', 'Worker 可以给当前工单预约一次以后的检查，时间到了，回到同一个 Worker 会话继续。工单挂起时，预约保留；工单关闭时，预约自动取消。'],
    idle: ['空闲时主动跟进', '默认关闭。打开以后，系统会在空闲时看看有没有没做完的事，只有在有具体、有用的信息时，才在已有的私聊里发一条简短的跟进。它有几条限制：安静时段不发，两次之间有最短间隔，每天有上限，你正在聊天时不打扰。'],
    conn: ['连接器', '连接器先把邮件、日历、文档建成一个单独的索引，这个索引不是长期记忆。之后每次最多交出一个具体事件，目标必须是已经通过准入的私聊；它只会让 Router 处理一轮，不会直接启动 Worker。'],
    daemon: ['Daemon 定时器', '整个进程只有这一个定时器。例行任务、跟进检查、主动跟进、看守巡查、后台记忆整理都挂在它上面。仓库里没有第二套 Agent 循环，也没有第二套调度器。'],
    inbox: ['收件箱', '所有事件在处理之前都先写进这里。常驻进程依次认领处理；常驻进程正忙时，命令行发来的事件留给它处理，不会两边同时抢着跑。'],
    in: ['同一条路', '从这里开始，主动产生的事件和你的消息没有区别：要过准入，要经过判定，要变成有范围的工单，回复要经过 Router 和发件箱。'],
  }
  {
    const fig = $('#figPulse')
    if (fig) {
      const panel = $('.ifig-panel', fig)
      const route = { user: ['u', 'q'], routine: ['r', 'dq', 'q'], follow: ['f', 'dq', 'q'], idle: ['i', 'dq', 'q'], conn: ['c', 'dq', 'q'] }
      const d = diagram($('.ifig-canvas', fig), PULSE, nid => {
        d.select(nid)
        if (route[nid]) {
          const es = route[nid]
          d.light([nid, ...(nid === 'user' ? [] : ['daemon']), 'inbox', 'in'], es)
          es.reduce((p, e) => p.then(() => d.travel(e)), Promise.resolve())
        } else d.light(...d.near(nid))
        const [t, p] = PULSE_INFO[nid]; panel.innerHTML = html(t, [p])
      })
    }
  }

  /* ---------------- 崩溃时间线 ---------------- */
  const EVENTS = [
    { x: 90, t: '写进发件箱', s: '和工单状态一起写' },
    { x: 260, t: '认领，标记发送中', s: '记下外部操作开始' },
    { x: 430, t: '调用飞书接口', s: '外部' },
    { x: 600, t: '标记已发送', s: '外部操作结束' },
  ]
  const CRASH = [
    { x: 20, label: 'A', title: '写进去之前崩溃', db: '数据库里没有这条回复，工单状态也没变。', p: ['这个事务没有提交，回复和工单状态的修改一起作废，不会出现“工单显示完成了，回复却不存在”的情况。', '重启时，被打断的执行记录会被结束，只新开一条，并告诉新的 Worker 它在接手一个被打断的任务。这就是“至少执行一次”。'] },
    { x: 175, label: 'B', title: '写进去之后，还没开始发', db: '回复在发件箱里，状态是“待发送”。', p: ['最安全的情况。外面什么都还没发生，重启后发件箱会正常发送，不会重复。'] },
    { x: 345, label: 'C', title: '正在调用接口', db: '状态是“发送中”，外部操作记为“已开始”。', p: ['这是真正说不准的时候：请求可能已经到了飞书，也可能还没到。', '重启时，程序把这条回复和这个外部操作都标成“结果未知”，并给相关工单挂上一张恢复审批，写明是哪几个操作。你去飞书看一眼：没收到就批准重试，收到了就拒绝。批准只会放行卡片上写明的那几个操作。'] },
    { x: 515, label: 'D', title: '飞书已收到，还没来得及标记', db: '状态还是“发送中”，但消息其实已经送到了。', p: ['从数据库看，这和 C 完全一样，程序分不出来。所以它不会自动重发：如果重启后自动再发一次，你就会收到两条一样的消息。', '每条回复还带着一个去重用的编号，信道如果支持，可以靠它识别出重复的发送。'] },
    { x: 685, label: 'E', title: '标记之后', db: '状态是“已发送”，外部操作已结束。', p: ['事情都已经做完，重启后不需要处理。'] },
  ]
  {
    const fig = $('#figCrash')
    if (fig) {
      const panel = $('.ifig-panel', fig), host = $('.ifig-canvas', fig)
      const svg = mk('svg', { viewBox: '0 0 760 170', class: 'dg', role: 'group', 'aria-label': '一条回复的发送时间线：选择崩溃的时刻' }); host.appendChild(svg)
      mk('line', { x1: 10, x2: 750, y1: 70, y2: 70, class: 'tl' }, svg)
      const evs = EVENTS.map(E => {
        const g = mk('g', { class: 'ev' }, svg)
        mk('circle', { cx: E.x, cy: 70, r: 6 }, g)
        const t = mk('text', { x: E.x, y: 46, 'text-anchor': 'middle' }, g); t.textContent = E.t
        const s = mk('text', { x: E.x, y: 98, 'text-anchor': 'middle', class: 's' }, g); s.textContent = E.s
        return { g, x: E.x }
      })
      const gs = CRASH.map(C => {
        mk('line', { x1: C.x, x2: C.x, y1: 121, y2: 76, class: 'tick' }, svg)
        const g = mk('g', { class: 'cx', tabindex: 0, role: 'button', 'aria-pressed': 'false', 'aria-label': `崩溃点 ${C.label}：${C.title}` }, svg)
        mk('circle', { cx: C.x, cy: 134, r: 13 }, g)
        const t = mk('text', { x: C.x, y: 138, 'text-anchor': 'middle' }, g); t.textContent = C.label
        const pick = () => {
          gs.forEach(x => { x.classList.toggle('sel', x === g); x.setAttribute('aria-pressed', String(x === g)) })
          evs.forEach(e => { e.g.classList.toggle('past', e.x < C.x); e.g.classList.toggle('future', e.x > C.x) })
          panel.innerHTML = `<div class="k">崩溃点 ${C.label}</div><h4>${C.title}</h4><p><strong>重启时数据库里：</strong>${C.db}</p>${C.p.map(x => `<p>${x}</p>`).join('')}`
        }
        g.addEventListener('click', pick); g.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick() } })
        return g
      })
      const lg = mk('text', { x: 750, y: 166, 'text-anchor': 'end', class: 'el' }, svg); lg.textContent = '点 A–E 选择崩溃的时刻'
    }
  }
})()
