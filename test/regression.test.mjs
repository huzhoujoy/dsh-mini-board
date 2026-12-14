/**
 * dsh-mini-board 回归测试（node --test test/）。
 *
 * 覆盖（2026-12-13 方案 A + safeUrl 安全修复）：
 *  1. create-group 宿主无建群 API → 200 + ready_spec（非 400），且即使 ctx 上挂着
 *     一调就抛的「cordis loader Group」假对象也绝不调用（类型混淆回归防护）；
 *  2. 宿主提供 ctx.dsh.createGroup 时正常建群并标记 created；
 *  3. safeUrl 拦截 file:///etc/passwd、javascript:alert(1)、//evil.com、data:，
 *     放行 https:// 与 /；
 *  4. renderBoardHtml 对恶意/空 dshHomeUrl 安全落回 href="/"；
 *  5. 看板内联脚本含 safeUrl 守卫与「仅生成建群规格」文案；
 *  6. package.json 客户端声明与 src/ui/client.js 形态（不隐藏 .bt-update、不移动节点）；
 *  7. 依赖加载：Config 必须是真实可调用 Schema（假桩已删，经 node:module 钩子加载
 *     profile 真实 @deepseek-ai/schemastery；缺真实包时降级可调用 stub）；
 *  8. 渲染后内联 <script> 语法锁：全部 script 块过 new vm.Script() 零抛错
 *     （防模板字面量吞反斜杠转义类错误），并实测内联 safeUrl 攻防行为。
 *  9. Cordis 严格 Proxy 回归（P0 修复锁）：构造对 ctx.dsh 裸读即抛
 *     cannot get property "dsh" without inject 的 Proxy ctx，端到端实测
 *     /api/meta、/dispatch、/create-group 三路径全部 200 且全程零裸读。
 *
 * 数据隔离：所有 TaskStore 均落在 os.tmpdir() mkdtemp，绝不写生产 data/tasks.json。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { register, registerHooks } from 'node:module';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');

// --- 2026-12-13 CR 打回修复（P0）：加载真实 @deepseek-ai/schemastery，零污染 ---
// 插件目录内的假桩 node_modules/@deepseek-ai/schemastery 已彻底删除（test ! -e 实证 GONE）。
// src/index.mjs 顶层 `import Schema from '@deepseek-ai/schemastery'` 在插件目录内无法解析，
// 这里用 node:module 钩子把该裸说明符重映射到 DSH profile 的真实包（读其 package.json
// 的 exports['.'].import / module / main 得真实入口），测试加载的就是生产依赖本身；
// 真实包不存在的环境（如 CI）降级为纯内存可调用 Schema stub。
// 实现：Node >=22.15 用 registerHooks（同步、无 worker、无弃用告警）；旧 Node 回退
// register() + data:text/javascript URL（两种形态均已冒烟验证，均零磁盘污染）。
// 真实 schemastery 包的位置：优先 SCHEMASTERY_PKG_DIR 环境变量，其次按 DSH_HOME
// 推导宿主 profile 的 node_modules（不同机器安装路径不同，故不硬编码个人绝对路径）。
const REAL_PKG_DIR = process.env.SCHEMASTERY_PKG_DIR
  || path.join(
    process.env.DSH_HOME || path.join(os.homedir(), '.dsh'),
    'profiles', 'web', 'node_modules', '@deepseek-ai', 'schemastery',
  );
let schemaTargetUrl = '';
let schemaSource = 'fallback-callable-stub';
if (fs.existsSync(path.join(REAL_PKG_DIR, 'package.json'))) {
  const realPkg = JSON.parse(fs.readFileSync(path.join(REAL_PKG_DIR, 'package.json'), 'utf8'));
  const entry = realPkg.exports?.['.']?.import || realPkg.module || realPkg.main || 'index.js';
  schemaTargetUrl = pathToFileURL(fs.realpathSync(path.join(REAL_PKG_DIR, entry))).href;
  schemaSource = 'profile-real-package@' + (realPkg.version || 'unknown');
} else {
  schemaTargetUrl = 'data:text/javascript,' + encodeURIComponent([
    'const mk = (kind) => Object.assign((...args) => ({ kind, args }), { kind });',
    'const Schema = Object.assign(mk("object"), {',
    '  object: (shape) => mk("object")(shape),',
    '  string: () => mk("string")(),',
    '  number: () => mk("number")(),',
    '  boolean: () => mk("boolean")(),',
    '});',
    'export default Schema;',
  ].join('\n'));
}
const schemasteryResolve = (specifier, context, nextResolve) => {
  if (specifier === '@deepseek-ai/schemastery') {
    return { url: schemaTargetUrl, format: 'module', shortCircuit: true };
  }
  return nextResolve(specifier, context);
};
if (typeof registerHooks === 'function') {
  registerHooks({ resolve: schemasteryResolve });
} else {
  const hookSource = [
    'const TARGET = ' + JSON.stringify(schemaTargetUrl) + ';',
    'export function resolve(specifier, context, nextResolve) {',
    '  if (specifier === "@deepseek-ai/schemastery") {',
    '    return { url: TARGET, format: "module", shortCircuit: true };',
    '  }',
    '  return nextResolve(specifier, context);',
    '}',
  ].join('\n');
  register('data:text/javascript,' + encodeURIComponent(hookSource), import.meta.url);
}

const { apply, Config } = await import(pathToFileURL(path.join(ROOT, 'src', 'index.mjs')).href);
const { safeUrl, renderBoardHtml } = await import(pathToFileURL(path.join(ROOT, 'src', 'ui.mjs')).href);

function mockRes() {
  const res = { statusCode: null, headers: null, body: '' };
  res.writeHead = (code, headers) => { res.statusCode = code; res.headers = headers; };
  res.end = (chunk) => { res.body = chunk == null ? '' : String(chunk); };
  return res;
}

function mockReq(method, url, body) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  if (body !== undefined) req.body = body;
  return req;
}

function makeCtx(overrides = {}) {
  const ctx = {
    inject: (_deps, cb) => {
      // webServer 可用；tools 服务刻意缺失，验证防御式降级路径。
      // dsh 经 scope 透传 mock 自身的 ctx.dsh（若有）：模拟 Cordis 懒注入——
      // getDshService() 在带 inject 的 ctx 上只认 scope.dsh，绝不裸读 ctx.dsh。
      cb({ webServer: { register: () => () => {} }, dsh: ctx.dsh });
    },
    effect: (fn) => fn(),
    ...overrides,
  };
  return ctx;
}

function tmpDataFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mini-board-test-'));
  return path.join(dir, 'tasks.json');
}

test('create-group：宿主无建群 API → 200 + ready_spec（非 400），且绝不调用 ctx.group.create', async () => {
  const dataFile = tmpDataFile();
  let loaderCalled = false;
  const ctx = makeCtx({
    // 陷阱：模拟 cordis loader 的 Group（app-boot index.ts:787）——被调即抛。
    // 方案 A 修复后该对象必须永远不被触碰；若被调用，handlePluginRequest 会 catch → 400。
    group: {
      create: () => {
        loaderCalled = true;
        throw new Error('cordis loader Group.create must not be called');
      },
    },
  });
  const api = apply(ctx, { dataFile });
  const task = api.store.create({
    title: '回归：建群规格',
    roles: { owner: ['antigravity'], rd: ['minimax'], qa: ['chief'] },
  });
  const res = mockRes();
  const handled = await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task.id + '/create-group', {}),
    res,
  );
  assert.equal(handled, true);
  assert.equal(loaderCalled, false, 'ctx.group.create（cordis loader Group）不得被调用');
  assert.equal(res.statusCode, 200, '必须返回 200 而非 400');
  const payload = JSON.parse(res.body);
  assert.equal(payload.group.status, 'ready_spec');
  assert.match(String(payload.message || ''), /宿主未暴露建群 API/);
  const stored = api.store.get(task.id);
  assert.equal(stored.group.status, 'ready_spec');
  assert.match(String(stored.group.note || ''), /仅生成建群规格/);
  assert.ok(fs.existsSync(dataFile), '数据只写临时目录');
});

test('create-group：宿主提供 ctx.dsh.createGroup → 正常建群并标记 created', async () => {
  const dataFile = tmpDataFile();
  const ctx = makeCtx({
    dsh: {
      createGroup: async (spec) => ({ id: 'grp_host1', name: spec.name, url: 'https://example.com/group/abc' }),
    },
  });
  const api = apply(ctx, { dataFile });
  const task = api.store.create({ title: '回归：真建群', roles: { owner: ['antigravity'] } });
  const res = mockRes();
  await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task.id + '/create-group', {}),
    res,
  );
  assert.equal(res.statusCode, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.group.status, 'created');
  assert.equal(payload.group.id, 'grp_host1');
  assert.equal(payload.group.url, 'https://example.com/group/abc');
  assert.equal(payload.message, undefined, 'created 状态不带额外说明');
});

test('safeUrl：协议白名单', () => {
  assert.equal(safeUrl('https://example.com/g/1'), 'https://example.com/g/1');
  assert.equal(safeUrl('HTTP://EXAMPLE.COM/x'), 'HTTP://EXAMPLE.COM/x');
  assert.equal(safeUrl('http://127.0.0.1:8328/x'), 'http://127.0.0.1:8328/x');
  assert.equal(safeUrl('/'), '/');
  assert.equal(safeUrl('/plugins/dsh-mini-board'), '/plugins/dsh-mini-board');
  assert.equal(safeUrl('file:///etc/passwd'), '');
  assert.equal(safeUrl('javascript:alert(1)'), '');
  assert.equal(safeUrl('JaVaScRiPt:alert(1)'), '');
  assert.equal(safeUrl('data:text/html;base64,PHN2Zz4='), '');
  assert.equal(safeUrl('//evil.com'), '');
  assert.equal(safeUrl('/' + String.fromCharCode(92) + 'evil.com'), '');
  assert.equal(safeUrl('/' + String.fromCharCode(9) + '/evil.com'), '');
  assert.equal(safeUrl(''), '');
  assert.equal(safeUrl('   '), '');
  assert.equal(safeUrl(null), '');
  assert.equal(safeUrl(undefined), '');
});

test('renderBoardHtml：dshHomeUrl 恶意/空值安全落回 href="/"', () => {
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', '//evil.com', '', '   ']) {
    const html = renderBoardHtml({ dshHomeUrl: bad });
    assert.ok(html.includes('id="backLink" href="/"'), '恶意 dshHomeUrl 应落回 /: ' + JSON.stringify(bad));
    assert.ok(!html.includes('href="file:'), '不得出现 href="file:');
    assert.ok(!html.includes('href="javascript:'), '不得出现 href="javascript:');
    assert.ok(!html.includes('href="//'), '不得出现协议相对 href="//');
  }
  const ok = renderBoardHtml({ dshHomeUrl: 'https://example.com/home' });
  assert.match(ok, /id="backLink" href="https:\/\/example\.com\/home"/);
  const escaped = renderBoardHtml({ dshHomeUrl: 'https://example.com/" onerror="bad' });
  assert.ok(escaped.includes('href="https://example.com/&quot; onerror=&quot;bad"'));
});

test('看板内联脚本：含 safeUrl 守卫与建群状态文案', () => {
  const html = renderBoardHtml({});
  assert.ok(html.includes('function safeUrl(u)'), '内联脚本必须定义 safeUrl');
  assert.match(html, /safeUrl\(g\.url\)/, 'g.url 渲染必须经 safeUrl');
  assert.ok(html.includes('仅生成建群规格（宿主未暴露建群 API）'), '必须区分 ready_spec 文案');
  assert.ok(html.includes('已创建群'), '必须保留已建群文案');
  assert.ok(html.includes('群链接不在协议白名单内，未渲染为链接'), '危险链接必须有占位说明');
});

test('client 入口：package.json 声明与侧栏脚本形态', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.exports['./client'], './src/ui/client.js');
  assert.equal(pkg.dsh?.client?.platform, 'web');
  assert.ok(Array.isArray(pkg.dsh?.client?.inject) && pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar'));
  const client = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'client.js'), 'utf8');
  assert.ok(client.includes('data-dsh-mb-entry'), '幂等标记');
  assert.ok(client.includes('/plugins/dsh-mini-board'), '跳转目标');
  assert.ok(client.includes('__ModuleLoader__'), '零构建 ModuleLoader 形态');
  assert.ok(client.includes('MutationObserver'), '重挂 observer');
  // 红线：不隐藏 .bt-update（无 style.display 操作）、不移动既有节点（无 removeChild）
  assert.ok(!/style\.display/.test(client), '不得隐藏任何既有按钮');
  assert.ok(!client.includes('removeChild'), '不得移除任何既有节点');
});

test('依赖加载：Config 是真实可调用函数（假桩已删回归防护）', () => {
  assert.equal(typeof Config, 'function', 'Config 必须是可调用的 schema 函数（真实 schemastery 的 schema 为函数）');
  assert.ok(schemaSource.startsWith('profile-real-package') || schemaSource === 'fallback-callable-stub',
    '依赖来源必须明示: ' + schemaSource);
  // 无条件防护：插件目录不得存在 node_modules（假桩会静默遮蔽生产依赖且哈希守卫不扫）
  assert.ok(!fs.existsSync(path.join(ROOT, 'node_modules')),
    'plugins/dsh-mini-board/node_modules 不得存在');
  if (schemaSource.startsWith('profile-real-package')) {
    // 真实包在场时：必须指向 profile 真实包
    assert.ok(schemaTargetUrl.includes('@deepseek-ai/schemastery'), '必须指向真实 schemastery 包');
  }
  const shaped = Config();
  assert.ok(shaped && typeof shaped === 'object', '调用 Config() 应返回对象');
});

test('渲染后内联 <script> 语法锁：vm.Script 零抛错 + 内联 safeUrl 攻防实测', () => {
  const html = renderBoardHtml({});
  const blocks = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g), (m) => m[1]);
  assert.ok(blocks.length >= 1, '至少存在 1 个内联 <script> 块');
  blocks.forEach((code, i) => {
    assert.doesNotThrow(() => new vm.Script(code),
      '内联 script 块 #' + (i + 1) + ' 必须是合法 JS（模板字面量不得吞转义）');
  });
  // 抽出渲染后内联的 safeUrl 函数体，在真空上下文执行并实测攻防
  const m = html.match(/function safeUrl\(u\) \{[\s\S]*?\n    \}/);
  assert.ok(m, '渲染脚本必须含 safeUrl 函数');
  const safeUrlInline = new vm.Script(m[0] + '\n;safeUrl').runInNewContext({});
  assert.equal(typeof safeUrlInline, 'function');
  assert.equal(safeUrlInline('file:///etc/passwd'), '');
  assert.equal(safeUrlInline('javascript:alert(1)'), '');
  assert.equal(safeUrlInline('//evil.com'), '');
  assert.equal(safeUrlInline('/' + String.fromCharCode(9) + '/evil.com'), '');
  assert.equal(safeUrlInline('data:text/html,x'), '');
  assert.equal(safeUrlInline('https://example.com'), 'https://example.com');
  assert.equal(safeUrlInline('HTTP://EXAMPLE.COM/x'), 'HTTP://EXAMPLE.COM/x');
  assert.equal(safeUrlInline('/'), '/');
  assert.equal(safeUrlInline(''), '');
});

test('Cordis 严格 Proxy：ctx.dsh 裸读即抛，三路径端到端零 400 零裸读（P0 修复锁）', async () => {
  const dataFile = tmpDataFile();
  let strictReads = 0;
  // 严格宿主 base：inject 回调只给空 scope（无 dsh/webServer/tools），模拟服务全缺。
  const base = {
    inject: (_deps, cb) => { cb({}); },
    effect: (fn) => fn(),
    logger: { debug: () => {}, info: () => {}, warn: () => {} },
  };
  // 严格 Cordis ctx Proxy：任何代码裸读 ctx.dsh 立即抛（现网建群 400 根因复现器）。
  const strictCtx = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'dsh') {
        strictReads++;
        throw new Error('cannot get property "dsh" without inject');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const api = apply(strictCtx, { dataFile });

  // 路径 1：GET /api/meta → 200，返回兜底 bots（resolveAvailableBots 经 getDshService→null 降级）
  const resMeta = mockRes();
  const handledMeta = await api.handlePluginRequest(
    mockReq('GET', '/plugins/dsh-mini-board/api/meta'), resMeta,
  );
  assert.equal(handledMeta, true);
  assert.equal(resMeta.statusCode, 200, '/api/meta 必须 200 而非 400');
  const meta = JSON.parse(resMeta.body);
  assert.ok(Array.isArray(meta.bots) && meta.bots.length > 0, '/api/meta 必须返回兜底 bots');

  // 路径 2：POST /api/tasks/:id/dispatch → 200，dispatchStatus=queued（dsh 缺失降级）
  const task = api.store.create({ title: '回归：严格 Proxy 派发', assignee: 'minimax' });
  const resDispatch = mockRes();
  await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task.id + '/dispatch', {}),
    resDispatch,
  );
  assert.equal(resDispatch.statusCode, 200, '/dispatch 必须 200 而非 400');
  const dispatchPayload = JSON.parse(resDispatch.body);
  assert.equal(dispatchPayload.task.dispatchStatus, 'queued', 'dsh 缺失时派发应降级 queued');

  // 路径 3：POST /api/tasks/:id/create-group → 200，ready_spec（宿主无建群 API）
  const task2 = api.store.create({
    title: '回归：严格 Proxy 建群',
    roles: { owner: ['antigravity'], rd: ['minimax'], qa: ['chief'] },
  });
  const resGroup = mockRes();
  await api.handlePluginRequest(
    mockReq('POST', '/plugins/dsh-mini-board/api/tasks/' + task2.id + '/create-group', {}),
    resGroup,
  );
  assert.equal(resGroup.statusCode, 200, '/create-group 必须 200 而非 400');
  const groupPayload = JSON.parse(resGroup.body);
  assert.equal(groupPayload.group.status, 'ready_spec', '宿主无建群 API 应落 ready_spec');
  assert.match(String(groupPayload.message || ''), /仅生成建群规格/);

  // 核心硬指标：全程零裸读 ctx.dsh（P0 修复的回归锁）
  assert.equal(strictReads, 0, '严格 Proxy ctx 上绝不允许裸读 ctx.dsh');
});

test('PATCH 在发布前校验状态和群 ID，失败不改内存或磁盘', async () => {
  const dataFile = tmpDataFile();
  const api = apply(makeCtx(), { dataFile });
  const task = api.store.create({ title: '校验原子回写' });
  const patch = async (body) => {
    const res = mockRes();
    await api.handlePluginRequest(mockReq('PATCH', '/api/tasks/' + task.id, body), res);
    return res;
  };
  const before = fs.readFileSync(dataFile, 'utf8');
  for (const bad of [
    [],
    { title: '不应生效', status: 'pending' },
    { title: '不应生效', groupId: 'room-a', group: { id: 'room-b' } },
    { groupId: 'room-a', group: null },
    { groupId: 42 },
  ]) {
    assert.equal((await patch(bad)).statusCode, 400);
    assert.equal(fs.readFileSync(dataFile, 'utf8'), before);
    assert.equal(api.store.get(task.id).title, task.title);
  }
  const accepted = await patch({
    groupId: 'room-a',
    group: {
      id: 'room-a', name: '真实群', url: '/' + String.fromCharCode(92) + 'evil.com',
      status: 'created_unsent', requestId: 'req-1', goalSent: false, ignoreMe: 'unexpected',
    },
  });
  assert.equal(accepted.statusCode, 200);
  const saved = JSON.parse(accepted.body).task;
  assert.equal(saved.status, 'todo');
  assert.equal(saved.groupId, 'room-a');
  assert.equal(saved.group.url, '');
  assert.equal(Object.hasOwn(saved.group, 'ignoreMe'), false);
  assert.equal((await patch({ groupId: null })).statusCode, 400);
  assert.equal((await patch({ group: { id: 'room-b' }, groupId: 'room-b' })).statusCode, 400);
  assert.equal(api.store.get(task.id).group.id, 'room-a');
  const acceptedDisk = fs.readFileSync(dataFile, 'utf8');
  api.store._saveAtomic = () => { throw new Error('模拟磁盘错误'); };
  assert.equal((await patch({ title: '磁盘失败' })).statusCode, 400);
  assert.equal(api.store.get(task.id).title, task.title);
  assert.equal(fs.readFileSync(dataFile, 'utf8'), acceptedDisk);
});

const ROOM_KEY = 'dsh_mini_board_open_room';

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

function jsonResponse(status, data) {
  return { status, ok: status >= 200 && status < 300, json: async () => data };
}

async function runBoard({ legacy = false, send = () => jsonResponse(200, { ok: true, value: true }), failSaveRoom = false } = {}) {
  const api = apply(makeCtx(), { dataFile: tmpDataFile() });
  let task = api.store.create({
    title: '核对估值',
    description: '用真实接口复核最新一批数据。',
    roles: { owner: ['主管'], rd: ['开发'], qa: ['测试'] },
  });
  if (legacy) {
    task = api.store.update(task.id, { group: { id: 'grp_fake', name: '旧规格', status: 'ready_spec' } });
  }
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {
        value: '', addEventListener() {}, classList: { add() {}, remove() {} },
      });
      return elements.get(id);
    },
    querySelectorAll(selector) {
      const role = /^#menu-(\w+) /.exec(selector)?.[1];
      return (task.roles[role] || []).map((value) => ({ value }));
    },
  };
  const alerts = [];
  const requests = [];
  const window = {
    document,
    sessionStorage: memoryStorage(),
    location: { href: '/plugins/dsh-mini-board' },
    alert: (msg) => alerts.push(msg),
    setInterval() {},
  };
  window.window = window.self = window.top = window;
  const bots = ['主管', '开发', '测试'].map((name, i) => ({ id: 'bot-' + i, name }));
  const fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    if (url === '/api/bot') {
      assert.equal(options.credentials, 'same-origin');
      requests.push(body);
      if (body.endpoint === 'state') return jsonResponse(200, { ok: true, value: { bots } });
      if (body.endpoint === 'create-room') {
        return jsonResponse(200, { ok: true, value: { id: 'room-live', name: '真实任务群' } });
      }
      if (body.endpoint === 'send') return send(body.payload);
      throw new Error('意外的模拟端点：' + body.endpoint);
    }
    if (failSaveRoom && body?.group?.status === 'created_unsent') {
      failSaveRoom = false;
      return jsonResponse(500, { error: '模拟写盘失败' });
    }
    const res = mockRes();
    await api.handlePluginRequest(mockReq(options.method || 'GET', url, body), res);
    return jsonResponse(res.statusCode, JSON.parse(res.body));
  };
  const script = renderBoardHtml().match(/<script>([\s\S]*?)<\/script>/)[1];
  window.fetch = fetch;
  new vm.Script(script).runInNewContext(window);
  await new Promise(setImmediate);
  window.openDetail(task.id);
  return { window, alerts, requests, getTask: () => api.store.get(task.id) };
}

test('B1 用真实 ID 建群，首条消息确认前只保存群，确认后推进并登记跳群', async () => {
  let finishSend;
  let received;
  const sending = new Promise((resolve) => { received = resolve; });
  const board = await runBoard({
    send: () => new Promise((resolve) => { finishSend = resolve; received(); }),
  });
  const click = board.window.createGroupFromDetail();
  await sending;
  await board.window.createGroupFromDetail();
  assert.deepEqual(board.requests.map((r) => r.endpoint), ['state', 'create-room', 'send']);
  assert.deepEqual(board.requests[1].payload.members, ['bot-0', 'bot-1', 'bot-2']);
  assert.equal(board.requests[1].payload.admin, 'bot-0');
  assert.equal(Object.hasOwn(board.requests[1].payload, 'greet'), false);
  const payload = board.requests[2].payload;
  assert.equal(payload.sessionId, 'room-live');
  assert.match(payload.text, /^新建任务：核对估值\n\n目标：/);
  assert.deepEqual(payload.text.match(/@[^\s]+/g), ['@主管']);
  const pending = board.getTask();
  assert.equal(pending.status, 'todo');
  assert.equal(pending.group.status, 'created_unsent');
  assert.equal(pending.group.requestId, payload.requestId);
  finishSend(jsonResponse(200, { ok: true, value: true }));
  await click;
  assert.equal(board.getTask().status, 'doing');
  assert.equal(board.getTask().group.goalSent, true);
  assert.equal(board.getTask().groupId, 'room-live');
  assert.equal(board.window.location.href, '/');
  assert.equal(JSON.parse(board.window.sessionStorage.getItem(ROOM_KEY)).roomId, 'room-live');
});

test('B1 发信失败保持待办，同一群及请求 ID 重试，旧规格不参与复用', async () => {
  let attempt = 0;
  const board = await runBoard({ legacy: true, send: () => ++attempt === 1
    ? jsonResponse(200, { ok: false, error: { code: 'bot/unavailable', message: '写入尚未确认' } })
    : jsonResponse(200, { ok: true, value: true }) });
  await board.window.createGroupFromDetail();
  assert.equal(board.getTask().status, 'todo');
  assert.equal(board.getTask().group.status, 'created_unsent');
  assert.equal(board.getTask().groupId, 'room-live');
  assert.match(board.alerts[0], /room-live 已保存，可点击重试.*bot\/unavailable/);
  assert.equal(board.window.location.href, '/plugins/dsh-mini-board');
  await board.window.createGroupFromDetail();
  assert.deepEqual(board.requests.map((r) => r.endpoint), ['state', 'create-room', 'send', 'send']);
  assert.deepEqual(board.requests[2].payload, board.requests[3].payload);
  assert.equal(board.getTask().status, 'doing');
});

test('群 ID 落盘失败时不发送，原标签页重试不会重复建群', async () => {
  const board = await runBoard({ failSaveRoom: true });
  await board.window.createGroupFromDetail();
  assert.deepEqual(board.requests.map((r) => r.endpoint), ['state', 'create-room']);
  assert.equal(board.getTask().groupId, null);
  assert.match(board.alerts[0], /room-live.*模拟写盘失败/);
  await board.window.createGroupFromDetail();
  assert.deepEqual(board.requests.map((r) => r.endpoint), ['state', 'create-room', 'send']);
  assert.equal(board.getTask().status, 'doing');
});

function runRail({ target, provideNavigation = false, confirm = () => true, fetch = () => {} } = {}) {
  const makeElement = () => ({
    isConnected: true,
    attributes: new Map(),
    listeners: {},
    setAttribute(name, value) { this.attributes.set(name, value); },
    addEventListener(type, listener) { this.listeners[type] = listener; },
    appendChild() {},
    remove() {
      const siblings = this.parentElement.children;
      siblings.splice(siblings.indexOf(this), 1);
      this.isConnected = false;
    },
  });
  const parent = {
    children: [],
    insertBefore(node, before) {
      const index = before ? this.children.indexOf(before) : this.children.length;
      this.children.splice(index, 0, node);
      node.parentElement = this;
      Object.defineProperty(node, 'nextSibling', {
        get: () => this.children[this.children.indexOf(node) + 1] || null,
      });
    },
  };
  const update = makeElement();
  update.className = 'bt-update';
  parent.insertBefore(update, null);
  const document = {
    documentElement: {},
    createElement: makeElement,
    querySelector(selector) {
      if (selector === '.bt-update') return update;
      const mark = /^\[([^=]+)="1"\]$/.exec(selector)?.[1];
      return parent.children.find((node) => node.attributes.get(mark) === '1') || null;
    },
  };
  const storage = memoryStorage();
  if (target) storage.setItem(ROOM_KEY, JSON.stringify(target));
  const alerts = [];
  const timers = new Map();
  const cleanup = [];
  const subscribers = new Set();
  const openedRooms = [];
  let snapshot = { byId: {} };
  let driver;
  let observe;
  let timerId = 0;
  const window = {
    __ModuleLoader__: { load(module) { driver = module.factory(); } },
    location: { href: '/' },
    sessionStorage: storage,
    localStorage: memoryStorage(),
    alert: (message) => alerts.push(message),
    confirm,
  };
  const ctx = {
    effect(fn) { const disposer = fn(); if (disposer) cleanup.push(disposer); },
    inject(deps, fn) {
      assert.deepEqual(Array.from(deps), ['uiWorkspace', 'sessions']);
      if (!provideNavigation) return;
      fn({
        effect: ctx.effect,
        sessions: { list: {
          getSnapshot: () => snapshot,
          subscribe: (callback) => {
            subscribers.add(callback);
            return () => subscribers.delete(callback);
          },
        } },
        uiWorkspace: { openSession: (id) => openedRooms.push(id) },
      });
    },
  };
  const src = fs.readFileSync(path.join(ROOT, 'src', 'ui', 'client.js'), 'utf8');
  new vm.Script(src).runInNewContext({
    window, document, fetch, TypeError, requestAnimationFrame: (callback) => callback(),
    MutationObserver: class {
      constructor(callback) { observe = callback; }
      observe() {}
      disconnect() {}
    },
    setTimeout: (callback) => { timers.set(++timerId, callback); return timerId; },
    clearTimeout: (id) => timers.delete(id),
  });
  driver.apply(ctx);
  return {
    update, parent, window, alerts, openedRooms, storage,
    injectAgain: () => observe(),
    expire: () => [...timers.values()].forEach((callback) => callback()),
    setSessions(byId) { snapshot = { byId }; [...subscribers].forEach((callback) => callback()); },
    dispose: () => cleanup.forEach((dispose) => dispose()),
    restart: () => document.querySelector('[data-dsh-smart-restart-entry="1"]'),
  };
}

test('重启与待办幂等共存，取消二次确认零请求', async () => {
  let calls = 0;
  const rail = runRail({ confirm: () => false, fetch: () => { calls++; } });
  rail.injectAgain();
  rail.injectAgain();
  assert.equal(rail.parent.children.length, 3);
  assert.equal(rail.parent.children[0], rail.update);
  assert.equal(rail.parent.children[1].attributes.get('data-dsh-mb-entry'), '1');
  assert.equal(rail.parent.children[2], rail.restart());
  assert.match(rail.restart().className, /bt-round/);
  await rail.restart().listeners.click();
  assert.equal(calls, 0);
  rail.dispose();
  rail.injectAgain();
  assert.equal(rail.parent.children.length, 1);
  assert.equal(rail.parent.children[0], rail.update);
});

test('重启守卫读取嵌套状态，未就绪、非 kill、计划中和限频时禁止 POST', async () => {
  const good = { enabled: true, mode: 'kill', scheduled: null, restartsInWindow: { allowed: true } };
  for (const status of [
    { ...good, enabled: false },
    { ...good, mode: 'systemctl' },
    { ...good, scheduled: { at: 100 } },
    { ...good, restartsInWindow: { allowed: false } },
  ]) {
    const visited = [];
    const rail = runRail({ fetch: async (url) => {
      visited.push(url);
      return jsonResponse(200, { ok: true, status });
    } });
    await rail.restart().listeners.click();
    assert.deepEqual(visited, ['/dsh-smart-restart/status']);
    assert.match(rail.alerts[0], /未确认/);
  }
});

test('安全重启确认后仅模拟提交一次，同源鉴权且按服务端计划展示', async () => {
  const visits = [];
  let complete;
  let started;
  const posted = new Promise((resolve) => { started = resolve; });
  const rail = runRail({ fetch: async (url, options) => {
    visits.push({ url, options });
    if (url.endsWith('/status')) {
      return jsonResponse(200, { ok: true, status: {
        enabled: true, mode: 'kill', scheduled: null, restartsInWindow: { allowed: true },
      } });
    }
    return new Promise((resolve) => { complete = resolve; started(); });
  } });
  const click = rail.restart().listeners.click();
  await posted;
  await rail.restart().listeners.click();
  assert.equal(visits.length, 2);
  assert.equal(visits[1].url, '/dsh-smart-restart/restart');
  assert.equal(visits[1].options.credentials, 'same-origin');
  assert.equal(visits[1].options.method, 'POST');
  assert.deepEqual(JSON.parse(visits[1].options.body), {
    dryRun: false, delayMs: 5000, reason: 'DSH 侧栏手动重启',
  });
  complete(jsonResponse(200, { ok: true, scheduled: true, delayMs: 5000 }));
  await click;
  assert.match(rail.alerts[0], /已安排安全重启，约 5 秒后执行/);
  await rail.restart().listeners.click();
  assert.equal(visits.length, 2);
  assert.match(rail.alerts[1], /5 分钟/);
});

test('跳群接力目标就绪后只打开一次，服务缺失或过期保留两个按钮', () => {
  const target = { roomId: 'room-live', sessionId: 'room-live', expiresAt: Date.now() + 30000 };
  const rail = runRail({ target, provideNavigation: true });
  assert.deepEqual(rail.openedRooms, []);
  rail.setSessions({ 'another-room': {} });
  assert.deepEqual(rail.openedRooms, []);
  rail.setSessions({ 'room-live': {} });
  rail.setSessions({ 'room-live': {} });
  assert.deepEqual(rail.openedRooms, ['room-live']);
  assert.equal(rail.storage.getItem(ROOM_KEY), null);
  rail.dispose();
  const missing = runRail({ target });
  assert.ok(missing.restart());
  missing.expire();
  assert.equal(missing.storage.getItem(ROOM_KEY), null);
  assert.deepEqual(missing.openedRooms, []);
  const expired = runRail({ target: { ...target, expiresAt: Date.now() - 1 }, provideNavigation: true });
  assert.equal(expired.storage.getItem(ROOM_KEY), null);
  assert.ok(expired.restart());
});

test('重启显示宿主拒绝信息，连接中断后禁止立即重复提交', async () => {
  const good = { enabled: true, mode: 'kill', scheduled: null, restartsInWindow: { allowed: true } };
  for (const [respond, expected] of [
    [() => jsonResponse(401, null), /登录已失效/],
    [() => jsonResponse(403, null), /没有重启权限/],
    [() => jsonResponse(400, { ok: false, error: '重启前检查失败：端口归属异常' }), /端口归属异常/],
  ]) {
    const rail = runRail({ fetch: async (url) => url.endsWith('/status')
      ? jsonResponse(200, { ok: true, status: good })
      : respond() });
    await rail.restart().listeners.click();
    assert.match(rail.alerts[0], expected);
  }
  let posts = 0;
  const disconnected = runRail({ fetch: async (url) => {
    if (url.endsWith('/status')) return jsonResponse(200, { ok: true, status: good });
    posts++;
    throw new TypeError('模拟断线');
  } });
  await disconnected.restart().listeners.click();
  await disconnected.restart().listeners.click();
  assert.equal(posts, 1);
  assert.match(disconnected.alerts[0], /状态未知/);
  assert.match(disconnected.alerts[1], /5 分钟/);
});
