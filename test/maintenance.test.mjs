// 看板维护逻辑自动化测试（2026-12-14，用户批准方案 1）。
//
// 覆盖：解散群对账 → done、done 超 7 天清理、doneAt 状态不变量、
// 宿主 state.json 的 fail-safe 解析、拉群首条消息模板。
// 全程只写 /tmp 临时文件，绝不触碰插件真实的 data/tasks.json。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TaskStore } from '../src/store.mjs';
import { hostStatePath, readHostRoomsFile } from '../src/host-state.mjs';
import { buildTaskGoal } from '../src/ui.mjs';

const DAY = 24 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function newStore() {
  const dir = tmpDir('mini-board-maint-');
  const file = path.join(dir, 'tasks.json');
  return { dir, file, store: new TaskStore(file) };
}

function writeStore(file, tasks) {
  fs.writeFileSync(file, JSON.stringify(tasks, null, 2), 'utf8');
  return new TaskStore(file);
}

function legacyTask(overrides) {
  return Object.assign({
    id: 't_legacy01',
    title: '旧任务',
    description: '',
    status: 'doing',
    assignee: 'antigravity',
    roles: { owner: ['antigravity'], rd: [], qa: [] },
    group: null,
    groupId: null,
    source: 'ui',
    result: '',
    dispatchStatus: 'idle',
    doneAt: '',
    groupSeenAt: '',
    createdAt: new Date(Date.now() - 10 * MINUTE).toISOString(),
    updatedAt: new Date(Date.now() - 10 * MINUTE).toISOString(),
  }, overrides);
}

test('解散群：已观测到群存在 → 群消失后自动置 done 并写 doneAt', () => {
  const { store } = newStore();
  const task = store.create({ title: 'A', roles: { owner: ['antigravity'], rd: [], qa: [] } });
  store.update(task.id, { groupId: 'grp-1' });

  const seen = store.reconcileArchivedGroups({ 'grp-1': { id: 'grp-1' } });
  assert.equal(seen.changes[0].type, 'group-seen');
  assert.equal(store.get(task.id).status, 'todo');
  assert.notEqual(store.get(task.id).groupSeenAt, '');

  const gone = store.reconcileArchivedGroups({});
  assert.equal(gone.changed, true);
  const after = store.get(task.id);
  assert.equal(after.status, 'done');
  assert.notEqual(after.doneAt, '');
  assert.ok(Date.parse(after.doneAt) <= Date.now());
});

test('解散群：刚建群未落盘（未观测到且未超 5 分钟）→ 不误判为 done', () => {
  const { store } = newStore();
  const task = store.create({ title: 'B' });
  store.update(task.id, { groupId: 'grp-new' });

  store.reconcileArchivedGroups({});
  store.reconcileArchivedGroups({});

  assert.equal(store.get(task.id).status, 'todo');
  assert.equal(store.get(task.id).doneAt, '');
});

test('解散群：未观测到但已超 5 分钟且连续 2 次缺失 → 自动置 done', () => {
  const dir = tmpDir('mini-board-maint-');
  const file = path.join(dir, 'tasks.json');
  const old = new Date(Date.now() - 10 * MINUTE).toISOString();
  const store = writeStore(file, [legacyTask({ id: 't_oldgrp', groupId: 'grp-old', createdAt: old, updatedAt: old })]);

  const first = store.reconcileArchivedGroups({});
  assert.equal(first.changed, false);
  assert.equal(store.get('t_oldgrp').status, 'doing');

  const second = store.reconcileArchivedGroups({});
  assert.equal(second.changed, true);
  assert.equal(store.get('t_oldgrp').status, 'done');
  assert.notEqual(store.get('t_oldgrp').doneAt, '');
});

test('解散群：rooms 不可信（null / 数组 / 字符串 / 数字）→ 不做任何变更', () => {
  const { store } = newStore();
  const task = store.create({ title: 'C' });
  store.update(task.id, { groupId: 'grp-x' });

  for (const bad of [null, [], 'x', 42, undefined]) {
    const result = store.reconcileArchivedGroups(bad);
    assert.equal(result.changed, false);
    assert.deepEqual(result.changes, []);
  }
  assert.equal(store.get(task.id).status, 'todo');
  assert.equal(store.get(task.id).doneAt, '');
});

