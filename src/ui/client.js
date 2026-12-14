/**
 * Browser half of dsh-mini-board: DS Bot rail「待办」entry injection.
 *
 * 参照形态：homeworkv2web/dsh-plugin/src/ui/client.js（零构建 classic script，
 * window.__ModuleLoader__.load）。差异与红线：
 *  - 不隐藏 .bt-update、不移动任何 React 自有节点（React 会把被移动的节点还原），
 *    只在锚点之后幂等插入兄弟节点；
 *  - 锚点优先级：homeworkv2web「看盘」按钮（data-dsh-hwv2-entry）→ .bt-update →
 *    侧栏容器 .bt-side 内 .bt-round 的父容器（优先 .bt-rail-top / .bt-side-top 顶容器，
 *    确保与「看盘/更新」落入同一父容器）；找不到锚点则静默跳过，等 observer 重试；
 *  - 幂等标记 data-dsh-mb-entry="1"；点击当前页跳转 /plugins/dsh-mini-board
 *    （与看板「← 返回 DSH」形成单 Tab 闭环）；
 *  - 全程 try/catch，绝不向宿主抛错。
 * @module ui/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-mini-board',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const TARGET = '/plugins/dsh-mini-board'
    const MARK = 'data-dsh-mb-entry'
    const RESTART_MARK = 'data-dsh-smart-restart-entry'
    const ROOM_KEY = 'dsh_mini_board_open_room'
    const RESTART_KEY = 'dsh_mini_board_restart_until'
    const RESTART_COOLDOWN_MS = 5 * 60 * 1000

    const name = 'dsh-mini-board-client'
    const inject = []

    /** 找插入槽位：返回 { parent, before }；只插入兄弟节点，绝不改动既有节点。 */
    function findSlot() {
      // 1) homeworkv2web「看盘」按钮之后（若该插件已装）
      const hw = document.querySelector('[data-dsh-hwv2-entry="1"]')
      if (hw && hw.isConnected && hw.parentElement) return { parent: hw.parentElement, before: hw.nextSibling }
      // 2) ds-bot 原生更新按钮之后（不隐藏它，只追加）
      const upd = document.querySelector('.bt-update')
      if (upd && upd.isConnected && upd.parentElement) return { parent: upd.parentElement, before: upd.nextSibling }
      // 3) 安全降级：收紧限定在侧栏容器 .bt-side 内（窄栏 rail 模式为 .bt-side.bt-rail），
      //    优先与「看盘/更新」相同的顶容器，确保任意加载顺序下两按钮同父容器共存；
      //    找不到返回 null 等下一次 observer 重试（绝不跨容器乱抓 .bt-round）
      const rail = document.querySelector('.bt-side')
      const round = rail && (rail.querySelector('.bt-rail-top .bt-round') ||
        rail.querySelector('.bt-side-top .bt-round') || rail.querySelector('.bt-round'))
      if (round && round.isConnected && round.parentElement) return { parent: round.parentElement, before: null }
      return null
    }

    function ensureEntry() {
      // 幂等：已注入且仍在 DOM 中则不重复
      const existing = document.querySelector('[' + MARK + '="1"]')
      if (existing && existing.isConnected) return
      const slot = findSlot()
      if (!slot) return // 锚点未就绪：等下一次 MutationObserver 重试
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'bt-round dsh-mb-entry'
      btn.setAttribute(MARK, '1')
      btn.setAttribute('aria-label', '打开 DSH Mini Board 待办看板')
      btn.setAttribute('title', '打开 DSH Mini Board 待办看板')
      const icon = document.createElement('span')
      icon.setAttribute('aria-hidden', 'true')
      icon.textContent = '📋'
      btn.appendChild(icon)
      btn.addEventListener('click', () => {
        // 当前页跳转（不开新 tab）：与看板「← 返回 DSH」形成单 Tab 闭环。
        window.location.href = TARGET
      })
      slot.parent.insertBefore(btn, slot.before)
    }

    function openPendingRoom(ctx) {
      const storage = window.sessionStorage
      const raw = storage.getItem(ROOM_KEY)
      if (!raw) return
      let target
      try { target = JSON.parse(raw) } catch { storage.removeItem(ROOM_KEY); return }
      const roomId = target?.roomId
      const sessionId = target?.sessionId || roomId
      const remaining = target?.expiresAt - Date.now()
      if (typeof roomId !== 'string' || !roomId.trim()
        || typeof sessionId !== 'string' || !sessionId.trim()
        || !Number.isFinite(remaining) || remaining <= 0 || remaining > 60000) {
        storage.removeItem(ROOM_KEY)
        return
      }

      const clearTarget = () => {
        if (storage.getItem(ROOM_KEY) === raw) storage.removeItem(ROOM_KEY)
      }
      const expiration = setTimeout(clearTarget, remaining)
      ctx.effect(() => () => clearTimeout(expiration), 'dsh-mini-board: room handoff expiry')
      if (typeof ctx.inject !== 'function') return
      ctx.inject(['uiWorkspace', 'sessions'], (scope) => {
        const list = scope.sessions.list
        const open = () => {
          if (storage.getItem(ROOM_KEY) !== raw || Date.now() >= target.expiresAt) return
          if (!Object.hasOwn(list.getSnapshot()?.byId || {}, sessionId)) return
          clearTarget()
          clearTimeout(expiration)
          try { scope.uiWorkspace.openSession(sessionId) } catch { /* 用户仍可从 DSH 列表打开群 */ }
          return true
        }
        if (open()) return
        scope.effect(() => {
          let unsubscribe
          unsubscribe = list.subscribe(() => {
            if (open()) unsubscribe?.()
          })
          if (storage.getItem(ROOM_KEY) !== raw || open()) {
            unsubscribe()
            return
          }
          const timer = setTimeout(unsubscribe, Math.max(0, target.expiresAt - Date.now()))
          return () => {
            clearTimeout(timer)
            unsubscribe()
          }
        }, 'dsh-mini-board: wait for room session')
        Promise.resolve().then(() => scope.sessions.refresh?.()).catch(() => {})
      })
    }

    async function restartRequest(url, body) {
      const options = { credentials: 'same-origin', cache: 'no-store' }
      if (body) {
        options.method = 'POST'
        options.headers = { 'Content-Type': 'application/json' }
        options.body = JSON.stringify(body)
      }
      const response = await fetch(url, options)
      if (response.status === 401) throw new Error('登录已失效，请重新登录 DSH')
      if (response.status === 403) throw new Error('当前登录身份没有重启权限')
      const data = await response.json().catch(() => null)
      if (body && response.ok && !data) throw new TypeError('宿主返回了无法确认的重启结果')
      if (!response.ok || data?.ok !== true) {
        throw new Error(typeof data?.error === 'string' ? data.error : '请求失败（HTTP ' + response.status + '）')
      }
      return data
    }

    function ensureRestartEntry(onRestart) {
      if (document.querySelector('[' + RESTART_MARK + '="1"]')) return
      const entry = document.querySelector('[' + MARK + '="1"]')
      if (!entry?.isConnected || !entry.parentElement) return
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'bt-round'
      button.setAttribute(RESTART_MARK, '1')
      button.setAttribute('aria-label', '安全重启 DSH')
      button.setAttribute('title', '安全重启 DSH')
      button.textContent = '↻'
      button.addEventListener('click', () => onRestart(button))
      entry.parentElement.insertBefore(button, entry.nextSibling)
    }

    /**
     * @param {object} ctx - client Cordis context.
     */
    function apply(ctx) {
      let active = true
      let restartBusy = false
      let restartUntil = 0
      const holdRestart = () => {
        restartUntil = Date.now() + RESTART_COOLDOWN_MS
        try { window.localStorage.setItem(RESTART_KEY, String(restartUntil)) } catch { /* 当前标签页仍防重复 */ }
      }
      const restart = async (button) => {
        if (!active || restartBusy) return
        try {
          const saved = Number(window.localStorage.getItem(RESTART_KEY))
          if (Number.isFinite(saved)) restartUntil = Math.max(restartUntil, saved)
        } catch { /* 当前标签页仍保留冷却期 */ }
        if (Date.now() < restartUntil) {
          window.alert('已提交重启请求，5 分钟内请勿重复触发。')
          return
        }
        if (!window.confirm('确认安全重启 DSH？服务预计 20～40 秒自动恢复，5 分钟内请勿重复点击。')) return

        restartBusy = true
        button.disabled = true
        let submitted = false
        try {
          const { status } = await restartRequest('/dsh-smart-restart/status')
          if (!active) return
          if (status?.scheduled) throw new Error('已有重启计划，请等待服务恢复')
          if (status?.enabled !== true || status.mode !== 'kill') {
            throw new Error('重启守卫未启用或未处于 SIGTERM 模式')
          }
          if (status.restartsInWindow?.allowed !== true) throw new Error('重启守卫当前不允许再次重启')
          submitted = true
          const data = await restartRequest('/dsh-smart-restart/restart', {
            dryRun: false,
            delayMs: 5000,
            reason: 'DSH 侧栏手动重启',
          })
          if (data.scheduled !== true) throw new TypeError('宿主未确认重启计划')
          holdRestart()
          const seconds = Number.isFinite(data.delayMs) ? Math.ceil(data.delayMs / 1000) : 5
          window.alert('已安排安全重启，约 ' + seconds + ' 秒后执行。5 分钟内请勿重复触发。')
        } catch (error) {
          const uncertain = submitted && error instanceof TypeError
          if (uncertain) holdRestart()
          const prefix = uncertain
            ? '重启计划状态未知，请等待服务恢复再检查：'
            : '安全重启未确认：'
          window.alert(prefix + error.message)
        } finally {
          restartBusy = false
          button.disabled = false
        }
      }

      try { openPendingRoom(ctx) } catch { /* 缺少客户端服务时保留侧栏入口 */ }
      const applyAll = () => {
        if (!active) return
        try {
          ensureEntry()
          ensureRestartEntry(restart)
        } catch {
          /* adapter must never throw into the host */
        }
      }

      applyAll()

      // React 重渲染 / 面板切换后重挂；rAF 去抖保持 observer 轻量。
      let scheduled = false
      const schedule = () => {
        if (scheduled) return
        scheduled = true
        requestAnimationFrame(() => {
          scheduled = false
          applyAll()
        })
      }
      const observer = new MutationObserver(schedule)
      observer.observe(document.documentElement, { childList: true, subtree: true })
      try {
        ctx.effect(() => () => {
          active = false
          observer.disconnect()
          document.querySelector('[' + RESTART_MARK + '="1"]')?.remove()
          document.querySelector('[' + MARK + '="1"]')?.remove()
        }, 'dsh-mini-board: rail entries')
      } catch {
        /* older hosts without ctx.effect: observer lives until unload */
      }
    }

    exports.apply = apply
    exports.inject = inject
    exports.name = name
    return module.exports
  },
})
