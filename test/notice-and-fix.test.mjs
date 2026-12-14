// 阶段二测试（2026-12-14）：D1 函数型 dshHomePath 注入、D2 一次性归档标记、
// 群公告固定格式与写入链路（插件服务端 → 宿主 /api/bot update-room）。
// 全程只写 /tmp 临时目录；宿主 API 用本机临时 http 服务做替身，不碰真实宿主。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { TaskStore } from '../src/store.mjs';
import { resolveDshHome } from '../src/host-state.mjs';
import {
  renderBoardHtml,
  buildTaskNotice,
  buildCreateRoomPayload,
} from '../src/ui.mjs';
import { apply } from '../src/index.mjs';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function newStore() {
  const dir = tmpDir('mini-board-stage2-');
  const file = path.join(dir, 'tasks.json');
  return { dir, file, store: new TaskStore(file) };
}

function makeCtx() {
  return {
    inject: (_deps, cb) => { cb({ webServer: { register: () => () => {} } }); },
    effect: (fn) => fn(),
  };
}

function mockRes() {
  const res = { statusCode: null, headers: null, body: '' };
  res.writeHead = (code, headers) => { res.statusCode = code; res.headers = headers; };
  res.end = (chunk) => { res.body = chunk == null ? '' : String(chunk); };
  return res;
}

async function startFakeHost(response) {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(response));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, received, port: server.address().port };
}

test('D1：函数型 dshHomePath 注入必须被调用取值', () => {
  assert.equal(resolveDshHome(() => '/custom/dsh-home', '/env/home', '/users/me'), '/custom/dsh-home');
  assert.equal(resolveDshHome(() => '   ', '/env/home', '/users/me'), '/env/home');
  assert.equal(
    resolveDshHome(() => { throw new Error('boom'); }, '/env/home', '/users/me'),
    '/env/home',
  );
  assert.equal(resolveDshHome('/str/home', '/env/home', '/users/me'), '/str/home');
  assert.equal(resolveDshHome({ path: '/obj/home' }, '/env/home', '/users/me'), '/obj/home');
  assert.equal(resolveDshHome(undefined, '/env/home', '/users/me'), '/env/home');
  assert.equal(resolveDshHome(undefined, undefined, '/users/me'), path.join('/users/me', '.dsh'));
});

test('D2：解散自动 done 后手动拖回 doing，巡检不再弹回 done', () => {
  const { store } = newStore();
  const task = store.create({ title: 'K' });
  store.update(task.id, { groupId: 'grp-1' });

  store.reconcileArchivedGroups({ 'grp-1': { id: 'grp-1' } });
  store.reconcileArchivedGroups({});
  assert.equal(store.get(task.id).status, 'done');
  assert.equal(store.get(task.id).groupArchived, true);

  store.update(task.id, { status: 'doing' });
  const again = store.reconcileArchivedGroups({});
  assert.equal(again.changed, false);
  assert.equal(store.get(task.id).status, 'doing');
  assert.equal(store.get(task.id).doneAt, '');
});

test('D2：改绑新群后恢复解散监测', () => {
  const { store } = newStore();
  const task = store.create({ title: 'L' });
  store.update(task.id, { groupId: 'grp-1' });
  store.reconcileArchivedGroups({ 'grp-1': { id: 'grp-1' } });
  store.reconcileArchivedGroups({});
  assert.equal(store.get(task.id).status, 'done');

  store.update(task.id, { groupId: 'grp-2' });
  assert.equal(store.get(task.id).groupArchived, false);
  assert.equal(store.get(task.id).groupSeenAt, '');

  // 用户把任务拖回 doing 并改绑新群 → 新群重新纳入解散监测
  store.update(task.id, { status: 'doing' });
  store.reconcileArchivedGroups({ 'grp-2': { id: 'grp-2' } });
  assert.notEqual(store.get(task.id).groupSeenAt, '');
  store.reconcileArchivedGroups({});
  assert.equal(store.get(task.id).status, 'done');
  assert.equal(store.get(task.id).groupArchived, true);
});

test('群公告固定格式：四行固定 + 正文原样保留 + 空正文兜底', () => {
  const notice = buildTaskNotice({ id: 't_x1', title: '核对估值', description: '第一行\n第二行' });
  const lines = notice.split('\n');
  assert.equal(lines[0], '- 任务 ID：t_x1');
  assert.equal(lines[1], '- 标题：核对估值');
  assert.ok(lines[2].startsWith('- 任务详情：第一行'));
  // 正文里的换行原样保留（可读即可读），协作要求固定收尾
  assert.ok(notice.includes('第一行'));
  assert.ok(notice.includes('第二行'));
  assert.equal(lines[lines.length - 1], '- 协作要求：全员围绕本任务推进，完成后同步更新看板状态。');

  const empty = buildTaskNotice({ id: 't_x2', title: '空正文', description: '   ' });
  assert.ok(empty.includes('- 任务详情：（无）'));
  assert.equal(empty.includes('undefined'), false);
  assert.equal(empty.includes('null'), false);

  const noFields = buildTaskNotice({});
  assert.ok(noFields.includes('- 任务 ID：'));
  assert.ok(noFields.includes('（无）'));
});

test('建群载荷不含 notice（宿主 create-room 不接收）', () => {
  const payload = buildCreateRoomPayload({ id: 't_x', title: '标题' }, ['b1', 'b2'], 'b1');
  assert.deepEqual(payload, { name: '任务 t_x · 标题', members: ['b1', 'b2'], admin: 'b1' });
  assert.equal('notice' in payload, false);
});