test('宿主 state.json：文件缺失 / 坏 JSON / rooms 非对象 → 一律返回 null', () => {
  const dir = tmpDir('mini-board-state-');
  const warn = () => {};

  assert.equal(readHostRoomsFile(path.join(dir, 'missing.json'), warn), null);

  const broken = path.join(dir, 'broken.json');
  fs.writeFileSync(broken, '{not json', 'utf8');
  assert.equal(readHostRoomsFile(broken, warn), null);

  const noRooms = path.join(dir, 'no-rooms.json');
  fs.writeFileSync(noRooms, JSON.stringify({ bots: {} }), 'utf8');
  assert.equal(readHostRoomsFile(noRooms, warn), null);

  const roomsArray = path.join(dir, 'rooms-array.json');
  fs.writeFileSync(roomsArray, JSON.stringify({ rooms: [] }), 'utf8');
  assert.equal(readHostRoomsFile(roomsArray, warn), null);

  const ok = path.join(dir, 'ok.json');
  fs.writeFileSync(ok, JSON.stringify({ rooms: { 'grp-1': { id: 'grp-1' } } }), 'utf8');
  assert.deepEqual(readHostRoomsFile(ok, warn), { 'grp-1': { id: 'grp-1' } });

  assert.equal(hostStatePath('/tmp/dsh-home'), path.join('/tmp/dsh-home', 'bot', 'state.json'));
});

test('done 任务：满 7 天删除、未满保留', () => {
  const { store } = newStore();
  const expired = store.create({ title: 'D' });
  store.update(expired.id, { status: 'done' });
  const kept = store.create({ title: 'E' });
  store.update(kept.id, { status: 'done' });

  store.update(expired.id, { doneAt: new Date(Date.now() - 8 * DAY).toISOString() });

  const swept = store.sweepExpiredDone();
  assert.deepEqual(swept.removed, [expired.id]);
  assert.equal(store.get(expired.id), null);
  assert.ok(store.get(kept.id) !== null);
});

test('旧 done 任务：无 doneAt 时按 updatedAt 判定 7 天', () => {
  const dir = tmpDir('mini-board-maint-');
  const file = path.join(dir, 'tasks.json');
  const old = new Date(Date.now() - 8 * DAY).toISOString();
  const recent = new Date(Date.now() - 1 * DAY).toISOString();
  const store = writeStore(file, [
    legacyTask({ id: 't_old', status: 'done', createdAt: old, updatedAt: old }),
    legacyTask({ id: 't_recent', status: 'done', createdAt: recent, updatedAt: recent }),
  ]);

  const swept = store.sweepExpiredDone();
  assert.deepEqual(swept.removed, ['t_old']);
  assert.equal(store.get('t_old'), null);
  assert.ok(store.get('t_recent') !== null);
});

test('时间戳全部无效的 done 任务：跳过清理，绝不盲删', () => {
  const dir = tmpDir('mini-board-maint-');
  const file = path.join(dir, 'tasks.json');
  const store = writeStore(file, [
    legacyTask({ id: 't_broken', status: 'done', createdAt: 'not-a-date', updatedAt: 'nope' }),
  ]);

  const swept = store.sweepExpiredDone();
  assert.deepEqual(swept.removed, []);
  assert.deepEqual(swept.skippedInvalid, ['t_broken']);
  assert.ok(store.get('t_broken') !== null);
});

test('doneAt 状态不变量：移回 doing 必须清空、维持 done 不覆盖', () => {
  const { store } = newStore();
  const task = store.create({ title: 'F' });

  store.update(task.id, { status: 'done' });
  const stamp = store.get(task.id).doneAt;
  assert.notEqual(stamp, '');

  store.update(task.id, { result: '只改结论' });
  assert.equal(store.get(task.id).doneAt, stamp);

  store.update(task.id, { status: 'doing' });
  assert.equal(store.get(task.id).doneAt, '');

  store.update(task.id, { status: 'done' });
  assert.notEqual(store.get(task.id).doneAt, '');
});

test('绑定换群：groupSeenAt 必须重置', () => {
  const { store } = newStore();
  const task = store.create({ title: 'G' });
  store.update(task.id, { groupId: 'grp-a' });
  store.reconcileArchivedGroups({ 'grp-a': { id: 'grp-a' } });
  assert.notEqual(store.get(task.id).groupSeenAt, '');

  store.update(task.id, { groupId: 'grp-b' });
  assert.equal(store.get(task.id).groupSeenAt, '');
});

test('拉群首条消息：包含任务 ID 与回写指令', () => {
  const text = buildTaskGoal(
    { id: 't_abc123', title: '测试', description: '分析一下', roles: { owner: ['antigravity'], rd: ['minimax'], qa: ['codex'] } },
    'antigravity',
    '/plugins/dsh-mini-board/api/tasks/t_abc123',
  );
  assert.ok(text.includes('t_abc123'));
  assert.ok(text.includes('mini_board_update'));
  assert.ok(text.includes('status="done"'));
  assert.ok(text.includes('/plugins/dsh-mini-board/api/tasks/t_abc123'));
  assert.ok(text.includes('antigravity'));
});

test('看板页面注入的首条消息模板可用（toString 往返）', () => {
  const factory = new Function('return (' + buildTaskGoal.toString() + ')')();
  const text = factory({ id: 't_z', title: 'T', roles: { owner: ['o'] } }, 'o', '/x');
  assert.ok(text.includes('t_z'));
  assert.ok(text.includes('mini_board_update'));
});
