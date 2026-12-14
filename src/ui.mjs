/**
 * 协议白名单守卫（2026-12-13 安全修复；与 homeworkv2web isValidSourceUrl 同款策略）。
 * 仅放行 http(s):// 绝对地址与单斜杠开头的站内相对路径；
 * 拦截 file://、javascript:、data: 与协议相对 //evil.com。
 * @param {unknown} u 任意来源 URL
 * @returns {string} 通过白名单返回原值；不安全返回空串
 */
export function safeUrl(u) {
  const s = String(u ?? '').trim();
  if (!s || Array.from(s).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 92)) return '';
  // 零反斜杠字符串前缀校验（不用正则，杜绝任何模板/转义类坑）
  const lower = s.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://')) return s;
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  return '';
}

/**
 * 拉群首条消息模板（2026-12-14，用户批准方案 1）。
 *
 * 必须显式带上任务 ID 与状态回写约定：旧模板只有「新建任务/目标/分工」，
 * 群里没人知道该回写哪条看板任务，回写闭环断在这里。
 * 注意：本函数会被 toString() 注入看板页面，故只用单引号字符串、
 * 换行一律用 String.fromCharCode(10)（避免模板字符串里的转义被吃掉）。
 *
 * @param {{id: string, title?: string, description?: string, roles?: object}} task
 * @param {string} owner 负责人 Bot 名
 * @param {string} apiBase 该任务的看板 API 路径（basePath + /api/tasks/<id>）
 * @returns {string} 首条消息全文
 */
function buildTaskGoal(task, owner, apiBase) {
  const roles = (task && task.roles) || {};
  const names = (list) => (Array.isArray(list) ? list.filter(Boolean).join('、') : '');
  const ownerNames = names(roles.owner) || '待定';
  const rdNames = names(roles.rd) || '待定';
  const qaNames = names(roles.qa) || '待定';
  const id = String((task && task.id) || '');
  const patchPath = apiBase || '/plugins/dsh-mini-board/api/tasks/' + id;
  return [
    '新建任务：' + ((task && task.title) || ''),
    '',
    '目标：' + ((task && task.description) || '请根据任务标题推进'),
    '分工：负责人 ' + ownerNames + '，开发 ' + rdNames + '，测试 ' + qaNames
      + '。请 @' + (owner || ownerNames) + ' 牵头拆解并开始推进。',
    '',
    '【任务 ID】' + id,
    '【状态回写约定】目标完成后请由负责人或测试回写看板状态：调用 host 工具 mini_board_update(id="' + id + '", status="done", result="<摘要>")，或 PATCH ' + patchPath + ' {"status":"done","result":"<摘要>"}。',
  ].join(String.fromCharCode(10));
}

/**
 * 群公告（notice）固定格式（2026-12-14 用户需求）。
 *
 * 严格四行：任务 ID / 标题 / 任务详情 / 协作要求。
 * description 为空时兜底「（无）」，绝不出现 undefined / null；
 * 正文原样保留换行，可读即可读。
 *
 * 注意：本函数会被 toString() 注入看板页面，故换行一律用 String.fromCharCode(10)。
 *
 * @param {{id?: string, title?: string, description?: string}} task
 * @returns {string} 群公告全文
 */
function buildTaskNotice(task) {
  const id = String((task && task.id) || '');
  const title = String((task && task.title) || '');
  const description = String((task && task.description) || '').trim();
  return [
    '- 任务 ID：' + id,
    '- 标题：' + title,
    '- 任务详情：' + (description === '' ? '（无）' : description),
    '- 协作要求：全员围绕本任务推进，完成后同步更新看板状态。',
  ].join(String.fromCharCode(10));
}

/**
 * 建群请求载荷（2026-12-14）。
 *
 * 宿主 create-room 接口**不接收 notice**：ds-bot/src/host/channel.js 的 create-room
 * 分支只传 members/name/avatar/section/sectionId/admin，notice 会被静默丢弃。
 * 故建群载荷刻意不含 notice，群公告由建群成功后补调 update-room 写入。
 *
 * @param {{id?: string, title?: string}} task
 * @param {string[]} members Bot ID 列表
 * @param {string} admin 群主 Bot ID
 * @returns {{name: string, members: string[], admin: string}}
 */
function buildCreateRoomPayload(task, members, admin) {
  const id = String((task && task.id) || '');
  const title = String((task && task.title) || '');
  return {
    name: ('任务 ' + id + ' · ' + title).slice(0, 60),
    members: members,
    admin: admin,
  };
}

