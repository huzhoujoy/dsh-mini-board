// 一键拉群 → 写入群公告 的端到端仿真（2026-12-14）。
//
// 模拟真实链路：看板页面（renderBoardHtml 内联脚本）→ 插件服务端路由
// → 宿主 '/api/bot' 的 update-room（替身：本地临时 http 服务）。
// 断言：公告正文含任务 ID / 标题 / 正文；全程不触发任何 group_goal；
// 看板任务绑定关系不变（groupId 仍为真实群 ID）。
// 全程只写 /tmp；不碰真实宿主、不建真实群、不重启宿主。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';

import { apply } from '../src/index.mjs';
import { renderBoardHtml } from '../src/ui.mjs';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mockRes() {
  const res = { statusCode: null, headers: null, body: '' };
  res.writeHead = (code, headers) => { res.statusCode = code; res.headers = headers; };
  res.end = (chunk) => { res.body = chunk == null ? '' : String(chunk); };
  return res;
}

function mockReq(method, url, body, headers, localPort) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  if (body !== undefined) req.body = body;
  req.headers = headers || {};
  req.socket = { localPort: localPort === undefined ? 0 : localPort };
  return req;
}

function makeCtx() {
  return {
    inject: (_deps, cb) => { cb({ webServer: { register: () => () => {} } }); },
    effect: (fn) => fn(),
  };
}

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

test('一键拉群：群公告由插件服务端补写，正文含任务 ID / 标题 / 正文，且不建 group_goal', async (t) => {
  const calls = [];
  const bots = [
    { id: 'bot-0', name: '主管' },
    { id: 'bot-1', name: '开发' },
    { id: 'bot-2', name: '测试' },
  ];
  const host = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      calls.push({ endpoint: payload.endpoint, payload, headers: req.headers });
      let value = null;
      if (payload.endpoint === 'state') value = { bots };
      else if (payload.endpoint === 'create-room') value = { id: 'room-live', name: payload.payload.name };
      else if (payload.endpoint === 'send') value = true;
      else if (payload.endpoint === 'update-room') value = { room: { id: payload.payload.id }, changes: {} };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value === null ? { ok: false, error: { message: '未支持' } } : { ok: true, value }));
    });
  });
  await new Promise((resolve) => host.listen(0, '127.0.0.1', resolve));
  const hostPort = host.address().port;
  t.after(() => new Promise((resolve) => host.close(resolve)));

  const dataFile = path.join(tmpDir('mini-board-e2e-'), 'tasks.json');
  const api = apply(makeCtx(), { dataFile });
  const task = api.store.create({
    title: '核对估值',
    description: '用真实接口复核最新一批数据。',
    roles: { owner: ['主管'], rd: ['开发'], qa: ['测试'] },
  });

  const elements = new Map();
  const element = (id, value) => {
    if (!elements.has(id)) {
      elements.set(id, { value: value === undefined ? '' : value, addEventListener() {}, classList: { add() {}, remove() {} } });
    }
    return elements.get(id);
  };
  element('detailTitle', task.title);
  element('detailDesc', task.description);
  element('detailStatus', task.status);
  element('detailResult', task.result);

  const document = {
    getElementById(id) { return element(id); },
    querySelectorAll(selector) {
      const role = /^#menu-(\w+) /.exec(selector)?.[1];
      return (task.roles[role] || []).map((value) => ({ value }));
    },
  };
  const alerts = [];
  const window = {
    document,
    sessionStorage: memoryStorage(),
    location: { href: '/plugins/dsh-mini-board' },
    alert: (msg) => alerts.push(msg),
    setInterval() {},
  };
  window.window = window.self = window.top = window;

  const fetch = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : undefined;
    if (url === '/api/bot') {
      // 浏览器侧调用：转发给替身宿主（与真实链路同构）
      return new Promise((resolve) => {
        const chunks = [];
        const request = http.request(
          { host: '127.0.0.1', port: hostPort, method: 'POST', path: '/api/bot', headers: { 'content-type': 'application/json' } },
          (response) => {
            response.on('data', (chunk) => chunks.push(chunk));
            response.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              const parsed = JSON.parse(text);
              resolve({ ok: response.statusCode === 200, status: response.statusCode, json: async () => parsed });
            });
          },
        );
        request.on('error', () => resolve({ ok: false, status: 0, json: async () => ({ ok: false, error: { message: '调用失败' } }) }));
        request.end(JSON.stringify(body));
      });
    }
    // 插件自身路由：走真实 handler
    const res = mockRes();
    await api.handlePluginRequest(
      mockReq(options.method || 'GET', url, body, { host: 'dsh.example.com', cookie: 'dsh_wua_session=test' }, hostPort),
      res,
    );
    return { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json: async () => JSON.parse(res.body) };
  };

  const script = renderBoardHtml({ basePath: '/plugins/dsh-mini-board', dshHomeUrl: '/' }).match(/<script>([\s\S]*?)<\/script>/)[1];
  window.fetch = fetch;
  new vm.Script(script).runInNewContext(window);
  await new Promise(setImmediate);
  window.openDetail(task.id);
  await window.createGroupFromDetail();

  const endpoints = calls.map((call) => call.endpoint);
  assert.ok(endpoints.includes('create-room'));
  assert.ok(endpoints.includes('update-room'), '必须调用 update-room 写入群公告');
  assert.ok(endpoints.includes('send'));
  assert.equal(endpoints.includes('group_goal'), false, '不得触发 group_goal');

  const noticeCall = calls.find((call) => call.endpoint === 'update-room');
  const notice = noticeCall.payload.payload.notice;
  assert.ok(notice.includes('- 任务 ID：' + task.id));
  assert.ok(notice.includes('- 标题：核对估值'));
  assert.ok(notice.includes('- 任务详情：用真实接口复核最新一批数据。'));
  assert.ok(notice.includes('- 协作要求：全员围绕本任务推进，完成后同步更新看板状态。'));
  assert.equal(noticeCall.payload.payload.id, 'room-live');
  assert.equal(noticeCall.headers.cookie, 'dsh_wua_session=test', '会话凭据必须原样转发');
  assert.equal(noticeCall.headers.host, 'dsh.example.com', 'Host 必须原样转发（cookie 按 authority 绑定）');

  const stored = api.store.get(task.id);
  assert.equal(stored.groupId, 'room-live', '看板与群的绑定关系不变');
  assert.equal(stored.group.notice, notice);
  assert.equal(stored.group.noticeError, '');
  assert.equal(stored.status, 'doing');
  assert.equal(alerts.length, 0, '全链路无错误提示：' + JSON.stringify(alerts));

});
