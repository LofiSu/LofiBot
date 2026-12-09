// LofiBot 架构图 —— 总览、代码分层、消息旅程、消息分拣
(() => {
  const { $, $$, mk, html, diagram, segButtons, path } = window.Arch

  /* ==================================================================
   * 1. 总体架构（详细版）
   * ================================================================== */
  const ARCH = {
    viewBox: '0 0 760 760',
    label: 'LofiBot 总体架构图',
    groups: [{ x: 24, y: 108, w: 728, h: 560, label: 'LofiBot 进程（常驻在你的电脑上）' }],
    texts: [{ x: 12, y: 12, t: '外部' }],
    nodes: [
      { id: 'channels', x: 10, y: 20, w: 545, h: 70, t: '信道', items: ['飞书', 'iMessage', 'GitHub', '命令行', '桌面客户端', '其它实例'] },
      { id: 'model', x: 575, y: 20, w: 175, h: 70, t: '模型供应商', items: ['OpenAI 兼容', 'Claude'] },
      { id: 'daemon', x: 30, y: 128, w: 160, h: 96, t: 'Daemon 定时器', items: ['例行任务', '跟进检查', '看守', '记忆整理'] },
      { id: 'inbox', x: 240, y: 128, w: 280, h: 60, t: '收件箱', s: '所有事件先写进数据库' },
      { id: 'ingress', x: 240, y: 216, w: 280, h: 92, t: '准入', items: ['白名单', '群聊许可', '不理自己', '@它或关键词'] },
      { id: 'engine', x: 240, y: 330, w: 280, h: 92, t: '工单引擎', items: ['私聊转对话', '规则闸门', '模型评估', '建工单'] },
      { id: 'mesh', x: 240, y: 446, w: 280, h: 60, t: '调度', s: '挑执行位置 · 满了就排队' },
      { id: 'worker', x: 240, y: 534, w: 280, h: 78, t: 'Worker 执行会话', items: ['想下一步', '调用工具', '看结果', '汇报'] },
      { id: 'router', x: 30, y: 330, w: 160, h: 92, t: 'Router 判断会话', items: ['评估', '开工单', '回复你'] },
      { id: 'outbox', x: 30, y: 446, w: 160, h: 60, t: '发件箱', s: '发送 · 失败重试' },
      { id: 'watchdog', x: 30, y: 534, w: 160, h: 78, t: '看守', items: ['提醒', '标记失败'] },
      { id: 'memory', x: 566, y: 128, w: 180, h: 92, t: '记忆', items: ['原始记录', '笔记', '主题页', '启动目录'] },
      { id: 'context', x: 566, y: 330, w: 180, h: 70, t: '上下文构建', s: '每次调用前拼输入' },
      { id: 'tools', x: 566, y: 534, w: 180, h: 118, t: '工具与沙箱', items: ['命令行', '文件', '浏览器', 'MCP', '本地编码助手', '开 PR'] },
      { id: 'store', x: 10, y: 684, w: 740, h: 66, t: 'SQLite 数据库（本机一个文件）', items: ['会话记录', '工单', '记忆', '发件箱', '后台任务', '定时器'], soft: true },
    ],
    edges: [
      { id: 'ch-ib', from: 'channels', to: 'inbox', pts: [[380, 90], [380, 126]], label: '消息', at: 0.25, anchor: 'start', dx: 8, dy: 4 },
      { id: 'dm-ib', from: 'daemon', to: 'inbox', pts: [[190, 158], [238, 158]] },
      { id: 'ib-in', from: 'inbox', to: 'ingress', pts: [[380, 188], [380, 214]] },
      { id: 'in-en', from: 'ingress', to: 'engine', pts: [[380, 308], [380, 328]], label: '放行', anchor: 'start', dx: 8, dy: 4 },
      { id: 'en-rt', from: 'engine', to: 'router', both: true, pts: [[240, 366], [192, 366]], label: '转交' },
      { id: 'en-ms', from: 'engine', to: 'mesh', pts: [[380, 422], [380, 444]], label: '工单', anchor: 'start', dx: 8, dy: 4 },
      { id: 'ms-wk', from: 'mesh', to: 'worker', pts: [[380, 506], [380, 532]], label: '启动', anchor: 'start', dx: 8, dy: 4 },
      { id: 'wk-rt', from: 'worker', to: 'router', pts: [[240, 560], [212, 560], [212, 400], [192, 400]], label: '汇报' },
      { id: 'rt-ob', from: 'router', to: 'outbox', pts: [[110, 422], [110, 444]], label: '回复', anchor: 'start', dx: 8, dy: 4 },
      { id: 'ob-ch', from: 'outbox', to: 'channels', pts: [[30, 476], [18, 476], [18, 92]] },
      { id: 'in-wk', from: 'ingress', to: 'worker', dash: true, pts: [[520, 262], [540, 262], [540, 520], [480, 520], [480, 532]], label: '追问直达', at: 0.88, dy: -4 },
      { id: 'wd-wk', from: 'watchdog', to: 'worker', dash: true, pts: [[190, 590], [238, 590]] },
      { id: 'wk-tl', from: 'worker', to: 'tools', both: true, pts: [[520, 584], [564, 584]] },
      { id: 'ct-wk', from: 'context', to: 'worker', pts: [[566, 365], [553, 365], [553, 560], [522, 560]], label: '拼好的输入', at: 0.45 },
      { id: 'mm-ct', from: 'memory', to: 'context', both: true, pts: [[656, 220], [656, 328]], label: '召回', anchor: 'start', dx: 8, dy: 4 },
      { id: 'ct-md', from: 'context', to: 'model', pts: [[746, 345], [757, 345], [757, 55], [752, 55]], label: '调用模型', at: 0.2, anchor: 'end', dx: -6, dy: 4 },
    ],
  }
  const ARCH_INFO = {
    channels: ['信道', ['消息进出的地方：飞书、iMessage、GitHub、命令行、桌面客户端，以及其它 LofiBot 实例（实例之间互相发消息的通道叫 A2A）。', '每个信道有一个适配器，把外部格式翻译成统一的“触发”对象；发消息时，再按这个信道的格式排版。适配器不判断消息是否可信，也不决定要不要处理。']],
    model: ['模型供应商', ['支持任意 OpenAI 兼容接口、几家内置的预设，以及 Claude 的原生接口。', '也可以通过自带的本地网关同时接几家供应商，某一家限流或出错时自动换下一家。网关只负责转发，不能创建工单，也不能回复。']],
    daemon: ['Daemon 定时器', ['整个进程唯一的定时器。例行任务、Worker 预约的跟进检查、看守巡查、后台记忆整理，都挂在它上面按节拍运行。', '它产生的事件和你发的消息一样，先写进收件箱，再走同一套准入检查。']],
    inbox: ['收件箱', ['所有事件在处理之前都先写进数据库，这里就是那张表。从这一刻起，就算进程崩溃，事件也不会丢。', '常驻进程会依次认领处理。常驻进程正忙时，你在命令行发的消息会排队等它处理，不会两边同时抢着跑。']],
    ingress: ['准入', ['第一道检查，全是固定规则，不调用模型：消息来自支持的信道吗，发送者在白名单里吗，这个群被允许了吗，是不是它自己发的，有没有 @ 它或者带 “fix”“failed” 这类表示要干活的词。', '没通过的消息也会存下来，标成“已过滤”，以后不会再变成任务。']],
    engine: ['工单引擎', ['决定消息怎么处理：私聊挂到 Router 的对话工单上；“stop”之类的命令和明确 @ 它的消息由规则直接处理；规则拿不准的交给 Router 评估。接单后，它创建工单和执行记录。', '工单、执行记录、判定结果都只由它来写，审批也记在工单上。']],
    router: ['Router 判断会话', ['常驻的模型会话。它评估规则拿不准的消息，在私聊里直接接话，需要干活时开工单，最后把结果整理成回复。', '它是唯一能给你发消息的角色，但手里没有任何执行工具。']],
    mesh: ['调度', ['给工单挑一个负载最低的执行位置，并控制同时运行的 Worker 数量。位置都满了，新任务进入一个有长度上限的队列；队列也满了，就先不启动，工单保持打开，之后再试。', '有任务结束或者启动失败时，空出来的位置马上给队列里的下一个任务。']],
    worker: ['Worker 执行会话', ['每张工单一个。它按“想下一步、调用一个工具、看结果”的循环工作（这种做法叫 ReAct），长任务可以放到后台跑。', '做完了或者遇到问题，就向 Router 汇报；碰到需要你批准的操作，先申请审批，然后停下来等。']],
    outbox: ['发件箱', ['所有回复的必经之路。Router 决定回复时，回复和工单状态在同一个数据库事务里写进发件箱，再由信道适配器发出去。', '发送失败会隔一段时间重试。崩溃时正在发送的回复不会被盲目重发，而是标成“结果未知”，等你确认。']],
    watchdog: ['看守', ['不在主路径上。它定期检查有没有长时间没进展的执行、反复失败的后台任务，以及汇报里显示已经偏离工单范围的执行。', '它只能提醒 Worker，或者把任务标成失败。']],
    memory: ['记忆', ['分四层：原始记录、笔记、主题页、启动目录。', '记忆属于哪个范围，由程序根据可信的身份来定；模型给出的路径只用来在范围里找文件。后台的 AutoDream 会定期核对证据、整理笔记。详见第 6 章。']],
    context: ['上下文构建', ['Router 和 Worker 每次调用模型之前，都由它从数据库里的记录重新拼一次输入，并先算好长度。', '不变的系统提示放在前面，方便缓存；每轮都变的内容放在后面。历史太长时由它压缩，原始记录不会被改动。详见第 7 章。']],
    tools: ['工具与沙箱', ['Worker 的所有实际操作都在这里：跑命令、读写文件、用浏览器、调 MCP 工具、交给本地编码助手、开 PR。', '命令都在沙箱里跑：只能写工单自己的目录，默认不能联网。找不到沙箱程序就直接报错，不会退回普通 shell。详见第 9 章。']],
    store: ['SQLite 数据库', ['所有状态只存在这一个本地文件里：会话记录、工单、记忆、发件箱、后台任务、定时器等。', '需要一起改的几张表放在同一个事务里改，崩溃时要么都改了，要么都没改。']],
  }
  const ARCH_VIEWS = {
    all: ['全部', [], []],
    main: ['主路径', ['channels', 'inbox', 'ingress', 'engine', 'router', 'mesh', 'worker', 'outbox'], ['ch-ib', 'ib-in', 'in-en', 'en-rt', 'en-ms', 'ms-wk', 'wk-rt', 'rt-ob', 'ob-ch']],
    work: ['Worker 干活时', ['worker', 'context', 'memory', 'tools', 'model'], ['ct-wk', 'mm-ct', 'ct-md', 'wk-tl']],
    bg: ['后台与旁路', ['daemon', 'inbox', 'watchdog', 'worker', 'ingress'], ['dm-ib', 'wd-wk', 'in-wk']],
  }
  {
    const fig = $('#figOverview')
    if (fig) {
      const panel = $('.ifig-panel', fig)
      const d = diagram($('.ifig-canvas', fig), ARCH, nid => {
        d.select(nid); d.light(...d.near(nid))
        const [t, ps] = ARCH_INFO[nid]; panel.innerHTML = html(t, ps)
        $$('[data-role=views] button', fig).forEach(b => b.classList.remove('on'))
      })
      segButtons($('[data-role=views]', fig), Object.entries(ARCH_VIEWS).map(([k, v]) => [k, v[0]]), 'all', k => {
        const [, ns, es] = ARCH_VIEWS[k]; d.select(null); d.light(ns, es)
        panel.innerHTML = k === 'all' ? '<p class="hint">点击图中的方块</p>'
          : k === 'main' ? html('主路径', ['一条消息从信道进来，写进收件箱，过准入，由工单引擎决定怎么处理。需要干活就开工单，调度器启动 Worker；Worker 做完向 Router 汇报，Router 写好回复放进发件箱，再从信道发出去。'])
          : k === 'work' ? html('Worker 干活时', ['Worker 每走一步，都先由上下文构建模块拼好输入：系统提示、工具说明、记忆目录、历史。拼好后调用模型，模型决定下一步调用哪个工具，工具在沙箱里执行，结果再回到 Worker。'])
          : html('后台与旁路', ['Daemon 定时器把例行任务、跟进检查这类事件写进收件箱，和你的消息走同一条路。看守盯着卡住的 Worker。在 GitHub issue、群聊这类对话里，已有工单的追问会直接交给那个 Worker。'])
      })
    }
  }

  /* ==================================================================
   * 2. 代码分层
   * ================================================================== */
  const ROWS = [
    ['入口', [['cli', '命令行', 'src/cli'], ['desktop', '桌面客户端', 'desktop · Rust'], ['ui', '本地面板', 'src/ui'], ['gateway', '模型网关', 'src/gateway']]],
    ['信道', [['channels', '信道适配', 'src/channels'], ['ingress', '准入', 'src/ingress']]],
    ['领域', [['core', '工单引擎', 'src/core'], ['speculate', '推测执行', 'src/speculate'], ['watchdog', '看守', 'src/watchdog']]],
    ['执行', [['harness', 'Harness', 'src/harness'], ['context', '上下文', 'src/context'], ['evolution', '受控进化', 'src/evolution']]],
    ['能力', [['memory', '记忆', 'src/memory'], ['env', '执行环境', 'src/env'], ['connectors', '连接器', 'src/connectors']]],
    ['基础', [['store', '存储', 'src/store'], ['shared', '共享类型', 'src/shared'], ['metrics', '指标', 'src/metrics']]],
  ]
  const MOD_INFO = {
    cli: ['命令行', '所有命令的入口：聊天、常驻运行、查看任务、处理审批、查看记忆、备份和恢复等。桌面客户端也通过它和 Agent 通信。'],
    desktop: ['桌面客户端', '用 Rust 写的原生程序。打开窗口时，它在后台启动同一个 Node Agent，两边通过标准输入输出逐行交换消息。它保存会话和草稿，显示流式回复、任务和审批，还带一个按项目打开的终端。'],
    ui: ['本地面板', '一个只读网页，只在本机地址上提供，需要口令才能打开。它展示工单、对话和健康状态，不显示消息正文，也不持有任何模型会话。'],
    gateway: ['模型网关', '一个本地端点，后面接多家模型供应商，同时支持 OpenAI 和 Anthropic 等请求格式。某家出错或限流时自动换下一家。它只是基础设施，不能创建工单，也不能回复。'],
    channels: ['信道适配', '飞书、iMessage、GitHub、命令行和实例间通信（A2A）的适配器，以及发件箱的发送和重试。适配器把外部消息翻译成统一格式，发送时再按信道的格式排版。'],
    ingress: ['准入', '决定一条消息能不能进来、属于哪个对话、交给哪个 Router 分片。全是固定规则，不调用模型。'],
    core: ['工单引擎', '系统的账本：触发、判定、工单、执行记录、回复都由它来写。规则闸门、模型评估、暂停和审批、生命周期事件、重启恢复的逻辑也都在这里。'],
    speculate: ['推测执行', '代码最少的模块。它让系统先悄悄做一件事，再由交付闸门决定是发给你还是丢掉。'],
    watchdog: ['看守', '检查停滞的执行、反复失败的后台任务和偏离范围的汇报，然后提醒或者判为失败。检查规则写在一个可以直接编辑的文件里。'],
    harness: ['Harness', '代码量最大的模块。它跑 Router 和 Worker 的每一轮对话，管理后台任务、调度和 MCP 连接，组装系统提示，对接各家模型，并驱动后台定时器。'],
    context: ['上下文', '负责每次调用模型之前的长度预算和历史压缩，以及在会话日志里定位记录。'],
    evolution: ['受控进化', '离线调整交付闸门用的关键词。评估、冻结、最终测试、批准生效，每一步都有限制。'],
    memory: ['记忆', '笔记、主题页、证据、对象编号、后台整理（AutoDream），以及可选的语义检索。'],
    env: ['执行环境', '沙箱、工作目录、本地编码助手、浏览器、技能、凭据保险箱、输出脱敏和开 PR 的发布工具。Worker 的所有实际操作都经过这里。'],
    connectors: ['连接器', '把邮件、日历、文档建成一个可以查询的索引。这个索引和长期记忆是分开的。'],
    store: ['存储', '对 SQLite 的读写、按顺序执行的数据库升级、大段内容的单独存放（只返回摘要和引用），以及备份和恢复。'],
    shared: ['共享类型', '触发、对话、工单、执行记录、发件箱等数据结构的定义。它不读写文件，也不引用任何上层模块。'],
    metrics: ['指标', '记录模型调用次数、延迟、排队情况这类汇总数字，不记录提示内容和密钥。'],
    runtime: ['Runtime', '程序启动时，由它创建各个模块、把它们连起来，并安排先启动哪些、后启动哪些。退出时也由它按顺序收尾：等任务结束、停定时器、关数据库。'],
  }
  {
    const fig = $('#figModules')
    if (fig) {
      const nodes = [], texts = []
      ROWS.forEach(([layer, mods], ri) => {
        const y = 16 + ri * 70
        texts.push({ x: 92, y: y + 32, t: layer, anchor: 'end' })
        const gap = 10, w = (550 - gap * (mods.length - 1)) / mods.length
        mods.forEach(([id, t, s], i) => nodes.push({ id, x: 110 + i * (w + gap), y, w, h: 54, t, s }))
      })
      nodes.push({ id: 'runtime', x: 680, y: 16, w: 70, h: 404, t: 'Runtime', s: '装配' })
      texts.push({ x: 110, y: 446, t: '上层可以调用下层，下层不依赖上层' })
      const panel = $('.ifig-panel', fig)
      const d = diagram($('.ifig-canvas', fig), { viewBox: '0 0 760 456', label: '代码分层图', nodes, texts, edges: [] }, nid => {
        d.select(nid); const [t, p] = MOD_INFO[nid]; panel.innerHTML = html(t, [p])
      })
    }
  }

  /* ==================================================================
   * 3. 一条消息的旅程（在总览图上播放）
   * ================================================================== */
  const JOURNEYS = {
    dm: {
      name: '私聊里的新任务',
      says: '飞书私聊：“查一下最近一次测试为什么失败，修好后开个 PR。”',
      steps: [
        { n: 'channels', t: '飞书适配器收到消息，把它翻译成统一的格式。' },
        { n: 'inbox', e: 'ch-ib', t: '消息先写进收件箱。从这时起，就算进程崩溃，这条消息也不会丢。' },
        { n: 'ingress', e: 'ib-in', t: '准入检查：发送者在白名单里，这是私聊里直接对它说的话，放行。' },
        { n: 'engine', e: 'in-en', t: '工单引擎发现这是私聊，不走判定，把消息挂到这个私聊的对话工单上。' },
        { n: 'router', e: 'en-rt', t: 'Router 读到消息，判断这件事需要真正干活。它先回你一句“我去查”。' },
        { n: 'outbox', e: 'rt-ob', t: '这句话先写进发件箱。' },
        { n: 'channels', e: 'ob-ch', t: '你在飞书上看到“我去查”。' },
        { n: 'engine', e: 'en-rt', rev: true, t: 'Router 调用开工单的工具，写明标题和范围：查出测试失败的原因，修好并开 PR。工单引擎据此创建一张工作工单和第一条执行记录。' },
        { n: 'mesh', e: 'en-ms', t: '调度器给这张工单挑一个空闲的执行位置。' },
        { n: 'worker', e: 'ms-wk', t: 'Worker 启动，开始按“想下一步、调用工具、看结果”的循环干活。' },
        { n: 'context', e: 'ct-wk', t: '每次调用模型之前，上下文构建模块先拼好输入：系统提示、工具说明、记忆目录、历史，还要给回答留出空间。' },
        { n: 'memory', e: 'mm-ct', t: '比如记忆里有一条以前记下的笔记：“这个仓库跑测试前要先启动本地数据库。”它会被一起放进输入。' },
        { n: 'tools', e: 'wk-tl', t: 'Worker 在沙箱里跑测试、看日志、改代码。它只能写这张工单的工作目录，默认不能联网；输出里已知的密钥值和常见格式的密钥会被替换掉。' },
        { n: 'tools', e: 'wk-tl', t: '修好以后，它不能自己用 git 推送，只能调用发布工具：仓库固定、分支前缀固定、只开 PR、不合并。开 PR 之前要先经过你的审批。' },
        { n: 'router', e: 'wk-rt', t: 'Worker 向 Router 汇报：找到了原因，PR 已经开好。它没法直接给你发消息。' },
        { n: 'outbox', e: 'rt-ob', t: 'Router 整理好回复，和工单状态一起写进发件箱。' },
        { n: 'channels', e: 'ob-ch', t: '发件箱把回复发到飞书。发送成功才标记为“已发送”，失败会隔一段时间重试。' },
        { n: 'memory', t: '会话闲下来以后，后台整理会把这次学到的东西，比如这个仓库测试失败的常见原因，连同证据编号写进记忆，下次可以直接用上。' },
      ],
    },
    issue: {
      name: 'issue 里的追问',
      says: 'GitHub issue 里，工单进行中，同一个人又追加了一条评论：“@LofiBot 顺便把重试次数改成 3。”',
      steps: [
        { n: 'channels', t: 'GitHub 适配器收到新评论。' },
        { n: 'inbox', e: 'ch-ib', t: '先写进收件箱。' },
        { n: 'ingress', e: 'ib-in', t: '准入放行：评论里 @ 了它。没 @ 的短评论会在这一步被当成闲聊丢掉，哪怕这个 issue 上有工单在跟进。' },
        { n: 'worker', e: 'in-wk', t: '这个 issue 上已经有一张工单在跟进，评论的人也是发起这张工单的人，所以跳过判定，直接作为新输入交给那个 Worker。' },
        { n: 'tools', e: 'wk-tl', t: 'Worker 在同一个工作目录里接着改。' },
        { n: 'router', e: 'wk-rt', t: '如果追问超出了原来的授权范围，Worker 应该把消息交还，让它重新判定。这次在范围内，改完直接汇报。' },
        { n: 'outbox', e: 'rt-ob', t: 'Router 写好回复。' },
        { n: 'channels', e: 'ob-ch', t: '回复作为 issue 评论发出去。' },
      ],
    },
    group: {
      name: '群里没 @ 它',
      says: '飞书群里有人说：“CI failed again on main”，没有 @ 它。',
      steps: [
        { n: 'channels', t: '群消息进来。' },
        { n: 'inbox', e: 'ch-ib', t: '写进收件箱。' },
        { n: 'ingress', e: 'ib-in', t: '消息没 @ 它，但带有 “failed” 这类表示要干活的词，准入放行。如果只是“中午吃什么”这样的闲聊，到这里就被丢掉了。' },
        { n: 'engine', e: 'in-en', t: '规则闸门看了一下：不是命令，也没有明确 @ 它，规则定不了，交给模型评估。' },
        { n: 'router', e: 'en-rt', t: 'Router 参考最近 12 条消息记录做判断。认为该管，就接单并写明标题和范围；认为不关它的事，就不接。不管哪种结果，判定都会记下来。' },
        { n: 'mesh', e: 'en-ms', t: '这次决定接单。工单引擎创建工单，调度器安排执行位置。' },
        { n: 'worker', e: 'ms-wk', t: 'Worker 开始排查。之后的流程和第一个场景一样。' },
      ],
    },
    approval: {
      name: '需要审批',
      says: '一张工单里，Worker 要用你存的公司账号登录报销系统，填写发票信息。',
      steps: [
        { n: 'worker', t: '这件事已经开成工单，Worker 正在干活。' },
        { n: 'tools', e: 'wk-tl', t: 'Worker 查看保险箱，只能看到有哪些条目和字段名，看不到密码本身。它写出一段准确的操作说明：把哪个账号填到哪个网站。' },
        { n: 'engine', t: 'Worker 用这段说明申请审批。工单引擎记下一张待处理的审批卡，卡片编号由说明文字算出来。Worker 马上停下。' },
        { n: 'router', t: 'Worker 停着的时候，Router 仍然可以说话。它告诉你需要批准什么、为什么需要。' },
        { n: 'outbox', e: 'rt-ob', t: '这段说明经过发件箱发给你。' },
        { n: 'channels', e: 'ob-ch', t: '你在命令行（或桌面客户端）里查看审批卡，选择批准、拒绝或关掉。这次你批准了。' },
        { n: 'engine', t: '程序重新算一遍编号。如果 Worker 在你看到卡片之后改过说明，编号就对不上，这张卡作废，它得重新申请。编号一致，你的决定会作为一条指示交给 Worker，任务继续。' },
        { n: 'tools', e: 'wk-tl', t: '程序把密码交给一个受信任的填写程序。密码始终不会交给模型。' },
        { n: 'router', e: 'wk-rt', t: 'Worker 汇报完成，Router 再回复你。' },
      ],
    },
    stall: {
      name: '执行卡住',
      says: '一个 Worker 很久没有任何进展。',
      steps: [
        { n: 'worker', t: 'Worker 还在运行，但很久没有汇报进度。' },
        { n: 'watchdog', t: '后台定时器按节拍让看守巡查：有没有停滞的执行、反复失败的后台任务、偏离范围的汇报。' },
        { n: 'worker', e: 'wd-wk', t: '第一次，看守提醒 Worker。' },
        { n: 'worker', t: '还是没有进展。' },
        { n: 'mesh', e: 'wd-wk', t: '超过时限后，看守把任务标成失败。这次执行结束，调度器空出位置，队列里排着的任务接着启动。' },
        { n: 'router', e: 'wk-rt', t: 'Router 看到工单结束，决定是告诉你，还是重新派一次。' },
        { n: 'outbox', e: 'rt-ob', t: '回复你。' },
      ],
    },
  }
  {
    const fig = $('#figJourney')
    if (fig) {
      const panel = $('.ifig-panel', fig)
      const d = diagram($('.ifig-canvas', fig), ARCH, null)
      let sc = 'dm', i = -1, busy = false
      const render = () => {
        const J = JOURNEYS[sc], s = J.steps[i]
        const seen = J.steps.slice(0, i + 1)
        if (i < 0) d.light(); else d.light([...new Set(seen.map(x => x.n))], [...new Set(seen.filter(x => x.e).map(x => x.e))])
        d.select(s ? s.n : null)
        panel.innerHTML = `<div class="k">场景 · ${J.name}</div><h4>${J.says}</h4>` +
          `<div class="dots">${J.steps.map((_, k) => `<i class="${k < i ? 'done' : k === i ? 'cur' : ''}"></i>`).join('')}</div>` +
          (s ? `<p><span class="stepno">第 ${i + 1} 步</span>${s.t}</p>` : '<p class="hint">按“下一步”开始。</p>')
        $('[data-act=prev]', fig).disabled = i < 0
        $('[data-act=next]', fig).disabled = i >= J.steps.length - 1
      }
      const go = async k => {
        if (busy) return
        const J = JOURNEYS[sc]; if (k < -1 || k >= J.steps.length) return
        const fwd = k === i + 1; i = k
        if (fwd && J.steps[k].e) { busy = true; await d.travel(J.steps[k].e, J.steps[k].rev); busy = false }
        render()
      }
      segButtons($('[data-role=scenarios]', fig), Object.entries(JOURNEYS).map(([k, v]) => [k, v.name]), sc, k => { sc = k; i = -1; render() })
      $('[data-act=next]', fig).addEventListener('click', () => go(i + 1))
      $('[data-act=prev]', fig).addEventListener('click', () => go(i - 1))
      $('[data-act=reset]', fig).addEventListener('click', () => { i = -1; render() })
      render()
    }
  }

  /* ==================================================================
   * 4. 消息分拣：每条消息在哪一步被处理
   * ================================================================== */
  const COLS = [['准入', 300], ['分流', 400], ['规则闸门', 500], ['模型评估', 600]]
  const MSGS = [
    { src: '飞书群 · 没 @ 它', text: '中午吃什么？', at: 0, stop: true, res: '丢掉，标记已过滤',
      p: ['准入：这条群消息没 @ 它，也没有 “fix”“failed” 这类表示要干活的词，被当成闲聊丢掉。', '丢掉的消息也会存下来，标成“已过滤”。之后任何环节都不会再把它变成任务。'] },
    { src: '私聊 · 陌生人', text: '@LofiBot 帮我转一笔钱', at: 0, stop: true, res: '丢掉：不在白名单',
      p: ['准入：如果你配置了发件人白名单，而这个发送者不在名单里，就会被拦下。白名单检查排在“有没有 @ 它”之前，所以 @ 了也没用。', '白名单由你自己配置。iMessage 默认要求必须配置发件人白名单，群聊默认关闭。'] },
    { src: '飞书私聊 · 你', text: '查一下最近一次测试为什么失败', at: 1, res: '交给 Router 对话',
      p: ['准入：私聊里直接对它说话，放行。', '分流：飞书私聊和 iMessage 一对一的消息，会挂到这个私聊的对话工单上，由 Router 直接接话，不走后面的规则闸门和模型评估。', 'Router 判断需要真正干活时，会先回你一句，再另开一张工作工单。'] },
    { src: 'GitHub issue · 发起人', text: '@LofiBot 顺便把重试次数改成 3', at: 1, res: '交给已有的 Worker',
      p: ['准入：@ 了它，放行。如果没 @，这样的短评论会在准入被当成闲聊丢掉，到不了后面。', '分流：这个 issue 上已经有一张工单在跟进，评论的人也是发起这张工单的人，所以跳过判定，直接交给那张工单的 Worker。', '如果内容超出了原来的范围，Worker 会把消息交还，让它重新判定。'] },
    { src: 'GitHub issue · 你', text: '@LofiBot stop', at: 2, res: '停掉进行中的工单',
      p: ['准入：@ 了它，放行。不 @ 的话，“stop” 只有 4 个字，会在准入被当成闲聊丢掉。', '分流：命令不走私聊对话，也不直接交给已有的 Worker。', '规则闸门：消息以 “stop” 开头，规则直接停掉这个对话上正在进行的工单，不用问模型。以 “cancel”“abort” 开头也一样。'] },
    { src: 'GitHub issue · 你', text: '@LofiBot CI 又挂了，看一下', at: 2, res: '直接接单，开工单',
      p: ['准入：@ 了它，放行。', '分流：这个 issue 上还没有工单。', '规则闸门：明确 @ 它的请求，默认规则直接接单，开一张新工单，不需要问模型。机器人和 CI 发来的事件默认也直接接。'] },
    { src: '飞书群 · 没 @ 它', text: 'CI failed again on main', at: 3, res: 'Router 决定接不接',
      p: ['准入：消息没 @ 它，但带有 “failed” 这个表示要干活的词，放行。如果配置了群白名单，这个群也得在名单里。', '分流：不是私聊，也没有对应的工单。', '规则闸门：没 @ 它，规则判断不了这是不是在找它。', '模型评估：交给 Router。它参考最近 12 条消息记录，给出接、不接、停止或无法处理四种结论之一；接的话，还要写明标题和范围。'] },
  ]
  {
    const fig = $('#figFunnel')
    if (fig) {
      const host = $('.ifig-canvas', fig), panel = $('.ifig-panel', fig)
      const svg = mk('svg', { viewBox: '0 0 760 404', class: 'dg', role: 'group', 'aria-label': '消息分拣示意图：选择一条消息' }); host.appendChild(svg)
      const H0 = 26, ROW = 52
      for (const [name, cx] of COLS) {
        mk('rect', { x: cx - 46, y: H0 - 4, width: 92, height: 378, rx: 6, class: 'col' }, svg)
        const t = mk('text', { x: cx, y: 14, 'text-anchor': 'middle', class: 'gl' }, svg); t.textContent = name
      }
      const rt = mk('text', { x: 700, y: 14, 'text-anchor': 'middle', class: 'gl' }, svg); rt.textContent = '结果'
      const gPath = mk('g', {}, svg), gMsg = mk('g', {}, svg)
      const bubbles = MSGS.map((m, i) => {
        const y = H0 + i * ROW, g = mk('g', { class: 'msg', tabindex: 0, role: 'button', 'aria-pressed': 'false', 'aria-label': `${m.src}：${m.text}` }, gMsg)
        mk('rect', { x: 2, y, width: 234, height: 44, rx: 8 }, g)
        const a = mk('text', { x: 14, y: y + 17, class: 'msg-s' }, g); a.textContent = m.src
        const b = mk('text', { x: 14, y: y + 35, class: 'msg-t' }, g); b.textContent = m.text
        const pick = () => show(i)
        g.addEventListener('click', pick); g.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick() } })
        return g
      })
      const show = i => {
        const m = MSGS[i], cy = H0 + i * ROW + 22
        bubbles.forEach((b, k) => { b.classList.toggle('sel', k === i); b.setAttribute('aria-pressed', String(k === i)) })
        gPath.innerHTML = ''
        const stopX = COLS[m.at][1]
        mk('path', { d: path([[236, cy], [stopX, cy]]), class: 'fp' }, gPath)
        COLS.forEach(([, cx], k) => {
          if (k < m.at) { mk('circle', { cx, cy, r: 6, class: 'mk pass' }, gPath); const t = mk('text', { x: cx, y: cy + 4, 'text-anchor': 'middle', class: 'mk-t' }, gPath); t.textContent = '✓' }
          if (k > m.at) { mk('circle', { cx, cy, r: 3, class: 'mk skip' }, gPath) }
        })
        mk('circle', { cx: stopX, cy, r: 10, class: 'mk ' + (m.stop ? 'stop' : 'done') }, gPath)
        const s = mk('text', { x: stopX, y: cy + 4, 'text-anchor': 'middle', class: 'mk-t' }, gPath); s.textContent = m.stop ? '×' : '●'
        mk('path', { d: path([[stopX + 12, cy], [646, cy]]), class: 'fp2' }, gPath)
        const r = mk('text', { x: 652, y: cy + 4, class: 'res' + (m.stop ? ' stop' : '') }, gPath); r.textContent = m.res
        panel.innerHTML = `<div class="k">${m.src}</div><h4>“${m.text}”</h4>` + m.p.map(x => `<p>${x}</p>`).join('')
      }
    }
  }
})()