/**
 * 按名字解析宿主 Bot（看板建群 / 选人共用）。
 *
 * 口径必须与宿主一致：ds-bot/src/host/store.js 的 findBot 用 normalize()
 * （trim + 忽略大小写）匹配名字，故此处同样忽略大小写——否则存量任务里的小写
 * 'chief' 匹配不到真实注册的 'Chief'，建群直接报「找不到 Bot：chief」。
 *
 * 纪律：
 * - 唯一命中 → 返回宿主真实名（归一，调用方据此落盘真实名）；
 * - 命中 0 个 → 显式抛错「找不到 Bot：X」（真正不存在的 Bot 不静默吞掉）；
 * - 命中多个 → 显式抛错「有同名 Bot：X」（同名歧义交给人判断，不随便挑一个）。
 *
 * 注意：本函数会被 toString() 注入看板页面，故只用单引号字符串、
 * 不引用外部变量（换行一律用 String.fromCharCode(10)）。
 *
 * @param {Array<{id?: string, name?: string, private?: boolean}>} bots 宿主 Bot 名册
 * @param {string} name 待解析的 Bot 名
 * @returns {{bot: object, canonicalName: string}} 命中的 Bot 与其宿主真实名
 * @throws {Error} 找不到 / 同名歧义时抛出，错误信息显式可读
 */
function resolveBotByName(bots, name) {
  const list = Array.isArray(bots) ? bots : [];
  const wanted = String(name == null ? '' : name).trim().toLowerCase();
  const matches = list.filter(function(bot) {
    return bot && typeof bot.name === 'string' && bot.name.trim().toLowerCase() === wanted;
  });
  if (matches.length === 0) throw new Error('找不到 Bot：' + String(name == null ? '' : name).trim());
  if (matches.length > 1) throw new Error('有同名 Bot：' + String(name == null ? '' : name).trim());
  const bot = matches[0];
  return { bot: bot, canonicalName: bot.name.trim() };
}

export { buildTaskGoal, buildTaskNotice, buildCreateRoomPayload, resolveBotByName };

export function renderBoardHtml({ basePath = '/plugins/dsh-mini-board', dshHomeUrl = '/' } = {}) {
  const safeBase = basePath.replace(/\/+$/, '');
  // 安全守卫：dshHomeUrl 不安全或为空时安全落回 '/'（防 file:/// 等进入模板）。
  const safeHome = (safeUrl(dshHomeUrl) || '/').replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>DSH Mini Board</title>
  <style>
    :root {
      --bg: #f6f7f9;
      --surface: #ffffff;
      --surface-2: #f0f2f5;
      --border: #dfe3e8;
      --text: #1f2328;
      --muted: #656d76;
      --accent: #0969da;
      --danger: #cf222e;
      --ok: #1a7f37;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1117;
        --surface: #161b22;
        --surface-2: #21262d;
        --border: #30363d;
        --text: #e6edf3;
        --muted: #8b949e;
        --accent: #58a6ff;
        --danger: #f85149;
        --ok: #3fb950;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.45;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 20px;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      gap: 12px;
      flex-wrap: wrap;
    }
    .header-left { display: flex; align-items: center; gap: 12px; }
    .back-link {
      text-decoration: none;
      color: var(--muted);
      border: 1px solid var(--border);
      padding: 4px 10px;
      border-radius: 6px;
      font-size: 13px;
    }
    .back-link:hover { color: var(--text); border-color: var(--text); }
    h1 { margin: 0; font-size: 16px; font-weight: 600; }
    .toolbar { display: flex; gap: 8px; align-items: center; }
    .create-bar {
      display: grid;
      grid-template-columns: 2fr 2fr 160px auto;
      gap: 8px;
      padding: 14px 20px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
    }
    @media (max-width: 820px) {
      .create-bar { grid-template-columns: 1fr; }
    }
    input, select, textarea, button {
      font: inherit;
      font-size: 13px;
      padding: 7px 10px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
    }
    textarea { width: 100%; resize: vertical; }
    button { cursor: pointer; background: var(--surface-2); }
    button.primary {
      background: var(--accent);
      color: #fff;
      border-color: var(--accent);
      font-weight: 500;
    }
    button.ok {
      background: var(--ok);
      color: #fff;
      border-color: var(--ok);
      font-weight: 500;
    }
    button.danger { color: var(--danger); }
    button:hover { opacity: 0.9; }
    .board {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 16px;
      padding: 16px 20px;
      align-items: start;
    }
    @media (max-width: 900px) {
      .board { grid-template-columns: 1fr; }
    }
    .col {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
      min-height: 60vh;
    }
    .col-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 12px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--border);
      font-weight: 600;
      font-size: 14px;
    }
    .badge {
      font-size: 12px;
      padding: 1px 8px;
      border-radius: 999px;
      background: var(--surface-2);
      color: var(--muted);
    }
    .col-hint {
      font-size: 11px;
      color: var(--muted);
      margin: -6px 0 8px;
    }
    .card {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
      margin-bottom: 10px;
    }
    .card-title {
      font-weight: 600;
      font-size: 14px;
      margin-bottom: 4px;
      cursor: pointer;
    }
    .card-title:hover { color: var(--accent); }
    .card-desc { font-size: 12px; color: var(--muted); white-space: pre-wrap; margin-bottom: 8px; }
    .card-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 11px;
      color: var(--muted);
      margin-bottom: 8px;
    }
    .tag {
      padding: 1px 6px;
      border-radius: 4px;
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .tag.ok { color: var(--ok); }
    .card-result {
      font-size: 12px;
      padding: 6px 8px;
      border-radius: 4px;
      background: var(--surface);
      border-left: 3px solid var(--accent);
      margin-bottom: 8px;
      white-space: pre-wrap;
    }
    .card-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    .card-actions select, .card-actions button {
      font-size: 12px;
      padding: 4px 8px;
    }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.55);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      z-index: 100;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      width: 100%;
      max-width: 680px;
      max-height: 90vh;
      overflow-y: auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 18px 20px;
    }
    .modal-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding-bottom: 10px;
      margin-bottom: 14px;
      border-bottom: 1px solid var(--border);
    }
    .modal-head h2 { margin: 0; font-size: 16px; }
    .field { margin-bottom: 12px; }
    .field label {
      display: block;
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
      margin-bottom: 4px;
    }
    .field input[type="text"], .field select { width: 100%; }
    .roles-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 10px;
      margin-bottom: 14px;
    }
    @media (max-width: 640px) {
      .roles-grid { grid-template-columns: 1fr; }
    }
    .multi-select {
      position: relative;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--bg);
    }
    .multi-select summary {
      list-style: none;
      cursor: pointer;
      padding: 7px 10px;
      font-size: 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
    }
    .multi-select summary::-webkit-details-marker { display: none; }
    .multi-select-menu {
      border-top: 1px solid var(--border);
      padding: 6px 8px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      max-height: 160px;
      overflow-y: auto;
      background: var(--surface);
    }
    .multi-option {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      cursor: pointer;
      padding: 2px 4px;
      border-radius: 4px;
    }
    .multi-option:hover { background: var(--surface-2); }
    .group-box {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px 12px;
      margin-bottom: 14px;
      font-size: 12px;
    }
    .group-goal {
      margin-top: 8px;
      padding: 8px;
      white-space: pre-wrap;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 4px;
      white-space: pre-wrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      max-height: 160px;
      overflow-y: auto;
    }
    .modal-footer {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
      padding-top: 10px;
      border-top: 1px solid var(--border);
    }
    .modal-footer-right { display: flex; gap: 8px; flex-wrap: wrap; }
  </style>