test('看板页面：不触发 group_goal，群公告走插件服务端补写', () => {
  const html = renderBoardHtml({ basePath: '/plugins/dsh-mini-board', dshHomeUrl: '/' });
  assert.ok(html.includes("botApi('create-room'"));
  assert.ok(html.includes("'/notice'"));
  assert.ok(html.includes('buildCreateRoomPayload('));
  // 不触发任何 group_goal 接口（仅注释里提到该词，不算调用）
  assert.equal(html.includes("botApi('group_goal'"), false);
  assert.equal(html.includes('group_goal start'), false);
  assert.equal(html.includes('group_goal draft'), false);
});

test('注入页面的辅助函数可用（toString 往返）', () => {
  const noticeFactory = new Function('return (' + buildTaskNotice.toString() + ')')();
  const notice = noticeFactory({ id: 't_z', title: 'T' });
  assert.ok(notice.includes('t_z'));
  assert.ok(notice.includes('（无）'));

  const payloadFactory = new Function('return (' + buildCreateRoomPayload.toString() + ')')();
  assert.deepEqual(
    payloadFactory({ id: 't_z', title: 'T' }, ['a'], 'a'),
    { name: '任务 t_z · T', members: ['a'], admin: 'a' },
  );
});

test('群公告写入路由：服务端补写 update-room，Host/cookie 原样转发', async () => {
  const fake = await startFakeHost({ ok: true, value: { room: { id: 'room-live' }, changes: {} } });
  const dataFile = path.join(tmpDir('mini-board-route-'), 'tasks.json');
  const api = apply(makeCtx(), { dataFile });
  const task = api.store.create({ title: '核对估值', description: '正文一\n正文二' });

  const req = {
    method: 'POST',
    url: '/api/tasks/' + task.id + '/notice',
    body: { groupId: 'room-live' },
    headers: { host: 'dsh.example.com', cookie: 'dsh_wua_session=abc', origin: 'https://dsh.example.com' },
    socket: { localPort: fake.port },
  };
  const res = mockRes();
  await api.handlePluginRequest(req, res);

  assert.equal(res.statusCode, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.written, true);
  assert.equal(payload.error, '');
  assert.ok(payload.notice.includes('- 任务 ID：' + task.id));
  assert.ok(payload.notice.includes('- 标题：核对估值'));
  assert.ok(payload.notice.includes('- 任务详情：正文一'));
  assert.ok(payload.notice.includes('- 协作要求：全员围绕本任务推进，完成后同步更新看板状态。'));

  const stored = api.store.get(task.id);
  assert.equal(stored.group.notice, payload.notice);
  assert.equal(stored.group.noticeError, '');

  assert.equal(fake.received.length, 1);
  const sent = fake.received[0];
  assert.equal(sent.url, '/api/bot');
  assert.equal(sent.method, 'POST');
  assert.equal(sent.headers.host, 'dsh.example.com');
  assert.equal(sent.headers.cookie, 'dsh_wua_session=abc');
  const sentBody = JSON.parse(sent.body);
  assert.equal(sentBody.endpoint, 'update-room');
  assert.equal(sentBody.payload.id, 'room-live');
  assert.equal(sentBody.payload.notice, payload.notice);

  await new Promise((resolve) => fake.server.close(resolve));
});

test('群公告写入失败：显式记录 noticeError，绝不静默吞错', async () => {
  const fake = await startFakeHost({ ok: false, error: { code: 'bot/unavailable', message: '写入尚未确认' } });
  const dataFile = path.join(tmpDir('mini-board-route-'), 'tasks.json');
  const api = apply(makeCtx(), { dataFile });
  const task = api.store.create({ title: '失败用例', description: '正文' });

  const req = {
    method: 'POST',
    url: '/api/tasks/' + task.id + '/notice',
    body: { groupId: 'room-live' },
    headers: { host: 'dsh.example.com', cookie: 'dsh_wua_session=abc' },
    socket: { localPort: fake.port },
  };
  const res = mockRes();
  await api.handlePluginRequest(req, res);

  assert.equal(res.statusCode, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.written, false);
  assert.ok(payload.error.includes('写入尚未确认'));
  const stored = api.store.get(task.id);
  assert.ok(stored.group.noticeError.includes('写入尚未确认'));

  await new Promise((resolve) => fake.server.close(resolve));
});

test('群公告写入：缺少本地请求上下文时 fail-safe 跳过并记录原因', async () => {
  const dataFile = path.join(tmpDir('mini-board-route-'), 'tasks.json');
  const api = apply(makeCtx(), { dataFile });
  const task = api.store.create({ title: '无上下文', description: '正文' });

  const res = mockRes();
  await api.handlePluginRequest({
    method: 'POST',
    url: '/api/tasks/' + task.id + '/notice',
    body: { groupId: 'room-live' },
  }, res);

  assert.equal(res.statusCode, 200);
  const payload = JSON.parse(res.body);
  assert.equal(payload.written, false);
  assert.ok(payload.error.length > 0);
  assert.ok(api.store.get(task.id).group.noticeError.length > 0);
});

test('群公告写入：缺少 groupId 时显式 400', async () => {
  const dataFile = path.join(tmpDir('mini-board-route-'), 'tasks.json');
  const api = apply(makeCtx(), { dataFile });
  const task = api.store.create({ title: '缺 groupId' });

  const res = mockRes();
  await api.handlePluginRequest({
    method: 'POST',
    url: '/api/tasks/' + task.id + '/notice',
    body: {},
  }, res);

  assert.equal(res.statusCode, 400);
  assert.ok(JSON.parse(res.body).error.includes('groupId'));
});