</head>
<body>
  <header>
    <div class="header-left">
      <a class="back-link" id="backLink" href="${safeHome}">← 返回 DSH</a>
      <h1>DSH Mini Board</h1>
    </div>
    <div class="toolbar">
      <select id="filterBot"><option value="">全部 Bot</option></select>
      <button id="refreshBtn">刷新</button>
    </div>
  </header>

  <form class="create-bar" id="createForm">
    <input id="titleInput" placeholder="任务 / Bug 标题（必填）" required />
    <input id="descInput" placeholder="描述 / 复现步骤（选填）" />
    <select id="botSelect"></select>
    <button class="primary" type="submit">新增任务</button>
  </form>

  <main class="board">
    <section class="col">
      <div class="col-head"><span>TODO</span><span class="badge" id="count-todo">0</span></div>
      <div id="col-todo"></div>
    </section>
    <section class="col">
      <div class="col-head"><span>DOING</span><span class="badge" id="count-doing">0</span></div>
      <div id="col-doing"></div>
    </section>
    <section class="col">
      <div class="col-head"><span>DONE</span><span class="badge" id="count-done">0</span></div>
      <div class="col-hint">done 超过 7 天自动清理</div>
      <div id="col-done"></div>
    </section>
  </main>

  <div class="modal-backdrop" id="detailModal">
    <div class="modal">
      <div class="modal-head">
        <h2 id="detailHeader">任务详情</h2>
        <button type="button" onclick="closeDetail()">关闭</button>
      </div>
      <div class="field">
        <label>任务标题</label>
        <input type="text" id="detailTitle" />
      </div>
      <div class="field">
        <label>任务描述 / 验收说明</label>
        <textarea id="detailDesc" rows="3"></textarea>
      </div>
      <div class="field">
        <label>状态</label>
        <select id="detailStatus">
          <option value="todo">TODO</option>
          <option value="doing">DOING</option>
          <option value="done">DONE</option>
        </select>
      </div>

      <div class="roles-grid">
        <div class="field">
          <label>Owner 负责人（可多选）</label>
          <details class="multi-select" id="role-owner" open>
            <summary><span id="summary-owner">未选择</span><span>▾</span></summary>
            <div class="multi-select-menu" id="menu-owner"></div>
          </details>
        </div>
        <div class="field">
          <label>RD 开发负责人（可多选）</label>
          <details class="multi-select" id="role-rd" open>
            <summary><span id="summary-rd">未选择</span><span>▾</span></summary>
            <div class="multi-select-menu" id="menu-rd"></div>
          </details>
        </div>
        <div class="field">
          <label>QA 测试负责人（可多选）</label>
          <details class="multi-select" id="role-qa" open>
            <summary><span id="summary-qa">未选择</span><span>▾</span></summary>
            <div class="multi-select-menu" id="menu-qa"></div>
          </details>
        </div>
      </div>

      <div class="field">
        <label>执行回执 / 备注</label>
        <textarea id="detailResult" rows="2"></textarea>
      </div>

      <div class="group-box" id="detailGroupBox"></div>

      <div class="modal-footer">
        <button type="button" class="danger" onclick="deleteFromDetail()">删除任务</button>
        <div class="modal-footer-right">
          <button type="button" onclick="saveDetail()">保存配置</button>
          <button type="button" class="ok" id="createGroupButton" onclick="createGroupFromDetail()">创建任务群并发送目标</button>
        </div>
      </div>
    </div>
  </div>

  <script>
    const BASE = ${JSON.stringify(safeBase)};
    const buildTaskGoal = (${buildTaskGoal.toString()});
    const buildTaskNotice = (${buildTaskNotice.toString()});
    const buildCreateRoomPayload = (${buildCreateRoomPayload.toString()});
    const resolveBotByName = (${resolveBotByName.toString()});
    const state = { bots: [], tasks: [], activeTaskId: null };
    const ROOM_KEY = 'dsh_mini_board_open_room';
    const unsavedGroups = new Map();
    let creatingGroup = false;

    // 如果被嵌入在 DSH iframe 内部，隐藏多余的返回按钮
    if (window.self !== window.top) {
      const backEl = document.getElementById('backLink');
      if (backEl) backEl.style.display = 'none';
    }

    async function api(subPath, options) {
      const res = await fetch(BASE + subPath, Object.assign({
        headers: { 'Content-Type': 'application/json' },
      }, options || {}));
      const data = await res.json().catch(function() { return null; });
      if (!res.ok || !data) throw new Error(data && data.error || '看板请求失败（HTTP ' + res.status + '）');
      return data;
    }

    async function botApi(endpoint, payload) {
      const res = await fetch('/api/bot', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ endpoint: endpoint, payload: payload }),
      });
      if (res.status === 401) throw new Error('登录已失效，请重新登录 DSH');
      if (res.status === 403) throw new Error('当前登录身份没有执行此操作的权限');
      const data = await res.json().catch(function() { return null; });
      if (!res.ok || !data || data.ok !== true) {
        const err = data && data.error;
        const fallback = 'DS Bot 请求失败（HTTP ' + res.status + '）';
        const reason = typeof err === 'string' ? err : err && err.message;
        throw new Error((err && err.code ? '[' + err.code + '] ' : '') + (reason || fallback));
      }
      return data.value;
    }

    function escapeHtml(str) {
      return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    // 协议白名单守卫（2026-12-13 安全修复）：仅放行 http(s) 与单斜杠开头站内相对路径；
    // 拦截 file://、javascript:、data: 与 //evil.com，防「内容不可加载或链接至 file:///」类错误。
    // 独立成函数，不混入 escapeHtml（转义只负责转义）。
    function safeUrl(u) {
      const s = String(u == null ? '' : u).trim();
      if (!s || Array.from(s).some(function(ch) { return ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 92; })) return '';
      const lower = s.toLowerCase();
      if (lower.startsWith('http://') || lower.startsWith('https://')) return s;
      if (s.startsWith('/') && !s.startsWith('//')) return s;
      return '';
    }

    async function loadMeta() {
      const meta = await api('/api/meta');
      state.bots = meta.bots || [];
      const botSelect = document.getElementById('botSelect');
      const filterBot = document.getElementById('filterBot');
      botSelect.innerHTML = '<option value="">Owner（选填）</option>' +
        state.bots.map(function(b) {
          return '<option value="' + escapeHtml(b) + '">' + escapeHtml(b) + '</option>';
        }).join('');
      filterBot.innerHTML = '<option value="">全部 Bot</option>' +
        state.bots.map(function(b) {
          return '<option value="' + escapeHtml(b) + '">' + escapeHtml(b) + '</option>';
        }).join('');
    }

    async function loadTasks() {
      const assignee = document.getElementById('filterBot').value;
      const qs = assignee ? '?assignee=' + encodeURIComponent(assignee) : '';
      const data = await api('/api/tasks' + qs);
      state.tasks = data.tasks || [];
      render();
      if (state.activeTaskId) {
        const active = state.tasks.find(function(t) { return t.id === state.activeTaskId; });
        if (active) renderGroupBox(active);
      }
    }

    function formatRoleTags(task) {
      const r = task.roles || {};
      const parts = [];
      if (r.owner && r.owner.length) parts.push('<span class="tag">Owner: ' + escapeHtml(r.owner.join(', ')) + '</span>');
      if (r.rd && r.rd.length) parts.push('<span class="tag">RD: ' + escapeHtml(r.rd.join(', ')) + '</span>');
      if (r.qa && r.qa.length) parts.push('<span class="tag">QA: ' + escapeHtml(r.qa.join(', ')) + '</span>');
      if (task.group) {
        const isCreated = task.group.status === 'created';
        const label = isCreated ? '群' : task.group.status === 'created_unsent' ? '群已建，待发目标' : '群规格';
        parts.push('<span class="tag' + (isCreated ? ' ok' : '') + '">' + label + '：' + escapeHtml(task.group.name || task.group.id) + '</span>');
      }
      return parts.join('');
    }

    function render() {
      ['todo', 'doing', 'done'].forEach(function(status) {
        const list = state.tasks.filter(function(t) { return t.status === status; });
        document.getElementById('count-' + status).textContent = String(list.length);
        const container = document.getElementById('col-' + status);
        container.innerHTML = list.map(function(task) {
          const statusOptions = ['todo', 'doing', 'done'].map(function(s) {
            return '<option value="' + s + '"' + (task.status === s ? ' selected' : '') + '>' + s.toUpperCase() + '</option>';
          }).join('');
          return '<div class="card" data-id="' + escapeHtml(task.id) + '">' +
            '<div class="card-title" onclick="openDetail(\\\'' + escapeHtml(task.id) + '\\\')">' + escapeHtml(task.title) + '</div>' +
            (task.description ? '<div class="card-desc">' + escapeHtml(task.description) + '</div>' : '') +
            '<div class="card-meta">' +
              '<span class="tag">' + escapeHtml(task.id) + '</span>' +
              '<span class="tag">来源: ' + escapeHtml(task.source) + '</span>' +
              (task.status === 'done' && task.doneAt ? '<span class="tag">完成于 ' + escapeHtml(task.doneAt) + '</span>' : '') +
              formatRoleTags(task) +
            '</div>' +
            (task.result ? '<div class="card-result">' + escapeHtml(task.result) + '</div>' : '') +
            '<div class="card-actions">' +
              '<select onchange="updateTask(\\\'' + escapeHtml(task.id) + '\\\', { status: this.value })">' + statusOptions + '</select>' +
              '<button onclick="openDetail(\\\'' + escapeHtml(task.id) + '\\\')">详情 / 配置人员</button>' +
              '<button class="danger" onclick="deleteTask(\\\'' + escapeHtml(task.id) + '\\\')">删除</button>' +
            '</div>' +
          '</div>';
        }).join('');
      });
    }

    function renderRoleSelector(roleKey, selectedList) {
      // 存量任务里可能存着旧写法（如小写 'chief'），而真实 Bot 名是 'Chief'。
      // 回显按忽略大小写匹配，选中项一律回填宿主真实名——既不丢存量配置，
      // 也不会把错误名字继续写回。
      const canonicalByKey = {};
      state.bots.forEach(function(bot) {
        canonicalByKey[String(bot).trim().toLowerCase()] = bot;
      });
      const selectedSet = new Set((selectedList || []).map(function(n) {
        const key = String(n || '').trim().toLowerCase();
        return Object.hasOwn(canonicalByKey, key) ? canonicalByKey[key] : n;
      }));
      const menu = document.getElementById('menu-' + roleKey);
      menu.innerHTML = state.bots.map(function(bot) {
        const checked = selectedSet.has(bot) ? ' checked' : '';
        return '<label class="multi-option">' +
          '<input type="checkbox" value="' + escapeHtml(bot) + '"' + checked +
          ' onchange="updateRoleSummary(\\\'' + roleKey + '\\\')" />' +
          '<span>' + escapeHtml(bot) + '</span>' +
        '</label>';
      }).join('');
      updateRoleSummary(roleKey);
    }

    window.updateRoleSummary = function(roleKey) {
      const vals = getSelectedRoles(roleKey);
      document.getElementById('summary-' + roleKey).textContent = vals.length ? vals.join(', ') : '未选择';
    };

    function getSelectedRoles(roleKey) {
      const inputs = document.querySelectorAll('#menu-' + roleKey + ' input[type="checkbox"]:checked');
      return Array.from(inputs).map(function(el) { return el.value; });
    }

    function renderGroupBox(task) {
      const box = document.getElementById('detailGroupBox');
      if (!task.group) {
        box.innerHTML = '<strong>关联群状态：</strong>尚未创建群。配置负责人、开发和测试后，可创建任务群并发送目标。';
        return;
      }
      const g = task.group;
      // 安全守卫（2026-12-13）：仅协议白名单通过的 URL 才渲染链接，file:/// 等危险值不渲染 <a>。
      const safeGroupUrl = safeUrl(g.url);
      const linkHtml = safeGroupUrl
        ? ' · <a href="' + escapeHtml(safeGroupUrl) + '" target="_blank" rel="noopener noreferrer">打开群聊</a>'
        : (g.url ? ' · <span style="color:var(--muted);">（群链接不在协议白名单内，未渲染为链接）</span>' : '');
      // 文案区分（方案 A）：明确区分「已建群」与「仅生成建群规格」，杜绝假绿。
      const statusLabel = g.status === 'created' ? '已创建群'
        : g.status === 'created_unsent' ? '已建群，首条目标消息待确认，点击「创建任务群并发送目标」可补发'
        : g.status === 'ready_spec' ? '仅生成建群规格（宿主未暴露建群 API）'
        : g.status === 'dispatched_cli' ? '已派发建群 CLI（实际结果以命令为准）'
        : '群状态';
      box.innerHTML =
        '<div><strong>' + statusLabel + '：</strong>' + escapeHtml(g.name) + linkHtml + '</div>' +
        (isRealGroup(g) ? '<div>群 ID：<code>' + escapeHtml(g.id) + '</code> · <a href="/" target="_top">返回 DSH</a></div>' : '') +
        '<div style="margin-top:4px;color:var(--muted);">群成员：' + escapeHtml((g.members || []).join(', ')) + '</div>' +
        (g.notice ? '<div class="group-goal"><strong>群公告：</strong>' + escapeHtml(g.notice) + '</div>' : '') +
        (g.noticeError ? '<div style="margin-top:4px;color:var(--danger);">群公告写入失败：' + escapeHtml(g.noticeError) + '</div>' : '') +
        '<div class="group-goal">' + escapeHtml(g.goal || '') + '</div>';
    }

    window.openDetail = function(id) {
      const task = state.tasks.find(function(t) { return t.id === id; });
      if (!task) return;
      state.activeTaskId = id;
      document.getElementById('detailHeader').textContent = '任务详情 · ' + task.id;
      document.getElementById('detailTitle').value = task.title || '';
      document.getElementById('detailDesc').value = task.description || '';
      document.getElementById('detailStatus').value = task.status || 'todo';
      document.getElementById('detailResult').value = task.result || '';
      const roles = task.roles || {};
      renderRoleSelector('owner', roles.owner || (task.assignee ? [task.assignee] : []));
      renderRoleSelector('rd', roles.rd || []);
      renderRoleSelector('qa', roles.qa || []);
      renderGroupBox(task);
      document.getElementById('detailModal').classList.add('open');
    };

    window.closeDetail = function() {
      state.activeTaskId = null;
      document.getElementById('detailModal').classList.remove('open');
    };

    function collectDetailPayload() {
      return {
        title: document.getElementById('detailTitle').value.trim(),
        description: document.getElementById('detailDesc').value.trim(),
        status: document.getElementById('detailStatus').value,
        result: document.getElementById('detailResult').value.trim(),
        roles: {
          owner: getSelectedRoles('owner'),
          rd: getSelectedRoles('rd'),
          qa: getSelectedRoles('qa'),
        },
      };
    }

    window.saveDetail = async function() {
      if (!state.activeTaskId) return;
      const payload = collectDetailPayload();
      await api('/api/tasks/' + encodeURIComponent(state.activeTaskId), {
        method: 'PATCH',
        body: JSON.stringify(payload),
      });
      await loadTasks();
    };

    function isRealGroup(group) {
      return Boolean(group && typeof group.id === 'string' && group.id.trim()
        && (group.status === 'created' || group.status === 'created_unsent'));
    }

    function goToRoom(group) {
      if (window.self !== window.top) return;
      try {
        window.sessionStorage.setItem(ROOM_KEY, JSON.stringify({
          roomId: group.id,
          sessionId: group.id,
          name: group.name,
          expiresAt: Date.now() + 60000,
        }));
        window.location.href = '/';
      } catch (err) {
        alert('群已保存：' + group.name + '（群 ID：' + group.id + '）。请点击「返回 DSH」打开群。');
      }
    }

    function taskGoal(task, owner) {
      return buildTaskGoal(task, owner, BASE + '/api/tasks/' + task.id);
    }

    async function createTaskRoom(task) {
      const roles = task.roles;
      const owner = roles.owner[0];
      if (!owner) throw new Error('请至少选择一位负责人');
      const names = Array.from(new Set(roles.owner.concat(roles.rd, roles.qa)));
      if (names.length < 2 || names.length > 12) throw new Error('群成员须为 2 至 12 个不同的 Bot');
      const roster = await botApi('state', {});
      if (!roster || !Array.isArray(roster.bots)) throw new Error('DS Bot 未返回成员列表');
      // 归一后的宿主真实 Bot 名（顺序与 names 一致），落盘用真实名。
      const canonicalNames = [];
      // 原名 → 宿主真实名的映射（唯一命中才归一；不唯一的保持原名，由上面显式报错拦截）。
      const canonicalMap = {};
      function canonicalOf(raw) {
        const key = String(raw || '').trim().toLowerCase();
        return Object.hasOwn(canonicalMap, key) ? canonicalMap[key] : String(raw || '').trim();
      }
      const ids = names.map(function(name) {
        // 名字匹配与宿主 findBot 同口径（trim + 忽略大小写）：实际注册名是 'Chief'，
        // 存量任务里可能存着旧的小写 'chief'。唯一命中即归一到真实名（不改存量记录）；
        // 命中 0 个或多个都由 resolveBotByName 显式报错，绝不静默吞掉。
        const hit = resolveBotByName(roster.bots, name);
        const bot = hit.bot;
        if (bot.private === true) throw new Error('私有 Bot 不能加入群聊：' + hit.canonicalName);
        if (typeof bot.id !== 'string' || !bot.id.trim()) throw new Error('Bot 缺少有效 ID：' + hit.canonicalName);
        canonicalNames.push(hit.canonicalName);
        canonicalMap[String(name || '').trim().toLowerCase()] = hit.canonicalName;
        return bot.id;
      });
      const members = Array.from(new Set(ids));
      if (members.length < 2) throw new Error('群成员须为至少两个不同的 Bot');
      const name = ('任务 ' + task.id + ' · ' + task.title).slice(0, 60);
      const notice = buildTaskNotice(task);
      // 落盘一律用宿主真实名（canonicalNames 与 names 同序），避免再次写出
      // 'chief' 这类与实际注册名不一致的名字。
      const canonicalRoles = {
        owner: roles.owner.map(function(n) { return canonicalOf(n); }),
        rd: roles.rd.map(function(n) { return canonicalOf(n); }),
        qa: roles.qa.map(function(n) { return canonicalOf(n); }),
      };
      const canonicalOwner = canonicalRoles.owner[0];
      // create-room 不带 notice：宿主该分支不接收（见 buildCreateRoomPayload 注释）。
      const room = await botApi('create-room', buildCreateRoomPayload(task, members, ids[0]));
      if (!room || typeof room.id !== 'string' || !room.id.trim()) throw new Error('宿主未返回真实群 ID，请先到 DSH 确认是否已建群');
      return {
        id: room.id,
        name: room.name || name,
        status: 'created_unsent',
        url: '',
        members: canonicalNames,
        roles: canonicalRoles,
        // 首条目标消息也用真实名（@真实名 才 ping 得到人）。
        goal: taskGoal(Object.assign({}, task, { roles: canonicalRoles }), canonicalOwner),
        notice: notice,
        goalSent: false,
        requestId: 'mini-board:' + task.id + ':' + room.id,
        createdAt: new Date().toISOString(),
      };
    }

    window.createGroupFromDetail = async function() {
      if (!state.activeTaskId || creatingGroup) return;
      creatingGroup = true;
      const taskId = state.activeTaskId;
      const taskPath = '/api/tasks/' + encodeURIComponent(taskId);
      const button = document.getElementById('createGroupButton');
      button.disabled = true;
      const patchTask = async function(patch) {
        const data = await api(taskPath, { method: 'PATCH', body: JSON.stringify(patch) });
        if (!data.task || data.task.id !== taskId) throw new Error('看板未确认任务已保存');
        if (state.activeTaskId === taskId) renderGroupBox(data.task);
        return data.task;
      };
      let phase = '保存任务配置';
      try {
        const payload = collectDetailPayload();
        // 此入口只在首条消息确认后推进状态，表单状态仍可从「保存配置」单独修改。
        delete payload.status;
        let task = await patchTask(payload);
        let group = isRealGroup(task.group) ? task.group : unsavedGroups.get(taskId);
        if (group && group.status === 'created') {
          goToRoom(group);
          return;
        }
        if (!group) {
          phase = '创建任务群';
          group = await createTaskRoom(task);
          unsavedGroups.set(taskId, group);
        }
        if (!isRealGroup(task.group) || !group.requestId || !group.goal) {
          phase = '保存已创建的群（群 ID：' + group.id + '）';
          const owner = task.roles.owner[0];
          if (!group.goal && !owner) throw new Error('请先选择负责人');
          group = Object.assign({}, group, {
            requestId: group.requestId || 'mini-board:' + taskId + ':' + group.id,
            goal: group.goal || taskGoal(task, owner),
          });
          task = await patchTask({ groupId: group.id, group: group });
        }
        // 群公告（2026-12-14 用户需求）：宿主 create-room 不接收 notice，
        // 故建群落盘后由插件服务端补写群公告（服务端按固定格式生成正文，不建 group_goal）。
        // 写失败显式记录到群信息（看板可见），不静默吞错，也不阻断建群与首条消息。
        phase = '写入群公告（群 ID：' + group.id + '）';
        let noticeResult = null;
        try {
          noticeResult = await api('/api/tasks/' + encodeURIComponent(taskId) + '/notice', {
            method: 'POST',
            body: JSON.stringify({ groupId: group.id }),
          });
        } catch (err) {
          noticeResult = { written: false, status: 0, error: err.message };
        }
        let noticeReason = '';
        const noticeText = String((noticeResult && noticeResult.notice) || '');
        if (!noticeResult || noticeResult.written !== true) {
          noticeReason = String((noticeResult && noticeResult.error) || '未知错误');
          // 服务端转发被宿主拒（401）→ 由浏览器直接补写一次（DS Bot 客户端的正规路径）。
          if (noticeResult && noticeResult.status === 401 && noticeText !== '') {
            try {
              const direct = await botApi('update-room', { id: group.id, notice: noticeText });
              noticeReason = (direct !== undefined && direct !== null) ? '' : '宿主未确认群公告已写入';
            } catch (err) {
              noticeReason = '群公告写入失败：' + err.message;
            }
          }
        }
        // 公告正文与写入结果一起落盘（失败原因显式记录，看板可见，不静默吞错）
        group = Object.assign({}, group, { notice: noticeText, noticeError: noticeReason });
        task = await patchTask({ groupId: group.id, group: group });
        unsavedGroups.delete(taskId);
        phase = '发送首条目标消息（群 ID：' + group.id + ' 已保存，可点击重试）';
        const sent = await botApi('send', { sessionId: group.id, text: group.goal, requestId: group.requestId });
        if (sent !== true) throw new Error('宿主未确认消息已保存');
        phase = '保存已发送状态（群 ID：' + group.id + '，重试将沿用原请求 ID）';
        const finalGroup = Object.assign({}, group, {
          status: 'created',
          goalSent: true,
          sentAt: new Date().toISOString(),
        });
        task = await patchTask({ groupId: group.id, group: finalGroup, status: task.status === 'todo' ? 'doing' : task.status });
        goToRoom(task.group);
      } catch (err) {
        alert(phase + '失败：' + err.message);
      } finally {
        creatingGroup = false;
        button.disabled = false;
      }
    };

    window.deleteFromDetail = async function() {
      if (!state.activeTaskId) return;
      if (!confirm('确认删除该任务？')) return;
      const id = state.activeTaskId;
      closeDetail();
      await api('/api/tasks/' + encodeURIComponent(id), { method: 'DELETE' });
      await loadTasks();
    };

    window.updateTask = async function(id, patch) {
      await api('/api/tasks/' + encodeURIComponent(id), {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      await loadTasks();
    };
    window.deleteTask = async function(id) {
      if (!confirm('确认删除该任务？')) return;
      await api('/api/tasks/' + encodeURIComponent(id), { method: 'DELETE' });
      await loadTasks();
    };

    document.getElementById('createForm').addEventListener('submit', async function(e) {
      e.preventDefault();
      const title = document.getElementById('titleInput').value.trim();
      const description = document.getElementById('descInput').value.trim();
      const owner = document.getElementById('botSelect').value;
      if (!title) return;
      await api('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          title,
          description,
          assignee: owner,
          roles: { owner: owner ? [owner] : [], rd: [], qa: [] },
          source: 'ui',
        }),
      });
      document.getElementById('titleInput').value = '';
      document.getElementById('descInput').value = '';
      await loadTasks();
    });

    document.getElementById('refreshBtn').addEventListener('click', loadTasks);
    document.getElementById('filterBot').addEventListener('change', loadTasks);
    document.getElementById('detailModal').addEventListener('click', function(e) {
      if (e.target.id === 'detailModal') closeDetail();
    });

    (async function() {
      await loadMeta();
      await loadTasks();
      setInterval(loadTasks, 5000);
    })();
  </script>
</body>
</html>`;
}
